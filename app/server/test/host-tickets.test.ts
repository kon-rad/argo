import { createHash, randomUUID } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import type { HostRegistry } from '@secondbrain/contracts/hosts';
import { pool } from '../src/db.js';
import { claimCard } from '../src/features/board/service/index.js';
import { closeWakeupsOnWorkerOwnedCards, readyCardsOwedAWake } from '../src/addons/dispatch/store.js';
import { MAX_PREPARATION_RETRIES, TicketService } from '../src/hosts/tickets.js';

afterAll(() => pool.end());

const sha = (text: string) => createHash('sha256').update(text).digest('hex');

async function fixture(options: { runtime?: string; machine?: Record<string, unknown> } = {}) {
  const uid = randomUUID().slice(0, 8);
  const agent = 'analyst-' + uid, machine = 'worker-' + uid, profile = 'env-' + uid;
  await pool.query("INSERT INTO boards(slug,name) VALUES('exo','Exo') ON CONFLICT DO NOTHING");
  await pool.query("INSERT INTO org_agents(name,runtime,role,org_version) VALUES($1,$2,'fixture','test')", [agent, options.runtime ?? 'codex']);
  const registry = (over: Record<string, unknown> = {}): HostRegistry => ({
    commands: [], environmentProfiles: [{ id: profile, tools: ['codex-cli', 'web'] }],
    machines: [{ id: machine, enabled: true, slots: 2, commands: [], tools: ['codex-cli', 'web'], runtimes: ['codex'],
      taskKinds: ['vault'], environments: [profile], ...options.machine, ...over }],
  } as HostRegistry);
  const contract = (over: Record<string, unknown> = {}) => ({
    version: 1, kind: 'vault', kindVersion: 1, persona: agent, harness: { runtime: 'codex' }, capabilities: ['codex-cli'],
    workspace: { type: 'temp-readonly' }, environment: { profile }, credentialRefs: ['notes-read'],
    vault: { read: ['Areas/example'], write: [] }, limits: { minutes: 30 }, ...over,
  });
  async function card(status = 'ready', deps: string[] = []) {
    const id = 't_' + randomUUID().replace(/-/g, '').slice(0, 12);
    await pool.query("INSERT INTO cards(id,board_slug,title,body,status,assignee,created_by,work_type) VALUES($1,'exo','Research fixture','Summarise the notes',$2,$3,$3,'research')", [id, status, agent]);
    for (const dep of deps) await pool.query('INSERT INTO card_deps(card_id,depends_on) VALUES($1,$2)', [id, dep]);
    return id;
  }
  const service = (over?: Record<string, unknown>) => new TicketService(pool, registry(over));
  const state = async (id: string) => (await pool.query('SELECT status,block_kind,result FROM cards WHERE id=$1', [id])).rows[0];
  const attempts = async (id: string) => (await pool.query('SELECT * FROM hc_ticket_attempts WHERE card_id=$1 ORDER BY generation', [id])).rows;
  return { uid, agent, machine, profile, registry, contract, card, service, state, attempts };
}

const report = 'Findings: the notes agree.\n';
const success = (lease: { attempt: string; generation: number }) => ({
  ...lease, outcome: 'succeeded', summary: 'Report delivered',
  artifact: { text: report, sha256: sha(report), bytes: Buffer.byteLength(report) },
});

