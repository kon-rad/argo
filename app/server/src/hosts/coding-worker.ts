import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import type { HostRegistry } from '@secondbrain/contracts/hosts';
import type { TicketLease } from '@secondbrain/contracts/tasks';
import { z } from 'zod';
import { codexPersona } from '../addons/dispatch/codex.js';
import { commandBytes } from '../subprocess.js';
import { codingPolicy, githubPublisher, selectedCredential } from './coding.js';
import { readEffectiveHostRegistry } from './config.js';
import {
  ClaudeCodeAdapter,
  CodexAdapter,
  claudeCodingSettings,
  codingSandbox,
  getHarnessAdapter,
  parseClaudeResult,
  resolveExecutable,
  trustedToolEnv,
  type ClaudeResult,
  type HarnessAdapter,
  type HarnessLaunchContext,
  type LaunchedHarness,
} from './harness-adapter.js';
import { stateDirectory } from './lifecycle.js';
import type { SandboxIsolation } from './os-sandbox.js';
import type { CodingRuntime, LaunchedTicket, TicketLauncher } from './ticket-worker.js';

export {
  ClaudeCodeAdapter,
  CodexAdapter,
  claudeCodingSettings,
  codingSandbox,
  getHarnessAdapter,
  parseClaudeResult,
  resolveExecutable,
  type ClaudeResult,
  type HarnessAdapter,
  type HarnessLaunchContext,
  type LaunchedHarness,
};

const exec = promisify(execFile);
const trustedTools = () => trustedToolEnv(homedir());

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

export const builderReport = z.strictObject({ summary: z.string().trim().min(1).max(2000), tests: z.string().trim().min(1).max(4000) });
export const BUILDER_REPORT_SCHEMA = {
  type: 'object',
  properties: { summary: { type: 'string' }, tests: { type: 'string' } },
  required: ['summary', 'tests'],
  additionalProperties: false,
};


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
  executable: string;
  persona: string | null;
  /** Paths the runtime must not read or write, besides its own worktree. */
  protectedPaths: string[];
  env?: NodeJS.ProcessEnv;
  isolation?: SandboxIsolation;
  agentToken?: string;
  origin?: string;
  allowedEnv?: readonly string[];
  onLog?: (redactedLine: string) => void;
  useOsSandbox?: boolean;
}

function leaseBudgetMs(lease: TicketLease): number {
  return Math.max(1000, Math.min(lease.contract.limits.minutes * 60_000, Date.parse(lease.deadline) - Date.now() - 60_000));
}

/** Start Codex in the sandboxed worktree via the unified `CodexAdapter`. */
export function codexCodingLauncher(options: CodexLaunchOptions) {
  const adapter = new CodexAdapter({ executable: options.executable });
  return async (lease: TicketLease, workspace: string, signal: AbortSignal): Promise<LaunchedTicket> => {
    const model = lease.contract.harness.model;
    if (!model) throw new Error('The contract names no model; there is no default');
    return adapter.launch({
      workspace,
      prompt: codingPrompt(lease, options.persona),
      model,
      isolation: options.isolation ?? 'sandboxed-offline',
      protectedPaths: options.protectedPaths,
      env: options.env ?? {},
      signal,
      onLog: options.onLog ?? (() => undefined),
      executable: options.executable,
      timeoutMs: leaseBudgetMs(lease),
      agentToken: options.agentToken,
      origin: options.origin,
      allowedEnv: options.allowedEnv,
      useOsSandbox: options.useOsSandbox,
    });
  };
}

export function claudeCodingArgs(lease: TicketLease, workspace: string, protectedPaths: string[], persona: string | null): string[] {
  const model = lease.contract.harness.model;
  if (!model) throw new Error('The contract names no model; there is no default');
  return ['-p', codingPrompt(lease, persona), '--model', model, '--output-format', 'stream-json', '--verbose', '--json-schema', JSON.stringify(BUILDER_REPORT_SCHEMA),
    // No user, project or local settings: the only configuration is the one below.
    '--setting-sources', '', '--settings', JSON.stringify(claudeCodingSettings(workspace, protectedPaths)),
    '--permission-mode', 'dontAsk', '--strict-mcp-config', '--allowedTools', 'Read', 'Edit', 'Write', 'Glob', 'Grep', 'Bash'];
}

