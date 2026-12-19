import express from 'express';
import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { HostRegistry } from '@secondbrain/contracts/hosts';
import { pool } from '../src/db.js';
import { importOrg } from '../src/org.js';
import { createToken } from '../src/board.js';
import { boardRouter } from '../src/features/board/routes.js';
import { remoteMain } from '../src/features/board/cli-remote.js';
import { routes as nodeRoutes } from '../src/features/nodes/routes.js';
import { HostRegistryStore } from '../src/hosts/registry.js';
import { HostService } from '../src/hosts/service.js';
import { NodeQueueService } from '../src/hosts/node-queue.js';
import { mintAgentToken, sha256Hex } from '../src/auth/principal.js';
import { CORE_ACCEPTED_TYPES, coreNodeOptions, runWorkerCycle } from '../src/hosts/worker-cycle.js';
import { HttpError, errorHandlerFor } from '../src/routes/http.js';
import { truncateAll } from './helpers.js';

// Every value here is a generic fixture: no real machine, persona, account or secret.
const CARD = 't_0a1b2c3d';
const OTHER_CARD = 't_0e0f0a0b';
const UNASSIGNED = 't_0c0c0c0c';
const registry: HostRegistry = {
  commands: [
    { id: 'count-words', handler: 'word-count' },
    { id: 'idle-words', handler: 'word-count', enabled: false },
    { id: 'other-words', handler: 'word-count' },
  ],
  machines: [
    { id: 'worker-a', enabled: true, slots: 2, commands: ['count-words', 'idle-words', 'other-words'] },
    { id: 'desk-a', enabled: true, slots: 1, commands: [], ownerWorkstation: true },
    { id: 'plain-b', enabled: true, slots: 1, commands: [] },
  ],
  agents: [{ id: 'analyst', commands: ['count-words', 'idle-words'] }],
};
const store = new HostRegistryStore(pool);
let candidate: unknown = registry;

function app(): express.Express {
  const a = express();
  a.use(express.json());
  a.use('/api/board', boardRouter({ owner: 'owner', readRegistryCandidate: () => candidate,
    sessionGate: (_req, _res, next) => next(new HttpError(401, 'Login required')) }));
  a.use(errorHandlerFor(true));
  return a;
}

async function applyRegistry(next: unknown = registry): Promise<string> {
  const preview = await store.preview(next);
  return (await store.apply(next, preview.baseRevision, preview.revision)).revision;
}

async function hostCredential(machine: string, ownerWorkstation: boolean): Promise<string> {
  const token = 'sbn_' + randomBytes(32).toString('base64url');
  await pool.query('INSERT INTO node_credentials (id, machine_id, token_hash, scopes) VALUES ($1,$2,$3,$4::jsonb)',
    ['cred-' + machine, machine, sha256Hex(token), JSON.stringify({ ownerWorkstation })]);
  return token;
}

const count = async (sql: string): Promise<number> => (await pool.query(sql)).rowCount ?? 0;

beforeEach(async () => {
  await truncateAll();
  await pool.query(`TRUNCATE node_agent_tokens, node_write_locks, node_attempt_events, node_decisions, node_attempts,
    node_jobs, node_host_probes, node_credentials, hc_enroll, hc_tokens CASCADE`);
  await pool.query('UPDATE hc_registry_head SET revision = NULL');
  await pool.query('DELETE FROM hc_registry_snapshots');
  candidate = registry;
  await importOrg({
    version: 'owner-node-test', company: 'Example', ceo: 'owner',
    agents: { owner: { runtime: 'human', role: 'Owner', channels: ['*'] },
      analyst: { runtime: 'claude-code', role: 'Analyst', team: 'research', reports_to: 'owner' } },
    teams: { research: { name: 'Research', lead: 'analyst' } }, channels: {},
  });
  await pool.query("INSERT INTO boards(slug,name) VALUES('exo','Exo') ON CONFLICT DO NOTHING");
  await pool.query(`INSERT INTO cards(id,board_slug,title,status,assignee,created_by,work_type) VALUES
    ('${CARD}','exo','Node fixture','ready','analyst','owner','research'),
    ('${OTHER_CARD}','exo','Other fixture','ready','analyst','owner','research'),
    ('${UNASSIGNED}','exo','Unassigned fixture','ready',NULL,'owner','research')`);
});
afterAll(() => pool.end());

