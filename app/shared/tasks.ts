import { z } from 'zod';

/**
 * The versioned task contract: what a worker-owned ticket asks a host to do, resolved once into an
 * immutable attempt contract. Design and examples: docs/host-task-contracts.md.
 *
 * Terminology. `cards.kind` (work, spec, build, ...) and `cards.work_type` (research, coding, ...) are
 * board fields and are not reused here. The task kind below selects the execution contract. It maps to a
 * board work type only to reject obviously mismatched cards.
 */

const id = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/);
const unique = (values: string[]) => new Set(values).size === values.length;

/** Harnesses a worker may be asked to run. Only the ones a catalogue entry lists are executable for that kind. */
export const RUNTIMES = ['claude-code', 'codex', 'zen-agent', 'hermes'] as const;
export type Runtime = (typeof RUNTIMES)[number];
export const WORKSPACE_TYPES = ['temp-readonly', 'git-worktree', 'scoped-vault'] as const;
export type WorkspaceType = (typeof WORKSPACE_TYPES)[number];
export const CONTRACT_VERSION = 1;

type KindEntry = {
  version: number;
  /** Board `cards.work_type` values this kind may be attached to. A card with no work type is accepted. */
  workTypes: readonly string[];
  /** `executable`: this engine can prepare and run it. `defined`: the contract is specified, no worker runs it yet. */
  status: 'executable' | 'defined';
  harnesses: readonly Runtime[];
  workspaces: readonly WorkspaceType[];
  /**
   * How a run may touch the vault. `read`: a temporary copy of the granted read roots, nothing written back.
   * `read-write`: the workspace decides. `temp-readonly` reads and writes nothing; `scoped-vault` names a write root.
   */
  vault: 'none' | 'read' | 'read-write';
};

/**
 * The supported combinations. A contract naming anything outside its kind's row is refused before any
 * preparation.
 */
export const TASK_KINDS = {
  coding: { version: 1, workTypes: ['coding'], status: 'executable', harnesses: ['codex', 'claude-code'], workspaces: ['git-worktree'], vault: 'none' },
  vault: {
    version: 1, workTypes: ['research', 'design', 'media', 'writing', 'sales', 'education', 'ops'], status: 'executable',
    harnesses: ['codex', 'claude-code'], workspaces: ['temp-readonly', 'scoped-vault'], vault: 'read-write',
  },
} as const satisfies Record<string, KindEntry>;
/**
 * Kinds from before the catalogue had two rows. A stored registry or contract that still names one is read as
 * `vault`; nothing new is written with the old name.
 */
export const LEGACY_TASK_KINDS: Readonly<Record<string, TaskKind>> = { research: 'vault', 'vault-write': 'vault' };
export const normalizeTaskKind = (value: unknown): unknown =>
  typeof value === 'string' && Object.hasOwn(LEGACY_TASK_KINDS, value) ? LEGACY_TASK_KINDS[value] : value;
export type TaskKind = keyof typeof TASK_KINDS;
export const TASK_KIND_IDS = Object.keys(TASK_KINDS) as [TaskKind, ...TaskKind[]];
/** A task kind as written in a registry or a contract: a current id, or a legacy name read as `vault`. */
export const taskKindId = z.preprocess(normalizeTaskKind, z.enum(TASK_KIND_IDS));

/**
 * A path inside the vault, relative, normalised, without traversal. It names a file or a directory root.
 * Symlinks and the final containment check happen at use (hosts/vault-scope.ts), not here.
 */
export const vaultPath = z.string().min(1).max(512).refine(path =>
  !path.startsWith('/') && !path.includes('\0') && !path.includes('\\') &&
  path.split('/').every(part => part !== '' && part !== '.' && part !== '..'),
'Expected a normalised relative vault path');

/** Credentials are named, never carried. A reference is a lowercase logical name the host resolves locally. */
export const credentialRef = z.string().regex(/^[a-z][a-z0-9._-]{0,63}$/)
  .refine(ref => !/^(ghp_|gho_|github_pat_|sk-|xox[a-z]-|akia)/.test(ref), 'A credential reference names a credential; it never contains one');

