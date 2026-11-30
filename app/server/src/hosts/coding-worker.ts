import { execFile, spawn } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import type { TicketLease } from '@secondbrain/contracts/tasks';
import { z } from 'zod';
import { parseCodexResult, subscriptionEnv } from '../addons/dispatch/codex.js';
import { childEnv, commandBytes } from '../subprocess.js';
import { codingPolicy, githubPublisher, selectedCredential } from './coding.js';
import { readHostRegistry } from './config.js';
import { stateDirectory } from './lifecycle.js';
import { codexPersona } from '../addons/dispatch/codex.js';
import type { CodingRuntime, LaunchedTicket, TicketLauncher } from './ticket-worker.js';

const exec = promisify(execFile);
const trustedTools = () => ({ ...childEnv(homedir()), PATH: '/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin' });

/**
 * The GitHub token for a credential reference, resolved inside the coordinator and used only to build the publisher.
 * `gh-user.<login>` asks the GitHub CLI for that exact account's token; it never asks for the current account, so a
 * different signed-in account cannot be used by accident. Any other reference reads the host's configured map.
 */
export async function profileCredential(ref: string, login: string): Promise<string> {
  if (!ref.startsWith('gh-user.')) return selectedCredential(ref);
  const requested = ref.slice('gh-user.'.length);
  if (requested.toLowerCase() !== login.toLowerCase()) throw new Error('Credential profile differs from builder identity');
  try {
    const { stdout } = await exec('gh', ['auth', 'token', '--hostname', 'github.com', '--user', requested], {
      env: trustedTools(), cwd: homedir(), timeout: 15_000, maxBuffer: 8192,
    });
    const token = stdout.trim();
    if (!token || /\s/.test(token)) throw new Error();
    return token;
  } catch { throw new Error('Selected GitHub credential is unavailable'); }
}

/**
 * Codex configuration for the builder: it may write its worktree and nothing else. Network, web search and
 * sub-agents are off, the repository's own `.git` is denied so the runtime cannot rewrite history or add a remote, and
 * every path in `protectedPaths` (home, vault, the approved checkout, worker state) is denied outright.
 */
export function codingSandbox(workspace: string, protectedPaths: string[]) {
  const profile = 'host_coding';
  const permissions: Record<string, string> = {};
  for (const path of protectedPaths) permissions[resolve(path)] = 'deny';
  permissions[resolve(workspace)] = 'write';
  permissions[join(resolve(workspace), '.git')] = 'deny';
  const table = '{' + Object.entries(permissions).map(([key, value]) => JSON.stringify(key) + '=' + JSON.stringify(value)).join(',') + '}';
  return ['-c', 'default_permissions=' + JSON.stringify(profile), '-c', 'permissions.' + profile + '.extends=":workspace"',
    '-c', 'permissions.' + profile + '.network.enabled=false', '-c', 'permissions.' + profile + '.filesystem=' + table,
    '-c', 'features.multi_agent=false', '-c', 'web_search="disabled"'];
}

export const builderReport = z.strictObject({ summary: z.string().trim().min(1).max(2000), tests: z.string().trim().min(1).max(4000) });

export function codingPrompt(lease: TicketLease, persona: string | null): string {
  const lines = [persona ?? '', lease.title, lease.body ?? ''];
  if (lease.priorHead) {
    lines.push(`This is correction round ${lease.round ?? 1}. The branch already holds the reviewed commit ${lease.priorHead}. Add a new commit that addresses the review; do not rewrite history.`);
    if (lease.feedback) lines.push('Review feedback:\n' + lease.feedback);
  }
  lines.push('Make and verify the requested change in this worktree. The coordinator creates the commit and the pull request; you cannot and need not use git or the network.',
    'Return only a JSON object with string fields summary and tests. Give the exact tests you ran and their outcomes.');
  return lines.filter(Boolean).join('\n\n');
}

export interface CodexLaunchOptions {
  executable: string; persona: string | null;
  /** Paths the runtime must not read or write, besides its own worktree. */
  protectedPaths: string[];
  env?: NodeJS.ProcessEnv;
}

