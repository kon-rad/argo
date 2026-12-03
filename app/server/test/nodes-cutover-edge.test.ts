import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  hostRegistry,
  type CredentialProbeStatus,
  type HostRegistry,
  type ToolProbeStatus,
} from '@secondbrain/contracts/hosts';
import type { QueryableDb, QueryResultLike } from '../src/auth/principal.js';
import { NodeQueueService } from '../src/hosts/node-queue.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const EXOC_BIN = resolve(__dirname, '../../bin/exoc');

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

class InMemoryEdgeQueueDb implements QueryableDb {
  probes: FakeProbeRow[] = [];
  jobs: FakeJobRow[] = [];
  attempts: FakeAttemptRow[] = [];
  decisions: Record<string, unknown>[] = [];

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
      const row: FakeJobRow = {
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
      };
      this.jobs.push(row);
      return { rows: [] as T[], rowCount: 1 };
    }

    if (sql.startsWith('SELECT * FROM node_jobs WHERE workspace_id = $1 AND id = $2 FOR UPDATE')) {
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
      return { rows: [] as T[], rowCount: job ? 1 : 0 };
    }

    if (sql.startsWith('INSERT INTO node_decisions')) {
      const [itemId, attemptId, decision, note, actor] = params;
      this.decisions.push({ itemId, attemptId, decision, note, actor });
      return { rows: [] as T[], rowCount: 1 };
    }

    if (sql.startsWith('SELECT count(*)::int AS count FROM node_attempts')) {
      const [ws, machineId] = params;
      const active = this.attempts.filter(
        a =>
          a.workspace_id === String(ws) &&
          a.machine_id === String(machineId) &&
          ['reserved', 'preparing', 'starting', 'running', 'unknown'].includes(a.state),
      ).length;
      return { rows: [{ count: active }] as unknown as T[], rowCount: 1 };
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
      const [itemId] = params;
      const maxGen = this.attempts
        .filter(a => a.item_id === String(itemId))
        .reduce((acc, a) => Math.max(acc, a.generation), 0);
      return { rows: [{ next_gen: maxGen + 1 }] as unknown as T[], rowCount: 1 };
    }

    if (sql.startsWith('INSERT INTO node_attempts')) {
      const [id, itemId, ws, machineId, gen, rev, deadline] = params;
      this.attempts.push({
        id: String(id),
        item_id: String(itemId),
        workspace_id: String(ws),
        machine_id: String(machineId),
        generation: Number(gen),
        registry_revision: String(rev),
        state: 'reserved',
        deadline_at: new Date(String(deadline)),
        started_at: new Date(),
      });
      return { rows: [] as T[], rowCount: 1 };
    }

    if (sql.startsWith('UPDATE node_jobs SET state = \'running\' WHERE id = $1')) {
      const [id] = params;
      const job = this.jobs.find(j => j.id === String(id));
      if (job) job.state = 'running';
      return { rows: [] as T[], rowCount: job ? 1 : 0 };
    }

    throw new Error(`Unhandled SQL in InMemoryEdgeQueueDb: ${sql}`);
  }
}

function makeEdgeRegistry(machineMaxPayloadBytes?: number): HostRegistry {
  return hostRegistry.parse({
    commands: [
      { id: 'count-words', handler: 'word-count', effectClass: 'read_only' },
    ],
    machines: [
      {
        id: 'edge-01',
        enabled: true,
        slots: 2,
        commands: ['count-words'],
        ...(machineMaxPayloadBytes !== undefined ? { maxPayloadBytes: machineMaxPayloadBytes } : {}),
      },
    ],
    agents: [
      {
        id: 'edge-bot',
        commands: [{ id: 'count-words', approval: 'owner-required' }],
      },
    ],
  });
}

