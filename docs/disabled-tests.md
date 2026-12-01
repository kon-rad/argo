# Disabled app tests
### Which engine tests the PR gate skips, why, and how to switch them back on

**Created:** 2026-12-01
**Purpose:** The `ci / app` job took 4m51s, 185 s of it in vitest. The owner disabled the app suite so the gate finishes in under a minute. This file lists every test file that is off so each can be brought back.
**Related:** [verification.md](verification.md), `app/server/test/ci-disabled-test-files.ts`, `app/server/test/addon-test-files.ts`

---

## State today

| Item | Value |
|---|---|
| Default `npm test` in `app/` | Runs one placeholder test, `server/test/gate-placeholder.test.ts` (about 2 ms, no database) |
| Why one test stays | `verification/contract.json` pins `count: required`; a run with zero tests is recorded as incomplete and weakening the contract invalidates the policy. Remove the placeholder only together with the contract change |
| Switch everything back on | `npm run test:core` (default files), `npm run test:addons`, or `npm run test:all` (all 280 files). All set `SB_TESTS=all` and need a local Postgres |
| Not affected | Python tests, `hiring-desk`, the vault check, the leak check and the build still run |
| Cost of being off | A regression in app code is not caught by the PR gate. Run `npm run test:all` before a risky merge |

## Disabled on 2026-12-01 (108 files, 155 s of the CI run)

Seconds are each file's wall time in CI run 46652028248 (serial, GitHub-hosted runner).

| Group | Files | CI time |
|---|---|---|
| other server | 40 | 20 s |
| board-* | 4 | 21 s |
| host-* | 23 | 13 s |
| instagram-* | 2 | 20 s |
| memory-* | 3 | 8 s |
| org-* | 17 | 43 s |
| social-* | 2 | 8 s |
| web (all) | 17 | 23 s |
| **Total** | 108 | 155 s |

Slowest, and the known cause where I have one: `instagram-unified` 19 s (34 tests; possibly the scrypt password hash at N=2^17 on each login, **not profiled**), `board` 10 s, `web/skills` 8 s, `org` 8 s, `auth` 7 s.

### other server

- `server/test/auth.test.ts` 7.8 s
- `server/test/database.test.ts` 4.5 s
- `server/test/breaker.test.ts` 1.7 s
- `server/test/build-release.test.ts` 1.3 s
- `server/test/hosts-coding.test.ts` 1.0 s
- `server/test/agent-clis.test.ts` 0.7 s
- `server/test/agent-memory-migration.test.ts` 0.7 s
- `server/test/addon-lifecycle.test.ts` 0.5 s
- `server/test/breaker-role.test.ts` 0.4 s
- `server/test/hub.test.ts` 0.1 s
- `server/test/presets.test.ts` 0.1 s
- `server/test/modules.test.ts` 0.1 s
- `server/test/features.test.ts` 0.1 s
- `server/test/timezone.test.ts` 0.1 s
- `server/test/tool-results.test.ts` 0.1 s
- `server/test/cli-exit.test.ts` 0.1 s
- `server/test/b2.test.ts` 0.1 s
- `server/test/doctor.test.ts` 0.1 s
- `server/test/provider.test.ts` 0.0 s
- `server/test/llm.test.ts` 0.0 s
- `server/test/machines.test.ts` 0.0 s
- `server/test/settings.test.ts` 0.0 s
- `server/test/deploy-generate.test.ts` 0.0 s
- `server/test/telegram-setup.test.ts` 0.0 s
- `server/test/schema.test.ts` 0.0 s
- `server/test/observatory-layout.test.ts` 0.0 s
- `server/test/env-schema.test.ts` 0.0 s
- `server/test/version.test.ts` 0.0 s
- `server/test/session-title.test.ts` 0.0 s
- `server/test/launch-contract.test.ts` 0.0 s
- `server/test/addons.test.ts` 0.0 s
- `server/test/hermes-calls.test.ts` 0.0 s
- `server/test/portable-session.test.ts` 0.0 s
- `server/test/migrations-order.test.ts` 0.0 s
- `server/test/agent-spec.test.ts` 0.0 s
- `server/test/commands.test.ts` 0.0 s
- `server/test/addon-test-files.test.ts` 0.0 s
- `server/test/sync-state.test.ts` 0.0 s
- `server/test/hermetic.test.ts` 0.0 s
- `server/test/gate-placeholder.test.ts`

### board-*

