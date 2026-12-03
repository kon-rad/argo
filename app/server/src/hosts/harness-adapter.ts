import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { accessSync, constants } from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { redactLog } from '@secondbrain/contracts/hosts';
import { parseCodexResult, subscriptionEnv } from '../addons/dispatch/codex.js';
import { childEnv } from '../subprocess.js';
import { startInferenceBroker, type InferenceBroker } from './inference-broker.js';
import { isSandboxAvailable, spawnSandboxed, type SandboxIsolation } from './os-sandbox.js';

const execFileAsync = promisify(execFile);

export type HarnessRuntime = 'claude-code' | 'codex' | 'zen-agent' | 'hermes';

export interface HarnessProbeResult {
  ok: boolean;
  version?: string;
  executable?: string;
}

export interface LaunchedHarness {
  pid: number;
  nativeSession: string;
  done: Promise<{ report: string; summary: string }>;
}

export interface HarnessLaunchContext {
  workspace: string;
  prompt: string;
  model: string;
  /** Trusted caller's native output schema; coding reports use this instead of parsing Markdown. */
  outputSchema?: Record<string, unknown>;
  isolation: SandboxIsolation;
  protectedPaths: string[];
  env: NodeJS.ProcessEnv;
  signal: AbortSignal;
  onLog: (redactedLine: string) => void;
  /** Optional explicit path or binary name override. */
  executable?: string;
  /** Execution budget in milliseconds (default: 45 min). */
  timeoutMs?: number;
  /** Tier-2 short-lived `hca_` token for Lane-1 calls inside the workspace. */
  agentToken?: string;
  /** Server origin injected as `SECONDBRAIN_ORIGIN`. */
  origin?: string;
  /** Additional allowed env entries (`KEY` or `KEY=VALUE`) from the environment profile. */
  allowedEnv?: readonly string[];
  /** Wrap launch in OS sandbox (`sandbox-exec` / `bwrap`) when available (default: true). `sandboxed-inference` requires it. */
  useOsSandbox?: boolean;
}

export interface HarnessAdapter {
  readonly runtime: HarnessRuntime;
  /** Verify binary exists on the profile's PATH before claiming/launching. */
  probe(env?: NodeJS.ProcessEnv): Promise<HarnessProbeResult>;
  /** Start the agent in `workspace`, returning pid + native session ID as soon as announced. */
  launch(ctx: HarnessLaunchContext): Promise<LaunchedHarness>;
}

/** Anthropic credentials that would override the host's own Claude Code subscription login. */
export const CLAUDE_CREDENTIALS = [
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_BASE_URL',
  'CLAUDE_CODE_USE_BEDROCK',
  'CLAUDE_CODE_USE_VERTEX',
  'CLAUDE_CODE_OAUTH_TOKEN',
  'CLAUDE_CODE_OAUTH_REFRESH_TOKEN',
  'CLAUDE_CODE_USE_FOUNDRY',
  'CLAUDE_CONFIG_DIR',
  'ANTHROPIC_CUSTOM_HEADERS',
  'ANTHROPIC_BEDROCK_BASE_URL',
  'ANTHROPIC_VERTEX_BASE_URL',
  'ANTHROPIC_FOUNDRY_API_KEY',
  'ANTHROPIC_FOUNDRY_BASE_URL',
] as const;

/**
 * Inherited transport overrides a native runtime must never see: proxies, proxy bypass lists and TLS trust changes.
 * In `sandboxed-inference` the coordinator sets HTTPS_PROXY/HTTP_PROXY itself, to its own broker, after this strip.
 */
export const TRANSPORT_OVERRIDES = [
  'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY', 'FTP_PROXY',
  'http_proxy', 'https_proxy', 'all_proxy', 'no_proxy', 'ftp_proxy',
  'NODE_TLS_REJECT_UNAUTHORIZED', 'NODE_EXTRA_CA_CERTS',
] as const;

