"use strict";

const fs = require("fs");
const fsp = require("fs/promises");
const path = require("path");
const os = require("os");
const { spawn } = require("child_process");
const pino = require("pino");
const qrcode = require("qrcode-terminal");
const dotenv = require("dotenv");
const {
  default: makeWASocket,
  useMultiFileAuthState,
  DisconnectReason
} = require("baileys");

dotenv.config();

const PAIR_ONLY = process.argv.includes("--pair");
const CHECK_ONLY = process.argv.includes("--check");
const SELF_TEST = process.argv.includes("--self-test");
const APP_NAME = "codexwa";
const nowIso = () => new Date().toISOString();

const CONFIG = {
  dataDir: process.env.CODEXWA_DATA_DIR || path.join(process.cwd(), "data"),
  workdir: process.env.CODEXWA_WORKDIR || os.homedir(),
  timeoutSec: parseInt(process.env.CODEXWA_JOB_TIMEOUT_SECONDS || "1200", 10),
  sendProgress: String(process.env.CODEXWA_SEND_PROGRESS || "false").toLowerCase() === "true",
  controlThread: process.env.CODEXWA_CONTROL_THREAD || "SELF",
  codexBin: process.env.CODEX_BIN || "codex",
  pairingPhone: (process.env.CODEXWA_PAIRING_PHONE || "").replace(/[^\d]/g, "")
};

const PATHS = {
  authDir: path.join(CONFIG.dataDir, "wa-auth"),
  jobsDir: path.join(CONFIG.dataDir, "jobs"),
  logsDir: path.join(CONFIG.dataDir, "logs"),
  stateFile: path.join(CONFIG.dataDir, "state.json"),
  eventsLog: path.join(CONFIG.dataDir, "logs", "events.log")
};

const DEFAULT_STATE = {
  mode: "agent",
  active_session_id: null,
  busy: false,
  last_job_id: null,
  session_usage: {
    input_tokens: 0,
    output_tokens: 0,
    cached_input_tokens: 0,
    jobs: 0
  },
  last_usage: null,
  updated_at: nowIso()
};

let ownJid = null;
let controlJid = null;
let controlJids = new Set();
let state = null;
let sock = null;
const recentOutgoingIds = new Set();
const selfTestWaiters = [];
const observedControlTexts = [];

function normalizeJid(jid) {
  if (!jid) return jid;
  return String(jid).replace(/:\d+@/, "@");
}

async function ensureDirSecure(dirPath) {
  await fsp.mkdir(dirPath, { recursive: true, mode: 0o700 });
  await fsp.chmod(dirPath, 0o700);
}

async function ensureFileSecure(filePath, fallbackContent = "") {
  try {
    await fsp.access(filePath, fs.constants.F_OK);
  } catch {
    await fsp.writeFile(filePath, fallbackContent, { mode: 0o600 });
  }
  await fsp.chmod(filePath, 0o600);
}

async function appendEvent(eventType, payload = {}) {
  const line = JSON.stringify({
    ts: nowIso(),
    event: eventType,
    ...payload
  });
  await fsp.appendFile(PATHS.eventsLog, `${line}\n`, { mode: 0o600 });
  await fsp.chmod(PATHS.eventsLog, 0o600);
}

async function loadState() {
  await ensureFileSecure(PATHS.stateFile, JSON.stringify(DEFAULT_STATE, null, 2));
  const raw = await fsp.readFile(PATHS.stateFile, "utf8");
  let parsed = null;
  try {
    parsed = JSON.parse(raw);
  } catch {
    parsed = { ...DEFAULT_STATE };
  }
  state = { ...DEFAULT_STATE, ...parsed };
  state.busy = false;
  await saveState();
}

async function saveState() {
  state.updated_at = nowIso();
  await fsp.writeFile(PATHS.stateFile, JSON.stringify(state, null, 2), { mode: 0o600 });
  await fsp.chmod(PATHS.stateFile, 0o600);
}

async function bootstrapFs() {
  await ensureDirSecure(CONFIG.dataDir);
  await ensureDirSecure(PATHS.authDir);
  await ensureDirSecure(PATHS.jobsDir);
  await ensureDirSecure(PATHS.logsDir);
  await ensureFileSecure(PATHS.eventsLog);
  await loadState();
}

