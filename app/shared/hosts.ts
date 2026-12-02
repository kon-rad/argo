import { z } from 'zod';
import { credentialRef, RUNTIMES, TASK_KINDS, vaultPath } from './tasks.js';

const id = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/);
const unique = (values: string[]) => new Set(values).size === values.length;

// Pilot command handlers are built into the worker. Requests contain data only.
export const commandDefinition = z.strictObject({
  id, handler: z.literal('word-count'), minRamGiB: z.number().positive().optional(),
});
const ids = z.array(id).refine(unique, 'duplicate ID');
const account = z.string().regex(/^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,37}[a-zA-Z0-9])?$/);
const repositoryDefinition = z.strictObject({
  id, url: z.string().regex(/^github\.com\/[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/),
  base: z.string().min(1).max(255),
});
const machineRepository = z.strictObject({
  repo: id,
  checkout: z.string().regex(/^\/[^\r\n\0]+$/).refine(path => !path.split('/').includes('..')),
  githubIdentity: account,
  credentialRef: id,
  operations: z.array(z.enum(['read', 'push', 'pull-request'])).nonempty().refine(unique),
});
// An environment profile names what a task needs from a host: tools and credential references. Never values.
const environmentProfile = z.strictObject({
  id, tools: ids.optional(),
  credentialRefs: z.array(z.string().regex(/^[a-z][a-z0-9._-]{0,63}$/)).refine(unique, 'duplicate credential reference').optional(),
});
export const agentCommandGrant = z.union([
  id,
  z.strictObject({ id, approval: z.enum(['auto', 'owner-required']).default('auto') }),
]);
export type AgentCommandGrant = z.infer<typeof agentCommandGrant>;
export type NormalizedAgentCommand = { id: string; approval: 'auto' | 'owner-required' };

export function normalizeAgentCommand(entry: AgentCommandGrant): NormalizedAgentCommand {
  return typeof entry === 'string' ? { id: entry, approval: 'auto' } : { id: entry.id, approval: entry.approval };
}

export function agentCommandIds(grant: { commands: readonly AgentCommandGrant[] }): string[] {
  return grant.commands.map(entry => (typeof entry === 'string' ? entry : entry.id));
}

export const agentRepoGrant = z.strictObject({
  repo: id,
  operations: z.array(z.enum(['read', 'push', 'pull-request'])).nonempty().refine(unique, 'duplicate operation'),
});

const agentGrant = z.strictObject({
  id,
  githubIdentity: account.optional(),
  repos: z.array(agentRepoGrant).refine(rows => unique(rows.map(row => row.repo)), 'duplicate agent repository').optional(),
  environments: ids.optional(),
  credentialRefs: z.array(credentialRef).refine(unique, 'duplicate credential reference').optional(),
  commands: z.array(agentCommandGrant).refine(rows => unique(rows.map(entry => normalizeAgentCommand(entry).id)), 'duplicate agent command'),
  vaultReadRoots: z.array(vaultPath).refine(unique, 'duplicate vault read root').optional(),
  vaultWriteRoots: z.array(vaultPath).refine(unique, 'duplicate vault write root').optional(),
  scopes: z.strictObject({
    board: z.array(z.string()).optional(),
    org: z.array(z.string()).optional(),
    memory: z.array(z.string()).optional(),
  }).optional(),
});
export const machineDefinition = z.strictObject({
  id, enabled: z.boolean(), slots: z.number().int().min(1).max(128),
  commands: z.array(id).refine(unique, 'duplicate command'),
  ramGiB: z.number().positive().optional(),
  tools: ids.optional(),
  servers: ids.optional(),
  repositories: z.array(machineRepository)
    .refine(rows => unique(rows.map(row => JSON.stringify([row.repo, row.githubIdentity.toLowerCase()]))),
      'duplicate repository identity mapping').optional(),
  allowAgentSessions: z.boolean().optional(),
  ownerWorkstation: z.boolean().optional(),
  // Ticket execution. Absent means the machine serves no worker-owned tickets.
  runtimes: z.array(z.enum(RUNTIMES)).refine(unique, 'duplicate runtime').optional(),
  taskKinds: z.array(z.enum(Object.keys(TASK_KINDS) as [string, ...string[]])).refine(unique, 'duplicate task kind').optional(),
  environments: ids.optional(),
  // Absolute paths of the harness binaries on this machine, so the worker needs no environment variables or PATH.
  executables: z.partialRecord(z.enum(RUNTIMES), z.string().regex(/^\/[^\x00-\x1f\x7f]+$/, 'executable must be an absolute path')).optional(),
});
export const hostRegistry = z.strictObject({
  commands: z.array(commandDefinition), machines: z.array(machineDefinition),
  agents: z.array(agentGrant).optional(), repositories: z.array(repositoryDefinition).optional(),
  environmentProfiles: z.array(environmentProfile).optional(),
}).superRefine((registry, ctx) => {
  const profiles = registry.environmentProfiles ?? [];
  if (!unique(profiles.map(profile => profile.id))) ctx.addIssue({ code: 'custom', message: 'duplicate environment profile' });
  for (const machine of registry.machines) {
    for (const profile of machine.environments ?? [])
      if (!profiles.some(entry => entry.id === profile)) ctx.addIssue({ code: 'custom', message: 'unknown environment profile: ' + profile });
    // A machine that lists a task kind must run at least one harness that kind supports, or the combination is unsupported.
    for (const kind of machine.taskKinds ?? []) {
      const harnesses: readonly string[] = TASK_KINDS[kind as keyof typeof TASK_KINDS].harnesses;
      if (!(machine.runtimes ?? []).some(runtime => harnesses.includes(runtime)))
        ctx.addIssue({ code: 'custom', message: 'unsupported runtime for task kind: ' + kind });
    }
  }
  const commands = registry.commands.map(record => record.id);
  const repositories = (registry.repositories ?? []).map(record => record.id);
  const agents = registry.agents ?? [];
  const identities = new Set(agents.flatMap(agent => agent.githubIdentity ? [agent.githubIdentity.toLowerCase()] : []));
  if (!unique(repositories) || !unique(agents.map(agent => agent.id)))
    ctx.addIssue({ code: 'custom', message: 'duplicate repository or agent' });
  for (const agent of agents) {
    for (const command of agentCommandIds(agent))
      if (!commands.includes(command)) ctx.addIssue({ code: 'custom', message: 'unknown agent command: ' + command });
    for (const repoGrant of agent.repos ?? [])
      if (!repositories.includes(repoGrant.repo)) ctx.addIssue({ code: 'custom', message: 'unknown agent repository: ' + repoGrant.repo });
    for (const env of agent.environments ?? [])
      if (!profiles.some(entry => entry.id === env)) ctx.addIssue({ code: 'custom', message: 'unknown agent environment profile: ' + env });
  }
  for (const machine of registry.machines) {
    for (const mapping of machine.repositories ?? []) {
      if (!repositories.includes(mapping.repo)) ctx.addIssue({ code: 'custom', message: 'unknown repository' });
      if (!identities.has(mapping.githubIdentity.toLowerCase()))
        ctx.addIssue({ code: 'custom', message: 'unknown repository identity' });
    }
  }
  if (!unique(commands) || !unique(registry.machines.map(record => record.id)))
    ctx.addIssue({ code: 'custom', message: 'duplicate registry identity' });
  for (const machine of registry.machines)
    for (const command of machine.commands)
      if (!commands.includes(command)) ctx.addIssue({ code: 'custom', message: 'unknown command: ' + command });
});
export const artifactMaxBytes = 4 * 1024 * 1024;
export const artifactRef = z.strictObject({
  id: z.uuid(), bytes: z.number().int().min(0).max(artifactMaxBytes), sha256: z.string().regex(/^[a-f0-9]{64}$/),
});
export type ArtifactRef = z.infer<typeof artifactRef>;
const inputs = { text: z.string().max(65536).optional(), input: artifactRef.optional() };
const oneInput = (data: { text?: string; input?: ArtifactRef }) => (data.text === undefined) !== (data.input === undefined);
export const commandRequest = z.strictObject({ command: id, requestKey: id, ...inputs }).refine(oneInput, 'Expected one input');
export const commandLease = z.strictObject({
  commandRevision: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  registryRevision: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  runId: id.optional(), deadline: z.iso.datetime().optional(),
  attempt: id, generation: z.number().int().positive(), command: id, handler: z.literal('word-count'), ...inputs,
}).refine(oneInput, 'Expected one input');
export const launchReceipt = z.strictObject({
  attempt: id, generation: z.number().int().positive(), pid: z.number().int().positive(),
});
export const commandResult = z.discriminatedUnion('outcome', [
  z.strictObject({ attempt: id, generation: z.number().int().positive(), outcome: z.literal('succeeded'), count: z.number().int().nonnegative(), output: artifactRef.optional() }),
  z.strictObject({ attempt: id, generation: z.number().int().positive(), outcome: z.literal('unknown'), reason: z.string().min(1).max(512) }),
  z.strictObject({ attempt: id, generation: z.number().int().positive(), outcome: z.literal('failed'), reason: z.string().min(1).max(512) }),
]);
export type HostRegistry = z.infer<typeof hostRegistry>;
export type CommandLease = z.infer<typeof commandLease>;
export type CommandResult = z.infer<typeof commandResult>;

export type HostAvailability = 'unconfigured' | 'offline' | 'busy' | 'available';
export type DiscoveredCommand = z.infer<typeof commandDefinition> & {
  permitted: true; availability: HostAvailability;
  hosts: { id: string; slots: number; online: boolean; lastSeen: string | null; freeSlots: number }[];
  inputSchema: Record<string, unknown>; outputSchema: Record<string, unknown>;
  /** Owner view only: the agents the applied policy lets request this command. Never sent to an agent caller. */
  grantedTo?: string[];
};
export type HostCommandLog = { at: string; event: string };
/** What an operator sees for a run, derived from the stored state. `delivered` means the result is stored. */
export type HostCommandDelivery = 'queued' | 'claimed' | 'running' | 'delivered' | 'failed' | 'reconciling';
/** Where a failed run stopped: before any lease, while staging or preflighting, or while the program ran. */
export type HostCommandFailurePhase = 'authorization' | 'preflight' | 'execution' | 'unknown';
export type HostCommandHistoryEntry = {
  id: string; command: string; machine: string | null; state: string; attempt: string | null;
  parentTicket: string | null; requester: string; createdAt: string; startedAt: string | null;
  finishedAt: string | null; result: CommandResult | null; logs: HostCommandLog[];
  delivery: HostCommandDelivery; failurePhase: HostCommandFailurePhase | null; failureReason: string | null;
  commandRevision: string | null; registryRevision: string | null;
  input: ArtifactRef | null; output: ArtifactRef | null;
};

const secretPatterns: [RegExp, (match: string) => string][] = [
  [/\b(?:hca|sbb|sbn)_[A-Za-z0-9_-]{8,}/g, () => '[redacted]'],
  [/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, () => 'Bearer [redacted]'],
  [/\b(?:__Host-)?sb_session=[^\s;]+/g, () => 'sb_session=[redacted]'],
  [/(?:authorization|cookie|password|secret|token)\s*[:=]\s*\S+/gi, match => match.split(/[:=]/)[0] + '=[redacted]'],
  [/(?:\/Users|\/home)\/[^\s/]+/g, () => '~'],
];
/** Strip credentials and home-directory prefixes from text a worker reported, before any page shows it. */
export function redactLog(text: string, limit = 512): string {
  let out = text;
  for (const [pattern, replace] of secretPatterns) out = out.replace(pattern, replace);
  return out.length > limit ? out.slice(0, limit) + '...' : out;
}
