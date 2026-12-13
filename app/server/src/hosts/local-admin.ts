import type { HostService } from './service.js';

/**
 * Pairing without a browser, for a self-hosted server. These run on the server machine and talk to its database
 * directly, so the authorization is shell access to the account that holds the database credentials. A hosted
 * installation has no such shell and keeps approving on the web page.
 */
const agentMarkers = ['SECONDBRAIN_AGENT_TOKEN', 'ORG_AGENT', 'SECONDBRAIN_HOST_SESSION_FILE'] as const;

/**
 * The HTTP routes forbid agent credentials from pairing. Keep the same rule here for anything launched from an agent
 * run. This stops an agent from pairing a machine by accident; the real boundary is that agent accounts must not be
 * able to read the server's database credentials.
 */
export function assertOwnerShell(env: NodeJS.ProcessEnv = process.env) {
  const found = agentMarkers.find(name => env[name]?.trim());
  if (found) throw new Error('Refusing host administration inside an agent run (' + found + ' is set). Run it from the owner\'s own shell on the server.');
}

/** Runs one action against the active registry in its own transaction. */
export type WithService = <T>(action: (service: HostService) => Promise<T>) => Promise<T>;

/** One-time enrollment code for `secondbrain host enroll`. Expires in 10 minutes and works once. */
export function issueEnrollmentCode(withService: WithService, machine: string) {
  return withService(async service => (await service.issueCode(machine)).code);
}

/**
 * Approve a pending device code after the caller confirms the machine it names. The lookup and the approval are
 * separate transactions, so a slow answer at the prompt never holds a database lock.
 */
export async function approvePairing(withService: WithService, code: string, confirm: (machine: string) => Promise<boolean>) {
  const pending = await withService(service => service.pairLookup(code));
  if (!pending.approved && !await confirm(pending.machine)) return { machine: pending.machine, approved: false };
  await withService(service => service.pairApprove(code));
  return { machine: pending.machine, approved: true };
}
