import express from 'express';
import request from 'supertest';
import { boardRouter } from '../src/features/board/routes.js';
import { errorHandlerFor } from '../src/routes/http.js';
import { remoteMain } from '../src/features/board/cli-remote.js';
import { createHash, randomUUID } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import type { HostRegistry } from '@secondbrain/contracts/hosts';
import { codingEvidence, type TicketLease } from '@secondbrain/contracts/tasks';
import { pool } from '../src/db.js';
import { MAX_CORRECTION_ROUNDS, TicketService } from '../src/hosts/tickets.js';

afterAll(() => pool.end());
const sha = (text: string) => createHash('sha256').update(text).digest('hex');
const hexOf = (seed: string) => createHash('sha1').update(seed).digest('hex');

async function fixture() {
  const uid = randomUUID().slice(0, 8);
  const agent = 'builder-' + uid, other = 'worker-b-' + uid, machine = 'worker-' + uid, profile = 'env-' + uid;
  const login = 'ExampleBuilder' + uid.replace(/\W/g, '');
  await pool.query("INSERT INTO boards(slug,name) VALUES('exo','Exo') ON CONFLICT DO NOTHING");
  await pool.query("INSERT INTO org_agents(name,runtime,role,org_version) VALUES($1,'codex','fixture','test')", [agent]);
  const registry = (over: { machine?: Record<string, unknown>; login?: string; operations?: string[]; agents?: boolean } = {}): HostRegistry => ({
    commands: [], environmentProfiles: [{ id: profile, tools: ['git'] }],
    agents: over.agents === false ? [] : [{ id: agent, commands: [], githubIdentity: over.login ?? login }],
    repositories: [{ id: 'engine', url: 'github.com/example/project', base: 'main' }],
    machines: [{ id: machine, enabled: true, slots: 2, commands: [], tools: ['git'], runtimes: ['codex'], taskKinds: ['coding'], environments: [profile],
      repositories: [{ repo: 'engine', checkout: '/checkout/engine', githubIdentity: login, credentialRef: 'builder', operations: over.operations ?? ['read', 'push', 'pull-request'] }],
      ...over.machine }],
  } as HostRegistry);
  const contract = (over: Record<string, unknown> = {}) => ({
    version: 1, kind: 'coding', kindVersion: 1, persona: agent, harness: { runtime: 'codex', model: 'example-model' }, capabilities: ['git'],
    workspace: { type: 'git-worktree' }, environment: { profile }, credentialRefs: [], repository: 'engine',
    vault: { read: [], write: [] }, limits: { minutes: 30 }, ...over,
  });
  async function card(repo: string | null = 'engine') {
    const id = 't_' + randomUUID().replace(/-/g, '').slice(0, 12);
    await pool.query("INSERT INTO cards(id,board_slug,title,body,status,assignee,created_by,work_type,repo) VALUES($1,'exo','Fix the sample','Change sample.txt','ready',$2,$2,'coding',$3)", [id, agent, repo]);
    return id;
  }
  const service = (over?: Parameters<typeof registry>[0]) => new TicketService(pool, registry(over));
  const state = async (id: string) => (await pool.query('SELECT status,block_kind,block_reason,result,rounds FROM cards WHERE id=$1', [id])).rows[0];
  const attempts = async (id: string) => (await pool.query('SELECT * FROM hc_ticket_attempts WHERE card_id=$1 ORDER BY generation', [id])).rows;
  const ready = async () => { const id = await card(); await service().registerContract(id, contract(), 'owner'); return id; };
  // One builder pass as the worker reports it: prepared, authorized, started, then finished with evidence.
  const build = async (lease: TicketLease, over: { head?: string; evidence?: Record<string, unknown> } = {}) => {
    const fence = { attempt: lease.attempt, generation: lease.generation };
    const svc = service();
    await svc.prepared(machine, fence);
    expect(await svc.authorize(machine, { ...fence, phase: 'build' })).toBe('authorized');
    expect(await svc.start(machine, { ...fence, pid: 41, nativeSession: 'native-' + lease.generation, host: 'unit-host' })).toBe('started');
    expect(await svc.authorize(machine, { ...fence, phase: 'publish' })).toBe('authorized');
    const policy = lease.coding!;
    const evidence = { card: lease.card, attempt: lease.attempt, machine, persona: agent, repo: 'engine', branch: policy.branch, runtime: 'codex',
      session: 'native-' + lease.generation, summary: 'Changed the sample', tests: 'Ran the check, it passed', number: 7,
      url: 'https://github.com/example/project/pull/7', author: login, head: over.head ?? hexOf('head-' + lease.generation), ...over.evidence };
    const text = JSON.stringify(evidence);
    return { svc, fence, evidence, text, finish: () => svc.finish(machine, { ...fence, outcome: 'succeeded', summary: 'Pull request opened',
      artifact: { text, sha256: sha(text), bytes: Buffer.byteLength(text) } }) };
  };
  return { uid, agent, other, machine, login, registry, contract, card, ready, service, state, attempts, build };
}

