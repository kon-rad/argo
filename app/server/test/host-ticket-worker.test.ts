import { createHash, randomUUID } from 'node:crypto';
import { access, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeEach, expect, it } from 'vitest';
import type { HostRegistry } from '@secondbrain/contracts/hosts';
import { pool } from '../src/db.js';
import { TicketService } from '../src/hosts/tickets.js';
import { childProbe, runTicketOnce, type TicketLauncher } from '../src/hosts/ticket-worker.js';

afterAll(() => pool.end());

let vault: string;
let seenWorkspace = '';
beforeEach(async () => {
  vault = await mkdtemp(join(tmpdir(), 'sb-worker-vault-'));
  await mkdir(join(vault, 'Areas/example'), { recursive: true });
  await mkdir(join(vault, 'Areas/other'), { recursive: true });
  await writeFile(join(vault, 'Areas/example/note.md'), 'the granted note');
  await writeFile(join(vault, 'Areas/other/secret.md'), 'not granted');
});

async function fixture(contractOver: Record<string, unknown> = {}) {
  const uid = randomUUID().slice(0, 8);
  const agent = 'analyst-' + uid, machine = 'worker-' + uid, profile = 'env-' + uid;
  await pool.query("INSERT INTO boards(slug,name) VALUES('exo','Exo') ON CONFLICT DO NOTHING");
  await pool.query("INSERT INTO org_agents(name,runtime,role,org_version) VALUES($1,'codex','fixture','test')", [agent]);
  const registry = {
    commands: [], environmentProfiles: [{ id: profile, tools: ['sh'] }],
    machines: [{ id: machine, enabled: true, slots: 1, commands: [], tools: ['sh'], runtimes: ['codex'], taskKinds: ['research'], environments: [profile] }],
  } as HostRegistry;
  const service = new TicketService(pool, registry);
  const id = 't_' + randomUUID().replace(/-/g, '').slice(0, 12);
  await pool.query("INSERT INTO cards(id,board_slug,title,status,assignee,created_by,work_type) VALUES($1,'exo','Research','ready',$2,$2,'research')", [id, agent]);
  await service.registerContract(id, {
    version: 1, kind: 'research', kindVersion: 1, persona: agent, harness: { runtime: 'codex' }, capabilities: ['sh'],
    workspace: { type: 'temp-readonly' }, environment: { profile }, credentialRefs: [], vault: { read: ['Areas/example'], write: [] },
    limits: { minutes: 30 }, ...contractOver,
  }, 'owner');
  // The worker speaks HTTP; route its fetch straight into the service so the receipts keep their real semantics.
  const send = (async (url: URL | string, init?: RequestInit) => {
    const action = new URL(String(url)).pathname.split('/').pop()!;
    const body = JSON.parse(String(init?.body ?? '{}'));
    if (action === 'poll') return Response.json({ lease: await service.claim(machine) });
    const outcome: string | object = await (service as unknown as Record<string, (m: string, b: unknown) => Promise<string | object>>)[action]!(machine, body);
    if (outcome === 'fenced' || outcome === 'duplicate') return new Response(null, { status: 409 });
    if (outcome === 'policy-denied') return new Response(null, { status: 412 });
    return typeof outcome === 'object' ? Response.json(outcome) : new Response(null, { status: 204 });
  }) as typeof fetch;
  const attempt = async () => (await pool.query('SELECT * FROM hc_ticket_attempts WHERE card_id=$1 ORDER BY generation DESC', [id])).rows[0];
  const card = async () => (await pool.query('SELECT status,result,block_kind FROM cards WHERE id=$1', [id])).rows[0];
  return { id, service, send, attempt, card };
}

const run = (send: typeof fetch, launcher: TicketLauncher, extra: Record<string, unknown> = {}) =>
  runTicketOnce('http://127.0.0.1:1', 'token', { vaultRoot: vault, launcher, send, host: 'unit-host', heartbeatMs: 20, ...extra });

