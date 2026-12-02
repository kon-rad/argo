import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { revokeAttemptTokens, revokeHostTokens } from '../auth/principal.js';
import { requireInput } from './artifacts.js';
import { discover, permitted, type AgentCaller } from './agent-authority.js';
import { commandRevision, registrySnapshot } from './revisions.js';
import type { Pool, PoolClient } from 'pg';
import {
  agentCommandIds, commandExecutorOf, commandLease, commandRequest, commandResult, launchReceipt,
  type CommandLease, type CommandResult, type HostRegistry,
} from '@secondbrain/contracts/hosts';

export class HostServiceError extends Error {
  constructor(public readonly status: number, message: string) { super(message); }
}

const digest = (secret: string) => createHash('sha256').update(secret).digest('hex');

// Unambiguous alphabet (no 0/O, 1/I/L); 8 symbols is 40 bits, and a code lives 10 minutes and is approved only by a signed-in owner.
const codeAlphabet = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
export const pairTtlSeconds = 600;
export const pairIntervalSeconds = 3;
export function normalizeUserCode(code: string) { return code.toUpperCase().replace(/[^A-Z0-9]/g, ''); }
function newUserCode() {
  let raw = '';
  while (raw.length < 8) for (const byte of randomBytes(16)) if (byte < 248 && raw.length < 8) raw += codeAlphabet[byte % 31];
  return raw.slice(0, 4) + '-' + raw.slice(4);
}

const policyDenial = 'Host no longer qualifies for the reserved command';

export async function transact<T>(pool: Pool, client: PoolClient | undefined, action: (db: PoolClient) => Promise<T>): Promise<T> {
  if (client) return action(client);
  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    const result = await action(db);
    await db.query('COMMIT');
    return result;
  } catch (error) {
    await db.query('ROLLBACK');
    throw error;
  } finally { db.release(); }
}

export async function revokeHost(pool: Pool, machine: string, client?: PoolClient): Promise<void> {
  await transact(pool, client, async db => {
    await db.query('LOCK TABLE hc_enroll IN SHARE ROW EXCLUSIVE MODE');
    await db.query('DELETE FROM hc_enroll WHERE machine=$1', [machine]);
    await db.query('DELETE FROM hc_pair WHERE machine=$1', [machine]);
    await db.query('DELETE FROM hc_tokens WHERE machine=$1', [machine]);
    await revokeHostTokens(db, machine);
  });
}

// Expired attempts are retained for fenced evidence. No transition puts them
// back on the queue, even when a worker disappeared before its start receipt.
async function expireAttempts(db: Pool | PoolClient, by: 'id' | 'machine', value: string, caller: string | null = null) {
  await db.query(`UPDATE hc_requests SET state='unknown',reconciled_at=coalesce(reconciled_at,now()),
    result=jsonb_build_object('attempt',attempt_id,'generation',generation,'outcome','unknown',
      'reason','Execution deadline passed without an acknowledged result')
    WHERE ${by}=$1 AND ($2::text IS NULL OR caller_id=$2) AND state IN ('reserved','running') AND deadline_at<=now()`, [value,caller]);
}

export async function hostCommandStatus(db: Pool | PoolClient, id: string, caller: string | null = 'owner') {
  await expireAttempts(db, 'id', id, caller);
  const { rows } = await db.query(`SELECT id,command,machine,state,pid,generation,result,attempt_id AS attempt,
    command_revision AS "commandRevision",registry_revision AS "registryRevision",reconciled_at AS "uncertainSince"
    FROM hc_requests WHERE id=$1 AND ($2::text IS NULL OR caller_id=$2)`, [id, caller]);
  if (!rows[0]) throw new HostServiceError(404, 'Command run not found');
  return rows[0];
}

export class HostService {
  constructor(
    private readonly pool: Pool,
    private readonly registry: HostRegistry,
    private readonly client?: PoolClient,
  ) {}

  get policy() { return this.registry; }

  private get db() { return this.client ?? this.pool; }

  private eligibleCommands(machine: HostRegistry['machines'][number]) {
    return this.registry.commands.filter(command =>
      machine.commands.includes(command.id) &&
      (command.minRamGiB === undefined || (machine.ramGiB ?? 0) >= command.minRamGiB),
    ).map(command => command.id);
  }

  private enabled(machine: string) {
    const record = this.registry.machines.find(entry => entry.id === machine && entry.enabled);
    if (!record) throw new HostServiceError(403, 'Machine is disabled or unknown');
    return record;
  }

