import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import {
  hostRegistry,
  type CredentialProbeStatus,
  type HostRegistry,
  type ToolProbeStatus,
} from '@secondbrain/contracts/hosts';
import type { QueryableDb, QueryResultLike } from '../src/auth/principal.js';
import {
  buildCapabilityMatrix,
  NodeQueueService,
  pathsOverlap,
  type HostProbeRecord,
} from '../src/hosts/node-queue.js';
import { runVaultReadAttempt, runVaultWriteAttempt } from '../src/hosts/vault-worker.js';
import { WorkspaceManager } from '../src/hosts/workspace-manager.js';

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
  failure_phase: string | null;
  result: Record<string, unknown> | null;
  deadline_at: Date;
  started_at: Date | null;
  finished_at: Date | null;
}

interface FakeLockRow {
  workspace_id: string;
  root_path: string;
  attempt_id: string;
}

class InMemoryVaultQueueDb implements QueryableDb {
  probes: FakeProbeRow[] = [];
  jobs: FakeJobRow[] = [];
  attempts: FakeAttemptRow[] = [];
  locks: FakeLockRow[] = [];
  revokedAttemptIds: string[] = [];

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
        created_at: new Date(Date.now() + this.jobs.length * 10),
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

    if (sql.startsWith('SELECT j.* FROM node_jobs j')) {
      const [ws, machineId] = params;
      const unknownItems = new Set(this.attempts.filter(a => a.state === 'unknown').map(a => a.item_id));
      const rows = this.jobs
        .filter(
          j =>
            j.workspace_id === String(ws) &&
            j.state === 'queued' &&
            (j.target_machine === null || j.target_machine === String(machineId)) &&
            !unknownItems.has(j.id),
        )
        .sort((a, b) => a.created_at.getTime() - b.created_at.getTime() || a.id.localeCompare(b.id));
      return { rows: rows as unknown as T[], rowCount: rows.length };
    }

    if (sql.startsWith('SELECT root_path FROM node_write_locks WHERE workspace_id = $1')) {
      const ws = String(params[0]);
      const rows = this.locks.filter(l => l.workspace_id === ws).map(l => ({ root_path: l.root_path }));
      return { rows: rows as unknown as T[], rowCount: rows.length };
    }

    if (sql.startsWith('INSERT INTO node_write_locks')) {
      const [ws, rootPath, attemptId] = params;
      this.locks.push({ workspace_id: String(ws), root_path: String(rootPath), attempt_id: String(attemptId) });
      return { rows: [], rowCount: 1 };
    }

    if (sql.startsWith('DELETE FROM node_write_locks WHERE workspace_id = $1 AND attempt_id = $2')) {
      const [ws, attemptId] = params;
      const before = this.locks.length;
      this.locks = this.locks.filter(l => !(l.workspace_id === String(ws) && l.attempt_id === String(attemptId)));
      return { rows: [], rowCount: before - this.locks.length };
    }

    if (sql.startsWith('SELECT COALESCE(MAX(generation), 0)::int + 1 AS next_gen FROM node_attempts')) {
      const itemId = String(params[0]);
      const maxGen = this.attempts.filter(a => a.item_id === itemId).reduce((m, a) => Math.max(m, a.generation), 0);
      return { rows: [{ next_gen: maxGen + 1 }] as unknown as T[], rowCount: 1 };
    }

    if (sql.startsWith('INSERT INTO node_attempts')) {
      const [id, itemId, ws, machineId, generation, rev, deadlineIso] = params;
      this.attempts.push({
        id: String(id),
        item_id: String(itemId),
        workspace_id: String(ws),
        machine_id: String(machineId),
        generation: Number(generation),
        registry_revision: String(rev),
        state: 'reserved',
        failure_phase: null,
        result: null,
        deadline_at: new Date(String(deadlineIso)),
        started_at: new Date(),
        finished_at: null,
      });
      return { rows: [], rowCount: 1 };
    }

    if (sql.startsWith("UPDATE node_jobs SET state = 'running' WHERE id = $1")) {
      const job = this.jobs.find(j => j.id === String(params[0]));
      if (job) job.state = 'running';
      return { rows: [], rowCount: job ? 1 : 0 };
    }

    if (sql.startsWith('UPDATE node_jobs SET state = $2 WHERE id = $1')) {
      const job = this.jobs.find(j => j.id === String(params[0]));
      if (job) job.state = String(params[1]);
      return { rows: [], rowCount: job ? 1 : 0 };
    }