/** Claude Code switches that turn off traffic a coding run does not need (updates, telemetry, error reports). */
export const CLAUDE_QUIET_ENV: Readonly<Record<string, string>> = Object.freeze({
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
  DISABLE_AUTOUPDATER: '1',
  DISABLE_TELEMETRY: '1',
  DISABLE_ERROR_REPORTING: '1',
  DISABLE_BUG_COMMAND: '1',
});

/** The built-in tools a native coding run may have at all. Plugins and new generic tools are not in the inventory. */
export const CLAUDE_CODING_TOOLS = ['Read', 'Edit', 'Write', 'Glob', 'Grep', 'Bash'] as const;

/**
 * Non-secret login identity of the host account, read from the OS (not from inherited variables). Claude Code
 * locates the logged-in subscription by account name, so a run without USER/LOGNAME reports `loggedIn: false`.
 */
export function hostIdentityEnv(read: () => { username: string } = () => userInfo()): { USER?: string; LOGNAME?: string } {
  let name: string;
  try {
    name = read().username;
  } catch {
    return {};
  }
  if (typeof name !== 'string' || !/^[A-Za-z0-9._][A-Za-z0-9._-]{0,63}$/.test(name)) return {};
  return { USER: name, LOGNAME: name };
}

const TRUSTED_PATH = '/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin';

export function trustedToolEnv(home = homedir()): NodeJS.ProcessEnv {
  return { ...childEnv(home), PATH: TRUSTED_PATH };
}

/**
 * Resolves a runtime binary to an absolute path, searching `searchPath` plus `~/.local/bin`.
 * Throws early if the binary cannot be found.
 */
