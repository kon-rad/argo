import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import {
  hostRegistry,
  type CredentialProbeStatus,
  type HostRegistry,
  type ToolProbeStatus,
} from '@secondbrain/contracts/hosts';
import {
  registryProblems,
  resolveCodingPolicy,
  taskContract,
} from '@secondbrain/contracts/tasks';
import type { QueryableDb, QueryResultLike } from '../src/auth/principal.js';
import { readHostRegistry } from '../src/hosts/config.js';
import {
  buildCapabilityMatrix,
  evaluatePreflight,
  NodeQueueService,
  type HostProbeRecord,
} from '../src/hosts/node-queue.js';

interface FakeProbeRow {
  workspace_id: string;
  machine_id: string;
  registry_revision: string;
  tools: Record<string, ToolProbeStatus>;
  credentials: Record<string, CredentialProbeStatus>;
  probed_at: Date;
}

interface FakeJobRow {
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
  requirements: Record<string, unknown>;
  effect_class: string;
  payload: Record<string, unknown>;
  state: string;
  approval_mode: string;
  approved_by: string | null;
  approved_at: Date | null;
  created_at: Date;
}

interface FakeAttemptRow {
  id: string;
  item_id: string;
  workspace_id: string;
  machine_id: string;
  generation: number;
  registry_revision: string;
  state: string;
  deadline_at: Date;
  started_at: Date | null;
}

class InMemoryNodeQueueDb implements QueryableDb {
  probes: FakeProbeRow[] = [];
  jobs: FakeJobRow[] = [];
  attempts: FakeAttemptRow[] = [];