/** Start Codex in the sandboxed worktree. The session id comes from Codex's own `thread.started` event or the launch fails. */
export function codexCodingLauncher(options: CodexLaunchOptions) {
  return async (lease: TicketLease, workspace: string, signal: AbortSignal): Promise<LaunchedTicket> => {
    const model = lease.contract.harness.model;
    if (!model) throw new Error('The contract names no model; there is no default');
    const home = homedir();
    const env = subscriptionEnv({ ...(options.env ?? {}), PATH: trustedTools().PATH, HOME: home, LANG: 'C.UTF-8',
      ...(process.env.CODEX_HOME ? { CODEX_HOME: process.env.CODEX_HOME } : {}) });
    const denied = [home, ...options.protectedPaths, ...(process.env.CODEX_HOME ? [process.env.CODEX_HOME] : [])];
    const args = ['exec', '--ignore-user-config', '--json', '--model', model, '--cd', workspace, ...codingSandbox(workspace, denied), codingPrompt(lease, options.persona)];
    const child = spawn(options.executable, args, { cwd: workspace, env, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
    const kill = () => { try { if (child.pid) process.kill(-child.pid, 'SIGKILL'); } catch { /* already gone */ } };
    signal.addEventListener('abort', kill, { once: true });
    const budget = Math.max(1000, Math.min(lease.contract.limits.minutes * 60_000, Date.parse(lease.deadline) - Date.now() - 60_000));
    const timer = setTimeout(kill, budget);
    let stdout = '', bytes = 0, tail = '';
    let session: string | null = null;
    let announce: (id: string) => void = () => undefined;
    const announced = new Promise<string>(resolveSession => { announce = resolveSession; });
    child.stdout!.on('data', (part: Buffer) => {
      bytes += part.length;
      if (bytes > 16_000_000) return kill();
      const text = part.toString('utf8');
      stdout += text;
      tail += text;
      const lines = tail.split('\n');
      tail = lines.pop() ?? '';
      for (const line of lines) {
        try {
          const event = JSON.parse(line);
          if (!session && event.type === 'thread.started' && typeof event.thread_id === 'string') { session = event.thread_id; announce(event.thread_id); }
        } catch { /* not an event line */ }
      }
    });
    child.stderr!.on('data', () => undefined);
    const closed = new Promise<number>(resolveCode => {
      child.on('close', code => { clearTimeout(timer); signal.removeEventListener('abort', kill); resolveCode(code ?? 1); });
      child.on('error', () => { clearTimeout(timer); resolveCode(1); });
    });
    const first = await Promise.race([announced, closed.then(() => null), new Promise<null>(r => setTimeout(() => r(null), 60_000).unref())]);
    if (!first || !child.pid) { kill(); throw new Error('Codex did not report a native session'); }
    const done = closed.then(code => {
      const parsed = parseCodexResult({ code, stdout, stderr: '', timedOut: false, cancelled: signal.aborted });
      // The run must finish normally, in the session it announced, with one bounded text answer.
      if (parsed.state !== 'done' || parsed.sessionId !== first || !parsed.fullText.trim() || Buffer.byteLength(parsed.fullText) > 131072)
        throw new Error('Runtime failed or produced no verifiable native session and output');
      return { report: parsed.fullText.trim(), summary: 'Coding session finished' };
    });
    return { pid: child.pid, nativeSession: first, done };
  };
}

/**
 * Inspect the immutable Git blobs and the pull request text from a fresh directory. Repository files cannot alter
 * the installed scanner, its configuration or its working directory. Text changes only, bounded in count and size.
 */
export async function checkCodingPublication(bare: string, head: string, body: string) {
  const root = await mkdtemp(join(tmpdir(), 'host-publication-'));
  const env = trustedTools();
  const git = (args: string[], max = 1_000_000) => commandBytes('/usr/bin/git', ['--git-dir', bare, ...args], root, env, 30_000, max);
  try {
    const names = (await git(['diff-tree', '--no-commit-id', '--no-renames', '--name-only', '-r', '-z', '--diff-filter=AMT', head])).toString('utf8').split('\0').filter(Boolean);
    if (names.length > 256) throw new Error('Coding publication exceeds file count limit');
    let size = Buffer.byteLength(body);
    await writeFile(join(root, 'submission.txt'), [body, ...names].join('\n'), { mode: 0o600 });
    for (const [i, name] of names.entries()) {
      const blob = await git(['cat-file', 'blob', head + ':' + name], 4 * 1024 * 1024);
      size += blob.length;
      if (size > 16 * 1024 * 1024 || blob.includes(0)) throw new Error('Coding pilot accepts bounded text changes only');
      await writeFile(join(root, 'change-' + i + '.txt'), blob, { mode: 0o600 });
    }
    const scanner = fileURLToPath(new URL('../../../../scripts/check-public.sh', import.meta.url));
    try {
      // A scanner can report a matching line. Suppress its raw diagnostics.
      await exec(scanner, [root], { env, cwd: root, timeout: 60_000, maxBuffer: 1_000_000 });
      await exec('gitleaks', ['dir', root, '--redact', '--no-banner'], { env, cwd: root, timeout: 60_000, maxBuffer: 1_000_000 });
    } catch { throw new Error('Required publication scanner unavailable or rejected the change'); }
  } finally { await rm(root, { recursive: true, force: true }); }
}

/**
 * The real coding runtime of an enrolled host: its own registry decides the grant, the GitHub token is read here, and
 * the launcher starts Codex in the sandbox. `home` is the worker user's home; `vaultRoot` holds the registry and personas.
 */
export function hostCodingRuntime(vaultRoot: string, home: string, executable = 'codex'): { coding: CodingRuntime; launcher: TicketLauncher } {
  const state = stateDirectory(home);
  return {
    coding: {
      stateRoot: join(state, 'coding'),
      policy: lease => codingPolicy(readHostRegistry(vaultRoot), { machine: lease.coding?.machine ?? '', persona: lease.coding?.persona ?? '',
        repo: lease.coding?.repo ?? '', card: lease.card, attempt: lease.attempt }),
      publisher: async policy => githubPublisher(policy, await profileCredential(policy.credentialRef, policy.login)),
      checkPublication: checkCodingPublication,
    },
    launcher: (lease, workspace, signal) => codexCodingLauncher({
      executable, persona: codexPersona(vaultRoot, lease.contract.persona),
      protectedPaths: [vaultRoot, lease.coding?.checkout ?? '/', state],
    })(lease, workspace, signal),
  };
}
