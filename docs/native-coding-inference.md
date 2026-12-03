# Native coding with provider-only inference

Status: **pilot** - an opt-in environment isolation, `sandboxed-inference`, lets a Claude Code coding run on a macOS host reach its own model provider and nothing else; Linux refuses it.

A coding ticket runs a native harness (`claude -p`) in a sandboxed git worktree on an enrolled host (see [Host task contracts](host-task-contracts.md)). The default isolation, `sandboxed-offline`, denies all network. That also denies the harness its own model API, so a native Claude Code run cannot finish there. `sandboxed-inference` keeps everything `sandboxed-offline` does and adds exactly one way out: a short-lived broker, owned by the coordinator, that tunnels to the model provider.

## When to use it

Use it only for a coding profile whose runtime is `claude-code` on a macOS host, when that host's Claude Code is logged in with the owner's subscription. Everything else keeps the offline default.

| Profile `isolation` | Coding runtime behaviour |
|---|---|
| absent or `sandboxed-offline` | Unchanged: no network for the runtime or its tools. Existing profiles never gain network. |
| `sandboxed-inference` | Claude Code on macOS only: runtime transport to the provider through the broker; tool network still denied. |
| `sandboxed-inference` with `codex`, or on Linux | Refused before launch. |
| `trusted-worktree`, `coordinator-only`, `compiled-handler` | Refused before launch for coding. |

The worker reads the mode from its **own** registry: the contract's `environment.profile` must exist locally and be listed in the claiming machine's `environments`. The lease cannot choose the mode.

## Setup

1. On the macOS host, check that Claude Code is logged in as the account that will run the worker: `claude auth status`.
2. Add (or edit) an environment profile in the vault registry, for example `.agents/org/config/environments/coding-inference.yaml`:

   ```yaml
   id: coding-inference
   isolation: sandboxed-inference
   tools: [git, node]
   ```

3. List `coding-inference` in that machine's `environments`, and add `claude-code` to its `runtimes`.
4. Register coding contracts with `"harness": { "runtime": "claude-code", "model": "<model>" }` and `"environment": { "profile": "coding-inference" }`.

No secret goes in any of these files. The runtime uses the host's existing Claude Code login.

## Isolation and authentication model

| Part | What it may do |
|---|---|
| Coordinator (worker process, unsandboxed) | Starts the broker for one launch, resolves provider DNS, opens the upstream TCP connection, closes everything at the end. Holds the GitHub token as before; the runtime never receives it. |
| Inference broker | HTTP `CONNECT` only, on `127.0.0.1` with a random port and a fresh 256-bit proxy credential per launch. Tunnels only to `api.anthropic.com:443` and `claude.ai:443`. |
| Outer macOS sandbox (`sandbox-exec`) | Same file rules as offline: writes only in the worktree and `/tmp`, default sensitive paths and the vault denied. Network: `(deny network*)` then one rule back, outbound to `localhost:<broker port>`. No DNS, no other port, no inbound. |
| Claude Code native sandbox (for its tools) | `allowedDomains: []`, `denyRead`/`denyWrite` on protected paths, `allowUnsandboxedCommands: false`. |
| Claude Code tool inventory | Fixed with `--tools Read,Edit,Write,Glob,Grep,Bash`; `WebFetch`, `WebSearch`, `Task`, `Skill` and the other generic tools stay denied; no MCP servers; no settings sources. |

**Authentication.** Claude Code finds the logged-in subscription by the OS account name, so the runtime gets `USER` and `LOGNAME` read from the OS account (not from inherited variables). It never gets an API key: `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `ANTHROPIC_BASE_URL`, OAuth token variables, Bedrock/Vertex/Foundry switches, custom headers and `CLAUDE_CONFIG_DIR` are removed, after the profile's `allowedEnv` is applied, so a profile cannot put them back. A missing or expired login is a failed run, as before.

**Transport.** Inherited `HTTP(S)_PROXY`, `ALL_PROXY`, `NO_PROXY` (both cases), `NODE_TLS_REJECT_UNAUTHORIZED` and `NODE_EXTRA_CA_CERTS` are removed. In inference mode the coordinator then sets `HTTPS_PROXY` and `HTTP_PROXY` to the broker URL and turns off nonessential traffic (`CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC`, `DISABLE_AUTOUPDATER`, `DISABLE_TELEMETRY`, `DISABLE_ERROR_REPORTING`, `DISABLE_BUG_COMMAND`). TLS runs end to end between Claude Code and the provider; the broker sees only the `CONNECT` line and opaque bytes.

**Broker rules.**

- The allowlist is a constant in `app/server/src/hosts/inference-broker.ts`. The registry, the contract and the environment cannot widen it. A new provider host needs evidence that the runtime cannot finish without it and a line in this page saying why.
- `api.anthropic.com:443` is the model API. `claude.ai:443` serves subscription account endpoints of a logged-in Claude Code.
- The authority must be exactly `host:port` from the list: no IP literals, other ports, suffixes, trailing dots, user info or upper case.
- The credential is checked before the authority, so an unauthenticated client learns nothing about the list.
- Any other method (including absolute-form `GET`) gets `405`: there is no plain HTTP forwarding.
- Bounds: 8 KiB and 32 header lines per request head, 10 s to send it, 15 s to connect upstream, 10 min idle per tunnel, 32 concurrent clients.
- Nothing is logged: no credential, header, authority or payload. Callers get counters only.
- The broker is closed, with every client and upstream socket, when the runtime exits, fails to start, errors or is aborted.

## Limitations

- **macOS only.** `bwrap` on Linux can give a child all of the host network or none of it, so Linux refuses `sandboxed-inference` until a namespace bridge to the broker exists. A Linux host keeps serving builtin commands and offline profiles.
- **Claude Code only.** Codex is refused in this mode.
- **Same-sandbox processes can reach the broker port.** The outer sandbox allows the broker port to every process in the run, including shell tools. Claude Code's native sandbox routes tool traffic to its own filtering proxy, with an empty allowlist, so tool network stays denied. A tool that bypassed the native sandbox and found the proxy credential could still only reach the two provider endpoints.
- **Nested sandboxes.** macOS does not let a process that is already inside a Seatbelt sandbox apply another profile (`sandbox_apply: Operation not permitted`). The worker must therefore run unsandboxed for the outer sandbox to apply. For the same reason, Claude Code's own per-command sandbox may be unable to start inside the outer sandbox; with `allowUnsandboxedCommands: false` its shell tool then fails closed rather than running without a sandbox. Check a real run's `Bash` results before relying on tests run inside the agent.
- **Other provider hosts.** If a Claude Code release needs another host for login refresh or the model API, the run fails with a provider or auth error. The fix is to add that host to the allowlist with evidence, never to widen the sandbox.
- `localhost` in the Seatbelt rule covers both loopback addresses; the broker listens on `127.0.0.1` only.

## Tests

No test reaches a provider or uses real credentials. The broker's upstream in tests is a local echo server behind an injected connector, which only ever receives an authority already matched against the fixed list.

```sh
cd app
npm ci
npm run build
npm run test:all -- --project server test/host-inference-broker.test.ts test/host-claude-inference.test.ts test/host-claude-launcher.test.ts
```

The `real macOS sandbox child` and `real macOS sandbox` tests apply an actual Seatbelt profile. They need a parent process that is not itself sandboxed (an ordinary terminal, not a sandboxed agent shell); inside a sandbox they fail with an explicit message.