  async query<T = Record<string, unknown>>(text: string, params: unknown[] = []): Promise<QueryResultLike<T>> {
    const sql = text.replace(/\s+/g, ' ').trim();

    if (sql.startsWith('SELECT machine_id, registry_revision, tools, credentials, probed_at FROM node_host_probes')) {
      const ws = String(params[0]);
      const rows = this.probes.filter(p => p.workspace_id === ws);
      return { rows: rows as unknown as T[], rowCount: rows.length };
    }

    if (sql.startsWith('INSERT INTO node_host_probes')) {
      const [ws, machineId, rev, toolsJson, credsJson] = params;
      const now = new Date();
      const idx = this.probes.findIndex(p => p.workspace_id === String(ws) && p.machine_id === String(machineId));
      const row: FakeProbeRow = {
        workspace_id: String(ws),
        machine_id: String(machineId),
        registry_revision: String(rev),
        tools: JSON.parse(String(toolsJson)),
        credentials: JSON.parse(String(credsJson)),
        probed_at: now,
      };
      if (idx >= 0) this.probes[idx] = row;
      else this.probes.push(row);
      return { rows: [{ probed_at: now }] as unknown as T[], rowCount: 1 };
    }

    if (sql.startsWith('SELECT * FROM node_jobs WHERE workspace_id = $1 AND source_actor = $2 AND idempotency_key = $3')) {
      const [ws, actor, key] = params;
      const match = this.jobs.find(
        j => j.workspace_id === String(ws) && j.source_actor === String(actor) && j.idempotency_key === String(key),
      );
      return { rows: (match ? [match] : []) as unknown as T[], rowCount: match ? 1 : 0 };
    }

    if (sql.startsWith('INSERT INTO node_jobs')) {
      const [
        id, ws, type, subtype, schemaVersion, idempotencyKey,
        sourceKind, sourceActor, sourceHost, cardId, targetMachine,
        reqJson, effectClass, payloadJson, state, approvalMode,
      ] = params;
      this.jobs.push({
        id: String(id),
        workspace_id: String(ws),
        type: String(type),
        subtype: String(subtype),
        schema_version: Number(schemaVersion),
        idempotency_key: String(idempotencyKey),
        source_kind: String(sourceKind),
        source_actor: String(sourceActor),
        source_host: sourceHost ? String(sourceHost) : null,
        card_id: cardId ? String(cardId) : null,
        target_machine: targetMachine ? String(targetMachine) : null,
        requirements: JSON.parse(String(reqJson)),
        effect_class: String(effectClass),
        payload: JSON.parse(String(payloadJson)),
        state: String(state),
        approval_mode: String(approvalMode),
        approved_by: null,
        approved_at: null,
        created_at: new Date(),
      });
      return { rows: [], rowCount: 1 };
    }

    if (sql.startsWith('SELECT count(*)::int AS count FROM node_attempts')) {
      const [ws, machineId] = params;
      const activeStates = new Set(['reserved', 'preparing', 'starting', 'running', 'unknown']);
      const count = this.attempts.filter(
        a => a.workspace_id === String(ws) && a.machine_id === String(machineId) && activeStates.has(a.state),
      ).length;
      return { rows: [{ count }] as unknown as T[], rowCount: 1 };
    }

    if (sql.startsWith('SELECT j.* FROM node_jobs j WHERE j.workspace_id = $1 AND j.state = \'queued\'')) {
      const [ws, machineId] = params;
      const rows = this.jobs.filter(j => {
        if (j.workspace_id !== String(ws)) return false;
        if (j.state !== 'queued') return false;
        if (j.target_machine !== null && j.target_machine !== String(machineId)) return false;
        return !this.attempts.some(a => a.item_id === j.id && a.state === 'unknown');
      });
      return { rows: rows as unknown as T[], rowCount: rows.length };
    }

    if (sql.startsWith('SELECT COALESCE(MAX(generation), 0)::int + 1 AS next_gen FROM node_attempts')) {
      const itemId = String(params[0]);
      const maxGen = this.attempts
        .filter(a => a.item_id === itemId)
        .reduce((max, a) => Math.max(max, a.generation), 0);
      return { rows: [{ next_gen: maxGen + 1 }] as unknown as T[], rowCount: 1 };
    }

    if (sql.startsWith('INSERT INTO node_attempts')) {
      const [id, itemId, ws, machineId, generation, rev, deadlineAt] = params;
      this.attempts.push({
        id: String(id),
        item_id: String(itemId),
        workspace_id: String(ws),
        machine_id: String(machineId),
        generation: Number(generation),
        registry_revision: String(rev),
        state: 'reserved',
        deadline_at: new Date(String(deadlineAt)),
        started_at: new Date(),
      });
      return { rows: [], rowCount: 1 };
    }

    if (sql.startsWith('UPDATE node_jobs SET state = \'running\' WHERE id = $1')) {
      const job = this.jobs.find(j => j.id === String(params[0]));
      if (job) job.state = 'running';
      return { rows: [], rowCount: job ? 1 : 0 };
    }

    throw new Error(`Unhandled SQL in test stub: ${sql}`);
  }
}

function makeRegistry(overrides?: {
  commandEnabled?: boolean;
  repoEnabled?: boolean;
  ghCredEnabled?: boolean;
  socialCredEnabled?: boolean;
}): HostRegistry {
  return hostRegistry.parse({
    credentials: [
      {
        id: 'gh-user.bot',
        enabled: overrides?.ghCredEnabled ?? true,
        kind: 'github',
        account: 'bot-account',
        description: 'Bot GitHub identity',
      },
      {
        id: 'social.api-key',
        enabled: overrides?.socialCredEnabled ?? true,
        kind: 'social',
        account: '@example_social',
        channels: ['x', 'linkedin'],
        description: 'Social publishing API key',
      },
    ],
    commands: [
      {
        id: 'deploy-site',
        enabled: overrides?.commandEnabled ?? true,
        handler: 'word-count',
        requiredCredentialRefs: ['social.api-key'],
        description: 'Deploy site and announce',
      },
    ],
    repositories: [
      {
        id: 'web-app',
        url: 'github.com/example-org/web-app',
        base: 'main',
        enabled: overrides?.repoEnabled ?? true,
      },
    ],
    environmentProfiles: [
      {
        id: 'web-env',
        tools: ['git', 'node'],
        credentialRefs: ['gh-user.bot'],
      },
    ],
    agents: [
      {
        id: 'writer-bot',
        githubIdentity: 'bot-account',
        repos: [{ repo: 'web-app', operations: ['read', 'push', 'pull-request'] }],
        environments: ['web-env'],
        credentialRefs: ['gh-user.bot', 'social.api-key'],
        commands: ['deploy-site'],
        vaultReadRoots: ['Areas/docs'],
      },
    ],
    machines: [
      {
        id: 'host-a',
        enabled: true,
        slots: 2,
        commands: ['deploy-site'],
        tools: ['git', 'node'],
        runtimes: ['codex'],
        taskKinds: ['coding', 'research'],
        environments: ['web-env'],
        credentialRefs: ['gh-user.bot', 'social.api-key'],
        repositories: [
          {
            repo: 'web-app',
            checkout: '/srv/checkouts/web-app',
            githubIdentity: 'bot-account',
            credentialRef: 'gh-user.bot',
            operations: ['read', 'push', 'pull-request'],
          },
        ],
      },
    ],
  });
}

