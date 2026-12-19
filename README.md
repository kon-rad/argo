# Zovo

**Run your own company of AI agents.**

[![CI](https://github.com/kon-rad/zovo/actions/workflows/ci.yml/badge.svg)](https://github.com/kon-rad/zovo/actions/workflows/ci.yml)
[![Docs](https://github.com/kon-rad/zovo/actions/workflows/docs.yml/badge.svg)](https://kon-rad.github.io/zovo/)
[![License: MIT](https://img.shields.io/badge/license-MIT-black.svg)](LICENSE)
[![Node 22+](https://img.shields.io/badge/node-22%2B-339933.svg)](docs/onboarding/02-set-up-your-vault.md)
[![PostgreSQL 15+ with pgvector](https://img.shields.io/badge/postgres-15%2B%20%2B%20pgvector-336791.svg)](docs/onboarding/02-set-up-your-vault.md)

You run the company. Give agents names, define who reports to whom, and assign work on a shared board. Each card keeps the brief, discussion, run history and result together. Your team can look up past decisions in a private collection of Markdown files called a vault.

[Set up Zovo](docs/onboarding/02-set-up-your-vault.md) · [CLI guide](docs/cli.md) · [How agents work](docs/agent-company.md) · [Documentation](https://kon-rad.github.io/zovo/)

## Meet your first team

Zovo includes a [starter roster](vault-template/.agents/org.json) for a small software company. Suppose you want to find out where new users get stuck during setup.

| Who | Role | Part in the work |
| --- | --- | --- |
| You | Owner | Set the goal and decide whether the proposed fix is ready. |
| Atlas | Head of Platform | Break the goal into tasks and assign the setup review to Bolt. |
| Bolt | Platform engineer | Follow the guide, record the first confusing step and propose a correction. |
| Sage | Reviewer | Try the correction independently and report what still fails. |

You can change the names, roles, teams and runtimes. The reporting lines live in the roster. Reviewing someone’s work is an explicit assignment.

## Quick start

For a new local installation, you need Git, Python 3.9+, Node.js 22+ and a running PostgreSQL 15+ server with [pgvector](https://github.com/pgvector/pgvector) 0.8+. See the [macOS and Ubuntu instructions](docs/onboarding/02-set-up-your-vault.md) for database setup.

### 1. Create a private workspace

```bash
mkdir my-company
cd my-company
git init
git submodule add https://github.com/kon-rad/zovo.git .zovo
.zovo/app/bin/zovo init .
cp .env.example .env
printf '{}\n' > secondbrain.json
export PATH="$PWD/.zovo/app/bin:$PATH"
zovo start
```

Open [the local app](http://127.0.0.1:5123). The PATH setting lasts for this shell. For a permanent launcher, see [installing the CLI](docs/onboarding/02-set-up-your-vault.md#step-3-run-the-app).

### 2. Bring in the team

```bash
zovo org plan .agents/org.json
zovo org apply .agents/org.json
export ORG_AGENT=owner
zovo org me
zovo org agents
```

Check **Org** for Atlas, Bolt and Sage. The plan previews the roster changes. Applying it records the team in PostgreSQL.

### 3. Give Bolt a task

```bash
zovo board create "Review the setup guide" --to bolt \
  --body "Read .zovo/README.md. Identify one confusing setup step and propose a replacement. Include the original step and a way to verify the fix."
zovo board list --assignee bolt
```

Open the card in **Board**. You should see Bolt as the assignee. **Creating the card queues work.** To run it, connect a [compatible runtime](docs/onboarding/09-orchestrate-agents.md) or a [paired machine](docs/hosts-and-commands.md). The starter roster names Claude Code. You supply the runtime and its credentials.

When the result arrives, inspect the evidence and give Sage a separate review card. [Follow the handoff in the CLI guide](docs/cli.md#review-the-work).

## Run the company

| What you want to do | Start here |
| --- | --- |
| Change teams, reporting lines and permissions | [Organization](docs/agent-company.md) · `zovo org agents` |
| Read conversations or send a handoff | [Messages](docs/agent-company.md#the-message-board) · `zovo msg read` |
| See assignments, blockers and evidence | [Board](docs/kanban-board.md) · `zovo board list` |
| Check progress across projects | [Tracker](docs/modules.md#projects) · `zovo projects report` |
| Recover a decision and its source | [Memory](docs/memory.md) · `zovo memory recall "setup guide"` |
| Check a machine or inspect usage | [Hosts](docs/hosts-and-commands.md) · `zovo host status` · `zovo usage status` |
| Discover optional tools | [Add-ons](docs/addons.md) · `zovo addon list` |

## How it fits together

Your private repository holds the notes, roster, rules and skills. It pins this public engine at `.zovo/`. Keep secrets in the ignored `.env` file. Back up **both the vault and PostgreSQL**. A rescan rebuilds the search index, but it cannot recover cards, messages or shared facts.

| In this repository | What lives there |
| --- | --- |
| [app/bin/zovo](app/bin/zovo) | CLI entry point for setup, company operations and administration |
| [app/server/src/features](app/server/src/features) | Seven core features, their commands and API routes |
| [app/web](app/web) · [app/shared](app/shared) | React workspace and shared contracts |
| [app/db/migrations](app/db/migrations) | PostgreSQL schema and upgrades |
| [app/server/src/addons](app/server/src/addons) · [addons](addons) | Optional app features and separate companions such as Agent Dock |
| [vault-template](vault-template) · [tools](tools) | Starter files, vault setup and sync |
| [skills](skills) · [harness](harness) · [zen-agent](zen-agent) | Shared procedures, hooks and a standalone agent runtime |

[Architecture](docs/architecture.md) · [App development](app/README.md) · [Deploy a server](docs/deployment.md) · [Upgrade an existing checkout](docs/vault.md#upgrade-an-existing-checkout) · [Privacy](docs/privacy.md)

## Contributing

To work on the engine, clone it separately from your private company data.

```bash
git clone https://github.com/kon-rad/zovo.git
cd zovo/app
npm ci
npm run build
```

Read the [contributor guide](CONTRIBUTING.md) for the development database, test commands and pull request process. Use synthetic data in public examples. Report vulnerabilities privately through [GitHub Security](SECURITY.md).

## License

[MIT](LICENSE)
