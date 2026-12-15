# Agent Dock

A small macOS app, and the CLI under it, for talking to your org's agents in a terminal. Click an agent, pick a harness, and a terminal window opens with that agent's persona loaded. A second view shows which agents, harnesses, models and board cards are running on this machine, with history.

| | |
|---|---|
| Runs on | macOS 14 or later for the app and for `launch`. The rest of the CLI (`run`, `ps`, `history`, `roster`) also runs on Linux |
| Needs | A vault with a compiled roster (`secondbrain org compile` writes `.agents/org/org-agents.json`), Python 3.9+, and at least one of `claude`, `codex`, `hermes`, `zen-agent`, `agy` |
| Build | Xcode or its command line tools (`swift build`). No other dependency |
| Talks to | Nothing over the network, apart from an Ollama server on this machine if there is one |
| Stores | An append-only run log in `~/.local/state/secondbrain/agent-dock/` |

## What it does

- **Agents.** One card per agent in the roster, grouped by team, leads first: avatar, name, role, team, and one button per harness (Claude Code, Codex, Hermes, zen-agent, Antigravity `agy`). A harness with more than one model to offer has an arrow beside its button: the button starts the default, the arrow lists every provider and model. A harness that is not installed is greyed out. Clicking the avatar uses the first installed harness. A green dot marks an agent that is running here now.
- **Running.** Every agent process on this machine: the ones opened here, and any `claude`, `codex`, `hermes`, `zen-agent` or `agy` started elsewhere (a card runner, a dispatcher, your own terminal). Each row has the agent, harness, mode (interactive, headless or service), provider, model, board card and folder. Models an Ollama server holds in memory are listed underneath.
- **History.** Past runs, newest first, with how long each took. Search by agent, model or card.

The app holds no rules of its own. Everything it shows is the JSON that `agent-dock --json` prints, so the CLI is the whole feature and the app is a window on it.

## What an agent is started with

All four harnesses get the same agent: the persona file the roster names (`prompt_file`), and a short note that this is a live chat with the owner and not a card wake.

| Harness | Command | Persona reaches it as |
|---|---|---|
| Claude Code | `claude --agents '{"<name>": {persona}}' --agent <name> -n <name> --model <model>` | The persona file's text, as an agent defined on the command line under the bot's name. The session carries the name (usage can label it) and has the full tool set of a terminal session. `"tools": "roster"` starts the compiled agent file in `.claude/agents/` instead, with the tool list of a card wake |
| Codex | `codex --cd <vault> --model <model> "<persona>"` | The opening message, without the Claude Code frontmatter |
| Hermes | `hermes chat -m <model> --provider <provider> --base-url <url> -q "<persona>"` | The opening message. See "Hermes: provider and model" below |
| zen-agent | `zen-agent chat --persona <name> --model <provider/model>` | By name: zen-agent builds the prompt itself from the roster, the definition file and the memory file |
| Antigravity (`agy`) | `agy --model <model> -i "<persona>"` | The opening interactive prompt, defaulting to the lowest-tier model (`gemini-4-hydrogen-low`) unless overridden in settings or `--model` |

For Codex, both text and voice use the model you explicitly select, then the Agent Dock Codex setting, then the Codex CLI default. Your selected persona supplies its instructions. Other harnesses use an explicit choice, then the matching roster model, then the harness setting.

The agent runs in the vault folder, through your login shell, so it sees the same `PATH`, keys, hooks and permission rules as one you type by hand. Agent Dock adds no permissions and removes none.


zen-agent is the engine's own harness ([`zen-agent/README.md`](../../zen-agent/README.md)): build it once (`npm ci && npm run build` in `zen-agent/`) and put `zen-agent` on your `PATH`. With `"provider": "ollama"` the local Ollama server is handed to it as the machine `local` (`OLLAMA_MACHINES`), so no `zen.json` is needed for a local model. Its menu lists the same local models as Hermes.

