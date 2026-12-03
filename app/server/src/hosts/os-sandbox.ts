import { spawn, type ChildProcess, type StdioOptions } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { accessSync, constants, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';

/**
 * - `sandboxed-offline`: no network at all.
 * - `sandboxed-inference`: no network except one outbound TCP connection target, the loopback port of the
 *   coordinator's provider-only inference broker (`inference-broker.ts`). macOS only; Linux fails closed.
 * - `trusted-worktree`: no network restriction (not used by the host coding runtime).
 */
export type SandboxIsolation = 'sandboxed-offline' | 'sandboxed-inference' | 'trusted-worktree';

/** Accepts only a concrete TCP port number, so nothing else can be spliced into an SBPL rule. */
export function assertBrokerPort(port: unknown): number {
  if (typeof port !== 'number' || !Number.isInteger(port) || port < 1024 || port > 65535) {
    throw new Error('sandboxed-inference needs the broker loopback port');
  }
  return port;
}

export interface SandboxOptions {
  workspace: string;
  isolation: SandboxIsolation;
  /** Paths explicitly denied for both read and write (defaults include ~/.secondbrain, ~/.ssh, ~/.config/gh). */
  deniedPaths?: string[];
  /** Additional read-only host paths for Linux bwrap bind mounts. */
  readOnlyPaths?: string[];
  /** Override platform for unit testing ('darwin' | 'linux'). */
  platform?: NodeJS.Platform;
  /** Directory where temporary macOS Seatbelt (.sb) profile files are written. */
  profileDir?: string;
  /** Override home directory for default denied paths. */
  homeDir?: string;
  /** Whether to also deny `<workspace>/.git` (default: true). */
  denyWorkspaceGit?: boolean;
  /** Loopback port of the inference broker; required for, and only used by, `sandboxed-inference`. */
  brokerPort?: number;
}

export interface SandboxCommand {
  command: string;
  args: string[];
  profilePath?: string;
  cleanup: () => void;
}

export interface SpawnSandboxedOptions extends SandboxOptions {
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  stdio?: StdioOptions;
  detached?: boolean;
}

/**
 * Default sensitive host paths that child agent harnesses must never read or write.
 */
export function defaultDeniedPaths(homeDir = homedir(), extra: readonly string[] = []): string[] {
  const defaults = [
    join(homeDir, '.secondbrain'),
    join(homeDir, '.ssh'),
    join(homeDir, '.config', 'gh'),
  ];
  return [...new Set([...defaults, ...extra].map(p => resolve(p)))];
}

function escapeSbpl(value: string): string {
  return value.replaceAll('\\', '\\\\').replaceAll('"', '\\"');
}

function expandCanonicalPaths(paths: readonly string[]): string[] {
  const out = new Set<string>();
  for (const raw of paths) {
    if (!raw) continue;
    const abs = resolve(raw);
    out.add(abs);
    try {
      const real = realpathSync(abs);
      out.add(real);
    } catch {
      // Path may not exist yet; try resolving parent directory for symlinks (e.g. /var -> /private/var)
      try {
        const parentReal = realpathSync(dirname(abs));
        const base = abs.slice(dirname(abs).length).replace(/^\/+/, '');
        if (base) out.add(join(parentReal, base));
      } catch {
        // Keep resolved path only
      }
    }
  }
  return [...out];
}

function isSameOrChild(childPath: string, parentPath: string): boolean {
  const c = resolve(childPath);
  const p = resolve(parentPath);
  return c === p || c.startsWith(p + sep);
}

function ancestorsOf(target: string): string[] {
  const out: string[] = [];
  let cur = dirname(resolve(target));
  while (true) {
    out.push(cur);
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return out;
}

/**
 * Builds a macOS Seatbelt (SBPL) profile string for `sandbox-exec -f <profile>`.
 * - Allows reads broadly for system binaries/libraries while denying `deniedPaths`.
 * - Denies all writes globally, then allows writes ONLY to `workspace`, `/tmp`, `/private/tmp`, and standard null/tty devices.
 * - Re-allows `workspace` after external `deniedPaths` so workspaces nested under `~/.secondbrain/node/runs/<id>/workspace`
 *   remain accessible while sibling files (e.g. `node.json`, `credentials.json`, `mirrors/`) stay denied.
 * - Adds `(deny network*)` when `isolation === 'sandboxed-offline'`.
 * - For `sandboxed-inference`, adds the same `(deny network*)` and then allows exactly one thing back: an outbound
 *   connection to `localhost:<brokerPort>`. No bind, no inbound, no other port, no DNS, no Unix sockets.
 */
export function buildSeatbeltProfile(opts: {
  workspace: string;
  isolation: SandboxIsolation;
  deniedPaths: readonly string[];
  denyWorkspaceGit?: boolean;
  brokerPort?: number;
}): string {
  const brokerPort = opts.isolation === 'sandboxed-inference' ? assertBrokerPort(opts.brokerPort) : undefined;
  const workspacePaths = expandCanonicalPaths([opts.workspace]);
  const allDenied = expandCanonicalPaths(opts.deniedPaths);

  const externalDenied: string[] = [];
  const internalDenied: string[] = [];

  for (const denied of allDenied) {
    const insideWorkspace = workspacePaths.some(ws => isSameOrChild(denied, ws));
    if (insideWorkspace) {
      internalDenied.push(denied);
    } else {
      externalDenied.push(denied);
    }
  }

  if (opts.denyWorkspaceGit !== false) {
    for (const ws of workspacePaths) {
      internalDenied.push(join(ws, '.git'));
    }
  }

  const uniqueExternal = [...new Set(externalDenied)];
  const uniqueInternal = [...new Set(internalDenied)];

  // Ancestors of workspace that fall inside an externally denied prefix need file-read-metadata
  // so getcwd()/stat() traversal into workspace succeeds without permitting directory listing or file reads.
  const workspaceAncestors = new Set<string>();
  for (const ws of workspacePaths) {
    for (const anc of ancestorsOf(ws)) {
      if (uniqueExternal.some(d => isSameOrChild(anc, d))) {
        workspaceAncestors.add(anc);
      }
    }
  }

  const lines: string[] = [
    '(version 1)',
    '(allow default)',
    '(deny file-write*)',
  ];

  if (uniqueExternal.length > 0) {
    const clauses = uniqueExternal
      .map(p => `(subpath "${escapeSbpl(p)}") (literal "${escapeSbpl(p)}")`)
      .join(' ');
    lines.push(`(deny file-read* file-write* ${clauses})`);
  }

  if (workspaceAncestors.size > 0) {
    const ancClauses = [...workspaceAncestors]
      .map(p => `(literal "${escapeSbpl(p)}")`)
      .join(' ');
    lines.push(`(allow file-read-metadata ${ancClauses})`);
  }

  const wsClauses = workspacePaths
    .map(p => `(subpath "${escapeSbpl(p)}") (literal "${escapeSbpl(p)}")`)
    .join(' ');
  lines.push(`(allow file-read* file-write* ${wsClauses})`);
  lines.push(
    '(allow file-write* (subpath "/tmp") (subpath "/private/tmp") (literal "/dev/null") (literal "/dev/tty") (literal "/dev/dtracehelper"))',
  );

  if (uniqueInternal.length > 0) {
    const clauses = uniqueInternal
      .map(p => `(subpath "${escapeSbpl(p)}") (literal "${escapeSbpl(p)}")`)
      .join(' ');
    lines.push(`(deny file-read* file-write* ${clauses})`);
  }

  if (opts.isolation === 'sandboxed-offline') {
    lines.push('(deny network*)');
  }

  if (brokerPort !== undefined) {
    // Seatbelt's `remote ip` filter only takes `localhost` or `*` as the host; `localhost` is the loopback interface.
    lines.push('(deny network*)');
    lines.push(`(allow network-outbound (remote ip "localhost:${brokerPort}"))`);
  }

  return lines.join('\n') + '\n';
}

/**
 * Builds the OS-level sandbox wrapper command (`sandbox-exec` on macOS, `bwrap` on Linux)
 * for launching any child harness inside `opts.workspace`.
 */
export function buildSandboxCommand(
  cmd: string,
  args: readonly string[],
  opts: SandboxOptions,
): SandboxCommand {
  const platform = opts.platform ?? process.platform;
  const workspace = resolve(opts.workspace);
  const deniedPaths = defaultDeniedPaths(opts.homeDir ?? homedir(), opts.deniedPaths ?? []);

  if (platform === 'darwin') {
    const profile = buildSeatbeltProfile({
      workspace,
      isolation: opts.isolation,
      deniedPaths,
      denyWorkspaceGit: opts.denyWorkspaceGit,
      brokerPort: opts.brokerPort,
    });
    const dir = opts.profileDir ?? tmpdir();
    const profilePath = join(dir, `sb-seatbelt-${process.pid}-${randomBytes(6).toString('hex')}.sb`);
    writeFileSync(profilePath, profile, { mode: 0o600 });
    return {
      command: '/usr/bin/sandbox-exec',
      args: ['-f', profilePath, cmd, ...args],
      profilePath,
      cleanup: () => {
        try {
          rmSync(profilePath, { force: true });
        } catch {
          // ignore cleanup failure
        }
      },
    };
  }

  if (platform === 'linux') {
    if (opts.isolation === 'sandboxed-inference') {
      // bwrap can only give a child all of the host network or none of it. Until a namespace bridge to the broker
      // exists, inference mode is refused here rather than run with general egress.
      throw new Error('sandboxed-inference is not supported on linux');
    }
    const bwrapArgs: string[] = [
      '--die-with-parent',
      '--ro-bind', '/usr', '/usr',
      '--ro-bind', '/bin', '/bin',
      '--ro-bind', '/lib', '/lib',
      '--ro-bind-try', '/lib64', '/lib64',
      '--ro-bind', '/etc', '/etc',
      '--ro-bind-try', '/opt', '/opt',
      '--proc', '/proc',
      '--dev', '/dev',
      '--tmpfs', '/tmp',
    ];

    for (const roPath of opts.readOnlyPaths ?? []) {
      const abs = resolve(roPath);
      bwrapArgs.push('--ro-bind-try', abs, abs);
    }

    bwrapArgs.push('--bind', workspace, workspace);
    bwrapArgs.push('--chdir', workspace);

    if (opts.isolation === 'sandboxed-offline') {
      bwrapArgs.push('--unshare-net');
    }

    bwrapArgs.push('--', cmd, ...args);

    return {
      command: 'bwrap',
      args: bwrapArgs,
      cleanup: () => undefined,
    };
  }

  throw new Error(`OS sandbox is only supported on darwin and linux (got ${platform})`);
}

function findOnPath(binary: string, searchPath = process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin'): boolean {
  if (binary.includes('/')) {
    try {
      accessSync(binary, constants.X_OK);
      return true;
    } catch {
      return false;
    }
  }
  for (const dir of searchPath.split(':')) {
    if (!dir) continue;
    try {
      accessSync(join(dir, binary), constants.X_OK);
      return true;
    } catch {
      // continue
    }
  }
  return false;
}

/**
 * Returns true if the OS sandbox binary (`sandbox-exec` on macOS, `bwrap` on Linux) is available.
 */
export function isSandboxAvailable(platform: NodeJS.Platform = process.platform): boolean {
  if (platform === 'darwin') {
    return findOnPath('/usr/bin/sandbox-exec');
  }
  if (platform === 'linux') {
    return findOnPath('bwrap');
  }
  return false;
}

/**
 * Spawns `cmd` with `args` inside the platform OS sandbox (`sandbox-exec` or `bwrap`).
 * Automatically cleans up any generated profile file when the child exits or errors.
 */
export function spawnSandboxed(
  cmd: string,
  args: readonly string[],
  opts: SpawnSandboxedOptions,
): { child: ChildProcess; cleanup: () => void; sandbox: SandboxCommand } {
  const sandbox = buildSandboxCommand(cmd, args, opts);
  const child = spawn(sandbox.command, sandbox.args, {
    cwd: opts.cwd ?? resolve(opts.workspace),
    env: opts.env,
    stdio: opts.stdio ?? ['ignore', 'pipe', 'pipe'],
    detached: opts.detached ?? false,
  });

  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    sandbox.cleanup();
  };
  child.once('close', cleanup);
  child.once('error', cleanup);

  return { child, cleanup, sandbox };
}