export function resolveExecutable(name: string, home = homedir(), searchPath = process.env.PATH ?? ''): string {
  if (name.includes('/')) return name;
  for (const dir of [...searchPath.split(':'), join(home, '.local', 'bin')]) {
    if (!dir) continue;
    const candidate = join(dir, name);
    try {
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {
      // keep looking
    }
  }
  throw new Error(`Cannot find ${name} on this host`);
}

function applyAllowedAndAgentEnv(
  target: NodeJS.ProcessEnv,
  source: NodeJS.ProcessEnv,
  ctx: Pick<HarnessLaunchContext, 'allowedEnv' | 'agentToken' | 'origin'>,
): void {
  for (const entry of ctx.allowedEnv ?? []) {
    const eq = entry.indexOf('=');
    if (eq > 0) {
      target[entry.slice(0, eq)] = entry.slice(eq + 1);
    } else if (source[entry] !== undefined) {
      target[entry] = source[entry];
    }
  }
  if (ctx.agentToken) {
    target.SECONDBRAIN_AGENT_TOKEN = ctx.agentToken;
  }
  if (ctx.origin) {
    target.SECONDBRAIN_ORIGIN = ctx.origin;
  }
}

/**
 * Codex configuration for sandboxed-offline runs: writes only inside workspace,
 * denies `.git` and `protectedPaths`, disables network/web-search/multi-agent.
 */
export function codingSandbox(workspace: string, protectedPaths: string[]): string[] {
  const profile = 'host_coding';
  const permissions: Record<string, string> = {};
  for (const path of protectedPaths) permissions[resolve(path)] = 'deny';
  permissions[resolve(workspace)] = 'write';
  permissions[join(resolve(workspace), '.git')] = 'deny';
  const table =
    '{' +
    Object.entries(permissions)
      .map(([key, value]) => JSON.stringify(key) + '=' + JSON.stringify(value))
      .join(',') +
    '}';
  return [
    '-c', 'default_permissions=' + JSON.stringify(profile),
    '-c', 'permissions.' + profile + '.extends=":workspace"',
    '-c', 'permissions.' + profile + '.network.enabled=false',
    '-c', 'permissions.' + profile + '.filesystem=' + table,
    '-c', 'features.multi_agent=false',
    '-c', 'web_search="disabled"',
  ];
}

/**
 * Claude Code settings for sandboxed coding runs (`sandboxed-offline` and `sandboxed-inference`). The native sandbox
 * keeps tool network empty in both: the inference broker serves the runtime's own provider transport only.
 */
export function claudeCodingSettings(workspace: string, protectedPaths: string[]) {
  const root = resolve(workspace);
  const denied = protectedPaths.map(path => resolve(path));
  const tools = ['Read', 'Edit', 'Write'];
  return {
    sandbox: {
      enabled: true,
      allowUnsandboxedCommands: false,
      filesystem: { allowWrite: [root], denyWrite: [join(root, '.git'), ...denied], denyRead: denied },
      network: { allowedDomains: [] as string[] },
    },
    permissions: {
      deny: [
        'WebFetch', 'WebSearch', 'Task', 'Skill', 'Workflow', 'Monitor', 'SendMessage',
        'CronCreate', 'ScheduleWakeup', 'PushNotification',
        ...denied.flatMap(path => tools.map(tool => `${tool}(${path}/**)`)),
        ...tools.map(tool => `${tool}(${join(root, '.git')}/**)`),
      ],
    },
  };
}

export interface ClaudeResult {
  state: 'done' | 'error';
  sessionId: string | null;
  text: string;
}

/** Claude Code's stream-json is the only source of session identity and completion. */
export function parseClaudeResult(stdout: string): ClaudeResult {
  let sessionId: string | null = null;
  let text = '';
  let ok = false;
  for (const line of stdout.split('\n')) {
    let event: Record<string, unknown>;
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    if (event.type === 'system' && event.subtype === 'init' && typeof event.session_id === 'string') {
      sessionId ??= event.session_id;
    }
    if (event.type === 'result') {
      ok = event.subtype === 'success' && event.is_error === false && event.session_id === sessionId;
      const structured = event.structured_output;
      text = structured !== null && typeof structured === 'object' && !Array.isArray(structured)
        ? JSON.stringify(structured)
        : typeof event.result === 'string' ? event.result : '';
    }
  }
  return { state: ok ? 'done' : 'error', sessionId, text };
}

/**
 * The environment of a native Claude Code run. Order matters: profile `allowedEnv` and agent variables first, then
 * credentials and transport overrides are stripped (so a profile cannot re-add them), then the host identity and,
 * for `sandboxed-inference`, the broker URL and the quiet switches are set last.
 */
export function nativeClaudeEnv(
  ctx: Pick<HarnessLaunchContext, 'env' | 'allowedEnv' | 'agentToken' | 'origin' | 'isolation'>,
  executableDir: string,
  home: string,
  proxyUrl?: string,
  identity: { USER?: string; LOGNAME?: string } = hostIdentityEnv(),
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...ctx.env,
    PATH: executableDir + ':' + (ctx.env.PATH ?? TRUSTED_PATH),
    HOME: home,
    LANG: 'C.UTF-8',
  };
  applyAllowedAndAgentEnv(env, ctx.env, ctx);
  for (const key of CLAUDE_CREDENTIALS) delete env[key];
  for (const key of TRANSPORT_OVERRIDES) delete env[key];
  delete env.USER;
  delete env.LOGNAME;
  Object.assign(env, identity);
  if (ctx.isolation === 'sandboxed-inference') {
    if (!proxyUrl) throw new Error('sandboxed-inference needs a broker');
    env.HTTPS_PROXY = proxyUrl;
    env.HTTP_PROXY = proxyUrl;
    Object.assign(env, CLAUDE_QUIET_ENV);
  }
  return env;
}

/** Refuses `sandboxed-inference` anywhere the outer sandbox cannot pin egress to the broker port. */
export function assertInferenceSupported(
  ctx: Pick<HarnessLaunchContext, 'useOsSandbox'>,
  platform: NodeJS.Platform = process.platform,
  available: (p: NodeJS.Platform) => boolean = isSandboxAvailable,
): void {
  if (platform !== 'darwin') throw new Error('sandboxed-inference is only supported on macOS');
  if (ctx.useOsSandbox === false || !available(platform)) throw new Error('sandboxed-inference requires the macOS sandbox');
}