/** Start Claude Code (`claude -p`) in the sandboxed worktree via the unified `ClaudeCodeAdapter`. */
export function claudeCodingLauncher(options: CodexLaunchOptions) {
  const adapter = new ClaudeCodeAdapter({ executable: options.executable });
  return async (lease: TicketLease, workspace: string, signal: AbortSignal): Promise<LaunchedTicket> => {
    const model = lease.contract.harness.model;
    if (!model) throw new Error('The contract names no model; there is no default');
    return adapter.launch({
      workspace,
      prompt: codingPrompt(lease, options.persona),
      model,
      outputSchema: BUILDER_REPORT_SCHEMA,
      isolation: options.isolation ?? 'sandboxed-offline',
      protectedPaths: options.protectedPaths,
      env: options.env ?? {},
      signal,
      onLog: options.onLog ?? (() => undefined),
      executable: options.executable,
      timeoutMs: leaseBudgetMs(lease),
      agentToken: options.agentToken,
      origin: options.origin,
      allowedEnv: options.allowedEnv,
      useOsSandbox: options.useOsSandbox,
    });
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
 * The isolation a coding lease runs under, from this host's own registry (never from the lease): the contract's
 * environment profile must be registered and offered by the claiming machine. A profile without `isolation` keeps the
 * offline default, so no existing profile gains network. `sandboxed-inference` is opt-in, Claude Code only, macOS
 * only. Every other mode is refused before launch.
 */
export function codingIsolation(
  registry: HostRegistry,
  lease: Pick<TicketLease, 'contract' | 'coding'>,
  platform: NodeJS.Platform = process.platform,
): SandboxIsolation {
  const profileId = lease.contract.environment.profile;
  const profile = registry.environmentProfiles?.find(entry => entry.id === profileId);
  const machine = registry.machines.find(entry => entry.id === lease.coding?.machine);
  if (!profile || !machine?.enabled || !machine.environments?.includes(profileId)) {
    throw new Error('Coding environment profile is not registered for this machine');
  }
  const mode = profile.isolation ?? 'sandboxed-offline';
  if (mode === 'sandboxed-offline') return mode;
  if (mode === 'sandboxed-inference') {
    if (lease.contract.harness.runtime !== 'claude-code') throw new Error('sandboxed-inference is only supported for claude-code');
    if (platform !== 'darwin') throw new Error('sandboxed-inference is only supported on macOS');
    return mode;
  }
  throw new Error('Coding does not support environment isolation ' + mode);
}

/**
 * The real coding runtime of an enrolled host: its own registry decides the grant, the GitHub token is read here, and
 * the launcher starts Codex or Claude Code, as the contract names, through the unified `HarnessAdapter` + OS sandbox.
 */
export function hostCodingRuntime(vaultRoot: string, home: string, executable = 'codex', claudeExecutable = 'claude'): { coding: CodingRuntime; launcher: TicketLauncher } {
  const state = stateDirectory(home);
  return {
    coding: {
      stateRoot: join(state, 'coding'),
      policy: lease => codingPolicy(readEffectiveHostRegistry(vaultRoot), { machine: lease.coding?.machine ?? '', persona: lease.coding?.persona ?? '',
        repo: lease.coding?.repo ?? '', card: lease.card, attempt: lease.attempt }),
      publisher: async policy => githubPublisher(policy, await profileCredential(policy.credentialRef, policy.login)),
      checkPublication: checkCodingPublication,
    },
    launcher: (lease, workspace, signal) => {
      const runtime = lease.contract.harness.runtime;
      const model = lease.contract.harness.model;
      if (!model) return Promise.reject(new Error('The contract names no model; there is no default'));
      let isolation: SandboxIsolation;
      try {
        isolation = codingIsolation(readEffectiveHostRegistry(vaultRoot), lease);
      } catch (error) {
        return Promise.reject(error);
      }
      let adapter: HarnessAdapter;
      try {
        adapter = getHarnessAdapter(runtime, { executable: runtime === 'claude-code' ? claudeExecutable : executable });
      } catch {
        return Promise.reject(new Error('This host has no coding launcher for ' + runtime));
      }
      const personaText = codexPersona(vaultRoot, lease.contract.persona);
      return adapter.launch({
        workspace,
        prompt: codingPrompt(lease, personaText),
        model,
        ...(runtime === 'claude-code' ? { outputSchema: BUILDER_REPORT_SCHEMA } : {}),
        isolation,
        protectedPaths: [vaultRoot, lease.coding?.checkout ?? '/', state],
        env: {},
        signal,
        onLog: () => undefined,
        timeoutMs: leaseBudgetMs(lease),
      });
    },
  };
}