## Where the terminal opens

With Ghostty, a click opens a **new tab in the front window** (a window when none is open), through Ghostty's AppleScript commands. The first click makes macOS ask whether Agent Dock may control Ghostty; without that, nothing opens and the app says so (System Settings > Privacy & Security > Automation). Set `"open": "window"` for a window per agent. Terminal.app always gets a new window.

## Hermes: provider and model

The Hermes menu is built from two places:

- **Local (Ollama).** Every chat model the Ollama server on this machine has on disk, largest first, read live from its `/api/tags`. Embedding models are left out. Nothing to configure: pull a model and it appears.
- **API key** and **Subscription.** The entries you list under `runtimes.hermes.choices`, each with the `auth` it uses.

`"provider": "ollama"` is this tool's name for a local Ollama server; Hermes is started with `--provider custom --base-url http://127.0.0.1:11434/v1` (or `$OLLAMA_HOST`, or the setting's `baseUrl` to use another machine's server).

**A choice names a provider and a model, never a key.** Keys and logins stay where Hermes keeps them (`hermes auth add`, a provider login, or its environment), so no secret passes through this tool, its settings, its run log or a process list. `auth` only says which kind a choice relies on, so the menu can group it.

The same `choices` list works for Claude Code, Codex and zen-agent when you want a model menu there.

## Optional installation on a Mac

Agent Dock is an optional desktop add-on stored entirely in this engine repository at `addons/agent-dock/`. Vault setup and server deployment do not build, install or start it. It needs no entry in `addons` or `MODULES`; `agentDock` settings only configure it after installation. The web app works without it.

Build on the Mac where you will use it, including an Apple silicon M4. Install Xcode or its command line tools, check `swift --version`, and confirm macOS is 14 or newer. Python 3.9+ must be available as `python3` on the app's PATH. Install and sign in to at least one supported agent harness in your login shell before opening the app. Ghostty is optional; Terminal.app is the fallback.

Use a checkout containing the merged Agent Dock code. In a vault, follow your normal engine submodule update process first; do not build from an older pin that lacks this directory. From the vault root:

```bash
cd .secondbrain/addons/agent-dock/app
./build.sh --vault ../../../.. --install
open /Applications/AgentDock.app
```

This compiles locally, bundles the Python CLI and copies the app to `/Applications/AgentDock.app`. It does not install agent harnesses, model weights, board credentials or a background service. If `/Applications` is not writable, omit `--install` and copy `build/AgentDock.app` to `~/Applications` using Finder.

On first launch:

1. Choose the vault with **File > Choose Vault** if it is not already selected.
2. Confirm the compiled roster exists at `.agents/org/org-agents.json`. Compile it with `secondbrain org compile` on your configured org host if necessary, then sync the generated roster and persona files to this Mac.
3. Confirm an installed harness is available, click an agent and allow terminal automation when macOS prompts. If the terminal cannot open, check **System Settings > Privacy & Security > Automation**. Allow Documents access if macOS requests it for a vault there.
4. Confirm the chat can list vault folders and appears under **Running**. Each harness needs its own login; verifying Claude does not verify Codex, Hermes or zen-agent.

The GUI and terminal can have different PATH values. If a harness is greyed out despite working in a terminal, set `agentDock.runtimes.<id>.command` to its absolute executable path. Python must still be available to the bundled CLI.

### Board access from chats

Board access is a separate setup step, documented in [Kanban board](../../docs/kanban-board.md). On a fresh Mac, install the engine's CLI wrappers with `bin/secondbrain-vault --vault /path/to/vault clis install` from the engine root, then inspect `bin/secondbrain-vault --vault /path/to/vault clis status`. The board client needs Node.js 22+, the client bundle build dependencies in `app/`, and `BOARD_URL` and `BOARD_TOKEN` in the environment or vault `.env`. Keep credentials out of `secondbrain.json`.