  async checkTransferPermission(machine: string, attempt: string, generation: number) {
    const commands = this.eligibleCommands(this.enabled(machine));
    const grants = Object.fromEntries((this.registry.agents ?? []).map(agent => [agent.id, agentCommandIds(agent)]));
    const result = await this.db.query(`SELECT 1 FROM hc_requests r
      WHERE r.attempt_id=$1 AND r.generation=$2 AND r.machine=$3 AND r.command=ANY($4::text[])
        AND r.state='reserved' AND (r.grant_id IS NULL OR EXISTS
          (SELECT 1 FROM hc_live_agent_grants g WHERE g.id=r.grant_id AND ($5::jsonb->g.agent) ? r.command FOR SHARE))`,
      [attempt, generation, machine, commands, JSON.stringify(grants)]);
    if (!result.rowCount) throw new HostServiceError(404, 'Input unavailable for this lease');
  }

  async issueCode(machine: string): Promise<{code: string}> {
    this.enabled(machine);
    return transact(this.pool, this.client, async db => {
      await db.query('LOCK TABLE hc_enroll IN SHARE ROW EXCLUSIVE MODE');
      const enrolled = await db.query('SELECT 1 FROM hc_tokens WHERE machine=$1', [machine]);
      if (enrolled.rowCount) throw new HostServiceError(409, 'Revoke the existing host token before enrolling again');
      const code = randomBytes(24).toString('base64url');
      await db.query(`INSERT INTO hc_enroll(code_hash,machine,expires_at) VALUES ($1,$2,now()+interval '10 minutes')
        ON CONFLICT(machine) DO UPDATE SET code_hash=EXCLUDED.code_hash,expires_at=EXCLUDED.expires_at`, [digest(code), machine]);
      return { code };
    });
  }

  revoke(machine: string) {
    return revokeHost(this.pool, machine, this.client);
  }

  status(id: string) {
    return hostCommandStatus(this.db, id);
  }

  async enroll(code: string): Promise<{machine: string; token: string}> {
    return transact(this.pool, this.client, async db => {
      const { rows } = await db.query<{machine: string}>(
        'DELETE FROM hc_enroll WHERE code_hash=$1 AND expires_at>now() RETURNING machine', [digest(code)]);
      if (!rows[0]) throw new HostServiceError(401, 'Invalid or expired enrollment code');
      const machine = this.enabled(rows[0].machine).id;
      const token = randomBytes(32).toString('base64url');
      await db.query('INSERT INTO hc_tokens(token_hash,machine) VALUES ($1,$2)', [digest(token), machine]);
      return { machine, token };
    });
  }

  /** Host side, unauthenticated. Replaces any earlier pending pairing for the machine; the owner compares the code on both screens. */
  async pairStart(machine: string) {
    this.enabled(machine);
    return transact(this.pool, this.client, async db => {
      await db.query('LOCK TABLE hc_enroll IN SHARE ROW EXCLUSIVE MODE');
      if ((await db.query('SELECT 1 FROM hc_tokens WHERE machine=$1', [machine])).rowCount) {
        throw new HostServiceError(409, 'Revoke the existing host token before pairing again');
      }
      const deviceCode = randomBytes(32).toString('base64url');
      const userCode = newUserCode();
      await db.query(`INSERT INTO hc_pair(device_hash,user_hash,machine,expires_at) VALUES ($1,$2,$3,now()+make_interval(secs => $4))
        ON CONFLICT(machine) DO UPDATE SET device_hash=EXCLUDED.device_hash,user_hash=EXCLUDED.user_hash,
          expires_at=EXCLUDED.expires_at,approved_at=NULL`,
        [digest(deviceCode), digest(normalizeUserCode(userCode)), machine, pairTtlSeconds]);
      return { deviceCode, userCode, expiresIn: pairTtlSeconds, interval: pairIntervalSeconds };
    });
  }

  /** Owner side: what the code is asking for, so the owner sees the machine before approving. */
  async pairLookup(userCode: string): Promise<{machine: string; approved: boolean}> {
    const { rows } = await this.db.query<{machine: string; approved: boolean}>(
      'SELECT machine,approved_at IS NOT NULL AS approved FROM hc_pair WHERE user_hash=$1 AND expires_at>now()', [digest(normalizeUserCode(userCode))]);
    if (!rows[0]) throw new HostServiceError(404, 'Unknown or expired pairing code');
    this.enabled(rows[0].machine);
    return rows[0];
  }

