import { setTimeout as delay } from 'node:timers/promises';
import {
  commandExecutorOf,
  commandLease,
  type CommandLease,
  type CommandResult,
  type HostProbePayload,
  type HostRegistry,
} from '@secondbrain/contracts/hosts';
import { stageHostInput, executeHostInput } from './artifact-worker.js';
import { CredentialResolver, probeTools } from './credentials.js';
import { executePinnedCommand, type ExecJournal } from './exec-command.js';
import type { UnifiedWorkEnvelope } from './node-queue.js';
import type { ReceiptJournal } from './receiptJournal.js';
import { z } from 'zod';

const pollResponse = z.strictObject({ lease: commandLease.nullable() });

type Execute = (lease: CommandLease, signal: AbortSignal) => Promise<CommandResult>;

export class HostCredentialRejected extends Error {}

export function workerOrigin(origin: string): URL {
  const server = new URL(origin);
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(server.hostname);
  if (server.protocol !== 'https:' && !(server.protocol === 'http:' && local)) {
    throw new Error('Host worker requires HTTPS or loopback HTTP');
  }
  if (server.username || server.password || server.search || server.hash || server.pathname !== '/') {
    throw new Error('Expected a server origin');
  }
  return server;
}

export async function runHostCommandOnce(origin: string, token: string, send: typeof fetch = fetch,
  options: { journal?: ReceiptJournal; transportTimeoutMs?: number; execute?: Execute } = {}): Promise<boolean> {
  const server = workerOrigin(origin);
  if (!token.trim()) throw new Error('Host worker requires an enrollment token');

  async function post(action: 'poll' | 'start' | 'finish', body: object) {
    const url = new URL('/api/host-pilot/' + action, server);
    const serialized = JSON.stringify(body);
    // A lost poll could already have reserved a run. Only receipts/results can be replayed.
    const attempts = action === 'poll' ? 1 : 3;
    for (let i = 1; ; i++) {
      let response: Response;
      try {
        response = await send(url, {
          method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
          body: serialized, redirect: 'error', signal: AbortSignal.timeout(options.transportTimeoutMs ?? 30_000),
        });
      } catch {
        if (i === attempts) throw new Error('Host worker could not confirm ' + action);
        await delay(250 * i);
        continue;
      }
      // A 412 start response confirms prelaunch denial has already been recorded.
      if (response.ok || (action === 'start' && response.status === 412)) return response;
      await response.body?.cancel();
      if (response.status === 401) throw new HostCredentialRejected('Host worker ' + action + ' returned HTTP 401');
      if (response.status < 500 || i === attempts) throw new Error('Host worker ' + action + ' returned HTTP ' + response.status);
      await delay(250 * i);
    }
  }

  const journal = options.journal;
  const finish = async (result: CommandResult) => {
    journal?.save(result);
    await (await post('finish', result)).body?.cancel();
    journal?.acknowledge();
  };
  const pending = journal?.pending();
  if (pending) {
    await finish(pending);
    return true;
  }
  const { lease } = pollResponse.parse(await (await post('poll', journal ? { protocol: 2 } : {})).json());
  if (!lease) return false;
  const fence = { attempt: lease.attempt, generation: lease.generation };
  // This built-in handler executes in the worker process recorded by this receipt.
  journal?.begin(fence);
  const expired = () => lease.deadline !== undefined && Date.now() >= Date.parse(lease.deadline);
  if (expired()) {
    await finish({ ...fence, outcome: 'failed', reason: 'Command deadline elapsed before launch' });
    return true;
  }
  let text: string;
  try {
    text = await stageHostInput(server, token, lease, send);
  } catch {
    await finish({ ...fence, outcome: 'failed', reason: 'Input staging or verification failed' });
    return true;
  }
  const start = await post('start', { ...fence, pid: process.pid });
  await start.body?.cancel();
  if (start.status === 412) {
    journal?.acknowledge();
    return true;
  }
  if (expired()) {
    await finish({ ...fence, outcome: 'failed', reason: 'Command deadline elapsed before execution' });
    return true;
  }
  // Only code registered by the worker supplies the handler. A crash here leaves
  // the pre-execution fence on disk; recovery reports uncertainty rather than rerunning it.
  const remaining = lease.deadline ? Math.max(0, Date.parse(lease.deadline) - Date.now()) : 300_000;
  const signal = AbortSignal.timeout(Math.min(remaining, 2_147_483_647));
  let result: CommandResult;
  try {
    result = options.execute ? await options.execute(lease, signal) : await executeHostInput(server, token, lease, text, send, signal);
  } catch {
    result = { ...fence, outcome: 'unknown', reason: 'Execution or output delivery interrupted after start' };
  }
  await finish(expired() || signal.aborted
    ? { ...fence, outcome: 'unknown', reason: 'Command execution exceeded its deadline' } : result);
  return true;
}

export interface RunNodeWorkerOptions {
  machineId: string;
  registry: HostRegistry;
  credentials?: CredentialResolver;
  journal?: ExecJournal;
  send?: typeof fetch;
  transportTimeoutMs?: number;
  includeProbes?: boolean;
  /** Item types this worker can run. Sent with the poll so the server never reserves anything else. */
  acceptedTypes?: readonly string[];
  onTicket?: (item: UnifiedWorkEnvelope, signal: AbortSignal) => Promise<{
    outcome: 'succeeded' | 'failed' | 'cancelled' | 'unknown';
    failurePhase?: 'authorization' | 'preflight' | 'hydration' | 'execution' | 'publication' | 'conflict' | 'unknown' | null;
    result?: Record<string, unknown>;
  }>;
}

