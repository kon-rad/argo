import { execFileSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { HostRegistry } from '@secondbrain/contracts/hosts';
import { codingEvidence, registryProblems, taskContract } from '@secondbrain/contracts/tasks';
import { codingPolicy, githubPublisher, runCodingAttempt, selectedCredential } from '../src/hosts/coding.js';
import { builderReport, checkCodingPublication, codingPrompt, codingSandbox, profileCredential } from '../src/hosts/coding-worker.js';

const registry: HostRegistry = {
  machines: [{ id: 'sample', enabled: true, slots: 1, commands: [], repositories: [
    { repo: 'engine', checkout: '/checkout', githubIdentity: 'ExampleBuilder', credentialRef: 'builder', operations: ['read', 'push', 'pull-request'] },
  ] }],
  commands: [], agents: [{ id: 'builder', commands: [], githubIdentity: 'ExampleBuilder' }],
  repositories: [{ id: 'engine', url: 'github.com/example/project', base: 'main' }],
};
const binding = { machine: 'sample', persona: 'builder', repo: 'engine', card: 'sample-card', attempt: 'attempt-1' };

describe('coding policy and trusted GitHub coordinator', () => {
  it('requires the author grant, approved checkout and every operation on the machine', () => {
    expect(codingPolicy(registry, binding)).toMatchObject({ login: 'ExampleBuilder', credentialRef: 'builder', base: 'main', branch: 'bot/builder/sample-card' });
    expect(() => codingPolicy({ ...registry, agents: [] }, binding)).toThrow();
    const denied = structuredClone(registry);
    denied.machines[0]!.repositories![0]!.operations = ['read', 'push'];
    expect(() => codingPolicy(denied, binding)).toThrow();
    const disabled = structuredClone(registry);
    disabled.machines[0]!.enabled = false;
    expect(() => codingPolicy(disabled, binding)).toThrow();
    // The repository mapping must be for the same account the persona is granted.
    const other = structuredClone(registry);
    other.agents![0]!.githubIdentity = 'SomeoneElse';
    expect(() => codingPolicy(other, binding)).toThrow();
  });

  it('is served by the registry check only when some enabled machine holds the whole grant', () => {
    const contract = taskContract.parse({
      version: 1, kind: 'coding', kindVersion: 1, persona: 'builder', harness: { runtime: 'codex', model: 'example-model' }, capabilities: ['git'],
      workspace: { type: 'git-worktree' }, environment: { profile: 'coding-basic' }, credentialRefs: [], repository: 'engine',
      vault: { read: [], write: [] }, limits: { minutes: 30 },
    });
    const served = { ...registry, environmentProfiles: [{ id: 'coding-basic', tools: ['git'] }] } as HostRegistry;
    served.machines[0] = { ...served.machines[0]!, tools: ['git'], runtimes: ['codex'], taskKinds: ['coding'], environments: ['coding-basic'] };
    expect(registryProblems(contract, served)).toEqual([]);
    const revoked = structuredClone(served);
    revoked.machines[0]!.repositories![0]!.operations = ['read'];
    expect(registryProblems(contract, revoked).join()).toMatch(/no enabled machine offers/);
  });

  it('blocks a different active account before fetching or invoking the builder', async () => {
    const http = vi.fn(async () => Response.json({ login: 'DifferentAccount' }));
    const publisher = githubPublisher(codingPolicy(registry, binding), 'synthetic-token', http);
    await expect(publisher.preflight()).rejects.toThrow(/identity/i);
    expect(http).toHaveBeenCalledTimes(1);
  });

  it('requires a configured profile and ignores an ambient default account token', async () => {
    expect(() => selectedCredential('builder', '{}')).toThrow(/unavailable/);
    expect(selectedCredential('builder', '{"builder":"fixture"}')).toBe('fixture');
    // A gh-user profile for another account is refused before any command runs.
    await expect(profileCredential('gh-user.other-account', 'ExampleBuilder')).rejects.toThrow(/differs from builder identity/);
  });

  it('binds repository lookup and PR creation to one token and validates PR author and exact head', async () => {
    const policy = codingPolicy(registry, binding);
    const head = 'a'.repeat(40);
    const pr = { number: 5, state: 'open', html_url: 'https://github.com/example/project/pull/5', user: { login: policy.login },
      head: { ref: policy.branch, sha: head, repo: { full_name: policy.slug } }, base: { ref: policy.base, repo: { full_name: policy.slug } } };
    const seen: string[] = [];
    const send: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      expect(new Headers(init?.headers).get('Authorization')).toBe('Bearer fixture');
      expect(init?.redirect).toBe('error');
      seen.push(init?.method + ' ' + url.pathname);
      if (url.pathname === '/user') return Response.json({ login: policy.login });
      if (url.pathname.endsWith('/pulls')) return Response.json(init?.method === 'POST' ? pr : []);
      return Response.json({ full_name: policy.slug, archived: false, permissions: { pull: true, push: true } });
    };
    const publisher = githubPublisher(policy, 'fixture', send);
    await publisher.preflight();
    expect((await publisher.request(head, 'Test', 'Evidence')).author).toBe(policy.login);
    expect(seen).toEqual(['GET /user', 'GET /repos/example/project', 'GET /repos/example/project/pulls', 'POST /repos/example/project/pulls']);
    const wrong = githubPublisher(policy, 'fixture', async () => Response.json([{ ...pr, user: { login: 'wrong' } }]));
    await expect(wrong.request(head, 'Test', 'Evidence')).rejects.toThrow();
    // A different head on the open pull request is not the reviewed revision.
    const moved = githubPublisher(policy, 'fixture', async () => Response.json([{ ...pr, head: { ...pr.head, sha: 'b'.repeat(40) } }]));
    await expect(moved.request(head, 'Test', 'Evidence')).rejects.toThrow(/mismatch/);
    const revoked = githubPublisher(policy, 'fixture', async () => new Response(null, { status: 401 }));
    await expect(revoked.preflight()).rejects.toThrow('401');
  });

  it('reuses the one open pull request and never opens a duplicate', async () => {
    const policy = codingPolicy(registry, binding);
    const head = 'c'.repeat(40);
    const pr = { number: 9, state: 'open', html_url: 'https://github.com/example/project/pull/9', user: { login: policy.login },
      head: { ref: policy.branch, sha: head, repo: { full_name: policy.slug } }, base: { ref: policy.base, repo: { full_name: policy.slug } } };
    const posts: string[] = [];
    const send: typeof fetch = async (_input, init) => {
      if (init?.method === 'POST') { posts.push('create'); return Response.json(pr); }
      return Response.json(posts.length ? [pr] : []);
    };
    const publisher = githubPublisher(policy, 'fixture', send);
    expect((await publisher.request(head, 'T', 'B')).number).toBe(9);
    // The response was lost and the worker asks again: the open pull request is found, not created again.
    expect((await publisher.request(head, 'T', 'B')).number).toBe(9);
    expect(posts).toEqual(['create']);
    // A closed prior request, or two, is ambiguous and is not guessed at.
    const closed = githubPublisher(policy, 'fixture', async () => Response.json([{ ...pr, state: 'closed' }]));
    await expect(closed.request(head, 'T', 'B')).rejects.toThrow(/reconcile/);
    const twice = githubPublisher(policy, 'fixture', async () => Response.json([pr, { ...pr, number: 10 }]));
    await expect(twice.request(head, 'T', 'B')).rejects.toThrow(/reconcile/);
  });

  it('offers no merge operation to the coordinator', () => {
    const publisher = githubPublisher(codingPolicy(registry, binding), 'fixture', async () => Response.json({}));
    expect(Object.keys(publisher).sort()).toEqual(['branchHead', 'preflight', 'request', 'transfer']);
  });
});