describe('registering a contract', () => {
  it('rejects unsupported runtime and kind before any attempt or preparation exists', async () => {
    const f = await fixture();
    const id = await f.card('todo');
    const service = f.service();
    const refused = async (over: Record<string, unknown>, status: number, message: RegExp) => {
      await expect(service.registerContract(id, f.contract(over), 'owner')).rejects.toMatchObject({ status, message: expect.stringMatching(message) });
    };
    await refused({ harness: { runtime: 'hermes' } }, 422, /does not run on hermes/);
    await refused({ workspace: { type: 'scoped-vault' }, vault: { read: [], write: [] } }, 422, /names at least one vault root/);
    await refused({ workspace: { type: 'scoped-vault' } }, 422, /needs at least one write root/);
    await refused({ vault: { read: [], write: ['Areas/example'] } }, 422, /may not write/);
    await refused({ environment: { profile: 'unknown' } }, 422, /not in the registry/);
    await refused({ persona: 'someone-else' }, 422, /not assigned/);
    await refused({ credentialRefs: ['ghp_abcdefghijklmnopqrstuvwxyz0123456789'] }, 400, /Invalid task contract/);
    expect((await pool.query('SELECT 1 FROM hc_task_contracts WHERE card_id=$1', [id])).rowCount).toBe(0);
    expect(await f.attempts(id)).toEqual([]);
  });

  it('refuses a persona whose runtime differs from the harness instead of falling back', async () => {
    const f = await fixture({ runtime: 'zen-agent' });
    const id = await f.card('todo');
    await expect(f.service().registerContract(id, f.contract(), 'owner')).rejects.toMatchObject({ status: 422, message: expect.stringMatching(/no silent fallback/) });
  });

  it('keeps board kind and work type separate and checks the work type fits', async () => {
    const f = await fixture();
    const id = await f.card('todo');
    // A vault ticket takes every work type except coding; a coding card never becomes a vault ticket.
    await pool.query("UPDATE cards SET kind='build',work_type='coding' WHERE id=$1", [id]);
    await expect(f.service().registerContract(id, f.contract(), 'owner')).rejects.toMatchObject({ status: 422, message: expect.stringMatching(/work type coding/) });
    await pool.query("UPDATE cards SET work_type='research' WHERE id=$1", [id]);
    await expect(f.service().registerContract(id, f.contract(), 'owner')).resolves.toMatchObject({ created: true });
    expect((await pool.query('SELECT kind FROM cards WHERE id=$1', [id])).rows[0].kind).toBe('build');
  });

  it('is idempotent for the same contract and immutable once registered', async () => {
    const f = await fixture();
    const id = await f.card('todo');
    const first = await f.service().registerContract(id, f.contract(), 'owner');
    await expect(f.service().registerContract(id, f.contract(), 'owner')).resolves.toEqual({ digest: first.digest, created: false });
    await expect(f.service().registerContract(id, f.contract({ limits: { minutes: 31 } }), 'owner')).rejects.toMatchObject({ status: 409 });
    await expect(pool.query("UPDATE hc_task_contracts SET kind='coding' WHERE card_id=$1", [id])).rejects.toThrow(/immutable/);
  });
});

