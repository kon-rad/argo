import { execFile } from 'node:child_process';
import { lstatSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { z } from 'zod';
import type { CredentialProbeStatus, ToolProbeStatus } from '@secondbrain/contracts/hosts';

const execFileAsync = promisify(execFile);

const envVarName = z.string().regex(/^[A-Z_][A-Z0-9_]*$/);

export const credentialEntrySchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('gh-cli'),
    user: z.string().regex(/^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,37}[a-zA-Z0-9])?$/),
    injectAs: envVarName.optional(),
  }),
  z.strictObject({
    kind: z.literal('ssh-host'),
    host: z.string().min(1).max(255).regex(/^[^\s\0]+$/),
    testCmd: z.string().min(1).max(256).optional(),
  }),
  z.strictObject({
    kind: z.literal('env-file'),
    path: z.string().regex(/^\/[^\r\n\0]+$/),
    key: envVarName,
    injectAs: envVarName.optional(),
  }),
  z.strictObject({
    kind: z.literal('keychain'),
    service: z.string().min(1).max(255),
    account: z.string().min(1).max(255).optional(),
    injectAs: envVarName.optional(),
  }),
]);

export type CredentialEntry = z.infer<typeof credentialEntrySchema>;

export const credentialMapSchema = z.record(
  z.string().regex(/^[a-z][a-z0-9._-]{0,63}$/),
  credentialEntrySchema,
);

export type CredentialMap = z.infer<typeof credentialMapSchema>;

export interface CommandExecutionResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export type CommandRunner = (
  file: string,
  args: readonly string[],
  timeoutMs: number,
) => Promise<CommandExecutionResult>;

async function defaultCommandRunner(
  file: string,
  args: readonly string[],
  timeoutMs: number,
): Promise<CommandExecutionResult> {
  try {
    const { stdout, stderr } = await execFileAsync(file, [...args], {
      timeout: timeoutMs,
      encoding: 'utf8',
      maxBuffer: 256 * 1024,
    });
    return { exitCode: 0, stdout: String(stdout), stderr: String(stderr) };
  } catch (err) {
    const e = err as { code?: number | string; stdout?: string; stderr?: string };
    return {
      exitCode: typeof e.code === 'number' ? e.code : 1,
      stdout: typeof e.stdout === 'string' ? e.stdout : '',
      stderr: typeof e.stderr === 'string' ? e.stderr : String(e.code ?? 'error'),
    };
  }
}

export class CredentialStoreError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CredentialStoreError';
  }
}

function assertOwnerOnlyFile(filePath: string, label: string): void {
  const stat = lstatSync(filePath);
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new CredentialStoreError(`${label} must be a regular file`);
  }
  if ((stat.mode & 0o077) !== 0) {
    throw new CredentialStoreError(
      `${label} has insecure permissions (${(stat.mode & 0o777).toString(8)}); must be owner-only (0600)`,
    );
  }
}

function parseEnvFileValue(content: string, key: string): string | null {
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const stripped = line.startsWith('export ') ? line.slice('export '.length).trim() : line;
    const eq = stripped.indexOf('=');
    if (eq <= 0) continue;
    const k = stripped.slice(0, eq).trim();
    if (k !== key) continue;
    let value = stripped.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
      (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
    ) {
      value = value.slice(1, -1);
    }
    return value.length > 0 ? value : null;
  }
  return null;
}

export function defaultCredentialsPath(): string {
  return join(homedir(), '.secondbrain', 'node', 'credentials.json');
}

export interface CredentialResolverOptions {
  filePath?: string;
  runner?: CommandRunner;
  platform?: NodeJS.Platform;
  timeoutMs?: number;
}

/**
 * Host-side Tier-3 credential resolver (coordinator-only).
 * Reads ~/.secondbrain/node/credentials.json (mode 0600), probes readiness without
 * ever returning or logging secret values, and resolves env vars strictly for
 * coordinator-owned exec commands.
 */
export class CredentialResolver {
  private readonly filePath: string;
  private readonly runner: CommandRunner;
  private readonly platform: NodeJS.Platform;
  private readonly timeoutMs: number;

  constructor(options: CredentialResolverOptions = {}) {
    this.filePath = options.filePath ?? defaultCredentialsPath();
    this.runner = options.runner ?? defaultCommandRunner;
    this.platform = options.platform ?? process.platform;
    this.timeoutMs = options.timeoutMs ?? 5_000;
  }

