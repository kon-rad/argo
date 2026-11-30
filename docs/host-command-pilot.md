# Host command pilot

Use the optional `host-pilot` module to send a word-count request from the board server to an enrolled worker. The server stores requests and results in its database. The worker polls the server over HTTPS. Each request carries a string of up to 65,536 characters.

For first setup, the Commands page and the agent workflow, start with [Hosts and commands](hosts-and-commands.md). For a fresh-owner walkthrough, a two-machine test matrix and the exact boundary
between shipped and unmerged commands, follow the canonical
[two-machine acceptance runbook](onboarding/12-host-commands.md). This page is
the lower-level API and storage reference.

Ready board tickets that a host runs (research with a versioned task contract) use the same machine credential and a separate lease protocol; see [Host task contracts](host-task-contracts.md).

## Configure the server

After building the app, run the engine CLI for the vault you want to configure. Use the same commands for a fresh vault and when adding a host later. For a standalone engine checkout, set `VAULT_ROOT` to the existing vault directory.

```sh
secondbrain host-config setup sample-host count-words
# or one definition at a time:
secondbrain host-config machine sample-host
secondbrain host-config command count-words --handler word-count
```

`setup` is the repeatable form: it creates the command and an enabled machine that offers it, and reports `kept` for anything that already exists.

Each command prints the path it created in the vault. Running it again reports that the definition already exists and preserves owner edits. For another machine, supply its own ID. A vault with the legacy aggregate machine roster must migrate it before using this generator.

The command definition generated for this example is shown below.

`.agents/org/config/commands/count-words.yaml`

```yaml
id: count-words
handler: word-count
```

The generated machine starts disabled, with one slot and an empty command list. To allow this host to count words, edit its file to the following values before previewing and applying.

`.agents/org/config/machines/sample-host.yaml`

```yaml
id: sample-host
enabled: true
slots: 1
commands: [count-words]
```

Add `host-pilot` to the server's configured modules and apply the engine migrations using your usual deployment process. Before enrollment, an owner previews the private YAML and applies its revision. When upgrading an existing pilot, drain workers before the upgrade, apply the existing YAML once and resume polling. The owner can revoke existing credentials and read command history even before first apply. Later edits take effect after the owner applies them. The server loads the last applied revision from PostgreSQL across restarts.

A machine may declare `ramGiB`; a command may declare `minRamGiB`. An omitted minimum allows any otherwise eligible machine. A positive minimum requires a declared capacity that meets it. The machine's optional `allowAgentSessions` flag declares a separate permission for future session hosting; it grants zero command IDs. The module is disabled by default.

Other vault tools can keep descriptive metadata in the same machine file under an optional `routing` mapping. It accepts three optional strings: `role` for a description, `ssh` for a host alias and `worktree_root` for the local worktree directory. The engine validates these fields and excludes them from the scheduler registry, revision digest and owner preview. Editing only this mapping preserves the active policy revision. Keep credential values in the host's credential store.

## Enroll and run the example

Use the signed-in owner's session on the board server for the owner requests below. Send same-origin JSON requests with `Content-Type: application/json`. The endpoint prefix for every row is `/api/host-pilot`.

| Caller | Method and path | Request body |
|---|---|---|
| Owner | `POST /registry/preview` | `{}` returns the current base revision, proposed revision and before/after definitions by ID. |
| Owner | `POST /registry/apply` | Echo the preview's `baseRevision` and `revision`. The base is `null` on first apply. |
| Owner | `POST /enrollment-codes` | `{"machine":"sample-host"}` |
| Worker | `POST /enroll` | `{"code":"<single-use enrollment code>"}` |
| Owner | `POST /requests` | `{"requestKey":"example-1","command":"count-words","text":"one two three"}` |
| Owner | `GET /requests/<id>` | Use the ID returned at submission. |
| Owner | `POST /revoke` | `{"machine":"sample-host"}` |

If the YAML changes after preview, or someone applies a different revision, apply returns HTTP 409. Preview again and review the new changes. Invalid YAML returns HTTP 400. In either case the previous revision continues to serve work. To restore an earlier configuration, restore those YAML files, preview them and apply against the current base.

Transfer the enrollment code privately to the target machine. Exchange it there for the worker token, then supply the token through the worker environment as `SECONDBRAIN_HOST_TOKEN`. Keep credentials out of vault YAML, command history and logs. Once the sample request is queued, run this on the enrolled machine using your own board origin:

```sh
secondbrain host-worker https://board.example --once
```

