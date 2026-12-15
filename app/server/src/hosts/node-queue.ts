import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import type { Pool, PoolClient } from 'pg';
import { z } from 'zod';
import {
  hostProbePayload,
  nodeAttemptOutcome,
  nodeFailurePhase,
  isAdvisory,
  isOpenPublishCommand,
  normalizeAgentCommand,
  redactLog,
  type CapabilityMatrixResponse,
  type CredentialCatalogEntry,
  type CredentialProbeStatus,
  type HostProbePayload,
  type HostRegistry,
  type MatrixHostReadiness,
  type MatrixMachineRow,
  type MatrixPersonaRow,
  type MatrixProbeStatus,
  type MatrixWorkEntry,
  type NodeAttemptOutcome,
  type NodeFailurePhase,
  type ToolProbeStatus,
} from '@secondbrain/contracts/hosts';
import {
  revokeAttemptTokens,
  TERMINAL_ATTEMPT_STATES,
  type QueryableDb,
} from '../auth/principal.js';
import { registrySnapshot } from './revisions.js';
import { HostServiceError } from './service.js';

const DEFAULT_WORKSPACE_ID = 'default';
const DEFAULT_LEASE_SECONDS = 300;
const DEFAULT_HEARTBEAT_INTERVAL_MS = 30_000;
const MACHINE_FRESHNESS_SECONDS = 45;
export const MAX_POLL_WAIT_MS = 25_000;

export interface PollNextOptions {
  probes?: HostProbePayload;
  maxPayloadBytes?: number;
  /**
   * When set, only queued items of these types are considered. The filter runs in the candidate query,
   * so items of other types are never locked, reserved or rejected by this poll. Absent means every type.
   */
  acceptedTypes?: readonly string[];
}

export interface PollWithWaitOptions extends PollNextOptions {
  waitMs?: number;
  signal?: AbortSignal;
}

const queueWakeupEmitter = new EventEmitter();
queueWakeupEmitter.setMaxListeners(0);

function normalizePollOptions(
  input?: HostProbePayload | PollNextOptions,
): PollNextOptions {
  if (!input) return {};
  if ('probes' in input || 'maxPayloadBytes' in input || 'acceptedTypes' in input) {
    return input as PollNextOptions;
  }
  if ('tools' in input || 'credentials' in input) {
    return { probes: input as HostProbePayload };
  }
  return {};
}

/**
 * Returns true when two normalized relative vault paths overlap as equal or ancestor/descendant.
 * Prevents sibling prefix false-positives (e.g. `Areas/docs` vs `Areas/docs-extra`).
 */
export function pathsOverlap(a: string, b: string): boolean {
  const normA = a.replace(/\/+$/, '');
  const normB = b.replace(/\/+$/, '');
  if (!normA || !normB) return false;
  return normA === normB || normA.startsWith(normB + '/') || normB.startsWith(normA + '/');
}

function extractVaultWriteRoots(job: Pick<NodeJobRow, 'type' | 'subtype' | 'payload'>): string[] {
  if (job.subtype !== 'vault-write') return [];
  const payload = job.payload ?? {};
  const direct = (payload.vault as { write?: unknown } | undefined)?.write;
  const nested = ((payload.contract as { vault?: { write?: unknown } } | undefined)?.vault)?.write;
  const raw = Array.isArray(direct) ? direct : Array.isArray(nested) ? nested : [];
  const unique = new Set<string>();
  for (const entry of raw) {
    if (typeof entry === 'string' && entry.trim()) {
      unique.add(entry.trim().replace(/\/+$/, ''));
    }
  }
  return [...unique];
}

export interface MachineLiveHealth {
  online: boolean;
  lastSeen: string | null;
  occupiedSlots: number;
}

export const nodeItemRequirementsSchema = z.strictObject({
  runtime: z.string().min(1).max(64).optional(),
  model: z.string().min(1).max(128).optional(),
  environment: z.string().min(1).max(128).optional(),
  capabilities: z.array(z.string().min(1).max(128)).optional(),
  credentialRefs: z.array(z.string().min(1).max(128)).optional(),
  minRamGiB: z.number().positive().optional(),
  repo: z.string().min(1).max(128).optional(),
});
export type NodeItemRequirements = z.infer<typeof nodeItemRequirementsSchema>;

export const enqueueNodeItemSchema = z.strictObject({
  type: z.string().min(1).max(64),
  subtype: z.string().min(1).max(128),
  schemaVersion: z.number().int().positive().default(1),
  idempotencyKey: z.string().min(1).max(256),
  cardId: z.string().min(1).max(128).nullable().optional(),
  targetMachine: z.string().min(1).max(128).nullable().optional(),
  persona: z.string().min(1).max(128).optional(),
  requirements: nodeItemRequirementsSchema.optional(),
  payload: z.record(z.string(), z.unknown()).default({}),
});
export type EnqueueNodeItemInput = z.input<typeof enqueueNodeItemSchema>;

export const nodeDecisionSchema = z.strictObject({
  decision: z.enum(['approved', 'rejected']),
  note: z.string().max(2000).optional(),
  attemptId: z.string().min(1).max(128).optional(),
});

export const nodeHeartbeatSchema = z.strictObject({
  generation: z.number().int().positive(),
  logs: z.array(z.string().max(2000)).max(200).optional(),
  extendSeconds: z.number().int().min(30).max(3600).optional(),
});

export const nodeFinishSchema = z.strictObject({
  generation: z.number().int().positive(),
  outcome: nodeAttemptOutcome,
  failurePhase: nodeFailurePhase.nullable().optional(),
  result: z.record(z.string(), z.unknown()).nullable().optional(),
});

export interface NodeActor {
  kind: 'owner' | 'board' | 'host' | 'agent' | 'cron';
  id: string;
  hostId?: string | null;
}

export interface HostProbeRecord {
  machineId: string;
  registryRevision: string;
  tools: Record<string, ToolProbeStatus>;
  credentials: Record<string, CredentialProbeStatus>;
  probedAt: string;
}

export interface UnifiedWorkEnvelope {
  protocolVersion: 1;
  id: string;
  type: string;
  subtype: string;
  schemaVersion: number;
  idempotencyKey: string;
  source: {
    kind: string;
    actor: string;
    host: string | null;
  };
  cardId: string | null;
  target: {
    mode: 'capability' | 'machine';
    machineId: string | null;
  };
  requirements: NodeItemRequirements;
  effectClass: string;
  payload: Record<string, unknown>;
  artifacts: unknown[];
  lease: {
    attemptId: string;
    generation: number;
    registryRevision: string;
    deadlineAt: string;
    heartbeatIntervalMs: number;
  };
}

export interface PreflightQuery {
  persona?: string;
  type: string;
  subtype: string;
  repo?: string;
  environment?: string;
  capabilities?: string[];
  credentialRefs?: string[];
  targetMachine?: string;
}

export interface PreflightBlocker {
  scope: 'registry' | 'persona' | 'machine' | 'probe';
  machineId?: string;
  code: string;
  detail: string;
  credentialRef?: string;
  tool?: string;
}

export interface PreflightResult {
  ok: boolean;
  eligibleHosts: string[];
  blockers: PreflightBlocker[];
  approvalMode?: 'auto' | 'owner-required';
}

interface NodeJobRow {
  id: string;
  workspace_id: string;
  type: string;
  subtype: string;
  schema_version: number;
  idempotency_key: string;
  source_kind: string;
  source_actor: string;
  source_host: string | null;
  card_id: string | null;
  target_machine: string | null;
  requirements: NodeItemRequirements;
  effect_class: string;
  payload: Record<string, unknown>;
  state: string;
  approval_mode: string;
  approved_by: string | null;
  approved_at: Date | string | null;
  created_at: Date | string;
}

