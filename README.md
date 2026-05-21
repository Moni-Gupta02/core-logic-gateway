# Document Automation — Core Logic Pipeline

Turn messy product input (calls, WhatsApp, email, Slack) into **structured, engineering-ready core logic** and keep it synchronized across a canonical Markdown file, an optional Google Doc, and PostgreSQL.

This is the intake layer for requirements: not a ticket system, not Redmine—**a single source of truth for what must be built**, organized as Planning → Feature → Todo/Bug, with traceable source tags and optional Gemini refinement.

---

## What problem this solvesP

Product and ops conversations rarely arrive as clean specs. This project:

1. **Captures** raw requirement text (CLI or Slack `/req`).
2. **Refines** it into technical bullets (Gemini when configured; local heuristics as fallback).
3. **Persists** under the correct Planning and Feature hierarchy.
4. **Syncs** to `Core_Logic.md` and, when configured, a tab-per-Planning Google Doc.
5. **Indexes** requirements in Postgres for search and reuse of existing planning/feature titles.

The output is meant for engineers and architects: concrete changes (APIs, validation, UX copy, failure modes), not manager-speak.

---

## Architecture

```mermaid
flowchart LR
  subgraph intake [Intake]
    Slack["Slack /req"]
    CLI["core_logic_doc.mjs"]
  end

  subgraph refine [Refinement]
    Gemini["gemini_core_logic.mjs"]
    Local["Local enhance fallback"]
  end

  subgraph storage [Storage]
    MD["Core_Logic.md"]
    GDoc["Google Docs"]
    PG["PostgreSQL"]
  end

  Slack --> Gemini
  Slack --> Local
  CLI --> Gemini
  Gemini --> MD
  Slack --> MD
  CLI --> MD
  MD --> GDoc
  Slack --> PG
```

| Component | Role |
|-----------|------|
| `slack_app.mjs` | Bolt app: `/req` command, approval modal, DB + doc orchestration |
| `core_logic_doc.mjs` | Markdown builder, Google Doc sync, interactive/non-interactive `add` |
| `gemini_core_logic.mjs` | Shared Gemini prompt and model fallback (503 / model discovery) |
| `db.mjs` | Planning / feature / requirement persistence and fuzzy title search |
| `Core_Logic.md` | Human-readable canonical document (version in git or local) |

---

## Document model

Hierarchy is fixed and intentional:

```
### Planning: <milestone>
#### Feature: <area>
**Core logic — Todos**
- [whatsapp|call|email|other] <technical bullet>
**Core logic — Bugs**
- [source] <technical bullet>
```

- **Planning** — delivery milestone or theme.
- **Feature** — concrete capability under that planning.
- **Todos / Bugs** — implementation work, tagged with **source** for auditability.

---

## Prerequisites

