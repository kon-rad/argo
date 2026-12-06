import { join } from 'node:path';
import type { HostRegistry } from '@secondbrain/contracts/hosts';
import { readEffectiveHostRegistry } from './config.js';
import { CredentialResolver } from './credentials.js';
import type { ReceiptJournal } from './receiptJournal.js';
import { runTicketOnce } from './ticket-worker.js';
import { HostCredentialRejected, runHostCommandOnce, runNodeWorkerOnce, type RunNodeWorkerOptions } from './worker.js';

/**
 * The core node queue runs only command items on this worker until a unified ticket handler exists.
 * Tickets keep their own lease protocol (`/tickets/poll`), so a core poll must never claim one.
 */
export const CORE_ACCEPTED_TYPES = ['command'] as const;

/**
 * Options for the core `/api/nodes/poll` loop, from the machine's own entry in the vault registry and the
 * host-local credential map. Undefined when this machine is not in the registry: the worker then keeps the
 * legacy loops only and says so once.
 */
export function coreNodeOptions(vaultRoot: string, machineId: string, home: string,
  read: (vault: string) => HostRegistry = readEffectiveHostRegistry): RunNodeWorkerOptions | undefined {
  const registry = read(vaultRoot);
  if (!registry.machines.some(m => m.id === machineId)) return undefined;
  return {
    machineId,
    registry,
    credentials: new CredentialResolver({ filePath: join(home, '.secondbrain', 'node', 'credentials.json') }),
    acceptedTypes: CORE_ACCEPTED_TYPES,
  };
}

export interface WorkerCycleDeps {
  journal?: ReceiptJournal;
  core?: RunNodeWorkerOptions;
  tickets?: Parameters<typeof runTicketOnce>[2];
  signal?: AbortSignal;
  send?: typeof fetch;
  /** Where a failed core poll is reported. Only the error message is logged: never a token or credential. */
  log?: (line: string) => void;
}

/**
 * One pass of the deployed host worker: legacy command recovery and leases first (so a pending receipt is
 * always delivered), then one core node command item, then one coding ticket. Returns true if any of them did
 * work. A rejected machine credential stops the worker; any other core failure (an older server, a registry
 * not yet applied) is logged and the legacy loops keep running.
 */
export async function runWorkerCycle(origin: string, token: string, deps: WorkerCycleDeps = {}): Promise<boolean> {
  const send = deps.send ?? fetch;
  const aborted = () => deps.signal?.aborted === true;
  let worked = await runHostCommandOnce(origin, token, send, { ...(deps.journal ? { journal: deps.journal } : {}) });
  if (deps.core && !aborted()) {
    try {
      worked = (await runNodeWorkerOnce(origin, token, { ...deps.core, send: deps.core.send ?? send })) || worked;
    } catch (error) {
      if (error instanceof HostCredentialRejected) throw error;
      (deps.log ?? console.error)('Core node poll failed: ' + (error instanceof Error ? error.message : 'unknown error'));
    }
  }
  if (deps.tickets && !aborted()) worked = (await runTicketOnce(origin, token, { send, ...deps.tickets })) || worked;
  return worked;
}
