# CodexWA Gateway

WhatsApp (`Message yourself`) till Codex CLI, byggt för att köra stabilt som systemd-tjänst.

## Funktioner

- Self-chat only: processar bara meddelanden där `fromMe=true` och `remoteJid == SELF_JID`.
- Styrkommandon i chatten: `/s`, `/n`, `/p`, `/a`, `/r` (`/restart`).
- En körning i taget (ingen kö), med timeout per jobb.
- Persistens i `CODEXWA_DATA_DIR`:
  - `wa-auth/`
  - `state.json`
  - `jobs/`
  - `logs/events.log`
- Kör Codex jobb med sandbox/approval-flaggor från wrappern.

## Krav

- Node.js 20+
- Codex CLI installerad och inloggad (`codex login`)
- En WhatsApp-enhet för Linked Device pairing

## Projektstruktur

- `src/index.js` - huvudprocess
- `.env.example` - exempel på miljövariabler
- `systemd/codexwa.service` - exempel på systemd unit
- `wa-debug.js`, `whoami-debug.js` - felsökningsskript

## Miljövariabler

Kopiera först:

```bash
cp .env.example .env
```

Viktigast att sätta:

- `CODEXWA_DATA_DIR`
- `CODEXWA_WORKDIR`
- `CODEX_BIN`
- `CODEXWA_JOB_TIMEOUT_SECONDS`
- `CODEXWA_SEND_PROGRESS`
- `CODEXWA_CONTROL_THREAD`
- `CODEXWA_PAIRING_PHONE` (valfritt, för pairing code)

## Lokal körning

Installera beroenden:

```bash
npm install
```

Para WhatsApp första gången:

```bash
npm run pair
```

Alternativ med pairing code:

```bash
CODEXWA_PAIRING_PHONE=467XXXXXXXX npm run pair
```

Starta:

```bash
npm start
```

## WhatsApp-kommandon

- `/s` - status (mode, session, busy, token usage)
- `/n` - ny kontext (nollställer aktiv session + usage)
- `/p` - plan mode
- `/a` - agent mode
- `/r` eller `/restart` - nollställer session + restart av wrappern

## Drift med systemd

1. Justera paths i `systemd/codexwa.service`.
2. Installera servicefilen till `/etc/systemd/system/codexwa.service`.
3. Ladda om och starta:

```bash
sudo systemctl daemon-reload
sudo systemctl enable codexwa
sudo systemctl start codexwa
sudo systemctl status codexwa --no-pager
```

## Säkerhet

- Publicera aldrig `.env`, `wa-auth/`, `state.json`, jobbloggar eller eventloggar.
- Använd endast exempelvärden i dokumentation och servicefiler.
- Rotera token/nycklar direkt om de någonsin har exponerats.

## Licens

Ingen licens definierad ännu.