function parseMessageText(msg) {
  if (!msg) return "";
  const m = msg.message || {};
  return (
    m.conversation ||
    m.extendedTextMessage?.text ||
    m.imageMessage?.caption ||
    m.videoMessage?.caption ||
    m.documentMessage?.caption ||
    m.ephemeralMessage?.message?.conversation ||
    m.ephemeralMessage?.message?.extendedTextMessage?.text ||
    ""
  ).trim();
}

async function sendText(text) {
  if (!sock || !controlJid) return;
  const sent = await sock.sendMessage(controlJid, { text });
  const sentId = sent?.key?.id;
  if (sentId) {
    recentOutgoingIds.add(sentId);
    setTimeout(() => recentOutgoingIds.delete(sentId), 5 * 60 * 1000);
  }
  await appendEvent("wa_sent", { text: String(text).slice(0, 280) });
  notifySelfTestWaiters(String(text), controlJid, true);
}

function parseCommand(text) {
  const trimmed = text.trim();
  if (!trimmed.startsWith("/")) return null;
  const cmd = trimmed.toLowerCase();
  if (cmd === "/n") return "new";
  if (cmd === "/p") return "plan";
  if (cmd === "/a") return "agent";
  if (cmd === "/s") return "status";
  if (cmd === "/r" || cmd === "/restart") return "restart";
  return "unknown";
}

function isBotEchoText(text) {
  const t = String(text || "").trim();
  if (!t) return false;
  return (
    t.startsWith("✅ Kör igång") ||
    t.startsWith("✅ Klart") ||
    t.startsWith("⏳ Jag kör redan") ||
    t.startsWith("Status: mode=") ||
    t.startsWith("⛔ ")
  );
}

async function handleCommand(command) {
  if (command === "new") {
    state.active_session_id = null;
    state.session_usage = {
      input_tokens: 0,
      output_tokens: 0,
      cached_input_tokens: 0,
      jobs: 0
    };
    state.last_usage = null;
    await saveState();
    await sendText("✅ Ny kontext aktiv.");
    return;
  }
  if (command === "plan") {
    state.mode = "plan";
    await saveState();
    await sendText("✅ Plan mode aktiv.");
    return;
  }
  if (command === "agent") {
    state.mode = "agent";
    await saveState();
    await sendText("✅ Agent mode aktiv.");
    return;
  }
  if (command === "status") {
    const hasSession = state.active_session_id ? "ja" : "nej";
    const busy = state.busy ? "ja" : "nej";
    const usage = state.session_usage || {};
    const inTok = usage.input_tokens || 0;
    const outTok = usage.output_tokens || 0;
    const cachedTok = usage.cached_input_tokens || 0;
    const jobs = usage.jobs || 0;
    await sendText(`Status: mode=${state.mode}, session=${hasSession}, busy=${busy}, tokens(in=${inTok}, out=${outTok}, cached=${cachedTok}, jobs=${jobs})`);
    return;
  }
  if (command === "restart") {
    state.active_session_id = null;
    state.session_usage = {
      input_tokens: 0,
      output_tokens: 0,
      cached_input_tokens: 0,
      jobs: 0
    };
    state.last_usage = null;
    await saveState();
    await sendText("✅ Startar om wrappern nu.");
    setTimeout(() => process.exit(0), 500);
    return;
  }
  await sendText("⛔ Okänt kommando. Använd /n /p /a /s /r");
}

function collectFinalMessageFromJsonl(content) {
  const lines = content.split("\n").map((l) => l.trim()).filter(Boolean);
  let latest = "";
  for (const line of lines) {
    try {
      const ev = JSON.parse(line);
      if (ev?.type === "item.completed" && ev?.item?.type === "agent_message" && typeof ev.item.text === "string") {
        latest = ev.item.text.trim() || latest;
      }
    } catch {
      continue;
    }
  }
  return latest;
}

function collectThreadIdFromJsonl(content) {
  const lines = content.split("\n").map((l) => l.trim()).filter(Boolean);
  let threadId = null;
  for (const line of lines) {
    try {
      const ev = JSON.parse(line);
      if (ev?.type === "thread.started" && ev?.thread_id) {
        threadId = String(ev.thread_id);
      }
    } catch {
      continue;
    }
  }
  return threadId;
}