The generic installer gives `cli-board` an HTTPS client; `cli-org` and `cli-projects` report that they are server-only. Existing custom SSH wrappers are preserved, not replaced. If status reports a conflicting wrapper, review it before replacing it. The token determines the board identity. The app does not choose whether a chat writes as its bot or as the owner.

### Update and remove

After updating the engine, run the same build command on each Mac. Quit and reopen Agent Dock to use the new bundle; close and relaunch existing agent tabs to pick up launcher changes.

To uninstall, quit the app and move `AgentDock.app` from Applications to Trash. Local history remains in `~/.local/state/secondbrain/agent-dock/`, and the chosen vault remains in macOS preferences. Removing the app does not remove your vault, harnesses or separately installed CLI wrappers.

## Build options

```bash
cd addons/agent-dock/app
./build.sh --vault ~/path/to/vault            # writes build/AgentDock.app with the bundled icon
./build.sh --vault ~/path/to/vault --icon ~/logo.png --install   # override the icon and copy to /Applications
```

Every normal build includes the Agent Dock aperture-and-dock icon. Pass `--icon` with a square PNG to replace it. `--vault` only sets the default; **File > Choose Vault** changes it later. Drag the app to the Dock to keep it there. The build is signed ad hoc for this machine, so build it on each Mac instead of copying the bundle.

## Use the CLI

```bash
agent-dock roster                          # agents, teams, which harnesses are installed
agent-dock launch ada --runtime codex      # open a terminal tab (Ghostty, else a Terminal window)
agent-dock launch ada --runtime hermes --provider ollama --model example-model:7b
agent-dock run ada --runtime claude        # run in this terminal, and record the run
agent-dock run ada --card t_0123abcd       # note the board card the chat is about
agent-dock ps                              # what is running here now
agent-dock history                         # past runs
```

Every command takes `--json`. The vault comes from `--vault`, then `SECONDBRAIN_VAULT`, then the folder you are in. To have `agent-dock` on your `PATH`, link `addons/agent-dock/bin/agent-dock` into a folder that is on it.

## Settings

Optional, in the vault's `secondbrain.json`:

```json
{
  "agentDock": {
    "terminal": "auto",
    "open": "tab",
    "runtimes": {
      "claude": { "model": "sonnet", "tools": "full" },
      "hermes": {
        "provider": "ollama",
        "model": "example-model:7b",
        "choices": [
          { "label": "Cloud, fast", "provider": "example-provider", "model": "example-model-1", "auth": "api-key" },
          { "label": "Plan model", "provider": "example-login", "model": "example-model-2", "auth": "subscription" }
        ]
      }
    }
  }
}
```

| Key | Default | Meaning |
|---|---|---|
| `terminal` | `auto` | `ghostty`, `terminal` (Terminal.app) or `auto`: Ghostty when it is installed |
| `open` | `tab` | `tab` or `window`, for Ghostty |
| `roster` | `.agents/org/org-agents.json` | The compiled roster, relative to the vault |
| `runtimes.<id>.command` | `claude`, `codex`, `hermes`, `zen-agent`, `agy` (ids `claude`, `codex`, `hermes`, `zen`, `agy`) | The executable, a name on `PATH` or a full path |
| `runtimes.<id>.model` | `sonnet` for Claude Code, `gemini-4-hydrogen-low` for `agy`, empty otherwise | Empty leaves the harness on its own default |
| `runtimes.hermes.provider`, `baseUrl` (same for `zen`) | empty | The default provider and its endpoint. `ollama` means a local Ollama server. Empty leaves Hermes on its own default |
| `runtimes.<id>.choices` | none | Extra menu entries: `label`, `provider`, `model`, optional `baseUrl`, and `auth` (`api-key` or `subscription`) |

## Where history comes from