export const taskContract = z.strictObject({
  version: z.literal(CONTRACT_VERSION),
  kind: taskKindId,
  kindVersion: z.number().int().positive(),
  /** The agent identity and persona content. The card's assignee must be this agent. */
  persona: id,
  /** Optional machine pin. Other machines must never claim this contract. */
  targetMachine: id.optional(),
  /** The runtime that executes the persona. Never substituted silently. */
  harness: z.strictObject({ runtime: z.enum(RUNTIMES), model: z.string().min(1).max(100).optional() }),
  /** Tool ids the host must declare. Advertising a capability grants no permission. */
  capabilities: z.array(id).max(32).refine(unique, 'duplicate capability'),
  workspace: z.strictObject({ type: z.enum(WORKSPACE_TYPES) }),
  /** A registry environment profile: tools, network and credential references the host must offer. */
  environment: z.strictObject({ profile: id }),
  credentialRefs: z.array(credentialRef).max(16).refine(unique, 'duplicate credential reference'),
  /** A registry repository id. Required by `coding`, refused elsewhere. The grant itself comes from the registry, never from here. */
  repository: id.optional(),
  vault: z.strictObject({ read: z.array(vaultPath).max(64), write: z.array(vaultPath).max(64) }),
  limits: z.strictObject({ minutes: z.number().int().min(1).max(240), maxArtifactBytes: z.number().int().min(1).max(1024 * 1024).default(262144) }),
});
export type TaskContract = z.infer<typeof taskContract>;

/** Static support: a kind revision, harness, workspace and vault mode the catalogue lists. No registry or database needed. */
export function contractProblems(contract: TaskContract): string[] {
  const kind: KindEntry = TASK_KINDS[contract.kind];
  const problems: string[] = [];
  if (contract.kindVersion !== kind.version) problems.push(`kind ${contract.kind} is at version ${kind.version}, not ${contract.kindVersion}`);
  if (kind.status !== 'executable') problems.push(`kind ${contract.kind} is defined but no worker executes it`);
  if (!kind.harnesses.includes(contract.harness.runtime)) problems.push(`kind ${contract.kind} does not run on ${contract.harness.runtime}`);
  if (!kind.workspaces.includes(contract.workspace.type)) problems.push(`kind ${contract.kind} does not use a ${contract.workspace.type} workspace`);
  const { read, write } = contract.vault;
  if (kind.vault === 'none' && (read.length || write.length)) problems.push(`kind ${contract.kind} takes no vault access`);
  if (kind.vault === 'read' && write.length) problems.push(`kind ${contract.kind} may not write the vault`);
  if (kind.vault === 'read-write') {
    if (!read.length && !write.length) problems.push(`kind ${contract.kind} names at least one vault root`);
    if (contract.workspace.type === 'temp-readonly' && write.length) problems.push('a temp-readonly workspace may not write the vault');
    if (contract.workspace.type === 'scoped-vault' && !write.length) problems.push('a scoped-vault workspace needs at least one write root');
  }
  if (contract.kind === 'coding' && !contract.repository) problems.push('kind coding names a registry repository');
  if (contract.kind !== 'coding' && contract.repository) problems.push(`kind ${contract.kind} takes no repository`);
  return problems;
}

type RegistryShape = {
  environmentProfiles?: { id: string; tools?: string[]; credentialRefs?: string[] }[];
  credentials?: { id: string; enabled?: boolean }[];
  agents?: {
    id: string;
    githubIdentity?: string;
    repos?: { repo: string; operations: string[] }[];
    environments?: string[];
    credentialRefs?: string[];
    vaultReadRoots?: string[];
    vaultWriteRoots?: string[];
  }[];
  repositories?: { id: string; url: string; base: string; enabled?: boolean }[];
  machines: {
    id?: string; enabled: boolean; runtimes?: string[]; taskKinds?: string[]; environments?: string[]; tools?: string[];
    repositories?: { repo: string; checkout: string; githubIdentity: string; credentialRef: string; operations: string[] }[];
  }[];
};

function isCredentialDisabled(registry: RegistryShape, ref: string): boolean {
  return registry.credentials?.some(cred => cred.id === ref && cred.enabled === false) ?? false;
}