function collectUsageFromJsonl(content) {
  const lines = content.split("\n").map((l) => l.trim()).filter(Boolean);
  let usage = null;
  for (const line of lines) {
    try {
      const ev = JSON.parse(line);
      if (ev?.type === "turn.completed" && ev?.usage) {
        usage = ev.usage;
      }
    } catch {
      continue;
    }
  }
  return usage;
}

async function runCodexJob(inputText) {
  const jobId = `${Date.now()}`;
  const jobDir = path.join(PATHS.jobsDir, jobId);
  await ensureDirSecure(jobDir);

  const outFile = path.join(jobDir, "stdout.jsonl");
  const errFile = path.join(jobDir, "stderr.log");
  const finalFile = path.join(jobDir, "final.txt");
  const metaFile = path.join(jobDir, "meta.json");

  const baseArgs = ["exec", "--json", "--skip-git-repo-check", "-C", CONFIG.workdir, "-s", "danger-full-access", "-o", finalFile];
  let args = null;
  if (state.active_session_id) {
    args = [...baseArgs, "resume", state.active_session_id, inputText];
  } else {
    args = [...baseArgs, inputText];
  }

  const metadata = {
    job_id: jobId,
    created_at: nowIso(),
    mode: state.mode,
    input: inputText,
    codex_bin: CONFIG.codexBin,
    codex_args: args
  };
  await fsp.writeFile(metaFile, JSON.stringify(metadata, null, 2), { mode: 0o600 });
  await fsp.chmod(metaFile, 0o600);

  await sendText("✅ Kör igång ...");
  await appendEvent("job_started", { job_id: jobId, mode: state.mode });

  const child = spawn(CONFIG.codexBin, args, {
    cwd: CONFIG.workdir,
    env: process.env,
    stdio: ["ignore", "pipe", "pipe"]
  });

  let stdout = "";
  let stderr = "";

  child.stdout.on("data", (buf) => {
    const chunk = buf.toString("utf8");
    stdout += chunk;
    if (CONFIG.sendProgress) {
      // Intentionally disabled in v1.0 by default.
    }
  });
  child.stderr.on("data", (buf) => {
    stderr += buf.toString("utf8");
  });

  const timeoutMs = Math.max(60, CONFIG.timeoutSec) * 1000;
  const timer = setTimeout(() => {
    child.kill("SIGKILL");
  }, timeoutMs);

  const exitCode = await new Promise((resolve) => {
    child.on("close", (code) => resolve(code ?? -1));
  });
  clearTimeout(timer);

  await fsp.writeFile(outFile, stdout, { mode: 0o600 });
  await fsp.writeFile(errFile, stderr, { mode: 0o600 });
  await fsp.chmod(outFile, 0o600);
  await fsp.chmod(errFile, 0o600);

  if (exitCode === -1) {
    await appendEvent("job_timeout", { job_id: jobId });
    await sendText(`⛔ Timeout. Logg: ${jobDir}`);
    return;
  }

  if (exitCode !== 0) {
    await appendEvent("job_failed", { job_id: jobId, exit_code: exitCode });
    const err = (stderr || "").trim().split("\n").slice(0, 4).join("\n");
    await sendText(`⛔ Körning misslyckades.\n${err || "Se logg på VPS."}`);
    return;
  }

  const threadId = collectThreadIdFromJsonl(stdout);
  const usage = collectUsageFromJsonl(stdout);

  if (usage) {
    const sameSession = !state.active_session_id || !threadId || state.active_session_id === threadId;
    if (!sameSession) {
      state.session_usage = {
        input_tokens: 0,
        output_tokens: 0,
        cached_input_tokens: 0,
        jobs: 0
      };
    }
    state.session_usage = {
      input_tokens: (state.session_usage?.input_tokens || 0) + (usage.input_tokens || 0),
      output_tokens: (state.session_usage?.output_tokens || 0) + (usage.output_tokens || 0),
      cached_input_tokens: (state.session_usage?.cached_input_tokens || 0) + (usage.cached_input_tokens || 0),
      jobs: (state.session_usage?.jobs || 0) + 1
    };
    state.last_usage = {
      job_id: jobId,
      ...usage
    };
  }

  if (threadId) {
    state.active_session_id = threadId;
  }
  let finalMessage = "";
  try {
    finalMessage = (await fsp.readFile(finalFile, "utf8")).trim();
  } catch {
    finalMessage = "";
  }
  if (!finalMessage) {
    finalMessage = collectFinalMessageFromJsonl(stdout) || "(ingen sluttext)";
  }

  await appendEvent("job_finished", { job_id: jobId, exit_code: exitCode, thread_id: threadId });
  await sendText(`✅ Klart.\n${finalMessage}`);
}