async function probeBinary(binary: string, env: NodeJS.ProcessEnv = process.env): Promise<HarnessProbeResult> {
  const home = env.HOME ?? homedir();
  const searchPath = env.PATH ?? '';
  let executable: string;
  try {
    executable = resolveExecutable(binary, home, searchPath);
    accessSync(executable, constants.X_OK);
  } catch {
    return { ok: false };
  }
  try {
    const { stdout, stderr } = await execFileAsync(executable, ['--version'], {
      env: { ...env, PATH: searchPath || TRUSTED_PATH },
      timeout: 5_000,
      encoding: 'utf8',
      maxBuffer: 64 * 1024,
    });
    const version = (stdout.trim() || stderr.trim()).split('\n')[0]?.trim();
    return { ok: true, executable, ...(version ? { version } : {}) };
  } catch {
    // Binary exists and is executable even if --version returned non-zero
    return { ok: true, executable };
  }
}

function spawnHarnessProcess(
  executable: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  ctx: HarnessLaunchContext,
  deniedPaths: string[],
  brokerPort?: number,
): { child: ChildProcess; cleanup: () => void } {
  const shouldSandbox = ctx.useOsSandbox !== false && isSandboxAvailable();
  if (ctx.isolation === 'sandboxed-inference' && !shouldSandbox) throw new Error('sandboxed-inference requires the OS sandbox');
  if (shouldSandbox) {
    const { child, cleanup } = spawnSandboxed(executable, args, {
      workspace: ctx.workspace,
      isolation: ctx.isolation,
      brokerPort,
      deniedPaths,
      env,
      cwd: ctx.workspace,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: true,
    });
    return { child, cleanup };
  }
  const child = spawn(executable, args, {
    cwd: ctx.workspace,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: true,
  });
  return { child, cleanup: () => undefined };
}

export class ClaudeCodeAdapter implements HarnessAdapter {
  readonly runtime = 'claude-code' as const;
  private readonly defaultExecutable: string;

  constructor(options: { executable?: string } = {}) {
    this.defaultExecutable = options.executable ?? 'claude';
  }

  async probe(env: NodeJS.ProcessEnv = process.env): Promise<HarnessProbeResult> {
    return probeBinary(this.defaultExecutable, env);
  }