  /**
   * Loads and validates the local credential map.
   * Refuses group/world-readable files (mode & 0o077 !== 0).
   * Returns an empty map if the file does not exist yet.
   */
  loadMap(): CredentialMap {
    let stat;
    try {
      stat = lstatSync(this.filePath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return {};
      throw new CredentialStoreError('Failed to stat credential map');
    }
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw new CredentialStoreError('Credential map must be a regular file');
    }
    if ((stat.mode & 0o077) !== 0) {
      throw new CredentialStoreError(
        `Credential map has insecure permissions (${(stat.mode & 0o777).toString(8)}); must be owner-only (0600)`,
      );
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(this.filePath, 'utf8'));
    } catch {
      throw new CredentialStoreError('Credential map is not valid JSON');
    }
    const result = credentialMapSchema.safeParse(parsed);
    if (!result.success) {
      throw new CredentialStoreError('Credential map contains invalid entries');
    }
    return result.data;
  }

  /**
   * Probes whether a logical credentialRef is ready on this host.
   * NEVER returns or logs secret values.
   */
  async probe(ref: string): Promise<CredentialProbeStatus> {
    const map = this.loadMap();
    const entry = map[ref];
    if (!entry) return 'missing';

    switch (entry.kind) {
      case 'gh-cli': {
        const res = await this.runner(
          'gh',
          ['auth', 'token', '--hostname', 'github.com', '--user', entry.user],
          this.timeoutMs,
        );
        if (res.exitCode === 0 && res.stdout.trim().length > 0) return 'ready';
        if (/expired|re-auth|refresh/i.test(res.stderr)) return 'expired';
        return 'missing';
      }
      case 'ssh-host': {
        const res = await this.runner(
          'ssh',
          ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=5', entry.host, entry.testCmd ?? 'true'],
          Math.max(this.timeoutMs, 6_000),
        );
        return res.exitCode === 0 ? 'ready' : 'missing';
      }
      case 'env-file': {
        try {
          assertOwnerOnlyFile(entry.path, `Env file for ${ref}`);
        } catch (err) {
          if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return 'missing';
          return 'error';
        }
        try {
          const content = readFileSync(entry.path, 'utf8');
          const value = parseEnvFileValue(content, entry.key);
          return value !== null ? 'ready' : 'missing';
        } catch {
          return 'error';
        }
      }
      case 'keychain': {
        if (this.platform !== 'darwin') return 'missing';
        const args = ['find-generic-password', '-s', entry.service];
        if (entry.account) args.push('-a', entry.account);
        args.push('-w');
        const res = await this.runner('security', args, this.timeoutMs);
        return res.exitCode === 0 && res.stdout.trim().length > 0 ? 'ready' : 'missing';
      }
    }
  }

  async probeAll(refs: readonly string[]): Promise<Record<string, CredentialProbeStatus>> {
    // Validate map permissions once up front (fail fast on insecure credentials.json).
    this.loadMap();
    const out: Record<string, CredentialProbeStatus> = {};
    for (const ref of refs) {
      out[ref] = await this.probe(ref);
    }
    return out;
  }

  /**
   * Coordinator-only: resolves the requested credentialRefs into environment variables
   * to inject into a pinned child process. Throws if any ref is missing or fails.
   */
  async resolveEnv(refs: readonly string[]): Promise<Record<string, string>> {
    if (refs.length === 0) return {};
    const map = this.loadMap();
    const env: Record<string, string> = {};

    for (const ref of refs) {
      const entry = map[ref];
      if (!entry) {
        throw new CredentialStoreError(`Missing credentialRef in local map: ${ref}`);
      }
      switch (entry.kind) {
        case 'gh-cli': {
          const res = await this.runner(
            'gh',
            ['auth', 'token', '--hostname', 'github.com', '--user', entry.user],
            this.timeoutMs,
          );
          const token = res.stdout.trim();
          if (res.exitCode !== 0 || !token) {
            throw new CredentialStoreError(`Failed to resolve gh-cli credentialRef: ${ref}`);
          }
          env[entry.injectAs ?? 'GH_TOKEN'] = token;
          break;
        }
        case 'ssh-host': {
          const res = await this.runner(
            'ssh',
            ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=5', entry.host, entry.testCmd ?? 'true'],
            Math.max(this.timeoutMs, 6_000),
          );
          if (res.exitCode !== 0) {
            throw new CredentialStoreError(`SSH host probe failed for credentialRef: ${ref}`);
          }
          break;
        }
        case 'env-file': {
          try {
            assertOwnerOnlyFile(entry.path, `Env file for ${ref}`);
          } catch (err) {
            if (err instanceof CredentialStoreError) throw err;
            throw new CredentialStoreError(`Missing env file for credentialRef: ${ref}`);
          }
          const content = readFileSync(entry.path, 'utf8');
          const value = parseEnvFileValue(content, entry.key);
          if (value === null) {
            throw new CredentialStoreError(`Missing key ${entry.key} for credentialRef: ${ref}`);
          }
          env[entry.injectAs ?? entry.key] = value;
          break;
        }
        case 'keychain': {
          if (this.platform !== 'darwin') {
            throw new CredentialStoreError(`Keychain resolver unsupported on ${this.platform} for ${ref}`);
          }
          const args = ['find-generic-password', '-s', entry.service];
          if (entry.account) args.push('-a', entry.account);
          args.push('-w');
          const res = await this.runner('security', args, this.timeoutMs);
          const value = res.stdout.trim();
          if (res.exitCode !== 0 || !value) {
            throw new CredentialStoreError(`Missing keychain item for credentialRef: ${ref}`);
          }
          env[entry.injectAs ?? entry.service] = value;
          break;
        }
      }
    }

    return env;
  }
}

export async function probeTools(
  tools: readonly string[],
  runner: CommandRunner = defaultCommandRunner,
): Promise<Record<string, ToolProbeStatus>> {
  const out: Record<string, ToolProbeStatus> = {};
  for (const tool of tools) {
    if (!/^[a-zA-Z0-9._-]+$/.test(tool)) {
      out[tool] = 'error';
      continue;
    }
    const res = await runner('which', [tool], 3_000);
    out[tool] = res.exitCode === 0 && res.stdout.trim().length > 0 ? 'ok' : 'missing';
  }
  return out;
}
