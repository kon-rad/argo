# Start your company of AI agents

Start with a single outcome you can check. The [local setup](02-set-up-your-vault.md) creates a private workspace and introduces the starter roster. The [CLI guide](../cli.md) walks through a setup review with Bolt and Sage.

You can create the roster and inspect a card before connecting a model. To have agents act on work, choose a [runtime and dispatcher](09-orchestrate-agents.md) or [pair a machine](../hosts-and-commands.md).

| Step | Page | You get | Time |
|---|---|---|---|
| all | [From zero to an agent company](00-from-zero.md) | The whole path on one page, fourteen stages with a check each, from an empty folder to a company of agents reporting to you; the pages below are the detail | 30 min to read |
| 0 | [What you get, and what to borrow](01-what-you-get.md) | The idea in ten minutes, and the parts worth copying into your own notes, app or company even if you never install this | 10 min |
| 1 | [Set up your vault](02-set-up-your-vault.md) | A private git repo of markdown, the web app, search | 15 to 30 min |
| 2 | [Connect Claude Code](03-claude-code.md) | Claude Code working in the vault, with the guard and the dev-log gate | 5 min |
| 3 | [Connect Hermes](04-hermes.md) | Hermes working in the same vault under the same rules | 10 min |
| 4 | [Connect another harness](05-other-harnesses.md) | Codex, Cursor, OpenCode, a cron script or your own agent, on the same rules | 10 to 30 min |
| 5 | [Connect servers and computers](06-connect-machines.md) | A server behind a login, a laptop that uses it, a TV, several agent machines | 1 to 2 hours |
| 6 | [Privacy](07-privacy.md) | What stays on your machine, what leaves it and when, and how to keep it that way | 10 min |
| 7 | [Configuration and secrets](08-config-and-secrets.md) | Where every setting and key lives, on each machine | 10 min |
| 8 | [Orchestrate agents](09-orchestrate-agents.md) | Rules, skills, contracts, dev logs, a tracker and a board: the orchestration model | 20 min |
| 9 | [Adapt it to your notes, app, business or startup](10-adapt-it.md) | Recipes for four kinds of users, and what to leave out | 10 min |
| 10 | [Connect Telegram](11-telegram.md) | Create a bot and talk to your agents from your phone | 15 min |
| 11 | [Accept host commands on two machines](12-host-commands.md) | An owner-only acceptance run with two workers, verified files, recovery and explicit release gates | 30 to 60 min |

An agent can do step 1 for you: load the [`setup-vault`](https://github.com/kon-rad/zovo/blob/main/skills/setup-vault/SKILL.md) skill and answer its four questions.

## Before you start

1. **Keep the vault private.** It contains your company’s files, roster and local rules. The public engine lives at `.zovo/`.
2. **Back up PostgreSQL separately.** It holds operational records such as assignments, messages and shared facts.
3. **Define authority explicitly.** Assign each agent its own capabilities and configure the runtime that will execute its work.

## If you only have five minutes

```bash
mkdir my-vault && cd my-vault && git init
git submodule add https://github.com/kon-rad/zovo.git .zovo
.zovo/app/bin/zovo init .
cp .env.example .env
printf '{}\n' > secondbrain.json
git add -A && git commit -m "new vault"
.zovo/app/bin/zovo start          # installs, migrates, builds, starts, opens the browser
.zovo/app/bin/zovo vault scan     # builds the index
.zovo/app/bin/zovo org plan .agents/org.json
.zovo/app/bin/zovo org apply .agents/org.json
ORG_AGENT=owner .zovo/app/bin/zovo org agents
```

`secondbrain.json` is the active **instance configuration**, started here with `{}`. `init` supplies `secondbrain.example.json` as a reference. It is separate from the engine's **feature manifests**, which register features in code. See [Configuration and secrets](08-config-and-secrets.md#instance-configuration-is-not-a-feature-manifest).

That needs git, Node 22, Python 3.9 and PostgreSQL with pgvector. The install steps for those are in [Set up your vault](02-set-up-your-vault.md).
