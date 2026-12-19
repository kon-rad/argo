# Run a company of AI agents with Zovo

Give each agent a role, a manager and a clear assignment. Zovo keeps the team directory, conversations, projects and work history in one workspace. Your agents share a private vault of notes and procedures.

## Start with one assignment

1. [Create the company](onboarding/02-set-up-your-vault.md). Start the app and import the example roster. You are the owner, Atlas leads Platform, Bolt is its engineer and Sage leads Quality.
2. [Assign the first card](cli.md#give-an-agent-a-brief). Give Bolt a specific setup problem and define the evidence you need.
3. [Connect a runtime](onboarding/09-orchestrate-agents.md). Choose how the assignee gets a run. A [paired host](hosts-and-commands.md) can handle work on another machine.
4. [Review the work](cli.md#review-the-work). Inspect the result, ask Sage to verify it and record the decision for the next person or agent.

## Find your way around

| I want to… | Guide |
| --- | --- |
| Run the company from a terminal | [CLI commands and examples](cli.md) |
| Choose who can assign work and who can approve it | [The agent company](agent-company.md) |
| See why a task is waiting | [Board and claims](kanban-board.md) |
| Trace a command from the shell to storage | [Architecture](architecture.md#follow-a-card-through-the-code) |
| Change an existing installation | [Upgrade a checkout](vault.md#upgrade-an-existing-checkout) |
| Add a capability | [Core features and add-ons](addons.md) |

## Onboarding

| Page | Read it when |
|---|---|
| [What you get, and what to borrow](onboarding/01-what-you-get.md) | You are deciding whether it fits, or want the patterns for your own notes, app or company without installing anything |
| [Set up your vault](onboarding/02-set-up-your-vault.md) | You want a vault and the app, step by step with a check after each step, or the [`setup-vault`](https://github.com/kon-rad/zovo/blob/main/skills/setup-vault/SKILL.md) skill to run it for you |
| [Connect Claude Code](onboarding/03-claude-code.md) | You want Claude Code working in the vault under the guard and the dev-log gate |
| [Connect Hermes](onboarding/04-hermes.md) | You run Hermes and want it on the same rules |
| [Connect another harness](onboarding/05-other-harnesses.md) | You use Codex, Cursor, OpenCode, a cron script or your own agent |
| [Connect servers and computers](onboarding/06-connect-machines.md) | You want a server behind a login, a laptop that uses it, several agent machines, a screen on the wall |
| [Privacy](onboarding/07-privacy.md) | You want to know what stays on your machine, what leaves it and when |
| [Configuration and secrets](onboarding/08-config-and-secrets.md) | You want to know where every setting and key lives, on each machine |
| [Orchestrate agents](onboarding/09-orchestrate-agents.md) | You want rules, skills, contracts, dev logs, a tracker and a board working together |
| [Adapt it](onboarding/10-adapt-it.md) | You want a recipe for your notes, your codebase, your business or your startup |

## Reference

| Doc | Read it when |
|---|---|
| [architecture.md](architecture.md) | You want the big picture: engine vs. vault, the app, the index, the harness, where data flows |
| [vault.md](vault.md) | You want to understand the vault template, `zovo vault`, `AGENTS.md`, skills, and how to update the engine |
| [configuration.md](configuration.md) | You need a setting: every env variable, every instance configuration (`secondbrain.json`) key, and how it differs from engine feature manifests |
| [sync.md](sync.md) | You work in the vault from more than one computer, or a server runs agents in it, and want every checkout committed, pulled and pushed on a timer without losing a note or leaking a key |
| [modules.md](modules.md) | You want the core feature reference or optional tools (map, TV, voice, livestream, ring, agents, chat, uploads, garden) |
| [Native Codex conversation setup](modules.md#native-codex-conversation-usage) | You want to import Desktop, CLI and exec history from each Mac, verify discovery, and distinguish conversations from account quotas |
| [zen-session-metadata.md](zen-session-metadata.md) | You need recorded invocation type and context-capacity provenance for zen-agent sessions |
| [garden.md](garden.md) | You want the vault to organise itself every night: shelves with a small header, a catalog, archiving of stale projects, a report you can act on |
| [kanban-board.md](kanban-board.md) | You want to use the board: the nine statuses, the three doors, the `zovo board` commands, per-machine tokens, and the `hermes kanban` trap |
| [board-design.md](board-design.md) | You want the board's architecture before changing its code: the record and the lanes, the tables, the write path, the rollout |
| [rag.md](rag.md) | You want to know how notes become searchable passages and how the chat answers from them: chunking, embedding, hybrid retrieval, reranking, providers |
| [timezone.md](timezone.md) | You want Usage, session, Running/Live, Org and TV timestamps in a configured zone, with browser fallback and a CLI for travel |
| [summaries.md](summaries.md) | You want every agent session summarized by a local model (with paid fallbacks), the facts it learned held for your approval, a digest for a stand-up, and quality checks you can run |
| [agent-harness.md](agent-harness.md) | You run Claude Code or Hermes in the vault and want to know what the guard and the dev-log gate do |
| [agent-company.md](agent-company.md) | You want to define teams, assign work and choose how agents run |
| `addons/hiring-desk/docs/ensv2-agent-registration.md` (hiring desk addon, in the repo) | You want to publish agent names through ENSv2 and link them to an ERC-8004 identity |
| [deployment.md](deployment.md) | You want the app on a server behind a login |
| [privacy.md](privacy.md) | You want to know how the engine stays free of personal data, and how to keep your fork that way |
| [zen-agent.md](zen-agent.md) | You want to run a roster persona headlessly on any model with the board and the knowledge base as tools: what zen-agent is, how to use it, its architecture and design, and how it compares to Claude Code, Hermes and pi |

Also, in the repository:

- [`app/README.md`](https://github.com/kon-rad/zovo/blob/main/app/README.md): the app's tech stack, search design and invariants.
- [`addons/tv-kiosk/README.md`](https://github.com/kon-rad/zovo/blob/main/addons/tv-kiosk/README.md): a Raspberry Pi that shows the app on a TV.
- [`addons/agent-dock/README.md`](https://github.com/kon-rad/zovo/blob/main/addons/agent-dock/README.md): a macOS app and CLI that opens an org agent in a terminal and shows what is running on this machine.
- [`zen-agent/README.md`](https://github.com/kon-rad/zovo/blob/main/zen-agent/README.md): zen-agent, the minimal headless agent runtime (pi agent core) that runs a roster persona with skills, the board and the knowledge base as tools, under a budget, with a trace per run.
- [`CONTRIBUTING.md`](https://github.com/kon-rad/zovo/blob/main/CONTRIBUTING.md): how to send a change.
- [`AGENTS.md`](https://github.com/kon-rad/zovo/blob/main/AGENTS.md): the rules AI coding agents follow when they change this repo.

## Working on the docs

The site is MkDocs with the Material theme; `mkdocs.yml` at the repository root holds the navigation. Preview locally with `pip install mkdocs-material && mkdocs serve`, and run `mkdocs build --strict` before you push: the `docs` workflow runs the same command on every pull request that touches `docs/`, and a broken link fails it. Links to files outside `docs/` are written as full GitHub URLs so they work on the site as well as on GitHub.