export const codingBinding = z.strictObject({ machine: id, persona: id, repo: id, card: id, attempt: id });
export type CodingBinding = z.infer<typeof codingBinding>;
/** Everything a coding attempt may do, resolved once from the registry at claim time and frozen on the attempt. */
export const codingPolicy = codingBinding.extend({
  login: z.string().min(1), checkout: z.string().startsWith('/'), credentialRef: id,
  remote: z.string().startsWith('https://github.com/'), slug: z.string().regex(/^[\w.-]+\/[\w.-]+$/),
  base: z.string().min(1), branch: z.string().startsWith('bot/'),
});
export type CodingPolicy = z.infer<typeof codingPolicy>;
const hex40 = z.string().regex(/^[a-f0-9]{40}$/);
export const CODING_OPERATIONS = ['read', 'push', 'pull-request'] as const;

/**
 * The builder grant: this persona may use this machine's checkout of this repository, under one GitHub account, to
 * read, push and open a pull request. The persona, the account and the machine mapping must all agree. No merge
 * operation exists in the vocabulary. Throws a reason-free error: grant details do not leave the registry.
 */
export function resolveCodingPolicy(registry: RegistryShape, input: CodingBinding): CodingPolicy {
  const b = codingBinding.parse(input);
  const agent = registry.agents?.find(row => row.id === b.persona);
  const login = agent?.githubIdentity;
  const host = registry.machines.find(row => row.id === b.machine);
  const repo = registry.repositories?.find(row => row.id === b.repo);
  const access = host?.repositories?.find(row => row.repo === b.repo && row.githubIdentity.toLowerCase() === login?.toLowerCase());
  const personaRepoOk = !agent?.repos
    ? true
    : agent.repos.some(grant => grant.repo === b.repo && CODING_OPERATIONS.every(op => grant.operations.includes(op)));
  if (
    !host?.enabled
    || !login
    || !repo
    || repo.enabled === false
    || !access
    || isCredentialDisabled(registry, access.credentialRef)
    || !CODING_OPERATIONS.every(op => access.operations.includes(op))
    || !personaRepoOk
  )
    throw new Error('Coding requires machine, repository and builder identity grants');
  const branch = 'bot/' + b.persona + '/' + b.card;
  if (repo.base === branch) throw new Error('Coding branch cannot be the base branch');
  return codingPolicy.parse({ ...b, login, checkout: access.checkout, credentialRef: access.credentialRef,
    remote: 'https://' + repo.url + '.git', slug: repo.url.slice('github.com/'.length), base: repo.base, branch });
}

/** The pull request a finished coding attempt reports. The server checks it against the frozen policy. */
export const codingEvidence = codingBinding.extend({
  branch: z.string(), runtime: z.enum(['codex', 'claude-code']), session: z.string().min(1).max(256), summary: z.string().trim().min(1).max(2000),
  tests: z.string().trim().min(1).max(4000), number: z.number().int().positive(), url: z.url(), author: z.string().min(1), head: hex40,
});
export type CodingEvidence = z.infer<typeof codingEvidence>;

function withinVaultRoots(path: string, roots: readonly string[]): boolean {
  return roots.some(root => path === root || path.startsWith(root + '/'));
}