async function handleTask(text) {
  if (state.busy) {
    await sendText("⏳ Jag kör redan. Vänta tills jag är klar.");
    return;
  }
  state.busy = true;
  state.last_job_id = `${Date.now()}`;
  await saveState();
  try {
    await runCodexJob(text);
  } catch (err) {
    await appendEvent("job_error", { error: String(err?.stack || err) });
    await sendText("⛔ Fel vid körning. Se logg på servern.");
  } finally {
    state.busy = false;
    await saveState();
  }
}

async function processIncoming(msg) {
  const key = msg?.key || {};
  if (key?.id && recentOutgoingIds.has(key.id)) {
    return;
  }
  const text = parseMessageText(msg);
  if (!text) return;
  if (isBotEchoText(text)) {
    return;
  }

  const fromMe = Boolean(key.fromMe);
  const remoteJid = normalizeJid(key.remoteJid);
  const isControl = fromMe && remoteJid && controlJids.has(remoteJid);
  if (!isControl) {
    await appendEvent("ignored_non_control_message", {
      from_me: fromMe,
      remote_jid: remoteJid || null
    });
    return;
  }

  const cmd = parseCommand(text);
  if (cmd) {
    await handleCommand(cmd);
    return;
  }
  await handleTask(text);
}

function notifySelfTestWaiters(text, remoteJid, fromMe) {
  if (!SELF_TEST) return;
  if (!fromMe || !remoteJid || !controlJids.has(remoteJid)) return;
  observedControlTexts.push(String(text || ""));
  if (observedControlTexts.length > 200) observedControlTexts.shift();
  for (const waiter of [...selfTestWaiters]) {
    if (waiter.regex.test(text)) {
      waiter.resolve(text);
      const idx = selfTestWaiters.indexOf(waiter);
      if (idx >= 0) selfTestWaiters.splice(idx, 1);
    }
  }
}

function waitForSelfTest(regex, timeoutMs = 25000) {
  return new Promise((resolve, reject) => {
    const existing = observedControlTexts.find((t) => regex.test(t));
    if (existing) {
      resolve(existing);
      return;
    }
    const timer = setTimeout(() => {
      const idx = selfTestWaiters.indexOf(waiter);
      if (idx >= 0) selfTestWaiters.splice(idx, 1);
      reject(new Error(`timeout waiting for ${regex}`));
    }, timeoutMs);
    const waiter = {
      regex,
      resolve: (text) => {
        clearTimeout(timer);
        resolve(text);
      }
    };
    selfTestWaiters.push(waiter);
  });
}

async function injectControlText(text) {
  await processIncoming({
    key: {
      fromMe: true,
      remoteJid: controlJid,
      id: `selftest-${Date.now()}`
    },
    message: {
      conversation: text
    }
  });
  await appendEvent("self_test_injected", { text });
}