describe('claiming a ready research ticket', () => {
  it('runs to a verified artifact with the native session and actual host recorded', async () => {
    const f = await fixture();
    const id = await f.card();
    await f.service().registerContract(id, f.contract(), 'owner');
    const service = f.service();
    const lease = (await service.claim(f.machine))!;
    expect(lease).toMatchObject({ card: id, generation: 1, contract: { kind: 'vault', harness: { runtime: 'codex' } } });
    const [reserved] = await f.attempts(id);
    // Reservation is not launch: the card runs, the attempt has no pid or session yet.
    expect(reserved).toMatchObject({ state: 'reserved', pid: null, native_session: null, reported_host: null, machine: f.machine });
    expect((await f.state(id)).status).toBe('running');
    const fence = { attempt: lease.attempt, generation: 1 };
    await expect(service.prepared(f.machine, fence)).resolves.toBe('prepared');
    await expect(service.start(f.machine, { ...fence, pid: 4242, nativeSession: 'thread-7', host: 'research-box' })).resolves.toBe('started');
    await expect(service.heartbeat(f.machine, fence)).resolves.toMatchObject({ state: 'ok' });
    await expect(service.finish(f.machine, success(fence))).resolves.toBe('finished');
    const [done] = await f.attempts(id);
    expect(done).toMatchObject({ state: 'succeeded', pid: 4242, native_session: 'thread-7', reported_host: 'research-box', artifact_sha256: sha(report), artifact_text: report });
    expect(await f.state(id)).toMatchObject({ status: 'done', result: expect.stringContaining(sha(report)) });
    expect((await pool.query('SELECT run_id,outcome FROM card_runs WHERE card_id=$1', [id])).rows[0]).toEqual({ run_id: 'thread-7', outcome: 'done' });
  });

  it('rejects an artifact whose digest or size does not verify and blocks the card', async () => {
    const f = await fixture();
    const id = await f.card();
    await f.service().registerContract(id, f.contract(), 'owner');
    const service = f.service();
    const lease = (await service.claim(f.machine))!;
    const fence = { attempt: lease.attempt, generation: 1 };
    await service.start(f.machine, { ...fence, pid: 1, nativeSession: 's', host: 'h' });
    const tampered = success(fence);
    tampered.artifact.sha256 = sha('something else');
    await expect(service.finish(f.machine, tampered)).resolves.toBe('finished');
    expect((await f.attempts(id))[0]).toMatchObject({ state: 'failed', failure_phase: 'delivery', artifact_text: null });
    expect(await f.state(id)).toMatchObject({ status: 'blocked', block_kind: 'tool-error' });
  });

  it('serves only an eligible, enabled host and says why', async () => {
    const f = await fixture();
    const id = await f.card();
    await f.service().registerContract(id, f.contract(), 'owner');
    // Disabled host: refused at the door, no attempt.
    await expect(f.service({ enabled: false }).claim(f.machine)).rejects.toMatchObject({ status: 403 });
    expect((await f.service({ enabled: false }).explain(id)).machines[0]!.reasons).toContain('host disabled');
    // Missing runtime, kind, environment or capability: nothing is leased.
    for (const [over, reason] of [
      [{ runtimes: ['claude-code'], taskKinds: [] }, /missing runtime codex/], [{ taskKinds: ['coding'] }, /does not serve kind vault/],
      [{ environments: [] }, /lacks environment/], [{ tools: [] }, /lacks capability codex-cli/],
    ] as [Record<string, unknown>, RegExp][]) {
      expect(await f.service(over).claim(f.machine)).toBeNull();
      expect((await f.service(over).explain(id)).machines[0]!.reasons.join()).toMatch(reason);
    }
    expect(await f.attempts(id)).toEqual([]);
    expect((await f.state(id)).status).toBe('ready');
    await expect(f.service().claim(f.machine)).resolves.toMatchObject({ card: id });
  });

  it('blocks a contract that stopped being supported before anything is prepared', async () => {
    // The persisted persona and machine must still match the legacy contract for
    // the worker to reach the current support catalogue check.
    const f = await fixture({ runtime: 'hermes', machine: { runtimes: ['hermes'] } });
    const id = await f.card();
    // Seeded directly, under a legacy kind name: registration would refuse it, but an older registry revision could have accepted it.
    const stale = f.contract({ harness: { runtime: 'hermes' } });
    await pool.query("INSERT INTO hc_task_contracts(card_id,kind,kind_version,contract,contract_digest,registered_by) VALUES($1,'research',1,$2::jsonb,$3,'owner')",
      [id, JSON.stringify(stale), sha('stale')]);
    expect(await f.service().claim(f.machine)).toBeNull();
    expect(await f.state(id)).toMatchObject({ status: 'blocked', block_kind: 'tool-error', result: null });
    expect((await pool.query('SELECT block_reason FROM cards WHERE id=$1', [id])).rows[0].block_reason).toMatch(/no longer supported.*does not run on hermes/);
    expect(await f.attempts(id)).toEqual([]);
  });

  it('waits for unfinished dependencies and runs once they close', async () => {
    const f = await fixture();
    const dependency = await f.card('todo');
    const id = await f.card('ready', [dependency]);
    await f.service().registerContract(id, f.contract(), 'owner');
    expect(await f.service().claim(f.machine)).toBeNull();
    expect((await f.service().explain(id)).reasons.join()).toMatch(/1 unfinished dependency/);
    await pool.query("UPDATE cards SET status='done' WHERE id=$1", [dependency]);
    await expect(f.service().claim(f.machine)).resolves.toMatchObject({ card: id });
  });

  it('claims inside the authenticating transaction without waiting on its own token lock', async () => {
    // The poll route authenticates (SELECT ... FOR SHARE on the token row) and claims in one transaction. A last-seen write
    // through the pool used to wait for that lock on another connection: both waits were inside the app, so Postgres never broke
    // them, and each poll leaked two pool connections until the board stopped answering.
    const f = await fixture();
    await pool.query('INSERT INTO hc_tokens(token_hash,machine) VALUES ($1,$2)', [sha(f.uid), f.machine]);
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT machine FROM hc_tokens WHERE token_hash=$1 FOR SHARE', [sha(f.uid)]);
      const timeout = new Promise<'stuck'>(resolve => setTimeout(() => resolve('stuck'), 3000));
      const claimed = new TicketService(pool, f.registry(), client).claim(f.machine).then(() => 'done' as const);
      expect(await Promise.race([claimed, timeout])).toBe('done');
      await client.query('COMMIT');
    } finally {
      await client.query('ROLLBACK').catch(() => undefined);
      client.release();
    }
    expect((await pool.query('SELECT last_seen_at FROM hc_tokens WHERE machine=$1', [f.machine])).rows[0].last_seen_at).not.toBeNull();
  });

  it('respects host capacity', async () => {
    const f = await fixture({ machine: { slots: 1 } });
    const ids = [await f.card(), await f.card()];
    for (const id of ids) await f.service().registerContract(id, f.contract(), 'owner');
    expect(await f.service().claim(f.machine)).not.toBeNull();
    expect(await f.service().claim(f.machine)).toBeNull();
  });

  it('hands one ready card to exactly one of two racing hosts', async () => {
    const f = await fixture();
    const id = await f.card();
    await f.service().registerContract(id, f.contract(), 'owner');
    const other = f.machine + '-b';
    const both = (over: Record<string, unknown>) => ({ ...f.registry(), machines: [...f.registry().machines, { ...f.registry().machines[0]!, id: other, ...over }] });
    const racers = [new TicketService(pool, both({})).claim(f.machine), new TicketService(pool, both({})).claim(other)];
    const leases = (await Promise.all(racers)).filter(Boolean);
    expect(leases).toHaveLength(1);
    expect(await f.attempts(id)).toHaveLength(1);
  });
});

