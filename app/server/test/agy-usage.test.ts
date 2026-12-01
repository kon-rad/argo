import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import request from 'supertest';
import { afterAll, beforeEach, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { query } from '../src/db.js';
import { importLines } from '../src/usage/importer.js';
import { buildPush } from '../src/usage/push.js';
import { ALL_MODULES, truncateAll } from './helpers.js';

const at1 = '2026-12-01T10:16:26Z';
const at2 = '2026-12-01T10:16:33Z';
const at3 = '2026-12-01T10:16:40Z';

const fixture = (prompt = 'Review the release notes') => [
  { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: at1, content: `<USER_REQUEST>\n${prompt}\n</USER_REQUEST>` },
  {
    step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: at1,
    model: 'gemini-4-hydrogen-low', input_tokens: 1000, cache_read_tokens: 250, output_tokens: 50,
    thinking: 'Read the file first.',
    tool_calls: [{ name: 'read_file', args: { Path: '"/srv/example/README.md"' } }],
  },
  {
    step_index: 2, source: 'MODEL', type: 'GENERIC', status: 'DONE', created_at: at2,
    content: 'postgres://owner:syntheticpassword@example.invalid/db', // public-ok: synthetic connection URI
  },
  {
    step_index: 3, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: at3,
    model: 'gemini-4-hydrogen-low', input_tokens: 400, cache_read_tokens: 1250, output_tokens: 90,
    content: 'Done reviewing.',
  },
];

const jsonl = (records: unknown[]) => records.map((r) => JSON.stringify(r)).join('\n') + '\n';

beforeEach(truncateAll);
afterAll(async () => {
  await truncateAll();
  await query("DELETE FROM usage_hosts WHERE slug IN ('laptop-a', 'laptop-b')");
});

it('ingests agy sessions idempotently, redacts secrets, attributes roster bots, and serves /api/usage/agent-sessions', async () => {
  await query(`INSERT INTO org_agents (name, runtime, role, org_version) VALUES ('ada', 'codex', 'Researcher', 'v') ON CONFLICT DO NOTHING`);

  const dir = mkdtempSync(join(tmpdir(), 'agy-usage-'));
  const sid = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
  const logs = join(dir, sid, '.system_generated', 'logs');
  mkdirSync(logs, { recursive: true });
  writeFileSync(join(logs, 'transcript.jsonl'), jsonl(fixture('# ada, Researcher\n\nYou are **ada**. Read your memory file.\n\nReview the release notes')));

  const push = buildPush({ claudeProjectsDir: join(dir, 'absent'), agyBrainDir: dir, planLog: null, maxBytes: 1_000_000 }, { files: {} });
  expect(push.lines).toHaveLength(1);
  expect(push.lines[0]).not.toContain('syntheticpassword');

  await importLines(push.lines, 'laptop-a');
  await importLines(push.lines, 'laptop-a');

  expect((await query("SELECT count(*)::int n FROM archive_sessions WHERE source='agy'")).rows[0].n).toBe(1);
  expect((await query("SELECT count(*)::int n FROM usage_calls WHERE source='agy'")).rows[0].n).toBe(2);
  expect((await query("SELECT sum(input)::int input, sum(cache_read)::int cache_read, sum(output)::int output FROM usage_facts WHERE source='agy' AND host='laptop-a'")).rows[0])
    .toEqual({ input: 1400, cache_read: 1500, output: 140 });

  const app = createApp({ modules: ALL_MODULES });
  const range = { from: '2026-12-01T00:00:00Z', to: '2026-12-02T00:00:00Z' };

  const list = await request(app).get('/api/usage/agent-sessions').query({ ...range, harness: 'agy' }).expect(200);
  expect(list.body.sessions).toHaveLength(1);
  expect(list.body.sessions[0]).toMatchObject({
    source: 'agy',
    harness: 'agy',
    provider: 'google',
    host: 'laptop-a',
    external_id: sid,
    persona: 'ada',
    models: ['gemini-4-hydrogen-low'],
    calls: 2,
    input: 1400,
    cache_read: 1500,
    output: 140,
    context_tokens: 1650,
    cost_usd: null,
  });

  const facets = await request(app).get('/api/usage/agent-sessions/facets').query(range).expect(200);
  expect(facets.body.facets.harness.some((f: { value: string }) => f.value === 'agy')).toBe(true);

  const detail = await request(app).get(`/api/usage/agent-sessions/laptop-a/${sid}`).query({ source: 'agy' }).expect(200);
  expect(detail.body.steps.map((s: { step: string }) => s.step)).toEqual(['prompt', 'thinking', 'tool_call', 'tool_result', 'response']);
  expect(detail.body.steps[2].toolCallId).toBeTruthy();
  expect(detail.body.steps[3].toolCallId).toBe(detail.body.steps[2].toolCallId);
  expect(JSON.stringify(detail.body)).not.toContain('syntheticpassword');

  const ledgerDetail = await request(app).get(`/api/usage/sessions/laptop-a/${sid}`).query({ source: 'agy' }).expect(200);
  expect(ledgerDetail.body.messages.length).toBeGreaterThan(0);
});
