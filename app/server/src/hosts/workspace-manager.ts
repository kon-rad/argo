import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import { redactLog, type EnvironmentProfile } from '@secondbrain/contracts/hosts';

const execFileAsync = promisify(execFile);

const SAFE_SEGMENT = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;

export type WorkspaceMode = 'git-worktree' | 'temp-readonly' | 'scoped-vault';
export type RunState = 'preparing' | 'running' | 'succeeded' | 'failed' | 'cancelled' | 'unknown';
export type TerminalRunOutcome = 'succeeded' | 'failed' | 'cancelled' | 'unknown';

export interface RunMeta {
  runId: string;
  cardId: string;
  attemptId: string;
  persona: string;
  type: string;
  subtype: string;
  workspaceMode: WorkspaceMode;
  state: RunState;
  pid: number | null;
  startedAt: string;
  finishedAt: string | null;
}

export interface PrepareRunOptions {
  cardId: string;
  attemptId: string;
  persona: string;
  type: string;
  subtype: string;
  workspaceMode: WorkspaceMode;
  pid?: number | null;
}

export interface PreparedRun {
  runId: string;
  runDir: string;
  workspaceDir: string;
  artifactsDir: string;
  logsDir: string;
  metaPath: string;
  meta: RunMeta;
}

export interface WorkspaceSummary {
  runId: string;
  cardId: string;
  attemptId: string;
  persona: string;
  type: string;
  subtype: string;
  workspaceMode: WorkspaceMode;
  state: RunState;
  hasWorkspace: boolean;
  startedAt: string;
  finishedAt: string | null;
  runDir: string;
}

export interface GcOptions {
  /** Retention for `workspace/` of failed/unknown/cancelled runs (default: 24h). */
  failedRetentionMs?: number;
  /** Retention for full run directories (`meta.json`, `logs/`, `artifacts/`) after terminal finish (default: 7d). */
  logRetentionMs?: number;
  /** Clock override for deterministic testing. */
  nowMs?: number;
}

export interface GcResult {
  prunedWorkspaces: string[];
  prunedRuns: string[];
}

export interface HydrationStepResult {
  name: string;
  durationMs: number;
}

export class HydrationError extends Error {
  readonly failurePhase = 'preflight' as const;
  readonly stepName: string;
  readonly exitCode: number | null;
  readonly output: string;

  constructor(stepName: string, exitCode: number | null, output: string) {
    const summary = redactLog(output.trim() || `exit code ${exitCode ?? 'unknown'}`, 400);
    super(`Environment hydration step '${stepName}' failed: ${summary}`);
    this.name = 'HydrationError';
    this.stepName = stepName;
    this.exitCode = exitCode;
    this.output = redactLog(output, 2000);
  }
}

export function defaultNodeStateRoot(home = homedir()): string {
  return join(home, '.secondbrain', 'node');
}

function assertSafeSegment(value: string, label: string): string {
  if (!SAFE_SEGMENT.test(value)) {
    throw new Error(`Invalid ${label}: ${value}`);
  }
  return value;
}

function resolveContainedPath(baseDir: string, subPath: string): string {
  const base = resolve(baseDir);
  const target = resolve(base, subPath);
  const rel = relative(base, target);
  if (rel.startsWith('..') || rel === '..' || target !== base && !target.startsWith(base + sep)) {
    throw new Error(`Setup step cwd escapes workspace: ${subPath}`);
  }
  return target;
}

async function unlockTree(targetPath: string): Promise<void> {
  const info = await stat(targetPath).catch(() => null);
  if (!info) return;
  await chmod(targetPath, info.isDirectory() ? 0o700 : 0o600).catch(() => undefined);
  if (info.isDirectory()) {
    const entries = await readdir(targetPath).catch(() => []);
    for (const entry of entries) {
      await unlockTree(join(targetPath, entry));
    }
  }
}

async function forceRemoveDir(targetPath: string): Promise<void> {
  try {
    await rm(targetPath, { recursive: true, force: true });
  } catch {
    await unlockTree(targetPath);
    await rm(targetPath, { recursive: true, force: true });
  }
}

/**
 * Runs coordinator-owned `profile.setup` commands sequentially inside `workspace`
 * before any harness launches. Prepends `profile.pathPrepend` and enforces step timeouts.
 * Any failure throws a typed `HydrationError` with `failurePhase: 'preflight'`.
 */
