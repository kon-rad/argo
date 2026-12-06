# Host task contracts

Status: **pilot** - there are two task kinds, `coding` and `vault`. A ready coding ticket runs on an enrolled host through a versioned task contract and ends in an independent decision. A `vault` ticket (reading or writing notes) has a contract, a claim protocol and tested workspace primitives, but the worker poll loop launches coding tickets only.

This page is the contract for a **worker-owned ticket**: a board card that an enrolled host claims, runs in a prepared workspace and completes with a verified artifact. It belongs to the optional `host-pilot` module and extends the [host command pilot](host-command-pilot.md): same machine credential and approved HTTPS transport, a separate lease and receipt protocol. It is not generic peer pairing; a host talks only to the board server that enrolled it.

## What is shipped and what is not

| Capability | State |
|---|---|
| Task contract schema, supported-combination catalogue, registry validation | Shipped |
| Vault tickets, read-only (`temp-readonly`): claim, temporary read-only workspace, receipts, verified artifact | Shipped, tested with an injected launcher. The worker poll loop does not launch them |
| One dispatch owner, dependency gate, duplicate-delivery, cancellation and late-completion fencing | Shipped |
| Scoped vault read/write primitive with traversal, symlink and conflict defences | Shipped as a library (`hosts/vault-scope.ts`), used by research for **read** |
| A launcher that starts a real harness session for a vault ticket | **Not shipped.** The worker takes a `TicketLauncher`; wire your own |
| Coding tickets (isolated worktree, tests, branch, pull request, independent decision, correction rounds) | Shipped, tested with a temporary repository, a mocked publisher and an injected launcher. A Codex coding launcher and runtime factory exist (`hosts/coding-worker.ts`); the worker poll loop does not call them yet, and no live run has been recorded |
| Vault tickets that write (`scoped-vault`) | Contract accepted and claimable. The write primitives are tested as a library (`hosts/vault-worker.ts`); no worker launches them yet. Claim-time write-root conflict checks arrive with that launcher |
| Multiple harnesses | Not shown. Only `codex` is listed as a harness for the one executable kind |

The research workspace is a temporary, read-only **copy** of the granted read roots. It shows that a harness can read approved notes and return a report. It does not show that any harness can safely write to a vault.

## Terminology

| Term | Meaning |
|---|---|
| Board `cards.kind` | A board field (`work`, `spec`, `build`, ...). Not used by this contract |
| Board `cards.work_type` | A board field (`research`, `coding`, ...). Used only to refuse a card whose type cannot fit the task kind. A card with no work type is accepted |
| **Task kind** | The versioned execution contract named in `kind` (`coding` or `vault`) with its `kindVersion`. The earlier names `research` and `vault-write` are read as `vault` wherever a stored registry or contract still has them |
| Persona | The agent identity and its instructions. The card's assignee must equal `persona` |
| Harness | The runtime that executes the persona (`codex`, ...). Never substituted silently |
| Capability | A tool id the host must declare. Advertising one grants no permission |
| Environment profile | A registry entry naming the tools and credential **references** a task needs |
| Attempt | One lease of one card to one machine, with an immutable resolved contract |

## The contract

A contract is registered once per card by the owner and never changes. Registering it hands the card to the host worker: the board refuses that card to every other lane.

```json
{
  "version": 1,
  "kind": "vault",
  "kindVersion": 1,
  "persona": "example-analyst",
  "harness": { "runtime": "codex" },
  "capabilities": ["codex-cli"],
  "workspace": { "type": "temp-readonly" },
  "environment": { "profile": "research-basic" },
  "credentialRefs": ["notes-read"],
  "vault": { "read": ["Areas/example-topic"], "write": [] },
  "limits": { "minutes": 30, "maxArtifactBytes": 262144 }
}
```

- `credentialRefs` are lowercase names the host resolves locally. A value that looks like a token is rejected by the schema, and the worker checks presence only; it never fetches a value into the contract or the lease.
- Vault paths are relative, normalised and free of `..`, `.`, empty parts, backslashes and NUL. A grant is a file or a directory root.
- Unknown fields are rejected (`strict`), so a secret or an override cannot ride along.

### Supported combinations

The catalogue lives in `app/shared/tasks.ts` and is the single source for the server, the worker and the docs.

| Kind (v1) | Status | Harnesses | Workspace | Vault | Board work types |
|---|---|---|---|---|---|
| `coding` | executable | `codex`, `claude-code` | `git-worktree` | none | `coding` |
| `vault` | executable | `codex`, `claude-code` | `temp-readonly` (read roots only, nothing written back) or `scoped-vault` (at least one write root) | at least one root | every type except `coding` |

