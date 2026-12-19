import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { readEffectiveHostRegistry } from './hosts/config.js';
import { ReceiptJournal } from './hosts/receiptJournal.js';
import { readEnrollment } from './hosts/lifecycle.js';
import { setTimeout as delay } from 'node:timers/promises';
import { HostCredentialRejected, workerOrigin, type RunNodeWorkerOptions } from './hosts/worker.js';
import { codingTicketOptions } from './hosts/ticket-poll.js';
import { reportReusableCommands } from './hosts/reusable-commands.js';
import { runBoardTicket } from './hosts/board-worker.js';
import { coreNodeOptions, runWorkerCycle } from './hosts/worker-cycle.js';

/** The vault is the directory that holds this engine checkout (`<vault>/.secondbrain/...`); no setting needed. */
function findVault(): string | undefined {
  if (process.env.SECONDBRAIN_HOST_CODING_VAULT) return process.env.SECONDBRAIN_HOST_CODING_VAULT;
  let dir = dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 12; i++, dir = dirname(dir)) {
    if (['.zovo', '.secondbrain'].some(engine => existsSync(join(dir, engine, 'addons', 'agent-dock', 'bin', 'agent-dock')))) return dir;
  }
  return undefined;
}

async function main() {
  const [server, mode, ...extra] = process.argv.slice(2);
  if (!server || (mode !== undefined && mode !== '--once') || extra.length) {
    throw new Error('Usage: cli-host-worker <server-origin> [--once]');
  }
  const enrollment = server === '--enrolled' ? readEnrollment(homedir()) : undefined;
  const origin = workerOrigin(enrollment?.origin ?? server).origin;
  const token = enrollment?.token ?? process.env.SECONDBRAIN_HOST_TOKEN;
  if (!token) throw new Error('Set SECONDBRAIN_HOST_TOKEN to the enrolled machine token');
  const binding = createHash('sha256').update(new URL(origin).origin).update('\0').update(token).digest('hex');
  const root = process.env.SECONDBRAIN_HOST_STATE_DIR ?? join(homedir(), '.secondbrain', 'host-receipts');
  // Agent Dock board runs require only pairing. Optional command and Git workers have independent configuration.
  const vault = findVault();
  let journal: ReceiptJournal | undefined;
  let tickets: ReturnType<typeof codingTicketOptions> | undefined;
  // Core node commands (`/api/nodes/poll`, command items only) need this machine's id and its registry entry,
  // so they run for an enrolled worker whose vault lists the machine.
  let core: RunNodeWorkerOptions | undefined;
  const codingVault = enrollment ? findVault() : process.env.SECONDBRAIN_HOST_CODING_VAULT;
  try {
    journal = new ReceiptJournal(join(root, binding));
    if (enrollment && codingVault && existsSync(join(codingVault, '.agents','org','config','machines'))) {
      core = coreNodeOptions(codingVault, enrollment.machine, homedir());
    }
    if (codingVault && (!enrollment || core)) {
      const machine = enrollment ? readEffectiveHostRegistry(codingVault).machines.find(row => row.id === enrollment.machine) : undefined;
      if (!enrollment || machine?.taskKinds?.includes('coding')) {
        tickets = codingTicketOptions(codingVault, homedir(),
          machine?.executables?.codex ?? process.env.SECONDBRAIN_HOST_CODEX ?? 'codex',
          machine?.executables?.['claude-code'] ?? process.env.SECONDBRAIN_HOST_CLAUDE ?? 'claude');
      }
    }
  } catch (error) {
    if (!enrollment || !vault) throw error;
    console.error('Legacy host setup failed:', error instanceof Error ? error.message : String(error));
  }
  const drain = new AbortController();
  const stop = () => drain.abort();
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  if (enrollment) console.log('Polling as ' + enrollment.machine);
  // A running agent can request a command on its own host. Keep polling commands during long runs.
  const board = async () => {
    while (vault && !drain.signal.aborted && mode !== '--once') {
      try { await runBoardTicket(origin, token, vault, drain.signal); }
      catch { console.error('Board run interrupted'); }
      await delay(5000, undefined, { signal: drain.signal }).catch(() => {});
    }
  };
  const catalog = async () => {
    while (vault && !drain.signal.aborted && mode !== '--once') {
      try { await reportReusableCommands(origin, token, vault); }
      catch (error) {
        console.error('Reusable command catalog unavailable:', error instanceof Error ? error.message : String(error));
      }
      await delay(15000, undefined, { signal: drain.signal }).catch(() => {});
    }
  };
  const polling = Promise.all([board(), catalog()]);
  try {
    while (!drain.signal.aborted) {
      if (mode === '--once' && vault && await runBoardTicket(origin, token, vault, drain.signal)) break;
      let worked = false;
      if (journal) {
        try {
          worked = await runWorkerCycle(origin, token, { journal, core, tickets, signal: drain.signal });
        } catch (error) {
          if (!enrollment || !vault || error instanceof HostCredentialRejected) throw error;
          console.error('Legacy host poll failed:', error instanceof Error ? error.message : String(error));
        }
      }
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
    stop();
    await polling;
    journal?.close();
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
  }
}

main().catch(error => {
  console.error(error instanceof Error ? error.message : 'Host worker failed');
  process.exitCode = 1;
});