  async launch(ctx: HarnessLaunchContext): Promise<LaunchedHarness> {
    if (!ctx.model) throw new Error('The contract names no model; there is no default');
    const home = ctx.env.HOME ?? homedir();
    const executable = resolveExecutable(ctx.executable ?? this.defaultExecutable, home, ctx.env.PATH ?? process.env.PATH ?? '');
    const inference = ctx.isolation === 'sandboxed-inference';
    if (inference) assertInferenceSupported(ctx);
    if (ctx.signal.aborted) throw new Error('Launch aborted');

    // The broker belongs to this launch: started here, closed when the child ends, errors, is aborted or never starts.
    const broker: InferenceBroker | null = inference ? await startInferenceBroker({ signal: ctx.signal }) : null;
    const closeBroker = () => { void broker?.close(); };
    let env: NodeJS.ProcessEnv;
    try {
      env = nativeClaudeEnv(ctx, dirname(executable), home, broker?.proxyUrl);
    } catch (error) {
      closeBroker();
      throw error;
    }

    const denied = [home, ...ctx.protectedPaths];
    const args: string[] = [
      '-p', ctx.prompt,
      '--model', ctx.model,
      '--output-format', 'stream-json',
      '--verbose',
      ...(ctx.outputSchema ? ['--json-schema', JSON.stringify(ctx.outputSchema)] : []),
    ];
    if (ctx.isolation === 'trusted-worktree') {
      args.push('--dangerously-skip-permissions');
    } else {
      args.push(
        '--setting-sources', '',
        '--settings', JSON.stringify(claudeCodingSettings(ctx.workspace, denied)),
        '--permission-mode', 'dontAsk',
        '--strict-mcp-config',
        // Inference mode also fixes the tool inventory itself, so a plugin or a new generic tool has nothing to add.
        ...(inference ? ['--tools', CLAUDE_CODING_TOOLS.join(',')] : []),
        '--allowedTools', ...CLAUDE_CODING_TOOLS,
      );
    }

    let spawned: { child: ChildProcess; cleanup: () => void };
    try {
      spawned = spawnHarnessProcess(executable, args, env, ctx, ctx.protectedPaths, broker?.port);
    } catch (error) {
      closeBroker();
      throw error;
    }
    const { child } = spawned;
    const cleanup = () => {
      spawned.cleanup();
      closeBroker();
    };
    // The broker secret must never reach a log, even if the runtime prints its proxy settings in an error.
    const secret = broker ? new URL(broker.proxyUrl).password : '';
    const log = (line: string) => ctx.onLog(secret ? redactLog(line).replaceAll(secret, '[redacted]') : redactLog(line));
    const kill = () => {
      try {
        if (child.pid) process.kill(-child.pid, 'SIGKILL');
      } catch {
        // already gone
      }
    };
    ctx.signal.addEventListener('abort', kill, { once: true });
    const budget = Math.max(1000, ctx.timeoutMs ?? 45 * 60_000);
    const timer = setTimeout(kill, budget);
    timer.unref();

    let stdout = '';
    let bytes = 0;
    let tail = '';
    let session: string | null = null;
    let announce: (id: string) => void = () => undefined;
    const announced = new Promise<string>(resolveSession => {
      announce = resolveSession;
    });

    child.stdout!.on('data', (part: Buffer) => {
      bytes += part.length;
      if (bytes > 16_000_000) return kill();
      const text = part.toString('utf8');
      stdout += text;
      tail += text;
      const lines = tail.split('\n');
      tail = lines.pop() ?? '';
      for (const line of lines) {
        if (line.trim()) log(line);
        try {
          const event = JSON.parse(line);
          if (!session && event.type === 'system' && event.subtype === 'init' && typeof event.session_id === 'string') {
            session = event.session_id;
            announce(event.session_id);
          }
        } catch {
          // not a JSON event line
        }
      }
    });

    child.stderr!.on('data', (part: Buffer) => {
      for (const line of part.toString('utf8').split(/\r?\n/)) {
        if (line.trim()) log(line);
      }
    });

    const closed = new Promise<number>(resolveCode => {
      child.on('close', code => {
        clearTimeout(timer);
        ctx.signal.removeEventListener('abort', kill);
        cleanup();
        resolveCode(code ?? 1);
      });
      child.on('error', () => {
        clearTimeout(timer);
        ctx.signal.removeEventListener('abort', kill);
        cleanup();
        resolveCode(1);
      });
    });

    const first = await Promise.race([
      announced,
      closed.then(() => null),
      new Promise<null>(r => setTimeout(() => r(null), 60_000).unref()),
    ]);
    if (!first || !child.pid) {
      kill();
      closeBroker();
      throw new Error('Claude Code did not report a native session');
    }

    const done = closed.then(code => {
      const parsed = parseClaudeResult(stdout);
      if (
        code !== 0 ||
        ctx.signal.aborted ||
        parsed.state !== 'done' ||
        parsed.sessionId !== first ||
        !parsed.text.trim() ||
        Buffer.byteLength(parsed.text) > 131072
      ) {
        throw new Error('Runtime failed or produced no verifiable native session and output');
      }
      return { report: parsed.text.trim(), summary: 'Coding session finished' };
    });

    return { pid: child.pid, nativeSession: first, done };
  }
}

export class CodexAdapter implements HarnessAdapter {
  readonly runtime = 'codex' as const;
  private readonly defaultExecutable: string;

  constructor(options: { executable?: string } = {}) {
    this.defaultExecutable = options.executable ?? 'codex';
  }

  async probe(env: NodeJS.ProcessEnv = process.env): Promise<HarnessProbeResult> {
    return probeBinary(this.defaultExecutable, env);
  }