Whether an agent may use a root, an environment or a credential reference, and whether a machine must list the kind, depends on the registry policy: see [Policy: enforced or advisory](hosts-and-commands.md#policy-enforced-or-advisory).

A contract outside its row fails with a reason **before any workspace is prepared**: at registration (HTTP 422), again at claim time against the registry in force then (the card is blocked with the reason), and again at launch. No attempt or workspace exists for a refused contract.

## Registry additions

Machines and environment profiles are part of the revisioned host registry (`machines/<id>.yaml` and `environments/<id>.yaml` under the vault's `.agents/org/config/`). All new fields are optional; a machine without them serves no tickets, and existing registry revisions do not change.

```yaml
# environments/research-basic.yaml
id: research-basic
tools: [codex-cli]
credentialRefs: [notes-read]
```

```yaml
# machines/example-worker.yaml (new fields only)
id: example-worker
enabled: true
slots: 1
commands: []
tools: [codex-cli]
runtimes: [codex]
taskKinds: [vault]
environments: [research-basic]
```

Validation rejects a profile id that does not exist, a duplicate profile, an unknown runtime or kind, and a machine that lists a kind without a harness that kind supports.

## Dispatch ownership

A card with a task contract is **worker-owned**. A card without one is legacy-owned and is untouched. The rule is enforced where it cannot be raced: `board_card_claim` skips a worker-owned card unless the caller is the worker's own claim transaction. The legacy dispatcher also stops waking, selecting and counting such cards, and closes wakeups that already exist on them.

The board tables gain no columns. The one change to board SQL is that single predicate, with its migration `1756000021900_host-task-contracts.sql`.

## Protocol

All receipts use the host's bearer credential and carry `attempt` and `generation`.

| Call | Meaning | Replies |
|---|---|---|
| `POST /api/host-pilot/tickets/poll` | Claim one eligible ready card | `{lease: null or {attempt, generation, card, deadline, contract, contractDigest, registryRevision, title, body}}` |
| `POST .../tickets/prepared` | Workspace preparation has begun | 204, or 409 if fenced |
| `POST .../tickets/start` | Launched: pid, native session id, actual host name | 204; 409 duplicate or fenced; 412 authority changed (nothing launched) |
| `POST .../tickets/authorize` | Coding only. `phase` `build` (before the runtime starts) or `publish` (before a push and before the pull request) | 204 granted; 409 fenced; 412 authority changed |
| `POST .../tickets/heartbeat` | Extend the lease | `{state: "ok", deadline}`, `{state: "cancelled"}` (stop now), or 409 |
| `POST .../tickets/finish` | `succeeded` (with digest-verified artifact), `failed`, or `unknown` | 204; 409 if fenced |

Owner session routes: `POST /tickets/contracts` (register), `GET /tickets/:card/explain` (why a card is not running, per machine), `POST /tickets/:card/cancel`, `POST /tickets/:card/decision` (coding only, see below).

### Claim

A host is offered a card only when all of these hold, checked in one transaction:

- the host is enrolled, enabled, and has a free slot (shared with host commands and session grants);
- the card is `ready`, its assignee is unpaused and its **effective** runtime equals the contract's harness;
- the host lists the kind, the runtime, the environment profile and every capability;
- every board dependency of the card is `done` or `archived`;
- no run of the card is open.

The claim writes the immutable attempt: the contract as resolved at that moment, its digest, the registry revision, the machine whose credential claimed it and a generation number. A database trigger rejects any change to those columns. The worker's own report of its host name is stored separately as `reported_host`.

### States

`reserved` (leased, nothing local) -> `preparing` -> `running` (launch receipt with native session) -> `succeeded` | `failed` | `unknown`. `cancelled` can be reached from any open state. Terminal states never change.

- **Duplicate delivery:** a repeated start with the same pid and session answers success; a start with different values is refused. A repeated identical result answers `replayed` and completes the card once. A different result for an ended attempt is recorded as a late receipt and not applied.
- **Interrupted preparation:** if the deadline passes before launch, the attempt fails in `preparation` and the card goes back to `ready`; nothing ran. After three such failures the card is blocked so a broken host is not retried forever. The old attempt is fenced: its late start or finish is recorded and refused.
- **Interrupted execution:** if a started attempt passes its deadline, it becomes `unknown` and the card is blocked for the owner. There is no automatic retry, because the effects are uncertain. A late `succeeded` is evidence only.
- **Cancellation:** the owner cancels the open attempt; the card is blocked. The next heartbeat tells the worker to stop and anything it reports afterwards is fenced.
- **Authority change:** if the host is disabled or no longer fits between reservation and launch, start answers 412, the attempt fails in `preparation`, zero processes start, and the card returns to `ready`.

## Worker preparation (vault, read-only)

`runTicketOnce` in `app/server/src/hosts/ticket-worker.ts` (a `coding` ticket takes the path described under Coding tickets instead):

1. Report `prepared`. Copy the granted read roots into a fresh temporary directory through `ScopedVault`, then lock it read-only (0500 directories, 0400 files).
2. Check each capability in a **child process started in that workspace with only `PATH` in its environment**, not in the worker's own shell. Check each credential reference is available on the host by name.
3. Launch the injected harness, report pid, native session and the host name, then heartbeat while it runs.
4. Deliver the report with its SHA-256 and byte count. The server recomputes both and enforces `maxArtifactBytes`; a mismatch fails the attempt in `delivery` and blocks the card.
5. Remove the workspace.

Failures during preparation report a short code (for example `symlink` or `outside-scope`), never a path from the vault.

## Scoped vault access

`ScopedVault(root, {read, write})` is the only way contract-granted vault paths are touched.

| Defence | Behaviour |
|---|---|
| Traversal | Absolute paths, `..`, `.`, empty parts, backslashes and NUL are `invalid-path`. A path outside every granted root is `outside-scope`; `Areas/example-extra` is not inside `Areas/example` |
| Symlinks | Every component is checked with `lstat`; files are opened `O_NOFOLLOW`. A symlink anywhere on the path, or inside a copied root, fails with `symlink` |
| Hard links | A file with more than one link is `not-regular`, because it can alias a file outside the grant |
| Read vs write | A read root is never writable. Writes are limited to write roots |
| Lost updates | `write(path, data, expectedSha256)` replaces a file only if its digest is the one the caller read; `null` means it must not exist. Otherwise `conflict` and nothing is written |
| Concurrent writers | A lock file serialises writers per path; the loser gets `conflict`. Replacement is by atomic rename (create is by `link`), so readers never see a partial file |
| Concurrent grants | `scopesOverlap` detects overlapping write roots. Enforcing it at claim time is part of the first executable write kind |

## Coding tickets

A `coding` contract names a registry repository. The card's `repo` must equal it, and the registry must give the persona a builder grant on some enabled machine.

```json
{
  "version": 1, "kind": "coding", "kindVersion": 1, "persona": "example-builder",
  "harness": { "runtime": "codex", "model": "example-model" }, "capabilities": ["git", "node"],
  "workspace": { "type": "git-worktree" }, "environment": { "profile": "node-scratch-db" },
  "credentialRefs": [], "repository": "engine", "vault": { "read": [], "write": [] },
  "limits": { "minutes": 90 }
}
```

Registry grant (existing registry files): the agent's `github_identity`, the repository's `url` and `base`, and on the machine a `repositories` entry with `checkout`, `githubIdentity`, `credentialRef` and all of `read`, `push`, `pull-request`. There is no `merge` operation. The persona, the account and the machine mapping must name the same account.

### Who holds what

| Part | Holds | Never holds |
|---|---|---|
| Coordinator (the host worker process) | The GitHub token, the approved checkout, the publisher | |
| Coding runtime (Codex) | A sandboxed worktree it may write | The token, the publisher, the approved checkout, the vault, the home directory, the worktree's `.git`, network access, web search, sub-agents |
| Server | The frozen policy, the evidence, the decision | Any GitHub credential |

The runtime is told to return only a JSON object with two bounded strings, `summary` and `tests`. Anything else fails the attempt before a commit exists. The coordinator, not the runtime, stages and commits (as the builder account on the single branch `bot/<persona>/<card>`), scans the exact commit and pull request text, and pushes.

### Order of an attempt

1. **Claim.** The server resolves the builder grant once and freezes it on the attempt (`coding_policy`), with the head a correction builds on (`prior_head`) and its `round`. The lease carries them.
2. **Local check.** The worker resolves the same grant from its own registry. If it differs from the lease, nothing starts.
3. **`authorize build`.** The server re-reads the registry and the board: a changed account, a withdrawn operation, a disabled machine, a paused or retired persona or a cancelled attempt answers no, and nothing is launched.
4. **Identity preflight.** The coordinator asks GitHub who the token is and what the repository allows. Another account, an archived repository or missing push permission stops the attempt before the runtime starts.
5. **Build.** Fetch the base (or the reviewed head) into a bare repository, add a worktree, launch the runtime, send the start receipt, heartbeat.
6. **Publish.** Scan the exact commit; `authorize publish` (the server must already hold the start receipt, so a lost launch receipt can never lead to a push); push the exact commit only if the branch does not already hold it; `authorize publish` again; find or open the one pull request. The commit is written to a private receipt before any push, so a retry after a lost response reuses it, and an open pull request for the branch is reused rather than duplicated.
7. **Finish.** The artifact is the evidence: card, attempt, machine, persona, repository, branch, native session, pull request number and URL, author and exact head. The server checks every field against the frozen policy and the launch receipt. A mismatch holds the card as `unknown` for the owner.

An error after the first `authorize publish` is retried once in the same process from the stored commit; if that fails the attempt is reported `unknown`, never `failed`, because a push may have happened.

### Review is independent of the builder

A successful finish moves the card to **`review`**, never `done`. A database trigger refuses `done` on a coding card from every lane (`board_card_finish`, `board_card_move`, a direct update) unless it happens inside a decision. The builder's runtime has no board credential, and the decision route has no builder path.

`POST /tickets/:card/decision` (owner session):

```json
{ "decision": "approved", "head": "<40 hex of the pull request head>", "note": "optional", "mergeReceipt": { "commit": "<40 hex>", "url": "https://..." } }
```

- The decision names the exact head it judged; if the pull request moved, it answers 409.
- A rejection needs a `note`. The card returns to `ready` with `rounds` incremented. The next claim builds a correction on the same branch, bound to the rejected head, with the note as feedback. A correction that adds no commit is held as `unknown`.
- A card returned to `ready` without a recorded rejection is not continued. After 3 corrections the card is blocked for the owner.
- An approval records who decided and an optional merge receipt the person recorded. The engine never merges, and approval does not deploy.
- One decision per attempt, final, and the builder persona name is refused.

Automatic review and shipping were retired in PR #264. This decision is an owner decision; a registered reviewer other than the builder can be added later behind the same route.

### Known limits

- The worker poll loop does not yet call the coding runtime; `hostCodingRuntime` is the factory a caller wires in.
- The Codex permission flags in `codingSandbox` come from the preserved adapter and were not exercised against a live Codex CLI in this change.
- An attempt whose process dies after the start receipt expires as `unknown` and needs the owner. A new claim over an `unknown` attempt is not blocked by the server; the coordinator refuses a branch that already exists.
- If the start receipt is lost after the launch, nothing is published, but the preparing attempt expires and the card is requeued, so a second harness may begin.
- The coding sandbox has no network, so a task that needs a package install cannot run in it.
- A native Claude Code run needs its own model API. A profile with `isolation: sandboxed-inference` (opt-in, macOS and `claude-code` only) gives it provider-only transport through a coordinator-owned broker; see [Native coding with provider-only inference](native-coding-inference.md). The worker takes the mode from its local registry profile and refuses `trusted-worktree`, `coordinator-only` and `compiled-handler` for coding.

## Example: a vault contract that writes

```json
{
  "version": 1, "kind": "vault", "kindVersion": 1, "persona": "example-editor",
  "harness": { "runtime": "codex" }, "capabilities": ["codex-cli"],
  "workspace": { "type": "scoped-vault" }, "environment": { "profile": "research-basic" },
  "credentialRefs": [], "vault": { "read": ["Areas/example-topic"], "write": ["Areas/example-topic/drafts"] },
  "limits": { "minutes": 30 }
}
```

Registration accepts it when a machine can serve it. The enforcement primitives for it (write roots, digest-checked replacement, conflict) exist and are tested; the worker loop that launches it does not.

## Registering a kind or retiring one

Adding an executable kind is a code change reviewed with its tests: a catalogue row in `app/shared/tasks.ts` with `status: 'executable'`, a worker preparer for its workspace, and tests for each failure above. Retire a kind by setting its row to `defined`: new registrations are refused, claims of existing cards block them with the reason, and recorded attempts keep the contract they ran under.

## Not covered

No contract field can carry a secret, a command line or a path outside the vault. A real research launcher, vault writing, multi-harness support, UI and CLI wrappers for registering contracts or deciding on a pull request are not part of this change.

## Register from an owner workstation

Use the owner's board HTTPS credential instead of calling the service against a laptop database role:

```sh
exoc board execution <card-id> /tmp/task-contract.json
```

The command posts the task contract to `POST /api/board/cards/:id/execution`. The server accepts only the owner identity (browser session, owner board token, or owner workstation credential). Persona tokens cannot register contracts. Repeating the same contract returns its original digest; a different contract is refused. The separate board `--contract` option is descriptive card metadata and does not register an execution contract.

Set optional `targetMachine` in the task contract to pin execution to one registered machine. Registration checks that the target can serve the contract, and other machines cannot claim it. Omit it for normal routing across eligible machines. Keep the card blocked while registering, then move it to ready after verification.

### Finish an owner-reviewed coding smoke ticket

```sh
exoc board execution-decision <card> approved <exact-pr-head> --note "Smoke checked; PR left unmerged"
```

This uses the owner HTTPS identity and the same decision service as the browser. It checks the finished attempt's exact head, refuses duplicate or stale decisions, and records the authenticated owner as the decider. An approval can finish a smoke ticket without claiming a merge. A rejection requires a note. Persona and ordinary host credentials cannot use the route.

Native Claude coding requests the two-field report through `--json-schema` and reads the successful result's `structured_output`. Markdown fences are not parsed as a coding report. Existing unstructured harness callers retain their text result, and authentication or runtime errors remain failures.
