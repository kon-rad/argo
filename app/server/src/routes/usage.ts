import { collectionHealth } from '../usage/health.js';
import { Router } from 'express';
import { z } from 'zod';
import { creditHistory, latestCredits } from '../credits.js';
import { query } from '../db.js';
import { expandSteps } from '../archive/steps.js';
import { live, stopProcess } from '../usage/live.js';
import { running } from '../usage/running.js';
import { agentSessionsRouter } from './agentSessions.js';
import { HttpError, parseOr400, wrap } from './http.js';
import { settings } from '../settings.js';
import { claudeSubscription, codexSubscription } from '../usage/subscriptions.js';

/**
 * The Usage board: the ledger written by usage-sync, usage-import and agents-sync
 * (Projects/secondbrain-app/usage-ledger-plan.md), labelled per call by the
 * usage_facts view (usage-attribution-plan.md). Read-only.
 */
const TEXT_LIMIT = 20000;
const HOST_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;

// Validated against Postgres so only names the database accepts (no '+09:00' offset forms) get through.
const tzCache = new Map<string, boolean>();
async function assertTz(tz: string): Promise<void> {
  let ok = tzCache.get(tz);
  if (ok === undefined) {
    ok = ((await query(`SELECT 1 FROM pg_timezone_names WHERE name = $1`, [tz])).rowCount ?? 0) > 0;
    tzCache.set(tz, ok);
  }
  if (!ok) throw new HttpError(400, 'invalid request', { issues: [{ path: 'tz', message: 'unknown time zone' }] });
}

/** Any key mentioning cost, at any depth: Claude Code usage never shows dollars. */
function stripCost(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(stripCost);
  if (v && typeof v === 'object') {
    return Object.fromEntries(Object.entries(v).filter(([k]) => !/cost/i.test(k)).map(([k, x]) => [k, stripCost(x)]));
  }
  return v;
}

// ---- dimensions and filters -------------------------------------------------

/** The labels a call carries (usage_facts columns), by the name the API and the page use. */
export const DIMENSIONS = {
  host: 'host', source: 'source', provider: 'provider', surface: 'surface', headless: 'headless', model: 'model',
  agent: 'agent_name', team: 'team_slug', reason: 'reason', action: 'action', work_type: 'work_type',
  area: 'area_slug', project: 'project_slug', task: 'task_id', lane: 'lane', job: 'job',
} as const;
export type Dimension = keyof typeof DIMENSIONS;
export const DIMENSION_NAMES = Object.keys(DIMENSIONS) as Dimension[];
/** What a missing label is called in groups and filters. */
export const UNLABELLED = 'unlabelled';

const list = z.string().optional().transform((s) => (s ? s.split(',').map((x) => x.trim()).filter(Boolean) : undefined));
const filterSchema = z.object(Object.fromEntries(DIMENSION_NAMES.map((d) => [d, list])) as Record<Dimension, typeof list>);
export type Filters = Partial<Record<Dimension, string[]>>;

/** `AND coalesce(col::text, 'unlabelled') = ANY($n)` per dimension present; params are appended in place. */
export function filterSql(f: Filters, params: unknown[], alias = ''): string {
  const parts: string[] = [];
  for (const d of DIMENSION_NAMES) {
    const values = f[d];
    if (!values?.length) continue;
    params.push(values);
    parts.push(`coalesce(${alias}${DIMENSIONS[d]}::text, '${UNLABELLED}') = ANY ($${params.length}::text[])`);
  }
  return parts.length ? ` AND ${parts.join(' AND ')}` : '';
}

const iso = z.string().refine((s) => !Number.isNaN(Date.parse(s)), 'not a date');
const range = z.object({ from: iso.optional(), to: iso.optional() }).merge(filterSchema);
const groupName = z.enum(['type', ...DIMENSION_NAMES] as [string, ...string[]]);
const seriesQuery = z.object({
  from: iso, to: iso, bucket: z.enum(['hour', 'day']), tz: z.string().min(1), group: groupName.default('type'),
}).merge(filterSchema)
  .refine((q) => Date.parse(q.to) > Date.parse(q.from), 'to must be after from')
  .refine((q) => Date.parse(q.to) - Date.parse(q.from) <= (q.bucket === 'hour' ? 31 : 400) * 86400_000, 'range too long for this bucket');
const agyLimitsQuery = z.object({
  from: iso.optional(), to: iso.optional(), bucket: z.enum(['hour', 'day']).default('hour'), tz: z.string().min(1).default('UTC'),
});

