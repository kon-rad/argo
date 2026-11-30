import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import type { HostRegistry } from '@secondbrain/contracts/hosts';
import { codingEvidence } from '@secondbrain/contracts/tasks';
import { pool } from '../src/db.js';
import { codingPolicy } from '../src/hosts/coding.js';
import { TicketService } from '../src/hosts/tickets.js';
import { runTicketOnce, type CodingRuntime, type TicketLauncher } from '../src/hosts/ticket-worker.js';

afterAll(() => pool.end());
const cleanups: (() => void)[] = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });

/**
 * A worker, the real service on the real database, a temporary upstream repository standing in for GitHub and a
 * mocked publisher. The fetch given to the worker goes straight into the service so receipts keep their semantics.
 */
async function fixture(options: { serverRegistry?: (base: HostRegistry) => HostRegistry } = {}) {
  const temp = realpathSync(mkdtempSync(join(tmpdir(), 'host-coding-worker-')));
  cleanups.push(() => rmSync(temp, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync('/usr/bin/git', args, { cwd: temp, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const local = join(temp, 'checkout'), remote = join(temp, 'upstream.git');
  git('init', '--bare', remote);
  git('init', '-b', 'main', local);
  writeFileSync(join(local, 'sample.txt'), 'original\n');
  git('-C', local, 'add', '--', 'sample.txt');
  git('-C', local, '-c', 'user.name=Example', '-c', 'user.email=example@localhost', 'commit', '-m', 'initial');
  git('-C', local, 'push', remote, 'HEAD:refs/heads/main');
  git('-C', local, 'remote', 'add', 'origin', 'https://github.com/example/project.git');

  const uid = randomUUID().slice(0, 8);
  const agent = 'builder-' + uid, machine = 'worker-' + uid, profile = 'env-' + uid, login = 'ExampleBuilder' + uid.replace(/\W/g, '');
  await pool.query("INSERT INTO boards(slug,name) VALUES('exo','Exo') ON CONFLICT DO NOTHING");
  await pool.query("INSERT INTO org_agents(name,runtime,role,org_version) VALUES($1,'codex','fixture','test')", [agent]);
  const base: HostRegistry = {
    commands: [], environmentProfiles: [{ id: profile, tools: ['git'] }], agents: [{ id: agent, commands: [], githubIdentity: login }],
    repositories: [{ id: 'engine', url: 'github.com/example/project', base: 'main' }],
    machines: [{ id: machine, enabled: true, slots: 2, commands: [], tools: ['git'], runtimes: ['codex'], taskKinds: ['coding'], environments: [profile],
      repositories: [{ repo: 'engine', checkout: local, githubIdentity: login, credentialRef: 'builder', operations: ['read', 'push', 'pull-request'] }] }],
  } as HostRegistry;
  const serverView = options.serverRegistry?.(structuredClone(base)) ?? base;
  const service = new TicketService(pool, serverView);
  const id = 't_' + randomUUID().replace(/-/g, '').slice(0, 12);
  await pool.query("INSERT INTO cards(id,board_slug,title,body,status,assignee,created_by,work_type,repo) VALUES($1,'exo','Update sample','Change sample.txt','ready',$2,$2,'coding','engine')", [id, agent]);
  await new TicketService(pool, base).registerContract(id, {
    version: 1, kind: 'coding', kindVersion: 1, persona: agent, harness: { runtime: 'codex', model: 'example-model' }, capabilities: ['git'],
    workspace: { type: 'git-worktree' }, environment: { profile }, credentialRefs: [], repository: 'engine', vault: { read: [], write: [] }, limits: { minutes: 30 },
  }, 'owner');
  const branch = `bot/${agent}/${id}`;
  const branchHead = async () => { const rows = git('ls-remote', '--heads', remote, branch); return rows ? rows.split('\t')[0]! : null; };

  const sent: string[] = [];
  let failAction: string | null = null;
  const send = (async (url: URL | string, init?: RequestInit) => {
    const action = new URL(String(url)).pathname.split('/').pop()!;
    sent.push(action);
    if (action === failAction) return new Response(null, { status: 500 });
    const body = JSON.parse(String(init?.body ?? '{}'));
    if (action === 'poll') return Response.json({ lease: await service.claim(machine) });
    const outcome: string | object = await (service as unknown as Record<string, (m: string, b: unknown) => Promise<string | object>>)[action]!(machine, body);
    if (outcome === 'fenced' || outcome === 'duplicate') return new Response(null, { status: 409 });
    if (outcome === 'policy-denied') return new Response(null, { status: 412 });
    return typeof outcome === 'object' ? Response.json(outcome) : new Response(null, { status: 204 });
  }) as typeof fetch;

  const prs: { number: number; head: string }[] = [];
  const mocks = {
    preflight: vi.fn(async () => login),
    transfer: vi.fn(async (op: 'fetch' | 'push', dir: string, ref: string) => { git('--git-dir', dir, op, remote, ref); }),
    request: vi.fn(async (head: string) => {
      // The mocked GitHub keeps one pull request per branch, and the pull request follows the branch head, as GitHub does.
      const existing = prs[0];
      if (existing) { existing.head = head; return { number: existing.number, url: `https://github.com/example/project/pull/${existing.number}`, head, author: login }; }
      prs.push({ number: 11, head });
      return { number: 11, url: 'https://github.com/example/project/pull/11', head, author: login };
    }),
  };
  const checkPublication = vi.fn(async () => undefined);
  const coding = (over: Partial<CodingRuntime> = {}): CodingRuntime => ({
    stateRoot: join(temp, 'private'),
    policy: lease => codingPolicy(base, { machine: lease.coding!.machine, persona: lease.coding!.persona, repo: lease.coding!.repo, card: lease.card, attempt: lease.attempt }),
    publisher: async () => ({ ...mocks, branchHead }),
    checkPublication, ...over,
  });
  const launcher = (edit: (workspace: string) => string, over: Partial<{ report: string }> = {}) => vi.fn<TicketLauncher>(async (_lease, workspace) => {
    const report = over.report ?? edit(workspace);
    return { pid: 4242, nativeSession: 'native-' + uid, done: Promise.resolve({ report, summary: 'ignored' }) };
  });
  const write = (text: string) => (workspace: string) => {
    writeFileSync(join(workspace, 'sample.txt'), text);
    return JSON.stringify({ summary: 'Updated the sample', tests: 'Compared the file; it matches' });
  };
  const run = (launch: TicketLauncher, extra: Record<string, unknown> = {}) =>
    runTicketOnce('http://127.0.0.1:1', 'token', { vaultRoot: temp, launcher: launch, send, host: 'unit-host', heartbeatMs: 20, probe: async () => true, coding: coding(), ...extra });
  const attempts = async () => (await pool.query('SELECT * FROM hc_ticket_attempts WHERE card_id=$1 ORDER BY generation', [id])).rows;
  const card = async () => (await pool.query('SELECT status,block_kind,block_reason,result FROM cards WHERE id=$1', [id])).rows[0];
  return { temp, git, local, remote, agent, id, login, branch, branchHead, service, run, launcher, write, mocks, coding, checkPublication, attempts, card, sent, prs,
    failNext: (action: string | null) => { failAction = action; } };
}

describe('coding ticket on the host worker', () => {
  it('builds in a sandboxed worktree, publishes through the coordinator and hands the card to review at the exact head', async () => {
    const f = await fixture();
    const launch = f.launcher(f.write('edited\n'));
    expect(await f.run(launch)).toBe(true);
    const lease = launch.mock.calls[0]![0];
    // The runtime is given the lease and a worktree, not the publisher, a token or the approved checkout.
    expect(JSON.stringify(lease)).not.toMatch(/token|password|secret|authorization/i);
    expect(launch.mock.calls[0]![1]).not.toBe(f.local);
    expect(launch.mock.calls[0]![1]).toContain('private');
    expect(f.sent.filter(action => action !== 'heartbeat').slice(0, 5)).toEqual(['poll', 'prepared', 'authorize', 'start', 'authorize']);
    const [row] = await f.attempts();
    const evidence = codingEvidence.parse(JSON.parse(row.artifact_text));
    expect(row).toMatchObject({ state: 'succeeded', native_session: expect.stringMatching(/^native-/), pid: 4242, reported_host: 'unit-host' });
    expect(evidence).toMatchObject({ card: f.id, attempt: lease.attempt, author: f.login, branch: f.branch, number: 11 });
    expect(evidence.head).toBe(await f.branchHead());
    expect(f.git('--git-dir', f.remote, 'show', `${evidence.head}:sample.txt`)).toBe('edited');
    expect(f.git('-C', f.local, 'show', 'HEAD:sample.txt')).toBe('original');
    // Review, not done; and the scanner saw the exact head before any push.
    expect(await f.card()).toMatchObject({ status: 'review' });
    expect(f.checkPublication).toHaveBeenCalledWith(expect.any(String), evidence.head, expect.stringContaining('Revision ' + evidence.head));
    expect(await f.run(launch)).toBe(false);
  });

  it('stops before coding when the GitHub account is not the builder the policy names', async () => {
    const f = await fixture();
    f.mocks.preflight.mockRejectedValue(new Error('GitHub credential identity differs from builder grant'));
    const launch = f.launcher(f.write('x\n'));
    await f.run(launch);
    expect(launch).not.toHaveBeenCalled();
    expect(await f.branchHead()).toBeNull();
    expect((await f.attempts())[0]).toMatchObject({ state: 'failed', failure_phase: 'preparation', pid: null });
    expect((await f.attempts())[0].result.reason).toMatch(/identity, credential or repository preflight/);
    expect(await f.card()).toMatchObject({ status: 'blocked' });
  });

  it('stops before coding when the host registry no longer matches the lease', async () => {
    const f = await fixture();
    const launch = f.launcher(f.write('x\n'));
    const changed = f.coding({ policy: lease => ({ ...codingPolicy({
      commands: [], agents: [{ id: f.agent, commands: [], githubIdentity: 'ADifferentAccount' }], repositories: [{ id: 'engine', url: 'github.com/example/project', base: 'main' }],
      machines: [{ id: lease.coding!.machine, enabled: true, slots: 1, commands: [], repositories: [{ repo: 'engine', checkout: f.local, githubIdentity: 'ADifferentAccount', credentialRef: 'builder', operations: ['read', 'push', 'pull-request'] }] }],
    } as HostRegistry, { machine: lease.coding!.machine, persona: f.agent, repo: 'engine', card: lease.card, attempt: lease.attempt }) }) });
    await f.run(launch, { coding: changed });
    expect(launch).not.toHaveBeenCalled();
    expect((await f.attempts())[0].result.reason).toMatch(/differs from the lease/);
    expect(f.sent).not.toContain('start');
  });

  it('stops before coding when the server revoked the grant after the claim', async () => {
    let revoked = false;
    const f = await fixture({ serverRegistry: base => base });
    const launch = f.launcher(f.write('x\n'));
    // The registry the server reads now no longer grants push. Simulate by swapping the service the worker talks to.
    const real = f.service;
    const deny = vi.spyOn(real, 'authorize').mockImplementation(async () => { revoked = true; return 'policy-denied'; });
    await f.run(launch);
    deny.mockRestore();
    expect(revoked).toBe(true);
    expect(launch).not.toHaveBeenCalled();
    expect(f.mocks.transfer).not.toHaveBeenCalled();
    expect((await f.attempts())[0].result.reason).toMatch(/authority changed before coding/i);
  });

  it('never pushes when the start receipt is lost after the launch', async () => {
    const f = await fixture();
    f.failNext('start');
    const launch = f.launcher(f.write('edited\n'));
    await f.run(launch);
    expect(launch).toHaveBeenCalledTimes(1);
    expect(f.mocks.transfer.mock.calls.map(([op]) => op)).toEqual(['fetch']);
    expect(f.mocks.request).not.toHaveBeenCalled();
    expect(await f.branchHead()).toBeNull();
    // The server never saw a running attempt, so it can only expire and requeue; it cannot hold a pull request.
    expect((await f.attempts())[0].state).toBe('preparing');
    expect(f.sent).not.toContain('finish');
  });

  it('reconciles a lost push response from the stored commit and opens one pull request', async () => {
    const f = await fixture();
    let lost = true;
    f.mocks.transfer.mockImplementation(async (op, dir, ref) => {
      f.git('--git-dir', dir, op, f.remote, ref);
      if (op === 'push' && lost) { lost = false; throw new Error('transport lost after push'); }
    });
    const launch = f.launcher(f.write('edited\n'));
    await f.run(launch);
    expect(launch).toHaveBeenCalledTimes(1);
    expect(f.mocks.transfer.mock.calls.filter(([op]) => op === 'push')).toHaveLength(1);
    expect(f.prs).toHaveLength(1);
    expect(await f.card()).toMatchObject({ status: 'review' });
  });

  it('retries an existing pull request without opening a duplicate when the response was lost once', async () => {
    const f = await fixture();
    const original = f.mocks.request.getMockImplementation()!;
    let calls = 0;
    f.mocks.request.mockImplementation(async head => {
      const pr = await original(head, '', '');
      calls += 1;
      if (calls === 1) throw new Error('response lost after the pull request was opened');
      return pr;
    });
    const launch = f.launcher(f.write('edited\n'));
    await f.run(launch);
    expect(f.prs).toHaveLength(1);
    expect(calls).toBe(2);
    expect(await f.card()).toMatchObject({ status: 'review' });
    expect(codingEvidence.parse(JSON.parse((await f.attempts())[0].artifact_text)).number).toBe(11);
  });

  it('reports unknown, not failure, when publication cannot be reconciled', async () => {
    const f = await fixture();
    f.mocks.request.mockRejectedValue(new Error('GitHub unreachable'));
    await f.run(f.launcher(f.write('edited\n')));
    expect((await f.attempts())[0]).toMatchObject({ state: 'unknown' });
    expect(await f.card()).toMatchObject({ status: 'blocked', block_kind: 'needs-owner' });
    // The branch holds the commit, so a later attempt is refused until the owner reconciles it.
    expect(await f.branchHead()).not.toBeNull();
  });

  it('rejects runtime output that is not the two bounded fields, before anything is committed or pushed', async () => {
    for (const report of ['no json here', JSON.stringify({ summary: 'ok', tests: 'ok', extra: 'x' }), JSON.stringify({ summary: '', tests: 'ok' })]) {
      const f = await fixture();
      const launch = f.launcher(f.write('edited\n'), { report });
      await f.run(launch);
      expect(await f.branchHead()).toBeNull();
      expect((await f.attempts())[0]).toMatchObject({ state: 'failed' });
      expect(f.mocks.request).not.toHaveBeenCalled();
    }
  });

  it('refuses a scanner rejection and leaves no branch behind', async () => {
    const f = await fixture();
    f.checkPublication.mockRejectedValue(new Error('Required publication scanner unavailable or rejected the change'));
    await f.run(f.launcher(f.write('edited\n')));
    expect(await f.branchHead()).toBeNull();
    expect((await f.attempts())[0]).toMatchObject({ state: 'failed' });
  });

  it('runs an independent rejection and a correction round to a second review, with one pull request', async () => {
    const f = await fixture();
    await f.run(f.launcher(f.write('first\n')));
    const first = codingEvidence.parse(JSON.parse((await f.attempts())[0].artifact_text));
    expect(await f.card()).toMatchObject({ status: 'review' });
    await f.service.decide(f.id, { decision: 'rejected', head: first.head, note: 'Use a second line as well.' }, 'owner');
    const launch = f.launcher(workspace => {
      writeFileSync(join(workspace, 'sample.txt'), 'first\nsecond\n');
      return JSON.stringify({ summary: 'Added a second line', tests: 'Compared the file again' });
    });
    await f.run(launch);
    const lease = launch.mock.calls[0]![0];
    expect(lease).toMatchObject({ priorHead: first.head, round: 1, feedback: 'Use a second line as well.' });
    const second = codingEvidence.parse(JSON.parse((await f.attempts())[1].artifact_text));
    expect(second.head).not.toBe(first.head);
    expect(f.git('--git-dir', f.remote, 'rev-parse', second.head + '^')).toBe(first.head);
    expect(second.number).toBe(first.number);
    expect(f.prs).toHaveLength(1);
    expect(await f.card()).toMatchObject({ status: 'review' });
    // Approval is the owner's, on the new head.
    await f.service.decide(f.id, { decision: 'approved', head: second.head, mergeReceipt: { url: 'https://github.com/example/project/pull/11' } }, 'owner');
    expect(await f.card()).toMatchObject({ status: 'done' });
  });
});