describe('owner node command over board HTTPS', () => {
  it('enqueues for the card persona on one machine, idempotently by request key', async () => {
    await applyRegistry();
    const token = (await createToken('owner', 'owner fixture')).token;
    const post = (card: string, body: object) => request(app()).post(`/api/board/cards/${card}/node-commands`)
      .set('Authorization', 'Bearer ' + token).send(body);
    const body = { command: 'count-words', requestKey: 'key-1', targetMachine: 'worker-a', payload: { text: 'one two three' } };
    const first = await post(CARD, body).expect(201);
    expect(first.body).toMatchObject({ state: 'queued', type: 'command', subtype: 'count-words', persona: 'analyst',
      cardId: CARD, targetMachine: 'worker-a', idempotencyKey: 'key-1' });
    expect(first.headers['cache-control']).toBe('no-store');
    const again = await post(CARD, body).expect(201);
    expect(again.body.id).toBe(first.body.id);
    await post(CARD, { ...body, payload: { text: 'different' } }).expect(409);
    await post(OTHER_CARD, body).expect(409);
    const rows = (await pool.query('SELECT card_id, target_machine, source_kind, payload FROM node_jobs')).rows;
    // Persona authorizes the enqueue above. The command payload must match its declared input schema.
    expect(rows).toEqual([{ card_id: CARD, target_machine: 'worker-a', source_kind: 'owner',
      payload: body.payload }]);
  });

  it('keeps the persona grant and disabled-command checks', async () => {
    await applyRegistry();
    const token = (await createToken('owner', 'owner fixture')).token;
    const post = (card: string, command: string) => request(app()).post(`/api/board/cards/${card}/node-commands`)
      .set('Authorization', 'Bearer ' + token).send({ command, requestKey: 'k-' + command, targetMachine: 'worker-a' });
    expect((await post(CARD, 'other-words').expect(403)).body.error.message).toMatch(/not granted command/);
    expect((await post(CARD, 'idle-words').expect(403)).body.error.message).toMatch(/disabled/);
    await post(CARD, 'missing-command').expect(400);
    await post(UNASSIGNED, 'count-words').expect(409);
    await post('t_99999999', 'count-words').expect(404);
    expect(await count('SELECT 1 FROM node_jobs')).toBe(0);
  });

  it('returns an item result and attempts only through the card that owns it', async () => {
    await applyRegistry();
    const token = (await createToken('owner', 'owner fixture')).token;
    const queued = await request(app()).post(`/api/board/cards/${CARD}/node-commands`).set('Authorization', 'Bearer ' + token)
      .send({ command: 'count-words', requestKey: 'k-result', targetMachine: 'worker-a', payload: { text: 'a b' } }).expect(201);
    const queue = new NodeQueueService(pool);
    const leased = await queue.pollNext('worker-a', registry, { acceptedTypes: ['command'] });
    expect(leased?.id).toBe(queued.body.id);
    await queue.finish(leased!.lease.attemptId, 'worker-a', leased!.lease.generation, 'succeeded', { count: 2 });
    const get = (card: string) => request(app()).get(`/api/board/cards/${card}/node-items/${queued.body.id}`)
      .set('Authorization', 'Bearer ' + token);
    const result = await get(CARD).expect(200);
    expect(result.body).toMatchObject({ item: { id: queued.body.id, cardId: CARD, state: 'succeeded' }, result: { count: 2 } });
    expect(result.body.attempts).toEqual([expect.objectContaining({ generation: 1, machineId: 'worker-a', state: 'succeeded', result: { count: 2 } })]);
    expect((await get(OTHER_CARD).expect(404)).body.error.message).toBe('Node item not found');
    await request(app()).get(`/api/board/cards/${CARD}/node-items/nj_doesnotexist`).set('Authorization', 'Bearer ' + token).expect(404);
  });
});

