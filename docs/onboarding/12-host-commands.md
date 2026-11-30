# Accept host commands on two machines

Status: **pilot, owner-only**. This is the canonical acceptance runbook for the
`host-pilot` module at engine revision
`b973139ad3b77ef3c9c5cde40bfa6557feae0785`. It uses only commands and HTTP
routes reachable at that revision. It does not deploy, enroll, revoke or change
a live installation by itself.

The pilot lets a signed-in owner submit a bounded text file to the board server.
One of two enrolled workers downloads and verifies the file, counts its words,
uploads a result file and leaves a fenced execution receipt. Use throwaway
machine IDs, request keys and files when following this runbook.

## Know the release boundary

The following distinction prevents an operator from copying a proposed command
that their installed engine does not contain.

| Capability | Revision prerequisite | Acceptance status |
|---|---|---|
| YAML generator, registry preview/apply, owner HTTP API, foreground worker, artifacts, durable receipts and revocation | `d23796a713e9397d48a5153a798f894eeaeaff8c` or later | Available in this runbook |
| `secondbrain host-command list`, `describe`, `submit`, `status`, `result`, `history`, `authorize` | Source landed through `21a32c47d032ef03467a9f3c6fee1d7996056b05`. The launcher registers it from the revision that adds the Commands page | Available from that revision. The audited revision above cannot invoke it |
| `secondbrain host enroll`, `install`, `start`, `status`, `logs`, `drain`, `stop`, `revoke` | Source landed through `b973139ad3b77ef3c9c5cde40bfa6557feae0785`. The launcher registers it from the same revision | Available from that revision. The audited revision above cannot invoke it |
| Agent identity, agent command grants, ticket-bound submission, filtered discovery and attempt history | Merged after the audited revision (ticket-bound authority) and covered by `host-agent-authority.test.ts` and `host-commands-fresh-workflow.test.ts` | Implemented and tested. An explicit reconcile/retry operation is still absent; a live agent run is not yet recorded |
| Host Commands web page | `/commands` (Work menu), `app/web/src/routes/HostCommands.tsx`; see [Hosts and commands](../hosts-and-commands.md) | Available from the revision that adds it; on the audited revision inspect HTTP evidence instead |

The two CLI implementations are source references, not usable commands at this
revision. Do not bypass the feature manifest or call compiled entry files to
complete this checklist. Repeat this source audit after upgrading: the feature
manifest must name the CLI entry, the launcher must expose it, and the
referenced route or handler must exist in the same revision.

The shipped instructions trace to these implementation points at the audited
revision:

| Instruction | Implementation |
|---|---|
| `secondbrain host-config` | `app/server/src/cli-host-config.ts`, registered by `app/server/src/addons/host-pilot/manifest.ts` |
| `secondbrain host-worker` | `app/server/src/cli-host-worker.ts`, `app/server/src/hosts/worker.ts` and the same manifest |
| Owner CLI | `app/server/src/cli-host-command.ts` and `app/server/src/hosts/owner-client.ts`; registered as `host-command` from the Commands page revision |
| Managed worker CLI | `app/server/src/cli-host.ts` and `app/server/src/hosts/lifecycle.ts`; registered as `host` from the same revision |
| Registry preview and apply | `app/server/src/addons/host-pilot/routes.ts` and `app/server/src/hosts/registry.ts` |
| Enroll, submit, poll, start, finish, status and revoke | `app/server/src/addons/host-pilot/routes.ts` and `app/server/src/hosts/service.ts` |
| Input and output transfer with SHA-256 | `app/server/src/hosts/artifacts.ts` and `app/server/src/hosts/artifact-worker.ts` |
| Restart receipts and unknown outcomes | `app/server/src/hosts/receiptJournal.ts`, `app/server/src/hosts/worker.ts` and `app/server/src/hosts/service.ts` |

## Before machine A and machine B

You need an already working private vault and board server, Node 22, PostgreSQL
15 or later with pgvector, and the engine built on all three machines. Enable
the optional module on the server:

```dotenv
MODULES=host-pilot
```

Apply the normal engine migrations, restart the server, and sign in as its
owner. Keep the session cookie, enrollment codes and worker tokens in a private
shell or credential store. The examples below deliberately use placeholders.
Set these variables separately in each private shell:

