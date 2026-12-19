# Hosts and commands

## Reusable commands

An agent running on a machine can register an executable script with
`zovo reusable-command register <name> <script>` and run it with
`zovo reusable-command run <name> [args...]`. The invocation runs directly
under the caller's local account and uses its existing environment. It does
not start an agent session. Registration stores a local executable copy inside
the vault's ignored `.reusable-commands/` directory. Use `list` to see
the local names and `unregister <name>` to remove a registration.

A paired worker reports command names to the Reusable Commands tab on Hosts. The tab
shows which machine reported each command and when. It never receives the
script, its path, its arguments, or its output. Run a command from a session
on a machine that has registered it. Paired board tickets can launch through
Agent Dock with an empty command catalog and without the legacy host registry.


Enable the nodes module with `MODULES=nodes`.

## Paired workstations

Set `ownerWorkstation: true` on an enabled machine and apply the registry to let its paired CLI list commands and submit jobs. Both legacy and current host credentials work. This flag also grants access to owner workstation features such as board and memory. Treat the entire machine as trusted. Any process holding its credential can assert a roster persona. The server records that persona and the authenticated host. Pairing, registry changes and approval decisions remain owner operations.

Set `ORG_AGENT` to the requesting persona. Run `secondbrain host-command list`, then pipe a JSON object into `secondbrain host-command submit <command> <stable-key>`. Use `status <id>` and `result <id>` with the returned job ID and same persona. JSON objects use the node queue for ticket callers too. Workstation plain text becomes a text field. Command payloads stay separate from attribution.

The applied persona grant determines approval. In advisory mode, tickets can request commands executed on another machine within the token's requested scopes. The worker still needs the configured tools, credentials and pinned executable.

A *command* is a registered operation with typed inputs and a verified output. A *host* is a machine you control that polls your board server over HTTPS and runs the commands it is allowed to. An *agent* asks for a command from inside its ticket; the server checks its permission, queues the request, one eligible host claims it, and the result comes back with a SHA-256 you can verify. Nothing here lets an agent run an arbitrary shell command.

Three things are separate on purpose: the YAML you own (what exists and who may use it), the host's credential (which machine it is), and the agent's short-lived grant (which ticket it is working). Installing software on a host, or a host advertising a new capability, grants nothing.

## Quickstart: first host, first command

You need a built engine, a vault, and a running board server with `host-pilot` in `MODULES` (see the [pilot reference](host-command-pilot.md) for the module and migration steps).

1. Create the definitions. One command, safe to repeat:

   ```sh
   secondbrain host-config setup sample-host count-words writer
   ```

   First run prints `created command count-words` and `created machine sample-host`, then the line to put in the agent's roster file. A second run prints `kept ...` for both and changes nothing, so your edits and any other definitions survive. Setup never edits an agent file.

2. Grant the agent. In `.agents/org/config/agents/writer.yaml` add:

   ```yaml
   host_commands: [count-words]
   ```

