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
import { runCodingAttempt, samePolicy, type Policy, type Publisher } from './coding.js';
import { builderReport } from './coding-worker.js';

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
/** Everything a host adds to run `coding` tickets. Absent: the host refuses them before it builds anything. */
export interface CodingRuntime {
  /** Private state directory for per-attempt receipts. */
  stateRoot: string;
  /** The grant this host's own registry gives the builder for the lease. It must equal the lease's frozen policy. */
  policy: (lease: TicketLease) => Policy;
  /** The trusted publisher for a policy. Resolves the credential here; the runtime never receives it. */
  publisher: (policy: Policy) => Promise<Publisher>;
  checkPublication: (gitDir: string, head: string, body: string) => Promise<void>;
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
  coding?: CodingRuntime;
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
  /** Heartbeat until cleared. A 409, an error status or a cancel answer stops the harness and nothing more is sent. */
  function heartbeat(controller: AbortController) {
    let stopped = false;
    const timer = setInterval(() => {
      post('heartbeat', fence).then(async response => {
        const body = response.ok ? z.object({ state: z.string() }).safeParse(await response.json().catch(() => null)) : null;
        if (!response.ok || (body?.success && body.data.state === 'cancelled')) { stopped = true; controller.abort(); }
        else await response.body?.cancel();
      }).catch(() => undefined);
    }, options.heartbeatMs ?? 30_000);
    return { timer, stopped: () => stopped, stop: () => { stopped = true; controller.abort(); } };
  }

  /**
   * A coding ticket. The coordinator (this process) holds the GitHub credential and does every external effect;
   * the runtime only edits files in a sandboxed worktree. Order is fixed: local policy must equal the lease, the
   * server authorizes the build, the GitHub identity and repository are checked, then the runtime launches. The
   * server must record the start receipt before it will authorize publication, so a lost start never publishes.
   */
  async function codingTicket(lease: TicketLease, controller: AbortController): Promise<boolean> {
    const coding = options.coding;
    let failure = 'This host has no coding runtime';
    let published = false;
    let beating: ReturnType<typeof heartbeat> | undefined;
    class Stopped extends Error {}
    const authorize = async (phase: 'build' | 'publish') => {
      const response = await post('authorize', { ...fence, phase });
      await response.body?.cancel();
      if (response.status === 409) { controller.abort(); throw new Stopped(); }
      if (!response.ok) throw new Error('Authority changed');
    };
    try {
      if (!coding || !lease.coding) throw new Error(failure);
      failure = 'Builder grant on this host differs from the lease';
      const policy = coding.policy(lease);
      if (!samePolicy(policy, lease.coding)) throw new Error(failure);
      failure = 'Builder authority changed before coding';
      await authorize('build');
      failure = 'GitHub identity, credential or repository preflight failed';
      const publisher = await coding.publisher(policy);
      await publisher.preflight();
      failure = 'Coding session failed before publication';
      const build = async (path: string) => {
        const launched = await options.launcher(lease, path, controller.signal);
        const settled = launched.done.then(value => ({ value }), () => ({ error: true as const }));
        const start = await post('start', { ...fence, pid: launched.pid, nativeSession: launched.nativeSession, host: options.host ?? hostname() });
        await start.body?.cancel();
        if (!start.ok) { controller.abort(); throw new Stopped(); }
        beating = heartbeat(controller);
        const outcome = await Promise.race([
          settled,
          new Promise<{ aborted: true }>(resolve => controller.signal.addEventListener('abort', () => resolve({ aborted: true }))),
        ]);
        if ('aborted' in outcome) throw new Stopped();
        if ('error' in outcome) throw new Error('Harness ended abnormally after launch');
        // The runtime's answer is data: two bounded strings, nothing else.
        const written = builderReport.parse(JSON.parse(outcome.value.report));
        return { session: launched.nativeSession, ...written };
      };
      const attempt = {
        runtime: lease.contract.harness.runtime as 'codex' | 'claude-code', stateRoot: coding.stateRoot, title: lease.title, policy, publisher, priorHead: lease.priorHead, build, checkPublication: coding.checkPublication,
        authorize: async () => { await authorize('publish'); published = true; },
      };
      let evidence;
      try { evidence = await runCodingAttempt(attempt); }
      catch (error) {
        // A dropped push or pull request response is reconciled from the exact stored commit, once, in this process.
        if (!published || error instanceof Stopped || beating?.stopped()) throw error;
        failure = 'Could not reconcile the original coding commit or pull request';
        evidence = await runCodingAttempt(attempt);
      }
      if (beating?.stopped()) return true;
      const text = JSON.stringify(evidence);
      await finish({ outcome: 'succeeded', summary: evidence.summary.slice(0, 500), artifact: { text, sha256: sha256(text), bytes: Buffer.byteLength(text) } });
      return true;
    } catch (error) {
      if (error instanceof Stopped || beating?.stopped()) return true;
      // After the first authorization to publish, an effect may have happened: never report plain failure.
      if (published) await finish({ outcome: 'unknown', reason: failure });
      else await finish({ outcome: 'failed', reason: failure });
      return true;
    } finally { if (beating) clearInterval(beating.timer); }
  }

  let workspace: string | undefined;
  try {
    // Preparation. Nothing is launched until the copy is complete and locked read-only.
    await (await post('prepared', fence)).body?.cancel();
    try {
      workspace = await mkdtemp(join(tmpdir(), 'sb-ticket-'));
      // A coding ticket takes no vault. Its worktree is made later, by the coordinator, from the approved checkout.
      if (lease.contract.kind !== 'coding') {
        await new ScopedVault(options.vaultRoot, lease.contract.vault).copyReadable(workspace);
        await lockDown(workspace);
      }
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
    if (lease.contract.kind === 'coding') return await codingTicket(lease, controller);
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
    const beating = heartbeat(controller);
    const beat = beating.timer;
    try {
      const outcome = await Promise.race([
        settled,
        new Promise<{ aborted: true }>(resolve => controller.signal.addEventListener('abort', () => resolve({ aborted: true }))),
      ]);
      if (beating.stopped() || 'aborted' in outcome) return true;
      if ('error' in outcome) { await finish({ outcome: 'unknown', reason: 'Harness ended abnormally after launch' }); return true; }
      const { report, summary } = outcome.value;
      await finish({ outcome: 'succeeded', summary, artifact: { text: report, sha256: sha256(report), bytes: Buffer.byteLength(report) } });
      return true;
    } finally { clearInterval(beat); }
  } finally {
    if (workspace) { await unlock(workspace).catch(() => undefined); await rm(workspace, { recursive: true, force: true }); }
  }
}