export async function hydrateWorkspace(
  workspace: string,
  profile: EnvironmentProfile | undefined,
  env: NodeJS.ProcessEnv = {},
): Promise<{ steps: HydrationStepResult[] }> {
  const setupSteps = profile?.setup ?? [];
  if (setupSteps.length === 0) return { steps: [] };

  const basePath = env.PATH ?? process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin';
  const prepend = profile?.pathPrepend?.length ? profile.pathPrepend.join(':') : '';
  const mergedPath = prepend ? `${prepend}:${basePath}` : basePath;

  const childEnv: Record<string, string> = {
    HOME: env.HOME ?? process.env.HOME ?? '/tmp',
    TMPDIR: env.TMPDIR ?? process.env.TMPDIR ?? '/tmp',
    PATH: mergedPath,
  };

  for (const [k, v] of Object.entries(env)) {
    if (v !== undefined && k !== 'PATH') childEnv[k] = v;
  }

  for (const entry of profile?.allowedEnv ?? []) {
    const eq = entry.indexOf('=');
    if (eq > 0) {
      childEnv[entry.slice(0, eq)] = entry.slice(eq + 1);
    } else if (env[entry] !== undefined) {
      childEnv[entry] = env[entry]!;
    } else if (process.env[entry] !== undefined) {
      childEnv[entry] = process.env[entry]!;
    }
  }

  const results: HydrationStepResult[] = [];
  for (const step of setupSteps) {
    if (!step.command || step.command.length === 0) continue;
    const [cmd, ...args] = step.command;
    const stepCwd = step.cwd ? resolveContainedPath(workspace, step.cwd) : resolve(workspace);
    const timeoutMs = (step.timeoutSeconds ?? 300) * 1000;
    const started = Date.now();

    try {
      await execFileAsync(cmd!, args, {
        cwd: stepCwd,
        env: childEnv,
        timeout: timeoutMs,
        encoding: 'utf8',
        maxBuffer: 4 * 1024 * 1024,
      });
      results.push({ name: step.name, durationMs: Date.now() - started });
    } catch (err) {
      const e = err as { code?: number | string; stdout?: string; stderr?: string; message?: string };
      const exitCode = typeof e.code === 'number' ? e.code : null;
      const combined = [e.stderr, e.stdout, e.message].filter(Boolean).join('\n');
      throw new HydrationError(step.name, exitCode, combined);
    }
  }

  return { steps: results };
}

export const DEFAULT_FAILED_RETENTION_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_LOG_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Manages the standardized `~/.secondbrain/node/` directory tree on every paired host:
 *   - `<root>/mirrors/<repo-id>.git/`
 *   - `<root>/caches/`
 *   - `<root>/runs/<cardId>_<attemptId>/{meta.json,workspace/,artifacts/,logs/}`
 */
export class WorkspaceManager {
  readonly stateRoot: string;
  readonly mirrorsDir: string;
  readonly cachesDir: string;
  readonly runsDir: string;

  constructor(options: { stateRoot?: string } = {}) {
    this.stateRoot = resolve(options.stateRoot ?? defaultNodeStateRoot());
    this.mirrorsDir = join(this.stateRoot, 'mirrors');
    this.cachesDir = join(this.stateRoot, 'caches');
    this.runsDir = join(this.stateRoot, 'runs');
  }

  mirrorPath(repoId: string): string {
    return join(this.mirrorsDir, `${assertSafeSegment(repoId, 'repoId')}.git`);
  }

  runIdFor(cardId: string, attemptId: string): string {
    return `${assertSafeSegment(cardId, 'cardId')}_${assertSafeSegment(attemptId, 'attemptId')}`;
  }

  runPath(runId: string): string {
    return join(this.runsDir, assertSafeSegment(runId, 'runId'));
  }

  async ensureLayout(): Promise<void> {
    await mkdir(this.stateRoot, { recursive: true, mode: 0o700 });
    await mkdir(this.mirrorsDir, { recursive: true, mode: 0o700 });
    await mkdir(this.cachesDir, { recursive: true, mode: 0o700 });
    await mkdir(this.runsDir, { recursive: true, mode: 0o700 });
  }

  async prepareRun(opts: PrepareRunOptions): Promise<PreparedRun> {
    await this.ensureLayout();
    const runId = this.runIdFor(opts.cardId, opts.attemptId);
    const runDir = this.runPath(runId);
    const workspaceDir = join(runDir, 'workspace');
    const artifactsDir = join(runDir, 'artifacts');
    const logsDir = join(runDir, 'logs');
    const metaPath = join(runDir, 'meta.json');

    await mkdir(runDir, { recursive: true, mode: 0o700 });
    await mkdir(workspaceDir, { recursive: true, mode: 0o700 });
    await mkdir(artifactsDir, { recursive: true, mode: 0o700 });
    await mkdir(logsDir, { recursive: true, mode: 0o700 });

    const meta: RunMeta = {
      runId,
      cardId: opts.cardId,
      attemptId: opts.attemptId,
      persona: opts.persona,
      type: opts.type,
      subtype: opts.subtype,
      workspaceMode: opts.workspaceMode,
      state: 'preparing',
      pid: opts.pid ?? null,
      startedAt: new Date().toISOString(),
      finishedAt: null,
    };

    await writeFile(metaPath, JSON.stringify(meta, null, 2) + '\n', { mode: 0o600 });
    return { runId, runDir, workspaceDir, artifactsDir, logsDir, metaPath, meta };
  }