describe('registering a coding contract', () => {
  it('needs the repository on the card and a grant some enabled machine holds', async () => {
    const f = await fixture();
    const wrong = await f.card('other-repo');
    await expect(f.service().registerContract(wrong, f.contract(), 'owner')).rejects.toMatchObject({ status: 422 });
    const bare = await f.card(null);
    await expect(f.service().registerContract(bare, f.contract(), 'owner')).rejects.toMatchObject({ status: 422 });
    const id = await f.card();
    await expect(f.service().registerContract(id, f.contract({ repository: undefined }), 'owner')).rejects.toMatchObject({ status: 422 });
    for (const over of [{ operations: ['read'] }, { agents: false }, { login: 'SomeoneElse' }]) {
      await expect(f.service(over).registerContract(id, f.contract(), 'owner')).rejects.toMatchObject({ status: 422 });
    }
    await expect(f.service().registerContract(id, f.contract(), 'owner')).resolves.toMatchObject({ created: true });
  });
});

describe('claiming and the frozen builder policy', () => {
  it('freezes the policy on the attempt and offers a coding card only to a machine holding the grant', async () => {
    const f = await fixture();
    const id = await f.ready();
    // A machine whose grant was operation-limited cannot serve the card, and explain says why.
    const limited = f.service({ operations: ['read', 'push'] });
    expect((await limited.explain(id)).machines[0]!.reasons.join()).toMatch(/builder, repository or identity grant/);
    const lease = (await f.service().claim(f.machine))!;
    expect(lease.coding).toMatchObject({ card: id, attempt: lease.attempt, persona: f.agent, repo: 'engine', login: f.login,
      checkout: '/checkout/engine', branch: `bot/${f.agent}/${id}`, base: 'main', slug: 'example/project' });
    expect(lease.priorHead).toBeUndefined();
    const [row] = await f.attempts(id);
    expect(row.coding_policy).toEqual(lease.coding);
    expect(row.round).toBe(0);
    // The policy, head and round are fixed once leased.
    await expect(pool.query("UPDATE hc_ticket_attempts SET coding_policy='{}'::jsonb WHERE id=$1", [lease.attempt])).rejects.toThrow(/immutable/);
    await expect(pool.query("UPDATE hc_ticket_attempts SET round=5 WHERE id=$1", [lease.attempt])).rejects.toThrow(/immutable/);
  });
});