function span(q: { from?: string; to?: string }, days: number): [Date, Date] {
  const to = q.to ? new Date(q.to) : new Date();
  const from = q.from ? new Date(q.from) : new Date(to.getTime() - days * 86400_000);
  return [from, to];
}

function pickFilters(q: Record<string, unknown>): Filters {
  const f: Filters = {};
  for (const d of DIMENSION_NAMES) {
    const v = q[d];
    if (Array.isArray(v) && v.length) f[d] = v as string[];
  }
  return f;
}

// One union of labelled calls (Claude Code, Codex, zen-agent: usage_facts), Hermes per-request calls, and Hermes
// counter deltas. A Hermes session's tokens come from its per-request rows (the usage-ledger plugin) when it has
// any; the session counters undercount long gateway sessions and report almost nothing for a job that ran inside
// a Codex thread, so they supply tokens only for a session with neither, and otherwise only its dollar cost.
// $1 and $2 are the range; filters follow.
function eventsSql(filters: Filters, params: unknown[]): string {
  const where = filterSql(filters, params);
  return `
  WITH claude AS (
    SELECT f.ts, f.model, f.provider, f.host, f.sid, f.source, f.surface, f.headless, f.agent_name, f.team_slug, f.reason, f.action,
      f.work_type, f.area_slug, f.project_slug, f.task_id, f.lane, f.job, f.run_id,
      f.input, f.cache_write, f.cache_read, f.output, 1 AS calls, f.cost_usd
    FROM usage_facts f
    WHERE f.ts >= $1 AND f.ts < $2${where}),
  hermes_bots AS (
    -- One row per Hermes session that has a bot (few; archive_sessions_bot_idx), so a join keeps one row per event.
    SELECT s.host, s.external_id, min(usage_session_persona(s.id)) AS bot, min(o.team_slug) AS team_slug
      FROM archive_sessions s JOIN org_agents o ON o.name = usage_session_persona(s.id)
     WHERE usage_session_persona(s.id) IS NOT NULL AND s.harness = 'hermes' GROUP BY 1, 2),
  hermes_calls AS (
    SELECT c.ts, c.model, nullif(c.provider, '') AS provider, c.host, c.session_external_id AS sid, 'hermes' AS source,
      CASE WHEN hb.bot IS NOT NULL THEN 'owner-chat' ELSE 'hermes' END AS surface, true AS headless,
      coalesce(hb.bot, CASE WHEN position(':' in c.source) > 0 THEN split_part(c.source, ':', 2) ELSE 'main' END) AS agent_name,
      hb.team_slug, NULL::text AS reason, NULL::text AS action, NULL::text AS work_type,
      NULL::text AS area_slug, NULL::text AS project_slug, NULL::text AS task_id, NULL::text AS lane, NULL::text AS job, NULL::text AS run_id,
      c.input_tokens AS input, c.cache_write_tokens AS cache_write, c.cache_read_tokens AS cache_read, c.output_tokens AS output,
      1 AS calls, c.cost_usd
    FROM usage_calls c
    LEFT JOIN hermes_bots hb ON hb.host = c.host AND hb.external_id = c.session_external_id
    WHERE (c.source = 'hermes' OR c.source LIKE 'hermes:%') AND c.ts >= $1 AND c.ts < $2),
  hermes_all AS (
    SELECT h.observed_at AS ts, h.model, nullif(h.billing_provider, '') AS provider, h.host, h.session_id AS sid, 'hermes' AS source,
      -- A chat a person opened with a bot's persona (archive_sessions.bot) is that bot's owner chat, not the profile's.
      CASE WHEN hb.bot IS NOT NULL THEN 'owner-chat' ELSE 'hermes' END AS surface, true AS headless,
      coalesce(hb.bot, h.profile) AS agent_name, hb.team_slug, NULL::text AS reason, NULL::text AS action, NULL::text AS work_type,
      NULL::text AS area_slug, NULL::text AS project_slug, NULL::text AS task_id, NULL::text AS lane, NULL::text AS job, NULL::text AS run_id,
      CASE WHEN hm.measured THEN 0 ELSE GREATEST(h.input_tokens - COALESCE(lag(h.input_tokens) OVER w, 0), 0) END AS input,
      CASE WHEN hm.measured THEN 0 ELSE GREATEST(h.cache_write_tokens - COALESCE(lag(h.cache_write_tokens) OVER w, 0), 0) END AS cache_write,
      CASE WHEN hm.measured THEN 0 ELSE GREATEST(h.cache_read_tokens - COALESCE(lag(h.cache_read_tokens) OVER w, 0), 0) END AS cache_read,
      CASE WHEN hm.measured THEN 0 ELSE GREATEST(h.output_tokens - COALESCE(lag(h.output_tokens) OVER w, 0), 0) END AS output,
      CASE WHEN hm.measured THEN 0 ELSE GREATEST(h.api_calls - COALESCE(lag(h.api_calls) OVER w, 0), 0) END AS calls,
      -- first snapshot: its whole cost; later with an unknown cost on either side: unknown (NULL, never 0),
      -- so a session with no known cost sums to NULL instead of a made-up $0.00
      CASE WHEN row_number() OVER w = 1 THEN h.cost_usd
           WHEN h.cost_usd IS NULL OR lag(h.cost_usd) OVER w IS NULL THEN NULL
           ELSE GREATEST(h.cost_usd - lag(h.cost_usd) OVER w, 0) END AS cost_usd
    FROM hermes_usage_snapshots h
    LEFT JOIN hermes_bots hb ON hb.host = h.host AND hb.external_id = h.session_id
    -- Measured elsewhere: the session has per-request rows, or it ran inside a Codex thread (counted on Codex).
    CROSS JOIN LATERAL (SELECT (
        EXISTS (SELECT 1 FROM usage_calls c WHERE c.host = h.host AND c.session_external_id = h.session_id
                   AND (c.source = 'hermes' OR c.source LIKE 'hermes:%'))
        OR EXISTS (SELECT 1 FROM archive_sessions p WHERE p.host = h.host AND p.external_id = h.session_id
                      AND p.harness = 'hermes' AND p.codex_thread_id IS NOT NULL)) AS measured) hm
    WINDOW w AS (PARTITION BY h.host, h.profile, h.session_id ORDER BY h.observed_at)),
  events AS (
    SELECT * FROM claude
    UNION ALL SELECT * FROM hermes_calls WHERE true${where}
    UNION ALL SELECT * FROM hermes_all WHERE ts >= $1 AND ts < $2${where})`;
}

