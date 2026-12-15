import { beforeEach, describe, expect, it } from 'vitest';
import { query } from '../src/db.js';
import { assignTask, createTask, getAgent, importOrg, isVaultAssignee, VAULT_ASSIGNEE } from '../src/org.js';
import { truncateAll } from './helpers.js';

const ORG = {
  version: 'routing-1',
  company: 'Argo',
  ceo: 'owner',
  agents: {
    owner: { runtime: 'human', role: 'CEO', channels: ['*'] },
    sol: { role: 'Chief of Staff', team: 'office', reports_to: 'owner', capabilities: ['dispatch'] },
    atlas: { role: 'Head of Platform', team: 'platform', reports_to: 'owner' },
    rune: { role: 'Platform engineer', team: 'platform', reports_to: 'atlas', capabilities: ['code'] },
    juno: { role: 'Head of Media', team: 'media', reports_to: 'owner' },
    lena: { role: 'Writer', team: 'media', reports_to: 'juno' },
  },
  teams: { office: { name: 'Office', lead: 'sol' }, platform: { name: 'Platform', lead: 'atlas' }, media: { name: 'Media', lead: 'juno' } },
  channels: { 'all-hands': { members: '*' }, leads: { members: ['owner', 'sol', 'atlas', 'juno'] } },
};


describe('card assignments', () => {
  beforeEach(async () => {
    await truncateAll();
    await importOrg(ORG);
    await query(`INSERT INTO areas (slug, title, team_slug, status) VALUES ('argo-exo', 'Exo', 'platform', 'active')`);
    // Cards already on the board, unassigned (made from the page).
    await query(`INSERT INTO boards (slug, name) VALUES ('exo', 'Exo') ON CONFLICT DO NOTHING`);
    for (const id of ['t_47e2a857', 't_aaaaaa', 't_bbbbbb']) await query(`INSERT INTO cards (id, board_slug, title, status, created_by) VALUES ($1, 'exo', 'Old card', 'ready', 'owner')`, [id]);
  });

  it('accepts coding cards with optional repository context', async () => {
    const atlas = await getAgent('atlas');
    const card = { assignee: 'rune', title: 'Build it', area: 'argo-exo', type: 'coding' };
    for (const repo of [undefined, 'example', 'vault']) {
      const r = await createTask(atlas, { ...card, repo });
      expect(r.card.repo).toBe(repo ?? null);
    }
  });

  it('retains manual sessions for existing cards', async () => {
    expect(VAULT_ASSIGNEE).toBe('vault-session');
    const atlas = await getAgent('atlas');
    const r = await createTask(atlas, { assignee: VAULT_ASSIGNEE, title: 'Build news_digest.py', area: 'argo-exo', type: 'coding' });
    expect(r.card.assignee).toBe('vault-session');
    expect(r.link).toMatchObject({ assignee: 'vault-session', created_by: 'atlas' });
    expect(r.message).toBeNull();
    await expect(createTask(await getAgent('rune'), { assignee: VAULT_ASSIGNEE, title: 'x', area: 'argo-exo' })).rejects.toThrow(/rune can't give the vault session a card: leads do/);
  });

  it('an existing card moves to the vault session with assign', async () => {
    const r = await assignTask(await getAgent('owner'), { taskId: 't_47e2a857', assignee: VAULT_ASSIGNEE, area: 'argo-exo', repo: 'vault' });
    expect(r.link.assignee).toBe('vault-session');
  });

  it('the legacy slug m4 still names the vault session, and cards keep that assignee', async () => {
    expect(isVaultAssignee('m4')).toBe(true);
    expect(isVaultAssignee('rune')).toBe(false);
    const r = await createTask(await getAgent('atlas'), { assignee: 'm4', title: 'Old board card', area: 'argo-exo', type: 'coding' });
    expect(r.card.assignee).toBe('m4');
    expect(r.link).toMatchObject({ assignee: 'm4', created_by: 'atlas' });
  });

  it('sol (dispatch) gives any bot a card; another lead still only its own team', async () => {
    const r = await assignTask(await getAgent('sol'), { taskId: 't_aaaaaa', assignee: 'lena', area: 'argo-exo' });
    expect(r.link).toMatchObject({ assignee: 'lena', created_by: 'owner' });   // created_by stays the card's maker; the assign is an event by sol
    expect((await query<{ actor: string }>(`SELECT actor FROM card_events WHERE card_id = 't_aaaaaa' AND kind = 'assigned'`)).rows).toEqual([{ actor: 'sol' }]);
    expect(r.message).toMatchObject({ channel_slug: 'leads', body: 'card t_aaaaaa for lena: Old card (argo-exo)', mentions: [] });
    await expect(assignTask(await getAgent('atlas'), { taskId: 't_bbbbbb', assignee: 'lena', area: 'argo-exo' }))
      .rejects.toThrow(/atlas can't give lena a card/);
  });

  it('dispatch is a power, not something a card can need', async () => {
    await expect(createTask(await getAgent('owner'), { assignee: 'sol', title: 'x', area: 'argo-exo', needs: 'dispatch' })).rejects.toThrow(/--needs dispatch/);
  });
});
