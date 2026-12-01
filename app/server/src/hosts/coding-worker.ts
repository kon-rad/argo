import { execFile, spawn } from 'node:child_process';
import { accessSync, constants } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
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
 * The absolute path of a runtime binary. The child gets a fixed PATH, so a bare name must be resolved here, from the
 * worker's own PATH plus the usual per-user install directory; a name that cannot be found fails the launch early.
 */
export function resolveExecutable(name: string, home = homedir(), searchPath = process.env.PATH ?? ''): string {
  if (name.includes('/')) return name;
  for (const dir of [...searchPath.split(':'), join(home, '.local', 'bin')]) {
    if (!dir) continue;
    const candidate = join(dir, name);
    try { accessSync(candidate, constants.X_OK); return candidate; } catch { /* keep looking */ }
  }
  throw new Error(`Cannot find ${name} on this host`);
}

/** Anthropic credentials that would override the host's own Claude Code subscription login. */
const CLAUDE_CREDENTIALS = ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL', 'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_OAUTH_TOKEN'];

/**
 * Claude Code settings for the builder, the counterpart of `codingSandbox`. The OS sandbox confines every shell
 * command: it may write its worktree and nothing else, never the repository's `.git`, and has no network. The
 * permission rules cover the file tools the sandbox does not: protected paths cannot be read or written, and the
 * web, sub-agent and scheduling tools are denied outright. With `dontAsk` anything not allowed is denied, never asked.
 */
export function claudeCodingSettings(workspace: string, protectedPaths: string[]) {
  const root = resolve(workspace);
  const denied = protectedPaths.map(path => resolve(path));
  const tools = ['Read', 'Edit', 'Write'];
  return {
    sandbox: {
      enabled: true, allowUnsandboxedCommands: false,
      filesystem: { allowWrite: [root], denyWrite: [join(root, '.git'), ...denied], denyRead: denied },
      network: { allowedDomains: [] as string[] },
    },
    permissions: {
      deny: ['WebFetch', 'WebSearch', 'Task', 'Skill', 'Workflow', 'Monitor', 'SendMessage', 'CronCreate', 'ScheduleWakeup', 'PushNotification',
        ...denied.flatMap(path => tools.map(tool => `${tool}(${path}/**)`)), ...tools.map(tool => `${tool}(${join(root, '.git')}/**)`)],
    },
  };
}

export function claudeCodingArgs(lease: TicketLease, workspace: string, protectedPaths: string[], persona: string | null): string[] {
  const model = lease.contract.harness.model;
  if (!model) throw new Error('The contract names no model; there is no default');
  return ['-p', codingPrompt(lease, persona), '--model', model, '--output-format', 'stream-json', '--verbose',
    // No user, project or local settings: the only configuration is the one below.
    '--setting-sources', '', '--settings', JSON.stringify(claudeCodingSettings(workspace, protectedPaths)),
    '--permission-mode', 'dontAsk', '--strict-mcp-config', '--allowedTools', 'Read', 'Edit', 'Write', 'Glob', 'Grep', 'Bash'];
}

export interface ClaudeResult { state: 'done' | 'error'; sessionId: string | null; text: string }

/** Claude Code's stream-json is the only source of session identity and completion. */
export function parseClaudeResult(stdout: string): ClaudeResult {
  let sessionId: string | null = null, text = '', ok = false;
  for (const line of stdout.split('\n')) {
    let event: Record<string, unknown>;
    try { event = JSON.parse(line); } catch { continue; }
    if (event.type === 'system' && event.subtype === 'init' && typeof event.session_id === 'string') sessionId ??= event.session_id;
    if (event.type === 'result') {
      ok = event.subtype === 'success' && event.is_error === false && event.session_id === sessionId;
      text = typeof event.result === 'string' ? event.result : '';
    }
  }
  return { state: ok ? 'done' : 'error', sessionId, text };
}