  async launch(ctx: HarnessLaunchContext): Promise<LaunchedHarness> {
    if (!ctx.model) throw new Error('The contract names no model; there is no default');
    // Codex has no provider-only transport here; never run it with the network rules of another mode.
    if (ctx.isolation === 'sandboxed-inference') throw new Error('sandboxed-inference is only supported for claude-code');
    const home = ctx.env.HOME ?? homedir();
    const executable = ctx.executable ?? this.defaultExecutable;

    const env = subscriptionEnv({
      ...ctx.env,
      PATH: ctx.env.PATH ?? TRUSTED_PATH,
      HOME: home,
      LANG: 'C.UTF-8',
      ...(process.env.CODEX_HOME ? { CODEX_HOME: process.env.CODEX_HOME } : {}),
    });
    applyAllowedAndAgentEnv(env, ctx.env, ctx);

    const denied = [home, ...ctx.protectedPaths, ...(process.env.CODEX_HOME ? [process.env.CODEX_HOME] : [])];
    const args: string[] = [
      'exec',
      '--ignore-user-config',
      '--json',
      '--model', ctx.model,
      '--cd', ctx.workspace,
      ...(ctx.isolation === 'sandboxed-offline' ? codingSandbox(ctx.workspace, denied) : []),
      ctx.prompt,
    ];

    const { child, cleanup } = spawnHarnessProcess(executable, args, env, ctx, ctx.protectedPaths);
    const kill = () => {
      try {
        if (child.pid) process.kill(-child.pid, 'SIGKILL');
      } catch {
        // already gone
      }
    };
    ctx.signal.addEventListener('abort', kill, { once: true });
    const budget = Math.max(1000, ctx.timeoutMs ?? 45 * 60_000);
    const timer = setTimeout(kill, budget);
    timer.unref();

    let stdout = '';
    let bytes = 0;
    let tail = '';
    let session: string | null = null;
    let announce: (id: string) => void = () => undefined;
    const announced = new Promise<string>(resolveSession => {
      announce = resolveSession;
    });

    child.stdout!.on('data', (part: Buffer) => {
      bytes += part.length;
      if (bytes > 16_000_000) return kill();
      const text = part.toString('utf8');
      stdout += text;
      tail += text;
      const lines = tail.split('\n');
      tail = lines.pop() ?? '';
      for (const line of lines) {
        if (line.trim()) ctx.onLog(redactLog(line));
        try {
          const event = JSON.parse(line);
          if (!session && event.type === 'thread.started' && typeof event.thread_id === 'string') {
            session = event.thread_id;
            announce(event.thread_id);
          }
        } catch {
          // not a JSON event line
        }
      }
    });

    child.stderr!.on('data', (part: Buffer) => {
      for (const line of part.toString('utf8').split(/\r?\n/)) {
        if (line.trim()) ctx.onLog(redactLog(line));
      }
    });

    const closed = new Promise<number>(resolveCode => {
      child.on('close', code => {
        clearTimeout(timer);
        ctx.signal.removeEventListener('abort', kill);
        cleanup();
        resolveCode(code ?? 1);
      });
      child.on('error', () => {
        clearTimeout(timer);
        ctx.signal.removeEventListener('abort', kill);
        cleanup();
        resolveCode(1);
      });
    });

    const first = await Promise.race([
      announced,
      closed.then(() => null),
      new Promise<null>(r => setTimeout(() => r(null), 60_000).unref()),
    ]);
    if (!first || !child.pid) {
      kill();
      throw new Error('Codex did not report a native session');
    }

    const done = closed.then(code => {
      const parsed = parseCodexResult({ code, stdout, stderr: '', timedOut: false, cancelled: ctx.signal.aborted });
      if (
        parsed.state !== 'done' ||
        parsed.sessionId !== first ||
        !parsed.fullText.trim() ||
        Buffer.byteLength(parsed.fullText) > 131072
      ) {
        throw new Error('Runtime failed or produced no verifiable native session and output');
      }
      return { report: parsed.fullText.trim(), summary: 'Coding session finished' };
    });

    return { pid: child.pid, nativeSession: first, done };
  }
}

/**
 * Registry lookup for unified harness adapters (`claude-code`, `codex`).
 */
export function getHarnessAdapter(runtime: string, options: { executable?: string } = {}): HarnessAdapter {
  switch (runtime) {
    case 'claude-code':
      return new ClaudeCodeAdapter(options);
    case 'codex':
      return new CodexAdapter(options);
    default:
      throw new Error(`Unsupported harness runtime: ${runtime}`);
  }
}