- **Node.js** 20+ (ES modules)
- **npm**
- For Slack: a Slack app with Bot Token, Signing Secret, slash command `/req`, Request URL pointing at this service
- For Gemini: [Google AI Studio](https://aistudio.google.com/) API key
- For Google Docs (optional): Google Cloud project, Docs API enabled, OAuth client JSON + token
- For DB (optional but used by Slack): PostgreSQL 14+ with `pgcrypto` and `pg_trgm`

---

## Quick start

```bash
cd document-automation
npm install
cp .env.example .env   # create and fill — see Configuration
```

**CLI only (no Slack):**

```bash
npm run core-logic -- init -f ./Core_Logic.md --project "My Product" --planning "Q2 Payments"
npm run core-logic -- add -f ./Core_Logic.md
```

**Slack bot:**

```bash
npm run slack
# Expose PORT (default 3000) via ngrok or your reverse proxy; set Slack Request URL to https://<host>/slack/events
```

On approve, the bot runs `core_logic_doc.mjs add` (Gemini runs again if `GEMINI_API_KEY` is set), writes `Core_Logic.md`, optionally updates Google Doc, and inserts a row in `requirements`.

---

## Configuration

Copy environment variables into `.env` (loaded via `dotenv`). **Never commit `.env`** or credential JSON files.

### Required for Slack

| Variable | Description |
|----------|-------------|
| `SLACK_BOT_TOKEN` | Bot token (`xoxb-...`) |
| `SLACK_SIGNING_SECRET` | Signing secret from Slack app settings |
| `PORT` | HTTP port (default `3000`) |

### Core paths

| Variable | Default | Description |
|----------|---------|-------------|
| `CORE_LOGIC_FILE` | `Core_Logic.md` | Markdown file the bot updates |
| `CORE_LOGIC_PROJECT` | `Core Logic` | Project name used when auto-initializing the file |

### Gemini (recommended)

| Variable | Default | Description |
|----------|---------|-------------|
| `GEMINI_API_KEY` | — | Enables refinement in CLI and Slack |
| `GEMINI_MODEL` | `gemini-2.5-flash` (Slack), `gemini-pro-latest` (CLI) | Model id; may include `models/` prefix |
| `GEMINI_REFINE_BULLETS_ALWAYS` | `1` | Set to `0` to skip bullet refinement in Slack (saves quota) |
| `GEMINI_PROPOSE_TITLES_ALWAYS` | `0` | Set to `1` to let Gemini suggest planning/feature titles |
| `GEMINI_DEBUG` | `0` | Set to `1` for verbose Gemini logs in Slack |

Refinement **transforms** input into technical bullets; it does not copy lines verbatim. After Gemini, only light cleanup runs; without Gemini, template-based local enhancement applies.

List models available to your key:

```bash
npm run core-logic -- gemini-models
```

### Google Docs (optional)

| Variable | Description |
|----------|-------------|
| `GDOC_ID` | Document id from the Google Doc URL |
| `GDOC_CREDENTIALS` | Path to OAuth client JSON |
| `GDOC_TOKEN` | Path to OAuth token cache (default `./gdoc.token.json`) |

First-time OAuth: run an `add` or `sync-gdoc-create` with `--credentials` and `--doc-id`; complete the browser flow when prompted.

### PostgreSQL (optional)

| Variable | Description |
|----------|-------------|
| `DATABASE_URL` | Postgres connection string; if unset, DB features are skipped |

Schema is applied automatically on Slack startup via `initSchema()` in `db.mjs`. You can also apply `sql/schema.sql` manually in a fresh database.

### Debug

| Variable | Description |
|----------|-------------|
| `ENHANCE_DEBUG` | `1` — log local bullet enhancement before/after |
| `DEBUG_DB_MATCH` | `1` — log planning/feature resolution from DB |

---

## Slack: `/req` command

Submit requirements from any channel where the bot is installed.

### Format A — key-value (recommended)

```text
planning - Mongo bulkWrite pricing updates
feature - User feedback copy
worktype - todo
source - call
description -
Refine user feedback messages for bulk pricing updates
Show progress and partial failure details
```

### Format B — header line

```text
Payments Q2 | Refund API | todo | call
Add idempotent refund endpoint
Return 409 on duplicate client reference
```

### Format C — freeform

Plain sentences; the bot infers planning/feature titles (DB match → optional Gemini titles → heuristic). Use when you are exploring and will fix titles in the approval modal.

### Flow

1. User runs `/req` with text.
2. Bot parses input, resolves planning/feature (Postgres fuzzy match when `DATABASE_URL` is set).
3. Gemini refines bullets when `GEMINI_API_KEY` is set and `GEMINI_REFINE_BULLETS_ALWAYS` is not `0`.
4. **Approval modal** — edit planning, feature, type, source, and bullets before commit.
5. On submit: update `Core_Logic.md`, optional Google Doc, insert `requirements` row.

Health check: `GET /` or `GET /health` → `200 OK`.

---

## CLI: `core_logic_doc.mjs`

```bash
node core_logic_doc.mjs --help
```

| Command | Purpose |
|---------|---------|
| `init` | Create or overwrite `Core_Logic.md` skeleton |
| `add` | Interactive or scripted append under Planning → Feature |
| `sync-gdoc-create` | Push local markdown structure into Google Doc tabs |
| `gemini-models` | List models your API key can call |
| `cleanup-gdoc-tab` | Repair formatting on a single Planning tab |

**Non-interactive add** (used by Slack):

```bash
node core_logic_doc.mjs add --no-interactive \
  -f ./Core_Logic.md \
  --planning-title "Payments Q2" \
  --feature-title "Refund API" \
  --bucket todo \
  --source call \
  --bullet "Add idempotent refund endpoint"
```

Skip Gemini: `--no-gemini`. Debug: `--debug-gemini`.

---

## Project layout

```
document-automation/
├── core_logic_doc.mjs      # Markdown + Google Docs CLI
├── slack_app.mjs           # Slack Bolt integration
├── gemini_core_logic.mjs   # Shared Gemini refinement
├── db.mjs                  # Postgres access layer
├── sql/schema.sql          # Reference schema (also embedded in db.mjs)
├── Core_Logic.md           # Generated / maintained document
├── package.json
└── README.md
```

Credential artifacts (keep local, gitignored):

- `.env`
- `gdoc.credentials.json`, `gdoc.token.json` (names vary per your config)

---

## Operations

**Restart Slack after env or code changes.**

```bash
npm run slack
```

**Gemini returns raw or duplicate text**

- Confirm `GEMINI_REFINE_BULLETS_ALWAYS=1` (or unset).
- Set `GEMINI_DEBUG=1` and watch for `[GEMINI] refineBullets: failed`.
- On 503/high demand, the shared module tries alternate models with backoff; set `GEMINI_MODEL=gemini-2.5-pro` if flash is overloaded.

**Google Doc not updating**

- Verify `GDOC_ID`, `GDOC_CREDENTIALS`, valid `GDOC_TOKEN`.
- Check server log for `core_logic_doc.mjs` stderr after modal submit.

**DB not matching titles**

- Ensure `DATABASE_URL` is set and reachable.
- Use `DEBUG_DB_MATCH=1` to inspect resolution.

---

## Security

- Treat `.env`, Slack tokens, Gemini keys, and Google OAuth files as secrets.
- Run the Slack receiver behind HTTPS only.
- Restrict database credentials to least privilege.
- Review refined bullets in the modal before approve—automation assists; humans own what ships.

---

## Scripts

| npm script | Command |
|------------|---------|
| `npm run core-logic -- <args>` | `node ./core_logic_doc.mjs <args>` |
| `npm run slack` | `node ./slack_app.mjs` |

---

## License

Private project — internal use unless otherwise specified.