interface SessionFilter { host: string; sid: string; source: string }

/** One row per session: the list endpoint and the detail endpoint share this query. */
async function sessionRows(from: Date, to: Date, limit: number, only: SessionFilter | null, filters: Filters = {}): Promise<Record<string, unknown>[]> {
  const params: unknown[] = [from, to, limit, only?.host ?? null, only?.sid ?? null, only?.source ?? null];
  const events = eventsSql(filters, params);
  const { rows } = await query(
    `${events}
     SELECT e.source, e.host, e.sid AS external_id, min(e.surface) AS surface, min(e.ts) AS started_at, max(e.ts) AS ended_at,
            sum(e.calls)::bigint AS calls, sum(e.input)::bigint AS input, sum(e.cache_write)::bigint AS cache_write,
            sum(e.cache_read)::bigint AS cache_read, sum(e.output)::bigint AS output,
            sum(e.cost_usd) AS cost_usd,                -- Hermes and zen-agent; Claude Code has no dollar figure
            max(e.agent_name) AS agent_name, max(e.task_id) AS task_id, max(e.lane) AS lane, max(e.area_slug) AS area_slug,
            max(e.work_type) AS work_type, count(DISTINCT e.run_id)::int AS runs,
            max(a.title) AS title, max(a.id) AS archive_id
     FROM events e
     LEFT JOIN archive_sessions a ON a.host = e.host AND a.external_id = e.sid
          AND (a.source = e.source OR (e.source = 'hermes' AND a.source LIKE 'hermes%'))
     WHERE ($4::text IS NULL OR (e.host = $4::text AND e.sid = $5::text AND e.source = $6::text))
     GROUP BY e.source, e.host, e.sid
     ORDER BY sum(e.input + e.cache_write + e.cache_read + e.output) DESC LIMIT $3`, params);
  return rows;
}