describe('ESP32 edge maxPayloadBytes, long-poll waitMs, and exoc CLI cutover', () => {
  it('pollNext skips jobs exceeding maxPayloadBytes and claims smaller fitting jobs', async () => {
    const db = new InMemoryEdgeQueueDb();
    const queue = new NodeQueueService(db, 'edge-ws-size');
    const registry = makeEdgeRegistry(128);

    const bigText = 'x'.repeat(200);
    const bigJob = await queue.enqueueItem(
      { kind: 'owner', id: 'owner' },
      {
        type: 'command',
        subtype: 'count-words',
        idempotencyKey: 'edge-big-1',
        payload: { text: bigText },
      },
      registry,
    );

    const smallJob = await queue.enqueueItem(
      { kind: 'owner', id: 'owner' },
      {
        type: 'command',
        subtype: 'count-words',
        idempotencyKey: 'edge-small-1',
        payload: { text: 'hello' },
      },
      registry,
    );

    // Effective limit = min(machine.maxPayloadBytes=128, request.maxPayloadBytes=64) = 64 bytes.
    const claimed = await queue.pollNext('edge-01', registry, { maxPayloadBytes: 64 });
    assert.ok(claimed, 'expected the small job to be claimed');
    assert.equal(claimed.id, smallJob.id);
    assert.deepEqual(claimed.payload, { text: 'hello' });

    // Oversized job remains queued and is skipped on a second poll with maxPayloadBytes: 64.
    const second = await queue.pollNext('edge-01', registry, { maxPayloadBytes: 64 });
    assert.equal(second, null);
    assert.equal(db.jobs.find(j => j.id === bigJob.id)?.state, 'queued');
  });

  it('pollWithWait wakes up in < 300ms on concurrent enqueueItem and returns null cleanly on timeout', async () => {
    const db = new InMemoryEdgeQueueDb();
    const queue = new NodeQueueService(db, 'edge-ws-wait');
    const registry = makeEdgeRegistry();

    // 1. Timeout case: no job arrives within 100ms -> returns null cleanly.
    const t0 = Date.now();
    const empty = await queue.pollWithWait('edge-01', registry, { waitMs: 100 });
    const emptyElapsed = Date.now() - t0;
    assert.equal(empty, null);
    assert.ok(emptyElapsed >= 80, `expected waitMs timeout to elapse (~100ms), got ${emptyElapsed}ms`);

    // 2. Wakeup case: enqueueItem fires 30ms after pollWithWait starts -> wakes up well under 300ms.
    const t1 = Date.now();
    const pollPromise = queue.pollWithWait('edge-01', registry, { waitMs: 2000, maxPayloadBytes: 512 });

    await new Promise(resolve => setTimeout(resolve, 30));
    const enqueued = await queue.enqueueItem(
      { kind: 'owner', id: 'owner' },
      {
        type: 'command',
        subtype: 'count-words',
        idempotencyKey: 'edge-wake-1',
        payload: { text: 'ping' },
      },
      registry,
    );

    const woken = await pollPromise;
    const wakeElapsed = Date.now() - t1;
    assert.ok(woken, 'expected pollWithWait to wake up and claim the newly enqueued item');
    assert.equal(woken.id, enqueued.id);
    assert.ok(wakeElapsed < 300, `expected pollWithWait to wake in < 300ms, took ${wakeElapsed}ms`);

    // 3. Approval wakeup case: recordDecision transitions awaiting_approval -> queued and wakes poller.
    const gated = await queue.enqueueItem(
      { kind: 'agent', id: 'edge-bot' },
      {
        type: 'command',
        subtype: 'count-words',
        idempotencyKey: 'edge-approve-wake-1',
        payload: { text: 'approved' },
      },
      registry,
    );
    assert.equal(gated.state, 'awaiting_approval');

    const t2 = Date.now();
    const approvePoll = queue.pollWithWait('edge-01', registry, { waitMs: 2000 });
    await new Promise(resolve => setTimeout(resolve, 25));
    await queue.recordDecision(gated.id, 'approved', 'owner');
    const approvedClaim = await approvePoll;
    const approveElapsed = Date.now() - t2;
    assert.ok(approvedClaim, 'expected pollWithWait to wake up after recordDecision approval');
    assert.equal(approvedClaim.id, gated.id);
    assert.ok(approveElapsed < 300, `expected approval wakeup in < 300ms, took ${approveElapsed}ms`);

    // 4. AbortSignal cancels long-poll immediately.
    const ac = new AbortController();
    const t3 = Date.now();
    const abortPoll = queue.pollWithWait('edge-01', registry, { waitMs: 5000, signal: ac.signal });
    setTimeout(() => ac.abort(), 20);
    const aborted = await abortPoll;
    const abortElapsed = Date.now() - t3;
    assert.equal(aborted, null);
    assert.ok(abortElapsed < 300, `expected aborted poll to return promptly, took ${abortElapsed}ms`);
  });

  it('exoc --help exits 0 and documents standardized node, board, org, memory, and usage commands', () => {
    const out = execFileSync(EXOC_BIN, ['--help'], { encoding: 'utf8' });
    assert.match(out, /exoc node\b/);
    assert.match(out, /exoc board\b/);
    assert.match(out, /exoc org\b/);
    assert.match(out, /exoc memory\b/);
    assert.match(out, /exoc usage\b/);
  });
});