  async pairApprove(userCode: string): Promise<{machine: string}> {
    const { rows } = await this.db.query<{machine: string}>(
      'UPDATE hc_pair SET approved_at=coalesce(approved_at,now()) WHERE user_hash=$1 AND expires_at>now() RETURNING machine', [digest(normalizeUserCode(userCode))]);
    if (!rows[0]) throw new HostServiceError(404, 'Unknown or expired pairing code');
    this.enabled(rows[0].machine);
    return { machine: rows[0].machine };
  }

  /** Host side. The credential is minted and handed over once, on the first poll after approval. */
  async pairPoll(deviceCode: string): Promise<{status: 'pending'} | {status: 'approved'; machine: string; token: string}> {
    return transact(this.pool, this.client, async db => {
      await db.query('LOCK TABLE hc_enroll IN SHARE ROW EXCLUSIVE MODE');
      const { rows } = await db.query<{machine: string; expired: boolean; approved: boolean}>(
        `SELECT machine,expires_at<=now() AS expired,approved_at IS NOT NULL AS approved FROM hc_pair WHERE device_hash=$1 FOR UPDATE`, [digest(deviceCode)]);
      const row = rows[0];
      if (!row) throw new HostServiceError(410, 'Pairing code expired or already used');
      if (row.expired) {
        await db.query('DELETE FROM hc_pair WHERE device_hash=$1', [digest(deviceCode)]);
        throw new HostServiceError(410, 'Pairing code expired or already used');
      }
      if (!row.approved) return { status: 'pending' as const };
      const machine = this.enabled(row.machine).id;
      await db.query('DELETE FROM hc_pair WHERE device_hash=$1', [digest(deviceCode)]);
      if ((await db.query('SELECT 1 FROM hc_tokens WHERE machine=$1', [machine])).rowCount) {
        throw new HostServiceError(409, 'Revoke the existing host token before pairing again');
      }
      const token = randomBytes(32).toString('base64url');
      await db.query('INSERT INTO hc_tokens(token_hash,machine) VALUES ($1,$2)', [digest(token), machine]);
      return { status: 'approved' as const, machine, token };
    });
  }

  async authenticate(token: string): Promise<string> {
    const hash = digest(token);
    try {
      const cred = await this.db.query<{ machine_id: string }>(
        'SELECT machine_id FROM node_credentials WHERE token_hash=$1 AND revoked_at IS NULL FOR SHARE',
        [hash],
      );
      if (cred.rows[0]) return cred.rows[0].machine_id;
    } catch (err) {
      if ((err as { code?: string })?.code !== '42P01') throw err;
    }
    const { rows } = await this.db.query<{machine: string}>(
      'SELECT machine FROM hc_tokens WHERE token_hash=$1 FOR SHARE', [hash]);
    if (!rows[0]) throw new HostServiceError(401, 'Invalid host token');
    return rows[0].machine;
  }

  async submit(input: unknown, caller = 'owner', who?: AgentCaller): Promise<{id: string}> {
    const request = commandRequest.safeParse(input);
    if (!request.success) throw new HostServiceError(400, 'Invalid command request');
    const { command, requestKey, text, input: file } = request.data;
    if (who && (!permitted(this.registry, who.agent, command) || who.caller !== caller ||
      !(await this.db.query('SELECT 1 FROM hc_live_agent_grants WHERE id=$1 AND agent=$2 AND ticket=$3 AND run_id=$4 FOR SHARE',
        [who.grantId,who.agent,who.ticket,who.runId])).rowCount))
      throw new HostServiceError(403, 'Command unavailable for this ticket');
    const params = [requestKey, command, text ?? '', file ? JSON.stringify(file) : null, caller];
    const existing = async () => {
      const { rows } = await this.db.query<{id: string; matches: boolean}>(`
        SELECT id,(command=$2 AND body_text=$3 AND input_ref IS NOT DISTINCT FROM $4::jsonb) AS matches
        FROM hc_requests WHERE request_key=$1 AND caller_id=$5`, params);
      if (!rows[0]) return null;
      if (!rows[0].matches) throw new HostServiceError(409, 'Request key has a different payload');
      return { id: rows[0].id };
    };
    const replay = await existing();
    if (replay) return replay;
    const definition = this.registry.commands.find(entry => entry.id === command);
    if (!definition) throw new HostServiceError(400, 'Command is not registered');
    const executor = commandExecutorOf(definition);
    if (executor.kind !== 'builtin') throw new HostServiceError(400, 'Pinned exec commands must be enqueued via /api/nodes/items');
    if (who) {
      const config = (await discover(this.db, this.registry, who)).find(entry=>entry.id===command);
      if (config?.hosts.length===1 && config.hosts[0]!.slots===1) {
        const bound = await this.db.query('SELECT 1 FROM hc_ticket_hosts WHERE card_run_id=$1 AND machine=$2',
          [who.runId,config.hosts[0]!.id]);
        if (bound.rowCount) throw new HostServiceError(409, 'This ticket occupies the only eligible command slot');
      }
    }
    if (file) await requireInput(this.db, file, caller);
    const { rows } = await this.db.query<{id: string}>(`
      INSERT INTO hc_requests(request_key,command,body_text,input_ref,caller_id,id,handler,command_revision,registry_revision,grant_id,parent_ticket,parent_run_id,requester,state)
      VALUES($1,$2,$3,$4::jsonb,$5,$6,$7,$8,$9,$10,$11,$12,$13,'queued') ON CONFLICT(caller_id,request_key) DO NOTHING RETURNING id`,
    [...params, randomUUID(), executor.handler, commandRevision(definition), registrySnapshot(this.registry).revision,who?.grantId??null,who?.ticket??null,who?.runId??null,who?.agent??caller]);
    return rows[0] ?? (await existing())!;
  }