async function runSelfTestSuite() {
  const targetDir = "/tmp/codexwa_prd_smoke";
  const targetFile = `${targetDir}/hello.txt`;
  const task = `Skapa katalogen ${targetDir} och filen ${targetFile} med innehållet: Hej från CodexWA smoke test.`;

  await appendEvent("self_test_started");

  const injectAndWait = async (text, regex, timeoutMs = 25000) => {
    const wait = waitForSelfTest(regex, timeoutMs);
    await injectControlText(text);
    return wait;
  };

  await injectAndWait("/s", /Status: mode=/);

  await injectAndWait("/p", /✅ Plan mode aktiv\./);

  const statusPlan = await injectAndWait("/s", /Status: mode=plan/);
  if (!/mode=plan/.test(statusPlan)) {
    throw new Error("plan mode status mismatch");
  }

  await injectAndWait("/a", /✅ Agent mode aktiv\./);

  await injectAndWait("/n", /✅ Ny kontext aktiv\./);

  await injectAndWait(task, /✅ Kör igång/);
  await waitForSelfTest(/✅ Klart\./, 120000);

  const exists = fs.existsSync(targetFile);
  if (!exists) {
    throw new Error(`expected file missing: ${targetFile}`);
  }
  const content = await fsp.readFile(targetFile, "utf8");
  if (!content.includes("Hej från CodexWA smoke test.")) {
    throw new Error("file content mismatch");
  }

  await appendEvent("self_test_passed", { target_file: targetFile });
  try {
    await Promise.race([
      sendText("✅ Self-test PASS."),
      new Promise((_, reject) => setTimeout(() => reject(new Error("self-test pass ack timeout")), 5000))
    ]);
  } catch {
    // do not fail the suite if final WhatsApp ack cannot be delivered
  }
}

async function connectWhatsApp() {
  const auth = await useMultiFileAuthState(PATHS.authDir);
  const logger = pino({ level: "warn" });

  sock = makeWASocket({
    auth: auth.state,
    printQRInTerminal: false,
    logger,
    markOnlineOnConnect: false
  });

  sock.ev.on("creds.update", auth.saveCreds);
  sock.ev.on("connection.update", async (update) => {
    if (update.qr) {
      qrcode.generate(update.qr, { small: true });
      await appendEvent("qr_generated");
    }
    if (update.connection === "open") {
      ownJid = normalizeJid(sock.user?.id);
      controlJid = ownJid;
      controlJids = new Set([ownJid, normalizeJid(sock.user?.lid)].filter(Boolean));
      await appendEvent("wa_connected", { own_jid: ownJid });
      if (CHECK_ONLY) {
        console.log("ok");
        process.exit(0);
      }
      if (PAIR_ONLY) {
        console.log(`Paired: ${ownJid}`);
        process.exit(0);
      }
    }
    if (update.connection === "close") {
      const shouldReconnect =
        update.lastDisconnect?.error?.output?.statusCode !== DisconnectReason.loggedOut;
      await appendEvent("wa_disconnected", {
        should_reconnect: shouldReconnect,
        reason: String(update.lastDisconnect?.error || "")
      });
      if (shouldReconnect) {
        setTimeout(connectWhatsApp, 2000);
      } else {
        process.exit(1);
      }
    }
  });

  if (PAIR_ONLY && CONFIG.pairingPhone && !auth.state.creds.registered) {
    setTimeout(async () => {
      try {
        const code = await sock.requestPairingCode(CONFIG.pairingPhone);
        console.log(`PAIRING_CODE=${code}`);
        await appendEvent("pairing_code_generated", { phone_suffix: CONFIG.pairingPhone.slice(-4) });
      } catch (err) {
        await appendEvent("pairing_code_error", { error: String(err?.stack || err) });
      }
    }, 2500);
  }

  sock.ev.on("messages.upsert", async (event) => {
    if (event?.type && event.type !== "notify") {
      return;
    }
    const messages = event?.messages || [];
    for (const msg of messages) {
      try {
        const text = parseMessageText(msg);
        const key = msg?.key || {};
        notifySelfTestWaiters(text, normalizeJid(key.remoteJid), Boolean(key.fromMe));
        await processIncoming(msg);
      } catch (err) {
        await appendEvent("process_message_error", { error: String(err?.stack || err) });
      }
    }
  });
}

async function main() {
  await bootstrapFs();
  await appendEvent("service_started", {
    mode: state.mode,
    workdir: CONFIG.workdir,
    pair_only: PAIR_ONLY,
    check_only: CHECK_ONLY
  });
  await connectWhatsApp();
  if (SELF_TEST) {
    for (let i = 0; i < 30; i += 1) {
      if (sock && controlJid) break;
      await new Promise((r) => setTimeout(r, 1000));
    }
    if (!sock || !controlJid) {
      throw new Error("self-test could not establish control chat");
    }
    await runSelfTestSuite();
    process.exit(0);
  }
}

main().catch(async (err) => {
  try {
    await appendEvent("fatal_error", { error: String(err?.stack || err) });
  } catch {
    // no-op
  }
  console.error(err);
  process.exit(1);
});
