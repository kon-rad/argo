import { createHash } from 'node:crypto';
import { lstat, mkdir, realpath } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { codingEvidence, resolveCodingPolicy, type CodingEvidence, type CodingPolicy } from '@secondbrain/contracts/tasks';
import type { HostRegistry } from '@secondbrain/contracts/hosts';
import { z } from 'zod';
import { childEnv, command } from '../subprocess.js';

/**
 * The trusted coordinator for a coding attempt: the part of the host worker that holds the GitHub credential,
 * creates the commit, pushes one branch and opens or finds one pull request. The runtime that edits files never
 * receives the publisher, the credential or the repository's `.git` directory, and no code here can merge.
 *
 * Authority is the frozen policy of the attempt (builder persona, GitHub account, checkout, repository, branch). A
 * restart or a lost response can only re-run the same attempt: the exact commit is stored before any push, a branch
 * that already holds that commit is not pushed again, and an open pull request for the branch is reused.
 */
export type Policy = CodingPolicy;
export type PullReceipt = { number: number; url: string; author: string; head: string };
export type { CodingEvidence };
/** The registry grant for one attempt. Throws when the persona, account, machine or repository do not agree. */
export function codingPolicy(registry: HostRegistry, input: { machine: string; persona: string; repo: string; card: string; attempt: string }): Policy {
  return resolveCodingPolicy(registry, input);
}

/** Equal as data, whatever order jsonb or a parser gave the keys. */
export function samePolicy(a: unknown, b: unknown): boolean {
  const canonical = (value: unknown): string => Array.isArray(value) ? '[' + value.map(canonical).join(',') + ']'
    : value && typeof value === 'object' ? '{' + Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + canonical((value as Record<string, unknown>)[key])).join(',') + '}'
    : JSON.stringify(value) ?? 'null';
  return canonical(a) === canonical(b);
}

export type Publisher = ReturnType<typeof githubPublisher>;
type Transfer = 'fetch' | 'push';
const hex = z.string().regex(/^[a-f0-9]{40}$/);
const pull = z.object({
  number: z.number().int().positive(), state: z.literal('open'), html_url: z.url(), user: z.object({ login: z.string() }),
  base: z.object({ ref: z.string(), repo: z.object({ full_name: z.string() }) }),
  head: z.object({ ref: z.string(), sha: hex, repo: z.object({ full_name: z.string() }) }),
});
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

