---
name: host-commands
description: How an agent runs a registered command on a machine the owner controls, under its own ticket, and verifies the result. Load when a ticket needs work only a host command can do (for example counting words in a file on another machine), when the owner says "run the command", or when you wonder what commands exist for you. Not for running arbitrary shell on another machine.
---

# host-commands: ask a registered machine to run a registered command

You may do a step yourself when your session has the tools, inputs and permission for it. Use a host command only when the ticket names one or the step needs a capability you do not have here. Never try to reach another machine any other way.

Everything you may do is decided at run time by the owner's applied policy. Do not assume a command name, a host or a permission from this file or your memory. Ask the server.

## Steps

1. **Get your session.** In a ticket run you hold a board credential (`BOARD_URL` and `BOARD_TOKEN`, the same ones `cli-board` uses) and an active run on the card; its numeric ID is listed under the card's runs in `cli-board show <ticket-id>`. Exchange them for a command grant bound to this ticket and run:
   `secondbrain host-command authorize <ticket-id> <board-run-id> <new-session-file>`
   then `export SECONDBRAIN_HOST_SESSION_FILE=<that file>`. The file is private (mode 0600). Never print it, never put it in a comment or a commit. It expires in 15 minutes; authorize again if it does.
2. **List what you may run.** `secondbrain host-command list`. An empty list means you have no grant: stop and go to *When you cannot proceed*.
3. **Describe the one you need.** `secondbrain host-command describe <command>`. Read `inputSchema`, `outputSchema` and `availability`:
   - `available`: submit now.
   - `busy`: submit; it queues until a slot frees.
   - `offline`: submit only if the ticket can wait; say so on the ticket.
   - `unconfigured`: no host serves it. Do not submit; report it.
4. **Submit once, with a stable key.** Choose one request key for this intended invocation (for example `<ticket-id>-count-1`) and keep it. Repeating the same key and input returns the same run; a different input under the same key is refused.
   `printf '%s' "$TEXT" | secondbrain host-command submit <command> <request-key>`
   Save the run `id` it returns.
5. **Follow the run.** `secondbrain host-command status <run-id>` until `state` is `succeeded` or `failed`. `unknown` means the outcome could not be established: do not resubmit, report it. A transport error or timeout is not proof the command failed; check status by run ID first.
6. **Take the result.** `secondbrain host-command result <run-id>` prints the stored result. If it names an `output` with `sha256` and `bytes`, download the bytes, hash them yourself and compare before you trust them.
7. **Verify against the ticket.** Check the result against the ticket's acceptance line (for the sample: three words in the supplied file, count `3`).
8. **Record it.** Comment on the ticket (`cli-board comment <ticket-id> "..."`) with the command, run ID, host, count or digest, and whether the acceptance check passed. Then finish the ticket per the `org-member` skill.

## A worked ticket

```text
Outcome: the word count of notes/sample.txt (it contains three words), recorded here.
Done when: the host command result is 3 and, if an output file is returned, its sha256 matches the bytes you download.
Optional: any host; no special tools.
Skills: host-commands, org-member.
```

Expected trail: `list` shows `count-words` available, `submit` returns a run ID, `status` reaches `succeeded` with `count: 3`, and your comment names the run ID and the digest you checked.

## When you cannot proceed

If `list` is empty, `describe` answers 404, or `submit` is refused, you have no authorized route. That is a blocker, not an error to work around. Do not retry with other credentials, do not ask another agent to submit for you, do not look for the machine. Block the ticket with the exact blocker, for example:
`cli-board finish <ticket-id> --blocked needs-owner "host-commands: no grant for count-words (list returned empty); owner must add it to host_commands for <your name> and apply the registry"`.

A denial reveals nothing about machines. If you were granted a command and it later disappears from `list`, the owner removed the grant: stop, record it, and do not resubmit.