3. Preview and apply the registry. As the signed-in owner, `POST /api/host-pilot/registry/preview`, check the change, then `POST /api/host-pilot/registry/apply` with the revisions it returned (details in the [pilot reference](host-command-pilot.md#enroll-and-run-the-example)). Edits in YAML take effect only after you apply them.

4. Pair the machine. On the host run `secondbrain host pair <origin> sample-host`; it prints a code like `ABCD-EFGH` and a link. Open the link in your signed-in browser (`/pair`), check the code matches the terminal, and approve. The host collects its credential itself, so no cookie or code is copied. Then `secondbrain host install` and `secondbrain host start`. The older route still works: issue a one-use code (`POST /enrollment-codes {"machine":"sample-host"}`) and `secondbrain host enroll <origin>` with the code on stdin.

   **Pairing without a browser (self-hosted).** If you can open a shell on the server (directly, over SSH or over Tailscale SSH), that shell is the authorization and the web page is not needed. Both commands below run on the server and use its database credentials:

   - One line from the new machine, with no code shown on screen: `ssh <server> secondbrain host issue-code sample-host | secondbrain host enroll <origin>`. The code works once and expires in 10 minutes.
   - For a machine that can only show a code (`host pair` on an edge device): on the server run `secondbrain host approve ABCD-EFGH`. It prints the machine that is asking and waits for `y`. Pass `--yes` only after you have compared the code yourself.

   Both refuse to run inside an agent run (`ORG_AGENT` or `SECONDBRAIN_AGENT_TOKEN` set). That guard prevents accidents; the real boundary is that agent accounts on the server must not be able to read its database credentials. A hosted installation has no server shell, so it keeps approving at `/pair`.

   **Client credential.** `secondbrain host-command` reads an agent token from `SECONDBRAIN_AGENT_TOKEN` first, then `~/.secondbrain/node/node.json`, then the worker's own enrollment written by `host pair` or `host enroll`. The server accepts an agent token or the owner's session for commands. A machine's paired identity alone is accepted for polling and reporting, and `host-command` says so when the server refuses it.

5. Open **Commands** in the Work menu (or `/commands`). Once the worker has polled, `count-words` shows **Available** and `sample-host` shows online with its last-seen time. That is your proof the first poll worked.

To add a second host or command, run `setup` again with new IDs, or `secondbrain host-config machine <id>` / `command <id> --handler word-count`, then apply again. Existing files are never overwritten.

## Policy: enforced or advisory

By default the registry is **enforced**: an agent runs only the commands in its `host_commands`, inside the environments, credential references, repositories and vault roots it was granted, and a machine serves only the commands, environment profiles and task kinds its YAML lists.

A vault where every agent and every machine belongs to one trusted owner can switch those two allow-lists to recommendations. Create `.agents/org/config/host-policy.yaml`:

```yaml
enforcement: advisory
```

Preview and apply the registry; the preview shows the change as `policy / enforcement`. Restart each host worker so it reads the file. Delete the file (or write `enforcement: enforced`) and apply again to go back.

| | Enforced (default) | Advisory |
|---|---|---|
| Which agent may ask for a command | Only agents that list it in `host_commands` | Every agent in the roster |
| Approval | The mode on the agent's grant | The agent's own grant if it has one; otherwise `owner-required` when any agent holds that command as `owner-required`, else `auto` |
| Agent `environments`, `credentialRefs`, `repos`, `vaultReadRoots`, `vaultWriteRoots` | Limits | Ignored: the lists stay in the YAML as the recommended scope |
| Which machine serves a command or profile | Only machines that list it | Every enabled machine whose declared `tools` and credential references cover it |
| Which machine serves a task kind | Only machines that list it in `taskKinds` | Every enabled machine with a runtime the kind supports |
| Who registers a task contract for a card | The owner | Any authenticated board caller |
| An agent with no `github_identity` | Cannot run a coding ticket | Builds under the one account, when every machine checkout uses the same account |

Advisory never changes a fact or a safety check. What a machine has still decides: `enabled`, `slots`, `ramGiB`, `tools`, `runtimes`, `credentialRefs`, `repositories` (a machine without the checkout cannot build) and its readiness probes. A disabled command, credential or repository stays off. Machine enrolment, ticket-bound grants, pinned executable digests, sandboxes, vault path and secret-file checks, fencing and the owner decision on a coding pull request are the same in both modes.

Use advisory only when you would give every agent every credential the machines hold: any agent can then ask for a deploy or a post, and only the approval mode and the machine's facts stand in the way.

## Write a ticket that uses a command

Give the agent an outcome it can check, not a procedure:

```text
Outcome: the word count of notes/sample.txt, recorded on this ticket.
Done when: the command result says 3 words and its output sha256 matches the downloaded file.
Optional: runs on any host; no special tools needed.
```

The agent follows the shared `host-commands` skill: it lists the commands it may use, describes one, uploads the input file, submits with a stable request key, polls its run, downloads the output, checks the digest, and comments the run ID and result on the ticket. If no authorized route exists it reports the specific blocker instead of improvising.

From a terminal the same flow is `secondbrain host-command`:

| Command | What it does |
|---|---|
| `list` / `describe <command>` | What this caller may run; schemas, eligible hosts, last seen, free slots |
| `submit <command> <request-key>` | Reads the text from stdin. The same key and text return the same run; a changed text under the key is a conflict |
| `status <run-id>` / `result <run-id>` | Run state, or the stored result once delivered |
| `history` | Recent runs this caller may see |
| `authorize <ticket> <board-run-id> <file>` | Exchanges the agent's board credential for a command grant, saved to a private file |

Point `SECONDBRAIN_HOST_SESSION_FILE` at the private session file first. The owner uses a signed-in session cookie; an agent uses the grant from `authorize`, which is bound to its ticket and expires within 15 minutes.

Expected result for a file containing `one two three`: `{"count": 3}`, and for the staged 13-byte input an output manifest with a 64-hex `sha256` that matches the downloaded bytes.

## Owner controls over HTTPS

From an owner workstation, `cli-board` (or `exoc board`) drives the node queue through the board's HTTPS door with the owner's board credential (`BOARD_URL`, `BOARD_TOKEN`). No database connection is opened on the laptop.

| Command | What it does |
|---|---|
| `node-command <card> <command> <request-key> --host <machine> --text <text>` | Queues one registered command for the card's assigned persona, pinned to one machine. The persona's grant, the command's `enabled` flag and its environment and credential grants are checked as for any enqueue. The same key, card, machine and text return the same item; anything different under the key is a conflict (409) |
| `node-result <card> <item>` | The item's state, stored result and attempts. An item that does not belong to the card answers 404, the same as a missing item |
| `node-registry-preview` | Reads the private host registry YAML on the server and diffs it against the active revision. Prints the `node-registry-apply` line to run |
| `node-registry-apply <base\|null> <revision>` | Applies the previewed registry. Both revisions come from the preview; if the YAML or the active registry changed since, the server refuses (409) and you preview again |
| `node-enrollment <machine> <new-file>` | Issues a one-use enrollment code (valid 10 minutes) for a registered machine and writes it to a new file created with mode 0600. The file must not exist. The code is never printed |

The routes behind them are `POST /api/board/cards/:id/node-commands`, `GET /api/board/cards/:id/node-items/:item`, `POST /api/board/node-registry/preview`, `POST /api/board/node-registry/apply` and `POST /api/board/node-enrollment`. Each accepts only the owner: a signed-in session, the owner's own board token, or a machine credential for a machine marked `ownerWorkstation: true`. Persona tokens (`hca_`), other roster members' board tokens and ordinary machine credentials get 403, and an unauthenticated request gets 401, before any input is read. They add no general access to the node API.

## The host worker loop

An enrolled worker (`secondbrain host start`, which runs `cli-host-worker --enrolled`) runs three loops in turn on every pass:

1. The legacy command lease (`/api/host-pilot/poll`), which first redelivers any receipt left from a restart.
2. The core node queue (`/api/nodes/poll`), when the machine is listed in the vault's registry. It sends tool and credential readiness probes (`ok`, `ready`, `missing` and so on, never a value) and `acceptedTypes: ["command"]`, so the server reserves only command items for it. Ticket items stay queued for their own protocol. A failed core poll (an older server, a registry not yet applied) is logged and the other loops keep running; a rejected machine credential stops the worker.
3. Coding tickets (`/api/host-pilot/tickets/poll`), when the machine's registry entry lists the `coding` task kind.

`acceptedTypes` is optional on `/api/nodes/poll`; a caller that omits it is offered every item type, as before.

## Read the Commands page

- **Commands and availability.** Per command: *Available* (an eligible host is online with a free slot), *Busy* (online, all slots in use), *Offline* (every eligible host stopped polling; requests queue) or *No host configured*. Online means the server saw a poll within 45 seconds. A free slot is advisory until the server grants a lease. The owner view also lists which agents hold a grant; an agent never sees other agents' grants or machines it may not use.
- **Run history.** Filter by command, machine, state and ticket. *Queued* is waiting for a host (the page says when that is because hosts are offline). *Claimed* and *Running* are distinct. *Delivered* means the output is stored and verified. *Failed* names where it stopped: before launch (permission), staging or preflight (for example a digest mismatch, zero program starts), or while running. *Outcome unknown* means execution may have started without a trustworthy receipt; it waits for reconciliation and is never retried automatically.
- **Details** shows run and attempt IDs, command and policy revisions, input and output size and SHA-256, the log, and a download link. Logs are shortened and stripped of credentials and home-directory prefixes before they leave the server.

## Diagnose a failure

| You see | Likely cause | Do this |
|---|---|---|
| Queued, *Waiting: every eligible host is offline* | The worker is stopped or revoked | `secondbrain host status` and `host logs` on the machine |
| Queued, *No host configured* | No enabled machine lists the command | Add it to the machine YAML, apply |
| Failed, *permission* | The grant was removed before a host claimed the request | Re-grant in the agent YAML, apply, resubmit with a new key |
| Failed, *staging or preflight* | Input digest or size mismatch, changed executable | The failing check is in the reason; fix the input and resubmit |
| Outcome unknown | The worker lost contact after launch | Decide with the owner; do not resubmit blindly |

## Drain and revoke

`secondbrain host drain` lets the active run finish and stops claiming. To retire a machine, drain, then revoke its credential (`secondbrain host revoke`); a revoked worker is refused on its next call.

## Removing a grant

Delete the command from the agent's `host_commands` and apply. From the next request on, that agent's list is empty, `describe` answers 404 without naming any machine, submission is refused, its earlier runs stop being readable by it, and a request still queued is failed before any host starts it. A run that already started keeps its recorded outcome and stays visible to the owner.

### Comments in paired board runs

A paired board claim includes the ticket body and its comments ordered by ID, with each comment author, timestamp and body. Agent Dock includes this context in every supported runtime prompt. Workers refresh `secondbrain board show <id> --json` before reporting a blocker and before finishing to pick up corrections posted during a run. Comments retain their authorship and do not grant additional permissions. An older worker payload without comments remains accepted.
