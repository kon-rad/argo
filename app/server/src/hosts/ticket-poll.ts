import type { TicketLauncher } from './ticket-worker.js';
import { hostCodingRuntime } from './coding-worker.js';

/**
 * The ticket options the worker loop passes to `runTicketOnce` when an operator opts in with
 * `SECONDBRAIN_HOST_CODING_VAULT`. Only `coding` leases have a real launcher on this host: any other kind
 * is refused before a workspace is built, so a research lease can never start the coding harness.
 */
export function codingTicketOptions(vaultRoot: string, home: string, executable = 'codex', claudeExecutable = 'claude') {
  const { coding, launcher } = hostCodingRuntime(vaultRoot, home, executable, claudeExecutable);
  const guarded: TicketLauncher = (lease, workspace, signal) => {
    if (lease.contract.kind !== 'coding') return Promise.reject(new Error('This host launches coding tickets only'));
    return launcher(lease, workspace, signal);
  };
  return { vaultRoot, launcher: guarded, coding };
}