function isPool(db: Pool | PoolClient | QueryableDb): db is Pool {
  // A checked-out PoolClient also has connect(); calling it again throws. Only a pool has no release().
  return typeof (db as Pool).connect === 'function' && typeof (db as PoolClient).release !== 'function';
}

async function withTx<T>(
  db: Pool | PoolClient | QueryableDb,
  action: (tx: QueryableDb) => Promise<T>,
): Promise<T> {
  if (!isPool(db)) return action(db);
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const result = await action(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

function mergeUnique(...lists: (readonly string[] | undefined)[]): string[] {
  const out = new Set<string>();
  for (const list of lists) {
    for (const item of list ?? []) out.add(item);
  }
  return [...out];
}

function deriveRequirements(
  registry: HostRegistry,
  type: string,
  subtype: string,
  explicit?: NodeItemRequirements,
): {
  requirements: NodeItemRequirements;
  effectClass: string;
  timeoutSeconds: number;
  commandMissing: boolean;
} {
  if (type === 'command') {
    const cmd = registry.commands.find(c => c.id === subtype);
    if (!cmd) {
      return {
        requirements: explicit ?? {},
        effectClass: 'read_only',
        timeoutSeconds: DEFAULT_LEASE_SECONDS,
        commandMissing: true,
      };
    }
    const envId = cmd.environment ?? explicit?.environment;
    const profile = envId ? registry.environmentProfiles?.find(p => p.id === envId) : undefined;
    const capabilities = mergeUnique(profile?.tools, explicit?.capabilities);
    const credentialRefs = mergeUnique(cmd.requiredCredentialRefs, profile?.credentialRefs, explicit?.credentialRefs);
    const minRamGiB = cmd.minRamGiB ?? explicit?.minRamGiB;
    const req: NodeItemRequirements = {
      ...(explicit ?? {}),
      ...(envId ? { environment: envId } : {}),
      ...(capabilities.length ? { capabilities } : {}),
      ...(credentialRefs.length ? { credentialRefs } : {}),
      ...(minRamGiB !== undefined ? { minRamGiB } : {}),
    };
    return {
      requirements: req,
      effectClass: cmd.effectClass ?? 'read_only',
      timeoutSeconds: cmd.timeoutSeconds ?? DEFAULT_LEASE_SECONDS,
      commandMissing: false,
    };
  }

  const envId = explicit?.environment;
  const profile = envId ? registry.environmentProfiles?.find(p => p.id === envId) : undefined;
  const capabilities = mergeUnique(profile?.tools, explicit?.capabilities);
  const credentialRefs = mergeUnique(profile?.credentialRefs, explicit?.credentialRefs);
  const req: NodeItemRequirements = {
    ...(explicit ?? {}),
    ...(capabilities.length ? { capabilities } : {}),
    ...(credentialRefs.length ? { credentialRefs } : {}),
  };
  return {
    requirements: req,
    effectClass: type === 'ticket' && subtype === 'vault-read' ? 'read_only' : 'external_effect',
    timeoutSeconds: DEFAULT_LEASE_SECONDS,
    commandMissing: false,
  };
}

function machineDeclaresCredential(
  machine: HostRegistry['machines'][number],
  ref: string,
): boolean {
  if (machine.credentialRefs) {
    if (machine.credentialRefs.includes(ref)) return true;
    if (machine.repositories?.some(r => r.credentialRef === ref)) return true;
    return false;
  }
  // If machine YAML does not list credentialRefs explicitly, rely on live probe readiness.
  return true;
}

function disabledCredentialRefs(registry: HostRegistry, refs: readonly string[] | undefined): string[] {
  if (!refs?.length || !registry.credentials?.length) return [];
  const disabled = new Set(registry.credentials.filter(c => c.enabled === false).map(c => c.id));
  return refs.filter(ref => disabled.has(ref));
}

function isCommandDisabled(registry: HostRegistry, commandId: string): boolean {
  return registry.commands.some(c => c.id === commandId && c.enabled === false);
}

function isRepoDisabled(registry: HostRegistry, repoId: string): boolean {
  return registry.repositories?.some(r => r.id === repoId && r.enabled === false) ?? false;
}

/**
 * Pure preflight evaluation: (persona grants) ∧ (machine declarations) ∧ (node_host_probes).
 */
export function evaluatePreflight(
  registry: HostRegistry,
  probesByMachine: ReadonlyMap<string, HostProbeRecord> | Record<string, HostProbeRecord>,
  query: PreflightQuery,
): PreflightResult {
  const probeLookup = (machineId: string): HostProbeRecord | undefined =>
    probesByMachine instanceof Map
      ? probesByMachine.get(machineId)
      : (probesByMachine as Record<string, HostProbeRecord>)[machineId];

  const blockers: PreflightBlocker[] = [];
  const derived = deriveRequirements(registry, query.type, query.subtype, {
    environment: query.environment,
    capabilities: query.capabilities,
    credentialRefs: query.credentialRefs,
    repo: query.repo,
  });

  if (query.type === 'command' && derived.commandMissing) {
    blockers.push({
      scope: 'registry',
      code: 'unknown_command',
      detail: `Command '${query.subtype}' is not registered`,
    });
    return { ok: false, eligibleHosts: [], blockers };
  }

  if (query.type === 'command' && isCommandDisabled(registry, query.subtype)) {
    blockers.push({
      scope: 'registry',
      code: 'command_disabled',
      detail: `command ${query.subtype} is disabled in registry`,
    });
  }
  if (derived.requirements.repo && isRepoDisabled(registry, derived.requirements.repo)) {
    blockers.push({
      scope: 'registry',
      code: 'repository_disabled',
      detail: `repository ${derived.requirements.repo} is disabled in registry`,
    });
  }
  for (const ref of disabledCredentialRefs(registry, derived.requirements.credentialRefs)) {
    blockers.push({
      scope: 'registry',
      code: 'credential_disabled',
      detail: `credential ${ref} is disabled in registry`,
      credentialRef: ref,
    });
  }
  if (blockers.length > 0) {
    return { ok: false, eligibleHosts: [], blockers };
  }

  let approvalMode: 'auto' | 'owner-required' = 'auto';

  // Publishing commands are open to every authenticated agent; persona is attribution only.
  const openPublish = query.type === 'command' && isOpenPublishCommand(query.subtype);
  if (query.persona && !openPublish) {
    const agent = registry.agents?.find(a => a.id === query.persona);
    if (!agent) {
      blockers.push({
        scope: 'persona',
        code: 'unknown_persona',
        detail: `Persona '${query.persona}' is not in the registry`,
      });
    } else {
      if (query.type === 'command') {
        const grantEntry = agent.commands.find(entry => normalizeAgentCommand(entry).id === query.subtype);
        if (!grantEntry) {
          blockers.push({
            scope: 'persona',
            code: 'command_not_granted',
            detail: `Persona '${agent.id}' is not granted command '${query.subtype}'`,
          });
        } else {
          approvalMode = normalizeAgentCommand(grantEntry).approval;
        }
      }
      if (derived.requirements.environment && agent.environments) {
        if (!agent.environments.includes(derived.requirements.environment)) {
          blockers.push({
            scope: 'persona',
            code: 'environment_not_granted',
            detail: `Persona '${agent.id}' is not granted environment '${derived.requirements.environment}'`,
          });
        }
      }
      if (agent.credentialRefs) {
        for (const ref of derived.requirements.credentialRefs ?? []) {
          if (!agent.credentialRefs.includes(ref)) {
            blockers.push({
              scope: 'persona',
              code: 'credential_not_granted',
              detail: `Persona '${agent.id}' is not granted credentialRef '${ref}'`,
              credentialRef: ref,
            });
          }
        }
      }
      if (derived.requirements.repo && agent.repos) {
        if (!agent.repos.some(r => r.repo === derived.requirements.repo)) {
          blockers.push({
            scope: 'persona',
            code: 'repo_not_granted',
            detail: `Persona '${agent.id}' is not granted repository '${derived.requirements.repo}'`,
          });
        }
      }
    }
  }

  const personaBlocked = blockers.length > 0;
  const eligibleHosts: string[] = [];
  const candidateMachines = registry.machines.filter(
    m => m.enabled && (!query.targetMachine || m.id === query.targetMachine),
  );

  if (candidateMachines.length === 0) {
    blockers.push({
      scope: 'machine',
      code: 'no_enabled_machines',
      detail: query.targetMachine
        ? `Target machine '${query.targetMachine}' is not enabled or unknown`
        : 'No enabled machines in registry',
    });
  }

  for (const machine of candidateMachines) {
    const machineBlockers: PreflightBlocker[] = [];
    if (query.type === 'command' && !machine.commands.includes(query.subtype)) {
      machineBlockers.push({
        scope: 'machine',
        machineId: machine.id,
        code: 'command_not_on_machine',
        detail: `Machine '${machine.id}' does not declare command '${query.subtype}'`,
      });
    }
    if (derived.requirements.minRamGiB !== undefined && (machine.ramGiB ?? 0) < derived.requirements.minRamGiB) {
      machineBlockers.push({
        scope: 'machine',
        machineId: machine.id,
        code: 'insufficient_ram',
        detail: `Machine '${machine.id}' has ${machine.ramGiB ?? 0} GiB RAM (< ${derived.requirements.minRamGiB} GiB)`,
      });
    }
    if (derived.requirements.environment && !(machine.environments ?? []).includes(derived.requirements.environment)) {
      machineBlockers.push({
        scope: 'machine',
        machineId: machine.id,
        code: 'environment_not_on_machine',
        detail: `Machine '${machine.id}' does not declare environment '${derived.requirements.environment}'`,
      });
    }
    for (const tool of derived.requirements.capabilities ?? []) {
      if (!(machine.tools ?? []).includes(tool)) {
        machineBlockers.push({
          scope: 'machine',
          machineId: machine.id,
          code: 'tool_not_declared',
          detail: `Machine '${machine.id}' does not declare tool '${tool}'`,
          tool,
        });
      }
    }
    for (const ref of derived.requirements.credentialRefs ?? []) {
      if (!machineDeclaresCredential(machine, ref)) {
        machineBlockers.push({
          scope: 'machine',
          machineId: machine.id,
          code: 'credential_not_declared',
          detail: `Machine '${machine.id}' does not declare credentialRef '${ref}'`,
          credentialRef: ref,
        });
      }
    }

    const probe = probeLookup(machine.id);
    for (const tool of derived.requirements.capabilities ?? []) {
      const status = probe?.tools?.[tool];
      if (status !== 'ok') {
        machineBlockers.push({
          scope: 'probe',
          machineId: machine.id,
          code: 'tool_probe_not_ready',
          detail: `Machine '${machine.id}' probe reports tool '${tool}' as '${status ?? 'missing'}'`,
          tool,
        });
      }
    }
    for (const ref of derived.requirements.credentialRefs ?? []) {
      const status = probe?.credentials?.[ref];
      if (status !== 'ready') {
        machineBlockers.push({
          scope: 'probe',
          machineId: machine.id,
          code: 'credential_probe_not_ready',
          detail: `Machine '${machine.id}' probe reports credentialRef '${ref}' as '${status ?? 'missing'}'`,
          credentialRef: ref,
        });
      }
    }

    if (machineBlockers.length === 0) {
      eligibleHosts.push(machine.id);
    } else {
      blockers.push(...machineBlockers);
    }
  }

  return {
    ok: !personaBlocked && eligibleHosts.length > 0,
    eligibleHosts,
    blockers,
    approvalMode,
  };
}

function evaluateHostReadiness(
  machine: HostRegistry['machines'][number],
  probe: HostProbeRecord | undefined,
  health: MachineLiveHealth | undefined,
  requiredTools: readonly string[],
  requiredCredentialRefs: readonly string[],
  disabled = false,
): MatrixHostReadiness {
  const online = health ? health.online : Boolean(probe);
  const freeSlots = Math.max(0, machine.slots - (health?.occupiedSlots ?? 0));
  const missingCredentials = requiredCredentialRefs.filter(
    ref => !machineDeclaresCredential(machine, ref) || probe?.credentials?.[ref] !== 'ready',
  );
  const missingTools = requiredTools.filter(
    tool => !(machine.tools ?? []).includes(tool) || probe?.tools?.[tool] !== 'ok',
  );

  let probeStatus: MatrixProbeStatus;
  if (disabled) {
    probeStatus = 'disabled';
  } else if (!online) {
    probeStatus = 'offline';
  } else if (!probe) {
    probeStatus = 'unprobed';
  } else if (missingCredentials.length > 0) {
    probeStatus = 'missing_credentials';
  } else if (missingTools.length > 0) {
    probeStatus = 'missing_tools';
  } else {
    probeStatus = 'ready';
  }

  return {
    machineId: machine.id,
    online,
    slots: machine.slots,
    freeSlots,
    probeStatus,
    missingCredentials,
    missingTools,
  };
}

/**
 * Pure computation of the Persona x Capability Matrix and Machines Readiness table.
 */
export function buildCapabilityMatrix(
  registry: HostRegistry,
  probesByMachine: ReadonlyMap<string, HostProbeRecord> | Record<string, HostProbeRecord>,
  machineHealthById?: ReadonlyMap<string, MachineLiveHealth> | Record<string, MachineLiveHealth>,
): CapabilityMatrixResponse {
  const probeLookup = (machineId: string): HostProbeRecord | undefined =>
    probesByMachine instanceof Map
      ? probesByMachine.get(machineId)
      : (probesByMachine as Record<string, HostProbeRecord>)[machineId];

  const healthLookup = (machineId: string): MachineLiveHealth | undefined => {
    if (!machineHealthById) return undefined;
    return machineHealthById instanceof Map
      ? machineHealthById.get(machineId)
      : (machineHealthById as Record<string, MachineLiveHealth>)[machineId];
  };

  const revision = registrySnapshot(registry).revision;
  const enabledMachines = registry.machines.filter(m => m.enabled);

  const machines: MatrixMachineRow[] = registry.machines.map(machine => {
    const probe = probeLookup(machine.id);
    const health = healthLookup(machine.id);
    const online = health ? health.online : Boolean(probe);
    const freeSlots = Math.max(0, machine.slots - (health?.occupiedSlots ?? 0));
    return {
      id: machine.id,
      enabled: machine.enabled,
      online,
      slots: machine.slots,
      freeSlots,
      lastSeen: health?.lastSeen ?? probe?.probedAt ?? null,
      ramGiB: machine.ramGiB ?? null,
      runtimes: [...(machine.runtimes ?? [])],
      taskKinds: [...(machine.taskKinds ?? [])],
      environments: [...(machine.environments ?? [])],
      commands: [...machine.commands],
      tools: [...(machine.tools ?? [])],
      credentialRefs: mergeUnique(
        machine.credentialRefs,
        machine.repositories?.map(r => r.credentialRef),
      ),
      probe: probe
        ? {
            registryRevision: probe.registryRevision,
            probedAt: probe.probedAt,
            tools: { ...probe.tools },
            credentials: { ...probe.credentials },
          }
        : null,
    };
  });

  const personas: MatrixPersonaRow[] = (registry.agents ?? []).map(agent => {
    const commands = agent.commands.map(entry => normalizeAgentCommand(entry));
    const repos = (agent.repos ?? []).map(r => ({ repo: r.repo, operations: [...r.operations] }));
    const environments = [...(agent.environments ?? [])];
    const credentialRefs = [...(agent.credentialRefs ?? [])];
    const vaultReadRoots = [...(agent.vaultReadRoots ?? [])];
    const vaultWriteRoots = [...(agent.vaultWriteRoots ?? [])];
    const entries: MatrixWorkEntry[] = [];

    // 1. Granted commands
    for (const cmdGrant of commands) {
      const cmdDef = registry.commands.find(c => c.id === cmdGrant.id);
      const envId = cmdDef?.environment ?? null;
      const envProfile = envId ? registry.environmentProfiles?.find(p => p.id === envId) : undefined;
      const requiredTools = [...(envProfile?.tools ?? [])];
      const requiredCredentialRefs = mergeUnique(cmdDef?.requiredCredentialRefs, envProfile?.credentialRefs);

      const candidates = enabledMachines.filter(m => {
        if (!m.commands.includes(cmdGrant.id)) return false;
        if (cmdDef?.minRamGiB !== undefined && (m.ramGiB ?? 0) < cmdDef.minRamGiB) return false;
        if (envId && !(m.environments ?? []).includes(envId)) return false;
        return true;
      });

      const entryDisabled = cmdDef?.enabled === false
        || disabledCredentialRefs(registry, requiredCredentialRefs).length > 0;

      entries.push({
        kind: 'command',
        id: cmdGrant.id,
        label: cmdGrant.id,
        scope: cmdDef?.description ?? null,
        environment: envId,
        requiredTools,
        requiredCredentialRefs,
        approval: cmdGrant.approval,
        eligibleHosts: candidates.map(m =>
          evaluateHostReadiness(m, probeLookup(m.id), healthLookup(m.id), requiredTools, requiredCredentialRefs, entryDisabled),
        ),
      });
    }

    // 2. Granted repositories (coding)
    for (const repoGrant of repos) {
      const matchingEnvs = environments
        .map(id => registry.environmentProfiles?.find(p => p.id === id))
        .filter((p): p is NonNullable<typeof p> => Boolean(p));
      const candidates = enabledMachines.filter(m => {
        if (!m.taskKinds?.includes('coding')) return false;
        return Boolean(
          m.repositories?.some(
            r =>
              r.repo === repoGrant.repo &&
              (!agent.githubIdentity || r.githubIdentity.toLowerCase() === agent.githubIdentity.toLowerCase()),
          ),
        );
      });

      const repoCredRefs = mergeUnique(
        ...candidates.map(m =>
          (m.repositories ?? [])
            .filter(
              r =>
                r.repo === repoGrant.repo &&
                (!agent.githubIdentity || r.githubIdentity.toLowerCase() === agent.githubIdentity.toLowerCase()),
            )
            .map(r => r.credentialRef),
        ),
      );
      const envId = matchingEnvs[0]?.id ?? null;
      const requiredTools = [...(matchingEnvs[0]?.tools ?? [])];
      const requiredCredentialRefs = mergeUnique(repoCredRefs, matchingEnvs[0]?.credentialRefs);

      const repoDisabled = isRepoDisabled(registry, repoGrant.repo);

      entries.push({
        kind: 'repo',
        id: repoGrant.repo,
        label: `coding:${repoGrant.repo}`,
        scope: `${repoGrant.repo} (${repoGrant.operations.join(', ')})`,
        environment: envId,
        requiredTools,
        requiredCredentialRefs,
        approval: 'auto',
        eligibleHosts: candidates.map(m => {
          const machineRepoCreds = (m.repositories ?? [])
            .filter(
              r =>
                r.repo === repoGrant.repo &&
                (!agent.githubIdentity || r.githubIdentity.toLowerCase() === agent.githubIdentity.toLowerCase()),
            )
            .map(r => r.credentialRef);
          const machineCreds = mergeUnique(machineRepoCreds, matchingEnvs[0]?.credentialRefs);
          const entryDisabled = repoDisabled || disabledCredentialRefs(registry, machineCreds).length > 0;
          return evaluateHostReadiness(m, probeLookup(m.id), healthLookup(m.id), requiredTools, machineCreds, entryDisabled);
        }),
      });
    }

    // 3. The vault task kind. Its scope is the agent's roots; an advisory registry removes them, so every root is in scope.
    const vaultTasks: { taskKind: 'vault'; roots: string[] }[] = [];
    const vaultRoots = [
      ...(vaultReadRoots.length ? ['read ' + vaultReadRoots.join(', ')] : []),
      ...(vaultWriteRoots.length ? ['write ' + vaultWriteRoots.join(', ')] : []),
    ];
    if (vaultRoots.length > 0) vaultTasks.push({ taskKind: 'vault', roots: [vaultRoots.join('; ')] });
    else if (isAdvisory(registry)) vaultTasks.push({ taskKind: 'vault', roots: ['any vault root'] });

    for (const vt of vaultTasks) {
      const envId = environments[0] ?? null;
      const envProfile = envId ? registry.environmentProfiles?.find(p => p.id === envId) : undefined;
      const requiredTools = [...(envProfile?.tools ?? [])];
      const requiredCredentialRefs = [...(envProfile?.credentialRefs ?? [])];

      const candidates = enabledMachines.filter(m => {
        if (!m.taskKinds?.includes(vt.taskKind)) return false;
        if (environments.length > 0 && !environments.some(e => (m.environments ?? []).includes(e))) return false;
        return true;
      });

      const entryDisabled = disabledCredentialRefs(registry, requiredCredentialRefs).length > 0;

      entries.push({
        kind: 'task',
        id: vt.taskKind,
        label: vt.taskKind,
        scope: vt.roots.join(', '),
        environment: envId,
        requiredTools,
        requiredCredentialRefs,
        approval: 'auto',
        eligibleHosts: candidates.map(m =>
          evaluateHostReadiness(m, probeLookup(m.id), healthLookup(m.id), requiredTools, requiredCredentialRefs, entryDisabled),
        ),
      });
    }

    return {
      id: agent.id,
      githubIdentity: agent.githubIdentity ?? null,
      repos,
      environments,
      credentialRefs,
      vaultReadRoots,
      vaultWriteRoots,
      commands,
      entries,
    };
  });

  const credentials: CredentialCatalogEntry[] = (registry.credentials ?? []).map(cred => {
    const hosts = registry.machines
      .filter(
        m =>
          Boolean(m.credentialRefs?.includes(cred.id))
          || Boolean(m.repositories?.some(r => r.credentialRef === cred.id))
          || probeLookup(m.id)?.credentials?.[cred.id] !== undefined,
      )
      .map(m => ({
        id: m.id,
        status: probeLookup(m.id)?.credentials?.[cred.id] ?? ('unprobed' as const),
      }));
    return {
      id: cred.id,
      enabled: cred.enabled,
      kind: cred.kind,
      ...(cred.account !== undefined ? { account: cred.account } : {}),
      ...(cred.channels !== undefined ? { channels: [...cred.channels] } : {}),
      ...(cred.description !== undefined ? { description: cred.description } : {}),
      hosts,
    };
  });

  return { revision, personas, machines, credentials };
}

function machineSatisfiesJob(
  machine: HostRegistry['machines'][number],
  probe: HostProbeRecord | undefined,
  job: Pick<NodeJobRow, 'type' | 'subtype' | 'requirements'>,
): boolean {
  if (job.type === 'command' && !machine.commands.includes(job.subtype)) return false;
  const req = job.requirements ?? {};
  if (req.minRamGiB !== undefined && (machine.ramGiB ?? 0) < req.minRamGiB) return false;
  if (req.environment && !(machine.environments ?? []).includes(req.environment)) return false;
  for (const tool of req.capabilities ?? []) {
    if (!(machine.tools ?? []).includes(tool)) return false;
    if (probe?.tools?.[tool] !== 'ok') return false;
  }
  for (const ref of req.credentialRefs ?? []) {
    if (!machineDeclaresCredential(machine, ref)) return false;
    if (probe?.credentials?.[ref] !== 'ready') return false;
  }
  return true;
}

export class NodeQueueService {
  constructor(
    private readonly db: Pool | PoolClient | QueryableDb,
    private readonly workspaceId = DEFAULT_WORKSPACE_ID,
  ) {}

  private get queryDb(): QueryableDb {
    return this.db as QueryableDb;
  }

  private wakeupEventName(): string {
    return `wakeup:${this.workspaceId}`;
  }

  private emitWakeup(): void {
    queueWakeupEmitter.emit(this.wakeupEventName());
  }

  preflight(
    registry: HostRegistry,
    probesByMachine: ReadonlyMap<string, HostProbeRecord> | Record<string, HostProbeRecord>,
    query: PreflightQuery,
  ): PreflightResult {
    return evaluatePreflight(registry, probesByMachine, query);
  }

  async getProbesByMachine(tx: QueryableDb = this.queryDb): Promise<Map<string, HostProbeRecord>> {
    const { rows } = await tx.query<{
      machine_id: string;
      registry_revision: string;
      tools: Record<string, ToolProbeStatus>;
      credentials: Record<string, CredentialProbeStatus>;
      probed_at: Date | string;
    }>(
      `SELECT machine_id, registry_revision, tools, credentials, probed_at
       FROM node_host_probes
       WHERE workspace_id = $1`,
      [this.workspaceId],
    );
    const map = new Map<string, HostProbeRecord>();
    for (const row of rows) {
      map.set(row.machine_id, {
        machineId: row.machine_id,
        registryRevision: row.registry_revision,
        tools: row.tools ?? {},
        credentials: row.credentials ?? {},
        probedAt: row.probed_at instanceof Date ? row.probed_at.toISOString() : String(row.probed_at),
      });
    }
    return map;
  }

  async preflightWithDb(registry: HostRegistry, query: PreflightQuery): Promise<PreflightResult> {
    const probes = await this.getProbesByMachine();
    return evaluatePreflight(registry, probes, query);
  }

  async getMachineHealth(tx: QueryableDb = this.queryDb): Promise<Map<string, MachineLiveHealth>> {
    const health = new Map<string, MachineLiveHealth>();
    const cutoffMs = Date.now() - MACHINE_FRESHNESS_SECONDS * 1000;

    const seenRes = await tx.query<{ machine_id: string; last_seen_at: Date | string | null }>(
      `SELECT machine_id, MAX(last_seen_at) AS last_seen_at
       FROM (
         SELECT machine_id, last_seen_at FROM node_credentials WHERE workspace_id = $1 AND revoked_at IS NULL
         UNION ALL
         SELECT machine AS machine_id, last_seen_at FROM hc_tokens
         UNION ALL
         SELECT machine_id, probed_at AS last_seen_at FROM node_host_probes WHERE workspace_id = $1
       ) s
       GROUP BY machine_id`,
      [this.workspaceId],
    );

    const occupiedRes = await tx.query<{ machine_id: string; occupied: number }>(
      `SELECT machine_id, count(*)::int AS occupied
       FROM node_attempts
       WHERE workspace_id = $1
         AND state IN ('reserved', 'preparing', 'starting', 'running', 'unknown')
       GROUP BY machine_id`,
      [this.workspaceId],
    );
    const occupiedMap = new Map(occupiedRes.rows.map(r => [r.machine_id, Number(r.occupied ?? 0)]));

    for (const row of seenRes.rows) {
      const iso = row.last_seen_at
        ? (row.last_seen_at instanceof Date ? row.last_seen_at.toISOString() : String(row.last_seen_at))
        : null;
      const online = iso !== null && Date.parse(iso) >= cutoffMs;
      health.set(row.machine_id, {
        online,
        lastSeen: iso,
        occupiedSlots: occupiedMap.get(row.machine_id) ?? 0,
      });
    }

    for (const [machineId, occupiedSlots] of occupiedMap) {
      if (!health.has(machineId)) {
        health.set(machineId, { online: false, lastSeen: null, occupiedSlots });
      }
    }

    return health;
  }

  async getCapabilityMatrix(registry: HostRegistry): Promise<CapabilityMatrixResponse> {
    const [probes, health] = await Promise.all([
      this.getProbesByMachine(),
      this.getMachineHealth(),
    ]);
    return buildCapabilityMatrix(registry, probes, health);
  }

  async upsertProbes(
    machineId: string,
    registryRevision: string,
    rawProbes: HostProbePayload,
    tx: QueryableDb = this.queryDb,
  ): Promise<HostProbeRecord> {
    const probes = hostProbePayload.parse(rawProbes);
    const { rows } = await tx.query<{ probed_at: Date | string }>(
      `INSERT INTO node_host_probes (workspace_id, machine_id, registry_revision, tools, credentials, probed_at)
       VALUES ($1, $2, $3, $4::jsonb, $5::jsonb, now())
       ON CONFLICT (workspace_id, machine_id) DO UPDATE
         SET registry_revision = EXCLUDED.registry_revision,
             tools = EXCLUDED.tools,
             credentials = EXCLUDED.credentials,
             probed_at = now()
       RETURNING probed_at`,
      [
        this.workspaceId,
        machineId,
        registryRevision,
        JSON.stringify(probes.tools),
        JSON.stringify(probes.credentials),
      ],
    );
    const probedAt = rows[0]?.probed_at;
    return {
      machineId,
      registryRevision,
      tools: probes.tools,
      credentials: probes.credentials,
      probedAt: probedAt instanceof Date ? probedAt.toISOString() : String(probedAt ?? new Date().toISOString()),
    };
  }

  async enqueueItem(
    actor: NodeActor,
    rawInput: EnqueueNodeItemInput,
    registry: HostRegistry,
  ): Promise<{
    id: string;
    state: string;
    approvalMode: 'auto' | 'owner-required';
    type: string;
    subtype: string;
    idempotencyKey: string;
  }> {
    const parsed = enqueueNodeItemSchema.safeParse(rawInput);
    if (!parsed.success) {
      throw new HostServiceError(400, 'Invalid node item request');
    }
    const input = parsed.data;
    const derived = deriveRequirements(registry, input.type, input.subtype, input.requirements);
    if (input.type === 'command' && derived.commandMissing) {
      throw new HostServiceError(400, `Command '${input.subtype}' is not registered`);
    }
    if (input.type === 'command' && isCommandDisabled(registry, input.subtype)) {
      throw new HostServiceError(403, `command ${input.subtype} is disabled in registry`);
    }
    if (derived.requirements.repo && isRepoDisabled(registry, derived.requirements.repo)) {
      throw new HostServiceError(403, `repository ${derived.requirements.repo} is disabled in registry`);
    }
    const disabledCreds = disabledCredentialRefs(registry, derived.requirements.credentialRefs);
    if (disabledCreds.length > 0) {
      throw new HostServiceError(403, `credential ${disabledCreds[0]} is disabled in registry`);
    }

    const personaId = actor.kind === 'agent' ? actor.id : input.persona;
    let approvalMode: 'auto' | 'owner-required' = 'auto';

    if (personaId && !(input.type === 'command' && isOpenPublishCommand(input.subtype))) {
      const agent = registry.agents?.find(a => a.id === personaId);
      if (!agent) {
        throw new HostServiceError(403, `Unknown persona '${personaId}'`);
      }
      if (input.type === 'command') {
        const grantEntry = agent.commands.find(entry => normalizeAgentCommand(entry).id === input.subtype);
        if (!grantEntry) {
          throw new HostServiceError(403, `Persona '${agent.id}' is not granted command '${input.subtype}'`);
        }
        approvalMode = normalizeAgentCommand(grantEntry).approval;
      }
      if (derived.requirements.environment && agent.environments) {
        if (!agent.environments.includes(derived.requirements.environment)) {
          throw new HostServiceError(
            403,
            `Persona '${agent.id}' is not granted environment '${derived.requirements.environment}'`,
          );
        }
      }
      if (agent.credentialRefs) {
        for (const ref of derived.requirements.credentialRefs ?? []) {
          if (!agent.credentialRefs.includes(ref)) {
            throw new HostServiceError(
              403,
              `Persona '${agent.id}' is not granted credentialRef '${ref}'`,
            );
          }
        }
      }
      if (derived.requirements.repo && agent.repos) {
        if (!agent.repos.some(r => r.repo === derived.requirements.repo)) {
          throw new HostServiceError(
            403,
            `Persona '${agent.id}' is not granted repository '${derived.requirements.repo}'`,
          );
        }
      }
    }

    const initialState = approvalMode === 'owner-required' ? 'awaiting_approval' : 'queued';
    const payloadWithPersona =
      input.type !== 'command' && personaId && input.payload.persona === undefined
        ? { ...input.payload, persona: personaId }
        : input.payload;
    const payloadJson = JSON.stringify(payloadWithPersona);
    const reqJson = JSON.stringify(derived.requirements);
    const sourceActor = actor.id;

    let createdQueued = false;
    const created = await withTx(this.db, async (tx) => {
      const existing = await tx.query<NodeJobRow>(
        `SELECT * FROM node_jobs
         WHERE workspace_id = $1 AND source_actor = $2 AND idempotency_key = $3`,
        [this.workspaceId, sourceActor, input.idempotencyKey],
      );
      if (existing.rows[0]) {
        const row = existing.rows[0];
        const same =
          row.type === input.type &&
          row.subtype === input.subtype &&
          JSON.stringify(row.payload) === payloadJson &&
          (row.target_machine ?? null) === (input.targetMachine ?? null) &&
          (row.card_id ?? null) === (input.cardId ?? null);
        if (!same) {
          throw new HostServiceError(409, 'Idempotency key already exists with a different payload');
        }
        return {
          id: row.id,
          state: row.state,
          approvalMode: row.approval_mode as 'auto' | 'owner-required',
          type: row.type,
          subtype: row.subtype,
          idempotencyKey: row.idempotency_key,
        };
      }

      const id = 'nj_' + randomUUID().replace(/-/g, '').slice(0, 20);
      await tx.query(
        `INSERT INTO node_jobs (
           id, workspace_id, type, subtype, schema_version, idempotency_key,
           source_kind, source_actor, source_host, card_id, target_machine,
           requirements, effect_class, payload, state, approval_mode
         ) VALUES (
           $1, $2, $3, $4, $5, $6,
           $7, $8, $9, $10, $11,
           $12::jsonb, $13, $14::jsonb, $15, $16
         )`,
        [
          id,
          this.workspaceId,
          input.type,
          input.subtype,
          input.schemaVersion,
          input.idempotencyKey,
          actor.kind,
          sourceActor,
          actor.hostId ?? null,
          input.cardId ?? null,
          input.targetMachine ?? null,
          reqJson,
          derived.effectClass,
          payloadJson,
          initialState,
          approvalMode,
        ],
      );

      createdQueued = initialState === 'queued';
      return {
        id,
        state: initialState,
        approvalMode,
        type: input.type,
        subtype: input.subtype,
        idempotencyKey: input.idempotencyKey,
      };
    });
    if (createdQueued) {
      this.emitWakeup();
    }
    return created;
  }

  async listItems(filters: {
    state?: string;
    type?: string;
    subtype?: string;
    cardId?: string;
    limit?: number;
  } = {}): Promise<(NodeJobRow & {
    latest_attempt_id?: string | null;
    latest_machine_id?: string | null;
    latest_failure_phase?: string | null;
    latest_started_at?: Date | string | null;
    latest_finished_at?: Date | string | null;
    latest_result?: Record<string, unknown> | null;
  })[]> {
    const limit = Math.min(Math.max(filters.limit ?? 50, 1), 200);
    const { rows } = await this.queryDb.query<NodeJobRow & {
      latest_attempt_id?: string | null;
      latest_machine_id?: string | null;
      latest_failure_phase?: string | null;
      latest_started_at?: Date | string | null;
      latest_finished_at?: Date | string | null;
      latest_result?: Record<string, unknown> | null;
    }>(
      `SELECT j.*,
              la.id AS latest_attempt_id,
              la.machine_id AS latest_machine_id,
              la.failure_phase AS latest_failure_phase,
              la.started_at AS latest_started_at,
              la.finished_at AS latest_finished_at,
              la.result AS latest_result
       FROM node_jobs j
       LEFT JOIN LATERAL (
         SELECT id, machine_id, failure_phase, started_at, finished_at, result
         FROM node_attempts a
         WHERE a.item_id = j.id
         ORDER BY a.generation DESC
         LIMIT 1
       ) la ON true
       WHERE j.workspace_id = $1
         AND ($2::text IS NULL OR j.state = $2)
         AND ($3::text IS NULL OR j.type = $3)
         AND ($4::text IS NULL OR j.subtype = $4)
         AND ($5::text IS NULL OR j.card_id = $5)
       ORDER BY j.created_at DESC, j.id DESC
       LIMIT $6`,
      [
        this.workspaceId,
        filters.state ?? null,
        filters.type ?? null,
        filters.subtype ?? null,
        filters.cardId ?? null,
        limit,
      ],
    );
    return rows;
  }

  async getItem(itemId: string): Promise<{
    item: NodeJobRow;
    attempts: Record<string, unknown>[];
    decisions: Record<string, unknown>[];
    events: Record<string, unknown>[];
  }> {
    const { rows } = await this.queryDb.query<NodeJobRow>(
      `SELECT * FROM node_jobs WHERE workspace_id = $1 AND id = $2`,
      [this.workspaceId, itemId],
    );
    if (!rows[0]) throw new HostServiceError(404, 'Node item not found');
    const attemptsRes = await this.queryDb.query<Record<string, unknown>>(
      `SELECT * FROM node_attempts WHERE item_id = $1 ORDER BY generation ASC`,
      [itemId],
    );
    const decisionsRes = await this.queryDb.query<Record<string, unknown>>(
      `SELECT * FROM node_decisions WHERE item_id = $1 ORDER BY decided_at ASC`,
      [itemId],
    );
    const attemptIds = attemptsRes.rows.map(a => String(a.id)).filter(Boolean);
    const eventsRes = attemptIds.length > 0
      ? await this.queryDb.query<Record<string, unknown>>(
          `SELECT id, attempt_id, at, kind, detail
           FROM node_attempt_events
           WHERE attempt_id = ANY($1::text[])
           ORDER BY at ASC, id ASC
           LIMIT 200`,
          [attemptIds],
        )
      : { rows: [] };
    return {
      item: rows[0],
      attempts: attemptsRes.rows,
      decisions: decisionsRes.rows,
      events: eventsRes.rows,
    };
  }

  async recordDecision(
    itemId: string,
    decision: 'approved' | 'rejected',
    actor: string,
    note?: string,
    attemptId?: string,
  ): Promise<{ itemId: string; state: string; decision: 'approved' | 'rejected'; actor: string }> {
    let becameQueued = false;
    const recorded = await withTx(this.db, async (tx) => {
      const { rows } = await tx.query<NodeJobRow>(
        `SELECT * FROM node_jobs WHERE workspace_id = $1 AND id = $2 FOR UPDATE`,
        [this.workspaceId, itemId],
      );
      const job = rows[0];
      if (!job) throw new HostServiceError(404, 'Node item not found');

      let nextState = job.state;
      if (job.state === 'awaiting_approval') {
        nextState = decision === 'approved' ? 'queued' : 'cancelled';
        becameQueued = nextState === 'queued';
        await tx.query(
          `UPDATE node_jobs
           SET state = $2, approved_by = $3, approved_at = now()
           WHERE id = $1`,
          [itemId, nextState, actor],
        );
      } else if (!attemptId) {
        throw new HostServiceError(409, `Item '${itemId}' is in state '${job.state}', not awaiting_approval`);
      }

      await tx.query(
        `INSERT INTO node_decisions (item_id, attempt_id, decision, note, actor)
         VALUES ($1, $2, $3, $4, $5)`,
        [itemId, attemptId ?? null, decision, note ?? null, actor],
      );

      return { itemId, state: nextState, decision, actor };
    });
    if (becameQueued) {
      this.emitWakeup();
    }
    return recorded;
  }

  async cancelItem(itemId: string, _actor: string): Promise<{ itemId: string; state: string }> {
    return withTx(this.db, async (tx) => {
      const { rows } = await tx.query<NodeJobRow>(
        `SELECT * FROM node_jobs WHERE workspace_id = $1 AND id = $2 FOR UPDATE`,
        [this.workspaceId, itemId],
      );
      const job = rows[0];
      if (!job) throw new HostServiceError(404, 'Node item not found');
      if (['succeeded', 'failed', 'cancelled'].includes(job.state)) {
        return { itemId, state: job.state };
      }

      await tx.query(`UPDATE node_jobs SET state = 'cancelled' WHERE id = $1`, [itemId]);
      const activeAttempts = await tx.query<{ id: string }>(
        `SELECT id FROM node_attempts
         WHERE item_id = $1 AND state NOT IN ('succeeded', 'failed', 'cancelled', 'unknown')`,
        [itemId],
      );
      for (const att of activeAttempts.rows) {
        await revokeAttemptTokens(tx, att.id);
        await tx.query(
          `DELETE FROM node_write_locks WHERE workspace_id = $1 AND attempt_id = $2`,
          [this.workspaceId, att.id],
        );
      }
      return { itemId, state: 'cancelled' };
    });
  }

  async pollNext(
    machineId: string,
    registry: HostRegistry,
    opts?: HostProbePayload | PollNextOptions,
  ): Promise<UnifiedWorkEnvelope | null> {
    const { probes, maxPayloadBytes: reqMaxPayloadBytes, acceptedTypes } = normalizePollOptions(opts);
    if (acceptedTypes !== undefined && acceptedTypes.length === 0) {
      throw new HostServiceError(400, 'acceptedTypes must list at least one item type');
    }
    const machine = registry.machines.find(m => m.id === machineId && m.enabled);
    if (!machine) throw new HostServiceError(403, 'Machine is disabled or unknown');
    const registryRevision = registrySnapshot(registry).revision;
    const effectiveMaxPayloadBytes =
      machine.maxPayloadBytes !== undefined && reqMaxPayloadBytes !== undefined
        ? Math.min(machine.maxPayloadBytes, reqMaxPayloadBytes)
        : (machine.maxPayloadBytes ?? reqMaxPayloadBytes);

    return withTx(this.db, async (tx) => {
      let currentProbe: HostProbeRecord | undefined;
      if (probes) {
        currentProbe = await this.upsertProbes(machineId, registryRevision, probes, tx);
      } else {
        const probeMap = await this.getProbesByMachine(tx);
        currentProbe = probeMap.get(machineId);
      }

      // Active attempts including 'unknown' hold capacity on this machine.
      const activeRes = await tx.query<{ count: number }>(
        `SELECT count(*)::int AS count
         FROM node_attempts
         WHERE workspace_id = $1
           AND machine_id = $2
           AND state IN ('reserved', 'preparing', 'starting', 'running', 'unknown')`,
        [this.workspaceId, machineId],
      );
      const activeCount = activeRes.rows[0]?.count ?? 0;
      if (activeCount >= machine.slots) return null;

      const candidatesRes = await tx.query<NodeJobRow>(
        `SELECT j.*
         FROM node_jobs j
         WHERE j.workspace_id = $1
           AND j.state = 'queued'
           AND (j.target_machine IS NULL OR j.target_machine = $2)
           AND NOT EXISTS (
             SELECT 1 FROM node_attempts a
             WHERE a.item_id = j.id AND a.state = 'unknown'
           )
           AND ($3::text[] IS NULL OR j.type = ANY($3::text[]))
         ORDER BY j.created_at ASC, j.id ASC
         FOR UPDATE OF j SKIP LOCKED`,
        [this.workspaceId, machineId, acceptedTypes ? [...acceptedTypes] : null],
      );

      const hasVaultWriteCandidates = candidatesRes.rows.some(job => extractVaultWriteRoots(job).length > 0);
      let heldLockPaths: string[] = [];
      if (hasVaultWriteCandidates) {
        const locksRes = await tx.query<{ root_path: string }>(
          `SELECT root_path FROM node_write_locks WHERE workspace_id = $1`,
          [this.workspaceId],
        );
        heldLockPaths = locksRes.rows.map(r => r.root_path);
      }

      const chosen = candidatesRes.rows.find(job => {
        if (job.type === 'command' && isCommandDisabled(registry, job.subtype)) return false;
        if (job.requirements?.repo && isRepoDisabled(registry, job.requirements.repo)) return false;
        const cmdForJob = job.type === 'command'
          ? registry.commands.find(c => c.id === job.subtype)
          : undefined;
        const repoCredsForJob = job.requirements?.repo
          ? (machine.repositories ?? []).filter(r => r.repo === job.requirements.repo).map(r => r.credentialRef)
          : [];
        const allJobCredRefs = mergeUnique(
          job.requirements?.credentialRefs,
          cmdForJob?.requiredCredentialRefs,
          repoCredsForJob,
        );
        if (disabledCredentialRefs(registry, allJobCredRefs).length > 0) return false;
        if (!machineSatisfiesJob(machine, currentProbe, job)) return false;
        if (effectiveMaxPayloadBytes !== undefined) {
          const payloadBytes = Buffer.byteLength(JSON.stringify(job.payload ?? {}), 'utf8');
          if (payloadBytes > effectiveMaxPayloadBytes) return false;
        }
        const writeRoots = extractVaultWriteRoots(job);
        if (writeRoots.length > 0) {
          const overlaps = writeRoots.some(root => heldLockPaths.some(held => pathsOverlap(root, held)));
          if (overlaps) return false;
        }
        return true;
      });
      if (!chosen) return null;
      const chosenWriteRoots = extractVaultWriteRoots(chosen);

      const genRes = await tx.query<{ next_gen: number }>(
        `SELECT COALESCE(MAX(generation), 0)::int + 1 AS next_gen
         FROM node_attempts
         WHERE item_id = $1`,
        [chosen.id],
      );
      const generation = genRes.rows[0]?.next_gen ?? 1;
      const attemptId = 'att_' + randomUUID().replace(/-/g, '').slice(0, 20);
      const cmdDef = chosen.type === 'command'
        ? registry.commands.find(c => c.id === chosen.subtype)
        : undefined;
      const timeoutSeconds = cmdDef?.timeoutSeconds ?? DEFAULT_LEASE_SECONDS;
      const deadlineAt = new Date(Date.now() + timeoutSeconds * 1000);

      await tx.query(
        `INSERT INTO node_attempts (
           id, item_id, workspace_id, machine_id, generation,
           registry_revision, state, deadline_at, started_at
         ) VALUES (
           $1, $2, $3, $4, $5,
           $6, 'reserved', $7, now()
         )`,
        [
          attemptId,
          chosen.id,
          this.workspaceId,
          machineId,
          generation,
          registryRevision,
          deadlineAt.toISOString(),
        ],
      );

      await tx.query(`UPDATE node_jobs SET state = 'running' WHERE id = $1`, [chosen.id]);

      for (const rootPath of chosenWriteRoots) {
        await tx.query(
          `INSERT INTO node_write_locks (workspace_id, root_path, attempt_id)
           VALUES ($1, $2, $3)`,
          [this.workspaceId, rootPath, attemptId],
        );
      }

      return {
        protocolVersion: 1,
        id: chosen.id,
        type: chosen.type,
        subtype: chosen.subtype,
        schemaVersion: chosen.schema_version,
        idempotencyKey: chosen.idempotency_key,
        source: {
          kind: chosen.source_kind,
          actor: chosen.source_actor,
          host: chosen.source_host,
        },
        cardId: chosen.card_id,
        target: {
          mode: chosen.target_machine ? 'machine' : 'capability',
          machineId: chosen.target_machine,
        },
        requirements: chosen.requirements,
        effectClass: chosen.effect_class,
        payload: chosen.payload,
        artifacts: [],
        lease: {
          attemptId,
          generation,
          registryRevision,
          deadlineAt: deadlineAt.toISOString(),
          heartbeatIntervalMs: DEFAULT_HEARTBEAT_INTERVAL_MS,
        },
      };
    });
  }

  async pollWithWait(
    machineId: string,
    registry: HostRegistry,
    opts?: PollWithWaitOptions,
  ): Promise<UnifiedWorkEnvelope | null> {
    const rawWait = opts?.waitMs ?? 0;
    const waitMs = Number.isFinite(rawWait)
      ? Math.min(Math.max(Math.trunc(rawWait), 0), MAX_POLL_WAIT_MS)
      : 0;
    const signal = opts?.signal;

    const first = await this.pollNext(machineId, registry, {
      probes: opts?.probes,
      maxPayloadBytes: opts?.maxPayloadBytes,
      ...(opts?.acceptedTypes ? { acceptedTypes: opts.acceptedTypes } : {}),
    });
    if (first || waitMs <= 0 || signal?.aborted) {
      return first;
    }

    const deadline = Date.now() + waitMs;
    const eventName = this.wakeupEventName();

    while (true) {
      const remaining = deadline - Date.now();
      if (remaining <= 0 || signal?.aborted) return null;

      const woke = await new Promise<boolean>((resolve) => {
        let settled = false;
        const finish = (value: boolean) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          queueWakeupEmitter.off(eventName, onWake);
          signal?.removeEventListener('abort', onAbort);
          resolve(value);
        };
        const onWake = () => finish(true);
        const onAbort = () => finish(false);
        const timer = setTimeout(() => finish(false), remaining);

        queueWakeupEmitter.once(eventName, onWake);
        if (signal) {
          if (signal.aborted) {
            finish(false);
            return;
          }
          signal.addEventListener('abort', onAbort, { once: true });
        }
      });

      if (!woke || signal?.aborted) return null;

      const claimed = await this.pollNext(machineId, registry, {
        maxPayloadBytes: opts?.maxPayloadBytes,
        ...(opts?.acceptedTypes ? { acceptedTypes: opts.acceptedTypes } : {}),
      });
      if (claimed) return claimed;
    }
  }

  async heartbeat(
    attemptId: string,
    machineId: string,
    generation: number,
    logs?: readonly string[],
    extendSeconds = DEFAULT_LEASE_SECONDS,
  ): Promise<{ state: 'ok' | 'cancelled'; deadlineAt: string }> {
    return withTx(this.db, async (tx) => {
      const { rows } = await tx.query<{
        id: string;
        item_id: string;
        state: string;
        job_state: string;
        deadline_at: Date | string;
      }>(
        `SELECT a.id, a.item_id, a.state, j.state AS job_state, a.deadline_at
         FROM node_attempts a
         JOIN node_jobs j ON j.id = a.item_id
         WHERE a.id = $1 AND a.machine_id = $2 AND a.generation = $3
         FOR UPDATE OF a`,
        [attemptId, machineId, generation],
      );
      const attempt = rows[0];
      if (!attempt) throw new HostServiceError(409, 'Attempt fence does not match');
      if ((TERMINAL_ATTEMPT_STATES as readonly string[]).includes(attempt.state)) {
        throw new HostServiceError(409, 'Attempt is already terminal');
      }

      const nextDeadline = new Date(Date.now() + extendSeconds * 1000);
      await tx.query(
        `UPDATE node_attempts
         SET state = CASE WHEN state = 'reserved' OR state = 'preparing' OR state = 'starting' THEN 'running' ELSE state END,
             deadline_at = $2
         WHERE id = $1`,
        [attemptId, nextDeadline.toISOString()],
      );

      if (logs && logs.length > 0) {
        const redacted = logs.map(line => redactLog(line));
        await tx.query(
          `INSERT INTO node_attempt_events (attempt_id, kind, detail)
           VALUES ($1, 'log', $2::jsonb)`,
          [attemptId, JSON.stringify({ lines: redacted })],
        );
      }

      if (attempt.job_state === 'cancelled') {
        return { state: 'cancelled', deadlineAt: nextDeadline.toISOString() };
      }
      return { state: 'ok', deadlineAt: nextDeadline.toISOString() };
    });
  }

  async finish(
    attemptId: string,
    machineId: string,
    generation: number,
    outcome: NodeAttemptOutcome,
    result?: Record<string, unknown> | null,
    failurePhase?: NodeFailurePhase | null,
  ): Promise<{ attemptId: string; state: NodeAttemptOutcome; jobState: string }> {
    return withTx(this.db, async (tx) => {
      const { rows } = await tx.query<{
        id: string;
        item_id: string;
        state: string;
      }>(
        `SELECT id, item_id, state
         FROM node_attempts
         WHERE id = $1 AND machine_id = $2 AND generation = $3
         FOR UPDATE`,
        [attemptId, machineId, generation],
      );
      const attempt = rows[0];
      if (!attempt) throw new HostServiceError(409, 'Attempt fence does not match');

      const jobState = outcome === 'unknown' ? 'reconciling' : outcome;
      if ((TERMINAL_ATTEMPT_STATES as readonly string[]).includes(attempt.state)) {
        if (attempt.state === outcome) {
          return { attemptId, state: outcome, jobState };
        }
        throw new HostServiceError(409, 'Attempt is already finalized with a different outcome');
      }

      await tx.query(
        `UPDATE node_attempts
         SET state = $2,
             failure_phase = $3,
             result = $4::jsonb,
             finished_at = now()
         WHERE id = $1`,
        [attemptId, outcome, failurePhase ?? null, result ? JSON.stringify(result) : null],
      );

      await tx.query(
        `UPDATE node_jobs
         SET state = $2
         WHERE id = $1`,
        [attempt.item_id, jobState],
      );

      await revokeAttemptTokens(tx, attemptId);

      // Release exclusive vault-write locks ONLY on terminal non-unknown outcomes; keep held on 'unknown'.
      if (outcome !== 'unknown') {
        await tx.query(
          `DELETE FROM node_write_locks WHERE workspace_id = $1 AND attempt_id = $2`,
          [this.workspaceId, attemptId],
        );
      }

      return { attemptId, state: outcome, jobState };
    });
  }
}
