import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { ReceiptJournal } from './hosts/receiptJournal.js';
import { readEnrollment } from './hosts/lifecycle.js';
import { setTimeout as delay } from 'node:timers/promises';
import { HostCredentialRejected, runHostCommandOnce } from './hosts/worker.js';
import { runTicketOnce } from './hosts/ticket-worker.js';
import { codingTicketOptions } from './hosts/ticket-poll.js';

async function main() {
  const [server, mode, ...extra] = process.argv.slice(2);
  if (!server || (mode !== undefined && mode !== '--once') || extra.length) {
    throw new Error('Usage: cli-host-worker <server-origin> [--once]');
  }
  const enrollment = server === '--enrolled' ? readEnrollment(homedir()) : undefined;
  const origin = enrollment?.origin ?? server;
  const token = enrollment?.token ?? process.env.SECONDBRAIN_HOST_TOKEN;
  if (!token) throw new Error('Set SECONDBRAIN_HOST_TOKEN to the enrolled machine token');
  const binding = createHash('sha256').update(new URL(origin).origin).update('\0').update(token).digest('hex');
  const root = process.env.SECONDBRAIN_HOST_STATE_DIR ?? join(homedir(), '.secondbrain', 'host-receipts');
  const journal = new ReceiptJournal(join(root, binding));
  // Coding tickets are opt-in: set the vault that holds this host's registry. Unset, only commands are polled.
  const codingVault = process.env.SECONDBRAIN_HOST_CODING_VAULT;
  const tickets = codingVault ? codingTicketOptions(codingVault, homedir(), process.env.SECONDBRAIN_HOST_CODEX ?? 'codex', process.env.SECONDBRAIN_HOST_CLAUDE ?? 'claude') : undefined;
  const drain = new AbortController();
  const stop = () => drain.abort();
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  if (enrollment) console.log('Polling as ' + enrollment.machine);
  try {
    while (!drain.signal.aborted) {
      let worked = await runHostCommandOnce(origin, token, fetch, { journal });
      if (tickets && !drain.signal.aborted) worked = (await runTicketOnce(origin, token, tickets)) || worked;
      if (mode === '--once') break;
      if (!worked && !drain.signal.aborted) {
        await delay(5000, undefined, { signal: drain.signal }).catch(error => {
          if (!drain.signal.aborted) throw error;
        });
      }
    }
  } catch (error) {
    if (!enrollment || !(error instanceof HostCredentialRejected)) throw error;
    console.error('Machine credential rejected. Worker stopped.');
  } finally {
    journal.close();
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
  }
}

main().catch(error => {
  console.error(error instanceof Error ? error.message : 'Host worker failed');
  process.exitCode = 1;
});