describe('owner registry and enrollment over board HTTPS', () => {
  it('previews and applies the server-side registry with the compare-and-swap contract', async () => {
    const token = (await createToken('owner', 'owner fixture')).token;
    const post = (path: string, body?: object) => request(app()).post('/api/board' + path).set('Authorization', 'Bearer ' + token).send(body ?? {});
    const preview = await post('/node-registry/preview').expect(200);
    expect(preview.body).toMatchObject({ baseRevision: null, revision: expect.stringMatching(/^[a-f0-9]{64}$/) });
    expect(await store.active()).toBeNull();
    await post('/node-registry/apply', { baseRevision: 'a'.repeat(64), revision: preview.body.revision }).expect(409);
    await post('/node-registry/apply', { baseRevision: null, revision: 'b'.repeat(64) }).expect(409);
    await post('/node-registry/apply', { baseRevision: null }).expect(400);
    expect((await post('/node-registry/apply', { baseRevision: null, revision: preview.body.revision }).expect(200)).body)
      .toEqual({ revision: preview.body.revision });
    expect((await store.active())?.revision).toBe(preview.body.revision);
    candidate = { commands: [] };
    await post('/node-registry/preview').expect(400);
  });

  it('issues a one-use enrollment code for a registered machine', async () => {
    await applyRegistry();
    const token = (await createToken('owner', 'owner fixture')).token;
    const issued = await request(app()).post('/api/board/node-enrollment').set('Authorization', 'Bearer ' + token)
      .send({ machine: 'worker-a' }).expect(200);
    expect(issued.headers['cache-control']).toBe('no-store');
    const service = new HostService(pool, registry);
    const enrolled = await service.enroll(issued.body.code);
    expect(enrolled.machine).toBe('worker-a');
    await expect(service.enroll(issued.body.code)).rejects.toMatchObject({ status: 401 });
    await request(app()).post('/api/board/node-enrollment').set('Authorization', 'Bearer ' + token)
      .send({ machine: 'unknown-machine' }).expect(403);
  });
});

describe('owner node routes refuse every other identity', () => {
  const routes: [string, string, object][] = [
    ['post', `/cards/${CARD}/node-commands`, { command: 'count-words', requestKey: 'deny', targetMachine: 'worker-a' }],
    ['get', `/cards/${CARD}/node-items/nj_00000000000000000000`, {}],
    ['post', '/node-registry/preview', {}],
    ['post', '/node-registry/apply', { baseRevision: null, revision: 'c'.repeat(64) }],
    ['post', '/node-enrollment', { machine: 'worker-a' }],
    ['post', `/cards/${CARD}/execution-decision`, { decision: 'approved', head: 'a'.repeat(40) }],
  ];
  const send = (method: string, path: string, body: object, auth?: string) => {
    const req = method === 'get' ? request(app()).get('/api/board' + path) : request(app()).post('/api/board' + path).send(body);
    return auth ? req.set('Authorization', 'Bearer ' + auth) : req;
  };

  it('refuses anonymous, non-owner board, persona and plain host tokens before any change', async () => {
    const revision = await applyRegistry();
    const memberToken = (await createToken('analyst', 'member fixture')).token;
    // A live persona token: a running attempt on an enrolled machine, as the worker would mint it.
    const plainHost = await hostCredential('plain-b', false);
    const queue = new NodeQueueService(pool);
    const job = await queue.enqueueItem({ kind: 'owner', id: 'owner' }, { type: 'command', subtype: 'count-words',
      idempotencyKey: 'agent-fixture', cardId: CARD, persona: 'analyst', payload: { text: 'x' } }, registry);
    await hostCredential('worker-a', false);
    const lease = await queue.pollNext('worker-a', registry);
    expect(lease?.id).toBe(job.id);
    const persona = await mintAgentToken(pool, { attemptId: lease!.lease.attemptId, persona: 'analyst', hostId: 'worker-a',
      scopes: { board: ['*'], commands: ['count-words'] }, deadlineAt: lease!.lease.deadlineAt });
    const jobsBefore = await count('SELECT 1 FROM node_jobs');
    for (const [method, path, body] of routes) {
      await send(method, path, body).expect(401);
      await send(method, path, body, memberToken).expect(403);
      await send(method, path, body, persona.token).expect(403);
      await send(method, path, body, plainHost).expect(403);
    }
    expect(await count('SELECT 1 FROM node_jobs')).toBe(jobsBefore);
    expect(await count('SELECT 1 FROM hc_enroll')).toBe(0);
    expect((await store.active())?.revision).toBe(revision);
  });

  it('accepts an owner workstation machine credential', async () => {
    await applyRegistry();
    const desk = await hostCredential('desk-a', false); // ownerWorkstation comes from the registry entry
    await send('post', '/node-registry/preview', {}, desk).expect(200);
    await send('post', `/cards/${CARD}/node-commands`,
      { command: 'count-words', requestKey: 'desk', targetMachine: 'worker-a', payload: { text: 'x' } }, desk).expect(201);
  });
});

