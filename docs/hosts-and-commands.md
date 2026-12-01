# Hosts and commands

Status: **pilot, off by default**. Enable it with `MODULES=host-pilot`. The only command handler today is `word-count`.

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

5. Open **Commands** in the Work menu (or `/commands`). Once the worker has polled, `count-words` shows **Available** and `sample-host` shows online with its last-seen time. That is your proof the first poll worked.

To add a second host or command, run `setup` again with new IDs, or `secondbrain host-config machine <id>` / `command <id> --handler word-count`, then apply again. Existing files are never overwritten.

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