// The same labels on a run: the runs table and its filters. $1, $2 = range.
const RUNS_CTE = `
  WITH runs AS (
    SELECT r.host, r.run_id, r.session_id, r.task_id, r.board, r.lane, r.model, r.started_at, r.ended_at, r.duration_ms,
           r.num_turns, r.subtype, r.is_error, r.resumed, coalesce(r.agent_name, s.bot) AS agent_name, r.wakeup_ids,
           r.verify_name, r.verify_passed, r.verify_exit, r.verify_metric, r.verify_output,
           coalesce(r.team_slug, a.team_slug, b.team_slug) AS team_slug,
           coalesce(r.reasons -> 0 ->> 'reason', w.reason) AS reason,
           r.reasons,
           coalesce(tl.work_type, r.work_type,
                    CASE r.lane WHEN 'cc-coder' THEN 'coding' WHEN 'cc-research' THEN 'research'
                                WHEN 'cc-writer' THEN 'writing' WHEN 'cc-reviewer' THEN 'coding' END,
                    a.work) AS work_type,
           tl.area_slug, tl.project_slug, tl.title AS card_title,
           CASE WHEN r.agent_name IS NOT NULL THEN 'bot' WHEN s.bot IS NOT NULL THEN 'owner-chat' ELSE 'cc-lane' END AS surface,
           r.runtime AS source, r.runtime, r.tier, r.outcome, r.compactions, r.blocked, true AS headless,
           CASE r.runtime WHEN 'claude-code' THEN 'anthropic' WHEN 'codex' THEN 'openai' END AS provider, NULL::text AS job,
           -- Real dollars only where the runtime priced them; the subscription's API-equivalent figure is never shown.
           CASE WHEN r.runtime = 'claude-code' THEN NULL ELSE r.total_cost_usd END AS cost_usd
    FROM usage_runs r
    LEFT JOIN org_agents a ON a.name = r.agent_name
    LEFT JOIN archive_sessions s ON r.agent_name IS NULL AND s.host = r.host AND s.source = r.runtime AND s.external_id = r.session_id
    LEFT JOIN org_agents b ON b.name = s.bot
    LEFT JOIN task_links tl ON tl.task_id = r.task_id
    LEFT JOIN LATERAL (SELECT reason FROM org_wakeups WHERE claimed_by = r.run_id ORDER BY id LIMIT 1) w ON true
    WHERE r.started_at >= $1 AND r.started_at < $2),
  tok AS (
    SELECT host, run_id, count(*)::int AS calls, sum(input_tokens)::bigint AS input, sum(cache_write_tokens)::bigint AS cache_write,
           sum(cache_read_tokens)::bigint AS cache_read, sum(output_tokens)::bigint AS output,
           array_agg(DISTINCT action) FILTER (WHERE action IS NOT NULL) AS actions
    FROM usage_calls WHERE ts >= $1 - interval '1 day' AND ts < $2 + interval '1 day' AND run_id IS NOT NULL GROUP BY 1, 2),
  rr AS (SELECT runs.*, tok.calls, tok.input, tok.cache_write, tok.cache_read, tok.output, tok.actions FROM runs LEFT JOIN tok USING (host, run_id))`;

/** Filters on a run: as on a call, except that an action filter keeps the runs that made such a call. */
function runsFilterSql(f: Filters, params: unknown[]): string {
  const rest: Filters = { ...f };
  delete rest.action;
  let sql = filterSql(rest, params, 'rr.');
  if (f.action?.length) {
    params.push(f.action);
    sql += ` AND coalesce(rr.actions, '{}') && $${params.length}::text[]`;
  }
  return sql;
}