describe('identity mismatch and revocation before any coding', () => {
  it('denies the build when the account on record no longer matches the frozen policy', async () => {
    const f = await fixture();
    await f.ready();
    const lease = (await f.service().claim(f.machine))!;
    const fence = { attempt: lease.attempt, generation: lease.generation };
    await f.service().prepared(f.machine, fence);
    expect(await f.service().authorize(f.machine, { ...fence, phase: 'build' })).toBe('authorized');
    for (const [name, over] of [
      ['a different GitHub account', { login: 'DifferentAccount' }],
      ['a withdrawn push operation', { operations: ['read', 'pull-request'] }],
      ['a withdrawn persona grant', { agents: false }],
      ['a disabled machine', { machine: { enabled: false } }],
    ] as const) {
      expect(await f.service(over).authorize(f.machine, { ...fence, phase: 'build' }), name).toBe('policy-denied');
    }
  });

  it('refuses the start receipt when the grant changed, so nothing is recorded as running', async () => {
    const f = await fixture();
    const id = await f.ready();
    const lease = (await f.service().claim(f.machine))!;
    const fence = { attempt: lease.attempt, generation: lease.generation };
    await f.service().prepared(f.machine, fence);
    const denied = await f.service({ login: 'DifferentAccount' }).start(f.machine, { ...fence, pid: 4, nativeSession: 's', host: 'h' });
    expect(denied).toBe('policy-denied');
    expect((await f.attempts(id))[0]).toMatchObject({ state: 'failed', failure_phase: 'preparation', pid: null });
    expect((await f.state(id)).status).toBe('ready');
  });

  it('denies a paused or retired persona, and any attempt the owner cancelled', async () => {
    const f = await fixture();
    const id = await f.ready();
    const lease = (await f.service().claim(f.machine))!;
    const fence = { attempt: lease.attempt, generation: lease.generation };
    await f.service().prepared(f.machine, fence);
    await pool.query('UPDATE org_agents SET paused=true WHERE name=$1', [f.agent]);
    expect(await f.service().authorize(f.machine, { ...fence, phase: 'build' })).toBe('policy-denied');
    await pool.query('UPDATE org_agents SET paused=false WHERE name=$1', [f.agent]);
    await pool.query('UPDATE org_agents SET retired_at=now() WHERE name=$1', [f.agent]);
    expect(await f.service().authorize(f.machine, { ...fence, phase: 'build' })).toBe('policy-denied');
    await pool.query('UPDATE org_agents SET retired_at=NULL WHERE name=$1', [f.agent]);
    expect(await f.service().authorize(f.machine, { ...fence, phase: 'build' })).toBe('authorized');
    await f.service().cancel(id);
    expect(await f.service().authorize(f.machine, { ...fence, phase: 'build' })).toBe('fenced');
  });
});

describe('publication is possible only after a recorded start', () => {
  it('fences a publish request while the launch receipt is missing and after the attempt expires', async () => {
    const f = await fixture();
    const id = await f.ready();
    const lease = (await f.service().claim(f.machine))!;
    const fence = { attempt: lease.attempt, generation: lease.generation };
    // Reserved, then preparing: the harness may have launched but the start receipt never arrived.
    expect(await f.service().authorize(f.machine, { ...fence, phase: 'publish' })).toBe('fenced');
    await f.service().prepared(f.machine, fence);
    expect(await f.service().authorize(f.machine, { ...fence, phase: 'publish' })).toBe('fenced');
    // After the deadline the attempt is closed and requeued: the old attempt can still never publish.
    await pool.query("UPDATE hc_ticket_attempts SET deadline_at=now()-interval '1 second' WHERE id=$1", [lease.attempt]);
    expect(await f.service().authorize(f.machine, { ...fence, phase: 'publish' })).toBe('fenced');
    await f.service().sweep();
    expect((await f.attempts(id))[0]).toMatchObject({ state: 'failed', failure_phase: 'preparation' });
    expect(await f.service().authorize(f.machine, { ...fence, phase: 'publish' })).toBe('fenced');
    // Reported, not worked around: the card is requeued, so a second harness may begin a new attempt (M2.3 defect 1).
    expect((await f.service().claim(f.machine))!.generation).toBe(2);
  });
});

