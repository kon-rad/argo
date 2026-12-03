import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { chmod, lstat, mkdir, open, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import type { NodeFailurePhase } from '@secondbrain/contracts/hosts';
import { vaultPath } from '@secondbrain/contracts/tasks';
import type { HarnessAdapter } from './harness-adapter.js';
import type { SandboxIsolation } from './os-sandbox.js';
import { ScopedVault, VaultScopeError } from './vault-scope.js';
import type { WorkspaceManager } from './workspace-manager.js';

const DEFAULT_MAX_ARTIFACT_BYTES = 262_144;

const SECRET_EXACT_NAMES = new Set(['.env', 'auth.json', '.credentials.json']);

const SECRET_CONTENT_PATTERNS: readonly RegExp[] = [
  /\b(?:hca|sbb|sbn)_[A-Za-z0-9_-]{8,}/,
  /\b(?:ghp_|gho_|github_pat_)[A-Za-z0-9_]{16,}/,
  /\bsk-[A-Za-z0-9_-]{16,}/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{16,}/i,
  /\b(?:api_key|secret_key|private_key|access_token|password)\s*[:=]\s*['"]?[A-Za-z0-9._~+/=-]{12,}/i,
];

function sha256Buf(data: Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

function sha256Text(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function withinRoot(path: string, root: string): boolean {
  return path === root || path.startsWith(root + '/');
}

function withinAnyRoot(path: string, roots: readonly string[]): boolean {
  return roots.some(root => withinRoot(path, root));
}

/**
 * Returns true when any path segment or filename matches a prohibited secret file
 * (`.env`, `.env.*`, `*.key`, `*.pem`, `auth.json`, `.credentials.json`).
 */
export function isSecretFilename(relPath: string): boolean {
  const parts = relPath.split('/').filter(Boolean);
  for (const part of parts) {
    const lower = part.toLowerCase();
    if (SECRET_EXACT_NAMES.has(lower)) return true;
    if (lower.startsWith('.env.')) return true;
    if (lower.endsWith('.key') || lower.endsWith('.pem')) return true;
  }
  const name = basename(relPath).toLowerCase();
  return SECRET_EXACT_NAMES.has(name) || name.startsWith('.env.') || name.endsWith('.key') || name.endsWith('.pem');
}

/**
 * Returns true when file content contains high-confidence secret material.
 */
export function containsSecretPattern(content: string): boolean {
  return SECRET_CONTENT_PATTERNS.some(pattern => pattern.test(content));
}

export type VaultLauncher = (ctx: {
  workspace: string;
  prompt: string;
  signal: AbortSignal;
  onLog: (line: string) => void;
}) => Promise<{ report: string; summary: string }>;

export interface VaultArtifact {
  text: string;
  sha256: string;
  bytes: number;
}

export interface VaultConflict {
  path: string;
  expectedSha256: string | null;
  actualSha256: string | null;
}

export interface VaultReadOptions {
  vaultRoot: string;
  workspaceManager: WorkspaceManager;
  cardId: string;
  attemptId: string;
  persona: string;
  readRoots: readonly string[];
  agentVaultReadRoots?: readonly string[];
  prompt: string;
  model?: string;
  adapter?: HarnessAdapter;
  launcher?: VaultLauncher;
  isolation?: SandboxIsolation;
  env?: NodeJS.ProcessEnv;
  protectedPaths?: string[];
  signal?: AbortSignal;
  onLog?: (line: string) => void;
  maxArtifactBytes?: number;
}

export type VaultReadResult =
  | {
      outcome: 'succeeded';
      runId: string;
      artifact: VaultArtifact;
      summary: string;
      copiedFiles: string[];
    }
  | {
      outcome: 'failed';
      runId: string | null;
      failurePhase: NodeFailurePhase;
      reason: string;
    };

export interface VaultWriteCommitInfo {
  vaultRoot: string;
  persona: string;
  cardId: string;
  title?: string;
  changedFiles: string[];
  deletedFiles: string[];
}

export interface VaultWriteOptions {
  vaultRoot: string;
  workspaceManager: WorkspaceManager;
  cardId: string;
  attemptId: string;
  persona: string;
  readRoots: readonly string[];
  writeRoots: readonly string[];
  agentVaultReadRoots?: readonly string[];
  agentVaultWriteRoots?: readonly string[];
  prompt: string;
  title?: string;
  model?: string;
  adapter?: HarnessAdapter;
  launcher?: VaultLauncher;
  isolation?: SandboxIsolation;
  env?: NodeJS.ProcessEnv;
  protectedPaths?: string[];
  signal?: AbortSignal;
  onLog?: (line: string) => void;
  commit?: (info: VaultWriteCommitInfo) => Promise<string | void>;
  maxArtifactBytes?: number;
}

export type VaultWriteResult =
  | {
      outcome: 'succeeded';
      runId: string;
      artifact: VaultArtifact;
      summary: string;
      changedFiles: string[];
      deletedFiles: string[];
      commitSha?: string;
    }
  | {
      outcome: 'failed';
      runId: string | null;
      failurePhase: NodeFailurePhase;
      reason: string;
      conflicts?: VaultConflict[];
    };

async function lockTreeReadOnly(targetPath: string): Promise<void> {
  const info = await lstat(targetPath);
  if (info.isSymbolicLink()) return;
  if (info.isDirectory()) {
    const entries = await readdir(targetPath);
    for (const entry of entries) {
      await lockTreeReadOnly(join(targetPath, entry));
    }
    await chmod(targetPath, 0o500);
  } else {
    await chmod(targetPath, 0o400);
  }
}

async function copyTreeSafe(
  scopedVault: ScopedVault,
  vaultRoot: string,
  roots: readonly string[],
  destination: string,
  options: {
    fileMode: number;
    skipPaths?: (rel: string) => boolean;
    allowMissingRoot?: boolean;
    recordHashes?: Map<string, string>;
  },
): Promise<string[]> {
  const copied: string[] = [];

  const visit = async (rel: string, isRoot: boolean): Promise<void> => {
    if (isSecretFilename(rel)) {
      if (isRoot) {
        throw new VaultScopeError('outside-scope', `Refused secret path '${rel}'`);
      }
      return;
    }
    if (options.skipPaths?.(rel)) return;

    const abs = join(vaultRoot, rel);
    const info = await lstat(abs).catch(() => null);
    if (!info) {
      if (options.allowMissingRoot && isRoot) {
        // Root does not exist yet in the live vault; create directory in workspace so harness can write inside it.
        if (!basename(rel).includes('.')) {
          await mkdir(join(destination, rel), { recursive: true, mode: 0o700 });
        } else {
          await mkdir(dirname(join(destination, rel)), { recursive: true, mode: 0o700 });
        }
        return;
      }
      throw new VaultScopeError('missing', `${rel} does not exist`);
    }
    if (info.isSymbolicLink()) {
      throw new VaultScopeError('symlink', `${rel} is a symbolic link`);
    }
    if (info.isDirectory()) {
      await mkdir(join(destination, rel), { recursive: true, mode: 0o700 });
      const entries = (await readdir(abs)).sort();
      for (const name of entries) {
        await visit(`${rel}/${name}`, false);
      }
      return;
    }

    const data = await scopedVault.read(rel);
    const target = join(destination, rel);
    await mkdir(dirname(target), { recursive: true, mode: 0o700 });
    const file = await open(target, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, options.fileMode);
    try {
      await file.writeFile(data);
    } finally {
      await file.close();
    }
    if (options.recordHashes) {
      options.recordHashes.set(rel, sha256Buf(data));
    }
    copied.push(rel);
  };

  for (const root of [...roots].sort()) {
    await visit(root, true);
  }
  return copied;
}

async function collectStagedFiles(workspaceDir: string): Promise<Map<string, Buffer>> {
  const files = new Map<string, Buffer>();

  const walk = async (relPrefix: string): Promise<void> => {
    const dir = relPrefix ? join(workspaceDir, relPrefix) : workspaceDir;
    const entries = (await readdir(dir)).sort();
    for (const entry of entries) {
      const rel = relPrefix ? `${relPrefix}/${entry}` : entry;
      const abs = join(workspaceDir, rel);
      const info = await lstat(abs);
      if (info.isSymbolicLink()) {
        throw new VaultScopeError('symlink', `Staged path '${rel}' is a symbolic link`);
      }
      if (info.isDirectory()) {
        await walk(rel);
      } else if (info.isFile()) {
        files.set(rel, await readFile(abs));
      } else {
        throw new VaultScopeError('not-regular', `Staged path '${rel}' is not a regular file`);
      }
    }
  };

  await walk('');
  return files;
}

async function runHarnessOrLauncher(opts: {
  workspace: string;
  prompt: string;
  model?: string;
  adapter?: HarnessAdapter;
  launcher?: VaultLauncher;
  isolation: SandboxIsolation;
  env?: NodeJS.ProcessEnv;
  protectedPaths?: string[];
  signal: AbortSignal;
  onLog: (line: string) => void;
}): Promise<{ report: string; summary: string }> {
  if (opts.launcher) {
    return opts.launcher({
      workspace: opts.workspace,
      prompt: opts.prompt,
      signal: opts.signal,
      onLog: opts.onLog,
    });
  }
  if (!opts.adapter) {
    throw new Error('Either launcher or adapter must be provided');
  }
  const launched = await opts.adapter.launch({
    workspace: opts.workspace,
    prompt: opts.prompt,
    model: opts.model ?? '',
    isolation: opts.isolation,
    protectedPaths: opts.protectedPaths ?? [],
    env: opts.env ?? {},
    signal: opts.signal,
    onLog: opts.onLog,
  });
  return launched.done;
}

function validateVaultPaths(paths: readonly string[], label: string): string | null {
  for (const p of paths) {
    if (!vaultPath.safeParse(p).success) {
      return `Invalid ${label} path '${p}'`;
    }
    if (isSecretFilename(p)) {
      return `Refused secret ${label} path '${p}'`;
    }
  }
  return null;
}

/**
 * Executes a `vault-read` (research) attempt in a read-only staged workspace.
 * Copies only `readRoots` via `ScopedVault`, refuses secret files, locks workspace `0500`/`0400`,
 * runs the harness/launcher, verifies the report artifact SHA-256, and cleans up via `completeRun`.
 */
export async function runVaultReadAttempt(opts: VaultReadOptions): Promise<VaultReadResult> {
  const pathErr = validateVaultPaths(opts.readRoots, 'vault.read');
  if (pathErr) {
    return { outcome: 'failed', runId: null, failurePhase: 'authorization', reason: pathErr };
  }
  if (opts.agentVaultReadRoots) {
    const denied = opts.readRoots.filter(p => !withinAnyRoot(p, opts.agentVaultReadRoots!));
    if (denied.length > 0) {
      return {
        outcome: 'failed',
        runId: null,
        failurePhase: 'authorization',
        reason: `Persona '${opts.persona}' is not granted vault read path: ${denied.join(', ')}`,
      };
    }
  }

  const run = await opts.workspaceManager.prepareRun({
    cardId: opts.cardId,
    attemptId: opts.attemptId,
    persona: opts.persona,
    type: 'ticket',
    subtype: 'vault-read',
    workspaceMode: 'temp-readonly',
  });

  const maxBytes = opts.maxArtifactBytes ?? DEFAULT_MAX_ARTIFACT_BYTES;
  const signal = opts.signal ?? new AbortController().signal;
  const onLog = opts.onLog ?? (() => undefined);

  try {
    const scopedVault = new ScopedVault(opts.vaultRoot, { read: opts.readRoots, write: [] });
    const copiedFiles = await copyTreeSafe(scopedVault, opts.vaultRoot, opts.readRoots, run.workspaceDir, {
      fileMode: 0o400,
    });
    await lockTreeReadOnly(run.workspaceDir);
    await opts.workspaceManager.updateRunMeta(run.runId, { state: 'running' });

    const { report, summary } = await runHarnessOrLauncher({
      workspace: run.workspaceDir,
      prompt: opts.prompt,
      model: opts.model,
      adapter: opts.adapter,
      launcher: opts.launcher,
      isolation: opts.isolation ?? 'sandboxed-offline',
      env: opts.env,
      protectedPaths: [opts.vaultRoot, ...(opts.protectedPaths ?? [])],
      signal,
      onLog,
    });

    const bytes = Buffer.byteLength(report, 'utf8');
    if (bytes === 0 || bytes > maxBytes) {
      await opts.workspaceManager.completeRun(run.runId, 'failed');
      return {
        outcome: 'failed',
        runId: run.runId,
        failurePhase: 'publication',
        reason: `Report artifact size ${bytes} bytes is outside allowed bounds (1..${maxBytes})`,
      };
    }

    const sha256 = sha256Text(report);
    await writeFile(join(run.artifactsDir, 'report.md'), report, { mode: 0o600 });
    await opts.workspaceManager.completeRun(run.runId, 'succeeded');

    return {
      outcome: 'succeeded',
      runId: run.runId,
      artifact: { text: report, sha256, bytes },
      summary,
      copiedFiles,
    };
  } catch (err) {
    const failurePhase: NodeFailurePhase = err instanceof VaultScopeError ? 'preflight' : 'execution';
    await opts.workspaceManager.completeRun(run.runId, 'failed').catch(() => undefined);
    return {
      outcome: 'failed',
      runId: run.runId,
      failurePhase,
      reason: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * Executes a `vault-write` attempt in an isolated staging workspace with claim-time SHA-256 snapshot,
 * secret/symlink validation, and optimistic conflict-checked apply back to the live vault.
 */
export async function runVaultWriteAttempt(opts: VaultWriteOptions): Promise<VaultWriteResult> {
  if (opts.writeRoots.length === 0) {
    return {
      outcome: 'failed',
      runId: null,
      failurePhase: 'authorization',
      reason: 'vault-write requires at least one write root',
    };
  }

  const readPathErr = validateVaultPaths(opts.readRoots, 'vault.read');
  if (readPathErr) {
    return { outcome: 'failed', runId: null, failurePhase: 'authorization', reason: readPathErr };
  }
  const writePathErr = validateVaultPaths(opts.writeRoots, 'vault.write');
  if (writePathErr) {
    return { outcome: 'failed', runId: null, failurePhase: 'authorization', reason: writePathErr };
  }

  if (opts.agentVaultWriteRoots) {
    const denied = opts.writeRoots.filter(p => !withinAnyRoot(p, opts.agentVaultWriteRoots!));
    if (denied.length > 0) {
      return {
        outcome: 'failed',
        runId: null,
        failurePhase: 'authorization',
        reason: `Persona '${opts.persona}' is not granted vault write path: ${denied.join(', ')}`,
      };
    }
  }
  if (opts.agentVaultReadRoots) {
    const allowedReads = [...opts.agentVaultReadRoots, ...(opts.agentVaultWriteRoots ?? [])];
    const denied = opts.readRoots.filter(p => !withinAnyRoot(p, allowedReads));
    if (denied.length > 0) {
      return {
        outcome: 'failed',
        runId: null,
        failurePhase: 'authorization',
        reason: `Persona '${opts.persona}' is not granted vault read path: ${denied.join(', ')}`,
      };
    }
  }

  const run = await opts.workspaceManager.prepareRun({
    cardId: opts.cardId,
    attemptId: opts.attemptId,
    persona: opts.persona,
    type: 'ticket',
    subtype: 'vault-write',
    workspaceMode: 'scoped-vault',
  });

  const maxBytes = opts.maxArtifactBytes ?? DEFAULT_MAX_ARTIFACT_BYTES;
  const signal = opts.signal ?? new AbortController().signal;
  const onLog = opts.onLog ?? (() => undefined);

  const baseWriteHashes = new Map<string, string>();
  const baseReadOnlyHashes = new Map<string, string>();

  try {
    const scopedVault = new ScopedVault(opts.vaultRoot, {
      read: opts.readRoots,
      write: opts.writeRoots,
    });

    // Stage read-only roots (skipping anything also covered by writeRoots).
    if (opts.readRoots.length > 0) {
      await copyTreeSafe(scopedVault, opts.vaultRoot, opts.readRoots, run.workspaceDir, {
        fileMode: 0o400,
        skipPaths: rel => withinAnyRoot(rel, opts.writeRoots),
        recordHashes: baseReadOnlyHashes,
      });
    }

    // Stage writable roots and record claim-time SHA-256 snapshot.
    await copyTreeSafe(scopedVault, opts.vaultRoot, opts.writeRoots, run.workspaceDir, {
      fileMode: 0o600,
      allowMissingRoot: true,
      recordHashes: baseWriteHashes,
    });

    await opts.workspaceManager.updateRunMeta(run.runId, { state: 'running' });

    let harnessOutput: { report: string; summary: string };
    try {
      harnessOutput = await runHarnessOrLauncher({
        workspace: run.workspaceDir,
        prompt: opts.prompt,
        model: opts.model,
        adapter: opts.adapter,
        launcher: opts.launcher,
        isolation: opts.isolation ?? 'sandboxed-offline',
        env: opts.env,
        protectedPaths: [opts.vaultRoot, ...(opts.protectedPaths ?? [])],
        signal,
        onLog,
      });
    } catch (execErr) {
      await opts.workspaceManager.completeRun(run.runId, 'failed').catch(() => undefined);
      return {
        outcome: 'failed',
        runId: run.runId,
        failurePhase: 'execution',
        reason: execErr instanceof Error ? execErr.message : String(execErr),
      };
    }

    // Validate staged files: no symlinks, all changes within writeRoots, zero secrets.
    let stagedFiles: Map<string, Buffer>;
    try {
      stagedFiles = await collectStagedFiles(run.workspaceDir);
    } catch (scanErr) {
      await opts.workspaceManager.completeRun(run.runId, 'failed').catch(() => undefined);
      return {
        outcome: 'failed',
        runId: run.runId,
        failurePhase: 'publication',
        reason: scanErr instanceof Error ? scanErr.message : String(scanErr),
      };
    }

    const toWrite: { rel: string; data: Buffer }[] = [];
    const toDelete: string[] = [];

    for (const [rel, data] of stagedFiles) {
      if (isSecretFilename(rel)) {
        await opts.workspaceManager.completeRun(run.runId, 'failed').catch(() => undefined);
        return {
          outcome: 'failed',
          runId: run.runId,
          failurePhase: 'publication',
          reason: `Refused secret filename in staged output: '${rel}'`,
        };
      }

      if (!withinAnyRoot(rel, opts.writeRoots)) {
        const origReadHash = baseReadOnlyHashes.get(rel);
        if (origReadHash === undefined || sha256Buf(data) !== origReadHash) {
          await opts.workspaceManager.completeRun(run.runId, 'failed').catch(() => undefined);
          return {
            outcome: 'failed',
            runId: run.runId,
            failurePhase: 'authorization',
            reason: `Staged write escapes granted vault.write scope: '${rel}'`,
          };
        }
        continue;
      }

      const nextHash = sha256Buf(data);
      const prevHash = baseWriteHashes.get(rel);
      if (prevHash !== nextHash) {
        if (containsSecretPattern(data.toString('utf8'))) {
          await opts.workspaceManager.completeRun(run.runId, 'failed').catch(() => undefined);
          return {
            outcome: 'failed',
            runId: run.runId,
            failurePhase: 'publication',
            reason: `Refused secret content detected in '${rel}'`,
          };
        }
        toWrite.push({ rel, data });
      }
    }

    for (const rel of baseReadOnlyHashes.keys()) {
      if (!stagedFiles.has(rel)) {
        await opts.workspaceManager.completeRun(run.runId, 'failed').catch(() => undefined);
        return {
          outcome: 'failed',
          runId: run.runId,
          failurePhase: 'authorization',
          reason: `Staged run deleted read-only file outside vault.write: '${rel}'`,
        };
      }
    }

    for (const rel of baseWriteHashes.keys()) {
      if (!stagedFiles.has(rel)) {
        toDelete.push(rel);
      }
    }

    // Optimistic conflict check before touching live vault.
    const conflicts: VaultConflict[] = [];
    for (const { rel } of toWrite) {
      const expected = baseWriteHashes.get(rel) ?? null;
      const live = await scopedVault.digest(rel);
      if (live !== expected) {
        conflicts.push({ path: rel, expectedSha256: expected, actualSha256: live });
      }
    }
    for (const rel of toDelete) {
      const expected = baseWriteHashes.get(rel) ?? null;
      const live = await scopedVault.digest(rel);
      if (live !== expected) {
        conflicts.push({ path: rel, expectedSha256: expected, actualSha256: live });
      }
    }

    if (conflicts.length > 0) {
      await writeFile(
        join(run.artifactsDir, 'conflicts.json'),
        JSON.stringify({ conflicts }, null, 2) + '\n',
        { mode: 0o600 },
      );
      await opts.workspaceManager.completeRun(run.runId, 'failed');
      return {
        outcome: 'failed',
        runId: run.runId,
        failurePhase: 'conflict',
        reason: `Live vault files changed since claim: ${conflicts.map(c => c.path).join(', ')}`,
        conflicts,
      };
    }

    // Apply writes atomically via ScopedVault.write (re-checks digest under lock file).
    const changedFiles: string[] = [];
    try {
      for (const { rel, data } of toWrite) {
        await scopedVault.write(rel, data, baseWriteHashes.get(rel) ?? null);
        changedFiles.push(rel);
      }
      for (const rel of toDelete) {
        const live = await scopedVault.digest(rel);
        const expected = baseWriteHashes.get(rel) ?? null;
        if (live !== expected) {
          throw new VaultScopeError('conflict', `${rel} changed before delete`);
        }
        await rm(join(opts.vaultRoot, rel));
      }
    } catch (applyErr) {
      if (applyErr instanceof VaultScopeError && applyErr.code === 'conflict') {
        await opts.workspaceManager.completeRun(run.runId, 'failed').catch(() => undefined);
        return {
          outcome: 'failed',
          runId: run.runId,
          failurePhase: 'conflict',
          reason: applyErr.message,
          conflicts,
        };
      }
      throw applyErr;
    }

    let commitSha: string | undefined;
    if (opts.commit && (changedFiles.length > 0 || toDelete.length > 0)) {
      const sha = await opts.commit({
        vaultRoot: opts.vaultRoot,
        persona: opts.persona,
        cardId: opts.cardId,
        title: opts.title,
        changedFiles,
        deletedFiles: toDelete,
      });
      if (typeof sha === 'string' && sha) commitSha = sha;
    }

    const report = harnessOutput.report;
    const bytes = Buffer.byteLength(report, 'utf8');
    if (bytes === 0 || bytes > maxBytes) {
      await opts.workspaceManager.completeRun(run.runId, 'failed');
      return {
        outcome: 'failed',
        runId: run.runId,
        failurePhase: 'publication',
        reason: `Report artifact size ${bytes} bytes is outside allowed bounds (1..${maxBytes})`,
      };
    }

    const sha256 = sha256Text(report);
    await writeFile(join(run.artifactsDir, 'report.md'), report, { mode: 0o600 });
    await opts.workspaceManager.completeRun(run.runId, 'succeeded');

    return {
      outcome: 'succeeded',
      runId: run.runId,
      artifact: { text: report, sha256, bytes },
      summary: harnessOutput.summary,
      changedFiles,
      deletedFiles: toDelete,
      ...(commitSha ? { commitSha } : {}),
    };
  } catch (err) {
    const failurePhase: NodeFailurePhase = err instanceof VaultScopeError ? 'preflight' : 'publication';
    await opts.workspaceManager.completeRun(run.runId, 'failed').catch(() => undefined);
    return {
      outcome: 'failed',
      runId: run.runId,
      failurePhase,
      reason: err instanceof Error ? err.message : String(err),
    };
  }
}