describe('command-only polling', () => {
  async function queueBoth(): Promise<{ ticketId: string; commandId: string }> {
    const queue = new NodeQueueService(pool);
    // The ticket is older, so an unfiltered poll would take it first.
    const ticket = await queue.enqueueItem({ kind: 'owner', id: 'owner' },
      { type: 'ticket', subtype: 'vault-read', idempotencyKey: 'ticket-1', cardId: OTHER_CARD, payload: {} }, registry);
    const command = await queue.enqueueItem({ kind: 'owner', id: 'owner' },
      { type: 'command', subtype: 'count-words', idempotencyKey: 'command-1', cardId: CARD, payload: { text: 'a b c' } }, registry);
    return { ticketId: ticket.id, commandId: command.id };
  }

  it('reserves only accepted types and leaves ticket jobs untouched', async () => {
    const { ticketId, commandId } = await queueBoth();
    const queue = new NodeQueueService(pool);
    const leased = await queue.pollNext('worker-a', registry, { acceptedTypes: ['command'] });
    expect(leased?.id).toBe(commandId);
    expect(await queue.pollNext('worker-a', registry, { acceptedTypes: ['command'] })).toBeNull();
    const ticket = (await pool.query('SELECT state FROM node_jobs WHERE id=$1', [ticketId])).rows[0];
    expect(ticket.state).toBe('queued');
    expect(await count(`SELECT 1 FROM node_attempts WHERE item_id='${ticketId}'`)).toBe(0);
    await expect(queue.pollNext('worker-a', registry, { acceptedTypes: [] })).rejects.toMatchObject({ status: 400 });
    // Existing callers without the filter keep their behaviour.
    expect((await queue.pollNext('worker-a', registry))?.id).toBe(ticketId);
  });

  it('applies the filter on the HTTP poll and validates it strictly', async () => {
    await applyRegistry();
    const { ticketId, commandId } = await queueBoth();
    const code = (await new HostService(pool, registry).issueCode('worker-a')).code;
    const { token } = await new HostService(pool, registry).enroll(code);
    const a = express();
    a.use(express.json());
    for (const r of nodeRoutes({ vaultRoot: tmpdir(), sessionGate: (_q, _s, next) => next(new HttpError(401, 'Login required')) } as never)) {
      a.use(r.path, r.router);
    }
    a.use(errorHandlerFor(true));
    const poll = (body: object) => request(a).post('/api/nodes/poll').set('Authorization', 'Bearer ' + token).send(body);
    await poll({ protocol: 'v1', acceptedTypes: [] }).expect(400);
    await poll({ protocol: 'v1', acceptedTypes: 'command' }).expect(400);
    const item = (await poll({ acceptedTypes: ['command'] }).expect(200)).body.item;
    expect(item.id).toBe(commandId);
    expect((await poll({ protocol: 'v1', acceptedTypes: ['command'] }).expect(200)).body.item).toBeNull();
    expect((await pool.query('SELECT state FROM node_jobs WHERE id=$1', [ticketId])).rows[0].state).toBe('queued');
    // Heartbeat and finish run inside the registry transaction's client, not a second connection.
    const attempt = `/api/nodes/attempts/${item.lease.attemptId}`;
    await request(a).post(attempt + '/heartbeat').set('Authorization', 'Bearer ' + token).send({ generation: 1 }).expect(200);
    await request(a).post(attempt + '/finish').set('Authorization', 'Bearer ' + token)
      .send({ generation: 1, outcome: 'succeeded', result: { count: 3 } }).expect(200);
    await request(a).post(attempt + '/finish').set('Authorization', 'Bearer ' + token)
      .send({ generation: 2, outcome: 'succeeded', result: { count: 3 } }).expect(409);
    expect((await pool.query('SELECT state FROM node_jobs WHERE id=$1', [commandId])).rows[0].state).toBe('succeeded');
  });
});

