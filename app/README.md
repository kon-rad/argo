# Zovo application

The app runs the company workspace. Use the React UI or the [Zovo CLI](../docs/cli.md) to organize teams, assign work, inspect runs and find the decisions behind them.

```bash
zovo start
zovo status
zovo org agents
zovo board list
zovo projects report
```

These commands assume a configured vault and roster. See [local setup](../docs/onboarding/02-set-up-your-vault.md) for a new installation.

Markdown holds the team’s documents. PostgreSQL holds both a rebuildable search index and operational records including cards, messages and memory. **Back up both stores.**

## Relationship to the vault

This app is part of the **Zovo engine** repo. Your notes live in your own vault, usually a private git repo, which includes the engine as a submodule at `.zovo/`:

```
my-vault/                    ← your vault (private). Notes, .env, your own rules and skills.
├── Areas/  Projects/  …     ← notes
├── .env                     ← settings and credentials. Read by the app, never copied into it.
└── .zovo/            ← the engine (this repo), pinned to a version
    └── app/                 ← THIS APP
```

The link between them is one config value, `VAULT_ROOT`. By default the app finds the vault two levels up (`<vault>/.zovo/app`), or one level up when the engine is checked out on its own. Point it anywhere and the app indexes that vault instead. Nothing is duplicated: the app reads note content into Postgres as an index and only writes a note when you save it in the editor.

Obsidian skips dot-folders, so `.zovo/` (and its `node_modules`) never shows up in Obsidian's search.

---

## Tech stack

### Runtime and language

| | | Why |
|---|---|---|
| **Node** | 22 LTS | Native `fetch`, `AbortSignal.timeout`, stable ESM |
| **TypeScript** | 5.9, `strict` | NodeNext resolution; `.js` extensions in relative imports |
| **Module system** | ESM throughout | `"type": "module"` in every package |
| **Workspaces** | npm workspaces | `server` and `web`; all scripts live in the root `package.json` |

### Data layer

