# CodexWA Gateway

WhatsApp (`Message yourself`) till Codex CLI.

## Funktioner

- Self-chat only: processar endast meddelanden där `fromMe=true` och `remoteJid == SELF_JID`.
- Kommandon: `/s`, `/n`, `/p`, `/a`, `/r`.
- En körning i taget (ingen kö).
- Timeout per jobb (default `1200s`).
- Persistens i `CODEXWA_DATA_DIR` (default `/var/lib/codexwa`):
  - `wa-auth/`
  - `state.json`
  - `jobs/`
  - `logs/events.log`
- Kör Codex med `--sandbox danger-full-access --ask-for-approval never` per jobb.

## Struktur

- Kod: `src/index.js`
- Exempel på systemd service: `systemd/codexwa.service`
- Miljövariabler: `.env.example`

## Snabbstart

1. Installera beroenden:

```bash
npm install
```

2. Skapa miljöfil:

```bash
cp .env.example .env
```

3. Para WhatsApp (första gången):

```bash
npm run pair
```

Alternativ med pairing code:

```bash
CODEXWA_PAIRING_PHONE=467XXXXXXXX npm run pair
```

4. Starta lokalt:

```bash
npm start
```

## Drift med systemd

- Lägg servicefilen i `/etc/systemd/system/codexwa.service`
- Justera paths (`WorkingDirectory`, `EnvironmentFile`, `ExecStart`)
- Aktivera och starta:

```bash
sudo systemctl daemon-reload
sudo systemctl enable codexwa
sudo systemctl start codexwa
```

## Viktigt

- Publicera aldrig `.env`, `wa-auth/` eller data under runtime-katalogen.
- Om auth-state blir ogiltig: stoppa tjänsten, rensa `wa-auth/`, para om.