/** Registry fit: the profile exists, declares the capabilities, persona grants allow the contract, and one enabled machine could serve it. */
export function registryProblems(contract: TaskContract, registry: RegistryShape): string[] {
  const profile = registry.environmentProfiles?.find(entry => entry.id === contract.environment.profile);
  if (!profile) return [`environment profile ${contract.environment.profile} is not in the registry`];
  const missing = contract.capabilities.filter(tool => !(profile.tools ?? []).includes(tool));
  if (missing.length) return [`environment profile ${profile.id} does not declare ${missing.join(', ')}`];
  const disabledCreds = contract.credentialRefs.filter(ref => isCredentialDisabled(registry, ref));
  if (disabledCreds.length) return [`credential ${disabledCreds.join(', ')} is disabled in registry`];
  const agent = registry.agents?.find(entry => entry.id === contract.persona);
  if (agent) {
    if (agent.environments && !agent.environments.includes(profile.id))
      return [`persona ${agent.id} is not granted environment profile ${profile.id}`];
    if (agent.credentialRefs) {
      const deniedCreds = contract.credentialRefs.filter(ref => !agent.credentialRefs!.includes(ref));
      if (deniedCreds.length) return [`persona ${agent.id} is not granted credential reference ${deniedCreds.join(', ')}`];
    }
    if (agent.vaultReadRoots) {
      const deniedReads = contract.vault.read.filter(path => !withinVaultRoots(path, agent.vaultReadRoots!));
      if (deniedReads.length) return [`persona ${agent.id} is not granted vault read path ${deniedReads.join(', ')}`];
    }
    if (agent.vaultWriteRoots) {
      const deniedWrites = contract.vault.write.filter(path => !withinVaultRoots(path, agent.vaultWriteRoots!));
      if (deniedWrites.length) return [`persona ${agent.id} is not granted vault write path ${deniedWrites.join(', ')}`];
    }
  }
  const grants = (machine: RegistryShape['machines'][number]) => {
    if (contract.kind !== 'coding') return true;
    try { resolveCodingPolicy(registry, { machine: machine.id ?? '', persona: contract.persona, repo: contract.repository ?? '', card: 'probe', attempt: 'probe' }); return true; }
    catch { return false; }
  };
  const served = registry.machines.some(machine => (!contract.targetMachine || machine.id === contract.targetMachine) && machine.enabled && machine.runtimes?.includes(contract.harness.runtime) &&
    machine.taskKinds?.includes(contract.kind) && machine.environments?.includes(profile.id) &&
    contract.capabilities.every(tool => machine.tools?.includes(tool)) && grants(machine));
  return served ? [] : ['no enabled machine offers this runtime, kind, environment and capability set'];
}

// ---- worker protocol -------------------------------------------------------------------------------------

const sha = z.string().regex(/^[a-f0-9]{64}$/);
const fence = { attempt: z.uuid(), generation: z.number().int().positive() };

/** What a worker receives: the card and the immutable contract of this attempt. */
export const ticketLease = z.strictObject({
  ...fence, card: z.string().regex(/^t_[0-9a-f]{6,32}$/), deadline: z.iso.datetime(),
  contract: taskContract, contractDigest: sha, registryRevision: sha,
  title: z.string().max(200), body: z.string().max(20000).nullable(),
  /** Coding only. The frozen policy of this attempt; the worker refuses to run if its own registry disagrees. */
  coding: codingPolicy.optional(),
  /** Coding corrections only. The reviewed head the new commit must build on, and the round (1 is the first correction). */
  priorHead: hex40.optional(), round: z.number().int().positive().optional(),
  /** Coding corrections only. The reviewer's reason for rejecting the previous head. */
  feedback: z.string().max(4000).optional(),
});
export type TicketLease = z.infer<typeof ticketLease>;
export const ticketFence = z.strictObject(fence);
/** Sent when the host begins to launch. A second start with other values is a duplicate delivery and is refused. */
export const ticketStart = z.strictObject({
  ...fence, pid: z.number().int().positive(), nativeSession: z.string().min(1).max(200), host: z.string().min(1).max(128),
});
/** Asked before the coordinator builds (`build`, nothing has run) and before it pushes or opens the pull request (`publish`). */
export const ticketAuthorize = z.strictObject({ ...fence, phase: z.enum(['build', 'publish']) });
export const ticketArtifact = z.strictObject({ text: z.string().min(1), sha256: sha, bytes: z.number().int().positive() });
export const ticketResult = z.discriminatedUnion('outcome', [
  z.strictObject({ ...fence, outcome: z.literal('succeeded'), artifact: ticketArtifact, summary: z.string().min(1).max(500) }),
  z.strictObject({ ...fence, outcome: z.literal('failed'), reason: z.string().min(1).max(512) }),
  z.strictObject({ ...fence, outcome: z.literal('unknown'), reason: z.string().min(1).max(512) }),
]);
export type TicketResult = z.infer<typeof ticketResult>;
export const taskContractRequest = z.strictObject({ card: z.string().regex(/^t_[0-9a-f]{6,32}$/), contract: taskContract });