    if (sql.startsWith('SELECT id, item_id, state FROM node_attempts WHERE id = $1')) {
      const [attemptId, machineId, generation] = params;
      const att = this.attempts.find(
        a => a.id === String(attemptId) && a.machine_id === String(machineId) && a.generation === Number(generation),
      );
      return { rows: (att ? [att] : []) as unknown as T[], rowCount: att ? 1 : 0 };
    }

    if (sql.startsWith('UPDATE node_attempts SET state = $2, failure_phase = $3')) {
      const [attemptId, outcome, failurePhase, resultJson] = params;
      const att = this.attempts.find(a => a.id === String(attemptId));
      if (att) {
        att.state = String(outcome);
        att.failure_phase = failurePhase ? String(failurePhase) : null;
        att.result = resultJson ? JSON.parse(String(resultJson)) : null;
        att.finished_at = new Date();
      }
      return { rows: [], rowCount: att ? 1 : 0 };
    }

    if (sql.startsWith('UPDATE node_agent_tokens SET revoked_at = COALESCE(revoked_at, now()) WHERE attempt_id = $1')) {
      this.revokedAttemptIds.push(String(params[0]));
      return { rows: [], rowCount: 1 };
    }

    throw new Error(`Unhandled query in InMemoryVaultQueueDb: ${sql}`);
  }
}

function makeTestRegistry(): HostRegistry {
  return hostRegistry.parse({
    commands: [
      { id: 'word-count', handler: 'word-count', environment: 'writing-env' },
      {
        id: 'publish-post',
        handler: 'word-count',
        environment: 'writing-env',
        requiredCredentialRefs: ['publish.api-key'],
      },
    ],
    environmentProfiles: [
      { id: 'writing-env', tools: ['claude-cli'], credentialRefs: ['notes.read'] },
      { id: 'coding-env', tools: ['git', 'node'] },
    ],
    repositories: [
      { id: 'docs-repo', url: 'github.com/example-org/docs-repo', base: 'main' },
    ],
    agents: [
      {
        id: 'writer-bot',
        githubIdentity: 'writer-bot-gh',
        repos: [{ repo: 'docs-repo', operations: ['read', 'push', 'pull-request'] }],
        environments: ['writing-env', 'coding-env'],
        credentialRefs: ['notes.read', 'publish.api-key', 'gh.writer-bot'],
        commands: ['word-count', { id: 'publish-post', approval: 'owner-required' }],
        vaultReadRoots: ['Areas/notes'],
        vaultWriteRoots: ['Areas/notes/drafts'],
      },
    ],
    machines: [
      {
        id: 'host-a',
        enabled: true,
        slots: 4,
        commands: ['word-count', 'publish-post'],
        tools: ['claude-cli', 'git', 'node'],
        runtimes: ['claude-code', 'codex'],
        taskKinds: ['research', 'coding', 'vault-write'],
        environments: ['writing-env', 'coding-env'],
        credentialRefs: ['notes.read', 'publish.api-key', 'gh.writer-bot'],
        repositories: [
          {
            repo: 'docs-repo',
            checkout: '/srv/repos/docs-repo',
            githubIdentity: 'writer-bot-gh',
            credentialRef: 'gh.writer-bot',
            operations: ['read', 'push', 'pull-request'],
          },
        ],
      },
    ],
  });
}

