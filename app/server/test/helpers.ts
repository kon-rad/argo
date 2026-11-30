import { query } from '../src/db.js';
import { MODULE_NAMES } from '../src/config.js';

/** Truncates every data table between tests. Migrations stay applied. */
export async function truncateAll(): Promise<void> {
  await query(`TRUNCATE org_runtime_receipts, org_runtime_versions, org_runtime_previews, org_runtime_profiles, collection_attempts, collection_streams, usage_import_quarantine, route_decisions, route_outcomes, config_applies, vault_files, vault_links, vault_tags, vault_chunks,
               discord_reactions, discord_embeds, discord_attachments,
               discord_message_versions, discord_messages, discord_authors,
               discord_channels, discord_guilds, archive_messages, archive_sessions,
               archive_log_lines, archive_memory_versions, archive_files, ingest_runs,
               auth_sessions, auth_totp_state,
               ring_raw, ring_daily, ring_samples, ring_sleep_stages, wallets,
               cron_jobs, cron_runs, cron_outputs, agents_sync_runs,
               livestream_sessions, livestream_viewer_samples, livestream_x_broadcasts, livestream_notices,
               org_agent_episodes, memory_facts, org_approvals, board_tokens, org_agent_overrides, card_runs, card_events, card_comments, card_deps, cards, board_settings, boards, org_wakeups, org_reads, org_messages, org_channel_members, org_channels, org_agents,
               verifications, kpi_readings, tracker_events, projects, areas, teams, divisions,
               ingest_batches, ingest_devices, llm_exchanges, llm_blobs,
               usage_launches, usage_calls, usage_runs, plan_usage_snapshots, plan_alerts, hermes_usage_snapshots, usage_files, provider_credit_snapshots,
               metric_samples, map_edges, map_nodes, map_layouts,
               social_post_metrics, social_post_stats, social_metric_status, social_metric_tokens, instagram_login_states,
               social_post_reconciliations, social_post_attempts, social_post_media, social_posts, social_accounts,
               chat_messages, chat_conversations, chat_settings, classify_decisions, uploads
               , local_ai_runs, local_ai_texts, local_ai_run_texts, local_models, local_model_loads, local_ai_cursors
               RESTART IDENTITY CASCADE`);
}

export async function vaultSourceId(): Promise<number> {
  const { rows } = await query<{ id: number }>(`SELECT id FROM sources WHERE kind='vault' LIMIT 1`);
  if (!rows[0]) throw new Error('vault source not seeded');
  return rows[0].id;
}

/** Every optional module on: feature tests exercise routes a default install doesn't mount. */
export const ALL_MODULES = new Set(MODULE_NAMES);
