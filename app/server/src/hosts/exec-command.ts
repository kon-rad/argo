import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import {
  commandExecutorOf,
  redactLog,
  type CommandDefinition,
  type EnvironmentProfile,
  type NodeAttemptOutcome,
  type NodeFailurePhase,
} from '@secondbrain/contracts/hosts';
import type { CredentialResolver } from './credentials.js';

export interface ExecJournalFence {
  attempt: string;
  generation: number;
}

export interface ExecJournal {
  begin(fence: ExecJournalFence): void;
  save?(result: { attempt: string; generation: number; outcome: NodeAttemptOutcome; reason?: string }): void;
}

export interface ExecCommandResult {
  outcome: NodeAttemptOutcome;
  failurePhase: NodeFailurePhase | null;
  reason?: string;
  result?: Record<string, unknown>;
  logs: string[];
  pid?: number;
}

export interface RunPinnedExecOptions {
  command: CommandDefinition;
  payload: Record<string, unknown>;
  profile?: EnvironmentProfile;
  credentials?: CredentialResolver;
  journal?: ExecJournal;
  fence?: ExecJournalFence;
  signal?: AbortSignal;
  /** Optional hook called right after spawn (e.g. authorize/start receipt). Throwing transitions to 'unknown'. */
  onStart?: (pid: number) => Promise<void>;
  /** Optional periodic heartbeat hook. Returning { state: 'cancelled' } or throwing aborts child. */
  onHeartbeat?: (logs: string[]) => Promise<{ state: 'ok' | 'cancelled' }>;
  heartbeatIntervalMs?: number;
  cwd?: string;
}

/**
 * Computes the SHA-256 hex digest of a file on disk.
 */
export function computeFileSha256(filePath: string): string {
  const bytes = readFileSync(filePath);
  return createHash('sha256').update(bytes).digest('hex');
}

/**
 * Validates a command payload against a JSON-Schema-like object schema:
 * supports `type`, `required`, `additionalProperties: false`, `properties`,
 * `pattern`, `enum`, `minLength`, `maxLength`, `minimum`, `maximum`,
 * `minItems`, `maxItems`, `items`, and `format: 'date-time'`.
 */