describe('host worker cycle', () => {
  const temp: string[] = [];
  afterAll(() => { for (const dir of temp) rmSync(dir, { recursive: true, force: true }); });

  it('drives core command polling with readiness-only probes and keeps legacy and ticket loops', async () => {
    const home = mkdtempSync(join(tmpdir(), 'worker-cycle-'));
    temp.push(home);
    mkdirSync(join(home, '.secondbrain', 'node'), { recursive: true, mode: 0o700 });
    const secretFile = join(home, 'example.env');
    writeFileSync(secretFile, 'EXAMPLE_KEY=fixture-secret-value\n', { mode: 0o600 });
    writeFileSync(join(home, '.secondbrain', 'node', 'credentials.json'),
      JSON.stringify({ 'example-key': { kind: 'env-file', path: secretFile, key: 'EXAMPLE_KEY' } }), { mode: 0o600 });
    const local: HostRegistry = { ...registry, machines: [{ ...registry.machines[0]!, credentialRefs: ['example-key'] }] };
    expect(coreNodeOptions('/vault', 'not-listed', home, () => local)).toBeUndefined();
    const core = coreNodeOptions('/vault', 'worker-a', home, () => local)!;
    expect(core.acceptedTypes).toEqual(CORE_ACCEPTED_TYPES);

    const calls: { path: string; body: string }[] = [];
    const send: typeof fetch = async (input, init) => {
      const path = new URL(String(input)).pathname;
      calls.push({ path, body: String(init?.body ?? '') });
      if (path === '/api/host-pilot/poll') return Response.json({ lease: null });
      if (path === '/api/nodes/poll') return Response.json({ item: {
        protocolVersion: 1, id: 'nj_fixture', type: 'command', subtype: 'count-words', schemaVersion: 1, idempotencyKey: 'k',
        source: { kind: 'owner', actor: 'owner', host: null }, cardId: CARD, target: { mode: 'machine', machineId: 'worker-a' },
        requirements: {}, effectClass: 'read_only', payload: { text: 'one two three four' }, artifacts: [],
        lease: { attemptId: 'att_fixture', generation: 1, registryRevision: 'r', deadlineAt: new Date(Date.now() + 60_000).toISOString(), heartbeatIntervalMs: 30_000 },
      } });
      if (path === '/api/nodes/attempts/att_fixture/finish') return Response.json({ ok: true });
      if (path === '/api/host-pilot/tickets/poll') return Response.json({ lease: null });
      return new Response('unexpected', { status: 500 });
    };
    const tickets = { vaultRoot: home, launcher: () => Promise.reject(new Error('not used')) };
    expect(await runWorkerCycle('http://127.0.0.1:1', 'fixture-token', { core, tickets, send })).toBe(true);
    expect(calls.map(c => c.path)).toEqual(['/api/host-pilot/poll', '/api/nodes/poll', '/api/nodes/attempts/att_fixture/finish', '/api/host-pilot/tickets/poll']);
    const poll = JSON.parse(calls[1]!.body);
    expect(poll).toMatchObject({ protocol: 'v1', acceptedTypes: ['command'], probes: { credentials: { 'example-key': 'ready' } } });
    expect(calls.map(c => c.body).join('\n')).not.toContain('fixture-secret-value');
    expect(JSON.parse(calls[2]!.body)).toEqual({ generation: 1, outcome: 'succeeded', failurePhase: null, result: { count: 4 } });
  });

  it('logs a failed core poll and keeps the legacy loop; stops on a rejected credential', async () => {
    const logs: string[] = [];
    const paths: string[] = [];
    const reply = (status: number) => async (input: RequestInfo | URL) => {
      const path = new URL(String(input)).pathname;
      paths.push(path);
      return path === '/api/nodes/poll' ? new Response('{}', { status }) : Response.json({ lease: null });
    };
    const core = { machineId: 'worker-a', registry, includeProbes: false, acceptedTypes: CORE_ACCEPTED_TYPES };
    expect(await runWorkerCycle('http://127.0.0.1:1', 't', { core, send: reply(503) as typeof fetch, log: l => logs.push(l) })).toBe(false);
    expect(logs).toEqual(['Core node poll failed: Node worker /api/nodes/poll returned HTTP 503']);
    expect(paths).toEqual(['/api/host-pilot/poll', '/api/nodes/poll']);
    await expect(runWorkerCycle('http://127.0.0.1:1', 't', { core, send: reply(401) as typeof fetch, log: l => logs.push(l) }))
      .rejects.toThrow(/401/);
    const drained = new AbortController();
    drained.abort();
    paths.length = 0;
    await runWorkerCycle('http://127.0.0.1:1', 't', { core, send: reply(200) as typeof fetch, signal: drained.signal });
    expect(paths).toEqual(['/api/host-pilot/poll']);
  });
});