// Only the trusted coordinator receives this publisher. It has no merge operation.
export function githubPublisher(policy: Policy, token: string, send: typeof fetch = fetch) {
  if (!token || /\s/.test(token)) throw new Error('Missing or invalid GitHub credential');
  const github = 'https://api.github.com';
  const repoPath = '/repos/' + policy.slug;
  async function api(path: string, body?: object) {
    const res = await send(github + path, { method: body ? 'POST' : 'GET', redirect: 'error', signal: AbortSignal.timeout(30_000),
      headers: { Authorization: 'Bearer ' + token, Accept: 'application/vnd.github+json', 'Content-Type': 'application/json' },
      ...(body ? { body: JSON.stringify(body) } : {}) });
    if (!res.ok) throw new Error('GitHub ' + (body ? 'write' : 'lookup') + ' returned HTTP ' + res.status);
    return res.json() as Promise<unknown>;
  }
  function check(pr: unknown, sha: string): PullReceipt {
    const row = pull.parse(pr);
    if (!same(row.user.login, policy.login) || !same(row.head.repo.full_name, policy.slug) || !same(row.base.repo.full_name, policy.slug) ||
      row.head.ref !== policy.branch || row.base.ref !== policy.base || row.head.sha !== sha ||
      !same(row.html_url, 'https://github.com/' + policy.slug + '/pull/' + row.number)) throw new Error('Pull request identity or revision mismatch');
    return { number: row.number, url: row.html_url, author: row.user.login, head: sha };
  }
  return {
    async preflight() {
      const { login } = z.object({ login: z.string() }).parse(await api('/user'));
      if (!same(login, policy.login)) throw new Error('GitHub credential identity differs from builder grant');
      const repo = z.object({ full_name: z.string(), archived: z.boolean(), permissions: z.object({ pull: z.boolean(), push: z.boolean() }) }).parse(await api(repoPath));
      if (!same(repo.full_name, policy.slug) || repo.archived || !repo.permissions.pull || !repo.permissions.push) throw new Error('GitHub repository access denied');
      return login;
    },
    async branchHead(): Promise<string | null> {
      const path = repoPath + '/git/ref/heads/' + policy.branch.split('/').map(encodeURIComponent).join('/');
      const response = await send(github + path, { headers: { Authorization: 'Bearer ' + token }, redirect: 'error', signal: AbortSignal.timeout(30_000) });
      if (response.status === 404) return null;
      if (!response.ok) throw new Error('GitHub branch lookup returned HTTP ' + response.status);
      return z.object({ object: z.object({ sha: hex }) }).parse(await response.json()).object.sha;
    },
    async transfer(operation: Transfer, gitDir: string, refspec: string) {
      if (operation === 'push') {
        const [head, dest] = refspec.split(':');
        if (!hex.safeParse(head).success || dest !== 'refs/heads/' + policy.branch) throw new Error('Unexpected push ref');
      } else if (![policy.base, policy.branch].some(ref => refspec === 'refs/heads/' + ref)) {
        throw new Error('Unexpected fetch ref');
      }
      const env = childEnv(gitDir);
      Object.assign(env, { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'http.' + policy.remote + '.extraheader',
        GIT_CONFIG_VALUE_0: 'Authorization: Basic ' + Buffer.from('x-access-token:' + token).toString('base64') });
      await command('/usr/bin/git', ['--git-dir', gitDir, '-c', 'core.hooksPath=/dev/null', '-c', 'http.followRedirects=false',
        '-c', 'protocol.allow=never', '-c', 'protocol.https.allow=always', operation, '--no-recurse-submodules', policy.remote, refspec], gitDir, env);
    },
    /** Find the one open pull request of the attempt's branch, or open it. A closed or duplicate prior one is not guessed at. */
    async request(sha: string, title: string, body: string) {
      const query = new URLSearchParams({ head: policy.slug.split('/')[0] + ':' + policy.branch, base: policy.base, state: 'all', per_page: '100' });
      const rows = z.array(z.object({ state: z.string() }).passthrough()).parse(await api(repoPath + '/pulls?' + query));
      const open = rows.filter(p => p.state === 'open');
      if (rows.length && open.length !== 1) throw new Error('Ambiguous or closed prior pull request; reconcile the original ticket');
      return check(open[0] ?? await api(repoPath + '/pulls', { head: policy.branch, base: policy.base, title, body }), sha);
    },
  };
}

/** A named credential from the host's own configuration. Never the ambient account, never a default. */
export function selectedCredential(ref: string, serialized = process.env.SECONDBRAIN_HOST_GITHUB_CREDENTIALS): string {
  let value: unknown;
  try { value = JSON.parse(serialized ?? '{}'); } catch { throw new Error('Invalid GitHub credential configuration'); }
  if (!value || typeof value !== 'object' || !Object.hasOwn(value, ref)) throw new Error('Configured GitHub credential unavailable');
  const token = (value as Record<string, unknown>)[ref];
  if (typeof token !== 'string' || !token || /\s/.test(token)) throw new Error('Invalid configured GitHub credential');
  return token;
}

