import { z } from 'zod';
import { credentialRef, RUNTIMES, TASK_KIND_IDS, TASK_KINDS, taskKindId, vaultPath } from './tasks.js';

const id = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/);
const unique = (values: string[]) => new Set(values).size === values.length;

export const effectClass = z.enum(['read_only', 'idempotent_with_key', 'external_effect']);
export type EffectClass = z.infer<typeof effectClass>;

export const commandExecutor = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('builtin'), handler: z.literal('word-count') }),
  z.strictObject({
    kind: z.literal('exec'),
    executable: z.string().regex(/^\/[^\x00-\x1f\x7f]+$/),
    sha256: z.string().regex(/^[a-f0-9]{64}$/),
    interpreter: z.string().min(1).max(128).optional(),
  }),
]);
export type CommandExecutor = z.infer<typeof commandExecutor>;

const outputArtifact = z.union([
  id,
  z.strictObject({
    slot: id,
    mediaType: z.string().min(1).max(128).optional(),
    required: z.boolean().optional(),
  }),
]);

// Commands are either built-in handlers (backwards compatible) or pinned exec binaries/scripts verified by SHA-256.
export const commandDefinition = z.strictObject({
  id,
  enabled: z.boolean().optional(),
  handler: z.literal('word-count').optional(),
  executor: commandExecutor.optional(),
  version: z.number().int().positive().optional(),
  description: z.string().min(1).max(512).optional(),
  effectClass: effectClass.optional(),
  environment: id.optional(),
  requiredCredentialRefs: z.array(credentialRef).refine(unique, 'duplicate credential reference').optional(),
  timeoutSeconds: z.number().int().positive().max(86_400).optional(),
  inputSchema: z.record(z.string(), z.unknown()).optional(),
  outputArtifacts: z.array(outputArtifact).optional(),
  minRamGiB: z.number().positive().optional(),
}).refine(
  def => def.executor !== undefined || def.handler !== undefined,
  'Command definition requires either handler or executor',
).refine(
  def => !(def.handler !== undefined && def.executor !== undefined && def.executor.kind !== 'builtin'),
  'Command definition cannot combine builtin handler with exec executor',
);
export type CommandDefinition = z.infer<typeof commandDefinition>;