describe('cli-board owner node verbs over HTTPS', () => {
  const env = { BOARD_URL: 'https://example.test', BOARD_TOKEN: 'owner-fixture' };
  function fake(reply: unknown, status = 200) {
    const calls: { method: string; url: string; body: unknown }[] = [];
    const fetchFn: typeof fetch = async (input, init) => {
      calls.push({ method: String(init?.method), url: String(input), body: init?.body ? JSON.parse(String(init.body)) : undefined });
      return new Response(JSON.stringify(reply), { status });
    };
    return { calls, fetchFn };
  }

  it('sends node-command, node-result and registry verbs to the owner routes', async () => {
    const out: string[] = [];
    const q = fake({ id: 'nj_x', state: 'queued', subtype: 'count-words', persona: 'analyst', targetMachine: 'worker-a', cardId: CARD, idempotencyKey: 'k1' });
    expect(await remoteMain(['node-command', CARD, 'count-words', 'k1', '--host', 'worker-a', '--text', 'hello there', '--json'], s => out.push(s), env, q.fetchFn)).toBe(0);
    expect(q.calls).toEqual([{ method: 'POST', url: `https://example.test/api/board/cards/${CARD}/node-commands`,
      body: { command: 'count-words', requestKey: 'k1', targetMachine: 'worker-a', payload: { text: 'hello there' } } }]);
    await expect(remoteMain(['node-command', CARD, 'count-words', 'k1', '--text', 'x'], s => out.push(s), env, q.fetchFn)).rejects.toThrow(/--host/);
    const r = fake({ item: { id: 'nj_x', cardId: CARD, type: 'command', subtype: 'count-words', state: 'succeeded', targetMachine: 'worker-a' }, result: { count: 2 }, attempts: [] });
    expect(await remoteMain(['node-result', CARD, 'nj_x'], s => out.push(s), env, r.fetchFn)).toBe(0);
    expect(r.calls[0]).toMatchObject({ method: 'GET', url: `https://example.test/api/board/cards/${CARD}/node-items/nj_x` });
    const rev = 'd'.repeat(64);
    const p = fake({ baseRevision: null, revision: rev, changes: [] });
    expect(await remoteMain(['node-registry-preview'], s => out.push(s), env, p.fetchFn)).toBe(0);
    expect(out.at(-1)).toContain(`node-registry-apply null ${rev}`);
    const a = fake({ revision: rev });
    expect(await remoteMain(['node-registry-apply', 'null', rev], s => out.push(s), env, a.fetchFn)).toBe(0);
    expect(a.calls[0]).toMatchObject({ url: 'https://example.test/api/board/node-registry/apply', body: { baseRevision: null, revision: rev } });
    await expect(remoteMain(['node-registry-apply', 'latest', rev], s => out.push(s), env, a.fetchFn)).rejects.toThrow(/node-registry-apply/);
    expect(a.calls).toHaveLength(1);
  });

  it('writes the enrollment code to a new owner-only file and never prints it', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'enroll-cli-'));
    try {
      const file = join(dir, 'worker-a.code');
      const out: string[] = [];
      const e = fake({ machine: 'worker-a', code: 'fixture-enrollment-code' });
      expect(await remoteMain(['node-enrollment', 'worker-a', file], s => out.push(s), env, e.fetchFn)).toBe(0);
      expect(e.calls[0]).toMatchObject({ method: 'POST', url: 'https://example.test/api/board/node-enrollment', body: { machine: 'worker-a' } });
      expect(readFileSync(file, 'utf8')).toBe('fixture-enrollment-code\n');
      expect(statSync(file).mode & 0o777).toBe(0o600);
      expect(out.join('\n')).not.toContain('fixture-enrollment-code');
      // An existing file is refused before any code is issued.
      const again = fake({ machine: 'worker-a', code: 'second-code' });
      await expect(remoteMain(['node-enrollment', 'worker-a', file], s => out.push(s), env, again.fetchFn)).rejects.toThrow(/already exists/);
      expect(again.calls).toHaveLength(0);
      expect(readFileSync(file, 'utf8')).toBe('fixture-enrollment-code\n');
      // A refused request leaves no file behind.
      const denied = join(dir, 'denied.code');
      await expect(remoteMain(['node-enrollment', 'worker-a', denied], s => out.push(s), env,
        fake({ error: { message: 'Only the owner can issue a machine enrollment code' } }, 403).fetchFn)).rejects.toThrow(/403/);
      expect(existsSync(denied)).toBe(false);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