The run log has two kinds of rows. A run opened through `agent-dock run` (which is what the app's buttons do) is recorded exactly: start, end and exit code. A run started some other way is recorded only while the app is open, or when `agent-dock ps --record` runs: it is noted when first seen and closed when its process is gone, so its end time is accurate to the refresh interval (5 seconds in the app) and it has no exit code.

This log is local to one machine and holds no tokens or costs. The app's `/usage` page is the ledger for those, across machines.

For a process it did not start, the agent's name is read from `--agent` or `--persona`, or from a persona's "You are **name**" line in the command; a session with none of these shows as having no persona. The board card is the first `t_xxxxxxxx` id in the working folder or the command.

## Tests

```bash
python3 -m pytest addons/agent-dock        # CLI and voice regression tests
cd addons/agent-dock/app && swift build    # the app compiles
build/AgentDock.app/Contents/MacOS/AgentDock --snapshot /tmp/dock   # draws each view to a PNG and quits
```

`--snapshot` lets a build be checked without screen recording permission: the app draws its own window.

## Not in it

- No resume button. Use the harness's own (`claude --resume`, `codex resume`, `hermes chat --continue`).
- No remote machines. It shows and starts what is on this Mac.
- It does not change what an agent may do; that stays with the harness's settings and the vault's guard hook.

## Local Codex voice (macOS 14+, Apple silicon)

Build the native app with `app/build.sh --install` from this directory. Voice needs Ghostty with AppleScript enabled, a signed-in Codex CLI with the v2 app-server protocol, an installed system speech voice and a cached recognizer. The bundle includes the Python worker and replay fixtures. Voice is off until started. No speech weights are downloaded.

1. On the desired persona card, check **Voice Mode**. Click its gear to select recognition and playback. Click the harness button (Codex, Claude, Hermes or Zen) on that same card. Its model menu overrides the harness default. Unchecked launches keep the normal terminal flow.
2. Grant microphone access to Dock. Its top strip shows recent input levels while the harness prepares. Begin speaking once the harness is ready. The single upper-right info menu lists voice shortcuts. Codex streams tool events and approval prompts. The CLI adapters for Claude, Hermes and Zen run individual turns and use each harness's returned session ID for continuation; these adapters show the reply when its turn finishes.
3. Speak, then leave a short pause. Ghostty updates one draft line, submits one final and streams the original reply, commands, output and diffs. Agent Dock speaks sentences from the opening paragraph. For a pending approval, inspect its details in Ghostty and type `allow ID` or `deny ID`.
4. Speak over a reply to silence playback. During a task, “what is the current status?” reads the last runtime event locally. Other speech steers the active turn. **Stop Task** explicitly requests a Codex interruption. **End Voice** closes the session. Closing Ghostty or losing the worker ends capture. Starting again creates a fresh ephemeral thread.

| Agent Dock Voice command | App-scoped shortcut | Effect |
|---|---|---|
| Pause / Resume Voice | Control + Option + Command + V | Pause capture and playback together. Resume restores the earlier mute state. |
| Mute / Unmute Mic | Control + Option + Command + M | Toggle capture while the task and reply continue. |
| Silence Reply | Control + Option + Command + S | Stop speech and discard remaining audio for that reply. |
| Stop Task / End Voice | Menu only | Interrupt the active turn / release the session. |

The shortcuts work while Agent Dock has focus. Use its microphone menu-bar item from any app, including after closing the Dock window. It shows microphone state, task state, the draft and the sentence actually playing. No global shortcut registration is installed.

### Models and permissions

| Adapter | Discovery and prerequisites |
|---|---|
| Parakeet Unified English 0.6B Q8_0 | A resident transcribe.cpp model opens the selected GGUF directly. Scans the standard Handy models directory and Hugging Face snapshots, including `HF_HOME` and `HF_HUB_CACHE`. The pinned GGUF is 731,357,568 bytes, CC BY 4.0. The runtime setup below reuses the file in place. |
| whisper.cpp | Installed `whisper-cli` and cached `ggml-*.bin` under `~/.cache/whisper-cpp/models` or a folder selected in the app. The CPU adapter accepts 16 kHz mono WAV. |
| faster-whisper | A local CTranslate2 snapshot with model, tokenizer, vocabulary and configuration, plus the `faster_whisper` Python package in the worker interpreter. The adapter uses CPU int8 and local-files-only mode. |
| Local Kokoro synthesis | Choose Kokoro · Bella with the MLX Audio Python runtime and cached mlx-community/Kokoro-82M-bf16 snapshot including voices/af_bella.safetensors. The renderer loads once per session and runs with Hugging Face offline mode. Use an existing uv tool installation of mlx-audio, or install mlx-audio in a virtual environment at `~/Library/Application Support/AgentDockVoice/kokoro`. |
| System synthesis | Pick an installed macOS voice. Synthesis speed and intelligibility are independently unmeasured. |

Recognition uses rolling batch decodes and a final decode after about 700 ms of quiet, with a 25-second utterance limit. The mic uses macOS voice processing and an energy threshold. Cached files are opened read-only. The app remembers the model path, extra search folder and output voice in its local preferences. Model availability is checked on each start.

Only a SHA-256 match to the pinned Q8_0 file with Handy 0.10.1 receives the Handy ratings. English FLEURS test error is 3.99%. Reference throughput is 13.955 audio seconds per wall second on CPU and 25.28 on Vulkan, both on a Ryzen 4750U. The speed bar compares these two reference backends. Accuracy shows the complement of test error. Other variants, versions and adapters display Unrated. The source snapshot, engine revision and units are in [handy-reference.json](voice/handy-reference.json).

A fresh Codex process reads the registered persona and model from the chosen vault's compiled roster. A private terminal socket lives in an owner-only temporary directory. The worker requests read-only access unless the roster allows both Edit and Write with acceptEdits. A general shell requires an unrestricted Bash entry. Command-specific Bash grants stay disabled in this adapter. The worker checks the effective workspace, model, sandbox and approval policy before capture. The selected working folder scopes edits. Codex's platform sandbox governs filesystem reads. Only finalized transcripts go to Codex. Hosted text inference and tool use can incur the configured provider's charges.

### Enable cached Parakeet on Apple silicon

Install CMake and the Xcode command line tools. From a terminal run the following once. It builds the recognition library and Python bindings for Agent Dock. Existing GGUF weights stay in their current location.

```sh
src="$HOME/Library/Application Support/AgentDockVoice/transcribe.cpp"
git clone --recurse-submodules https://github.com/handy-computer/transcribe.cpp "$src"
git -C "$src" checkout --detach cfa237c2551a4b2d3a56ff8fe5461e3c67c51772
git -C "$src" submodule update --init --recursive
cmake -S "$src" -B "$src/build" -DCMAKE_BUILD_TYPE=Release -DTRANSCRIBE_BUILD_SHARED=ON
cmake --build "$src/build" --target transcribe -j 4
```

During a live session the main Agent Dock window displays recent microphone levels and the selected macOS input name. Use **Sound input…** to select a different default input. Dock checks for input-device changes while listening and reopens capture on the new input. Muting or pausing clears the meter. The info icon lists the commands and their shortcuts.

### Doctor, replay and physical qualification

Run these commands from `addons/agent-dock`. The fixture creates two linked worktrees with different markers, a synthetic roster and a failing Python test. Set the fixture roster's model to one available on your Codex account.

```sh
fixture=$(python3 voice/bench/fixture.py)
python3 voice/worker.py models
# Use a path printed by models.
python3 voice/worker.py doctor --model "$model" --workspace "$fixture/guide" --vault "$fixture/vault" --agent guide
python3 voice/bench/replay.py
python3 voice/bench/replay.py --model "$model"
python3 -m pytest tests/test_dock_voice.py
(cd app && swift test --disable-sandbox)
```

Doctor checks a real decoder sample, system synthesis to a WAV, Codex login and an ephemeral thread in the fixture. Replay shuffles 12 fixed synthetic WAVs five times. With a decoder it reports word errors, reference words, decoder failures, median and p95 decode time including model startup. The protocol tests simulate agent events and check draft replacement, interruption, approvals, steering, thread isolation and duplicate finals. Their fixture edit and Python test execute locally. Hosted answer correctness and speaker latency require the following desktop run.

Repeat on a signed-in M4 and M1 separately. Record macOS, app revision, model revision, Codex model, voice, audio route, cold/warm state, expected marker, observed transcript, diff and test exit status.

1. Install, run doctor, select the fixture vault, and start `guide` on its worktree. Confirm the thread ID, model, cwd and sandbox printed in Ghostty. Ask it to fix the color and run the test. Independently run `git -C "$fixture/guide" diff` and `(cd "$fixture/guide" && python3 -m unittest)`. Expect one edit to `color.py` and one passing test.
2. Ask for status during a longer test, then correct a request during speech. Focus another app, talk over the speaker, and check that no old sentence resumes. Use the menu to mute, pause, resume and explicitly stop. Inspect the actual task completion or interruption in Ghostty.
3. End voice, start the read-only `writer` on its own worktree, and ask for the marker. Expect silver and a fresh thread. Close Ghostty during capture. Confirm the mic closes and reconnect performs zero edits. Quit and reopen Dock, verify the saved selections, then remove the test app to check uninstall.
4. Capture the mic and physical speaker on a common-clock recording. Time speech end to first useful audible clause and interruption onset to silence. Ghostty prints native monotonic timestamps for endpoint receipt, final, clause, synthesizer start and stop request. Compare these with the recording. Score source/fact correctness and isolation separately from ASR word error. Report sample count, failures, median, p95 and any timeouts per host, keeping cold starts separate. The plan targets warm p95 below two seconds to useful audio and 300 ms to silence.

### Voice capture smoke check

1. Build the signed bundle with `cd app && ./build.sh` and verify it with `codesign --verify --deep --strict build/AgentDock.app`. Quit Agent Dock only when the existing voice session is finished, then install the bundle using `./build.sh --install`.
2. Select a vault and persona, check Voice Mode, and click Codex without choosing an alternate folder. Check Ghostty reports the selected vault and the expected sandbox.
3. Speak a short sentence. Check the input route and level in the menu bar, confirm a transcript appears in Ghostty, and confirm the agent responds. Mute the input or lower its level and check the quiet guidance; disconnect the input and check the no-frames guidance.
4. Mute, pause, resume, and unmute. Confirm no capture warnings occur while muted or paused and that the task continues until explicitly stopped. Check the shortcut reference beside Voice controls.

The route displayed is the system default audio input. A fixture replay or signed build does not establish physical microphone operation.

## Board tickets

Claude board runs use the local Claude permission policy by default. Setting `agentDock.runtimes.claude.boardPermissionMode` to `"bypassPermissions"` in secondbrain.json adds `--dangerously-skip-permissions` to unattended Claude board runs. This gives tasks the worker account's full access without Claude approval prompts. Use only where all ticket authors and inputs are trusted. Omit the setting to restore normal permission checks. Interactive launches and other harnesses are unchanged.

Set `org.ticketMachine` in secondbrain.json to the default paired machine ID. Override it with the paired machine field on the board or `cli-board create "Draft an episode" --to writer --host studio`. A ticket is a fresh Agent Dock run. Coding is the common queue label for every task, including writing and media. Repo is optional context. The worker uses the machine account's permissions, installed tools, roster and runtime settings. Only give board assignment access to people and agents you trust to run those tools.

A machine polls with its pairing credential. The board leases a ready card only to that machine and records the result. Offline machines leave cards queued. No other dispatcher should launch the same work. An agent can report a blocker by starting its reply with BLOCKED. A process failure blocks the ticket. A successful process exit records the agent's reply, without independently checking the deliverable.