Read the request again as the owner. A successful sample returns a count of three. Reusing its request key with identical input returns the existing ID, including after command removal. Reusing it with different input returns HTTP 409. Omitting `--once` keeps the worker polling. Stop the worker process to stop polling. Revoke the machine to invalidate its worker access.

## Run a supervised worker

Use a stable built engine installation on the machine. On macOS run these commands from the logged-in user account. On Linux use an account with a systemd user manager. A Linux host that must run between logins also needs its administrator to enable lingering for that account.

1. Issue a one-use enrollment code for the enabled machine using the owner API above. Pipe that code from a private source to `secondbrain host enroll https://board.example` on the worker. Enrollment saves the machine identity, board origin and token in `~/.config/secondbrain/host-worker/enrollment.json` with mode 0600 in a 0700 directory. A second enrollment preserves the existing identity.
2. Run `secondbrain host install` then `secondbrain host start`. The installation creates a per-user macOS LaunchAgent or Linux systemd unit that calls the built Node worker. The generated unit references the current engine and Node paths. Keep both available to the service.
3. Run `secondbrain host status` for process state and `secondbrain host logs` for recent worker output. Use the board's request ID to retrieve the result.
4. For maintenance, run `secondbrain host drain`. The service supervisor sends SIGTERM. The worker finishes any active command and its receipt, then exits. Both `drain` and `stop` disable automatic startup until `start`. Upgrade the engine, reinstall the service if its paths changed, and start again.
5. For retirement, drain first. From a trusted owner session, pipe the session's private Cookie header value to `secondbrain host revoke https://board.example sample-host`. The API invalidates the machine credential. Once revocation is confirmed, the operator can remove the local enrollment file and generated service file. To enroll a replacement, issue a fresh one-use code. If the enrollment exchange was interrupted and its outcome is unknown, revoke the machine before repeating enrollment.

A service uses the local enrollment file directly. The service definition contains the executable path and startup policy. Worker logs contain lifecycle messages and errors. A rejected credential stops the supervised worker; network failures use the supervisor's restart delay.

## Worker lifecycle and limitations

The worker sends its bearer credential to `POST /poll`, `POST /start` and `POST /finish` under the same prefix. An enabled worker takes an eligible request when a slot is free. The server records a reservation, a start receipt and a terminal result. A lost or disconnected process can leave a reserved or running request that needs operator investigation.

## Run a command from the owner CLI

Set `SECONDBRAIN_OWNER_SESSION_FILE` to the path of a user-owned file readable only by its owner (mode 0600). Supply the signed-in owner's origin and session cookie as two JSON string fields, `origin` and `cookie`. The cookie field contains the single session cookie name/value pair. Store the file outside the vault. The CLI sends it only to that origin, requires HTTPS except on loopback, and refuses redirects.

```sh
secondbrain host-command list
secondbrain host-command describe count-words
printf 'one two three' | secondbrain host-command submit count-words example-1
secondbrain host-command status <run-id>
secondbrain host-command result <run-id>
```

List and describe read the applied registry revision. Submit reads text from stdin and returns a run ID. After a lost response, reuse the same request key and text. Result exits unsuccessfully until the run has succeeded.


## Count a private text file

Use the same registered word-count command with either inline text or a file. All endpoints below use the `/api/host-pilot` prefix. The owner uses the usual session cookie and matching Origin for writes.

1. Compute SHA-256 over the original file bytes. POST the bytes to `/artifacts` with Content-Type `application/octet-stream` and header `x-content-sha256` set to the lowercase hex digest. The response contains an opaque `id`, byte count `bytes` and `sha256`. The pilot accepts UTF-8 input up to 4 MiB.
2. To stage from an existing private S3-compatible media bucket, place the object at `host-pilot/inputs/<uuid>` and POST its UUID, byte count and SHA-256 as JSON to `/artifacts/import`. Use the manifest returned by the import in the next step. The server uses its configured B2 connection and validates the imported bytes. Workers receive only the scoped download.
3. POST `{"command":"count-words","requestKey":"file-example","input":<manifest>}` to `/requests`, substituting the returned object for `<manifest>`. Save the run ID. A replay of the same request key and payload returns that ID.
4. Poll `/requests/<id>`. During the reserved attempt, the assigned worker stages the file in a private temporary directory, checks its length and SHA-256, and removes it after decoding. Once running, it uploads a JSON result file containing the count. The server checks the manifest, the reported count and the attempt before accepting success.
5. Fetch `/requests/<id>/output` with the owner session. Verify its length and SHA-256 against `result.output` before reading the count. Download the result within 24 hours. The pilot stores bounded file copies in Postgres. Expired files become inaccessible immediately and are collected on the next input upload. The external source object's retention follows the bucket policy.