describe('exact-head evidence', () => {
  it('ends the builder pass in review, never done, with the evidence bound to the attempt', async () => {
    const f = await fixture();
    const id = await f.ready();
    const lease = (await f.service().claim(f.machine))!;
    const pass = await f.build(lease);
    expect(await pass.finish()).toBe('finished');
    const [row] = await f.attempts(id);
    expect(row).toMatchObject({ state: 'succeeded', native_session: 'native-1', artifact_sha256: sha(pass.text) });
    expect(codingEvidence.parse(JSON.parse(row.artifact_text))).toMatchObject({ head: pass.evidence.head, attempt: lease.attempt });
    const card = await f.state(id);
    expect(card.status).toBe('review');
    expect(card.result).toContain('https://github.com/example/project/pull/7');
    expect(card.result).toContain('Head ' + pass.evidence.head);
    expect((await pool.query('SELECT outcome,finished_at FROM card_runs WHERE card_id=$1', [id])).rows[0]).toMatchObject({ outcome: 'done' });
    // A replay of the same receipt changes nothing.
    expect(await pass.finish()).toBe('replayed');
  });

  it.each([
    ['a pull request of another attempt', { attempt: randomUUID() }],
    ['another card', { card: 't_000000' }],
    ['a different branch', { branch: 'bot/other/branch' }],
    ['another account as author', { author: 'SomeoneElse' }],
    ['a native session the launch receipt never named', { session: 'someone-elses-session' }],
    ['a pull request URL for another number', { url: 'https://github.com/example/project/pull/8' }],
    ['a URL in another repository', { url: 'https://github.com/example/other/pull/7' }],
  ])('holds the card for the owner when the evidence names %s', async (_name, evidence) => {
    const f = await fixture();
    const id = await f.ready();
    const lease = (await f.service().claim(f.machine))!;
    const pass = await f.build(lease, { evidence });
    await pass.finish();
    expect((await f.attempts(id))[0]).toMatchObject({ state: 'unknown', failure_phase: 'delivery' });
    expect(await f.state(id)).toMatchObject({ status: 'blocked', block_kind: 'needs-owner' });
  });

  it('refuses output that is not the evidence document, and an artifact whose digest is wrong', async () => {
    const f = await fixture();
    const id = await f.ready();
    const lease = (await f.service().claim(f.machine))!;
    const fence = { attempt: lease.attempt, generation: lease.generation };
    await f.service().prepared(f.machine, fence);
    await f.service().start(f.machine, { ...fence, pid: 2, nativeSession: 's', host: 'h' });
    const text = 'a plain report, not evidence';
    await f.service().finish(f.machine, { ...fence, outcome: 'succeeded', summary: 'x', artifact: { text, sha256: sha(text), bytes: Buffer.byteLength(text) } });
    expect((await f.attempts(id))[0]).toMatchObject({ state: 'unknown' });
    expect((await f.state(id)).status).toBe('blocked');
  });
});

describe('the builder never self-approves', () => {
  it('cannot close the card through the board, a direct update, or a decision in its own name', async () => {
    const f = await fixture();
    const id = await f.ready();
    const lease = (await f.service().claim(f.machine))!;
    const pass = await f.build(lease);
    await pass.finish();
    await expect(pool.query("SELECT * FROM board_card_finish($1,$2,'done','self approved',NULL,NULL,NULL,NULL,NULL)", [f.agent, id])).rejects.toThrow(/independent decision/);
    await expect(pool.query("UPDATE cards SET status='done' WHERE id=$1", [id])).rejects.toThrow(/independent decision/);
    await expect(f.service().decide(id, { decision: 'approved', head: pass.evidence.head }, f.agent)).rejects.toMatchObject({ status: 403 });
    await expect(f.service().decide(id, { decision: 'approved', head: pass.evidence.head }, f.agent.toUpperCase())).rejects.toMatchObject({ status: 403 });
    expect((await f.state(id)).status).toBe('review');
    expect((await pool.query('SELECT 1 FROM hc_coding_decisions WHERE card_id=$1', [id])).rowCount).toBe(0);
  });

  it('closes only on a decision that names the exact reviewed head, and records the merge receipt once', async () => {
    const f = await fixture();
    const id = await f.ready();
    const lease = (await f.service().claim(f.machine))!;
    const pass = await f.build(lease);
    await pass.finish();
    await expect(f.service().decide(id, { decision: 'approved', head: hexOf('another head') }, 'owner')).rejects.toMatchObject({ status: 409 });
    await expect(f.service().decide(id, { decision: 'rejected', head: pass.evidence.head }, 'owner')).rejects.toMatchObject({ status: 400 });
    await expect(f.service().decide(id, { decision: 'rejected', head: pass.evidence.head, note: 'no', mergeReceipt: { commit: hexOf('m') } }, 'owner')).rejects.toMatchObject({ status: 400 });
    expect(await f.service().decide(id, { decision: 'approved', head: pass.evidence.head, note: 'Looks right',
      mergeReceipt: { commit: hexOf('merge'), url: 'https://github.com/example/project/pull/7' } }, 'owner')).toEqual({ decision: 'approved', round: 0 });
    expect((await f.state(id)).status).toBe('done');
    const recorded = (await pool.query('SELECT decision,head,decided_by,merge_receipt FROM hc_coding_decisions WHERE card_id=$1', [id])).rows;
    expect(recorded).toEqual([{ decision: 'approved', head: pass.evidence.head, decided_by: 'owner', merge_receipt: { commit: hexOf('merge'), url: 'https://github.com/example/project/pull/7' } }]);
    await expect(f.service().decide(id, { decision: 'approved', head: pass.evidence.head }, 'owner')).rejects.toMatchObject({ status: 409 });
    await expect(pool.query("UPDATE hc_coding_decisions SET decision='rejected' WHERE card_id=$1", [id])).rejects.toThrow(/final/);
  });
});