/** Start Claude Code (`claude -p`) in the sandboxed worktree. The session id comes from its own init event or the launch fails. */
export function claudeCodingLauncher(options: CodexLaunchOptions) {
  return async (lease: TicketLease, workspace: string, signal: AbortSignal): Promise<LaunchedTicket> => {
    const home = homedir();
    const executable = resolveExecutable(options.executable, home);
    const env: NodeJS.ProcessEnv = { ...(options.env ?? {}), PATH: dirname(executable) + ':' + trustedTools().PATH, HOME: home, LANG: 'C.UTF-8' };
    for (const key of CLAUDE_CREDENTIALS) delete env[key];
    const denied = [home, ...options.protectedPaths];
    const args = claudeCodingArgs(lease, workspace, denied, options.persona);
    const child = spawn(executable, args, { cwd: workspace, env, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
    const kill = () => { try { if (child.pid) process.kill(-child.pid, 'SIGKILL'); } catch { /* already gone */ } };
    signal.addEventListener('abort', kill, { once: true });
    const budget = Math.max(1000, Math.min(lease.contract.limits.minutes * 60_000, Date.parse(lease.deadline) - Date.now() - 60_000));
    const timer = setTimeout(kill, budget);
    let stdout = '', bytes = 0, tail = '';
    let announce: (id: string) => void = () => undefined;
    const announced = new Promise<string>(resolveSession => { announce = resolveSession; });
    let session: string | null = null;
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
          if (!session && event.type === 'system' && event.subtype === 'init' && typeof event.session_id === 'string') { session = event.session_id; announce(event.session_id); }
        } catch { /* not an event line */ }
      }
    });
    child.stderr!.on('data', () => undefined);
    const closed = new Promise<number>(resolveCode => {
      child.on('close', code => { clearTimeout(timer); signal.removeEventListener('abort', kill); resolveCode(code ?? 1); });
      child.on('error', () => { clearTimeout(timer); resolveCode(1); });
    });
    const first = await Promise.race([announced, closed.then(() => null), new Promise<null>(r => setTimeout(() => r(null), 60_000).unref())]);
    if (!first || !child.pid) { kill(); throw new Error('Claude Code did not report a native session'); }
    const done = closed.then(code => {
      const parsed = parseClaudeResult(stdout);
      if (code !== 0 || signal.aborted || parsed.state !== 'done' || parsed.sessionId !== first || !parsed.text.trim() || Buffer.byteLength(parsed.text) > 131072)
        throw new Error('Runtime failed or produced no verifiable native session and output');
      return { report: parsed.text.trim(), summary: 'Coding session finished' };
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
 * the launcher starts Codex or Claude Code, as the contract names, in the sandbox. `home` is the worker user's home; `vaultRoot` holds the registry and personas.
 */
export function hostCodingRuntime(vaultRoot: string, home: string, executable = 'codex', claudeExecutable = 'claude'): { coding: CodingRuntime; launcher: TicketLauncher } {
  const state = stateDirectory(home);
  return {
    coding: {
      stateRoot: join(state, 'coding'),
      policy: lease => codingPolicy(readHostRegistry(vaultRoot), { machine: lease.coding?.machine ?? '', persona: lease.coding?.persona ?? '',
        repo: lease.coding?.repo ?? '', card: lease.card, attempt: lease.attempt }),
      publisher: async policy => githubPublisher(policy, await profileCredential(policy.credentialRef, policy.login)),
      checkPublication: checkCodingPublication,
    },
    launcher: (lease, workspace, signal) => {
      const runtime = lease.contract.harness.runtime;
      const options = { persona: codexPersona(vaultRoot, lease.contract.persona), protectedPaths: [vaultRoot, lease.coding?.checkout ?? '/', state] };
      if (runtime === 'claude-code') return claudeCodingLauncher({ ...options, executable: claudeExecutable })(lease, workspace, signal);
      if (runtime === 'codex') return codexCodingLauncher({ ...options, executable })(lease, workspace, signal);
      return Promise.reject(new Error('This host has no coding launcher for ' + runtime));
    },
  };
}
