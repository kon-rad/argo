# Addons

The seven core features are always on. Enable optional add-ons in your vault settings.

Built-in add-ons ship with the engine. Enable them in the vault’s `secondbrain.json`:

```json
{ "addons": ["map", "voice", "social"] }
```

`MODULES=map,voice` in `.env` still works and means the same thing; `addons` in `secondbrain.json` is the newer home.

## Instance configuration and feature manifests

`<vault>/secondbrain.json` is the **instance configuration**, edited by the instance owner. The `addons` list above chooses which existing addons this installation enables. It does not define a new addon or contain credentials. See the [configuration reference](configuration.md#secondbrainjson) and [new-vault setup](onboarding/02-set-up-your-vault.md#step-2-create-the-vault).

A **feature manifest** is an engine registration file, maintained by contributors. It describes what a feature supplies; the instance configuration selects whether an addon is enabled and provides its supported options. You do not edit engine manifests to personalize an installation.

Each built-in addon is wired by an addon manifest at `app/server/src/addons/<name>/manifest.ts`, the same shape as a core feature's (`app/server/src/features/<name>/manifest.ts`): the CLI commands, the timers, the PATH wrappers, the env keys and the doc page. `secondbrain features list` prints the core features and the addons with their state; `secondbrain plan|apply` and `deploy.sh` read the same manifests for the units and the env, so an addon's timer installs only when the addon is on and off means nothing mounts, links or runs.

<!-- module-catalog:start -->

| Module | Availability | Summary | Commands |
|---|---|---|---|
| [`projects`](modules.md#projects) | Core | A tracker of areas (what you run) and projects (what you finish): stages, verifications, archive, a kiosk feed and a rendered report | `projects`, `areas` |
| [`memory`](memory.md) | Core | Sourced claims every runtime recalls: memory_facts, the candidates finished sessions propose, and retirement | `memory` |
| [`org`](agent-company.md) | Core | A company of named AI agents: teams, channels, messages, wakes, the ship gate and plan\|apply from the org config | `org`, `org-compile` |
| [`board`](kanban-board.md) | Core | The kanban board: cards for people and agents, claimed and finished by lanes, reachable from any machine with a per-device token | `board` |
| [`usage`](modules.md#usage) | Core | What your agents cost: a ledger of every run by bot, task, project and host, manifest-selected subscription quotas and API credit balances | `session-restart`, `plan-alert`, `usage-quarantine`, `usage-sync`, `usage-push`, `usage-backfill`, `credits`, `ingest-device` |
| [`summaries`](summaries.md) | Core | One model-written summary per finished agent session, with counted metrics and the facts it proposes for memory | `summarize`, `summarize-eval` |
| [`nodes`](hosts-and-commands.md) | Core | Pair machines, apply the node registry, and run registered commands and tickets on enrolled hosts | `host-config`, `host-worker`, `host`, `host-command` |
| [`localai`](modules.md#localai) | Add-on | Copies local model gateway calls into the local usage ledger | `local-ai-pull` |
| [`ring`](modules.md#ring) | Add-on | Stores data from a wearable ring that a separate client pushes in, next to your notes | `ring-pull` |
| [`agents`](modules.md#agents) | Add-on | Views over a separately-run agent-hub: Claude Code chats, Hermes history and the cron page | `agents-sync` |
| [`map`](modules.md#map) | Add-on | A 3D map of your vault, projects and goals, with daily metrics on top | `map-build`, `metrics`, `backlinks` |
| [`tv`](modules.md#tv) | Add-on | A player for video episodes kept in your vault, with a kiosk mode for a TV | — |
| [`voice`](modules.md#voice) | Add-on | Read a note aloud through a local OpenAI-compatible speech server. Local only: never mounted on a server | — |
| [`livestream`](modules.md#livestream) | Add-on | A poller that writes a public JSON of stream stats (viewers, hours) for YouTube, Twitch and Kick | `livestream` |
| [`media`](modules.md) | Add-on | A browser over the media files in your vault | — |
| [`social`](modules.md#social) | Add-on | Schedule and publish posts with images or a video to LinkedIn, and to Instagram/YouTube/X through Buffer | `social` |
| [`fund`](modules.md#fund) | Add-on | A read-only view of an agentic fund: wallet balances, transactions, pending approvals, committee and run health | — |
| [`chat`](modules.md#chat) | Add-on | Ask your second brain: conversations answered from retrieved passages, with citations. Planned to become base | — |
| [`uploads`](uploads.md) | Add-on | Send very large files (1 GB to 50 GB) from a browser straight into the vault's B2 bucket | — |
| [`garden`](garden.md) | Add-on | A nightly shelf-keeping pass over Projects/, Areas/ and Research/: headers, archive, stale areas, a wiki block and a report | `garden` |
| [`warehouse`](warehouse.md) | Add-on | Every table, connector, scheduled job and dashboard on one page; the vault owns its tables (SQL migrations) and connectors (JSON-lines scripts) | `warehouse` |
| [`skills`](skills.md) | Add-on | Skill library, agent assignments, versioned package deployments per machine and a reviewed change workflow | `skills` |
| [`routing`](addons.md) | Add-on | The model-routing pilot: tier selection, the route_decisions ledger and the weekly routing report | — |
| [`classify`](addons.md) | Add-on | One calibrated decision about a message, card or run, logged to classify_decisions (the wake gate) | `classify` |
| [`dispatch`](addons.md) | Add-on | The zen-agent and Codex dispatcher: one run per bot with open wakeups, on a timer (pilot) | `dispatch` |
| [`improve`](addons.md) | Add-on | The self-improvement loop: candidates, an append-only ledger and a ratchet (proposal, docs only) | — |
| [`desk`](modules.md#desk) | Add-on | External hiring desk addon | — |
| [`observatory`](observatory.md) | Add-on | Bounded evidence windows and deterministic execution replay with explicit coverage gaps | — |

<!-- module-catalog:end -->

## Standalone optional add-ons

These tools are installed separately. They need no entry in `addons` or `MODULES`, and server deployment does not install them.

The [kiosk](https://github.com/kon-rad/argo/blob/main/addons/tv-kiosk/README.md) and [Telegram bridge](https://github.com/kon-rad/argo/blob/main/addons/telegram-bridge/README.md) run outside the app. Follow their own README setup instructions. [Agent Dock](https://github.com/kon-rad/argo/blob/main/addons/agent-dock/README.md) is a macOS SwiftUI app and CLI that opens an org agent in a terminal on Claude Code, Codex, Hermes or zen-agent; it reads the optional `agentDock` section of `secondbrain.json`. Its [Mac installation checklist](https://github.com/kon-rad/argo/blob/main/addons/agent-dock/README.md#optional-installation-on-a-mac) covers building on each Mac, first launch, board access, updates and removal.

## Pilot and proposal addons

Four addons are pilots or proposals rather than shipped code. Each now has a manifest under `app/server/src/addons/<name>/` and a Status line, so it shows in `secondbrain features list`, but it is off unless your vault lists it:

| Addon | Status | What it is |
|---|---|---|
| `routing` | pilot | The model-routing tier selection and the `route_decisions` / `route_outcomes` ledger, and the weekly routing report (its timer moved off the org manifest onto this one). |
| `classify` | pilot | The wake gate (`secondbrain classify`): one calibrated decision about a state, logged to `classify_decisions`. |
| `dispatch` | pilot | The zen-agent and Codex dispatcher (`secondbrain dispatch`), one run per bot with open wakeups. Off unless the module is on and the server sets `ORG_DISPATCH=on`. |
| `improve` | proposal | The self-improvement loop from the plan. Docs only: no code paths, no CLI, no timer. |

Their **code** now lives under each addon's folder: `addons/classify/` (`org-classify.ts`, the `classify/` module and `cli.ts`), `addons/dispatch/` (`index.ts`, `store.ts` and `cli.ts`) and `addons/routing/` (`org-router.ts`). Their CLIs ride the manifest's command table (`secondbrain classify`, `secondbrain dispatch`), so the launcher dispatches them like any other feature command and `secondbrain features help` lists them; the routing subcommands stay on the core `org` command, which imports the router from `addons/routing/`.

## Installing a trusted external add-on

**A Zovo add-on runs with the engine process’s privileges.** Its declared permissions are checked by the API, and package code can still read files or use network access as the process user. Review a package and its dependencies, pin its version and verify the archive checksum before installing. Only an operator with shell and filesystem access can install an add-on.

1. Obtain the pinned package archive from its maintainer. Extract it as an immediate child of the engine’s `app/extensions/` directory. The directory name is for operators. The manifest’s `id` identifies the add-on. The package must contain `zovo-addon.json`, its JavaScript entry module and any dependencies it uses.
2. Add that ID to your vault’s existing `addons` setting. If the manifest declares settings, put them under `addonSettings.<id>`. For example:

   ```json
   {
     "addons": ["digest"],
     "addonSettings": { "digest": { "title": "My board digest" } }
   }
   ```

3. From the engine root, run `npm --prefix app run build`. Restart the app using the same method you already use for this vault.
4. Run `zovo addon list --json` and `zovo doctor`. On the running server the existing health endpoint also reports activation failures. On a stopped server these CLI commands can check package discovery and the vault’s configured state.

The build reads only the manifest. Package JavaScript loads during activation after enabling the add-on. Disabled add-ons have no active CLI handlers, routes, navigation or timers. To disable one, remove its ID from `addons` and restart. To remove its package, disable it first, remove its directory and rebuild. Private add-on data lives under `app/data/addons/`, scoped by vault path and add-on ID, and survives disabling, removal and reinstallation.

## Writing an external add-on

Name the package with a unique lowercase ID and set `apiVersion` to `1`. Built-in module IDs and the reserved IDs `help`, `list` and `status` are unavailable. Zovo reads `zovo-addon.json` alongside your package files:

```json
{
  "id": "digest",
  "version": "1.0.0",
  "apiVersion": 1,
  "summary": "Read-only board digest",
  "entry": "index.mjs",
  "permissions": ["board.read"],
  "commands": [{ "name": "list", "summary": "List visible cards" }],
  "routes": ["/cards"],
  "navigation": { "label": "Board digest", "route": "/cards" }
}
```

Publish an ES module exporting `register(context)`. TypeScript authors can use the v1 types exported by the engine’s `@secondbrain/contracts/addons` workspace package as a development dependency, then publish JavaScript.

```js
export function register(context) {
  context.command('list', (_args, caller) => caller.board.list());
  context.route('/cards', async (_query, caller) => ({
    title: 'Board digest',
    items: (await caller.board.list()).map(({ id, title, status }) => ({
      cardId: id,
      label: title,
      detail: status,
    })),
  }));
}
```

The command is `zovo addon digest list --json`. The page is `/addons/digest` and the JSON response is `/api/addons/digest/cards`. The existing board credentials and visibility policy determine whether each caller can read, and which cards appear. `board.list()` returns only `id`, `title` and `status`. The page format lets the browser render add-on content with shared styling and escaped text.

| Manifest field | Contract |
|---|---|
| `permissions` | Accepted names are `board.read` and `storage`. Declare only operations the add-on uses. |
| `settings` | Optional per-key declarations with type `string`, `number` or `boolean` and an optional typed default. Activation checks the supplied values and rejects unknown keys. |
| `commands` and `routes` | Declare each name before registering its handler. A package can use only the CLI, only the web, or both. |
| `navigation` | Optional label and declared JSON route used by the engine’s add-on page. |
| `timers` | Optional command-style names and intervals in seconds. Handlers run on the serving engine, between one minute and one day apart, at most one invocation of each timer at a time. |
| `health` | Optional named health handlers. Return true when healthy. Deep health checks run them on the serving engine. |

The context supplies validated settings, a logger and per-add-on JSON storage. Register resource cleanup with `context.onCleanup(fn)` before proceeding with work that could fail, or return a cleanup function from `register` for resources acquired successfully. The engine publishes handlers only after activation completes and runs cleanup on activation failure and shutdown. An incompatible manifest does not load. A failed registration leaves other add-ons and core available.

This contract supports API version 1. Compatible updates retain existing fields and handler behavior. A future breaking version needs a documented migration and a deprecation period for v1.

## Adding a built-in add-on

An addon is a folder `app/server/src/addons/<name>/manifest.ts` (and a `routes.ts` beside it when it has API routes), plus its name in `ADDON_MODULES` (`app/server/src/modules.ts`). `test/addons.test.ts` fails the build when a name in `ADDON_MODULES` has no manifest, when an addon claims to be core, or when the two lists disagree. `test/features.test.ts` checks that every file a manifest names (CLI entry, unit pair, wrapper, doc page) exists.
