/**
 * Test files disabled from the default `npm test` / `ci / app` gate to keep PR
 * verification fast (groups 4, 5, 6, 7, 10, 11, 12, 13 disabled 2026-12-01).
 *
 * Run the full suite on demand with `npm run test:all` (`SB_TEST_ADDONS=all`).
 * Remove any group or entry here to re-enable it in default CI.
 */
export const DISABLED_SERVER_TEST_FILES: readonly string[] = [
  // Group 4: Optional modules
  'test/friendly.test.ts',
  'test/fund.test.ts',
  'test/garden-settings.test.ts',
  'test/inventory.test.ts',
  'test/livestream-x.test.ts',
  'test/livestream.test.ts',
  'test/media.test.ts',
  'test/tv.test.ts',
  'test/voice.test.ts',

  // Group 5: Archive pipeline
  'test/archive-backfill.test.ts',
  'test/archive-channel-db.test.ts',
  'test/archive-channel.test.ts',
  'test/archive-claude.test.ts',
  'test/archive-hermes.test.ts',
  'test/archive-logs.test.ts',
  'test/archive-redact.test.ts',
  'test/archive-run.test.ts',
  'test/archive-schema.test.ts',
  'test/archive-stage.test.ts',
  'test/archive-steps.test.ts',
  'test/archive-store.test.ts',

  // Group 6: Chat & Zen
  'test/chat-routes.test.ts',
  'test/zen-proxy.test.ts',
  'test/zen-trace.test.ts',

  // Group 7: Usage, ledger, collectors & sessions
  'test/agent-sessions-api.test.ts',
  'test/agent-sessions-inspect.test.ts',
  'test/agy-parser.test.ts',
  'test/agy-usage.test.ts',
  'test/codex-parser.test.ts',
  'test/codex-usage.test.ts',
  'test/collection-health.test.ts',
  'test/collector-large-source.test.ts',
  'test/collector-safety.test.ts',
  'test/credits.test.ts',
  'test/ledger-proxy.test.ts',
  'test/ledger.test.ts',
  'test/plan-alert.test.ts',
  'test/usage-api.test.ts',
  'test/usage-bot.test.ts',
  'test/usage-claude.test.ts',
  'test/usage-inspection-integration.test.ts',
  'test/usage-live.test.ts',
  'test/usage-parsers.test.ts',
  'test/usage-provenance.test.ts',
  'test/usage-push.test.ts',
  'test/usage-running.test.ts',
  'test/usage-schema.test.ts',
  'test/usage-statusline-wrapper.test.ts',
  'test/usage-store.test.ts',
  'test/usage-subscriptions.test.ts',
  'test/usage-sync.test.ts',

  // Group 10: Areas, projects, tracker & summaries
  'test/area-pages.test.ts',
  'test/areas-context.test.ts',
  'test/areas-review.test.ts',
  'test/para-rename-migration.test.ts',
  'test/projects.test.ts',
  'test/roadmap.test.ts',
  'test/summaries-api.test.ts',
  'test/summaries-run.test.ts',
  'test/summaries.test.ts',
  'test/tracker-cli.test.ts',
  'test/tracker-events.test.ts',

  // Group 11: Vault, search, RAG & indexing
  'test/backlinks.test.ts',
  'test/browse.test.ts',
  'test/chunk.test.ts',
  'test/edit.test.ts',
  'test/embed.test.ts',
  'test/globalSearch.test.ts',
  'test/knowledgeToken.test.ts',
  'test/knowledgeTokenGate.test.ts',
  'test/parse.test.ts',
  'test/paths.test.ts',
  'test/rag.test.ts',
  'test/scan.test.ts',
  'test/search.test.ts',
  'test/searchModes.test.ts',
  'test/semantic.test.ts',
  'test/sources.test.ts',
  'test/walk.test.ts',

  // Group 12: CI verification harness
  'test/verification-artifact.test.ts',
  'test/verification-runner.test.ts',
];

export const DISABLED_WEB_TEST_FILES: readonly string[] = [
  // Group 4: Optional modules
  'test/fund.test.tsx',
  'test/mapData.test.ts',
  'test/media-schedule.test.tsx',
  'test/media.test.tsx',
  'test/tv.test.tsx',
  'test/uploads.test.ts',

  // Group 6: Chat & Zen
  'test/chat.test.tsx',
  'test/zen-chat.test.tsx',

  // Group 7: Usage, ledger, collectors & sessions
  'test/collection-health.test.tsx',
  'test/usage-inspect.test.tsx',
  'test/usage-links.test.tsx',
  'test/usage-live.test.tsx',
  'test/usage-manifest.test.tsx',
  'test/usage-running.test.tsx',
  'test/usage-session.test.tsx',
  'test/usage.test.tsx',

  // Group 10: Areas, projects, tracker & summaries
  'test/areas.test.tsx',
  'test/projects.test.tsx',
  'test/summaries.test.tsx',

  // Group 11: Vault, search, RAG & indexing
  'test/vault-refs.test.tsx',
  'test/wikilink.test.ts',

  // Group 13: Core web UI & tables
  'test/contracts.test.ts',
  'test/data-table.test.tsx',
  'test/mobile-menu.test.tsx',
  'test/navmenu.test.tsx',
  'test/shortcuts.test.tsx',
  'test/smoke.test.tsx',
  'test/tables-audit.test.ts',
  'test/tables-routes.test.tsx',
  'test/timezone-helpers.test.tsx',
];
