# Host task contracts

Status: **pilot** - ready research tickets run on an enrolled host through a versioned task contract; coding and vault-writing contracts are specified here but no worker executes them yet.

This page is the contract for a **worker-owned ticket**: a board card that an enrolled host claims, runs in a prepared workspace and completes with a verified artifact. It belongs to the optional `host-pilot` module and extends the [host command pilot](host-command-pilot.md): same machine credential and approved HTTPS transport, a separate lease and receipt protocol. It is not generic peer pairing; a host talks only to the board server that enrolled it.

## What is shipped and what is not

| Capability | State |
|---|---|
| Task contract schema, supported-combination catalogue, registry validation | Shipped |
| Research tickets: claim, temporary read-only workspace, receipts, verified artifact | Shipped, tested with an injected launcher |
| One dispatch owner, dependency gate, duplicate-delivery, cancellation and late-completion fencing | Shipped |
| Scoped vault read/write primitive with traversal, symlink and conflict defences | Shipped as a library (`hosts/vault-scope.ts`), used by research for **read** |
| A launcher that starts a real Codex session | **Not shipped.** The worker takes a `TicketLauncher`; wire your own |
| Coding tickets (worktree, tests, PR) | Defined only. A contract naming `coding` is refused at registration |
| Vault-writing tickets | Defined only. Refused at registration. Claim-time write-root conflict checks arrive with the first executable write kind |
| Multiple harnesses | Not shown. Only `codex` is listed as a harness for the one executable kind |

The research workspace is a temporary, read-only **copy** of the granted read roots. It shows that a harness can read approved notes and return a report. It does not show that any harness can safely write to a vault.

## Terminology

| Term | Meaning |
|---|---|
| Board `cards.kind` | A board field (`work`, `spec`, `build`, ...). Not used by this contract |
| Board `cards.work_type` | A board field (`research`, `coding`, ...). Used only to refuse a card whose type cannot fit the task kind. A card with no work type is accepted |
| **Task kind** | The versioned execution contract named in `kind` (`research`, `coding`, `vault-write`) with its `kindVersion` |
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
  "kind": "research",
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
| `research` | executable | `codex` | `temp-readonly` | read roots only, no write | `research` |
| `coding` | defined | `codex`, `claude-code` | `git-worktree` | none | `coding` |
| `vault-write` | defined | `codex` | `scoped-vault` | read and write roots | `writing`, `ops` |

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
taskKinds: [research]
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
| `POST .../tickets/heartbeat` | Extend the lease | `{state: "ok", deadline}`, `{state: "cancelled"}` (stop now), or 409 |
| `POST .../tickets/finish` | `succeeded` (with digest-verified artifact), `failed`, or `unknown` | 204; 409 if fenced |

Owner session routes: `POST /tickets/contracts` (register), `GET /tickets/:card/explain` (why a card is not running, per machine), `POST /tickets/:card/cancel`.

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

## Worker preparation (research)

`runTicketOnce` in `app/server/src/hosts/ticket-worker.ts`:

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

## Example: coding contract (defined, not executable)

```json
{
  "version": 1, "kind": "coding", "kindVersion": 1, "persona": "example-builder",
  "harness": { "runtime": "codex" }, "capabilities": ["git", "node"],
  "workspace": { "type": "git-worktree" }, "environment": { "profile": "node-scratch-db" },
  "credentialRefs": ["repo-push"], "vault": { "read": [], "write": [] },
  "limits": { "minutes": 90 }
}
```

Registration answers 422 `kind coding is defined but no worker executes it`.

## Example: scoped vault-writing contract (defined, not executable)

```json
{
  "version": 1, "kind": "vault-write", "kindVersion": 1, "persona": "example-editor",
  "harness": { "runtime": "codex" }, "capabilities": ["codex-cli"],
  "workspace": { "type": "scoped-vault" }, "environment": { "profile": "research-basic" },
  "credentialRefs": [], "vault": { "read": ["Areas/example-topic"], "write": ["Areas/example-topic/drafts"] },
  "limits": { "minutes": 30 }
}
```

Registration answers 422 for the same reason. The enforcement primitives for it (write roots, digest-checked replacement, conflict) exist and are tested; the executable kind that uses them does not.

## Registering a kind or retiring one

Adding an executable kind is a code change reviewed with its tests: a catalogue row in `app/shared/tasks.ts` with `status: 'executable'`, a worker preparer for its workspace, and tests for each failure above. Retire a kind by setting its row to `defined`: new registrations are refused, claims of existing cards block them with the reason, and recorded attempts keep the contract they ran under.

## Not covered

No contract field can carry a secret, a command line or a path outside the vault. A real harness launcher, coding, vault writing, multi-harness support, UI and CLI wrappers for registering contracts are not part of this change.