describe('one dispatch owner', () => {
  it('keeps the legacy lane from claiming, waking or selecting a worker-owned card', async () => {
    const f = await fixture();
    const legacy = await f.card();
    const owned = await f.card();
    await f.service().registerContract(owned, f.contract(), 'owner');
    const legacyClaim = await claimCard(null, { runtime: 'codex', agent: f.agent, taskId: owned });
    expect(legacyClaim).toBeNull();
    expect((await f.state(owned)).status).toBe('ready');
    expect(await readyCardsOwedAWake(5).then(rows => rows.map(r => r.card))).toEqual(expect.arrayContaining([legacy]));
    expect(await readyCardsOwedAWake(5).then(rows => rows.map(r => r.card))).not.toContain(owned);
    // A wakeup that already exists for the owned card is closed, not left to select its bot forever.
    await pool.query("INSERT INTO org_wakeups(agent_name,reason,ref) VALUES($1,'task',$2)", [f.agent, owned]);
    expect((await closeWakeupsOnWorkerOwnedCards()).map(row => row.card)).toContain(owned);
    // The card without a contract is still the legacy lane's.
    expect((await claimCard(null, { runtime: 'codex', agent: f.agent, taskId: legacy }))?.id).toBe(legacy);
    // And the worker can claim its own.
    await expect(f.service().claim(f.machine)).resolves.toMatchObject({ card: owned });
  });
});

describe('immutable attempt contract and duplicate delivery', () => {
  it('freezes the attempt contract, machine and generation', async () => {
    const f = await fixture();
    const id = await f.card();
    await f.service().registerContract(id, f.contract(), 'owner');
    const lease = (await f.service().claim(f.machine))!;
    for (const change of ["contract='{}'::jsonb", "machine='elsewhere'", 'generation=9', "registry_revision='x'", "card_id='t_000000'"])
      await expect(pool.query(`UPDATE hc_ticket_attempts SET ${change} WHERE id=$1`, [lease.attempt])).rejects.toThrow();
    // The attempt keeps the contract it was leased with even if the card's registered contract is gone from view.
    expect((await f.attempts(id))[0]!.contract).toMatchObject({ version: 1, kind: 'vault', environment: { profile: f.profile } });
    await expect(pool.query('DELETE FROM hc_task_contracts WHERE card_id=$1', [id])).rejects.toThrow(/has attempts/);
  });

  it('records one start, answers a replay, and refuses a second launch of the same attempt', async () => {
    const f = await fixture();
    const id = await f.card();
    await f.service().registerContract(id, f.contract(), 'owner');
    const service = f.service();
    const fence = { attempt: (await service.claim(f.machine))!.attempt, generation: 1 };
    const start = { ...fence, pid: 10, nativeSession: 'thread-a', host: 'box' };
    await expect(Promise.all([service.start(f.machine, start), service.start(f.machine, start)])).resolves.toEqual(['started', 'started']);
    await expect(service.start(f.machine, { ...start, pid: 11 })).resolves.toBe('duplicate');
    await expect(service.start(f.machine, { ...start, nativeSession: 'thread-b' })).resolves.toBe('duplicate');
    expect((await f.attempts(id))[0]).toMatchObject({ pid: 10, native_session: 'thread-a' });
    // The same terminal receipt delivered twice completes the card once.
    await expect(service.finish(f.machine, success(fence))).resolves.toBe('finished');
    await expect(service.finish(f.machine, success(fence))).resolves.toBe('replayed');
    expect((await pool.query("SELECT count(*)::int AS n FROM card_events WHERE card_id=$1 AND kind='finished'", [id])).rows[0].n).toBe(1);
    await expect(service.finish(f.machine, { ...fence, outcome: 'failed', reason: 'conflicting' })).resolves.toBe('fenced');
    expect((await f.attempts(id))[0]).toMatchObject({ state: 'succeeded', late_receipts: 1 });
  });

  it('refuses another machine receipts for the attempt', async () => {
    const f = await fixture();
    const id = await f.card();
    await f.service().registerContract(id, f.contract(), 'owner');
    const lease = (await f.service().claim(f.machine))!;
    const intruder = new TicketService(pool, { ...f.registry(), machines: [{ ...f.registry().machines[0]!, id: f.machine + '-x' }] });
    await expect(intruder.start(f.machine + '-x', { attempt: lease.attempt, generation: 1, pid: 1, nativeSession: 's', host: 'h' })).resolves.toBe('fenced');
  });
});

