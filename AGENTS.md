# AGENTS.md: rules for agents changing the secondbrain engine

This repo is the **public engine** of a personal second brain: the web app, the vault template, the agent harness (hooks) and generic skills. It is used by people who keep their own notes in a **private vault** that includes this repo as a git submodule at `.secondbrain/`. Read this file before changing anything here. Humans: see `CONTRIBUTING.md`.

## The one rule: nothing personal in this repo

Everything here must work for a stranger. Before you write a value, ask: would it differ between two users? If yes, it does not belong in the code.

| Kind of value | Where it goes |
|---|---|
| Secrets (keys, tokens, password hashes) | The user's vault `.env`, or `/etc/secondbrain/env` on a server. Add the variable name to `app/deploy/env.example` or `vault-template/env.example` (copied into vaults as `.env.example`) |
| Personal settings (hosts, origins, names, paths, enabled modules) | Same env files, read in `app/server/src/config.ts` with a default that works for a stranger, or the feature off |
| Personal rules for agents | The vault's `AGENTS.local.md` (never `vault-template/AGENTS.base.md`) |
| Personal guard rules | The vault's `.agents/guard.local.json` |
| Personal skills | The vault's own `.agents/skills/<name>/` |
| Notes, media, real data | The vault and its backups. Never here, not even as test fixtures: write fake data |

Never add: real names, hostnames, IP addresses (other than `127.0.0.1` and the RFC 5737 documentation ranges), email addresses, chat IDs, wallet addresses, or paths from someone's machine. `scripts/check-public.sh` and gitleaks run in CI and fail the PR if you do.

## Layout

| Path | What |
|---|---|
| `app/` | The web app: `server/` (Express, TypeScript), `web/` (React, Vite), `db/migrations/` (node-pg-migrate, SQL), `deploy/` (systemd, Caddy, deploy script), `bin/` (launcher CLI) |
| `vault-template/` | What `secondbrain-vault init` copies to start a new vault: PARA folders, `AGENTS.base.md`, `CLAUDE.md`, `.gitignore`, `.env.example` |
| `harness/` | Hooks shared by Claude Code and Hermes: `hooks/guard.py` (blocks dangerous tool calls), `hooks/devlog_gate.py` (asks for a dev log before finishing), Claude settings and the fact-checker agent |
| `skills/` | Generic skills in `SKILL.md` format, linked into a vault's `.agents/skills/` by `secondbrain-vault link-skills` |
| `tools/`, `bin/secondbrain-vault` | The vault CLI: `init`, `rules`, `link-skills` |
| `zen-agent/` | A standalone agent harness on the pi agent core (its own `package.json`, tests and README; imports nothing from `app/`): personas from the org roster, skills, swappable providers, kanban and knowledge tools, budgets, traces, the guard in process. Extractable to its own repo with `git subtree split` |
| `addons/` | Optional extras that run outside the app, each with its own README and tests. `tv-kiosk/`: a Raspberry Pi that shows the app full screen on a TV. `agent-dock/`: a macOS app and CLI that opens an org agent in a terminal |
| `scripts/check-public.sh` | The leak check |
| `docs/` | Architecture docs |

## Build and test

| What | Command |
|---|---|
| App tests (needs a local Postgres). The default `npm test` runs one placeholder while the suite is disabled ([docs/disabled-tests.md](docs/disabled-tests.md)); use `npm run test:all` for the real suite | `cd app && npm ci && npm run test:all` |
| App typecheck and build | `cd app && npm run build` |
| Python tests (harness, CLI, add-ons) | `python3 -m pytest harness tools addons` |
| zen-agent build and tests (no network, no keys) | `cd zen-agent && npm ci && npm test` |
| Leak check | `scripts/check-public.sh` (add your own private denylist at `~/.config/secondbrain/denylist.txt`) |

Run all of them before you open a PR. Say in the PR which ones you ran and what they printed.

## Workflow: branch, PR, never main

1. **Never commit to `main` directly.** It is protected; CI must pass.
2. Branch from `main`: `feat/<slug>`, `fix/<slug>`, `docs/<slug>`, `skill/<name>`.
3. If you are working inside someone's vault, do not edit their pinned `.secondbrain/` checkout in place. Make a worktree: `git -C .secondbrain worktree add ../secondbrain-<slug> -b feat/<slug>`.
4. Tests first for behaviour changes. Every new setting gets a safe default, an entry in the right `.example` file, and a line in the docs.
5. Commit messages: `type(scope): what`, then why in the body.
6. Push the branch and open a PR with `gh pr create`.
7. Migrations only move forward. Never edit a migration that has shipped; add a new one.

## Modules

Optional features sit behind `MODULES` (comma list in env). A module that is off must not mount its API routes or show its nav link, and `deploy.sh` installs a module's timers only when it is on. Today: `ring`, `agents`, `projects`, `org`, `board`, `usage`, `summaries`, `map`, `tv`, `voice`, `livestream`, `media`, `social`, `fund`, `chat`, `uploads`, `garden` (see `app/README.md`). The core features (`projects`, `org`, `board`, `usage`, `summaries`) are wired by a manifest in `app/server/src/features/<name>/` and nowhere else: add to the manifest, never to `app.ts`, the launcher or `deploy.sh` (see `CONTRIBUTING.md`, "Adding a feature"). A new optional feature is a new module, off by default.

Structured personal settings (which accounts to track, folder-to-division maps, show names, channel handles) go in the vault's `secondbrain.json`, read through `app/server/src/settings.ts`, with an empty default. Never a list of someone's accounts in code.

## Docs

User-facing behaviour changes update `README.md` or the matching page in `docs/` (the table in `CONTRIBUTING.md`, "Docs", says which). Architecture changes update `docs/architecture.md`.