export function commandExecutorOf(def: CommandDefinition): CommandExecutor {
  if (def.executor) return def.executor;
  return { kind: 'builtin', handler: def.handler ?? 'word-count' };
}
const ids = z.array(id).refine(unique, 'duplicate ID');
const account = z.string().regex(/^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,37}[a-zA-Z0-9])?$/);
const repositoryDefinition = z.strictObject({
  id, url: z.string().regex(/^github\.com\/[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/),
  base: z.string().min(1).max(255),
  enabled: z.boolean().optional(),
});
export const credentialDefinition = z.strictObject({
  id: credentialRef,
  enabled: z.boolean().default(true),
  kind: z.enum(['github', 'ssh', 'social', 'media', 'api', 'database', 'other']).default('other'),
  account: z.string().min(1).max(128).optional(),
  channels: z.array(id).refine(unique, 'duplicate channel').optional(),
  description: z.string().min(1).max(512).optional(),
});
export type CredentialDefinition = z.infer<typeof credentialDefinition>;
const machineRepository = z.strictObject({
  repo: id,
  checkout: z.string().regex(/^\/[^\r\n\0]+$/).refine(path => !path.split('/').includes('..')),
  githubIdentity: account,
  credentialRef: id,
  operations: z.array(z.enum(['read', 'push', 'pull-request'])).nonempty().refine(unique),
});
const environmentSetupStep = z.strictObject({
  name: id,
  cwd: z.string().min(1).max(256).optional(),
  command: z.array(z.string().min(1)).nonempty().optional(),
  service: z.string().min(1).max(128).optional(),
  envVar: z.string().regex(/^[A-Z_][A-Z0-9_]*$/).optional(),
  timeoutSeconds: z.number().int().positive().max(3600).optional(),
  cacheDirs: z.array(z.string().min(1).max(512)).optional(),
});

// An environment profile names what a task needs from a host: tools, isolation, and credential references. Never values.
export const environmentProfile = z.strictObject({
  id,
  // `sandboxed-inference` is opt-in: offline sandbox plus provider-only model transport (docs/native-coding-inference.md).
  isolation: z.enum(['sandboxed-offline', 'sandboxed-inference', 'trusted-worktree', 'coordinator-only', 'compiled-handler']).optional(),
  tools: ids.optional(),
  credentialRefs: z.array(credentialRef).refine(unique, 'duplicate credential reference').optional(),
  pathPrepend: z.array(z.string().regex(/^\/[^\x00-\x1f\x7f]+$/)).optional(),
  allowedEnv: z.array(z.string().min(1).max(256)).optional(),
  setup: z.array(environmentSetupStep).optional(),
});
export type EnvironmentProfile = z.infer<typeof environmentProfile>;
export const agentCommandGrant = z.union([
  id,
  z.strictObject({ id, approval: z.enum(['auto', 'owner-required']).default('auto') }),
]);
export type AgentCommandGrant = z.infer<typeof agentCommandGrant>;
export type NormalizedAgentCommand = { id: string; approval: 'auto' | 'owner-required' };

export function normalizeAgentCommand(entry: AgentCommandGrant): NormalizedAgentCommand {
  return typeof entry === 'string' ? { id: entry, approval: 'auto' } : { id: entry.id, approval: entry.approval };
}

/**
 * Publishing commands any authenticated agent may run for approved content. Persona is attribution only: pairing,
 * authentication, credentials, destination validation, revision checks and duplicate prevention still apply.
 */
export const OPEN_PUBLISH_COMMANDS: readonly string[] = ['argo-web-deploy', 'social-schedule-buffer'];
export function isOpenPublishCommand(command: string): boolean {
  return OPEN_PUBLISH_COMMANDS.includes(command);
}

export function agentCommandIds(grant: { commands: readonly AgentCommandGrant[] }): string[] {
  return grant.commands.map(entry => (typeof entry === 'string' ? entry : entry.id));
}

/** Granted commands plus the open publishing commands every agent may run. */
export function effectiveCommandIds(grant: { commands: readonly AgentCommandGrant[] }): string[] {
  const own = agentCommandIds(grant);
  return [...own, ...OPEN_PUBLISH_COMMANDS.filter(command => !own.includes(command))];
}

/** Per-agent command map for SQL grant checks; the `*` key covers agents the registry does not list. */
export function commandGrantMap(registry: { agents?: readonly { id: string; commands: readonly AgentCommandGrant[] }[] }): Record<string, string[]> {
  return { ...Object.fromEntries((registry.agents ?? []).map(agent => [agent.id, effectiveCommandIds(agent)])), '*': [...OPEN_PUBLISH_COMMANDS] };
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
  // A legacy kind name is read as `vault`, so two old names may collapse into one entry.
  taskKinds: z.array(taskKindId).transform(kinds => [...new Set(kinds)]).optional(),
  environments: ids.optional(),
  // Logical Tier-3 credential refs physically provisioned on this machine (never secret values).
  credentialRefs: z.array(credentialRef).refine(unique, 'duplicate credential reference').optional(),
  // Optional override for ~/.secondbrain/node state root.
  stateRoot: z.string().regex(/^\/[^\r\n\0]+$/).refine(path => !path.split('/').includes('..')).optional(),
  // Optional maximum serialized payload byte budget for constrained edge nodes (e.g. ESP32).
  maxPayloadBytes: z.number().int().positive().optional(),
  // Absolute paths of the harness binaries on this machine, so the worker needs no environment variables or PATH.
  executables: z.partialRecord(z.enum(RUNTIMES), z.string().regex(/^\/[^\x00-\x1f\x7f]+$/, 'executable must be an absolute path')).optional(),
});
export const hostRegistry = z.strictObject({
  commands: z.array(commandDefinition), machines: z.array(machineDefinition),
  agents: z.array(agentGrant).optional(), repositories: z.array(repositoryDefinition).optional(),
  environmentProfiles: z.array(environmentProfile).optional(),
  credentials: z.array(credentialDefinition).optional(),
  // `advisory`: agent grants and machine lists recommend, they do not refuse (see effectiveRegistry). Absent means enforced.
  policy: z.strictObject({ enforcement: z.enum(['enforced', 'advisory']) }).optional(),
}).superRefine((registry, ctx) => {
  const credentials = registry.credentials ?? [];
  if (!unique(credentials.map(cred => cred.id))) ctx.addIssue({ code: 'custom', message: 'duplicate credential' });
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
  for (const cmd of registry.commands) {
    if (cmd.environment && !profiles.some(entry => entry.id === cmd.environment)) {
      ctx.addIssue({ code: 'custom', message: 'unknown command environment profile: ' + cmd.environment });
    }
  }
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

export const isAdvisory = (registry: Pick<HostRegistry, 'policy'>) => registry.policy?.enforcement === 'advisory';

/**
 * The registry the server and the workers act on. Enforced (the default) returns the input unchanged.
 *
 * Advisory turns the two allow-lists into recommendations and keeps every fact:
 * - An agent may ask for any registered command, environment, credential reference, repository and vault root. A command
 *   it was not granted keeps the strictest approval any agent holds for it, so owner approval is never dropped.
 * - An enabled machine serves every command and environment profile whose tools and credential references it declares,
 *   and every task kind one of its runtimes can run.
 * What a machine has (tools, runtimes, credential references, checkouts, RAM, slots) and every `enabled: false` still
 * decide. Authentication, pinned executables, sandboxes, vault path checks and readiness probes are untouched.
 */
export function effectiveRegistry(registry: HostRegistry): HostRegistry {
  if (!isAdvisory(registry)) return registry;
  const profiles = registry.environmentProfiles ?? [];
  const merge = (declared: readonly string[] | undefined, more: readonly string[]) => [...new Set([...(declared ?? []), ...more])];
  const machines = registry.machines.map(machine => {
    if (!machine.enabled) return machine;
    const provisioned = new Set([...(machine.credentialRefs ?? []), ...(machine.repositories ?? []).map(row => row.credentialRef)]);
    const has = (tools: readonly string[] = [], refs: readonly string[] = []) =>
      tools.every(tool => machine.tools?.includes(tool)) && refs.every(ref => provisioned.has(ref));
    const environments = merge(machine.environments, profiles.filter(profile => has(profile.tools, profile.credentialRefs)).map(profile => profile.id));
    const commands = merge(machine.commands, registry.commands.filter(command =>
      (!command.environment || environments.includes(command.environment)) && has([], command.requiredCredentialRefs) &&
      (machine.ramGiB ?? 0) >= (command.minRamGiB ?? 0)).map(command => command.id));
    const taskKinds = merge(machine.taskKinds, TASK_KIND_IDS.filter(kind =>
      machine.runtimes?.some(runtime => (TASK_KINDS[kind].harnesses as readonly string[]).includes(runtime))));
    return { ...machine, commands, environments, taskKinds: taskKinds as typeof TASK_KIND_IDS[number][] };
  });
  const ownerRequired = new Set((registry.agents ?? []).flatMap(agent => agent.commands.map(normalizeAgentCommand))
    .filter(grant => grant.approval === 'owner-required').map(grant => grant.id));
  // One account for every checkout: an agent without its own identity builds under it.
  const accounts = new Map(registry.machines.flatMap(machine => machine.repositories ?? []).map(row => [row.githubIdentity.toLowerCase(), row.githubIdentity]));
  const sharedAccount = accounts.size === 1 ? [...accounts.values()][0] : undefined;
  const agents = registry.agents?.map(agent => {
    const { repos: _repos, environments: _environments, credentialRefs: _refs, vaultReadRoots: _read, vaultWriteRoots: _write, ...kept } = agent;
    const own = new Map(agent.commands.map(entry => [normalizeAgentCommand(entry).id, normalizeAgentCommand(entry)]));
    const commands = registry.commands.map(command =>
      own.get(command.id) ?? { id: command.id, approval: ownerRequired.has(command.id) ? 'owner-required' as const : 'auto' as const });
    return { ...kept, ...(kept.githubIdentity || !sharedAccount ? {} : { githubIdentity: sharedAccount }), commands };
  });
  return { ...registry, machines, ...(agents ? { agents } : {}) };
}
export type CommandLease = z.infer<typeof commandLease>;
export type CommandResult = z.infer<typeof commandResult>;

export const credentialProbeStatus = z.enum(['ready', 'missing', 'expired', 'error']);
export type CredentialProbeStatus = z.infer<typeof credentialProbeStatus>;

export const toolProbeStatus = z.enum(['ok', 'missing', 'error']);
export type ToolProbeStatus = z.infer<typeof toolProbeStatus>;

export const hostProbePayload = z.strictObject({
  tools: z.record(z.string(), toolProbeStatus).default({}),
  credentials: z.record(z.string(), credentialProbeStatus).default({}),
});
export type HostProbePayload = z.infer<typeof hostProbePayload>;

export const nodeAttemptOutcome = z.enum(['succeeded', 'failed', 'cancelled', 'unknown']);
export type NodeAttemptOutcome = z.infer<typeof nodeAttemptOutcome>;

export const nodeFailurePhase = z.enum([
  'authorization',
  'preflight',
  'hydration',
  'execution',
  'publication',
  'conflict',
  'unknown',
]);
export type NodeFailurePhase = z.infer<typeof nodeFailurePhase>;

export type MatrixProbeStatus = 'ready' | 'missing_credentials' | 'missing_tools' | 'offline' | 'unprobed' | 'disabled';

export interface MatrixHostReadiness {
  machineId: string;
  online: boolean;
  slots: number;
  freeSlots: number;
  probeStatus: MatrixProbeStatus;
  missingCredentials: string[];
  missingTools: string[];
}

export interface MatrixWorkEntry {
  kind: 'command' | 'repo' | 'task';
  id: string;
  label: string;
  scope: string | null;
  environment: string | null;
  requiredTools: string[];
  requiredCredentialRefs: string[];
  approval: 'auto' | 'owner-required';
  eligibleHosts: MatrixHostReadiness[];
}

export interface MatrixPersonaRow {
  id: string;
  githubIdentity: string | null;
  repos: { repo: string; operations: string[] }[];
  environments: string[];
  credentialRefs: string[];
  vaultReadRoots: string[];
  vaultWriteRoots: string[];
  commands: { id: string; approval: 'auto' | 'owner-required' }[];
  entries: MatrixWorkEntry[];
}

export interface MatrixMachineRow {
  id: string;
  enabled: boolean;
  online: boolean;
  slots: number;
  freeSlots: number;
  lastSeen: string | null;
  ramGiB: number | null;
  runtimes: string[];
  taskKinds: string[];
  environments: string[];
  commands: string[];
  tools: string[];
  credentialRefs: string[];
  probe: {
    registryRevision: string;
    probedAt: string;
    tools: Record<string, ToolProbeStatus>;
    credentials: Record<string, CredentialProbeStatus>;
  } | null;
}

export interface CredentialCatalogEntry {
  id: string;
  enabled: boolean;
  kind: CredentialDefinition['kind'];
  account?: string;
  channels?: string[];
  description?: string;
  hosts: { id: string; status: CredentialProbeStatus | 'unprobed' }[];
}

export interface CapabilityMatrixResponse {
  revision: string | null;
  personas: MatrixPersonaRow[];
  machines: MatrixMachineRow[];
  credentials?: CredentialCatalogEntry[];
}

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