| | | Why |
|---|---|---|
| **Database** | PostgreSQL 15 (Homebrew) | Already running locally; no Docker daemon needed for a single-user app |
| **Vectors** | [pgvector](https://github.com/pgvector/pgvector) 0.8.1, HNSW, cosine | Embeddings live in the same database as the notes, so a deleted file drops its vectors in the same transaction. A separate vector store would need a second daemon and could drift out of sync |
| **Query layer** | `pg` driver + hand-written SQL — **no ORM** | Full-text ranking and vector search are the core features, and both are expressed as SQL an ORM would only wrap. The trade-off is deliberate: no compile-time schema types, in exchange for `ts_rank_cd`, `ts_headline`, `websearch_to_tsquery`, `DISTINCT ON` and `<=>` written directly |
| **Migrations** | `node-pg-migrate`, plain SQL up/down | Versioned schema, no codegen step |
| **Validation** | Zod 4 | At the HTTP boundary and on every source config |

Full-text search uses a generated `tsvector` column with weighted title and body, indexed with GIN. Vector search uses an HNSW index (`m=16, ef_construction=64`) over `vector(1024)`.

### Server

| | |
|---|---|
| **HTTP** | Express 5, REST/JSON, bound to `127.0.0.1` only |
| **Jobs** | In-process serial queue; progress in an `ingest_runs` table |
| **Connectors** | `{ id, configSchema, run(ctx) }` — `vault` and `embeddings` ship today |

In `local` mode there is no authentication: the server binds loopback only, and localhost *is* the security boundary. Binding `0.0.0.0` would publish the whole vault to the network.

### Embeddings

| | | Why |
|---|---|---|
| **Default model** | `intfloat/multilingual-e5-large-instruct` via Together AI | 1024 dimensions, 512-token window. As of 2026-08-27 it is the only embedding model Together still serves serverless |
| **Local alternative** | Ollama (`nomic-embed-text`, `bge-m3`) | Set the embeddings source `provider` to `ollama`. Nothing leaves the machine; works the same on an Ubuntu server |
| **Chunking** | Heading-aware, ~400 tokens, 60-token overlap | Chunks never straddle a section; code fences are never split unbalanced |
| **Query prefix** | Per model family | e5-instruct, e5 and bge each want a different query-side prefix. Omitting it costs recall and raises no error |
| **Chunk context** | Optional, `contextualize: true` on the source | A chat model writes one line placing each chunk in its note; it is embedded and keyword-indexed with the chunk (contextual retrieval, see `docs/rag.md`) |
| **Chunk `tsv`** | Generated column, GIN | The chat's retrieval fuses keyword and vector ranks at chunk level in one SQL statement |

### Frontend

React 19 · Vite 8 · TanStack Query 5 · React Router 7 · Tailwind 4 · `react-markdown` 10 + `remark-gfm` with a custom remark plugin that turns `[[wikilinks]]` into in-app navigation.

#### Tables on a phone

Under 768 px a data table is not left to squeeze or to scroll the page. It goes through `web/src/components/DataTable.tsx` and picks one of two patterns; at desktop width it is the plain table it always was.

| `phone=` | On a phone | Use it when |
|---|---|---|
| `cards` | Each row is a card, each cell a tile under its column name. Every column is shown | Rows are read one at a time (a run, a session, a transaction) |
| `scroll` | The table keeps its grid in its own sideways scroller: first column pinned, a "swipe sideways" hint and an edge fade while columns are off screen, focusable so arrow keys scroll it | Rows are compared down a column (tokens by model, days, query results) |

Never hide a column to make a table fit. A small table that fits a phone as it is (two or three short columns) may stay a plain `<table>`: add it to the short list in `web/test/tables-audit.test.ts`, which fails on any table that is neither. The Board is not a table: on a phone one column fills most of the screen, the next shows at the edge, and a "Jump to column" select goes to any of them.

### Testing

Use `npm run test:all` for the full Vitest suite. It rebuilds the test schema from migrations, so use an isolated PostgreSQL test database. The default `npm test` runs a placeholder. See [suite status](../docs/disabled-tests.md).

The table layouts are also checked in a real browser, at 375, 390, 800 and 1440 px, with no server and no database (Vite plus fake `/api` answers from `web/test/fixtures/`). Besides each table, every view must not scroll sideways: any box inside `<main>` that does has to hold one table, code block or tab strip, or carry `data-scroll-scope` (the board's columns). Not part of `npm test` or CI:

```sh
npm run e2e:install -w web   # once: a headless Chromium inside node_modules
npm run e2e:tables -w web    # screenshots land in web/e2e/shots/
```

With a Playwright server elsewhere (`PW_TEST_CONNECT_WS_ENDPOINT`, say a browser in a container), set `TABLES_BROWSER_HOST` to the name that browser reaches this machine by: Vite then listens on every interface and allows that host. To compare desktop pixels with another revision, see the top of `web/e2e/mobile-tables.pw.ts`.

---

## Search

Three modes, all on `GET /api/search`:

| Mode | What it does | When it wins |
|---|---|---|
| `keyword` | Postgres full-text with `websearch_to_tsquery` | Exact words, quoted `"phrases"`, `-exclusions`. Also the only mode that finds images and PDFs, by filename |
| `semantic` | Nearest neighbours over embedded chunks | Finds notes that never use your words |
| `hybrid` | Both, fused by reciprocal rank | The best default when you are not sure |

Hybrid uses **reciprocal rank fusion** (`k=60`) rather than blending scores. `ts_rank_cd` and cosine similarity are on unrelated scales; normalising one onto the other is a fudge factor that needs re-tuning whenever the corpus changes. Ranks are directly comparable. If the embedding provider is unreachable, hybrid degrades to keyword-only and says so in the response rather than failing.

---

## Getting started

Requires Node 22, PostgreSQL 15, and pgvector.

```bash
# pgvector must be built against the SAME Postgres the server talks to.
# Homebrew's bottle targets the default formula, which may not be yours.
git clone --branch v0.8.1 https://github.com/pgvector/pgvector.git
cd pgvector && make PG_CONFIG=$(brew --prefix postgresql@15)/bin/pg_config
make install PG_CONFIG=$(brew --prefix postgresql@15)/bin/pg_config

createdb secondbrain
cd app && npm install && npm run migrate:up
npm run build && npm start
```

Configuration comes from the **vault-root** `.env`, never a copy inside the engine:

| Variable | Default | Purpose |
|---|---|---|
| `VAULT_ROOT` | the vault around `.zovo/` | Which vault to index |
| `MODULES` | empty | Optional features, comma separated; see the table below |
| `OWNER_NAME` | `owner` | Your name in the authenticator app and on the Agents board |
| `DEV_LOG_PATH`, `DOCS_PATH` | unset | Vault-relative notes the nav links to; unset hides the link |
| `ROBOT_LAUNCH_SCRIPT` | unset | Local only: a script the robot button runs |
| `ARCHIVE_SSH_HOST` | unset | ssh alias of a server to pull Hermes archives from; unset skips the pull |
| `REMOTE_HERMES_USER`, `REMOTE_HERMES_HOME` | `hermes`, `~hermes/.hermes` | Where Hermes lives on that server |
| `RING_PULL_SSH_HOST` | unset | ssh alias of the server whose ring tables a local copy mirrors |
| `DATABASE_URL` | `postgres://localhost:5432/secondbrain` | |
| `PORT` | `5123` | |
| `TOGETHER_API_KEY` | — | Optional. Without it, semantic search reports 503 and everything else works |
| `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `OPENROUTER_API_KEY` | — | chat module: a provider is offered when its key is set (Together's key counts too; Ollama needs none) |
| `RERANK_URL`, `RERANK_API_KEY`, `RERANK_MODEL` | — | chat module: a Cohere-compatible reranker for retrieval; unset keeps the switch off |
| `OLLAMA_URL` | `http://127.0.0.1:11434` | For the local embedding provider |
| `OLLAMA_MACHINES` | unset | chat module: connected computers running Ollama, `name=url` pairs (`box1=http://192.0.2.10:11434,box2=...`); each is a provider `ollama-<name>` with its models discovered live |
| `ORG_OWNER` | `owner` | org module: your name on the agent message board (the human agent) |
| `TTS_URL`, `TTS_MODEL` | `http://127.0.0.1:8880`, Kokoro | voice module: the local OpenAI-compatible speech server |
| `INDEXER` | `on` | `off` on a machine that uses another machine's database: it then never scans or embeds |
| `SECONDBRAIN_SETTINGS` | `<vault>/secondbrain.json` | Where the structured settings below live |

### Modules

The [seven core features](../docs/addons.md) ship with the app. Optional add-ons mount routes and navigation when enabled. This table covers both groups.

| Module | What it adds |
|---|---|
| `ring` | The Ring page: wearable ring data a client pushes in |
| `agents` | Agents and Cron pages over an agent-hub (Claude chats and Hermes history) and over `zen-agent serve` (zen-agent chats with a live trace; `ZEN_AGENT_URL`, `ZEN_AGENT_TOKEN`) |
| `projects` | A tracker of areas and projects (divisions, stages, verifications, archive) on `/areas` and `/projects`, `zovo areas` and `zovo projects`, a kiosk feed and a rendered markdown report |
| `org` | An agent company's message board on `/org` (`zovo org`): channels, DMs, wakeups for a dispatcher, row-level security per agent |
| `board` | The kanban board on `/board` (`zovo board`): cards next to the tracker and the org, written through `board_*` SQL functions, claimed and finished by lanes, reachable from any machine with a per-device token (see `docs/board-design.md`) |
| `usage` | A ledger on `/usage`, with manifest-selected Claude Code/Codex subscription quotas, API credit balances and configurable sections; also the ingest route each machine's agent ledger syncs to (below) |
| `observatory` | Optional evidence coverage/window/detail API and pure deterministic replay; see `docs/observatory.md` |
| `skills` | Skill library, agent x skill assignments from a Git policy, reviewed draft/change workflow, verified per-machine deployments and acknowledgements on `/skills` (`cli-skills`); legacy behaviour until the policy says `mode: managed`; see `docs/skills.md` |
| `summaries` | One summary per finished agent session (the Summaries tab of `/usage`, `zovo summarize`, the summarize timer); see `docs/summaries.md` |
| `map` | A 3D brain map of the vault on `/map`, with a lean kiosk view and daily metrics |
| `tv` | A player for rendered video episodes kept in the vault, on `/tv` |
| `voice` | Read a note aloud through a local speech server (never on a server) |
| `livestream` | A minute poller of your YouTube, Twitch and Kick channels and a public summary JSON |
| `chat` | A chat panel that answers questions from retrieved passages, with citations; any provider's model; org agents as personas (see `docs/rag.md`) |
| `uploads` | Upload files of 1 GB to 50 GB from any browser on `/uploads`: resumable chunks straight to Backblaze B2, filed into a vault folder you choose with a description, optionally pulled onto a second machine (see `docs/uploads.md`) |
| `media` | A gallery of every image, video and audio file in the vault on `/media`, with a lightbox player; `.b2.md` stubs play from B2 where the original isn't on disk |
| `garden` | A nightly gardener (`zovo garden`) that catalogues every folder as a shelf, archives stale projects, proposes stale areas, normalises names and writes a report; shadow mode by default (see `docs/garden.md`) |

#### Where a feature lives

A core feature owns its server code under `server/src/features/<name>/`: `manifest.ts` describes its navigation and operations, `routes.ts` mounts its real Express routers, `service.ts` or `service/` holds domain logic, and `cli.ts` implements its command line. Database migrations remain in `db/migrations/`, and the browser page remains in `web/src/routes/<name>/`.

### Agent ledger (every machine that runs agents)

Each machine that runs Claude Code or Hermes keeps its own record of every turn (prompts, responses, thinking, tool calls and results, tokens, model, provider) in a local SQLite file, and syncs it to the server when it can reach it. Offline, nothing is lost: rows wait locally until the server confirms them. It runs on macOS, Linux and Windows with Node 22.5 or later and nothing else.

```bash
# On the server (usage module on): a token for the machine, shown once
zovo ingest-device add laptop-2 --display "Second laptop" --kind laptop
# Build the one-file bundle, copy it to the machine, install it there
app/bin/build-ledger.sh            # -> server/dist/ledger/ledger.mjs
node --no-warnings ledger.mjs install --server https://brain.example.com --token sbd_… --host laptop-2
node --no-warnings ledger.mjs status
```

`install` writes `ledger.json` (0600, it holds the token) next to `ledger.db` in the OS data folder (macOS `~/Library/Application Support/secondbrain`, Linux `$XDG_DATA_HOME/secondbrain`, Windows `%LOCALAPPDATA%\secondbrain`; `SB_LEDGER_DIR` overrides) and schedules `ledger run` every two minutes (launchd, a systemd user timer, or Task Scheduler). Options: `--hermes <dir>[=<label>]` for each Hermes home (default `~/.hermes`), `--claude-dir`, `--redact-env <file>` (repeatable) for env files whose secret-named values are removed before anything leaves the machine (the server only knows its own keys; an unreadable file stops the sync rather than send unredacted), `--retain-days N` to drop synced turns older than N days on a small disk, `--proxy` for the Claude Code capture proxy, and `--ollama-proxy` for the local Ollama capture proxy. `SB_LEDGER_TOKEN` overrides the stored token.

**Capture proxy (optional).** Claude Code doesn't write its system prompt or tool definitions to disk. With `--proxy`, a local pass-through proxy runs as a service and `env.ANTHROPIC_BASE_URL` in `~/.claude/settings.json` points new Claude Code sessions at it: it forwards every request unchanged, never records headers, and keeps each Messages call with the system prompt, tools and messages stored once by hash. If it stops answering, the next `ledger run` takes Claude Code off it; `ledger proxy-off` does that by hand.

`--ollama-proxy` starts a second listener and prints its base URL (default `http://127.0.0.1:11435`). Point an Ollama or OpenAI-compatible caller at that URL to record native chat, generation and embedding calls plus OpenAI-compatible chat, completion and embedding calls. The listener forwards to `http://127.0.0.1:11434` by default; `--ollama-listen` and `--ollama-upstream` override the two addresses without reconfiguring Ollama. Only calls aimed at the proxy are recorded.

**Hermes tokens per request.** Hermes keeps only session totals. The plugin in `harness/hermes/usage-ledger/` appends one JSON line per model request (tokens, model, provider, timing, and a match key: the response's tool-call ids or a hash of its text, never the text) to `<hermes home>/usage/calls-YYYY-MM-DD.jsonl`. Install it in every home and profile with `harness/hermes/install-usage-ledger.sh <hermes-home>...`, then restart the gateway. The ledger, `zovo agents-sync` and the Mac archive run read those files into `usage_calls` (source `hermes` or `hermes:<profile>`), and the session view puts each call's tokens on the response it made. Usage totals still take Hermes from its own session counters. Known gaps: Hermes runs one hook per turn at a time, so a second side call finishing at the same moment in the same turn is skipped (Hermes logs a warning); side calls with no session (idle gateway work) are not recorded. With `--proxy`, the ledger syncs only when `--redact-env` is set, because proxy captures are stored by content hash and can't be redacted afterwards.

Upgrade the server before the machines: a ledger newer than the server may send rows the server doesn't know yet; they are kept and retried (`ledger requeue` retries them at once).

### `secondbrain.json`

Settings that don't fit one env line live in the vault, in `secondbrain.json` at its root. Every section is optional. Invalid JSON is reported and ignored; a schema-invalid section is reported and reset to its defaults without discarding valid sections. `vault-template/secondbrain.example.json` shows each one.

| Key | Used by | Holds |
|---|---|---|
| `goalsFile`, `missionFile` | projects, map | Your goals note (tables of `\| W1 \| Goal \| Measure \| Due \| Status \|`) and mission note |
| `map.divisionFolders`, `map.missionFolders` | map | Which folders belong to which division when no project claims them |
| `metrics` | map | The numbers the map tracks, each with a `collect` source (YouTube, X, Instagram, a Base balance) or a `sum` of others |
| `tv.episodesDir`, `tv.shows` | tv | Where episodes live (default `tv/episodes`) and each show's name |
| `livestream.youtube`, `.twitch`, `.kick` | livestream | Your channel on each platform |
| `uploads.destinations`, `uploads.m1Dir` | uploads | Folder presets for the Uploads page (label, vault path, keywords) and where the second machine files its copy |
| `usage.subscriptions`, `usage.credits`, `usage.sections` | usage | Which subscription quotas, prepaid balances and page sections appear; provider lists default to empty |
| `projects.reportFile` | projects | Where `zovo areas render` writes the report (default `projects.md`) |
| `areas.reviewDir` | projects | Folder `zovo areas review` writes the weekly review to (default `Areas/weekly-review`) |
| `garden.*` | garden | Shelf roots, archive folder, catalog and report paths, age thresholds, caps, pinned shelves, `apply` |

Then `zovo vault scan` to build the index and `zovo vault embed` to build the vector index. Every setting: [docs/configuration.md](../docs/configuration.md).

---

## Remote access (a server)

The same app can run on a server over a checkout of your vault that a git sync keeps current. `DEPLOYMENT=server` switches it into internet-facing mode:

| | Local (`local`) | Server (`server`) |
|---|---|---|
| Who can reach it | loopback only | anyone, via Caddy on 443 |
| Login | none | password + authenticator code |
| Robot launcher, HTTP shutdown | mounted (if configured) | not mounted |
| 500 error text | shown | logged only |
| Rescan + re-embed | a button | every `SCAN_INTERVAL_MINUTES` |

**Auth design.** One user. Password hashed with scrypt (128 MiB, verified one at a time), plus RFC 6238 TOTP with single-use codes. Both factors are always checked and failures share one message. Sessions are random 256-bit tokens in a `__Host-` cookie (HttpOnly, Secure, SameSite=Strict); only their SHA-256 is stored. They end after 7 idle days or 30 days total, and `POST /api/auth/logout-all` kills every device. Five failures lock an IP out for 15 minutes, and 100 failures an hour lock everyone out. Every mutating request must carry the right `Origin`. Passkeys would beat TOTP but WebAuthn refuses bare IP addresses, so they need a domain.

**Deploy.**

```
zovo auth-setup        # locally: prompts for a password, enrols the authenticator, prints the env lines
app/deploy/deploy.sh          # ships source, installs Node/Postgres+pgvector/Caddy, builds, migrates, restarts
ssh <your server> 'nano /etc/secondbrain/env && systemctl restart secondbrain'   # first time only: paste the lines + TOGETHER_API_KEY
```

`deploy.sh` reads its settings from your vault `.env` (or the environment): `DEPLOY_HOST` (ssh destination with root), `DEPLOY_PUBLIC_HOST` (domain or IP), `DEPLOY_VAULT_DIR` (vault checkout on the server), and optionally `DEPLOY_APP_USER`, `DEPLOY_APP_DIR`, `DEPLOY_HERMES_HOME`, `EXTRA_CADDY_IMPORT` (comma separated), `DEPLOY_REDIRECT_FROM` (e.g. the bare IP, redirected to the public host), `DEPLOY_PAUSE_FILE`, `DEPLOY_EMBED=1` and `DEPLOY_DB_BACKUP=1`. `DEPLOY_MODULES` (else `MODULES`) decides which timers it installs; keep it the same as `MODULES` in the server's env file. See the header of `deploy/deploy.sh`, and [docs/deployment.md](../docs/deployment.md).

Editing: the Edit button on any text file saves through `PUT /api/file/source`. It uses an optimistic lock (the file's sha256 when you opened it), so a change the Hermes agent, Obsidian or the git sync made meanwhile comes back as a 409 and is never overwritten. The write goes to a temp file and is then renamed into place, and the file is reindexed immediately.

## Design invariants

These are enforced by tests and hold across the codebase.

- **Only the editor writes to a note**, through `PUT /api/file/source` with an optimistic lock (below). Scans, embeds and every other route are read-only over vault content.
- **A no-change re-scan issues zero writes** to `vault_files`, `vault_links`, `vault_tags` — and a no-change re-embed issues zero writes to `vault_chunks` and makes zero API calls.
- **The index is the allowlist.** `/api/raw` and `/api/file` reject `..`, absolute paths and null bytes, resolve inside `VAULT_ROOT`, *and* require the path to exist in `vault_files`. Credentials (`.env*`, `*.pem`, `*.key`, …) are filtered during the walk, outside the configurable skip list, so they can never be indexed and therefore never served.
- **The scanner prunes directories by name at any depth**, never filtering files after walking. A leading slash anchors a rule to the vault root.
- **Snowflake IDs are `text`, never `bigint`** — they exceed JavaScript's safe integer range.
- **Search snippets are escaped before highlighting.** `ts_headline` splices markers into raw note text; the highlight is marked with control characters, escaped, and only then turned into `<b>`.
- **No secret reaches a log line, an API response, or a note.** Provider error text is scrubbed of anything credential-shaped before it is surfaced.

## Layout

| Path | |
|---|---|
| `server/src/features/` | Core manifests, commands and HTTP routes. Start at `registry.ts`. |
| `server/src/addons/` | Optional app modules, activation and extension loading |
| `server/src/hosts/` | Pairing, command execution and board workers |
| `shared/` | Contracts shared between UI and server |
| `server/src/connectors/vault/` | `walk` → `parse` → `scan` → `resolve` |
| `server/src/embeddings/` | `chunk` → `provider` → `embed` |
| `server/src/search.ts` | Keyword ranking |
| `server/src/semantic.ts` | Vector KNN and RRF fusion |
| `server/src/paths.ts` | The three-step path guard |
| `web/src/routes/` | Browse, Search, Sources |
| `db/migrations/` | Plain SQL |
| `bin/zovo` | The public CLI. It delegates to `bin/secondbrain` and the vault installer |

**Recorded tool outcomes.** Codex and Hermes tool results now decode structured output and recorded exit/outcome fields. Session detail distinguishes failure, success and unknown, and keeps recorded run failures separate. Existing archives can be rebuilt through scoped `zovo archive-steps --results --runtime codex|hermes` dry-run/replay without changing tokens. See [the replay and canary procedure](../docs/tool-result-replay.md).

### Themed roadmap

`zovo projects roadmap [path]` renders configured `roadmap.themes` from the master board and tracker into a markdown file. Themes select whole `areas`, individual `projects` as `area/project`, card IDs, or title keywords. Configure `roadmap.boards` with existing board slugs and `roadmap.file` with the output path. Unknown boards or a failed read stop without writing. Existing handwritten files are never replaced. The projects manifest installs the hourly roadmap timer.

### Usage session filters

On Usage → Sessions, search by full or partial session ID, title, or transcript text. Select **cron jobs** to show sessions with a recorded cron launch trigger or Hermes cron source. Filters apply within the selected time range and can be combined. Sessions without recorded cron attribution are not included.
