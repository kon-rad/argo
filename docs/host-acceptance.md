Status: **pilot** - the procedure for proving host commands and tickets live; no live run is recorded here.

# Integrated acceptance and staged runner migration

Unit and service tests do not complete the host-commands milestone. This page is the live procedure: what to run, what to capture, and what stops the run. Use fake data and your own host names in anything you publish.

## Preconditions (stop and report if any is false)

1. The coding adapter, the task contracts and the runbook are merged on the base you deploy, and CI is green on that exact revision.
2. Two machines are enrolled with distinct credentials, and an earlier two-machine and recovery canary exists as receipts (not a unit test).
3. You can reach each host. Check before you start: from the coordinator, `secondbrain host status`; from each worker, the worker log shows `Polling as <machine>`.
4. Production changes go through the registered trusted procedure. No ad hoc installs or deploys.

## Enable the coding poll

On a worker that should build coding tickets, set `SECONDBRAIN_HOST_CODING_VAULT` to the vault root with its registry, and `SECONDBRAIN_HOST_GITHUB_CREDENTIALS` as described in `app/deploy/env.example`. Restart the worker. Unset, the worker polls commands only. A host with the variable set launches coding tickets only; any other kind is refused before a workspace is built.

## Canaries

Record for each: source and config revision, host identity (machine id, not a hostname you want private), input and output SHA-256, log excerpt, ticket and attempt ids.

| # | Canary | Pass means |
|---|---|---|
| 1 | Fresh agent runs a granted command from a new session | `describe` and `run` succeed; an ungranted command is 404 |
| 2 | Research ticket | The report artifact digest matches the stored bytes |
| 3 | Coding ticket on a registered repository | One branch, one PR, the exact head recorded; the builder cannot close the card; an owner `decision` on that head moves it |
| 4 | Media command on the render host with an approved fixture | Output digest on the render host equals the digest verified on the coordinator |

## Failure cases to run live

| Case | Expected |
|---|---|
| Media tool missing on the host | Failed before launch, zero program starts, reason names the tool |
| Upload interrupted | Same digest after retry, one stored object |
| Credential revoked mid-run | Next call is refused, run ends as failed or unknown, nothing published afterwards |
| Worker disconnects after launch | Outcome unknown, never retried automatically, owner reconciles |
| Retry after an ambiguous effect | One PR, one push, reuses the existing branch |

## Per-caller parity and rollback

For each legacy caller, capture a parity receipt (replacement output equals the old output or its documented equivalent) and a rollback rehearsal before retiring it. Schedules stay in cron; cron only submits the ticket. Drain in-flight work first: stop claiming, let active attempts finish or reconcile, then switch.

| Caller | Parity receipt | Rollback rehearsal | Gate passed |
|---|---|---|---|
| Card launcher (`cc-card`) | launch, interrupted push, correction on the same PR, old logs readable | restore legacy dispatch for new cards after attempts drain | no |
| Direct job runner (`m1-job`) | each registered job output digest equals the legacy output | restore the job entry | no |
| Job daemon (`m1-jobd`) | repository test suites: exit status and log match | restore the restricted receiver | no |
| Scheduled media jobs | same artifacts and digests, one external send | restore the skill's previous dispatch after draining | no |
| Usage classifier and cron credential lookup | historical sessions still classified; cron starts alone | keep the old lookup until verified | no |

Retire a wrapper only after every caller that uses it shows `yes`. Keep the old log readers until the last dependent attempt is reconciled and its ticket link opens.

## Reporting

An unsupported or unauthorized live step is a blocker, written with the exact command that was refused. Do not mark the milestone complete from unit tests, and do not simulate a canary.