  async poll(machine: string, protocol: 1 | 2 = 1): Promise<CommandLease | null> {
    const host = this.enabled(machine);
    await this.db.query('UPDATE hc_tokens SET last_seen_at=now() WHERE machine=$1',[machine]);
    const commands = this.eligibleCommands(host);
    if (!commands.length) return null;
    return transact(this.pool, this.client, async db => {
      // Serialise capacity checks for the same machine. Different machines can claim concurrently.
      await db.query('SELECT pg_advisory_xact_lock(hashtext($1),hashtext($2))', ['hc_requests', machine]);
      await expireAttempts(db, 'machine', machine);
      const grants = JSON.stringify(Object.fromEntries((this.registry.agents ?? []).map(a => [a.id, agentCommandIds(a)])));
      // Denied requests are skipped before any inputs or lease can reach the worker.
      const liveGrant = `EXISTS (SELECT 1 FROM hc_live_agent_grants g WHERE g.id=r.grant_id
        AND ($3::jsonb->g.agent) ? r.command)`;
      await db.query(`UPDATE hc_requests r SET state='failed',finished_at=now(),
          failure_before_claim='Caller permission expired before claim'
        WHERE r.state='queued' AND r.grant_id IS NOT NULL AND NOT EXISTS
          (SELECT 1 FROM hc_live_agent_grants g WHERE g.id=r.grant_id AND ($1::jsonb->g.agent) ? r.command)`,[grants]);
      const active = await db.query<{count: number}>(
        `SELECT (SELECT count(*)::int FROM hc_requests WHERE machine=$1 AND state IN ('reserved','running')) +
        (SELECT count(*)::int FROM hc_ticket_hosts h JOIN card_runs r ON h.card_run_id=r.id WHERE h.machine=$1
         AND r.finished_at IS NULL AND r.lease_until>now()) AS count`, [machine]);
      if (active.rows[0]!.count >= host.slots) return null;
      const { rows } = await db.query(`
        WITH candidate AS (
          SELECT r.id FROM hc_requests r WHERE r.state='queued' AND r.command=ANY($2::text[])
            AND (r.grant_id IS NULL OR ${liveGrant})
          ORDER BY created_at,id LIMIT 1 FOR UPDATE SKIP LOCKED
        ) UPDATE hc_requests r SET state='reserved', machine=$1,
          attempt_id=CASE WHEN $4 THEN $5 ELSE r.id END,
          deadline_at=CASE WHEN $4 THEN now()+interval '5 minutes' END FROM candidate WHERE r.id=candidate.id
        RETURNING r.id,r.attempt_id AS attempt,r.deadline_at,r.command_revision,r.registry_revision,r.generation,r.command,r.handler,r.body_text AS text,r.input_ref AS input`,
      [machine, commands, grants, protocol === 2, randomUUID()]);
      if (!rows.length) return null;
      const { id, deadline_at, command_revision, registry_revision, ...lease } = rows[0];
      if (lease.input) delete lease.text;
      else delete lease.input;
      return commandLease.parse(protocol === 2 ? { ...lease, runId: id, deadline: deadline_at.toISOString(),
        commandRevision: command_revision ?? undefined, registryRevision: registry_revision ?? undefined } : lease);
    });
  }

