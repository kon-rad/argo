import { beforeEach, describe, expect, it } from 'vitest';
import { claimCard, createCard, getCard } from '../src/board.js';
import { query } from '../src/db.js';
import { importOrg } from '../src/org.js';
import { BoardCardDetailSchema } from '@secondbrain/contracts/board';
import { truncateAll } from './helpers.js';

const ORG = {
  version: 'agent-logs-1', company: 'Example', ceo: 'owner',
  agents: {
    owner: { runtime: 'human', role: 'CEO', channels: ['*'] },
    rune: { runtime: 'zen-agent', role: 'Engineer', team: 'platform', reports_to: 'owner', capabilities: ['code'] },
  },
  teams: { platform: { name: 'Platform', lead: 'rune' } },
  channels: { 'all-hands': { members: '*' } },
} as never;

beforeEach(async () => { await truncateAll(); await importOrg(ORG); });

describe('card detail agent sessions', () => {
  it('is empty before sync (pending), then links the session by host and external id, remote hosts included', async () => {
    const card = await createCard('owner', { title: 'Needs logs', assignee: 'rune' });
    await claimCard(null, { agent: 'rune' });
    const pending = await getCard(card.id);
    expect(pending.runs.length).toBe(1);
    expect(pending.sessions).toEqual([]);

    await query(`INSERT INTO usage_hosts (slug, display, kind) VALUES ('m1max', 'M1 Max', 'server') ON CONFLICT DO NOTHING`);
    const { rows: [s] } = await query<{ id: string }>(`INSERT INTO archive_sessions (source, host, external_id) VALUES ('claude-code', 'm1max', 'sess-remote-1') RETURNING id`);
    await query(`INSERT INTO archive_sessions (source, host, external_id) VALUES ('claude-code', 'm1max', 'sess-unrelated')`);
    await query(`INSERT INTO archive_session_tasks (session_id, task_id, evidence_id, provenance, confidence, reason) VALUES ($1,$2,'e1','launch-v1','verified','test')`, [s!.id, card.id]);
    const linked = await getCard(card.id);
    expect(linked.sessions).toEqual([{ host: 'm1max', external_id: 'sess-remote-1', source: 'claude-code', started_at: null }]);
    expect(BoardCardDetailSchema.parse(JSON.parse(JSON.stringify(linked))).sessions).toHaveLength(1);
  });
});