export function validatePayloadSchema(
  payload: unknown,
  schema: Record<string, unknown>,
  path = '$',
): string[] {
  const errors: string[] = [];
  const type = schema.type;

  if (type === 'object') {
    if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
      return [`${path} must be an object`];
    }
    const obj = payload as Record<string, unknown>;
    const required = Array.isArray(schema.required) ? (schema.required as string[]) : [];
    for (const key of required) {
      if (!(key in obj) || obj[key] === undefined) {
        errors.push(`${path}.${key} is required`);
      }
    }
    const properties =
      schema.properties && typeof schema.properties === 'object' && !Array.isArray(schema.properties)
        ? (schema.properties as Record<string, Record<string, unknown>>)
        : {};
    if (schema.additionalProperties === false) {
      for (const key of Object.keys(obj)) {
        if (!(key in properties)) {
          errors.push(`${path}.${key} is not allowed`);
        }
      }
    }
    for (const [key, propSchema] of Object.entries(properties)) {
      if (key in obj && obj[key] !== undefined) {
        errors.push(...validatePayloadSchema(obj[key], propSchema, `${path}.${key}`));
      }
    }
    return errors;
  }

  if (type === 'string') {
    if (typeof payload !== 'string') return [`${path} must be a string`];
    if (typeof schema.minLength === 'number' && payload.length < schema.minLength) {
      errors.push(`${path} must be at least ${schema.minLength} characters`);
    }
    if (typeof schema.maxLength === 'number' && payload.length > schema.maxLength) {
      errors.push(`${path} must be at most ${schema.maxLength} characters`);
    }
    if (typeof schema.pattern === 'string') {
      const re = new RegExp(schema.pattern);
      if (!re.test(payload)) errors.push(`${path} does not match required pattern`);
    }
    if (schema.format === 'date-time' && Number.isNaN(Date.parse(payload))) {
      errors.push(`${path} must be a valid ISO date-time`);
    }
    if (Array.isArray(schema.enum) && !schema.enum.includes(payload)) {
      errors.push(`${path} must be one of ${schema.enum.join(', ')}`);
    }
    return errors;
  }

  if (type === 'number' || type === 'integer') {
    if (typeof payload !== 'number' || !Number.isFinite(payload)) {
      return [`${path} must be a ${type}`];
    }
    if (type === 'integer' && !Number.isInteger(payload)) {
      errors.push(`${path} must be an integer`);
    }
    if (typeof schema.minimum === 'number' && payload < schema.minimum) {
      errors.push(`${path} must be >= ${schema.minimum}`);
    }
    if (typeof schema.maximum === 'number' && payload > schema.maximum) {
      errors.push(`${path} must be <= ${schema.maximum}`);
    }
    if (Array.isArray(schema.enum) && !schema.enum.includes(payload)) {
      errors.push(`${path} must be one of ${schema.enum.join(', ')}`);
    }
    return errors;
  }

  if (type === 'boolean') {
    if (typeof payload !== 'boolean') return [`${path} must be a boolean`];
    return errors;
  }

  if (type === 'array') {
    if (!Array.isArray(payload)) return [`${path} must be an array`];
    if (typeof schema.minItems === 'number' && payload.length < schema.minItems) {
      errors.push(`${path} must have at least ${schema.minItems} items`);
    }
    if (typeof schema.maxItems === 'number' && payload.length > schema.maxItems) {
      errors.push(`${path} must have at most ${schema.maxItems} items`);
    }
    if (schema.items && typeof schema.items === 'object' && !Array.isArray(schema.items)) {
      const itemSchema = schema.items as Record<string, unknown>;
      for (let i = 0; i < payload.length; i++) {
        errors.push(...validatePayloadSchema(payload[i], itemSchema, `${path}[${i}]`));
      }
    }
    return errors;
  }

  if (Array.isArray(schema.enum) && !schema.enum.includes(payload)) {
    errors.push(`${path} must be one of ${schema.enum.join(', ')}`);
  }

  return errors;
}

function scrubSecrets(text: string, secretValues: readonly string[]): string {
  let out = text;
  for (const secret of secretValues) {
    if (secret.length >= 4) {
      out = out.split(secret).join('[redacted]');
    }
  }
  return redactLog(out);
}

function buildChildEnv(
  profile: EnvironmentProfile | undefined,
  resolvedCredEnv: Record<string, string>,
  payload: Record<string, unknown>,
): Record<string, string> {
  const defaultPath = '/usr/local/bin:/usr/bin:/bin';
  const prepend = profile?.pathPrepend?.length ? profile.pathPrepend.join(':') : '';
  const pathValue = prepend ? `${prepend}:${defaultPath}` : defaultPath;

  const env: Record<string, string> = {
    PATH: pathValue,
    HOME: process.env.HOME ?? '/tmp',
    TMPDIR: process.env.TMPDIR ?? '/tmp',
    SECONDBRAIN_COMMAND_PAYLOAD: JSON.stringify(payload),
  };

  for (const entry of profile?.allowedEnv ?? []) {
    const eq = entry.indexOf('=');
    if (eq > 0) {
      env[entry.slice(0, eq)] = entry.slice(eq + 1);
    } else if (process.env[entry] !== undefined) {
      env[entry] = process.env[entry]!;
    }
  }

  for (const [k, v] of Object.entries(resolvedCredEnv)) {
    env[k] = v;
  }

  return env;
}

/**
 * Executes a pinned `exec` command:
 * 1. Verifies SHA-256 of the executable BEFORE spawning (zero spawn on mismatch).
 * 2. Validates payload against `command.inputSchema` BEFORE spawning.
 * 3. Resolves Tier-3 credentials into child env only (scrubbed from all logs).
 * 4. Writes pre-spawn journal entry (`begin`) BEFORE spawning.
 * 5. Transitions to `unknown` if `onStart` / `onHeartbeat` fails after spawn.
 */