  async start(machine: string, input: unknown): Promise<'started' | 'policy-denied'> {
    const receipt = launchReceipt.safeParse(input);
    if (!receipt.success) throw new HostServiceError(400, 'Invalid launch receipt');
    const { attempt, generation, pid } = receipt.data;
    return transact(this.pool, this.client, async db => {
      const { rows } = await db.query<{ state: string; grant_id: string | null; requester: string; expired: boolean; command_revision: string | null; pid: number | null; command: string; result: CommandResult | null }>(
        'SELECT state,pid,command,result,command_revision,grant_id,requester,(deadline_at<=now()) AS expired FROM hc_requests WHERE attempt_id=$1 AND generation=$2 AND machine=$3 FOR UPDATE',
        [attempt, generation, machine]);
      const run = rows[0];
      if (run?.expired) throw new HostServiceError(409, 'Attempt deadline has passed');
      const replay = run?.state === 'running' && run.pid === pid;
      if (replay && !run.grant_id) return 'started';
      if (run?.state === 'failed' && run.pid === null && run.result?.outcome === 'failed' &&
          run.result.reason === policyDenial) return 'policy-denied';
      if (!run || (!replay && run.state !== 'reserved')) throw new HostServiceError(409, 'Launch receipt does not match the active lease');
      const host = this.registry.machines.find(entry => entry.id === machine && entry.enabled);
      const current = this.registry.commands.find(command => command.id === run.command);
      const authorized = !run.grant_id || (permitted(this.registry, run.requester, run.command) &&
        (await db.query('SELECT 1 FROM hc_live_agent_grants WHERE id=$1 FOR SHARE',[run.grant_id])).rowCount);
      if (!authorized || !host || !current || !this.eligibleCommands(host).includes(run.command) ||
          (run.command_revision !== null && run.command_revision !== commandRevision(current))) {
        const result: CommandResult = replay
          ? { attempt, generation, outcome: 'unknown', reason: 'Authority changed after a start receipt' }
          : { attempt, generation, outcome: 'failed', reason: policyDenial };
        await db.query(`UPDATE hc_requests SET state=$2,finished_at=CASE WHEN $2='failed' THEN now() END,
          reconciled_at=CASE WHEN $2='unknown' THEN now() END,result=$3::jsonb WHERE attempt_id=$1`,
          [attempt,result.outcome,JSON.stringify(result)]);
        return 'policy-denied';
      }
      if (replay) return 'started';
      await db.query("UPDATE hc_requests SET state='running',started_at=now(),pid=$2 WHERE attempt_id=$1", [attempt, pid]);
      return 'started';
    });
  }

  async finish(machine: string, input: unknown): Promise<void> {
    const result = commandResult.safeParse(input);
    if (!result.success) throw new HostServiceError(400, 'Invalid command result');
    const { attempt, generation, outcome } = result.data;
    const update = await this.db.query(`UPDATE hc_requests SET state=$4,finished_at=coalesce(finished_at,now()),result=$5::jsonb,
      reconciled_at=CASE WHEN $4='unknown' THEN coalesce(reconciled_at,now()) ELSE reconciled_at END
      WHERE attempt_id=$1 AND generation=$2 AND machine=$3 AND (
        (state=$4 AND result=$5::jsonb) OR $4 <> 'succeeded' OR (input_ref IS NULL AND NOT ($5::jsonb ? 'output')) OR
        (input_ref IS NOT NULL AND EXISTS (SELECT 1 FROM hc_artifacts a WHERE a.run_id=hc_requests.id AND a.generation=$2
          AND a.id::text=$5::jsonb->'output'->>'id' AND a.sha256=$5::jsonb->'output'->>'sha256'
          AND octet_length(a.content)=($5::jsonb->'output'->>'bytes')::integer
          AND a.content=convert_to('{"count":' || ($5::jsonb->>'count') || '}' || chr(10),'UTF8') AND a.expires_at>now()))
      ) AND (
        state='running' OR (state='reserved' AND $4 IN ('failed','unknown'))
        OR (state='unknown' AND (pid IS NOT NULL OR $4 IN ('failed','unknown'))) OR (state=$4 AND result=$5::jsonb))`,
    [attempt, generation, machine, outcome, JSON.stringify(result.data)]);
    if (!update.rowCount) throw new HostServiceError(409, 'Result does not match the active lease');
    await revokeAttemptTokens(this.db, attempt);
  }
}
