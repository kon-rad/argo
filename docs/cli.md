# Run your company from the CLI

Use `zovo` from your vault. The examples below assume you have [created a local vault](onboarding/02-set-up-your-vault.md) and started the app. If the command is missing, run `export PATH="$PWD/.zovo/app/bin:$PATH"` from the vault root. Running `zovo` alone prints help.

## Meet the team

For the starter company, preview the roster and apply it once. If you already imported it, start with the identity check. Use your own roster name in an existing company.

```bash
zovo org plan .agents/org.json
zovo org apply .agents/org.json
export ORG_AGENT=owner
zovo org me
zovo org agents
```

The starter owner has two direct reports. Atlas leads Platform, where Bolt is an engineer. Sage leads Quality. The [roster](org-yaml.md) determines reporting lines, team membership and capabilities. A remote board token carries its own identity. Setting `ORG_AGENT` cannot grant that token new permissions.

## Give an agent a brief

If you created this card in the README, skip the create command.

```bash
zovo board create "Review the setup guide" --to bolt \
  --body "Read .zovo/README.md. Identify one confusing setup step and propose a replacement. Include the original step and a way to verify the fix."
zovo board list --assignee bolt
```

Copy the card ID from the list. The following shell prompt stores it for the next examples.

```bash
printf 'Bolt card ID: '
read -r card
zovo board show "$card"
```

Look for the assignee, brief and status. A queued card can exist before any model runs. A worker claims the task and records its run. If you want a particular paired machine to do the work, include `--host MACHINE` at creation time using its registered name.

| If you see | What to check |
| --- | --- |
| Ready, no run | Check the [runtime and dispatcher](onboarding/00-from-zero.md) or the selected [paired host](hosts-and-commands.md). The starter agents require a configured runtime. |
| Blocked | Read the reason and check any parent cards before retrying. |
| Running | Inspect the current run and comments. Avoid creating a duplicate assignment. |
| Done | Read the result and check its evidence against the brief. |

## Review the work

Once Bolt reports a correction, ask Sage to verify it. Passing the original ID in the brief gives Sage a way to find the evidence even in a fresh session.

```bash
zovo board show "$card"
zovo board create "Verify the setup correction" --to sage \
  --body "Read card $card. Try the proposed step in a fresh workspace. Report the command, observed result and any remaining ambiguity."
zovo board list --assignee sage
```

To schedule review before implementation finishes, add `--after "$card"` when creating the review card. To discuss the change with Atlas, use `zovo msg dm atlas "Please review the findings on $card"`. The message starts a conversation. The card tracks the work.

## Keep the decision

After you accept a change, write the decision and its evidence in a Markdown note under `Projects/`. For example, include the original instruction, the correction and the review card ID. Then refresh the index and look up the decision.

```bash
zovo vault scan
zovo memory recall "setup correction"
```

Check the source on the returned hit. [Shared memory](memory.md) also supports sourced facts via `zovo memory remember`. Project progress belongs in the [tracker](modules.md#projects).

## Command map

| Job | Commands | Details |
| --- | --- | --- |
| Start or inspect the app | `zovo start`, `zovo status`, `zovo logs`, `zovo doctor`, `zovo restart`, `zovo stop` | [Setup](onboarding/02-set-up-your-vault.md) |
| Maintain the vault | `zovo init .`, `zovo vault rules`, `zovo vault link-skills`, `zovo vault sync status` | [Vault](vault.md) |
| Search and recall | `zovo vault scan`, `zovo vault embed`, `zovo memory recall "query"` | [Memory](memory.md) |
| Manage the team | `zovo org me`, `zovo org agents`, `zovo msg read`, `zovo msg post`, `zovo msg handoff` | [Company](agent-company.md) |
| Track work | `zovo board list --json`, `zovo areas list`, `zovo projects report --format json` | [Board](kanban-board.md) |
| Inspect machines | `zovo host status`, `zovo host list`, `zovo reusable-command --help` | [Hosts](hosts-and-commands.md) |
| Inspect activity | `zovo usage status`, `zovo summarize --digest 24` | [Usage](modules.md#usage) and [summaries](summaries.md) |
| Discover features | `zovo features list`, `zovo addon list --json`, `zovo addon list --live` | [Add-ons](addons.md) |
| Manage skill packages | `zovo skills list` with the skills add-on enabled | [Skills](skills.md) |
| Preview server settings | `zovo plan` | [Deployment](deployment.md) |

Use each command's documented output option. For example, board listing accepts `--json`, while the project report takes `--format json`. A machine configured for HTTPS board access alone still needs a connection to the company database for organization and tracker commands.

## Moving from earlier launchers

| Earlier invocation | Zovo |
| --- | --- |
| `secondbrain-vault init .` | `zovo init .` |
| `secondbrain scan` | `zovo vault scan` |
| `cli-org whoami` | `zovo org me` |
| `cli-org read` | `zovo msg read` |
| `cli-board list` | `zovo board list` |
| `exoc node list` | `zovo host list` |

Older launchers remain available. For the directory move, see [upgrading a checkout](vault.md#upgrade-an-existing-checkout). For implementation details, see [the command path](architecture.md#follow-a-card-through-the-code).