describe('interrupted preparation, expiry and late completion', () => {
  const expire = (attempt: string) => pool.query("UPDATE hc_ticket_attempts SET deadline_at=now()-interval '1 second' WHERE id=$1", [attempt]);

  it('releases a card whose preparation never reported and fences the stale attempt', async () => {
    const f = await fixture();
    const id = await f.card();
    await f.service().registerContract(id, f.contract(), 'owner');
    const first = (await f.service().claim(f.machine))!;
    await f.service().prepared(f.machine, { attempt: first.attempt, generation: 1 });
    await expire(first.attempt);
    // The next poll sweeps: the unstarted attempt failed in preparation, nothing launched, and the card is leased again.
    const second = (await f.service().claim(f.machine))!;
    expect(second).toMatchObject({ card: id, generation: 2 });
    expect(second.attempt).not.toBe(first.attempt);
    const [old] = await f.attempts(id);
    expect(old).toMatchObject({ state: 'failed', failure_phase: 'preparation', pid: null });
    await expect(f.service().start(f.machine, { attempt: first.attempt, generation: 1, pid: 5, nativeSession: 's', host: 'h' })).resolves.toBe('fenced');
    await expect(f.service().finish(f.machine, success({ attempt: first.attempt, generation: 1 }))).resolves.toBe('fenced');
    expect((await f.attempts(id))[0]).toMatchObject({ state: 'failed', late_receipts: 2 });
    expect((await f.attempts(id))[1]).toMatchObject({ state: 'reserved' });
  });

  it('stops retrying a host that keeps failing to prepare', async () => {
    const f = await fixture();
    const id = await f.card();
    await f.service().registerContract(id, f.contract(), 'owner');
    for (let i = 0; i <= MAX_PREPARATION_RETRIES; i++) {
      const lease = await f.service().claim(f.machine);
      expect(lease).not.toBeNull();
      await expire(lease!.attempt);
      await f.service().sweep();
    }
    expect(await f.service().claim(f.machine)).toBeNull();
    expect(await f.state(id)).toMatchObject({ status: 'blocked', block_kind: 'tool-error' });
  });

  it('holds a started attempt as unknown after its deadline: no automatic retry, late completion fenced', async () => {
    const f = await fixture();
    const id = await f.card();
    await f.service().registerContract(id, f.contract(), 'owner');
    const lease = (await f.service().claim(f.machine))!;
    const fence = { attempt: lease.attempt, generation: 1 };
    await f.service().start(f.machine, { ...fence, pid: 9, nativeSession: 'thread-u', host: 'box' });
    await expire(lease.attempt);
    expect(await f.service().claim(f.machine)).toBeNull();
    expect((await f.attempts(id))[0]).toMatchObject({ state: 'unknown', failure_phase: 'execution' });
    expect(await f.state(id)).toMatchObject({ status: 'blocked', block_kind: 'needs-owner' });
    await expect(f.service().finish(f.machine, success(fence))).resolves.toBe('fenced');
    expect((await f.attempts(id))[0]).toMatchObject({ state: 'unknown', late_receipts: 1, artifact_text: null });
    expect((await f.state(id)).status).toBe('blocked');
    expect(await f.attempts(id)).toHaveLength(1);
  });

  it('does not let a completion that arrives after the deadline mark the card done', async () => {
    const f = await fixture();
    const id = await f.card();
    await f.service().registerContract(id, f.contract(), 'owner');
    const lease = (await f.service().claim(f.machine))!;
    const fence = { attempt: lease.attempt, generation: 1 };
    await f.service().start(f.machine, { ...fence, pid: 9, nativeSession: 's', host: 'box' });
    await expire(lease.attempt);
    await expect(f.service().finish(f.machine, success(fence))).resolves.toBe('fenced');
    expect((await f.state(id)).status).toBe('blocked');
  });

  it('denies a launch when the host stopped qualifying after reservation, with zero starts', async () => {
    const f = await fixture();
    const id = await f.card();
    await f.service().registerContract(id, f.contract(), 'owner');
    const lease = (await f.service().claim(f.machine))!;
    const result = await f.service({ runtimes: ['claude-code'], taskKinds: [] }).start(f.machine, { attempt: lease.attempt, generation: 1, pid: 3, nativeSession: 's', host: 'h' });
    expect(result).toBe('policy-denied');
    expect((await f.attempts(id))[0]).toMatchObject({ state: 'failed', failure_phase: 'preparation', pid: null });
    expect((await f.state(id)).status).toBe('ready');
  });
});