- `server/test/board.test.ts` 10.7 s
- `server/test/board-pause.test.ts` 3.5 s
- `server/test/board-overrides.test.ts` 3.3 s
- `server/test/board-self-clearing.test.ts` 3.0 s

### host-*

- `server/test/host-command-http.test.ts` 5.3 s
- `server/test/host-coding-worker.test.ts` 1.8 s
- `server/test/host-commands-fresh-workflow.test.ts` 1.1 s
- `server/test/host-recovery.test.ts` 1.1 s
- `server/test/host-worker.test.ts` 1.0 s
- `server/test/host-coding-tickets.test.ts` 0.8 s
- `server/test/host-tickets.test.ts` 0.6 s
- `server/test/host-ticket-worker.test.ts` 0.3 s
- `server/test/host-command-service.test.ts` 0.2 s
- `server/test/host-agent-authority.test.ts` 0.1 s
- `server/test/host-vault-scope.test.ts` 0.1 s
- `server/test/host-pairing.test.ts` 0.1 s
- `server/test/host-registry-store.test.ts` 0.0 s
- `server/test/host-pilot-config.test.ts` 0.0 s
- `server/test/host-artifacts.test.ts` 0.0 s
- `server/test/host-lifecycle.test.ts` 0.0 s
- `server/test/host-command-client.test.ts` 0.0 s
- `server/test/host-config-scaffold.test.ts` 0.0 s
- `server/test/host-artifact-objects.test.ts` 0.0 s
- `server/test/host-task-contract.test.ts` 0.0 s
- `server/test/host-command-contract.test.ts` 0.0 s
- `server/test/host-ticket-poll.test.ts` 0.0 s
- `server/test/host-claude-launcher.test.ts`

### instagram-*

- `server/test/instagram-unified.test.ts` 19.8 s
- `server/test/instagram-token-contract.test.ts` 0.0 s

### memory-*

- `server/test/memory-capture.test.ts` 4.9 s
- `server/test/memory-api.test.ts` 1.7 s
- `server/test/memory-recall-golden.test.ts` 1.3 s

### org-*

- `server/test/org.test.ts` 8.4 s
- `server/test/org-powers.test.ts` 6.9 s
- `server/test/org-tasks.test.ts` 4.5 s
- `server/test/org-runtime.test.ts` 4.3 s
- `server/test/org-routes.test.ts` 3.5 s
- `server/test/org-apply.test.ts` 2.8 s
- `server/test/org-rls.test.ts` 2.4 s
- `server/test/org-card-routing.test.ts` 2.4 s
- `server/test/org-wake-rules.test.ts` 2.3 s
- `server/test/org-zen.test.ts` 2.1 s
- `server/test/org-memory.test.ts` 1.7 s
- `server/test/org-runtime-routes.test.ts` 1.5 s
- `server/test/org-system-sessions.test.ts` 0.4 s
- `server/test/org-compile.test.ts` 0.1 s
- `server/test/org-avatars.test.ts` 0.0 s
- `server/test/org-runtime-resolve.test.ts` 0.0 s
- `server/test/org-launcher.test.ts` 0.0 s

### social-*

- `server/test/social-metrics.test.ts` 5.4 s
- `server/test/social-checkpoints.test.ts` 2.7 s

### web (all)

- `web/test/skills.test.tsx` 8.6 s
- `web/test/observatory-map-page.test.tsx` 3.0 s
- `web/test/board.test.tsx` 2.4 s
- `web/test/org.test.tsx` 2.3 s
- `web/test/org-runtime.test.tsx` 2.1 s
- `web/test/observatory-page.test.tsx` 1.5 s
- `web/test/preset-launcher.test.tsx` 1.0 s
- `web/test/host-commands.test.tsx` 0.6 s
- `web/test/registry-apply.test.tsx` 0.4 s
- `web/test/observatory-renderer.test.tsx` 0.3 s
- `web/test/card-notes.test.tsx` 0.3 s
- `web/test/skills-loading.test.tsx` 0.2 s
- `web/test/skills-readiness.test.tsx` 0.1 s
- `web/test/observatory-map-renderer.test.tsx` 0.1 s
- `web/test/agent-avatar.test.tsx` 0.1 s
- `web/test/observatory.test.ts` 0.0 s
- `web/test/observatory-map.test.ts` 0.0 s

## Disabled before today: non-core exclusion (PR #277) (112 files)

Listed in `ci-disabled-test-files.ts` by group (4, 5, 6, 7, 10, 11, 12, 13). Timings unknown.