it('delivers a research artifact from a read-only copy of the granted notes only', async () => {
  const f = await fixture();
  const launcher: TicketLauncher = async (lease, workspace) => {
    seenWorkspace = workspace;
    expect(await readFile(join(workspace, 'Areas/example/note.md'), 'utf8')).toBe('the granted note');
    await expect(access(join(workspace, 'Areas/other'))).rejects.toThrow();
    // The workspace cannot be written, so the run cannot change even its own copy of the notes.
    await expect(writeFile(join(workspace, 'Areas/example/note.md'), 'edited')).rejects.toThrow();
    await expect(writeFile(join(workspace, 'new.md'), 'x')).rejects.toThrow();
    return { pid: 777, nativeSession: 'thread-xyz', done: Promise.resolve({ report: `Read: ${lease.title}\n`, summary: 'Research report ready' }) };
  };
  expect(await run(f.send, launcher)).toBe(true);
  expect(await f.attempt()).toMatchObject({ state: 'succeeded', pid: 777, native_session: 'thread-xyz', reported_host: 'unit-host', artifact_text: 'Read: Research\n' });
  expect((await f.attempt()).artifact_sha256).toBe(createHash('sha256').update('Read: Research\n').digest('hex'));
  expect((await f.card()).status).toBe('done');
  await expect(access(seenWorkspace)).rejects.toThrow();
  // Nothing was written back to the vault.
  expect(await readFile(join(vault, 'Areas/example/note.md'), 'utf8')).toBe('the granted note');
  expect(await run(f.send, launcher)).toBe(false);
});

it('fails before launch when a symlink hides in the granted root, naming no path', async () => {
  const f = await fixture();
  await symlink(join(vault, 'Areas/other/secret.md'), join(vault, 'Areas/example/escape.md'));
  let launched = false;
  await run(f.send, async () => { launched = true; throw new Error('must not launch'); });
  expect(launched).toBe(false);
  const attempt = await f.attempt();
  expect(attempt).toMatchObject({ state: 'failed', failure_phase: 'preparation', pid: null });
  expect(JSON.stringify(attempt.result)).toContain('symlink');
  expect(JSON.stringify(attempt.result)).not.toContain(vault);
  expect((await f.card()).status).toBe('blocked');
});

it('fails before launch when a capability is missing in the child sandbox', async () => {
  const f = await fixture();
  let launched = false;
  await run(f.send, async () => { launched = true; throw new Error('must not launch'); }, { probe: async (tool: string) => tool !== 'sh' });
  expect(launched).toBe(false);
  expect(await f.attempt()).toMatchObject({ state: 'failed', failure_phase: 'preparation', pid: null });
  expect((await f.attempt()).result.reason).toMatch(/Capability sh is unavailable in the child sandbox/);
});

it('checks capabilities in a real child process with a scrubbed environment', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sb-probe-'));
  expect(await childProbe('sh', dir)).toBe(true);
  expect(await childProbe('definitely-not-installed-' + randomUUID(), dir)).toBe(false);
  expect(await childProbe('sh; echo owned', dir)).toBe(false);
  await rm(dir, { recursive: true });
});

it('fails closed on a credential reference the host cannot resolve, and never carries a value', async () => {
  const f = await fixture({ credentialRefs: ['notes-read'] });
  let launched = false;
  const refused = await run(f.send, async () => { launched = true; throw new Error('no'); }, { hasCredential: async () => false });
  expect(refused).toBe(true);
  expect(launched).toBe(false);
  expect((await f.attempt()).result.reason).toMatch(/Credential reference notes-read is not available/);
  expect(JSON.stringify((await f.attempt()).contract)).not.toMatch(/token|secret|password/i);
});

it('reports a harness crash after launch as unknown and holds the card for the owner', async () => {
  const f = await fixture();
  await run(f.send, async () => ({ pid: 5, nativeSession: 'thread-c', done: Promise.reject(new Error('boom')) }));
  expect(await f.attempt()).toMatchObject({ state: 'unknown', native_session: 'thread-c' });
  expect(await f.card()).toMatchObject({ status: 'blocked', block_kind: 'needs-owner' });
});

it('stops when the owner cancels mid-run and sends nothing late', async () => {
  const f = await fixture();
  let finishSession!: (value: { report: string; summary: string }) => void;
  const launcher: TicketLauncher = async (_lease, _workspace, signal) => {
    signal.addEventListener('abort', () => finishSession({ report: 'too late', summary: 'late' }));
    return { pid: 9, nativeSession: 'thread-k', done: new Promise(resolve => { finishSession = resolve; }) };
  };
  const running = run(f.send, launcher);
  for (let i = 0; i < 100 && (await f.attempt())?.state !== 'running'; i++) await new Promise(resolve => setTimeout(resolve, 20));
  expect(await f.service.cancel(f.id)).toEqual({ cancelled: true });
  await running;
  expect(await f.attempt()).toMatchObject({ state: 'cancelled', artifact_text: null, late_receipts: 0 });
  expect((await f.card()).status).toBe('blocked');
});