```sh
BOARD_ORIGIN=https://brain.example.com
OWNER_COOKIE='session=<signed-in-owner-cookie>'
API="$BOARD_ORIGIN/api/host-pilot"
```

Use the engine checkout pinned in the vault. If `secondbrain` is not on `PATH`,
replace it with `.secondbrain/app/bin/secondbrain` from the vault root.

## 1. Generate two hosts without losing the first

On the server, generate the command and machine A definitions:

```sh
secondbrain host-config command count-words --handler word-count
secondbrain host-config machine machine-a
```

Edit the generated private machine file to this shape:

```yaml
id: machine-a
enabled: true
slots: 1
commands: [count-words]
```

Run setup again for machine B:

```sh
secondbrain host-config machine machine-b
```

Edit its file to the same shape with `id: machine-b`. Then repeat all three
generator commands. Each must refuse to overwrite an existing definition with
`Definition already exists`; confirm both machine files and the command file
still contain the edits you made. This is the repeat-setup preservation check.

Preview and apply the complete registry:

```sh
curl -fsS -b "$OWNER_COOKIE" -H "Origin: $BOARD_ORIGIN" \
  -H 'Content-Type: application/json' -d '{}' \
  "$API/registry/preview" > /tmp/host-preview.json
jq '{baseRevision,revision,before,after}' /tmp/host-preview.json

jq '{baseRevision,revision}' /tmp/host-preview.json | \
  curl -fsS -b "$OWNER_COOKIE" -H "Origin: $BOARD_ORIGIN" \
    -H 'Content-Type: application/json' --data-binary @- \
    "$API/registry/apply" | jq .
```

Expected evidence is a 64-character candidate `revision`, a reviewed `after`
containing `machine-a`, `machine-b` and `count-words`, and an apply response with
that revision. Save the revision in the acceptance record. A concurrent change
returns HTTP 409; preview and review again instead of forcing it.

## 2. Enroll A and B

Issue a single-use code for each machine from the owner shell. Do not paste the
responses into a ticket or log.

```sh
curl -fsS -b "$OWNER_COOKIE" -H "Origin: $BOARD_ORIGIN" \
  -H 'Content-Type: application/json' -d '{"machine":"machine-a"}' \
  "$API/enrollment-codes"
curl -fsS -b "$OWNER_COOKIE" -H "Origin: $BOARD_ORIGIN" \
  -H 'Content-Type: application/json' -d '{"machine":"machine-b"}' \
  "$API/enrollment-codes"
```

On each corresponding worker, exchange only its code and retain the returned
token in that machine's private environment:

```sh
curl -fsS -H 'Content-Type: application/json' \
  -d '{"code":"<single-use-code>"}' "$API/enroll"
export SECONDBRAIN_HOST_TOKEN='<returned-token>'
export SECONDBRAIN_HOST_STATE_DIR='<private-persistent-directory>'
```

The response identifies the enrolled machine. The state directory must survive
worker restarts because it holds unacknowledged receipts. Start both workers in
separate foreground terminals:

```sh
secondbrain host-worker "$BOARD_ORIGIN"
```

There is no heartbeat or host-status route at the audited revision. A quiet worker means no
work, not proven connectivity. The first claimed request is the poll check.

## 3. Fresh-owner file acceptance

In a private scratch directory on the owner machine, create exactly three words
without a trailing newline and compute the input digest:

```sh
printf 'one two three' > input.txt
INPUT_SHA=$(sha256sum input.txt 2>/dev/null | cut -d' ' -f1 || shasum -a 256 input.txt | cut -d' ' -f1)
wc -c < input.txt
printf '%s\n' "$INPUT_SHA"
```

Expect `13` bytes. Upload the bytes and require the server to agree with the
digest:

```sh
curl -fsS -b "$OWNER_COOKIE" -H "Origin: $BOARD_ORIGIN" \
  -H 'Content-Type: application/octet-stream' \
  -H "x-content-sha256: $INPUT_SHA" --data-binary @input.txt \
  "$API/artifacts" > input-manifest.json
jq . input-manifest.json
```

Expect `bytes: 13`, the same `sha256`, and an opaque artifact `id`. Submit it
with a key that stays fixed for this intended invocation:

```sh
jq -n --arg key acceptance-three-words --slurpfile input input-manifest.json \
  '{command:"count-words",requestKey:$key,input:$input[0]}' | \
  curl -fsS -b "$OWNER_COOKIE" -H "Origin: $BOARD_ORIGIN" \
    -H 'Content-Type: application/json' --data-binary @- \
    "$API/requests" > submission.json
RUN_ID=$(jq -r .id submission.json)
curl -fsS -b "$OWNER_COOKIE" "$API/requests/$RUN_ID" | tee status.json | jq .
```

Poll the last command until it is terminal. Expect `state: succeeded`, `count: 3`
inside `result`, and nonempty `machine`, `attempt`, `generation`,
`commandRevision` and `registryRevision`. These fields are the available
identity, request, attempt and policy evidence. The caller identity is fixed to
`owner`; the pilot does not expose an agent principal. It also has no attempt-log
API, so a logs acceptance is gated rather than silently inferred.

Download and verify the result bytes before reading them:

```sh
curl -fsS -b "$OWNER_COOKIE" "$API/requests/$RUN_ID/output" -o count.json
OUTPUT_SHA=$(sha256sum count.json 2>/dev/null | cut -d' ' -f1 || shasum -a 256 count.json | cut -d' ' -f1)
test "$OUTPUT_SHA" = "$(jq -r .result.output.sha256 status.json)"
test "$(wc -c < count.json | tr -d ' ')" = "$(jq -r .result.output.bytes status.json)"
test "$(jq -r .count count.json)" = 3
printf 'input=%s output=%s run=%s\n' "$INPUT_SHA" "$OUTPUT_SHA" "$RUN_ID"
```

Record both digests, byte counts, run ID, machine, attempt, generation and the
two revisions. Do not record cookies, enrollment codes or worker tokens.

To prove both workers rather than merely having both online, note which machine
claimed this run. Disable that machine in its private YAML, preview and apply,
then submit the same three-word file under a new request key. The other machine
must claim and succeed. Restore and apply the two-enabled-machine registry after
recording the second machine, run and attempt. A scheduler is free to choose
either eligible machine, so two simultaneous workers alone are not evidence that
both can execute.

## 4. Replay and conflict

Repeat the exact submission with the same owner identity, key and manifest. Its
returned ID must equal `$RUN_ID`; no second run is created.

```sh
jq -n --arg key acceptance-three-words --slurpfile input input-manifest.json \
  '{command:"count-words",requestKey:$key,input:$input[0]}' | \
  curl -fsS -b "$OWNER_COOKIE" -H "Origin: $BOARD_ORIGIN" \
    -H 'Content-Type: application/json' --data-binary @- "$API/requests" | \
  jq --arg id "$RUN_ID" -e '.id == $id'
```

Now reuse the key with a different payload. Expect HTTP 409 and no new run:

```sh
curl -sS -o conflict.json -w '%{http_code}\n' -b "$OWNER_COOKIE" \
  -H "Origin: $BOARD_ORIGIN" -H 'Content-Type: application/json' \
  -d '{"command":"count-words","requestKey":"acceptance-three-words","text":"changed payload"}' \
  "$API/requests"
curl -fsS -b "$OWNER_COOKIE" "$API/requests/by-key/acceptance-three-words" | \
  jq --arg id "$RUN_ID" -e '.id == $id'
```

## 5. Tamper after reservation but before start

This check uses the HTTP protocol directly so there is a real pause between
reservation and launch. Stop both foreground workers first. Submit a new inline
request with key `acceptance-policy-tamper`, then poll once as machine A:

```sh
curl -fsS -b "$OWNER_COOKIE" -H "Origin: $BOARD_ORIGIN" \
  -H 'Content-Type: application/json' \
  -d '{"command":"count-words","requestKey":"acceptance-policy-tamper","text":"one two three"}' \
  "$API/requests" > tamper-run.json

curl -fsS -H "Authorization: Bearer $SECONDBRAIN_HOST_TOKEN" \
  -H 'Content-Type: application/json' -d '{"protocol":2}' "$API/poll" \
  > lease.json
jq . lease.json
```

On the server, remove `count-words` from machine A's private YAML, preview and
apply the change exactly as in step 1. Then post a launch receipt using the
lease's attempt and generation:

```sh
jq '{attempt:.lease.attempt,generation:.lease.generation,pid:12345}' lease.json | \
  curl -sS -o start-response.txt -w '%{http_code}\n' \
    -H "Authorization: Bearer $SECONDBRAIN_HOST_TOKEN" \
    -H 'Content-Type: application/json' --data-binary @- "$API/start"
```