- `server/test/agent-sessions-api.test.ts`
- `server/test/agent-sessions-inspect.test.ts`
- `server/test/agy-parser.test.ts`
- `server/test/agy-usage.test.ts`
- `server/test/archive-backfill.test.ts`
- `server/test/archive-channel-db.test.ts`
- `server/test/archive-channel.test.ts`
- `server/test/archive-claude.test.ts`
- `server/test/archive-hermes.test.ts`
- `server/test/archive-logs.test.ts`
- `server/test/archive-redact.test.ts`
- `server/test/archive-run.test.ts`
- `server/test/archive-schema.test.ts`
- `server/test/archive-stage.test.ts`
- `server/test/archive-steps.test.ts`
- `server/test/archive-store.test.ts`
- `server/test/area-pages.test.ts`
- `server/test/areas-context.test.ts`
- `server/test/areas-review.test.ts`
- `server/test/backlinks.test.ts`
- `server/test/browse.test.ts`
- `server/test/chat-routes.test.ts`
- `server/test/chunk.test.ts`
- `server/test/codex-parser.test.ts`
- `server/test/codex-usage.test.ts`
- `server/test/collection-health.test.ts`
- `server/test/collector-large-source.test.ts`
- `server/test/collector-safety.test.ts`
- `server/test/contracts.test.ts`
- `server/test/credits.test.ts`
- `server/test/edit.test.ts`
- `server/test/embed.test.ts`
- `server/test/friendly.test.ts`
- `server/test/fund.test.ts`
- `server/test/garden-settings.test.ts`
- `server/test/globalSearch.test.ts`
- `server/test/inventory.test.ts`
- `server/test/knowledgeToken.test.ts`
- `server/test/knowledgeTokenGate.test.ts`
- `server/test/ledger-proxy.test.ts`
- `server/test/ledger.test.ts`
- `server/test/livestream-x.test.ts`
- `server/test/livestream.test.ts`
- `server/test/media.test.ts`
- `server/test/para-rename-migration.test.ts`
- `server/test/parse.test.ts`
- `server/test/paths.test.ts`
- `server/test/plan-alert.test.ts`
- `server/test/projects.test.ts`
- `server/test/rag.test.ts`
- `server/test/roadmap.test.ts`
- `server/test/scan.test.ts`
- `server/test/search.test.ts`
- `server/test/searchModes.test.ts`
- `server/test/semantic.test.ts`
- `server/test/sources.test.ts`
- `server/test/summaries-api.test.ts`
- `server/test/summaries-run.test.ts`
- `server/test/summaries.test.ts`
- `server/test/tracker-cli.test.ts`
- `server/test/tracker-events.test.ts`
- `server/test/tv.test.ts`
- `server/test/usage-api.test.ts`
- `server/test/usage-bot.test.ts`
- `server/test/usage-claude.test.ts`
- `server/test/usage-inspection-integration.test.ts`
- `server/test/usage-live.test.ts`
- `server/test/usage-parsers.test.ts`
- `server/test/usage-provenance.test.ts`
- `server/test/usage-push.test.ts`
- `server/test/usage-running.test.ts`
- `server/test/usage-schema.test.ts`
- `server/test/usage-statusline-wrapper.test.ts`
- `server/test/usage-store.test.ts`
- `server/test/usage-subscriptions.test.ts`
- `server/test/usage-sync.test.ts`
- `server/test/verification-artifact.test.ts`
- `server/test/verification-runner.test.ts`
- `server/test/voice.test.ts`
- `server/test/walk.test.ts`
- `server/test/zen-proxy.test.ts`
- `server/test/zen-trace.test.ts`
- `web/test/areas.test.tsx`
- `web/test/chat.test.tsx`
- `web/test/collection-health.test.tsx`
- `web/test/contracts.test.ts`
- `web/test/data-table.test.tsx`
- `web/test/fund.test.tsx`
- `web/test/mapData.test.ts`
- `web/test/media-schedule.test.tsx`
- `web/test/media.test.tsx`
- `web/test/mobile-menu.test.tsx`
- `web/test/navmenu.test.tsx`
- `web/test/projects.test.tsx`
- `web/test/shortcuts.test.tsx`
- `web/test/smoke.test.tsx`
- `web/test/summaries.test.tsx`
- `web/test/tables-audit.test.ts`
- `web/test/tables-routes.test.tsx`
- `web/test/timezone-helpers.test.tsx`
- `web/test/tv.test.tsx`
- `web/test/uploads.test.ts`
- `web/test/usage-inspect.test.tsx`
- `web/test/usage-links.test.tsx`
- `web/test/usage-live.test.tsx`
- `web/test/usage-manifest.test.tsx`
- `web/test/usage-running.test.tsx`
- `web/test/usage-session.test.tsx`
- `web/test/usage.test.tsx`
- `web/test/vault-refs.test.tsx`
- `web/test/wikilink.test.ts`
- `web/test/zen-chat.test.tsx`

