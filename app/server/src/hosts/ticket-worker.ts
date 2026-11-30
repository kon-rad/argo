import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { promisify } from 'node:util';
import { chmod, mkdtemp, readdir, rm, stat } from 'node:fs/promises';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { ticketLease, type TicketLease } from '@secondbrain/contracts/tasks';
import { workerOrigin, HostCredentialRejected } from './worker.js';
import { ScopedVault } from './vault-scope.js';

/**
 * The worker's side of ticket execution. It prepares a temporary, read-only copy of the granted vault roots,
 * launches the harness through an injected launcher, reports the native session and actual host, heartbeats,
 * and delivers a digest-verified report. The research workspace is a read-only copy: it demonstrates nothing
 * about writing to a vault, and no launcher for a real harness ships here.
 */
export interface LaunchedTicket {
  pid: number;
  /** The harness's own session or thread id, recorded on the attempt. */
  nativeSession: string;
  done: Promise<{ report: string; summary: string }>;
}
export type TicketLauncher = (lease: TicketLease, workspace: string, signal: AbortSignal) => Promise<LaunchedTicket>;

const pollResponse = z.strictObject({ lease: ticketLease.nullable() });
const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');

async function lockDown(path: string) {
  for (const entry of await readdir(path, { withFileTypes: true })) {
    const child = join(path, entry.name);
    if (entry.isDirectory()) await lockDown(child);
    else await chmod(child, 0o400);
  }
  await chmod(path, 0o500);
}

async function unlock(path: string) {
  const info = await stat(path).catch(() => null);
  if (!info) return;
  await chmod(path, 0o700);
  if (info.isDirectory()) for (const name of await readdir(path)) await unlock(join(path, name));
}

const run = promisify(execFile);
/** Is `tool` on the PATH of a child process started in the workspace with nothing else from the worker's environment? */
export async function childProbe(tool: string, workspace: string): Promise<boolean> {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(tool)) return false;
  try {
    await run('/bin/sh', ['-c', 'command -v -- "$1"', 'sh', tool], { cwd: workspace, env: { PATH: process.env.PATH ?? '/usr/bin:/bin' }, timeout: 10_000 });
    return true;
  } catch { return false; }
}

export async function runTicketOnce(origin: string, token: string, options: {
  vaultRoot: string; launcher: TicketLauncher; send?: typeof fetch; host?: string; heartbeatMs?: number;
  probe?: (tool: string, workspace: string) => Promise<boolean>;
  /** Does this host hold the named credential? Names only; the worker never passes a value to the harness through here. */
  hasCredential?: (ref: string) => Promise<boolean>;
}): Promise<boolean> {
  const server = workerOrigin(origin);
  const send = options.send ?? fetch;
  async function post(action: string, body: object): Promise<Response> {
    const response = await send(new URL('/api/host-pilot/tickets/' + action, server), {
      method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
      body: JSON.stringify(body), redirect: 'error', signal: AbortSignal.timeout(30_000),
    });
    if (response.status === 401) throw new HostCredentialRejected('Host worker tickets/' + action + ' returned HTTP 401');
    return response;
  }
  const { lease } = pollResponse.parse(await (await post('poll', {})).json());
  if (!lease) return false;
  const fence = { attempt: lease.attempt, generation: lease.generation };
  const finish = async (body: object) => { await (await post('finish', { ...fence, ...body })).body?.cancel(); };
  let workspace: string | undefined;
  try {
    // Preparation. Nothing is launched until the copy is complete and locked read-only.
    await (await post('prepared', fence)).body?.cancel();
    try {
      workspace = await mkdtemp(join(tmpdir(), 'sb-ticket-'));
      await new ScopedVault(options.vaultRoot, lease.contract.vault).copyReadable(workspace);
      await lockDown(workspace);
    } catch (error) {
      // Report the failure class, not the path: scope errors may name private files.
      await finish({ outcome: 'failed', reason: 'Workspace preparation failed: ' + ((error as { code?: string }).code ?? 'error') });
      return true;
    }
    // The environment profile is checked where the harness will run: a child process in the workspace with a scrubbed
    // environment, not the worker's own shell. Credentials are only checked for presence, by reference.
    const probe = options.probe ?? childProbe;
    for (const tool of lease.contract.capabilities) {
      if (!(await probe(tool, workspace))) { await finish({ outcome: 'failed', reason: `Capability ${tool} is unavailable in the child sandbox` }); return true; }
    }
    for (const ref of lease.contract.credentialRefs) {
      if (!(await options.hasCredential?.(ref))) { await finish({ outcome: 'failed', reason: `Credential reference ${ref} is not available on this host` }); return true; }
    }
    if (Date.now() >= Date.parse(lease.deadline)) { await finish({ outcome: 'failed', reason: 'Deadline elapsed before launch' }); return true; }

    const controller = new AbortController();
    let launched: LaunchedTicket;
    try { launched = await options.launcher(lease, workspace, controller.signal); } catch {
      await finish({ outcome: 'failed', reason: 'Harness could not be launched' });
      return true;
    }
    // Observe the harness at once: it may fail while the start receipt is still in flight.
    const settled = launched.done.then(value => ({ value }), () => ({ error: true as const }));
    const start = await post('start', { ...fence, pid: launched.pid, nativeSession: launched.nativeSession, host: options.host ?? hostname() });
    await start.body?.cancel();
    if (!start.ok) { controller.abort(); return true; }

    // Heartbeat until the harness ends. 409 or a cancelled state stops it and nothing more is sent.
    let stopped = false;
    const beat = setInterval(() => {
      post('heartbeat', fence).then(async response => {
        const body = response.ok ? z.object({ state: z.string() }).safeParse(await response.json().catch(() => null)) : null;
        if (!response.ok || (body?.success && body.data.state === 'cancelled')) { stopped = true; controller.abort(); }
        else await response.body?.cancel();
      }).catch(() => undefined);
    }, options.heartbeatMs ?? 30_000);
    try {
      const outcome = await Promise.race([
        settled,
        new Promise<{ aborted: true }>(resolve => controller.signal.addEventListener('abort', () => resolve({ aborted: true }))),
      ]);
      if (stopped || 'aborted' in outcome) return true;
      if ('error' in outcome) { await finish({ outcome: 'unknown', reason: 'Harness ended abnormally after launch' }); return true; }
      const { report, summary } = outcome.value;
      await finish({ outcome: 'succeeded', summary, artifact: { text: report, sha256: sha256(report), bytes: Buffer.byteLength(report) } });
      return true;
    } finally { clearInterval(beat); }
  } finally {
    if (workspace) { await unlock(workspace).catch(() => undefined); await rm(workspace, { recursive: true, force: true }); }
  }
}