Expect HTTP 412. Fetch the run and expect `state: failed`, no PID, and reason
`Host no longer qualifies for the reserved command`. That is zero-start denial
after policy tampering. Restore machine A's command and apply the restored
registry before continuing. This test token must be machine A's token.

## 6. Restart and unknown outcome

Durable receipt recovery is tested with a normal worker. Its journal records the
attempt before launch and keeps the terminal receipt until the server accepts
it. Restart the worker using the same token, origin and persistent state
directory. It must resend a pending receipt before polling for new work. Exact
receipt replay is harmless.

To exercise the unknown branch, stop the workers, reserve a fresh protocol 2
request as in step 5, post its `/start` receipt, then do not post `/finish`.
After the five-minute execution deadline, fetch the run. Expect `state: unknown`,
an `uncertainSince` timestamp and reason `Execution deadline passed without an
acknowledged result`.

Do not resubmit an effectful command after an unknown outcome. Inspect its
external effect and retained journal first. At the audited revision there is no explicit
owner reconciliation or retry endpoint, and the built-in word counter has no
external effect. Acceptance ends with the unknown run retained as evidence.

## 7. Fresh-agent denial gate

The available owner API cannot authenticate a fresh agent or bind a request to
a ticket. Demonstrate the current boundary without lending the owner cookie to
the agent:

```sh
curl -sS -o unauthorized.json -w '%{http_code}\n' \
  -H "Origin: $BOARD_ORIGIN" -H 'Content-Type: application/json' \
  -d '{"command":"count-words","requestKey":"fresh-agent-denied","text":"one two three"}' \
  "$API/requests"
```

Expect HTTP 403 and no run. The actionable blocker is: *agent identity,
ticket-bound authority and filtered discovery are not implemented at this
revision*. Do not describe this as a successful permission-removal test. Full
fresh-agent acceptance waits for an implementation that derives the caller from
agent authentication, checks the parent ticket and grant, and exposes only that
caller's commands.

## 8. Drain, revoke and roll back

The audited revision has no managed drain command. For the foreground worker, send SIGTERM
or Ctrl-C once. Its abort signal prevents another poll after the current
`runHostCommandOnce` returns, so allow an active word count to reach a terminal
state and confirm it through `/requests/<id>` before treating the worker as
drained. Killing the process is not a drain check.

Revoke each credential from the owner shell:

```sh
curl -fsS -o /dev/null -b "$OWNER_COOKIE" -H "Origin: $BOARD_ORIGIN" \
  -H 'Content-Type: application/json' -d '{"machine":"machine-a"}' "$API/revoke"
```

After revocation, a poll with the old token must return HTTP 401. Revocation
does not delete history. To retire the machine from scheduling, also disable or
remove its private YAML, preview the before/after policy and apply it.

Registry rollback is forward application of reviewed old content: restore the
previous private YAML, preview it against the current base revision, inspect
the diff, then apply the new candidate revision. There is no destructive
database rollback. To roll back an engine upgrade, drain workers first, retain
their receipt directories, restore the previously tested engine revision and
reapply the compatible registry.

## Acceptance record

Keep this checklist with the test ticket or release record. Commands shown in
this document are instructions; they are not evidence that somebody ran them.

- [ ] Engine commit and applied registry revision recorded
- [ ] Repeat setup preserved command, machine A and machine B definitions
- [ ] Both machines enrolled and each claimed a throwaway request
- [ ] Three-word input verified as 13 bytes with its SHA-256
- [ ] Result verified as count 3 with byte count and a second SHA-256
- [ ] Run, machine, request, attempt, generation and both revisions recorded
- [ ] Exact replay returned the same run; changed payload returned HTTP 409
- [ ] Policy tamper before start returned HTTP 412 and zero-start failure
- [ ] Restart resent or preserved a receipt; missing receipt became `unknown`
- [ ] Owner reconciliation gate recorded; no unsafe automatic retry
- [ ] Fresh unauthenticated caller returned HTTP 403; agent-identity gate recorded
- [ ] Foreground workers drained, old token returned HTTP 401 after revocation
- [ ] Previous registry content was previewed as a new rollback revision
- [ ] Agent discovery, ticket authority, attempt logs and managed lifecycle remain gated

For the lower-level endpoint and storage details, see the
[host command pilot reference](../host-command-pilot.md).