describe('pathsOverlap & node_write_locks in NodeQueueService', () => {
  it('detects equal and ancestor/descendant overlap without sibling prefix false positives', () => {
    assert.equal(pathsOverlap('Areas/notes/drafts', 'Areas/notes/drafts'), true);
    assert.equal(pathsOverlap('Areas/notes', 'Areas/notes/drafts'), true);
    assert.equal(pathsOverlap('Areas/notes/drafts/post-1.md', 'Areas/notes/drafts'), true);
    assert.equal(pathsOverlap('Areas/notes/drafts', 'Areas/notes/drafts-2'), false);
    assert.equal(pathsOverlap('Areas/notes/drafts', 'Areas/notes/other'), false);
  });

  it('serializes overlapping vault-write jobs, runs non-overlapping concurrently, keeps locks on unknown, releases on succeeded', async () => {
    const db = new InMemoryVaultQueueDb();
    const queue = new NodeQueueService(db);
    const registry = makeTestRegistry();
    const probes = { tools: { 'claude-cli': 'ok' as const }, credentials: { 'notes.read': 'ready' as const } };

    // Job 1: Areas/notes/drafts
    await queue.enqueueItem(
      { kind: 'owner', id: 'owner' },
      {
        type: 'ticket',
        subtype: 'vault-write',
        idempotencyKey: 'vw-1',
        persona: 'writer-bot',
        requirements: { environment: 'writing-env' },
        payload: { vault: { read: ['Areas/notes'], write: ['Areas/notes/drafts'] } },
      },
      registry,
    );

    // Job 2: Overlapping child Areas/notes/drafts/post-a.md
    await queue.enqueueItem(
      { kind: 'owner', id: 'owner' },
      {
        type: 'ticket',
        subtype: 'vault-write',
        idempotencyKey: 'vw-2',
        persona: 'writer-bot',
        requirements: { environment: 'writing-env' },
        payload: { vault: { read: ['Areas/notes'], write: ['Areas/notes/drafts/post-a.md'] } },
      },
      registry,
    );

    // Job 3: Non-overlapping sibling Areas/notes/other
    await queue.enqueueItem(
      { kind: 'owner', id: 'owner' },
      {
        type: 'ticket',
        subtype: 'vault-write',
        idempotencyKey: 'vw-3',
        persona: 'writer-bot',
        requirements: { environment: 'writing-env' },
        payload: { vault: { read: ['Areas/notes'], write: ['Areas/notes/other'] } },
      },
      registry,
    );

    // First poll claims Job 1 and acquires lock on Areas/notes/drafts.
    const lease1 = await queue.pollNext('host-a', registry, probes);
    assert.ok(lease1);
    assert.equal(lease1.idempotencyKey, 'vw-1');
    assert.equal(db.locks.length, 1);
    assert.equal(db.locks[0]!.root_path, 'Areas/notes/drafts');

    // Second poll skips overlapping Job 2 and claims non-overlapping Job 3 concurrently!
    const lease3 = await queue.pollNext('host-a', registry, probes);
    assert.ok(lease3);
    assert.equal(lease3.idempotencyKey, 'vw-3');
    assert.equal(db.locks.length, 2);

    // Third poll returns null because Job 2 overlaps Job 1's lock.
    const blocked = await queue.pollNext('host-a', registry, probes);
    assert.equal(blocked, null);

    // Finish Job 3 with 'unknown' -> its lock stays held!
    await queue.finish(lease3.lease.attemptId, 'host-a', lease3.lease.generation, 'unknown', null, 'unknown');
    assert.equal(db.locks.some(l => l.attempt_id === lease3.lease.attemptId), true);

    // Finish Job 1 with 'succeeded' -> its lock is released, so Job 2 can now claim!
    await queue.finish(lease1.lease.attemptId, 'host-a', lease1.lease.generation, 'succeeded', { ok: true }, null);
    assert.equal(db.locks.some(l => l.attempt_id === lease1.lease.attemptId), false);

    const lease2 = await queue.pollNext('host-a', registry, probes);
    assert.ok(lease2);
    assert.equal(lease2.idempotencyKey, 'vw-2');
    assert.equal(db.locks.some(l => l.root_path === 'Areas/notes/drafts/post-a.md'), true);
  });
});