function readyProbes(): Map<string, HostProbeRecord> {
  return new Map([
    [
      'host-a',
      {
        machineId: 'host-a',
        registryRevision: 'a'.repeat(64),
        tools: { git: 'ok', node: 'ok' },
        credentials: { 'gh-user.bot': 'ready', 'social.api-key': 'ready' },
        probedAt: new Date().toISOString(),
      },
    ],
  ]);
}

describe('credentials registry YAML parsing and enabled toggles', () => {
  it('parses credentials.yaml and enabled: false on repos and commands via readHostRegistry()', () => {
    const root = mkdtempSync(join(tmpdir(), 'nodes-cred-reg-'));
    try {
      const cfg = join(root, '.agents', 'org', 'config');
      mkdirSync(join(cfg, 'commands'), { recursive: true });
      mkdirSync(join(cfg, 'repos'), { recursive: true });
      mkdirSync(join(cfg, 'machines'), { recursive: true });

      writeFileSync(
        join(cfg, 'credentials.yaml'),
        [
          'credentials:',
          '  - id: gh-user.bot',
          '    enabled: true',
          '    kind: github',
          '    account: bot-account',
          '  - id: social.api-key',
          '    enabled: false',
          '    kind: social',
          '    account: "@example_social"',
          '    channels:',
          '      - x',
          '      - linkedin',
          '    description: Social publishing key',
        ].join('\n'),
      );
      writeFileSync(
        join(cfg, 'repos', 'web-app.yaml'),
        'url: github.com/example-org/web-app\nbase: main\nenabled: false\n',
      );
      writeFileSync(
        join(cfg, 'commands', 'deploy-site.yaml'),
        'id: deploy-site\nhandler: word-count\nenabled: false\nrequiredCredentialRefs:\n  - social.api-key\n',
      );
      writeFileSync(
        join(cfg, 'machines', 'host-a.yaml'),
        'id: host-a\nenabled: true\nslots: 1\ncommands:\n  - deploy-site\n',
      );

      const reg = readHostRegistry(root);
      assert.equal(reg.credentials?.length, 2);
      assert.equal(reg.credentials?.[0]?.id, 'gh-user.bot');
      assert.equal(reg.credentials?.[0]?.enabled, true);
      assert.equal(reg.credentials?.[1]?.id, 'social.api-key');
      assert.equal(reg.credentials?.[1]?.enabled, false);
      assert.deepEqual(reg.credentials?.[1]?.channels, ['x', 'linkedin']);
      assert.equal(reg.repositories?.[0]?.enabled, false);
      assert.equal(reg.commands[0]?.enabled, false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('refuses symlinked credentials.yaml and duplicate credential IDs', () => {
    const root = mkdtempSync(join(tmpdir(), 'nodes-cred-symlink-'));
    try {
      const cfg = join(root, '.agents', 'org', 'config');
      mkdirSync(cfg, { recursive: true });
      const target = join(root, 'outside.yaml');
      writeFileSync(target, 'credentials:\n  - id: gh-user.bot\n');
      symlinkSync(target, join(cfg, 'credentials.yaml'));
      assert.throws(() => readHostRegistry(root));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }

    assert.throws(() =>
      hostRegistry.parse({
        commands: [],
        machines: [],
        credentials: [
          { id: 'gh-user.bot', kind: 'github' },
          { id: 'gh-user.bot', kind: 'github' },
        ],
      }),
    );
  });
});

describe('fail-closed enabled === false enforcement in resolveCodingPolicy and registryProblems', () => {
  it('rejects resolveCodingPolicy when repo.enabled is false or repo credentialRef is disabled', () => {
    const enabledReg = makeRegistry();
    const ok = resolveCodingPolicy(enabledReg, {
      machine: 'host-a',
      persona: 'writer-bot',
      repo: 'web-app',
      card: 't_100001',
      attempt: 'att-1',
    });
    assert.equal(ok.repo, 'web-app');

    const disabledRepoReg = makeRegistry({ repoEnabled: false });
    assert.throws(() =>
      resolveCodingPolicy(disabledRepoReg, {
        machine: 'host-a',
        persona: 'writer-bot',
        repo: 'web-app',
        card: 't_100002',
        attempt: 'att-2',
      }),
    );

    const disabledCredReg = makeRegistry({ ghCredEnabled: false });
    assert.throws(() =>
      resolveCodingPolicy(disabledCredReg, {
        machine: 'host-a',
        persona: 'writer-bot',
        repo: 'web-app',
        card: 't_100003',
        attempt: 'att-3',
      }),
    );
  });

  it('rejects registryProblems when contract.credentialRefs includes a disabled credential', () => {
    const disabledCredReg = makeRegistry({ socialCredEnabled: false });
    const contract = taskContract.parse({
      version: 1,
      kind: 'research',
      kindVersion: 1,
      persona: 'writer-bot',
      harness: { runtime: 'codex' },
      capabilities: ['git'],
      workspace: { type: 'temp-readonly' },
      environment: { profile: 'web-env' },
      credentialRefs: ['social.api-key'],
      vault: { read: ['Areas/docs'], write: [] },
      limits: { minutes: 15 },
    });
    const problems = registryProblems(contract, disabledCredReg);
    assert.match(problems.join('; '), /credential social\.api-key is disabled in registry/);
  });
});

describe('fail-closed enabled === false enforcement in preflight, enqueueItem, and pollNext', () => {
  it('blocks evaluatePreflight and enqueueItem with explicit disabled resource reasons', async () => {
    const probes = readyProbes();
    const db = new InMemoryNodeQueueDb();
    const queue = new NodeQueueService(db);

    // 1. Disabled command
    const disabledCmdReg = makeRegistry({ commandEnabled: false });
    const preCmd = evaluatePreflight(disabledCmdReg, probes, {
      persona: 'writer-bot',
      type: 'command',
      subtype: 'deploy-site',
    });
    assert.equal(preCmd.ok, false);
    assert.ok(preCmd.blockers.some(b => b.detail === 'command deploy-site is disabled in registry'));

    await assert.rejects(
      () =>
        queue.enqueueItem(
          { kind: 'agent', id: 'writer-bot' },
          { type: 'command', subtype: 'deploy-site', idempotencyKey: 'k-cmd-1', payload: {} },
          disabledCmdReg,
        ),
      /command deploy-site is disabled in registry/,
    );

    // 2. Disabled repository
    const disabledRepoReg = makeRegistry({ repoEnabled: false });
    const preRepo = evaluatePreflight(disabledRepoReg, probes, {
      persona: 'writer-bot',
      type: 'ticket',
      subtype: 'coding',
      repo: 'web-app',
    });
    assert.equal(preRepo.ok, false);
    assert.ok(preRepo.blockers.some(b => b.detail === 'repository web-app is disabled in registry'));

    await assert.rejects(
      () =>
        queue.enqueueItem(
          { kind: 'agent', id: 'writer-bot' },
          {
            type: 'ticket',
            subtype: 'coding',
            idempotencyKey: 'k-repo-1',
            requirements: { repo: 'web-app' },
            payload: {},
          },
          disabledRepoReg,
        ),
      /repository web-app is disabled in registry/,
    );

    // 3. Disabled credentialRef
    const disabledCredReg = makeRegistry({ socialCredEnabled: false });
    const preCred = evaluatePreflight(disabledCredReg, probes, {
      persona: 'writer-bot',
      type: 'command',
      subtype: 'deploy-site',
    });
    assert.equal(preCred.ok, false);
    assert.ok(preCred.blockers.some(b => b.detail === 'credential social.api-key is disabled in registry'));

    await assert.rejects(
      () =>
        queue.enqueueItem(
          { kind: 'agent', id: 'writer-bot' },
          { type: 'command', subtype: 'deploy-site', idempotencyKey: 'k-cred-1', payload: {} },
          disabledCredReg,
        ),
      /credential social\.api-key is disabled in registry/,
    );

    // 4. Enqueue while enabled, then disable before pollNext -> pollNext must not dispatch it
    const activeReg = makeRegistry();
    await queue.enqueueItem(
      { kind: 'agent', id: 'writer-bot' },
      { type: 'command', subtype: 'deploy-site', idempotencyKey: 'k-poll-1', payload: {} },
      activeReg,
    );
    const blockedByCmd = await queue.pollNext('host-a', disabledCmdReg, {
      tools: { git: 'ok', node: 'ok' },
      credentials: { 'gh-user.bot': 'ready', 'social.api-key': 'ready' },
    });
    assert.equal(blockedByCmd, null);

    const blockedByCred = await queue.pollNext('host-a', disabledCredReg, {
      tools: { git: 'ok', node: 'ok' },
      credentials: { 'gh-user.bot': 'ready', 'social.api-key': 'ready' },
    });
    assert.equal(blockedByCred, null);

    const leased = await queue.pollNext('host-a', activeReg, {
      tools: { git: 'ok', node: 'ok' },
      credentials: { 'gh-user.bot': 'ready', 'social.api-key': 'ready' },
    });
    assert.ok(leased);
    assert.equal(leased.subtype, 'deploy-site');
  });
});

describe('buildCapabilityMatrix credentials catalog and disabled status', () => {
  it('returns credentials catalog with host probe status and marks disabled entries as probeStatus disabled', () => {
    const reg = makeRegistry({ commandEnabled: false, repoEnabled: false, ghCredEnabled: false });
    const matrix = buildCapabilityMatrix(reg, readyProbes());

    assert.ok(Array.isArray(matrix.credentials));
    assert.equal(matrix.credentials?.length, 2);
    const ghEntry = matrix.credentials?.find(c => c.id === 'gh-user.bot');
    assert.ok(ghEntry);
    assert.equal(ghEntry.enabled, false);
    assert.equal(ghEntry.kind, 'github');
    assert.equal(ghEntry.account, 'bot-account');
    assert.deepEqual(ghEntry.hosts, [{ id: 'host-a', status: 'ready' }]);

    const socialEntry = matrix.credentials?.find(c => c.id === 'social.api-key');
    assert.ok(socialEntry);
    assert.equal(socialEntry.enabled, true);
    assert.deepEqual(socialEntry.channels, ['x', 'linkedin']);
    assert.deepEqual(socialEntry.hosts, [{ id: 'host-a', status: 'ready' }]);

    const persona = matrix.personas.find(p => p.id === 'writer-bot');
    assert.ok(persona);
    const cmdEntry = persona.entries.find(e => e.kind === 'command' && e.id === 'deploy-site');
    assert.equal(cmdEntry?.eligibleHosts[0]?.probeStatus, 'disabled');

    const repoEntry = persona.entries.find(e => e.kind === 'repo' && e.id === 'web-app');
    assert.equal(repoEntry?.eligibleHosts[0]?.probeStatus, 'disabled');

    const taskEntry = persona.entries.find(e => e.kind === 'task' && e.id === 'research');
    assert.equal(taskEntry?.eligibleHosts[0]?.probeStatus, 'disabled');
  });
});