/**
 * Single iteration of the unified `/api/nodes/poll` (protocol: 'v1') worker loop.
 * Reports live tool & credentialRef probes, claims one item, dispatches builtin `word-count`,
 * pinned `exec` commands, or ticket handlers, heartbeats while running, and posts terminal finish.
 */
export async function runNodeWorkerOnce(
  origin: string,
  token: string,
  options: RunNodeWorkerOptions,
): Promise<boolean> {
  const server = workerOrigin(origin);
  if (!token.trim()) throw new Error('Host worker requires a host token');
  const send = options.send ?? fetch;
  const timeoutMs = options.transportTimeoutMs ?? 30_000;
  const machine = options.registry.machines.find(m => m.id === options.machineId);

  async function postJson(path: string, body: unknown): Promise<Response> {
    const url = new URL(path, server);
    const response = await send(url, {
      method: 'POST',
      headers: {
        authorization: 'Bearer ' + token,
        'content-type': 'application/json',
      },
      body: JSON.stringify(body),
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (response.status === 401) {
      await response.body?.cancel();
      throw new HostCredentialRejected(`Node worker ${path} returned HTTP 401`);
    }
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`Node worker ${path} returned HTTP ${response.status}`);
    }
    return response;
  }

  let probes: HostProbePayload | undefined;
  if (options.includeProbes !== false && machine) {
    const tools = machine.tools?.length ? await probeTools(machine.tools) : {};
    const credRefs = [
      ...(machine.credentialRefs ?? []),
      ...(machine.repositories?.map(r => r.credentialRef) ?? []),
    ];
    const uniqueCredRefs = [...new Set(credRefs)];
    const credentials =
      uniqueCredRefs.length && options.credentials
        ? await options.credentials.probeAll(uniqueCredRefs)
        : {};
    probes = { tools, credentials };
  }

  const pollRes = await postJson('/api/nodes/poll', {
    protocol: 'v1',
    ...(probes ? { probes } : {}),
    ...(options.acceptedTypes ? { acceptedTypes: [...options.acceptedTypes] } : {}),
  });
  const pollBody = (await pollRes.json()) as { item: UnifiedWorkEnvelope | null };
  const item = pollBody.item;
  if (!item) return false;

  const { attemptId, generation, deadlineAt, heartbeatIntervalMs } = item.lease;
  const remaining = Math.max(1_000, Date.parse(deadlineAt) - Date.now());
  const signal = AbortSignal.timeout(Math.min(remaining, 2_147_483_647));

  const postFinish = async (payload: {
    outcome: 'succeeded' | 'failed' | 'cancelled' | 'unknown';
    failurePhase?: 'authorization' | 'preflight' | 'hydration' | 'execution' | 'publication' | 'conflict' | 'unknown' | null;
    result?: Record<string, unknown> | null;
  }) => {
    const res = await postJson(`/api/nodes/attempts/${encodeURIComponent(attemptId)}/finish`, {
      generation,
      outcome: payload.outcome,
      failurePhase: payload.failurePhase ?? null,
      result: payload.result ?? null,
    });
    await res.body?.cancel();
  };

  if (item.type === 'command') {
    const cmdDef = options.registry.commands.find(c => c.id === item.subtype);
    if (!cmdDef) {
      await postFinish({
        outcome: 'failed',
        failurePhase: 'preflight',
        result: { reason: `Command '${item.subtype}' is not in local registry` },
      });
      return true;
    }
    const executor = commandExecutorOf(cmdDef);
    if (executor.kind === 'builtin' && executor.handler === 'word-count') {
      const text = typeof item.payload.text === 'string' ? item.payload.text : '';
      const words = text.trim() ? text.trim().split(/\s+/).length : 0;
      await postFinish({
        outcome: 'succeeded',
        failurePhase: null,
        result: { count: words },
      });
      return true;
    }

    const profile = cmdDef.environment
      ? options.registry.environmentProfiles?.find(p => p.id === cmdDef.environment)
      : undefined;

    const execResult = await executePinnedCommand({
      command: cmdDef,
      payload: item.payload,
      profile,
      credentials: options.credentials,
      journal: options.journal,
      fence: { attempt: attemptId, generation },
      signal,
      heartbeatIntervalMs,
      onHeartbeat: async (logs) => {
        const hbRes = await postJson(`/api/nodes/attempts/${encodeURIComponent(attemptId)}/heartbeat`, {
          generation,
          logs,
        });
        return (await hbRes.json()) as { state: 'ok' | 'cancelled' };
      },
    });

    await postFinish({
      outcome: execResult.outcome,
      failurePhase: execResult.failurePhase,
      result: execResult.result ?? (execResult.reason ? { reason: execResult.reason } : null),
    });
    return true;
  }

  if (item.type === 'ticket' && options.onTicket) {
    const ticketRes = await options.onTicket(item, signal);
    await postFinish({
      outcome: ticketRes.outcome,
      failurePhase: ticketRes.failurePhase ?? null,
      result: ticketRes.result ?? null,
    });
    return true;
  }

  await postFinish({
    outcome: 'failed',
    failurePhase: 'preflight',
    result: { reason: `Unsupported item type '${item.type}/${item.subtype}' on this worker` },
  });
  return true;
}