  async readRunMeta(runId: string): Promise<RunMeta> {
    const metaPath = join(this.runPath(runId), 'meta.json');
    const raw = await readFile(metaPath, 'utf8');
    return JSON.parse(raw) as RunMeta;
  }

  async updateRunMeta(
    runId: string,
    patch: Partial<Pick<RunMeta, 'state' | 'pid' | 'finishedAt'>>,
  ): Promise<RunMeta> {
    const meta = await this.readRunMeta(runId);
    const updated: RunMeta = {
      ...meta,
      ...(patch.state !== undefined ? { state: patch.state } : {}),
      ...(patch.pid !== undefined ? { pid: patch.pid } : {}),
      ...(patch.finishedAt !== undefined ? { finishedAt: patch.finishedAt } : {}),
    };
    const metaPath = join(this.runPath(runId), 'meta.json');
    await writeFile(metaPath, JSON.stringify(updated, null, 2) + '\n', { mode: 0o600 });
    return updated;
  }

  async hydrateWorkspace(
    workspace: string,
    profile: EnvironmentProfile | undefined,
    env: NodeJS.ProcessEnv = {},
  ): Promise<{ steps: HydrationStepResult[] }> {
    return hydrateWorkspace(workspace, profile, {
      SECONDBRAIN_CACHE_DIR: this.cachesDir,
      ...env,
    });
  }

  async completeRun(runId: string, outcome: TerminalRunOutcome): Promise<RunMeta> {
    const updated = await this.updateRunMeta(runId, {
      state: outcome,
      finishedAt: new Date().toISOString(),
    });
    if (outcome === 'succeeded') {
      const workspaceDir = join(this.runPath(runId), 'workspace');
      await forceRemoveDir(workspaceDir);
    }
    return updated;
  }

  async listWorkspaces(): Promise<WorkspaceSummary[]> {
    let entries;
    try {
      entries = await readdir(this.runsDir, { withFileTypes: true });
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return [];
      throw err;
    }

    const summaries: WorkspaceSummary[] = [];
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const runDir = join(this.runsDir, entry.name);
      const metaPath = join(runDir, 'meta.json');
      try {
        const meta = JSON.parse(await readFile(metaPath, 'utf8')) as RunMeta;
        const hasWorkspace = existsSync(join(runDir, 'workspace'));
        summaries.push({
          runId: meta.runId || entry.name,
          cardId: meta.cardId,
          attemptId: meta.attemptId,
          persona: meta.persona,
          type: meta.type,
          subtype: meta.subtype,
          workspaceMode: meta.workspaceMode,
          state: meta.state,
          hasWorkspace,
          startedAt: meta.startedAt,
          finishedAt: meta.finishedAt ?? null,
          runDir,
        });
      } catch {
        // Ignore directories without readable meta.json
      }
    }

    summaries.sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt));
    return summaries;
  }

  async gcWorkspaces(opts: GcOptions = {}): Promise<GcResult> {
    const failedRetentionMs = opts.failedRetentionMs ?? DEFAULT_FAILED_RETENTION_MS;
    const logRetentionMs = opts.logRetentionMs ?? DEFAULT_LOG_RETENTION_MS;
    const nowMs = opts.nowMs ?? Date.now();

    const summaries = await this.listWorkspaces();
    const prunedWorkspaces: string[] = [];
    const prunedRuns: string[] = [];

    for (const run of summaries) {
      const isTerminal =
        run.state === 'succeeded' ||
        run.state === 'failed' ||
        run.state === 'cancelled' ||
        run.state === 'unknown';
      if (!isTerminal || !run.finishedAt) continue;

      const finishedMs = Date.parse(run.finishedAt);
      if (Number.isNaN(finishedMs)) continue;
      const ageMs = nowMs - finishedMs;

      if (ageMs >= logRetentionMs) {
        await forceRemoveDir(run.runDir);
        prunedRuns.push(run.runId);
        continue;
      }

      if (run.hasWorkspace && (run.state === 'succeeded' || ageMs >= failedRetentionMs)) {
        await forceRemoveDir(join(run.runDir, 'workspace'));
        prunedWorkspaces.push(run.runId);
      }
    }

    return { prunedWorkspaces, prunedRuns };
  }
}
