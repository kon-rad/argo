import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import {
  commandDefinition,
  hostRegistry,
  type CredentialProbeStatus,
  type HostRegistry,
  type ToolProbeStatus,
} from '@secondbrain/contracts/hosts';
import type { QueryableDb, QueryResultLike } from '../src/auth/principal.js';
import { readHostRegistry } from '../src/hosts/config.js';
import { CredentialResolver, CredentialStoreError } from '../src/hosts/credentials.js';
import { computeFileSha256, executePinnedCommand } from '../src/hosts/exec-command.js';
import { evaluatePreflight, NodeQueueService } from '../src/hosts/node-queue.js';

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

interface FakeEventRow {
  attempt_id: string;
  kind: string;
  detail: Record<string, unknown>;
}

interface FakeDecisionRow {
  item_id: string;
  attempt_id: string | null;
  decision: string;
  note: string | null;
  actor: string;
  decided_at: Date;
}

class InMemoryNodeQueueDb implements QueryableDb {
  probes: FakeProbeRow[] = [];
  jobs: FakeJobRow[] = [];
  attempts: FakeAttemptRow[] = [];
  events: FakeEventRow[] = [];
  decisions: FakeDecisionRow[] = [];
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
        created_at: new Date(),
      });
      return { rows: [], rowCount: 1 };
    }

    if (sql.startsWith('SELECT * FROM node_jobs WHERE workspace_id = $1 AND id = $2')) {
      const [ws, id] = params;
      const match = this.jobs.find(j => j.workspace_id === String(ws) && j.id === String(id));
      return { rows: (match ? [match] : []) as unknown as T[], rowCount: match ? 1 : 0 };
    }

    if (sql.startsWith('UPDATE node_jobs SET state = $2, approved_by = $3, approved_at = now() WHERE id = $1')) {
      const [id, state, actor] = params;
      const job = this.jobs.find(j => j.id === String(id));
      if (job) {
        job.state = String(state);
        job.approved_by = String(actor);
        job.approved_at = new Date();
      }
      return { rows: [], rowCount: job ? 1 : 0 };
    }

    if (sql.startsWith('INSERT INTO node_decisions')) {
      const [itemId, attemptId, decision, note, actor] = params;
      this.decisions.push({
        item_id: String(itemId),
        attempt_id: attemptId ? String(attemptId) : null,
        decision: String(decision),
        note: note ? String(note) : null,
        actor: String(actor),
        decided_at: new Date(),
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
      const rows = this.jobs
        .filter(j => {
          if (j.workspace_id !== String(ws)) return false;
          if (j.state !== 'queued') return false;
          if (j.target_machine !== null && j.target_machine !== String(machineId)) return false;
          const hasUnknown = this.attempts.some(a => a.item_id === j.id && a.state === 'unknown');
          return !hasUnknown;
        })
        .sort((a, b) => a.created_at.getTime() - b.created_at.getTime() || a.id.localeCompare(b.id));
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

    if (sql === 'UPDATE node_jobs SET state = \'running\' WHERE id = $1') {
      const job = this.jobs.find(j => j.id === String(params[0]));
      if (job) job.state = 'running';
      return { rows: [], rowCount: job ? 1 : 0 };
    }

    if (sql === 'UPDATE node_jobs SET state = \'cancelled\' WHERE id = $1') {
      const job = this.jobs.find(j => j.id === String(params[0]));
      if (job) job.state = 'cancelled';
      return { rows: [], rowCount: job ? 1 : 0 };
    }

    if (sql === 'UPDATE node_jobs SET state = $2 WHERE id = $1') {
      const job = this.jobs.find(j => j.id === String(params[0]));
      if (job) job.state = String(params[1]);
      return { rows: [], rowCount: job ? 1 : 0 };
    }

    if (sql.startsWith('SELECT a.id, a.item_id, a.state, j.state AS job_state, a.deadline_at FROM node_attempts a')) {
      const [attemptId, machineId, generation] = params;
      const att = this.attempts.find(
        a => a.id === String(attemptId) && a.machine_id === String(machineId) && a.generation === Number(generation),
      );
      if (!att) return { rows: [], rowCount: 0 };
      const job = this.jobs.find(j => j.id === att.item_id);
      return {
        rows: [{
          id: att.id,
          item_id: att.item_id,
          state: att.state,
          job_state: job?.state ?? 'running',
          deadline_at: att.deadline_at,
        }] as unknown as T[],
        rowCount: 1,
      };
    }

    if (sql.startsWith('UPDATE node_attempts SET state = CASE WHEN')) {
      const [attemptId, nextDeadlineIso] = params;
      const att = this.attempts.find(a => a.id === String(attemptId));
      if (att) {
        if (['reserved', 'preparing', 'starting'].includes(att.state)) att.state = 'running';
        att.deadline_at = new Date(String(nextDeadlineIso));
      }
      return { rows: [], rowCount: att ? 1 : 0 };
    }

    if (sql.startsWith('INSERT INTO node_attempt_events')) {
      const [attemptId, detailJson] = params;
      this.events.push({
        attempt_id: String(attemptId),
        kind: 'log',
        detail: JSON.parse(String(detailJson)),
      });
      return { rows: [], rowCount: 1 };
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

    if (sql.startsWith('SELECT id FROM node_attempts WHERE item_id = $1 AND state NOT IN')) {
      const itemId = String(params[0]);
      const terminal = new Set(['succeeded', 'failed', 'cancelled', 'unknown']);
      const rows = this.attempts.filter(a => a.item_id === itemId && !terminal.has(a.state)).map(a => ({ id: a.id }));
      return { rows: rows as unknown as T[], rowCount: rows.length };
    }

    if (sql.startsWith('UPDATE node_agent_tokens SET revoked_at = COALESCE(revoked_at, now()) WHERE attempt_id = $1')) {
      this.revokedAttemptIds.push(String(params[0]));
      return { rows: [], rowCount: 1 };
    }

    if (sql.startsWith('DELETE FROM node_write_locks WHERE workspace_id = $1 AND attempt_id = $2')) {
      return { rows: [], rowCount: 0 };
    }

    throw new Error(`Unhandled query in InMemoryNodeQueueDb: ${sql}`);
  }
}

function buildTestRegistry(execPath: string, execSha: string): HostRegistry {
  return hostRegistry.parse({
    commands: [
      { id: 'word-count', handler: 'word-count' },
      {
        id: 'deploy-site',
        version: 1,
        description: 'Build and deploy static site',
        executor: {
          kind: 'exec',
          executable: execPath,
          sha256: execSha,
          interpreter: process.execPath,
        },
        effectClass: 'idempotent_with_key',
        timeoutSeconds: 60,
        environment: 'deploy-env',
        requiredCredentialRefs: ['site.ssh-key'],
        inputSchema: {
          type: 'object',
          required: ['ref'],
          additionalProperties: false,
          properties: {
            ref: { type: 'string', pattern: '^[a-zA-Z0-9._/-]{1,64}$' },
            persona: { type: 'string' },
          },
        },
      },
      {
        id: 'schedule-post',
        version: 1,
        description: 'Schedule a social post',
        executor: {
          kind: 'exec',
          executable: execPath,
          sha256: execSha,
          interpreter: process.execPath,
        },
        effectClass: 'idempotent_with_key',
        timeoutSeconds: 60,
        environment: 'social-env',
        requiredCredentialRefs: ['social.api-key'],
        inputSchema: {
          type: 'object',
          required: ['draftPath', 'networks'],
          additionalProperties: false,
          properties: {
            draftPath: { type: 'string', pattern: '^Areas/posts/[a-z0-9-]+\\.md$' },
            networks: {
              type: 'array',
              minItems: 1,
              items: { type: 'string', enum: ['x', 'instagram', 'youtube'] },
            },
            persona: { type: 'string' },
          },
        },
      },
    ],
    environmentProfiles: [
      {
        id: 'deploy-env',
        isolation: 'coordinator-only',
        tools: ['git', 'node'],
        credentialRefs: ['site.ssh-key'],
        pathPrepend: ['/usr/local/bin'],
        allowedEnv: ['NODE_ENV=production'],
      },
      {
        id: 'social-env',
        isolation: 'coordinator-only',
        tools: ['node'],
        credentialRefs: ['social.api-key'],
        allowedEnv: ['NODE_ENV=production'],
      },
    ],
    agents: [
      {
        id: 'writer-bot',
        environments: ['deploy-env', 'social-env'],
        credentialRefs: ['site.ssh-key', 'social.api-key'],
        commands: [
          'word-count',
          { id: 'deploy-site', approval: 'auto' },
          { id: 'schedule-post', approval: 'owner-required' },
        ],
      },
    ],
    machines: [
      {
        id: 'host-a',
        enabled: true,
        slots: 2,
        commands: ['word-count', 'deploy-site', 'schedule-post'],
        environments: ['deploy-env', 'social-env'],
        tools: ['git', 'node'],
        credentialRefs: ['site.ssh-key', 'social.api-key'],
        stateRoot: '/srv/node-state',
      },
    ],
  });
}

describe('Tier-3 CredentialResolver', () => {
  it('refuses world-readable credentials.json (0644)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'nodes-cred-perm-'));
    try {
      const credPath = join(dir, 'credentials.json');
      writeFileSync(credPath, JSON.stringify({}), { mode: 0o644 });
      chmodSync(credPath, 0o644);
      const resolver = new CredentialResolver({ filePath: credPath });
      assert.throws(() => resolver.loadMap(), CredentialStoreError);
      await assert.rejects(() => resolver.probe('social.api-key'), CredentialStoreError);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('probes env-file (ready vs missing) without leaking values and resolves env vars for coordinator', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'nodes-cred-env-'));
    try {
      const envPath = join(dir, 'secrets.env');
      const secretVal = 'super_secret_token_value_999';
      writeFileSync(envPath, `SOCIAL_API_KEY=${secretVal}\nEMPTY_KEY=\n`, { mode: 0o600 });
      chmodSync(envPath, 0o600);

      const credPath = join(dir, 'credentials.json');
      writeFileSync(
        credPath,
        JSON.stringify({
          'social.api-key': { kind: 'env-file', path: envPath, key: 'SOCIAL_API_KEY', injectAs: 'SOCIAL_TOKEN' },
          'missing.key': { kind: 'env-file', path: envPath, key: 'EMPTY_KEY' },
          'gh-user.bot': { kind: 'gh-cli', user: 'example-bot' },
          'site.ssh-key': { kind: 'ssh-host', host: 'deploy-target.example' },
          'mac.secret': { kind: 'keychain', service: 'example-service' },
        }),
        { mode: 0o600 },
      );
      chmodSync(credPath, 0o600);

      const resolver = new CredentialResolver({
        filePath: credPath,
        platform: 'linux',
        runner: async (file, args) => {
          if (file === 'gh' && args.includes('example-bot')) {
            return { exitCode: 0, stdout: 'gho_fake_token_12345\n', stderr: '' };
          }
          if (file === 'ssh' && args.includes('deploy-target.example')) {
            return { exitCode: 0, stdout: '', stderr: '' };
          }
          return { exitCode: 1, stdout: '', stderr: 'not found' };
        },
      });

      const probes = await resolver.probeAll([
        'social.api-key',
        'missing.key',
        'unlisted.ref',
        'gh-user.bot',
        'site.ssh-key',
        'mac.secret',
      ]);
      assert.deepEqual(probes, {
        'social.api-key': 'ready',
        'missing.key': 'missing',
        'unlisted.ref': 'missing',
        'gh-user.bot': 'ready',
        'site.ssh-key': 'ready',
        'mac.secret': 'missing',
      });
      // Ensure secret values never appear anywhere in probe output.
      assert.equal(JSON.stringify(probes).includes(secretVal), false);

      const resolved = await resolver.resolveEnv(['social.api-key', 'gh-user.bot']);
      assert.deepEqual(resolved, {
        SOCIAL_TOKEN: secretVal,
        GH_TOKEN: 'gho_fake_token_12345',
      });

      await assert.rejects(() => resolver.resolveEnv(['missing.key']), CredentialStoreError);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('Pinned exec command runner (exec-command.ts)', () => {
  it('fails in failurePhase: preflight with zero spawn when script SHA-256 does not match', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'nodes-exec-tamper-'));
    try {
      const markerPath = join(dir, 'spawned.marker');
      const scriptPath = join(dir, 'run.mjs');
      writeFileSync(
        scriptPath,
        `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(markerPath)}, 'ran'); console.log(JSON.stringify({ ok: true }));\n`,
      );
      const wrongSha = '0'.repeat(64);
      const cmd = commandDefinition.parse({
        id: 'deploy-site',
        executor: {
          kind: 'exec',
          executable: scriptPath,
          sha256: wrongSha,
          interpreter: process.execPath,
        },
      });

      const res = await executePinnedCommand({
        command: cmd,
        payload: { ref: 'main' },
      });

      assert.equal(res.outcome, 'failed');
      assert.equal(res.failurePhase, 'preflight');
      assert.match(res.reason ?? '', /digest mismatch/i);
      assert.equal(existsSync(markerPath), false, 'Tampered script must never spawn');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('succeeds with verified SHA-256, typed payload, injected credential env, and scrubs secrets from logs', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'nodes-exec-ok-'));
    try {
      const secretVal = 'secret_social_key_abc123';
      const envPath = join(dir, 'secrets.env');
      writeFileSync(envPath, `SOCIAL_API_KEY=${secretVal}\n`, { mode: 0o600 });
      chmodSync(envPath, 0o600);

      const credPath = join(dir, 'credentials.json');
      writeFileSync(
        credPath,
        JSON.stringify({
          'social.api-key': { kind: 'env-file', path: envPath, key: 'SOCIAL_API_KEY', injectAs: 'SOCIAL_API_KEY' },
        }),
        { mode: 0o600 },
      );
      chmodSync(credPath, 0o600);

      const scriptPath = join(dir, 'schedule.mjs');
      writeFileSync(
        scriptPath,
        [
          'const payload = JSON.parse(process.env.SECONDBRAIN_COMMAND_PAYLOAD || "{}");',
          'const hasKey = process.env.SOCIAL_API_KEY === "secret_social_key_abc123";',
          'console.error("leaked=" + process.env.SOCIAL_API_KEY);',
          'console.log(JSON.stringify({ scheduled: payload.draftPath, networks: payload.networks, hasKey }));',
          '',
        ].join('\n'),
      );
      const sha = computeFileSha256(scriptPath);
      const reg = buildTestRegistry(scriptPath, sha);
      const cmd = reg.commands.find(c => c.id === 'schedule-post')!;
      const profile = reg.environmentProfiles!.find(p => p.id === 'social-env')!;
      const resolver = new CredentialResolver({ filePath: credPath });

      // Invalid payload fails in preflight without spawning.
      const badPayloadRes = await executePinnedCommand({
        command: cmd,
        payload: { draftPath: '../escape.md', networks: ['x'] },
        profile,
        credentials: resolver,
      });
      assert.equal(badPayloadRes.outcome, 'failed');
      assert.equal(badPayloadRes.failurePhase, 'preflight');

      // Valid payload runs, verifies journal begin before spawn, and scrubs secret from logs.
      const journalEvents: string[] = [];
      const okRes = await executePinnedCommand({
        command: cmd,
        payload: { draftPath: 'Areas/posts/launch-update.md', networks: ['x', 'instagram'] },
        profile,
        credentials: resolver,
        fence: { attempt: 'att_1', generation: 1 },
        journal: {
          begin: (fence) => journalEvents.push(`begin:${fence.attempt}:${fence.generation}`),
        },
      });
      assert.equal(okRes.outcome, 'succeeded');
      assert.equal(okRes.failurePhase, null);
      assert.deepEqual(journalEvents, ['begin:att_1:1']);
      assert.deepEqual(okRes.result, {
        scheduled: 'Areas/posts/launch-update.md',
        networks: ['x', 'instagram'],
        hasKey: true,
      });
      assert.equal(okRes.logs.join('\n').includes(secretVal), false, 'Secret must be scrubbed from logs');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('transitions to unknown when onStart fails after spawn', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'nodes-exec-unknown-'));
    try {
      const scriptPath = join(dir, 'slow.mjs');
      writeFileSync(scriptPath, 'setTimeout(() => console.log("{}"), 5000);\n');
      const sha = computeFileSha256(scriptPath);
      const cmd = commandDefinition.parse({
        id: 'deploy-site',
        executor: {
          kind: 'exec',
          executable: scriptPath,
          sha256: sha,
          interpreter: process.execPath,
        },
      });

      const res = await executePinnedCommand({
        command: cmd,
        payload: { ref: 'main' },
        onStart: async () => {
          throw new Error('gateway unreachable');
        },
      });
      assert.equal(res.outcome, 'unknown');
      assert.equal(res.failurePhase, 'unknown');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('Live preflight(), approval gates, and unknown blocking in NodeQueueService', () => {
  it('preflight returns ok:false naming exact missing credentialRef and ok:true when ready', () => {
    const reg = buildTestRegistry('/usr/local/bin/schedule.mjs', 'a'.repeat(64));

    const missingResult = evaluatePreflight(
      reg,
      {
        'host-a': {
          machineId: 'host-a',
          registryRevision: 'r1',
          tools: { git: 'ok', node: 'ok' },
          credentials: { 'site.ssh-key': 'ready', 'social.api-key': 'missing' },
          probedAt: new Date().toISOString(),
        },
      },
      { persona: 'writer-bot', type: 'command', subtype: 'schedule-post' },
    );

    assert.equal(missingResult.ok, false);
    assert.deepEqual(missingResult.eligibleHosts, []);
    assert.equal(missingResult.approvalMode, 'owner-required');
    assert.ok(
      missingResult.blockers.some(
        b => b.scope === 'probe' && b.machineId === 'host-a' && b.credentialRef === 'social.api-key',
      ),
      'Preflight blocker must name exact missing credentialRef social.api-key',
    );

    const readyResult = evaluatePreflight(
      reg,
      {
        'host-a': {
          machineId: 'host-a',
          registryRevision: 'r1',
          tools: { git: 'ok', node: 'ok' },
          credentials: { 'site.ssh-key': 'ready', 'social.api-key': 'ready' },
          probedAt: new Date().toISOString(),
        },
      },
      { persona: 'writer-bot', type: 'command', subtype: 'schedule-post' },
    );

    assert.equal(readyResult.ok, true);
    assert.deepEqual(readyResult.eligibleHosts, ['host-a']);
    assert.deepEqual(readyResult.blockers, []);
  });

  it('keeps ordered persona blockers in preflight and refuses enqueue at the first denial', async () => {
    const db = new InMemoryNodeQueueDb();
    const queue = new NodeQueueService(db);
    const registry = buildTestRegistry('/usr/local/bin/schedule.mjs', 'a'.repeat(64));
    registry.agents = [{ id: 'writer-bot', commands: [], environments: [], credentialRefs: [], repos: [] }];

    const probes = {
      'host-a': {
        machineId: 'host-a',
        registryRevision: 'r1',
        tools: { node: 'ok' as const },
        credentials: { 'social.api-key': 'ready' as const },
        probedAt: new Date().toISOString(),
      },
    };
    const result = evaluatePreflight(
      registry,
      probes,
      { persona: 'writer-bot', type: 'command', subtype: 'schedule-post', repo: 'example' },
    );
    assert.equal(result.ok, false);
    assert.deepEqual(result.eligibleHosts, ['host-a']);
    assert.deepEqual(result.blockers.map(blocker => blocker.code), [
      'command_not_granted', 'environment_not_granted', 'credential_not_granted', 'repo_not_granted',
    ]);

    await assert.rejects(
      queue.enqueueItem(
        { kind: 'agent', id: 'writer-bot', hostId: 'host-a' },
        {
          type: 'command',
          subtype: 'schedule-post',
          requirements: { repo: 'example' },
          idempotencyKey: 'post-denied',
          payload: { draftPath: 'Areas/posts/hello.md', networks: ['x'] },
        },
        registry,
      ),
      { message: result.blockers[0]!.detail, status: 403 },
    );
    assert.equal(db.jobs.length, 0);
  });

  it('enforces owner-required approval gate and credential probes before pollNext can claim', async () => {
    const db = new InMemoryNodeQueueDb();
    const queue = new NodeQueueService(db);
    const reg = buildTestRegistry('/usr/local/bin/schedule.mjs', 'a'.repeat(64));

    const created = await queue.enqueueItem(
      { kind: 'agent', id: 'writer-bot', hostId: 'host-a' },
      {
        type: 'command',
        subtype: 'schedule-post',
        idempotencyKey: 'post-1',
        payload: { draftPath: 'Areas/posts/hello.md', networks: ['x'] },
      },
      reg,
    );
    assert.equal(created.state, 'awaiting_approval');
    assert.equal(created.approvalMode, 'owner-required');

    // Even with ready probes, awaiting_approval must NOT be claimed on pollNext.
    const pollBeforeApprove = await queue.pollNext('host-a', reg, {
      tools: { git: 'ok', node: 'ok' },
      credentials: { 'site.ssh-key': 'ready', 'social.api-key': 'ready' },
    });
    assert.equal(pollBeforeApprove, null);

    // Owner approves -> job transitions to queued.
    const decision = await queue.recordDecision(created.id, 'approved', 'owner', 'Looks good');
    assert.equal(decision.state, 'queued');
    assert.equal(db.decisions.length, 1);

    // If probe now reports social.api-key missing, pollNext still skips the job!
    const pollWithMissingCred = await queue.pollNext('host-a', reg, {
      tools: { git: 'ok', node: 'ok' },
      credentials: { 'site.ssh-key': 'ready', 'social.api-key': 'missing' },
    });
    assert.equal(pollWithMissingCred, null);

    // Once probe reports social.api-key ready, pollNext claims the job.
    const claimed = await queue.pollNext('host-a', reg, {
      tools: { git: 'ok', node: 'ok' },
      credentials: { 'site.ssh-key': 'ready', 'social.api-key': 'ready' },
    });
    assert.ok(claimed);
    assert.equal(claimed.id, created.id);
    assert.equal(claimed.lease.generation, 1);
  });

  it('transitions job to reconciling on unknown outcome, revokes tokens, and blocks any second claim', async () => {
    const db = new InMemoryNodeQueueDb();
    const queue = new NodeQueueService(db);
    const reg = buildTestRegistry('/usr/local/bin/deploy.mjs', 'b'.repeat(64));

    const created = await queue.enqueueItem(
      { kind: 'agent', id: 'writer-bot', hostId: 'host-a' },
      {
        type: 'command',
        subtype: 'deploy-site',
        idempotencyKey: 'deploy-1',
        payload: { ref: 'main' },
      },
      reg,
    );
    assert.equal(created.state, 'queued');

    const claimed = await queue.pollNext('host-a', reg, {
      tools: { git: 'ok', node: 'ok' },
      credentials: { 'site.ssh-key': 'ready' },
    });
    assert.ok(claimed);

    // Heartbeat extends lease and stores redacted logs.
    const hb = await queue.heartbeat(claimed.lease.attemptId, 'host-a', claimed.lease.generation, [
      'Bearer hca_secretToken1234567890',
    ]);
    assert.equal(hb.state, 'ok');
    assert.equal(JSON.stringify(db.events).includes('hca_secretToken1234567890'), false);

    // Finish with unknown -> job becomes reconciling and attempt tokens are revoked.
    const finished = await queue.finish(
      claimed.lease.attemptId,
      'host-a',
      claimed.lease.generation,
      'unknown',
      { reason: 'Lost start receipt after spawn' },
      'unknown',
    );
    assert.equal(finished.state, 'unknown');
    assert.equal(finished.jobState, 'reconciling');
    assert.deepEqual(db.revokedAttemptIds, [claimed.lease.attemptId]);

    // Even if job were mistakenly set back to queued, the unknown attempt MUST block any second claim.
    db.jobs[0]!.state = 'queued';
    const secondClaim = await queue.pollNext('host-a', reg, {
      tools: { git: 'ok', node: 'ok' },
      credentials: { 'site.ssh-key': 'ready' },
    });
    assert.equal(secondClaim, null);
  });

  it('parses pinned exec command, environment profile, and machine credentialRefs from YAML', () => {
    const root = mkdtempSync(join(tmpdir(), 'nodes-exec-yaml-'));
    try {
      const cfg = join(root, '.agents', 'org', 'config');
      for (const dir of ['commands', 'machines', 'environments']) {
        mkdirSync(join(cfg, dir), { recursive: true });
      }
      writeFileSync(
        join(cfg, 'environments', 'deploy-env.yaml'),
        [
          'id: deploy-env',
          'isolation: coordinator-only',
          'tools: [git, node]',
          'credentialRefs: [site.ssh-key]',
          'pathPrepend: [/usr/local/bin]',
          'allowedEnv: [NODE_ENV=production]',
          '',
        ].join('\n'),
      );
      writeFileSync(
        join(cfg, 'commands', 'deploy-site.yaml'),
        [
          'id: deploy-site',
          'version: 1',
          'description: Deploy static site',
          'executor:',
          '  kind: exec',
          '  executable: /usr/local/bin/deploy.sh',
          `  sha256: ${'c'.repeat(64)}`,
          '  interpreter: /bin/bash',
          'effectClass: idempotent_with_key',
          'timeoutSeconds: 300',
          'environment: deploy-env',
          'requiredCredentialRefs: [site.ssh-key]',
          '',
        ].join('\n'),
      );
      writeFileSync(
        join(cfg, 'machines', 'host-a.yaml'),
        [
          'id: host-a',
          'enabled: true',
          'slots: 2',
          'commands: [deploy-site]',
          'environments: [deploy-env]',
          'tools: [git, node]',
          'credentialRefs: [site.ssh-key]',
          'stateRoot: /srv/node-state',
          '',
        ].join('\n'),
      );

      const reg = readHostRegistry(root);
      assert.equal(reg.commands.length, 1);
      assert.equal(reg.commands[0]!.executor?.kind, 'exec');
      assert.equal(reg.environmentProfiles?.[0]?.isolation, 'coordinator-only');
      assert.deepEqual(reg.machines[0]?.credentialRefs, ['site.ssh-key']);
      assert.equal(reg.machines[0]?.stateRoot, '/srv/node-state');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