export async function executePinnedCommand(options: RunPinnedExecOptions): Promise<ExecCommandResult> {
  const { command, payload, profile, credentials, journal, fence, signal, onStart, onHeartbeat, cwd } = options;
  const executor = commandExecutorOf(command);

  if (executor.kind !== 'exec') {
    return {
      outcome: 'failed',
      failurePhase: 'preflight',
      reason: `Command ${command.id} is not an exec command`,
      logs: [],
    };
  }

  // 1. Verify pinned SHA-256 BEFORE any spawn.
  let actualDigest: string;
  try {
    actualDigest = computeFileSha256(executor.executable);
  } catch {
    return {
      outcome: 'failed',
      failurePhase: 'preflight',
      reason: 'Executable digest mismatch: executable could not be read',
      logs: [],
    };
  }
  if (actualDigest !== executor.sha256) {
    return {
      outcome: 'failed',
      failurePhase: 'preflight',
      reason: 'Executable digest mismatch',
      logs: [],
    };
  }

  // 2. Validate payload against command inputSchema BEFORE any spawn.
  if (command.inputSchema) {
    const schemaErrors = validatePayloadSchema(payload, command.inputSchema);
    if (schemaErrors.length > 0) {
      return {
        outcome: 'failed',
        failurePhase: 'preflight',
        reason: `Invalid command payload: ${schemaErrors.join('; ')}`,
        logs: [],
      };
    }
  }

  // 3. Resolve Tier-3 credentials (coordinator-only) BEFORE any spawn.
  const requiredRefs = [
    ...(command.requiredCredentialRefs ?? []),
    ...(profile?.credentialRefs ?? []),
  ];
  const uniqueRefs = [...new Set(requiredRefs)];
  let resolvedCredEnv: Record<string, string> = {};
  if (uniqueRefs.length > 0) {
    if (!credentials) {
      return {
        outcome: 'failed',
        failurePhase: 'preflight',
        reason: `CredentialResolver required for ${uniqueRefs.join(', ')}`,
        logs: [],
      };
    }
    try {
      resolvedCredEnv = await credentials.resolveEnv(uniqueRefs);
    } catch (err) {
      return {
        outcome: 'failed',
        failurePhase: 'preflight',
        reason: redactLog(err instanceof Error ? err.message : 'Credential resolution failed'),
        logs: [],
      };
    }
  }

  const secretValues = Object.values(resolvedCredEnv);
  const childEnv = buildChildEnv(profile, resolvedCredEnv, payload);

  // 4. Journal pre-spawn fence BEFORE spawning child process.
  if (journal && fence) {
    journal.begin(fence);
  }

  const spawnFile = executor.interpreter ?? executor.executable;
  const spawnArgs = executor.interpreter ? [executor.executable] : [];
  const timeoutMs = (command.timeoutSeconds ?? 300) * 1000;

  return new Promise<ExecCommandResult>((resolve) => {
    let settled = false;
    let timedOut = false;
    let cancelled = false;
    let postSpawnFailure: string | null = null;
    const logs: string[] = [];
    const pendingHeartbeatLogs: string[] = [];
    let stdoutBuf = '';
    let stderrBuf = '';

    const child = spawn(spawnFile, spawnArgs, {
      shell: false,
      env: childEnv,
      cwd,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    const killChild = () => {
      try {
        child.kill('SIGTERM');
      } catch {
        // ignore
      }
      setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          // ignore
        }
      }, 1500).unref();
    };

    const timer = setTimeout(() => {
      timedOut = true;
      killChild();
    }, timeoutMs);
    timer.unref();

    const onAbort = () => {
      cancelled = true;
      killChild();
    };
    if (signal) {
      if (signal.aborted) {
        onAbort();
      } else {
        signal.addEventListener('abort', onAbort, { once: true });
      }
    }

    let hbTimer: NodeJS.Timeout | undefined;
    if (onHeartbeat) {
      const interval = options.heartbeatIntervalMs ?? 15_000;
      hbTimer = setInterval(() => {
        const batch = pendingHeartbeatLogs.splice(0, pendingHeartbeatLogs.length);
        onHeartbeat(batch)
          .then((res) => {
            if (res.state === 'cancelled') {
              cancelled = true;
              killChild();
            }
          })
          .catch(() => {
            postSpawnFailure = 'Heartbeat failed after spawn';
            killChild();
          });
      }, interval);
      hbTimer.unref();
    }

    const cleanup = () => {
      clearTimeout(timer);
      if (hbTimer) clearInterval(hbTimer);
      if (signal) signal.removeEventListener('abort', onAbort);
    };

    const finish = (res: ExecCommandResult) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(res);
    };

    if (child.pid && onStart) {
      onStart(child.pid).catch(() => {
        postSpawnFailure = 'Start acknowledgement failed after spawn';
        killChild();
      });
    }

    child.stdin.on('error', () => {
      // Child may exit before reading stdin; ignore EPIPE.
    });
    child.stdin.end(JSON.stringify(payload) + '\n');

    child.stdout.on('data', (chunk: Buffer) => {
      const text = chunk.toString('utf8');
      stdoutBuf += text;
      for (const line of text.split(/\r?\n/)) {
        if (line.trim()) {
          const clean = scrubSecrets(line, secretValues);
          logs.push(clean);
          pendingHeartbeatLogs.push(clean);
        }
      }
    });

    child.stderr.on('data', (chunk: Buffer) => {
      const text = chunk.toString('utf8');
      stderrBuf += text;
      for (const line of text.split(/\r?\n/)) {
        if (line.trim()) {
          const clean = scrubSecrets(line, secretValues);
          logs.push(clean);
          pendingHeartbeatLogs.push(clean);
        }
      }
    });

    child.on('error', (err) => {
      finish({
        outcome: 'unknown',
        failurePhase: 'unknown',
        reason: scrubSecrets(`Process error after spawn: ${err.message}`, secretValues),
        logs,
        pid: child.pid,
      });
    });

    child.on('close', (code) => {
      if (postSpawnFailure) {
        finish({
          outcome: 'unknown',
          failurePhase: 'unknown',
          reason: postSpawnFailure,
          logs,
          pid: child.pid,
        });
        return;
      }
      if (timedOut) {
        finish({
          outcome: 'unknown',
          failurePhase: 'unknown',
          reason: 'Command execution exceeded its deadline',
          logs,
          pid: child.pid,
        });
        return;
      }
      if (cancelled) {
        finish({
          outcome: 'cancelled',
          failurePhase: null,
          reason: 'Command execution cancelled',
          logs,
          pid: child.pid,
        });
        return;
      }
      if (code === 0) {
        const cleanStdout = scrubSecrets(stdoutBuf.trim(), secretValues);
        let parsedResult: Record<string, unknown> = { stdout: cleanStdout };
        try {
          const json = JSON.parse(stdoutBuf.trim());
          if (json && typeof json === 'object' && !Array.isArray(json)) {
            parsedResult = JSON.parse(scrubSecrets(JSON.stringify(json), secretValues)) as Record<string, unknown>;
          }
        } catch {
          // Non-JSON stdout is wrapped in { stdout }
        }
        finish({
          outcome: 'succeeded',
          failurePhase: null,
          result: parsedResult,
          logs,
          pid: child.pid,
        });
        return;
      }
      const errText = stderrBuf.trim() || stdoutBuf.trim() || `Command exited with code ${code ?? 'null'}`;
      finish({
        outcome: 'failed',
        failurePhase: 'execution',
        reason: scrubSecrets(errText, secretValues),
        logs,
        pid: child.pid,
      });
    });
  });
}