describe('independent rejection and correction rounds', () => {
  it('returns a rejected card to ready and builds the next round on the rejected head with the reviewer feedback', async () => {
    const f = await fixture();
    const id = await f.ready();
    const first = await f.build((await f.service().claim(f.machine))!);
    await first.finish();
    expect(await f.service().decide(id, { decision: 'rejected', head: first.evidence.head, note: 'The check does not cover the empty file.' }, 'owner')).toEqual({ decision: 'rejected', round: 0 });
    expect(await f.state(id)).toMatchObject({ status: 'ready', rounds: 1 });
    const lease = (await f.service().claim(f.machine))!;
    expect(lease).toMatchObject({ generation: 2, priorHead: first.evidence.head, round: 1, feedback: 'The check does not cover the empty file.' });
    expect(lease.coding).toMatchObject({ branch: `bot/${f.agent}/${id}`, attempt: lease.attempt });
    expect((await f.attempts(id))[1]).toMatchObject({ prior_head: first.evidence.head, round: 1 });
    // A correction that reports the head it started from added nothing and is held for the owner.
    const same = await f.build(lease, { head: first.evidence.head });
    await same.finish();
    expect((await f.attempts(id))[1]).toMatchObject({ state: 'unknown' });
    expect(await f.state(id)).toMatchObject({ status: 'blocked', block_kind: 'needs-owner' });
  });

  it('carries a correction through to a second review and approval', async () => {
    const f = await fixture();
    const id = await f.ready();
    const first = await f.build((await f.service().claim(f.machine))!);
    await first.finish();
    await f.service().decide(id, { decision: 'rejected', head: first.evidence.head, note: 'Fix it' }, 'owner');
    const second = await f.build((await f.service().claim(f.machine))!);
    await second.finish();
    expect((await f.state(id)).status).toBe('review');
    // The first head is no longer the one under review.
    await expect(f.service().decide(id, { decision: 'approved', head: first.evidence.head }, 'owner')).rejects.toMatchObject({ status: 409 });
    await f.service().decide(id, { decision: 'approved', head: second.evidence.head }, 'owner');
    expect((await f.state(id)).status).toBe('done');
    expect((await pool.query('SELECT decision FROM hc_coding_decisions WHERE card_id=$1 ORDER BY decided_at', [id])).rows.map(r => r.decision)).toEqual(['rejected', 'approved']);
  });

  it('does not continue a reviewed head just because the card went back to ready', async () => {
    const f = await fixture();
    const id = await f.ready();
    const first = await f.build((await f.service().claim(f.machine))!);
    await first.finish();
    await pool.query("UPDATE cards SET status='ready' WHERE id=$1", [id]);
    expect(await f.service().claim(f.machine)).toBeNull();
    expect((await f.service().explain(id)).reasons.join()).toMatch(/awaits an independent decision/);
  });

  it(`stops after ${MAX_CORRECTION_ROUNDS} correction rounds and waits for the owner`, async () => {
    const f = await fixture();
    const id = await f.ready();
    for (let round = 0; round <= MAX_CORRECTION_ROUNDS; round++) {
      const lease = (await f.service().claim(f.machine))!;
      expect(lease.round ?? 0).toBe(round);
      const pass = await f.build(lease);
      await pass.finish();
      await f.service().decide(id, { decision: 'rejected', head: pass.evidence.head, note: 'Round ' + round }, 'owner');
    }
    expect(await f.state(id)).toMatchObject({ status: 'blocked', block_kind: 'needs-owner' });
    expect(await f.service().claim(f.machine)).toBeNull();
  });

  it('does not block a fresh claim over an earlier unknown attempt; the worker refuses an existing branch instead', async () => {
    const f = await fixture();
    const id = await f.ready();
    const lease = (await f.service().claim(f.machine))!;
    const fence = { attempt: lease.attempt, generation: lease.generation };
    await f.service().prepared(f.machine, fence);
    await f.service().start(f.machine, { ...fence, pid: 5, nativeSession: 's', host: 'h' });
    await f.service().finish(f.machine, { ...fence, outcome: 'unknown', reason: 'The worker lost the pull request response' });
    expect((await f.attempts(id))[0]).toMatchObject({ state: 'unknown' });
    // Reported rather than worked around (M2.3 defect 2): once the owner readies the card, a new attempt is leased.
    await pool.query("UPDATE cards SET status='ready',block_kind=NULL,block_reason=NULL WHERE id=$1", [id]);
    const again = (await f.service().claim(f.machine))!;
    expect(again).toMatchObject({ generation: 2 });
    expect(again.priorHead).toBeUndefined();
  });
});