describe('runVaultReadAttempt & runVaultWriteAttempt', () => {
  it('stages vault-read read-only, excludes .env, verifies SHA-256 report, and cleans up', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'sb-vault-read-'));
    try {
      const vaultRoot = join(tmp, 'vault');
      const stateRoot = join(tmp, 'node-state');
      mkdirSync(join(vaultRoot, 'Areas/notes'), { recursive: true });
      writeFileSync(join(vaultRoot, 'Areas/notes/spec.md'), '# Spec\nHello\n');
      writeFileSync(join(vaultRoot, 'Areas/notes/.env'), 'PLACEHOLDER=value\n');

      const wm = new WorkspaceManager({ stateRoot });
      let sawEnv = false;
      let sawSpec = false;

      const res = await runVaultReadAttempt({
        vaultRoot,
        workspaceManager: wm,
        cardId: 't_111111',
        attemptId: 'att_read1',
        persona: 'writer-bot',
        readRoots: ['Areas/notes'],
        agentVaultReadRoots: ['Areas/notes'],
        prompt: 'Summarize spec',
        launcher: async ({ workspace }) => {
          sawEnv = existsSync(join(workspace, 'Areas/notes/.env'));
          sawSpec = existsSync(join(workspace, 'Areas/notes/spec.md'));
          return { report: 'Summary of spec.md', summary: 'Read completed' };
        },
      });

      assert.equal(res.outcome, 'succeeded');
      assert.equal(sawEnv, false);
      assert.equal(sawSpec, true);
      assert.equal(res.artifact.sha256, createHash('sha256').update('Summary of spec.md').digest('hex'));
      // Workspace cleaned up after succeeded run
      assert.equal(existsSync(join(wm.runPath(res.runId), 'workspace')), false);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('rejects vault-write outside agent.vaultWriteRoots with failurePhase: authorization', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'sb-vault-auth-'));
    try {
      const vaultRoot = join(tmp, 'vault');
      const stateRoot = join(tmp, 'node-state');
      mkdirSync(join(vaultRoot, 'Areas/notes/other'), { recursive: true });

      const wm = new WorkspaceManager({ stateRoot });
      let launched = false;
      const res = await runVaultWriteAttempt({
        vaultRoot,
        workspaceManager: wm,
        cardId: 't_222222',
        attemptId: 'att_auth1',
        persona: 'writer-bot',
        readRoots: ['Areas/notes'],
        writeRoots: ['Areas/notes/other'],
        agentVaultReadRoots: ['Areas/notes'],
        agentVaultWriteRoots: ['Areas/notes/drafts'],
        prompt: 'Write outside scope',
        launcher: async () => {
          launched = true;
          return { report: 'done', summary: 'done' };
        },
      });

      assert.equal(res.outcome, 'failed');
      assert.equal(res.failurePhase, 'authorization');
      assert.equal(launched, false);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('rejects secret file creation (.env) during vault-write without touching live vault', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'sb-vault-secret-'));
    try {
      const vaultRoot = join(tmp, 'vault');
      const stateRoot = join(tmp, 'node-state');
      mkdirSync(join(vaultRoot, 'Areas/notes/drafts'), { recursive: true });

      const wm = new WorkspaceManager({ stateRoot });
      const res = await runVaultWriteAttempt({
        vaultRoot,
        workspaceManager: wm,
        cardId: 't_333333',
        attemptId: 'att_sec1',
        persona: 'writer-bot',
        readRoots: ['Areas/notes'],
        writeRoots: ['Areas/notes/drafts'],
        agentVaultReadRoots: ['Areas/notes'],
        agentVaultWriteRoots: ['Areas/notes/drafts'],
        prompt: 'Create secret file',
        launcher: async ({ workspace }) => {
          writeFileSync(join(workspace, 'Areas/notes/drafts/.env'), 'PLACEHOLDER=value\n');
          return { report: 'wrote env', summary: 'wrote env' };
        },
      });

      assert.equal(res.outcome, 'failed');
      assert.equal(res.failurePhase, 'publication');
      assert.equal(existsSync(join(vaultRoot, 'Areas/notes/drafts/.env')), false);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('detects concurrent live-file edit and fails with failurePhase: conflict without overwriting', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'sb-vault-conflict-'));
    try {
      const vaultRoot = join(tmp, 'vault');
      const stateRoot = join(tmp, 'node-state');
      mkdirSync(join(vaultRoot, 'Areas/notes/drafts'), { recursive: true });
      const livePath = join(vaultRoot, 'Areas/notes/drafts/post.md');
      writeFileSync(livePath, '# Draft v1\n');

      const wm = new WorkspaceManager({ stateRoot });
      const res = await runVaultWriteAttempt({
        vaultRoot,
        workspaceManager: wm,
        cardId: 't_444444',
        attemptId: 'att_conf1',
        persona: 'writer-bot',
        readRoots: ['Areas/notes'],
        writeRoots: ['Areas/notes/drafts'],
        agentVaultReadRoots: ['Areas/notes'],
        agentVaultWriteRoots: ['Areas/notes/drafts'],
        prompt: 'Edit post.md',
        launcher: async ({ workspace }) => {
          // Simulate human/auto-sync modifying live vault while worker is running
          writeFileSync(livePath, '# Human edit v2\n');
          // Worker edits its staged copy
          writeFileSync(join(workspace, 'Areas/notes/drafts/post.md'), '# Worker edit v2\n');
          return { report: 'updated post.md', summary: 'updated' };
        },
      });

      assert.equal(res.outcome, 'failed');
      assert.equal(res.failurePhase, 'conflict');
      assert.ok(res.conflicts && res.conflicts.length === 1);
      assert.equal(res.conflicts[0]!.path, 'Areas/notes/drafts/post.md');
      // Live file must NOT be overwritten!
      assert.equal(readFileSync(livePath, 'utf8'), '# Human edit v2\n');
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('writes atomically and invokes commit callback when live files are unchanged', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'sb-vault-ok-'));
    try {
      const vaultRoot = join(tmp, 'vault');
      const stateRoot = join(tmp, 'node-state');
      mkdirSync(join(vaultRoot, 'Areas/notes/drafts'), { recursive: true });
      const livePath = join(vaultRoot, 'Areas/notes/drafts/post.md');
      writeFileSync(livePath, '# Draft v1\n');

      const wm = new WorkspaceManager({ stateRoot });
      let committedFiles: string[] = [];

      const res = await runVaultWriteAttempt({
        vaultRoot,
        workspaceManager: wm,
        cardId: 't_555555',
        attemptId: 'att_ok1',
        persona: 'writer-bot',
        readRoots: ['Areas/notes'],
        writeRoots: ['Areas/notes/drafts'],
        agentVaultReadRoots: ['Areas/notes'],
        agentVaultWriteRoots: ['Areas/notes/drafts'],
        prompt: 'Edit post.md and add summary.md',
        launcher: async ({ workspace }) => {
          writeFileSync(join(workspace, 'Areas/notes/drafts/post.md'), '# Draft v2\n');
          writeFileSync(join(workspace, 'Areas/notes/drafts/summary.md'), '# Summary\n');
          return { report: 'Updated post.md and created summary.md', summary: 'Applied 2 files' };
        },
        commit: async (info) => {
          committedFiles = info.changedFiles;
          return '0123456789abcdef0123456789abcdef01234567';
        },
      });

      assert.equal(res.outcome, 'succeeded');
      assert.equal(readFileSync(livePath, 'utf8'), '# Draft v2\n');
      assert.equal(readFileSync(join(vaultRoot, 'Areas/notes/drafts/summary.md'), 'utf8'), '# Summary\n');
      assert.deepEqual(committedFiles.sort(), ['Areas/notes/drafts/post.md', 'Areas/notes/drafts/summary.md']);
      assert.equal(res.commitSha, '0123456789abcdef0123456789abcdef01234567');
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('buildCapabilityMatrix', () => {
  it('computes writer-bot repos, commands, approval modes, and flags missing_credentials from node_host_probes', () => {
    const registry = makeTestRegistry();
    const probes = new Map<string, HostProbeRecord>([
      [
        'host-a',
        {
          machineId: 'host-a',
          registryRevision: 'a'.repeat(64),
          tools: { 'claude-cli': 'ok', git: 'ok', node: 'ok' },
          credentials: {
            'notes.read': 'ready',
            'gh.writer-bot': 'ready',
            'publish.api-key': 'missing',
          },
          probedAt: new Date().toISOString(),
        },
      ],
    ]);

    const matrix = buildCapabilityMatrix(registry, probes);
    assert.ok(matrix.revision);
    assert.equal(matrix.machines.length, 1);
    assert.equal(matrix.machines[0]!.id, 'host-a');
    assert.equal(matrix.machines[0]!.probe?.credentials['publish.api-key'], 'missing');

    const writer = matrix.personas.find(p => p.id === 'writer-bot');
    assert.ok(writer);
    assert.deepEqual(writer.repos, [{ repo: 'docs-repo', operations: ['read', 'push', 'pull-request'] }]);
    assert.deepEqual(writer.commands, [
      { id: 'word-count', approval: 'auto' },
      { id: 'publish-post', approval: 'owner-required' },
    ]);

    const wordCount = writer.entries.find(e => e.kind === 'command' && e.id === 'word-count');
    assert.ok(wordCount);
    assert.equal(wordCount.approval, 'auto');
    assert.equal(wordCount.eligibleHosts[0]!.probeStatus, 'ready');

    const publish = writer.entries.find(e => e.kind === 'command' && e.id === 'publish-post');
    assert.ok(publish);
    assert.equal(publish.approval, 'owner-required');
    assert.equal(publish.eligibleHosts[0]!.probeStatus, 'missing_credentials');
    assert.deepEqual(publish.eligibleHosts[0]!.missingCredentials, ['publish.api-key']);

    const repoEntry = writer.entries.find(e => e.kind === 'repo' && e.id === 'docs-repo');
    assert.ok(repoEntry);
    assert.equal(repoEntry.eligibleHosts[0]!.probeStatus, 'ready');

    const vaultWriteEntry = writer.entries.find(e => e.kind === 'task' && e.id === 'vault');
    assert.ok(vaultWriteEntry);
    assert.match(vaultWriteEntry.scope ?? '', /write Areas\/notes\/drafts$/);
    assert.equal(vaultWriteEntry.eligibleHosts[0]!.probeStatus, 'ready');
  });
});