const buildResult = z.strictObject({
  session: z.string().min(1).max(256), summary: z.string().trim().min(1).max(2000),
  tests: z.string().trim().min(1).max(4000),
});
export type BuildResult = z.infer<typeof buildResult>;
type Options = {
  /** The harness that built the change; recorded in the evidence the owner sees. */
  runtime: CodingEvidence['runtime'];
  stateRoot: string; title: string; policy: Policy; publisher: Publisher; priorHead?: string;
  // All arguments crossing the coordinator boundary are explicit. Never give the runtime the publisher or secret map.
  build: (workspace: string) => Promise<BuildResult>;
  /** Asked before every external effect. Rejects when the server no longer grants the attempt. */
  authorize: () => Promise<void>;
  /** Inspects the exact commit and pull request text. Rejects to stop publication. */
  checkPublication: (gitDir: string, head: string, body: string) => Promise<void>;
};
async function git(cwd: string, args: string[]) {
  return (await command('/usr/bin/git', ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false',
    '-c', 'commit.gpgSign=false', '-c', 'submodule.recurse=false', ...args], cwd, childEnv(cwd))).trim();
}
function repoName(url: string) {
  return url.replace(/^git@github\.com:/, 'github.com/').replace(/^https:\/\//, '').replace(/\.git$/, '').toLowerCase();
}

export async function runCodingAttempt(options: Options): Promise<CodingEvidence> {
  const { policy, publisher } = options;
  if (options.priorHead !== undefined) hex.parse(options.priorHead);
  await publisher.preflight();
  const source = await realpath(policy.checkout);
  if (await git(source, ['rev-parse', '--show-toplevel']) !== source ||
      repoName(await git(source, ['config', '--local', '--get', 'remote.origin.url'])) !== 'github.com/' + policy.slug.toLowerCase()) {
    throw new Error('Checkout differs from the approved repository');
  }
  await git(source, ['check-ref-format', 'refs/heads/' + policy.base]);
  await git(source, ['check-ref-format', 'refs/heads/' + policy.branch]);
  const key = createHash('sha256').update(JSON.stringify([policy.machine, policy.card, policy.attempt])).digest('hex');
  const root = join(options.stateRoot, key);
  await mkdir(root, { recursive: true, mode: 0o700 });
  const stat = await lstat(root);
  if (!stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o077)) throw new Error('Coding attempt directory requires private owner permissions');
  const lock = new DatabaseSync(join(root, 'attempt.lock'));
  let db: DatabaseSync | undefined;
  try {
    lock.exec('BEGIN EXCLUSIVE');
    db = new DatabaseSync(join(root, 'attempt.sqlite'));
    db.exec('PRAGMA synchronous=FULL; PRAGMA fullfsync=ON; CREATE TABLE IF NOT EXISTS receipt (id INTEGER PRIMARY KEY CHECK(id=1), binding TEXT NOT NULL, head TEXT, result TEXT)');
    const binding = JSON.stringify([policy, options.priorHead ?? null]);
    const row = db.prepare('SELECT binding,head,result FROM receipt WHERE id=1').get() as { binding: string; head: string | null; result: string | null } | undefined;
    if (row && row.binding !== binding) throw new Error('Attempt policy changed; reconcile the original attempt');
    const bare = join(root, 'repository.git');
    const workspace = join(root, 'workspace');
    let head: string;
    let result: BuildResult;
    if (row) {
      if (!row.head || !row.result) throw new Error('Incomplete coding session; reconcile its workspace before retrying');
      head = hex.parse(row.head);
      result = buildResult.parse(JSON.parse(row.result));
    } else {
      if (await publisher.branchHead() !== (options.priorHead ?? null)) throw new Error('Unexpected existing coding branch; reconcile the original ticket');
      await git(root, ['init', '--bare', '--template=', bare]);
      await publisher.transfer('fetch', bare, 'refs/heads/' + (options.priorHead ? policy.branch : policy.base));
      const base = hex.parse(await git(root, ['--git-dir', bare, 'rev-parse', 'FETCH_HEAD^{commit}']));
      if (options.priorHead && base !== options.priorHead) throw new Error('Correction branch differs from reviewed head');
      await git(root, ['--git-dir', bare, 'worktree', 'add', '--detach', workspace, base]);
      const metadata = await git(workspace, ['rev-parse', '--absolute-git-dir']);
      db.prepare('INSERT INTO receipt(id,binding) VALUES(1,?)').run(binding);
      result = buildResult.parse(await options.build(workspace));
      // Address the trusted index directly; an agent can change files in the workspace.
      const tree = ['--git-dir', metadata, '--work-tree', workspace];
      await git(root, [...tree, 'add', '--all', '--', '.']);
      if (!await git(root, [...tree, 'diff', '--cached', '--name-only'])) throw new Error('Coding session produced no changes');
      await git(root, [...tree, '-c', 'user.name=' + policy.login, '-c', 'user.email=' + policy.login + '@users.noreply.github.com',
        'commit', '-m', options.title.slice(0, 180), '--']);
      head = hex.parse(await git(root, [...tree, 'rev-parse', 'HEAD']));
      db.prepare('UPDATE receipt SET head=?,result=? WHERE id=1').run(head, JSON.stringify(result));
    }
    // The exact head is stored before any push. Re-pushing the same commit is idempotent.
    const body = [result.summary, 'Verification', result.tests, 'Ticket ' + policy.card, 'Attempt ' + policy.attempt, 'Revision ' + head].join('\n\n');
    await options.checkPublication(bare, head, options.title + '\n' + body);
    await options.authorize();
    const remoteHead = await publisher.branchHead();
    if (remoteHead !== head) {
      if (remoteHead !== (options.priorHead ?? null)) throw new Error('Remote coding head changed; reconcile before publishing');
      await publisher.transfer('push', bare, head + ':refs/heads/' + policy.branch);
    }
    await options.authorize();
    const pr = await publisher.request(head, options.title.slice(0, 180), body);
    return codingEvidence.parse({ card: policy.card, attempt: policy.attempt, machine: policy.machine, persona: policy.persona, repo: policy.repo,
      branch: policy.branch, runtime: options.runtime, ...result, ...pr });
  } finally { db?.close(); lock.close(); }
}