describe('owner HTTPS execution decisions', () => {
  const appFor = (registry: HostRegistry) => {
    const app = express();
    app.use(express.json());
    app.use('/api/board', boardRouter({ owner: 'owner', getRegistry: () => registry }));
    app.use(errorHandlerFor(true));
    return app;
  };
  it('finishes the exact reviewed attempt once without inventing a merge receipt', async () => {
    const f = await fixture(), id = await f.ready();
    const lease = (await f.service().claim(f.machine))!;
    const built = await f.build(lease); await built.finish();
    const app = appFor(f.registry());
    const body = { decision: 'approved', head: built.evidence.head, note: 'Bounded smoke accepted; PR remains unmerged' };
    await request(app).post('/api/board/cards/' + id + '/execution-decision').send(body).expect(200);
    expect((await f.state(id)).status).toBe('done');
    const rows = (await pool.query('SELECT decided_by,head,merge_receipt FROM hc_coding_decisions WHERE card_id=$1', [id])).rows;
    expect(rows).toEqual([{ decided_by: 'owner', head: built.evidence.head, merge_receipt: null }]);
    await request(app).post('/api/board/cards/' + id + '/execution-decision').send(body).expect(409);
    expect((await pool.query('SELECT 1 FROM hc_coding_decisions WHERE card_id=$1', [id])).rowCount).toBe(1);
  });
  it('rejects stale heads and empty rejection notes without changing the review state', async () => {
    const f = await fixture(), id = await f.ready();
    const lease = (await f.service().claim(f.machine))!;
    const built = await f.build(lease); await built.finish();
    const app = appFor(f.registry());
    await request(app).post('/api/board/cards/' + id + '/execution-decision')
      .send({ decision: 'approved', head: 'b'.repeat(40) }).expect(409);
    await request(app).post('/api/board/cards/' + id + '/execution-decision')
      .send({ decision: 'rejected', head: built.evidence.head }).expect(400);
    expect((await f.state(id)).status).toBe('review');
    expect((await pool.query('SELECT 1 FROM hc_coding_decisions WHERE card_id=$1', [id])).rowCount).toBe(0);
  });
  it('uses the authenticated HTTPS client and validates decision arguments before sending', async () => {
    const calls: { url: string; body: unknown }[] = [], out: string[] = [];
    const send: typeof fetch = async (url, init) => {
      calls.push({ url: String(url), body: JSON.parse(String(init?.body)) });
      return new Response(JSON.stringify({ decision: 'approved', round: 0 }), { status: 200 });
    };
    const env = { BOARD_URL: 'https://example.test', BOARD_TOKEN: 'owner-fixture' };
    const head = 'a'.repeat(40);
    expect(await remoteMain(['execution-decision', 't_abcdef12', 'approved', head, '--note', 'Smoke checked', '--json'], x => out.push(x), env, send)).toBe(0);
    expect(calls).toEqual([{ url: 'https://example.test/api/board/cards/t_abcdef12/execution-decision', body: { decision: 'approved', head, note: 'Smoke checked' } }]);
    expect(JSON.parse(out[0]!)).toEqual({ decision: 'approved', round: 0 });
    await expect(remoteMain(['execution-decision', 't_abcdef12', 'approved', 'bad-head'], () => {}, env, send)).rejects.toThrow();
    await expect(remoteMain(['execution-decision', 't_abcdef12', 'rejected', head], () => {}, env, send)).rejects.toThrow();
    expect(calls).toHaveLength(1);
  });
});