export function usageRouter(): Router {
  const router = Router();
  router.get('/health', wrap(async (_req, res) => { res.json(await collectionHealth(settings().usage.expectedStreams)); }));
  router.use((_req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });

  router.get('/config', wrap(async (_req, res) => {
    const { subscriptions, credits, sections } = settings().usage;
    res.json({ subscriptions, credits, sections });
  }));

  router.get('/subscriptions', wrap(async (_req, res) => {
    const providers = await Promise.all(settings().usage.subscriptions.map((provider) =>
      provider === 'codex' ? codexSubscription() : claudeSubscription().catch(() => ({
        provider: 'claude-code' as const, label: 'Claude Code', status: 'unavailable' as const, observed_at: null,
        source: 'plan_usage_snapshots', message: 'Claude Code quota read unavailable', stale: false, windows: [],
      }))));
    res.json({ providers });
  }));

  // Prepaid API credits (OpenRouter, fal, Gemini): latest per provider plus the balance history.
  router.use('/agent-sessions', agentSessionsRouter());

  router.get('/credits', wrap(async (req, res) => {
    const enabled = settings().usage.credits;
    if (!enabled.length) { res.json({ providers: [], history: [] }); return; }
    const [from, to] = span(parseOr400(range, req.query), 30);
    const [providers, history] = await Promise.all([latestCredits(), creditHistory(from, to)]);
    res.json({ providers: enabled.map((p) => providers.find((x) => x.provider === p)),
      history: history.filter((r) => enabled.includes(r.provider)) });
  }));

  router.get('/plan', wrap(async (req, res) => {
    const [from, to] = span(parseOr400(range, req.query), 7);
    const latest = await query<{ window: string; used_pct: number; resets_at: Date | null; observed_at: Date; host: string; origin: string; passed: boolean }>(
      `SELECT DISTINCT ON ("window") "window", used_pct, resets_at, observed_at, host, origin,
              (resets_at IS NOT NULL AND resets_at <= now()) AS passed
       FROM plan_usage_snapshots ORDER BY "window", observed_at DESC`);
    const current: Record<string, unknown> = { five_hour: null, seven_day: null };
    for (const r of latest.rows) {
      const used = r.passed ? null : r.used_pct;
      current[r.window] = {
        used_pct: used, left_pct: used === null ? null : Math.round((100 - used) * 10) / 10,
        resets_at: r.resets_at, observed_at: r.observed_at, host: r.host, origin: r.origin,
        reset_since_reading: r.passed, last_pct: r.used_pct,
      };
    }
    const history = await query(
      `SELECT observed_at, "window", used_pct FROM plan_usage_snapshots
       WHERE observed_at >= $1 AND observed_at < $2 ORDER BY observed_at`, [from, to]);
    res.json({ current, history: history.rows });
  }));

  router.get('/agy-limits', wrap(async (req, res) => {
    const q = parseOr400(agyLimitsQuery, req.query);
    await assertTz(q.tz);
    const [from, to] = span(q, 7);
    if (to.getTime() <= from.getTime()) throw new HttpError(400, 'invalid request', { issues: [{ path: 'to', message: 'to must be after from' }] });
    if (to.getTime() - from.getTime() > (q.bucket === 'hour' ? 31 : 400) * 86400_000) {
      throw new HttpError(400, 'invalid request', { issues: [{ path: 'from', message: 'range too long for this bucket' }] });
    }
    const lookback = q.bucket === 'hour' ? new Date(from.getTime() - 4 * 3600_000) : from;
    const winSql = (cond: string) => `
      count(*) FILTER (${cond})::bigint AS calls,
      count(DISTINCT session_external_id) FILTER (${cond})::bigint AS sessions,
      coalesce(sum(input_tokens) FILTER (${cond}), 0)::bigint AS input,
      coalesce(sum(cache_read_tokens) FILTER (${cond}), 0)::bigint AS cache_read,
      coalesce(sum(output_tokens) FILTER (${cond}), 0)::bigint AS output,
      coalesce(sum(thinking_tokens) FILTER (${cond}), 0)::bigint AS thinking,
      coalesce(sum(input_tokens + cache_read_tokens + output_tokens) FILTER (${cond}), 0)::bigint AS total`;
    const [win5, win24, win7d, series, models] = await Promise.all([
      query(`SELECT ${winSql("WHERE ts >= now() - interval '5 hours'")} FROM usage_calls WHERE source = 'agy' AND ts >= now() - interval '5 hours'`),
      query(`SELECT ${winSql("WHERE ts >= now() - interval '24 hours'")} FROM usage_calls WHERE source = 'agy' AND ts >= now() - interval '24 hours'`),
      query(`SELECT ${winSql("WHERE ts >= now() - interval '7 days'")} FROM usage_calls WHERE source = 'agy' AND ts >= now() - interval '7 days'`),
      query(
        `WITH buckets AS (
           SELECT (date_trunc($3, ts AT TIME ZONE $4) AT TIME ZONE $4) AS bucket,
                  count(*)::bigint AS calls,
                  count(DISTINCT session_external_id)::bigint AS sessions,
                  coalesce(sum(input_tokens), 0)::bigint AS input,
                  coalesce(sum(cache_read_tokens), 0)::bigint AS cache_read,
                  coalesce(sum(output_tokens), 0)::bigint AS output,
                  coalesce(sum(thinking_tokens), 0)::bigint AS thinking,
                  coalesce(sum(input_tokens + cache_read_tokens + output_tokens), 0)::bigint AS total
           FROM usage_calls
           WHERE source = 'agy' AND ts >= $5 AND ts < $2
           GROUP BY 1
         ),
         rolled AS (
           SELECT bucket, calls, sessions, input, cache_read, output, thinking, total,
                  ${q.bucket === 'hour'
                    ? `sum(total) OVER (ORDER BY bucket RANGE BETWEEN INTERVAL '4 hours' PRECEDING AND CURRENT ROW)::bigint AS rolling_5h_tokens,
                       sum(calls) OVER (ORDER BY bucket RANGE BETWEEN INTERVAL '4 hours' PRECEDING AND CURRENT ROW)::bigint AS rolling_5h_calls`
                    : `NULL::bigint AS rolling_5h_tokens, NULL::bigint AS rolling_5h_calls`}
           FROM buckets
         )
         SELECT * FROM rolled WHERE bucket >= $1 ORDER BY bucket`,
        [from, to, q.bucket, q.tz, lookback],
      ),
      query(
        `SELECT coalesce(nullif(model, ''), 'unknown') AS model,
                count(*)::bigint AS calls,
                count(DISTINCT session_external_id)::bigint AS sessions,
                coalesce(sum(input_tokens), 0)::bigint AS input,
                coalesce(sum(cache_read_tokens), 0)::bigint AS cache_read,
                coalesce(sum(output_tokens), 0)::bigint AS output,
                coalesce(sum(thinking_tokens), 0)::bigint AS thinking,
                coalesce(sum(input_tokens + cache_read_tokens + output_tokens), 0)::bigint AS total,
                max(ts) AS last_at
         FROM usage_calls
         WHERE source = 'agy' AND ts >= $1 AND ts < $2
         GROUP BY 1
         ORDER BY total DESC, calls DESC`,
        [from, to],
      ),
    ]);
    res.json({
      bucket: q.bucket,
      tz: q.tz,
      note: 'Antigravity CLI (agy) does not publish quota percentages or reset times to disk or API. This view tracks rolling token and request burn from uploaded agy transcripts.',
      windows: {
        five_hour: win5.rows[0],
        twenty_four_hour: win24.rows[0],
        seven_day: win7d.rows[0],
      },
      series: series.rows,
      models: models.rows,
    });
  }));

  router.get('/hosts', wrap(async (_req, res) => {
    const { rows } = await query(`SELECT slug, display, kind, chip, notes FROM usage_hosts ORDER BY slug`);
    res.json({ hosts: rows });
  }));

  router.get('/series', wrap(async (req, res) => {
    const q = parseOr400(seriesQuery, req.query);
    await assertTz(q.tz);
    const params: unknown[] = [new Date(q.from), new Date(q.to), q.bucket, q.tz];
    const events = eventsSql(pickFilters(q), params);
    const group = q.group as 'type' | Dimension;
    const key = group === 'type' ? `'all'` : `coalesce(${DIMENSIONS[group]}::text, '${UNLABELLED}')`;
    const { rows } = await query(
      `${events}
       SELECT (date_trunc($3, ts AT TIME ZONE $4) AT TIME ZONE $4) AS bucket, ${key} AS key,
              sum(input)::bigint AS input, sum(cache_write)::bigint AS cache_write, sum(cache_read)::bigint AS cache_read,
              sum(output)::bigint AS output, sum(calls)::bigint AS calls
       FROM events GROUP BY 1, 2 ORDER BY 1, 2`, params);
    res.json({ bucket: q.bucket, tz: q.tz, group, rows });
  }));

  // Every dimension's values in range, with calls and tokens, under the other filters: the filter bar and the breakdown.
  router.get('/facets', wrap(async (req, res) => {
    const q = parseOr400(range, req.query);
    const [from, to] = span(q, 1);
    const params: unknown[] = [from, to];
    const events = eventsSql(pickFilters(q), params);
    const unions = DIMENSION_NAMES.map((d) =>
      `SELECT '${d}' AS dimension, coalesce(${DIMENSIONS[d]}::text, '${UNLABELLED}') AS value, sum(calls)::bigint AS calls,
              sum(input + cache_write + cache_read + output)::bigint AS tokens, sum(output)::bigint AS output
       FROM events GROUP BY 2`).join('\n UNION ALL ');
    const { rows } = await query<{ dimension: Dimension; value: string; calls: string; tokens: string; output: string }>(
      `${events}, ev AS MATERIALIZED (SELECT * FROM events)
       SELECT * FROM (${unions.replaceAll('FROM events', 'FROM ev')}) x ORDER BY dimension, tokens DESC, value`, params);
    const facets: Record<string, { value: string; calls: number; tokens: number; output: number }[]> = {};
    for (const d of DIMENSION_NAMES) facets[d] = [];
    for (const r of rows) facets[r.dimension]!.push({ value: r.value, calls: Number(r.calls), tokens: Number(r.tokens), output: Number(r.output) });
    // Every event has a host, so the host facet sums to the whole.
    const total = facets.host!.reduce((t, x) => ({ calls: t.calls + x.calls, tokens: t.tokens + x.tokens }), { calls: 0, tokens: 0 });
    res.json({ from, to, total, facets });
  }));

  router.get('/sessions', wrap(async (req, res) => {
    const q = parseOr400(range.extend({ limit: z.coerce.number().int().min(1).max(500).default(200) }), req.query);
    const [from, to] = span(q, 1);
    res.json({ sessions: await sessionRows(from, to, q.limit, null, pickFilters(q)) });
  }));

  router.get('/sessions/:host/:externalId', wrap(async (req, res) => {
    const host = parseOr400(z.string().regex(HOST_RE), req.params.host);
    const source = parseOr400(z.enum(['claude-code', 'hermes', 'zen-agent', 'codex', 'agy']).default('claude-code'), req.query.source);
    const sid = String(req.params.externalId);
    const a = await query<{ archive_id: number }>(
      `SELECT a.id AS archive_id FROM archive_sessions a WHERE a.host=$1 AND a.external_id=$2
         AND (a.source=$3 OR ($3='hermes' AND a.source LIKE 'hermes%')) LIMIT 1`, [host, sid, source]);
    // Same row shape as the list: the shared query over all time, narrowed to this session.
    const row = (await sessionRows(new Date(0), new Date('2999-01-01'), 1, { host, sid, source }))[0];
    if (!a.rows[0] && !row) throw new HttpError(404, 'no such session in the ledger');
    const session = row ?? {
      source, host, external_id: sid, title: null, surface: null, started_at: null, ended_at: null,
      calls: 0, input: 0, cache_write: 0, cache_read: 0, output: 0, cost_usd: null, task_id: null, lane: null,
      agent_name: null, area_slug: null, work_type: null, runs: 0, archive_id: a.rows[0]!.archive_id,
    };
    const runs = await query(
      `${RUNS_CTE}
       SELECT * FROM rr WHERE rr.host=$3 AND rr.session_id=$4 ORDER BY rr.started_at`, [new Date(0), new Date('2999-01-01'), host, sid]);   // no dollar figure for Claude Code
    const messages = a.rows[0] ? (await query(
      `SELECT m.id, m.seq, m.role, m.kind, m.ts, left(m.content_text, ${TEXT_LIMIT}) AS text,
              length(m.content_text) AS length, m.is_sidechain,
              CASE WHEN c.id IS NULL THEN NULL ELSE json_build_object('model', c.model, 'input', c.input_tokens,
                'cache_write', c.cache_write_tokens, 'cache_read', c.cache_read_tokens, 'output', c.output_tokens,
                'action', c.action, 'tool', c.tool, 'run_id', c.run_id,
                'cost_usd', CASE WHEN c.source = 'claude-code' THEN NULL ELSE c.cost_usd END) END AS call
       FROM archive_messages m
       -- A Claude message id is unique on its own; a zen-agent trace numbers its lines, so its calls match within the session.
       LEFT JOIN usage_calls c ON c.host=$2 AND c.message_external_id=m.external_id AND c.source=$4 AND c.session_external_id=$3
       WHERE m.session_id=$1 ORDER BY m.seq LIMIT 5000`, [a.rows[0].archive_id, host, sid, source])).rows : [];
    res.json({
      session,
      run: runs.rows[runs.rows.length - 1] ?? null,
      runs: runs.rows,
      messages: messages.map((m) => ({ ...m, length: m.length ?? 0, truncated: (m.length ?? 0) > TEXT_LIMIT })),
    });
  }));

  router.get('/messages/:id', wrap(async (req, res) => {
    const id = parseOr400(z.coerce.number().int().positive(), req.params.id);
    const r = await query<{ id: number; raw: unknown; source: string | null; content_text: string | null }>(
      `SELECT m.id, m.raw, a.source, m.content_text FROM archive_messages m LEFT JOIN archive_sessions a ON a.id = m.session_id WHERE m.id=$1`, [id]);
    if (!r.rows[0]) throw new HttpError(404, 'no such message');
    const { source, raw } = r.rows[0];
    // ?full=1 adds the text uncapped (a step the session view cut at 20,000 characters); &part=<key> picks
    // that part of a row that holds several (a Hermes assistant row: thinking, response, tool calls).
    let text: string | undefined;
    if (req.query.full === '1') {
      const part = typeof req.query.part === 'string' ? req.query.part : null;
      const parts = part ? expandSteps({ id, role: '', kind: '', ts: null, raw, text: r.rows[0].content_text ?? '' }) : [];
      text = parts.find((p) => p.key === part)?.text ?? r.rows[0].content_text ?? '';
    }
    res.json({ id: r.rows[0].id, raw: source === 'claude-code' ? stripCost(raw) : raw, ...(text !== undefined ? { text } : {}) });
  }));

  // Agent processes alive on this host right now, joined with claimed wakeups and the roster's runtime and model.
  router.get('/running', wrap(async (_req, res) => {
    res.json(await running());
  }));

  // Every agent working now on every machine, grouped by machine; the live page polls this.
  router.get('/live', wrap(async (_req, res) => {
    res.json(await live());
  }));

  // SIGTERM (or SIGKILL with force) to an agent process on this server. Nothing else can be signalled.
  router.post('/live/stop', wrap(async (req, res) => {
    const b = parseOr400(z.object({ pid: z.number().int().positive(), force: z.boolean().default(false), startedAt: z.string().optional() }), req.body);
    const r = await stopProcess(b.pid, b.force, b.startedAt);
    if (!r.ok) throw new HttpError(r.status, r.error);
    res.json(r);
  }));

  // The agent company's wakes per agent (org_wakeups): how much of the shared
  // daily cap each agent spends, how long its runs take, and what they cost in tokens.
  router.get('/org-wakes', wrap(async (req, res) => {
    const [from, to] = span(parseOr400(range, req.query), 7);
    const { rows } = await query(
      `SELECT w.agent_name, a.team_slug, a.role,
              count(*)::int AS wakes,
              count(*) FILTER (WHERE w.done_at IS NOT NULL)::int AS done,
              count(*) FILTER (WHERE w.done_at IS NULL)::int AS open,
              count(*) FILTER (WHERE w.reason = 'routine')::int AS routine,
              count(*) FILTER (WHERE w.reason = 'dm')::int AS dm,
              count(*) FILTER (WHERE w.reason = 'mention')::int AS mention,
              count(*) FILTER (WHERE w.reason = 'task')::int AS task,
              round(avg(EXTRACT(EPOCH FROM (w.done_at - w.claimed_at)) / 60)::numeric, 1)::float AS avg_minutes,
              max(w.created_at) AS last_wake,
              (SELECT coalesce(sum(f.input + f.cache_write + f.cache_read + f.output), 0)::bigint FROM usage_facts f
                WHERE f.agent_name = w.agent_name AND f.surface <> 'owner-chat' AND f.ts >= $1 AND f.ts < $2) AS tokens,
              (SELECT coalesce(sum(f.output), 0)::bigint FROM usage_facts f
                WHERE f.agent_name = w.agent_name AND f.surface <> 'owner-chat' AND f.ts >= $1 AND f.ts < $2) AS output
         FROM org_wakeups w JOIN org_agents a ON a.name = w.agent_name
        WHERE w.created_at >= $1 AND w.created_at < $2
        GROUP BY w.agent_name, a.team_slug, a.role ORDER BY wakes DESC, w.agent_name`, [from, to]);
    res.json({ agents: rows });
  }));

  // One row per headless run (a bot's wake on claude-code or zen-agent, or a lane's card), with its labels and token sums.
  router.get('/runs', wrap(async (req, res) => {
    const q = parseOr400(range.extend({ limit: z.coerce.number().int().min(1).max(1000).default(500) }), req.query);
    const [from, to] = span(q, 7);
    const params: unknown[] = [from, to, q.limit];
    const where = runsFilterSql(pickFilters(q), params);
    const { rows } = await query(
      `${RUNS_CTE}
       SELECT * FROM rr WHERE true${where} ORDER BY rr.started_at DESC LIMIT $3`, params);
    res.json({ runs: rows });
  }));
  return router;
}
