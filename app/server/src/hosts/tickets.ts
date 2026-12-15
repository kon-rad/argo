import { createHash, randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import type { HostRegistry } from '@secondbrain/contracts/hosts';
import { z } from 'zod';
import {
  codingEvidence, contractProblems, registryProblems, resolveCodingPolicy, taskContract, ticketAuthorize, ticketFence, ticketLease,
  ticketResult, ticketStart, LEGACY_TASK_KINDS, TASK_KINDS, type CodingPolicy, type TaskContract, type TicketLease,
} from '@secondbrain/contracts/tasks';
import { samePolicy } from './coding.js';
import { revokeAttemptTokens } from '../auth/principal.js';
import { HostServiceError, transact } from './service.js';
import { registrySnapshot } from './revisions.js';

/**
 * Ready-ticket execution for the host worker. One dispatch owner per card: a card with a task contract is
 * claimed here and nowhere else (board_card_claim refuses it to every other lane). A claim resolves the
 * contract into an immutable attempt; the worker then reports prepared, start, heartbeat and finish, each
 * fenced by the attempt id and generation. Reservation and launch are separate states, and an attempt whose
 * outcome is uncertain is never retried automatically.
 */

export type Fenced = 'fenced';
const OPEN = ['reserved', 'preparing', 'running'];
/** A preparation that never reported is retried at most this many times before the card waits for a person. */
export const MAX_PREPARATION_RETRIES = 2;
/** A coding card may be rejected and corrected this many times before it waits for a person. */
export const MAX_CORRECTION_ROUNDS = 3;
const sameJson = samePolicy;
const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');

type Row = {
  id: string; card_id: string; machine: string; generation: number; state: string; contract: TaskContract; 
  pid: number | null; native_session: string | null; result: unknown; deadline_at: Date; created_at: Date; expired: boolean; assignee: string;
  coding_policy: CodingPolicy | null; prior_head: string | null; round: number; card_status: string; repo: string | null;
};
export const codingDecisionInput = z.strictObject({
  decision: z.enum(['approved', 'rejected']), head: z.string().regex(/^[a-f0-9]{40}$/), note: z.string().trim().max(4000).default(''),
  mergeReceipt: z.strictObject({ commit: z.string().regex(/^[a-f0-9]{40}$/).optional(), url: z.url().max(300).optional() }).optional(),
});

export class TicketService {
  constructor(private readonly pool: Pool, private readonly registry: HostRegistry, private readonly client?: PoolClient) {}

  private run<T>(action: (db: PoolClient) => Promise<T>) { return transact(this.pool, this.client, action); }

  private host(machine: string) {
    const record = this.registry.machines.find(entry => entry.id === machine && entry.enabled);
    if (!record) throw new HostServiceError(403, 'Machine is disabled or unknown');
    return record;
  }

  /** Register the task contract for a card. This hands the card to the host worker; there is no way back for that card. */
  async registerContract(card: string, input: unknown, by: string): Promise<{ digest: string; created: boolean }> {
    const parsed = taskContract.safeParse(input);
    if (!parsed.success) throw new HostServiceError(400, 'Invalid task contract');
    const contract = parsed.data;
    const problems = [...contractProblems(contract), ...registryProblems(contract, this.registry)];
    if (problems.length) throw new HostServiceError(422, 'Unsupported task contract: ' + problems.join('; '));
    const digest = sha256(JSON.stringify(contract));
    return this.run(async db => {
      const { rows } = await db.query<{ paired: boolean; status: string; assignee: string | null; work_type: string | null; runtime: string | null; busy: boolean; repo: string | null }>(
        `SELECT c.contract ? 'runOn' AS paired,c.status,c.assignee,c.work_type,c.repo,a.runtime,
           EXISTS (SELECT 1 FROM card_runs r WHERE r.card_id=c.id AND r.finished_at IS NULL) AS busy
         FROM cards c LEFT JOIN org_agents_effective a ON a.name=c.assignee WHERE c.id=$1 FOR UPDATE OF c`, [card]);
      const row = rows[0];
      if (!row) throw new HostServiceError(404, 'Card not found');
      if (row.paired) throw new HostServiceError(409, 'This card already runs through Agent Dock');
      const existing = await db.query<{ contract_digest: string }>('SELECT contract_digest FROM hc_task_contracts WHERE card_id=$1', [card]);
      if (existing.rows[0]) {
        if (existing.rows[0].contract_digest === digest) return { digest, created: false };
        throw new HostServiceError(409, 'The card already has a different task contract; contracts are immutable');
      }
      if (row.assignee !== contract.persona) throw new HostServiceError(422, 'The card is not assigned to the contract persona');
      if (row.runtime !== contract.harness.runtime)
        throw new HostServiceError(422, `Persona runs on ${row.runtime ?? 'no runtime'}, the contract asks for ${contract.harness.runtime}; no silent fallback`);
      const workTypes: readonly string[] = TASK_KINDS[contract.kind].workTypes;
      if (row.work_type && !workTypes.includes(row.work_type))
        throw new HostServiceError(422, `Card work type ${row.work_type} does not fit task kind ${contract.kind}`);
      if (contract.kind === 'coding' && row.repo !== contract.repository)
        throw new HostServiceError(422, 'The card repository differs from the repository the contract names');
      if (row.busy || ['running', 'done', 'archived'].includes(row.status)) throw new HostServiceError(409, 'The card is running or closed');
      await db.query(`INSERT INTO hc_task_contracts(card_id,kind,kind_version,contract,contract_digest,registered_by)
        VALUES($1,$2,$3,$4::jsonb,$5,$6)`, [card, contract.kind, contract.kindVersion, JSON.stringify(contract), digest, by]);
      return { digest, created: true };
    });
  }

  /** Why a ticket is not running on each configured machine. Read-only; for the owner and the tests. */
  async explain(card: string): Promise<{ card: string; reasons: string[]; machines: { id: string; reasons: string[] }[] }> {
    const { rows } = await this.pool.query<{ status: string; contract: TaskContract; effective: string | null; open: number }>(
      `SELECT c.status,t.contract,a.runtime AS effective,
         (SELECT count(*)::int FROM card_deps d JOIN cards p ON p.id=d.depends_on WHERE d.card_id=c.id AND p.status NOT IN ('done','archived')) AS open
       FROM cards c JOIN hc_task_contracts t ON t.card_id=c.id LEFT JOIN org_agents_effective a ON a.name=c.assignee WHERE c.id=$1`, [card]);
    const row = rows[0];
    if (!row) throw new HostServiceError(404, 'No task contract for this card');
    // A contract registered under a legacy kind name is explained as the kind it runs as.
    row.contract = taskContract.parse(row.contract);
    const reasons: string[] = [];
    if (row.status !== 'ready') reasons.push(`card is ${row.status}, not ready`);
    if (row.open) reasons.push(`${row.open} unfinished dependenc${row.open === 1 ? 'y' : 'ies'}`);
    if (row.effective !== row.contract.harness.runtime) reasons.push(`persona runtime is ${row.effective}, contract asks for ${row.contract.harness.runtime}`);
    const machines = this.registry.machines.map(machine => {
      const why: string[] = [];
      if (!machine.enabled) why.push('host disabled');
      if (!machine.runtimes?.includes(row.contract.harness.runtime)) why.push(`missing runtime ${row.contract.harness.runtime}`);
      if (row.contract.targetMachine && machine.id !== row.contract.targetMachine) why.push(`pinned to machine ${row.contract.targetMachine}`);
      if (!machine.taskKinds?.includes(row.contract.kind)) why.push(`does not serve kind ${row.contract.kind}`);
      if (!machine.environments?.includes(row.contract.environment.profile)) why.push(`lacks environment ${row.contract.environment.profile}`);
      for (const tool of row.contract.capabilities) if (!machine.tools?.includes(tool)) why.push(`lacks capability ${tool}`);
      if (row.contract.kind === 'coding') {
        try { resolveCodingPolicy(this.registry, { machine: machine.id, persona: row.contract.persona, repo: row.contract.repository ?? '', card, attempt: 'probe' }); }
        catch { why.push('lacks the builder, repository or identity grant'); }
      }
      return { id: machine.id, reasons: why };
    });
    if (row.contract.kind === 'coding') {
      const waiting = await this.pool.query<{ decided: boolean }>(
        `SELECT EXISTS(SELECT 1 FROM hc_coding_decisions d WHERE d.attempt=a.id) AS decided FROM hc_ticket_attempts a
         WHERE a.card_id=$1 AND a.coding_policy IS NOT NULL AND a.state='succeeded' ORDER BY a.generation DESC LIMIT 1`, [card]);
      if (waiting.rows[0] && !waiting.rows[0].decided) reasons.push('the last pull request awaits an independent decision');
    }
    return { card, reasons, machines };
  }

  /** Close attempts whose deadline passed without a result. Preparation is retried; a started attempt is held as unknown. */
  async sweep(): Promise<number> {
    return this.run(async db => {
      const { rows } = await db.query<Row>(`${selectAttempt} WHERE a.state IN ('reserved','preparing','running') AND a.deadline_at<=now() FOR UPDATE OF a`);
      for (const row of rows) await this.expire(db, row);
      return rows.length;
    });
  }

  private async expire(db: PoolClient, row: Row) {
    if (row.state === 'running') {
      const result = { attempt: row.id, generation: row.generation, outcome: 'unknown', reason: 'Execution deadline passed without a result' };
      await this.end(db, row, 'unknown', result, null, 'execution');
      await this.closeCard(db, row, 'blocked', result.reason + '; reconcile before any new attempt', 'needs-owner');
      return;
    }
    const result = { attempt: row.id, generation: row.generation, outcome: 'failed', reason: 'Preparation did not complete before the deadline' };
    await this.end(db, row, 'failed', result, null, 'preparation');
    const tries = (await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM hc_ticket_attempts WHERE card_id=$1 AND failure_phase='preparation'`, [row.card_id])).rows[0]!.n;
    // Nothing launched, so a fresh attempt is safe. A host that keeps failing to prepare is not retried forever.
    if (tries > MAX_PREPARATION_RETRIES) await this.closeCard(db, row, 'blocked', result.reason + ' repeatedly', 'tool-error');
    else await this.closeCard(db, row, 'partial', result.reason, null);
  }

  private async end(db: PoolClient, row: Row, state: string, result: unknown, artifact: { text: string; sha256: string } | null, phase: string | null) {
    await db.query(`UPDATE hc_ticket_attempts SET state=$2,result=$3::jsonb,finished_at=now(),failure_phase=$4,
      artifact_text=$5,artifact_sha256=$6 WHERE id=$1`, [row.id, state, JSON.stringify(result), phase, artifact?.text ?? null, artifact?.sha256 ?? null]);
    await revokeAttemptTokens(db, row.id);
  }

  /** End the board run behind an attempt, only if the card still holds it. */
  private async closeCard(db: PoolClient, row: Pick<Row, 'card_id' | 'assignee' | 'native_session'>, outcome: string, result: string, blockKind: string | null) {
    const open = await db.query(`SELECT 1 FROM cards c JOIN card_runs r ON r.card_id=c.id AND r.finished_at IS NULL WHERE c.id=$1 AND c.status='running'`, [row.card_id]);
    if (!open.rowCount) return;
    await db.query('SELECT * FROM board_card_finish($1,$2,$3,$4,$5,NULL,NULL,NULL,$6)',
      [row.assignee, row.card_id, outcome, result.slice(0, 1000), blockKind, row.native_session]);
  }

  /** Reserve one ready, worker-owned card for this machine, or null. The lease carries the immutable attempt contract. */
  async claim(machine: string): Promise<TicketLease | null> {
    const host = this.host(machine);
    // The route authenticated this machine inside a transaction (SELECT ... FOR SHARE on its hc_tokens row). A write through the
    // pool would wait for that lock on another connection while this one waits for the write: a deadlock Postgres cannot see.
    await (this.client ?? this.pool).query('UPDATE hc_tokens SET last_seen_at=now() WHERE machine=$1', [machine]);
    if (!host.taskKinds?.length || !host.runtimes?.length || !host.environments?.length) return null;
    await this.sweep();
    const { revision } = registrySnapshot(this.registry);
    // A contract row registered before the catalogue had two kinds keeps its old name; it is claimed as the kind it maps to.
    const kinds = [...host.taskKinds, ...Object.entries(LEGACY_TASK_KINDS).filter(([, now]) => host.taskKinds!.includes(now)).map(([was]) => was)];
    return this.run(async db => {
      await db.query('SELECT pg_advisory_xact_lock(hashtext($1),hashtext($2))', ['hc_requests', machine]);
      const active = await db.query<{ count: number }>(
        `SELECT (SELECT count(*)::int FROM hc_requests WHERE machine=$1 AND state IN ('reserved','running')) +
         (SELECT count(*)::int FROM hc_ticket_hosts h JOIN card_runs r ON h.card_run_id=r.id WHERE h.machine=$1
          AND r.finished_at IS NULL AND r.lease_until>now()) AS count`, [machine]);
      if (active.rows[0]!.count >= host.slots) return null;
      const { rows } = await db.query<{ id: string; contract: TaskContract; assignee: string; title: string; body: string | null; repo: string | null }>(
        `SELECT c.id,t.contract,c.assignee,c.title,c.body,c.repo
         FROM cards c JOIN hc_task_contracts t ON t.card_id=c.id JOIN org_agents_effective a ON a.name=c.assignee
         WHERE c.status='ready' AND a.retired_at IS NULL AND NOT a.paused AND board_dispatch_enabled(c.board_slug)
           AND t.contract->>'persona'=c.assignee AND a.runtime=t.contract->'harness'->>'runtime'
           AND (t.contract->>'targetMachine' IS NULL OR t.contract->>'targetMachine'=$5)
           AND t.kind=ANY($1::text[]) AND t.contract->'harness'->>'runtime'=ANY($2::text[])
           AND t.contract->'environment'->>'profile'=ANY($3::text[]) AND (t.contract->'capabilities') <@ $4::jsonb
           AND NOT EXISTS (SELECT 1 FROM card_runs r WHERE r.card_id=c.id AND r.finished_at IS NULL)
           AND NOT EXISTS (SELECT 1 FROM card_deps d JOIN cards p ON p.id=d.depends_on WHERE d.card_id=c.id AND p.status NOT IN ('done','archived'))
         ORDER BY c.priority,c.created_at LIMIT 10`,
        [kinds, host.runtimes, host.environments, JSON.stringify(host.tools ?? []), machine]);
      for (const candidate of rows) {
        // Support is re-checked against the registry in force now. A contract that can never run fails here, before preparation.
        const contract = taskContract.parse(candidate.contract);
        const problems = [...contractProblems(contract), ...registryProblems(contract, this.registry)];
        if (problems.length) {
          await db.query('SELECT * FROM board_card_block($1,$2,$3,$4,NULL,NULL)',
            [candidate.assignee, candidate.id, 'tool-error', ('Task contract no longer supported: ' + problems.join('; ')).slice(0, 500)]);
          continue;
        }
        // A coding attempt resolves its builder policy and its correction round here, once, before the card is taken.
        const attempt = randomUUID();
        let coding: CodingPolicy | undefined;
        let correction: { head: string; round: number; feedback: string } | undefined;
        if (contract.kind === 'coding') {
          try {
            if (candidate.repo !== contract.repository) throw new Error('The card repository differs from the contract');
            coding = resolveCodingPolicy(this.registry, { machine, persona: candidate.assignee, repo: contract.repository ?? '', card: candidate.id, attempt });
          } catch { continue; }
          const last = (await db.query<{ round: number; head: string | null; decision: string | null; note: string | null }>(
            `SELECT a.round,d.head,d.decision,d.note FROM hc_ticket_attempts a LEFT JOIN hc_coding_decisions d ON d.attempt=a.id
             WHERE a.card_id=$1 AND a.coding_policy IS NOT NULL AND a.state='succeeded' ORDER BY a.generation DESC LIMIT 1`, [candidate.id])).rows[0];
          if (last) {
            // A reviewed head is continued only after a recorded rejection; the card moving back to ready is not a review.
            if (last.decision !== 'rejected' || !last.head) continue;
            if (last.round + 1 > MAX_CORRECTION_ROUNDS) {
              await db.query('SELECT * FROM board_card_block($1,$2,$3,$4,NULL,NULL)', [candidate.assignee, candidate.id, 'needs-owner', 'Correction rounds are exhausted']);
              continue;
            }
            correction = { head: last.head, round: last.round + 1, feedback: last.note ?? '' };
          }
        }
        await db.query("SELECT set_config('hc.worker_claim','on',true)");
        const claimed = await db.query<{ id: string | null }>('SELECT * FROM board_card_claim(NULL,$1,$2,$3,NULL,NULL,$4)',
          [contract.harness.runtime, candidate.assignee, contract.limits.minutes + 5, candidate.id]);
        await db.query("SELECT set_config('hc.worker_claim','off',true)");
        if (!claimed.rows[0]?.id) continue;
        const run = (await db.query<{ id: string }>('SELECT id FROM card_runs WHERE card_id=$1 AND finished_at IS NULL', [candidate.id])).rows[0]!.id;
        const generation = (await db.query<{ n: number }>('SELECT coalesce(max(generation),0)+1 AS n FROM hc_ticket_attempts WHERE card_id=$1', [candidate.id])).rows[0]!.n;
        const inserted = await db.query<{ deadline_at: Date }>(`INSERT INTO hc_ticket_attempts(id,card_id,card_run_id,generation,machine,state,contract,contract_digest,registry_revision,deadline_at,coding_policy,prior_head,round)
          VALUES($1,$2,$3,$4,$5,'reserved',$6::jsonb,$7,$8,now()+make_interval(mins=>$9::int),$10::jsonb,$11,$12) RETURNING deadline_at`,
        [attempt, candidate.id, run, generation, machine, JSON.stringify(contract), sha256(JSON.stringify(contract)), revision, contract.limits.minutes,
          coding ? JSON.stringify(coding) : null, correction?.head ?? null, correction?.round ?? 0]);
        await db.query('INSERT INTO hc_ticket_hosts(card_run_id,machine) VALUES($1,$2)', [run, machine]);
        return ticketLease.parse({
          attempt, generation, card: candidate.id, deadline: inserted.rows[0]!.deadline_at.toISOString(), contract,
          contractDigest: sha256(JSON.stringify(contract)), registryRevision: revision, title: candidate.title, body: candidate.body,
          ...(coding ? { coding } : {}),
          ...(correction ? { priorHead: correction.head, round: correction.round, ...(correction.feedback ? { feedback: correction.feedback } : {}) } : {}),
        });
      }
      return null;
    });
  }

  private async lock(db: PoolClient, machine: string, attempt: string, generation: number): Promise<Row | null> {
    const { rows } = await db.query<Row>(`${selectAttempt} WHERE a.id=$1 AND a.generation=$2 AND a.machine=$3 FOR UPDATE OF a`, [attempt, generation, machine]);
    return rows[0] ?? null;
  }

  private async late(db: PoolClient, row: Row, result: unknown) {
    await db.query('UPDATE hc_ticket_attempts SET late_receipts=late_receipts+1,late_result=coalesce(late_result,$2::jsonb) WHERE id=$1', [row.id, JSON.stringify(result)]);
  }

  /** The worker has begun preparing a workspace. Distinguishes a reservation from local work; repeating it is harmless. */
  async prepared(machine: string, input: unknown): Promise<'prepared' | Fenced> {
    const fence = ticketFence.safeParse(input);
    if (!fence.success) throw new HostServiceError(400, 'Invalid preparation receipt');
    return this.run(async db => {
      const row = await this.lock(db, machine, fence.data.attempt, fence.data.generation);
      if (!row || row.expired || !['reserved', 'preparing'].includes(row.state)) return 'fenced';
      await db.query(`UPDATE hc_ticket_attempts SET state='preparing',prepared_at=coalesce(prepared_at,now()) WHERE id=$1`, [row.id]);
      return 'prepared';
    });
  }

  /** Launch receipt: native session and actual host. A second start with other values is refused (duplicate delivery). */
  async start(machine: string, input: unknown): Promise<'started' | 'duplicate' | 'policy-denied' | Fenced> {
    const receipt = ticketStart.safeParse(input);
    if (!receipt.success) throw new HostServiceError(400, 'Invalid launch receipt');
    const { attempt, generation, pid, nativeSession, host } = receipt.data;
    return this.run(async db => {
      const row = await this.lock(db, machine, attempt, generation);
      if (!row) return 'fenced';
      if (row.state === 'running') return row.pid === pid && row.native_session === nativeSession ? 'started' : 'duplicate';
      if (row.expired || !['reserved', 'preparing'].includes(row.state)) { await this.late(db, row, receipt.data); return 'fenced'; }
      const current = this.registry.machines.find(entry => entry.id === machine && entry.enabled);
      const problems = !current || !current.taskKinds?.includes(row.contract.kind) || !current.runtimes?.includes(row.contract.harness.runtime)
        ? ['host no longer qualifies'] : [...contractProblems(row.contract), ...registryProblems(row.contract, this.registry), ...this.codingProblems(row, machine)];
      if (problems.length) {
        const result = { attempt, generation, outcome: 'failed', reason: 'Authority changed before launch: ' + problems.join('; ') };
        await this.end(db, row, 'failed', result, null, 'preparation');
        await this.closeCard(db, row, 'partial', result.reason, null);
        return 'policy-denied';
      }
      await db.query(`UPDATE hc_ticket_attempts SET state='running',pid=$2,native_session=$3,reported_host=$4,started_at=now(),
        prepared_at=coalesce(prepared_at,now()) WHERE id=$1`, [row.id, pid, nativeSession, host]);
      return 'started';
    });
  }

  /** Why a coding attempt's frozen policy no longer holds: the builder, account, machine, repository or card changed. Empty for other kinds. */
  private codingProblems(row: Row, machine: string): string[] {
    if (row.contract.kind !== 'coding') return [];
    if (!row.coding_policy) return ['coding attempt has no frozen policy'];
    try {
      const now = resolveCodingPolicy(this.registry, { machine, persona: row.coding_policy.persona, repo: row.coding_policy.repo, card: row.card_id, attempt: row.id });
      if (!sameJson(now, row.coding_policy) || row.assignee !== row.coding_policy.persona || row.repo !== row.coding_policy.repo) return ['builder grant changed since the claim'];
    } catch { return ['builder grant revoked since the claim']; }
    return [];
  }

  /**
   * The coordinator asks before it builds and again before it publishes. `build`: nothing has run yet. `publish`: the
   * start receipt is recorded, so a lost launch receipt can never lead to a push. Authority is re-read from the
   * registry and the board every time; a revoked grant, a changed account, a paused persona or a cancelled attempt
   * answers no. Nothing is changed here: the worker reports its own failure.
   */
  async authorize(machine: string, input: unknown): Promise<'authorized' | 'policy-denied' | Fenced> {
    const request = ticketAuthorize.safeParse(input);
    if (!request.success) throw new HostServiceError(400, 'Invalid authorization request');
    const { attempt, generation, phase } = request.data;
    return this.run(async db => {
      const row = await this.lock(db, machine, attempt, generation);
      if (!row || row.expired || row.state !== (phase === 'build' ? 'preparing' : 'running') || row.card_status !== 'running') return 'fenced';
      const agent = await db.query(`SELECT 1 FROM org_agents_effective a WHERE a.name=$1 AND a.retired_at IS NULL AND NOT a.paused AND a.runtime=$2`,
        [row.assignee, row.contract.harness.runtime]);
      const current = this.registry.machines.find(entry => entry.id === machine && entry.enabled);
      const problems = !current || !agent.rowCount ? ['authority changed']
        : [...contractProblems(row.contract), ...registryProblems(row.contract, this.registry), ...this.codingProblems(row, machine)];
      return problems.length ? 'policy-denied' : 'authorized';
    });
  }

  private evidenceProblem(row: Row, text: string): string | null {
    const policy = row.coding_policy;
    if (!policy) return 'no frozen policy';
    let evidence;
    try { evidence = codingEvidence.parse(JSON.parse(text)); } catch { return 'not the expected evidence document'; }
    if (evidence.card !== row.card_id || evidence.attempt !== row.id || evidence.machine !== row.machine || evidence.persona !== policy.persona ||
        evidence.repo !== policy.repo || evidence.branch !== policy.branch || evidence.session !== row.native_session ||
        evidence.author.toLowerCase() !== policy.login.toLowerCase() || evidence.url !== `https://github.com/${policy.slug}/pull/${evidence.number}`)
      return 'it differs from the attempt policy';
    if (row.prior_head && evidence.head === row.prior_head) return 'a correction must add a commit';
    return null;
  }

  /** The builder's finish ends in review, never in done: the card waits for an independent decision on this exact head. */
  private async handOff(db: PoolClient, row: Row, evidence: z.infer<typeof codingEvidence>) {
    const open = await db.query("SELECT 1 FROM cards c JOIN card_runs r ON r.card_id=c.id AND r.finished_at IS NULL WHERE c.id=$1 AND c.status='running'", [row.card_id]);
    if (!open.rowCount) return;
    const note = [evidence.url, 'Head ' + evidence.head, 'Builder ' + evidence.persona, 'Session ' + evidence.session, 'Round ' + row.round, evidence.tests].join('\n').slice(0, 1000);
    await db.query("UPDATE card_runs SET finished_at=now(),outcome='done' WHERE card_id=$1 AND finished_at IS NULL", [row.card_id]);
    await db.query("UPDATE org_wakeups SET done_at=now(),result=coalesce(result,'card review') WHERE reason='task' AND ref=$1 AND done_at IS NULL", [row.card_id]);
    await db.query("UPDATE cards SET status='review',result=$2,block_kind=NULL,block_reason=NULL WHERE id=$1", [row.card_id, note]);
    await db.query("SELECT board_event($1,'moved',$2,$3::jsonb)", [row.card_id, row.assignee, JSON.stringify({ from: 'running', to: 'review', head: evidence.head, attempt: row.id })]);
  }

  /**
   * The independent decision on a coding attempt's pull request. It is the only way a coding card reaches `done`, it
   * names the exact head it judged, and the builder persona cannot make it. An approval may carry the merge receipt
   * the deciding person recorded; the engine never merges. A rejection returns the card to `ready` for a correction
   * round on the same branch, which the next claim binds to the rejected head.
   */
  async decide(card: string, input: unknown, by: string): Promise<{ decision: 'approved' | 'rejected'; round: number }> {
    const parsed = codingDecisionInput.safeParse(input);
    if (!parsed.success) throw new HostServiceError(400, 'Invalid decision');
    const request = parsed.data;
    if (request.decision === 'rejected' && !request.note) throw new HostServiceError(400, 'A rejection says why');
    if (request.decision === 'rejected' && request.mergeReceipt) throw new HostServiceError(400, 'A rejection has no merge receipt');
    return this.run(async db => {
      const { rows } = await db.query<{ id: string; assignee: string | null; status: string; round: number; evidence: string | null }>(
        `SELECT a.id,c.assignee,c.status,a.round,a.artifact_text AS evidence FROM cards c JOIN hc_ticket_attempts a ON a.card_id=c.id
         WHERE c.id=$1 AND a.coding_policy IS NOT NULL AND a.state='succeeded' ORDER BY a.generation DESC LIMIT 1 FOR UPDATE OF c`, [card]);
      const row = rows[0];
      if (!row) throw new HostServiceError(404, 'No finished coding attempt for this card');
      if (row.status !== 'review') throw new HostServiceError(409, 'The card is not waiting for a decision');
      if (!by || by.toLowerCase() === row.assignee?.toLowerCase()) throw new HostServiceError(403, 'The builder cannot decide its own work');
      const evidence = codingEvidence.parse(JSON.parse(row.evidence ?? 'null'));
      if (evidence.head !== request.head) throw new HostServiceError(409, 'The pull request moved since it was reviewed; decide on its current head');
      if ((await db.query('SELECT 1 FROM hc_coding_decisions WHERE attempt=$1', [row.id])).rowCount) throw new HostServiceError(409, 'This attempt already has a decision');
      await db.query(`INSERT INTO hc_coding_decisions(attempt,card_id,decision,head,decided_by,note,merge_receipt) VALUES($1,$2,$3,$4,$5,$6,$7::jsonb)`,
        [row.id, card, request.decision, request.head, by, request.note, request.mergeReceipt ? JSON.stringify(request.mergeReceipt) : null]);
      if (request.decision === 'approved') {
        await db.query("SELECT set_config('hc.coding_decision','on',true)");
        await db.query("UPDATE cards SET status='done',completed_at=now(),block_kind=NULL,block_reason=NULL WHERE id=$1", [card]);
        await db.query("SELECT set_config('hc.coding_decision','off',true)");
      } else if (row.round + 1 > MAX_CORRECTION_ROUNDS) {
        await db.query("UPDATE cards SET status='blocked',block_kind='needs-owner',block_reason='Correction rounds are exhausted',rounds=rounds+1 WHERE id=$1", [card]);
      } else {
        await db.query("UPDATE cards SET status='ready',block_kind=NULL,block_reason=NULL,rounds=rounds+1 WHERE id=$1", [card]);
      }
      // The deciding person is not an org agent, so the event has no actor row; who decided is in the payload and the decision record.
      await db.query("SELECT board_event($1,'moved',NULL,$2::jsonb)", [card, JSON.stringify({ from: 'review', decision: request.decision, by, head: request.head, attempt: row.id })]);
      return { decision: request.decision, round: row.round };
    });
  }

  /** Extend the attempt and the board lease, or tell the worker to stop because the attempt was cancelled or fenced out. */
  async heartbeat(machine: string, input: unknown): Promise<{ state: 'ok'; deadline: string } | { state: 'cancelled' } | Fenced> {
    const fence = ticketFence.safeParse(input);
    if (!fence.success) throw new HostServiceError(400, 'Invalid heartbeat');
    return this.run(async db => {
      const row = await this.lock(db, machine, fence.data.attempt, fence.data.generation);
      if (!row) return 'fenced';
      if (row.state === 'cancelled') return { state: 'cancelled' };
      if (row.expired || !OPEN.includes(row.state)) return 'fenced';
      const minutes = row.contract.limits.minutes;
      const { rows } = await db.query<{ deadline_at: Date }>(
        'UPDATE hc_ticket_attempts SET deadline_at=least(now()+make_interval(mins=>$2::int),created_at+make_interval(mins=>$2::int*2)) WHERE id=$1 RETURNING deadline_at',
        [row.id, minutes]);
      await db.query('SELECT * FROM board_card_heartbeat($1,$2,NULL,NULL,$3)', [row.assignee, row.card_id, minutes + 5]);
      return { state: 'ok', deadline: rows[0]!.deadline_at.toISOString() };
    });
  }

  /** Terminal receipt. Only the current generation of a running attempt can end it; anything else is recorded as late and not applied. */
  async finish(machine: string, input: unknown): Promise<'finished' | 'replayed' | Fenced> {
    const parsed = ticketResult.safeParse(input);
    if (!parsed.success) throw new HostServiceError(400, 'Invalid ticket result');
    const result = parsed.data;
    return this.run(async db => {
      const row = await this.lock(db, machine, result.attempt, result.generation);
      if (!row) return 'fenced';
      if (!OPEN.includes(row.state)) {
        const same = await db.query('SELECT 1 FROM hc_ticket_attempts WHERE id=$1 AND result=$2::jsonb', [row.id, JSON.stringify(result)]);
        if (same.rowCount) return 'replayed';
        await this.late(db, row, result);
        return 'fenced';
      }
      if (row.expired) { await this.expire(db, row); await this.late(db, row, result); return 'fenced'; }
      if (row.state !== 'running' && result.outcome === 'succeeded') return 'fenced';
      if (result.outcome === 'succeeded') {
        const bytes = Buffer.byteLength(result.artifact.text);
        if (sha256(result.artifact.text) !== result.artifact.sha256 || bytes !== result.artifact.bytes || bytes > row.contract.limits.maxArtifactBytes) {
          const failure = { attempt: row.id, generation: row.generation, outcome: 'failed', reason: 'Artifact failed size or digest verification' };
          await this.end(db, row, 'failed', failure, null, 'delivery');
          await this.closeCard(db, row, 'blocked', failure.reason, 'tool-error');
          return 'finished';
        }
        if (row.contract.kind === 'coding') {
          // The artifact of a coding attempt is the pull request evidence. It must describe exactly this attempt.
          const problem = this.evidenceProblem(row, result.artifact.text);
          if (problem) {
            const unsure = { attempt: row.id, generation: row.generation, outcome: 'unknown', reason: 'Coding evidence rejected: ' + problem };
            await this.end(db, row, 'unknown', unsure, null, 'delivery');
            await this.closeCard(db, row, 'blocked', unsure.reason + '; reconcile the branch and pull request', 'needs-owner');
            return 'finished';
          }
          await this.end(db, row, 'succeeded', result, { text: result.artifact.text, sha256: result.artifact.sha256 }, null);
          await this.handOff(db, row, codingEvidence.parse(JSON.parse(result.artifact.text)));
          return 'finished';
        }
        await this.end(db, row, 'succeeded', result, { text: result.artifact.text, sha256: result.artifact.sha256 }, null);
        await this.closeCard(db, row, 'done', `${result.summary} (artifact sha256 ${result.artifact.sha256})`, null);
      } else if (result.outcome === 'unknown') {
        await this.end(db, row, 'unknown', result, null, 'execution');
        await this.closeCard(db, row, 'blocked', result.reason + '; reconcile before any new attempt', 'needs-owner');
      } else {
        const phase = row.state === 'running' ? 'execution' : 'preparation';
        await this.end(db, row, 'failed', result, null, phase);
        await this.closeCard(db, row, 'blocked', result.reason, 'tool-error');
      }
      return 'finished';
    });
  }

  /** Owner cancellation of the open attempt. A worker that still reports afterwards is fenced out and recorded as late. */
  async cancel(card: string): Promise<{ cancelled: boolean }> {
    return this.run(async db => {
      const { rows } = await db.query<Row>(`${selectAttempt} WHERE a.card_id=$1 AND a.state IN ('reserved','preparing','running') FOR UPDATE OF a`, [card]);
      const row = rows[0];
      if (!row) return { cancelled: false };
      const result = { attempt: row.id, generation: row.generation, outcome: 'cancelled', reason: 'Cancelled by the owner' };
      await this.end(db, row, 'cancelled', result, null, null);
      await this.closeCard(db, row, 'blocked', 'Cancelled by the owner', 'other');
      return { cancelled: true };
    });
  }
}

const selectAttempt = `SELECT a.id,a.card_id,a.machine,a.generation,a.state,a.contract,a.pid,a.native_session,a.result,a.deadline_at,a.created_at,
  a.coding_policy,a.prior_head,a.round,c.status AS card_status,c.repo,
  (a.deadline_at<=now()) AS expired,c.assignee FROM hc_ticket_attempts a JOIN cards c ON c.id=a.card_id`;