describe('cancellation', () => {
  it('cancels an open attempt, tells the worker to stop, and fences what it reports afterwards', async () => {
    const f = await fixture();
    const id = await f.card();
    await f.service().registerContract(id, f.contract(), 'owner');
    const service = f.service();
    const lease = (await service.claim(f.machine))!;
    const fence = { attempt: lease.attempt, generation: 1 };
    await service.start(f.machine, { ...fence, pid: 2, nativeSession: 's', host: 'h' });
    await expect(service.cancel(id)).resolves.toEqual({ cancelled: true });
    await expect(service.cancel(id)).resolves.toEqual({ cancelled: false });
    await expect(service.heartbeat(f.machine, fence)).resolves.toEqual({ state: 'cancelled' });
    await expect(service.finish(f.machine, success(fence))).resolves.toBe('fenced');
    expect((await f.attempts(id))[0]).toMatchObject({ state: 'cancelled', artifact_text: null, late_receipts: 1 });
    expect(await f.state(id)).toMatchObject({ status: 'blocked', result: null });
    expect(await service.claim(f.machine)).toBeNull();
  });

  it('cancels a reservation before it launches', async () => {
    const f = await fixture();
    const id = await f.card();
    await f.service().registerContract(id, f.contract(), 'owner');
    const lease = (await f.service().claim(f.machine))!;
    await f.service().cancel(id);
    await expect(f.service().start(f.machine, { attempt: lease.attempt, generation: 1, pid: 2, nativeSession: 's', host: 'h' })).resolves.toBe('fenced');
    expect((await f.attempts(id))[0]).toMatchObject({ state: 'cancelled', pid: null });
  });
});

describe('explicit machine targeting', () => {
  it('only the pinned machine can claim, even when another machine has identical capabilities', async () => {
    const f = await fixture();
    const registry = f.registry();
    registry.machines.push({ ...registry.machines[0]!, id: 'other-worker' });
    const svc = new TicketService(pool, registry);
    const id = await f.card();
    await svc.registerContract(id, f.contract({ targetMachine: f.machine }), 'owner');
    expect(await svc.claim('other-worker')).toBeNull();
    expect((await svc.explain(id)).machines.find(m => m.id === 'other-worker')?.reasons.join()).toMatch(/pinned to machine/);
    expect((await svc.claim(f.machine))?.card).toBe(id);
  });
  it('rejects an unavailable target rather than routing to a different machine', async () => {
    const f = await fixture();
    const id = await f.card();
    await expect(f.service().registerContract(id, f.contract({ targetMachine: 'unknown-worker' }), 'owner'))
      .rejects.toMatchObject({ status: 422 });
    expect(await f.attempts(id)).toHaveLength(0);
  });
});