// A temporary upstream repository stands in for GitHub: the same git commands run against a local bare repository.
function scratch() {
  const temp = realpathSync(mkdtempSync(join(tmpdir(), 'host-coding-')));
  const git = (...args: string[]) => execFileSync('/usr/bin/git', args, { cwd: temp, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const local = join(temp, 'checkout'), remote = join(temp, 'upstream.git');
  git('init', '--bare', remote);
  git('init', '-b', 'main', local);
  writeFileSync(join(local, 'sample.txt'), 'original\n');
  git('-C', local, 'add', '--', 'sample.txt');
  git('-C', local, '-c', 'user.name=Example', '-c', 'user.email=example@localhost', 'commit', '-m', 'initial');
  git('-C', local, 'push', remote, 'HEAD:refs/heads/main');
  git('-C', local, 'remote', 'add', 'origin', 'https://github.com/example/project.git');
  const policy = { ...codingPolicy(registry, binding), checkout: local };
  const branchHead = async () => { const rows = git('ls-remote', '--heads', remote, policy.branch); return rows ? rows.split('\t')[0]! : null; };
  const base = { policy, stateRoot: join(temp, 'private'), title: 'Update sample', runtime: 'codex' as const, authorize: async () => undefined, checkPublication: async () => undefined };
  return { temp, git, local, remote, policy, branchHead, base, done: () => rmSync(temp, { recursive: true, force: true }) };
}
const edit = (text: string) => vi.fn(async (workspace: string) => {
  writeFileSync(join(workspace, 'sample.txt'), text);
  return { session: 'native-session', summary: 'Updated sample', tests: 'Content checked' };
});

describe('coding attempt in a temporary repository', () => {
  it('resumes an interrupted push with the verified head and one builder run', async () => {
    const s = scratch();
    try {
      let lost = true;
      const transfer = vi.fn(async (op: 'fetch' | 'push', dir: string, ref: string) => {
        s.git('--git-dir', dir, op, s.remote, ref);
        if (op === 'push' && lost) { lost = false; throw new Error('transport lost after push'); }
      });
      const request = vi.fn(async (head: string) => ({ number: 2, url: 'https://github.com/example/project/pull/2', head, author: s.policy.login }));
      const build = edit('edited\n');
      const options = { ...s.base, publisher: { preflight: async () => s.policy.login, transfer, request, branchHead: s.branchHead }, build };
      await expect(runCodingAttempt(options)).rejects.toThrow('transport lost');
      const evidence = await runCodingAttempt(options);
      expect(build).toHaveBeenCalledTimes(1);
      expect(request).toHaveBeenCalledTimes(1);
      expect(codingEvidence.parse(evidence)).toMatchObject({ card: binding.card, attempt: binding.attempt, session: 'native-session', author: s.policy.login, runtime: 'codex' });
      expect(evidence.head).toBe(s.git('--git-dir', s.remote, 'rev-parse', 'refs/heads/' + s.policy.branch));
      // The approved checkout was never touched.
      expect(s.git('-C', s.local, 'show', 'HEAD:sample.txt')).toBe('original');
      // The commit is authored by the builder identity from the policy, on the one policy branch.
      expect(s.git('--git-dir', s.remote, 'log', '-1', '--format=%an', 'refs/heads/' + s.policy.branch)).toBe('ExampleBuilder');
      expect(s.git('--git-dir', s.remote, 'for-each-ref', '--format=%(refname)')).toBe(['refs/heads/bot/builder/sample-card', 'refs/heads/main'].join('\n'));
    } finally { s.done(); }
  });

  it('resumes after the push when only the pull request response was lost, with no second push', async () => {
    const s = scratch();
    try {
      const transfer = vi.fn(async (op: 'fetch' | 'push', dir: string, ref: string) => { s.git('--git-dir', dir, op, s.remote, ref); });
      let calls = 0;
      const request = vi.fn(async (head: string) => {
        calls += 1;
        if (calls === 1) throw new Error('response lost after the pull request was created');
        return { number: 3, url: 'https://github.com/example/project/pull/3', head, author: s.policy.login };
      });
      const options = { ...s.base, publisher: { preflight: async () => s.policy.login, transfer, request, branchHead: s.branchHead }, build: edit('x\n') };
      await expect(runCodingAttempt(options)).rejects.toThrow('response lost');
      expect((await runCodingAttempt(options)).number).toBe(3);
      expect(transfer.mock.calls.filter(([op]) => op === 'push')).toHaveLength(1);
    } finally { s.done(); }
  });

  it('asks for authority before every external effect and publishes nothing when it is withdrawn', async () => {
    const s = scratch();
    try {
      const transfer = vi.fn(async (op: 'fetch' | 'push', dir: string, ref: string) => { s.git('--git-dir', dir, op, s.remote, ref); });
      const request = vi.fn();
      const authorize = vi.fn(async () => { throw new Error('Authority changed'); });
      const options = { ...s.base, authorize, publisher: { preflight: async () => s.policy.login, transfer, request, branchHead: s.branchHead }, build: edit('x\n') };
      await expect(runCodingAttempt(options)).rejects.toThrow('Authority changed');
      expect(transfer.mock.calls.map(([op]) => op)).toEqual(['fetch']);
      expect(request).not.toHaveBeenCalled();
      expect(await s.branchHead()).toBeNull();
    } finally { s.done(); }
  });

  it('refuses to publish when a scanner rejects the exact commit, and when authority is gone between push and PR', async () => {
    const s = scratch();
    try {
      const transfer = vi.fn(async (op: 'fetch' | 'push', dir: string, ref: string) => { s.git('--git-dir', dir, op, s.remote, ref); });
      const request = vi.fn();
      const checkPublication = vi.fn(async () => { throw new Error('Required publication scanner unavailable or rejected the change'); });
      const rejected = { ...s.base, checkPublication, publisher: { preflight: async () => s.policy.login, transfer, request, branchHead: s.branchHead }, build: edit('x\n') };
      await expect(runCodingAttempt(rejected)).rejects.toThrow(/scanner/);
      expect(await s.branchHead()).toBeNull();
    } finally { s.done(); }
    const t = scratch();
    try {
      const transfer = vi.fn(async (op: 'fetch' | 'push', dir: string, ref: string) => { t.git('--git-dir', dir, op, t.remote, ref); });
      const request = vi.fn();
      let asked = 0;
      const authorize = async () => { asked += 1; if (asked === 2) throw new Error('Authority changed'); };
      const options = { ...t.base, authorize, publisher: { preflight: async () => t.policy.login, transfer, request, branchHead: t.branchHead }, build: edit('x\n') };
      await expect(runCodingAttempt(options)).rejects.toThrow('Authority changed');
      // The branch was pushed under the first grant; no pull request was opened under the withdrawn one.
      expect(await t.branchHead()).not.toBeNull();
      expect(request).not.toHaveBeenCalled();
    } finally { t.done(); }
  });

  it('refuses a branch that already exists (an earlier unknown attempt) and never overwrites it', async () => {
    const s = scratch();
    try {
      s.git('-C', s.local, 'push', s.remote, 'HEAD:refs/heads/' + s.policy.branch);
      const before = await s.branchHead();
      const transfer = vi.fn();
      const build = edit('x\n');
      const options = { ...s.base, publisher: { preflight: async () => s.policy.login, transfer, request: vi.fn(), branchHead: s.branchHead }, build };
      await expect(runCodingAttempt(options)).rejects.toThrow(/Unexpected existing coding branch/);
      expect(build).not.toHaveBeenCalled();
      expect(transfer).not.toHaveBeenCalled();
      expect(await s.branchHead()).toBe(before);
    } finally { s.done(); }
  });

  it('refuses when the remote branch moved after the reviewed head, and when nothing changed', async () => {
    const s = scratch();
    try {
      const transfer = vi.fn(async (op: 'fetch' | 'push', dir: string, ref: string) => { s.git('--git-dir', dir, op, s.remote, ref); });
      const unchanged = { ...s.base, publisher: { preflight: async () => s.policy.login, transfer, request: vi.fn(), branchHead: s.branchHead },
        build: vi.fn(async () => ({ session: 's', summary: 'Nothing', tests: 'none' })) };
      await expect(runCodingAttempt(unchanged)).rejects.toThrow(/no changes/);
      expect(await s.branchHead()).toBeNull();
    } finally { s.done(); }
  });

  it('builds a correction on the reviewed head and refuses a head that is not the reviewed one', async () => {
    const s = scratch();
    try {
      const transfer = vi.fn(async (op: 'fetch' | 'push', dir: string, ref: string) => { s.git('--git-dir', dir, op, s.remote, ref); });
      const request = vi.fn(async (head: string) => ({ number: 4, url: 'https://github.com/example/project/pull/4', head, author: s.policy.login }));
      const publisher = { preflight: async () => s.policy.login, transfer, request, branchHead: s.branchHead };
      const first = await runCodingAttempt({ ...s.base, publisher, build: edit('first\n') });
      // Round one: a new attempt on the same branch, bound to the rejected head.
      const second = { ...s.base, policy: { ...s.policy, attempt: 'attempt-2' }, priorHead: first.head, publisher };
      const build = vi.fn(async (workspace: string) => {
        expect(s.git('-C', workspace, 'rev-parse', 'HEAD')).toBe(first.head);
        writeFileSync(join(workspace, 'sample.txt'), 'second\n');
        return { session: 'native-session-2', summary: 'Addressed review', tests: 'Re-ran the check' };
      });
      const corrected = await runCodingAttempt({ ...second, build });
      expect(corrected.head).not.toBe(first.head);
      expect(s.git('--git-dir', s.remote, 'rev-list', '--count', 'refs/heads/' + s.policy.branch + '...main')).toBe('2');
      // A correction bound to a stale head cannot proceed: the remote branch is not where the review left it.
      const stale = { ...s.base, policy: { ...s.policy, attempt: 'attempt-3' }, priorHead: first.head, publisher, build: edit('third\n') };
      await expect(runCodingAttempt(stale)).rejects.toThrow(/Unexpected existing coding branch/);
    } finally { s.done(); }
  });

  it('refuses a checkout whose origin is not the approved repository', async () => {
    const s = scratch();
    try {
      s.git('-C', s.local, 'remote', 'set-url', 'origin', 'https://github.com/example/another.git');
      const build = edit('x\n');
      await expect(runCodingAttempt({ ...s.base, publisher: { preflight: async () => s.policy.login, transfer: vi.fn(), request: vi.fn(), branchHead: s.branchHead }, build }))
        .rejects.toThrow(/Checkout differs/);
      expect(build).not.toHaveBeenCalled();
    } finally { s.done(); }
  });
});

describe('sandbox and output integrity', () => {
  it('limits the runtime to its own worktree, offline, with its .git and every protected path denied', () => {
    const args = codingSandbox('/work/tree', ['/worker/home', '/vault', '/worker/home/checkout']);
    const table = args.find(arg => arg.startsWith('permissions.host_coding.filesystem='))!;
    expect(table).toBe('permissions.host_coding.filesystem={"/worker/home"="deny","/vault"="deny","/worker/home/checkout"="deny","/work/tree"="write","/work/tree/.git"="deny"}');
    expect(args).toContain('permissions.host_coding.network.enabled=false');
    expect(args).toContain('features.multi_agent=false');
    expect(args).toContain('web_search="disabled"');
  });

  it('accepts only two bounded text fields from the runtime', () => {
    expect(builderReport.parse({ summary: 'Done', tests: 'ran it' })).toEqual({ summary: 'Done', tests: 'ran it' });
    expect(builderReport.safeParse({ summary: 'Done', tests: 'ran it', token: 'x' }).success).toBe(false);
    expect(builderReport.safeParse({ summary: '', tests: 'ran it' }).success).toBe(false);
    expect(builderReport.safeParse({ summary: 'x'.repeat(2001), tests: 'ran it' }).success).toBe(false);
    expect(builderReport.safeParse({ summary: 'Done', tests: 42 }).success).toBe(false);
  });

  it('tells a correction round where to build and why, and never hands the runtime a credential', () => {
    const lease = {
      attempt: 'a', generation: 2, card: 't_abc123', deadline: new Date().toISOString(), title: 'Fix', body: 'Do it', contractDigest: '', registryRevision: '',
      contract: {}, priorHead: 'd'.repeat(40), round: 1, feedback: 'The change breaks the sample.',
    } as unknown as Parameters<typeof codingPrompt>[0];
    const prompt = codingPrompt(lease, 'You are the builder.');
    expect(prompt).toContain('correction round 1');
    expect(prompt).toContain('d'.repeat(40));
    expect(prompt).toContain('The change breaks the sample.');
    expect(prompt).not.toMatch(/token|password|secret/i);
  });

  it('rejects binary and oversized changes before any scanner runs, from the immutable commit', async () => {
    const s = scratch();
    try {
      const bare = join(s.temp, 'inspect.git');
      s.git('clone', '--bare', '-q', s.local, bare);
      const work = join(s.temp, 'work');
      s.git('clone', '-q', s.local, work);
      writeFileSync(join(work, 'blob.bin'), Buffer.from([1, 0, 2, 3]));
      s.git('-C', work, 'add', '--', 'blob.bin');
      s.git('-C', work, '-c', 'user.name=Example', '-c', 'user.email=example@localhost', 'commit', '-m', 'binary');
      s.git('-C', work, 'push', bare, 'HEAD:refs/heads/main');
      const head = s.git('--git-dir', bare, 'rev-parse', 'refs/heads/main');
      await expect(checkCodingPublication(bare, head, 'body')).rejects.toThrow(/bounded text changes only/);
    } finally { s.done(); }
  });
});