## Disabled before today: addon skip (PR #269) (60 files)

Listed in `addon-test-files.ts`. Timings unknown.

- `server/test/agents.test.ts`
- `server/test/classify.test.ts`
- `server/test/codex-dispatch.test.ts`
- `server/test/codex-run-recording.test.ts`
- `server/test/dispatch-stream.test.ts`
- `server/test/dispatch.test.ts`
- `server/test/garden-apply.test.ts`
- `server/test/garden-catalog.test.ts`
- `server/test/garden-rules.test.ts`
- `server/test/garden-run.test.ts`
- `server/test/garden-shelves.test.ts`
- `server/test/garden-wiki.test.ts`
- `server/test/localai.test.ts`
- `server/test/map.test.ts`
- `server/test/media-schedule.test.ts`
- `server/test/observatory-db.test.ts`
- `server/test/observatory-paths.test.ts`
- `server/test/observatory.test.ts`
- `server/test/org-classify.test.ts`
- `server/test/org-router-db.test.ts`
- `server/test/org-router.test.ts`
- `server/test/ring.test.ts`
- `server/test/skills-canonical-authority.test.ts`
- `server/test/skills-catalog-depth.test.ts`
- `server/test/skills-codex.test.ts`
- `server/test/skills-demo.test.ts`
- `server/test/skills-engine-location.test.ts`
- `server/test/skills-inspection-routes.test.ts`
- `server/test/skills-observations.test.ts`
- `server/test/skills-readiness.test.ts`
- `server/test/skills-repair-status.test.ts`
- `server/test/skills-review.test.ts`
- `server/test/skills-review101-authorization-api.test.ts`
- `server/test/skills-review101-git-members.test.ts`
- `server/test/skills-review101-lifecycle.test.ts`
- `server/test/skills-review101-plan-authorization.test.ts`
- `server/test/skills-review96-cli.test.ts`
- `server/test/skills-review96-lifecycle.test.ts`
- `server/test/skills-review96-reconcile.test.ts`
- `server/test/skills-review97-capacity.test.ts`
- `server/test/skills-review97-lifecycle.test.ts`
- `server/test/skills-review97-provenance.test.ts`
- `server/test/skills-review98-reconcile.test.ts`
- `server/test/skills-routes.test.ts`
- `server/test/skills-safety.test.ts`
- `server/test/skills.test.ts`
- `server/test/social-buffer.test.ts`
- `server/test/social-crypto.test.ts`
- `server/test/social-images.test.ts`
- `server/test/social-linkedin-provider.test.ts`
- `server/test/social-queue-safety.test.ts`
- `server/test/social-routes.test.ts`
- `server/test/social-scheduler.test.ts`
- `server/test/social-store.test.ts`
- `server/test/uploads-paths.test.ts`
- `server/test/uploads.test.ts`
- `server/test/warehouse-api.test.ts`
- `server/test/warehouse-connectors.test.ts`
- `server/test/warehouse-migrate.test.ts`
- `server/test/warehouse-runner.test.ts`

## Bringing tests back (suggested order)

1. Cheap password hash under test (env override of the scrypt cost); re-enable `auth` and `instagram-unified`. Needs profiling first.
2. A core smoke set: loader, migrations, board and org routes, one end-to-end. Target under 60 s.
3. Per-worker scratch databases so server files can run in parallel (they share one database today, and some TRUNCATE it).
4. Web tests only when `app/web/**` changed.
5. Then the rest, group by group, on push to main or nightly rather than on every PR.

## What's confirmed vs. inferred

- **Confirmed:** file counts (280 = 232 server + 48 web), the CI timings above (from the run's uploaded vitest JSON), and that the gate reports 1 passed test with the change (local run, 141 ms).
- **Inferred:** that scrypt is the cost in `instagram-unified` and `auth`.
- **Not verified:** the full CI job time after the change; it is measured on the PR.