The built-in handler takes data only. This pilot has no script-backed executor. A staging failure records a failed run before launch, and a delivery failure records a failed run after launch.

Staged bytes are private to this pilot and expire after 24 hours. Later uploads reclaim expired rows. Run history retains the manifest beyond that window so the owner can match a previously saved output. The transfer endpoint rejects a request with a stale generation or a different machine credential.
## Recovering a command run

An owner can retrieve a previous submission with the same request key or with
`GET /api/host-pilot/requests/by-key/<request-key>`. A different payload under
the same key returns HTTP 409. Each new request pins the command and registry
revisions that the server accepted. Check the run ID, machine, attempt and
generation when reconciling a result.

The worker CLI stores its receipt journal below `~/.secondbrain/host-receipts`.
Set `SECONDBRAIN_HOST_STATE_DIR` to a private persistent directory to override
that location. Each server and enrollment has its own journal and permits one
active worker process. Keep that directory across restarts. A result stays on
disk until the server acknowledges it. On restart, the worker delivers pending
evidence before polling for another command.

A poll using protocol 2 gets a distinct attempt ID and a five-minute execution
deadline. Each HTTP request has a separate 30-second timeout. When execution
may have started and the terminal receipt is missing, the run becomes
`unknown` at reconciliation. The worker leaves it there unless it recovers
matching terminal evidence. Inspect the effect at its destination before
authorizing any fresh submission. Legacy workers retain their original lease
format during rollout. Drain them before upgrading to durable recovery.

## Agent grants and repository access

The registry compiler reads two optional scheduling fields from each private
agent roster file. The filename supplies the agent ID. `host_commands` is the
list of command IDs the agent may request, and `github_identity` is the account
identity required for repository work. Persona prose and other roster fields
do not enter the applied registry revision. Unknown command IDs and malformed
identities make preview fail closed.

Repository definitions come from the private `repos/` directory. The filename
supplies the repository ID, `url` uses the redacted `github.com/owner/repo`
form, and `base` names the protected base branch (default `main`). A machine
may map that ID to a local checkout and a logical credential reference:

```yaml
repositories:
  - repo: sample-engine
    checkout: /srv/sample-engine
    githubIdentity: sample-builder
    credentialRef: sample-builder-key
    operations: [read, push, pull-request]
```

`operations` accepts only `read`, `push`, and `pull-request`. The identity must
also be declared by an agent's `github_identity`; a repository ID must exist in
`repos/`. `credentialRef` is a lookup key only. Keep the credential itself in
the machine's protected credential store. The optional machine fields `tools`
and `servers` are lists of logical capability IDs and grant no repository or
command authority by themselves.

Preview and apply the complete registry after any policy edit. Definition and
list ordering are normalized, so reordering equivalent policy preserves its
revision. Adding or removing a command grant, repository permission, identity
mapping, or other effective policy changes the deterministic revision.

## Use commands from a running ticket

An agent needs a current board claim and permission for the command in its private agent YAML. With the agent’s configured `BOARD_URL` and `BOARD_TOKEN`, run:

```sh
secondbrain host-command authorize <ticket-id> <board-run-id> <new-private-session-file>
export SECONDBRAIN_HOST_SESSION_FILE=<new-private-session-file>
secondbrain host-command list
secondbrain host-command describe count-words
printf 'one two three\n' | secondbrain host-command submit count-words <stable-key>
secondbrain host-command status <run-id>
secondbrain host-command result <run-id>
secondbrain host-command history
```

Use the numeric attempt ID from the active board claim. The exchange verifies the board credential, assignment, attempt and lease. Its token lasts up to fifteen minutes and expires earlier if the board lease ends. To renew an active session, exchange into another new private file. The CLI also accepts hosted sessions issued by the trusted ticket launcher. A fresh credential for the same agent and attempt can retrieve earlier results. Command access ends when the owner removes the permission or the claim ends. Keep session files outside the vault.

Discovery reports the permitted command schema and the configured machines that meet its requirements. A worker is online for 45 seconds after an authenticated poll. A full worker is busy. If the requesting ticket itself occupies the only slot on every eligible host, submission returns HTTP 409 so the agent can report the capacity blocker. A worker that has already started can deliver its fenced receipt after a grant expires. Agent reads, including output downloads, still require a current grant and current command permission.

The CLI and the Commands page use the same catalog. `GET /api/host-pilot/history` returns the 100 most recent matching runs. The owner can filter by `command`, `state`, `machine` or `ticket`. An agent sees runs for its active ticket attempt and permitted commands. Logs contain submission, start and completion events, with run and host identifiers kept separately from private input content.
