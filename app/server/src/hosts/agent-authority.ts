import { agentCommandIds, isOpenPublishCommand, redactLog, type DiscoveredCommand, type HostCommandHistoryEntry, type HostRegistry } from '@secondbrain/contracts/hosts';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { findToken } from '../features/board/service/index.js';
import { HttpError } from '../routes/http.js';

type DB = Pool | PoolClient;
export type AgentCaller = { grantId:string; caller:string; ticket:string; runId:string; agent:string };
export const freshnessSeconds = 45;

export async function exchangeGrant(db: DB, token: string, ticket: string, runId: string) {
  const principal = await findToken(token);
  if (!principal) throw new HttpError(401, 'Board credential required');
  const secret = 'hca_' + randomBytes(32).toString('base64url');
  const hash = createHash('sha256').update(secret).digest('hex');
  const {rows} = await db.query(`INSERT INTO hc_agent_grants(id,token_hash,board_token_id,card_run_id,expires_at)
    SELECT $1,$2,b.id,r.id,least(r.lease_until,now()+interval '15 minutes') FROM card_runs r
    JOIN cards c ON c.id=r.card_id AND c.assignee=r.agent_name AND c.status='running'
    JOIN board_tokens b ON b.id=$3 AND b.agent_name=r.agent_name AND b.revoked_at IS NULL
    WHERE r.id=$4 AND r.card_id=$5 AND r.finished_at IS NULL AND r.lease_until>now()
    RETURNING expires_at`, [randomUUID(),hash,principal.id,runId,ticket]);
  if (!rows.length) throw new HttpError(403, 'Active board claim required');
  return {token:secret,expiresAt:rows[0].expires_at};
}

// Called inside the ticket-start transaction, after the authenticated worker
// has proved its host lease and the launcher has bound the actual board attempt.
export async function issueSessionGrant(db: DB, ticket: string, runId: string, persona: string, machine: string, machineToken: string) {
  const token = 'hca_' + randomBytes(32).toString('base64url');
  const digest = (value: string) => createHash('sha256').update(value).digest('hex');
  const {rows} = await db.query(`INSERT INTO hc_agent_grants(id,token_hash,machine_token_hash,card_run_id,expires_at)
    SELECT $1,$2,t.token_hash,r.id,least(r.lease_until,now()+interval '15 minutes') FROM card_runs r
    JOIN cards c ON c.id=r.card_id AND c.status='running' AND c.assignee=r.agent_name
    JOIN hc_ticket_hosts h ON h.card_run_id=r.id JOIN hc_tokens t ON t.machine=h.machine
    JOIN org_agents a ON a.name=r.agent_name AND a.retired_at IS NULL
    WHERE r.id=$3 AND r.card_id=$4 AND r.agent_name=$5 AND t.machine=$6 AND t.token_hash=$7
      AND r.finished_at IS NULL AND r.lease_until>now() RETURNING expires_at`,
  [randomUUID(),digest(token),runId,ticket,persona,machine,digest(machineToken)]);
  if (!rows.length) throw new HttpError(403,'Active hosted board claim required');
  return {token,expiresAt:rows[0].expires_at};
}

export async function readGrant(db: DB, token: string): Promise<AgentCaller> {
  const hash = createHash('sha256').update(token).digest('hex');
  const {rows} = await db.query(`SELECT id AS "grantId",ticket,run_id::text AS "runId",agent
    FROM hc_live_agent_grants WHERE token_hash=$1 FOR SHARE`,[hash]);
  if (!rows.length) throw new HttpError(401,'Command grant has expired or was revoked');
  return {...rows[0],caller:'agent:'+rows[0].agent+':'+rows[0].runId};
}

export function permitted(registry: HostRegistry, agent: string, command: string) {
  if (isOpenPublishCommand(command)) return registry.commands.some(c => c.id === command);
  return registry.agents?.some(a => a.id === agent && agentCommandIds(a).includes(command)) ?? false;
}

export async function discover(db: DB, registry: HostRegistry, who?: AgentCaller): Promise<DiscoveredCommand[]> {
  const commands=registry.commands.filter(c=>!who || permitted(registry,who.agent,c.id));
  if (!commands.length) return [];
  const {rows}=await db.query(`SELECT t.machine,t.last_seen_at AS "lastSeen",
    coalesce(t.last_seen_at>now()-($1*interval '1 second'),false) AS online,
    (SELECT count(*)::int FROM hc_requests r WHERE r.machine=t.machine AND r.state IN ('reserved','running')
       AND (r.deadline_at IS NULL OR r.deadline_at>now()))
    + (SELECT count(*)::int FROM hc_ticket_hosts h JOIN card_runs r ON r.id=h.card_run_id
       WHERE h.machine=t.machine AND r.finished_at IS NULL AND r.lease_until>now()) AS occupied FROM hc_tokens t`, [freshnessSeconds]);
  const health=new Map(rows.map(r=>[r.machine,r]));
  return commands.map(command=>{
    const hosts=registry.machines.filter(m=>m.enabled && m.commands.includes(command.id) &&
      (m.ramGiB??0)>=(command.minRamGiB??0)).map(m=>{
      const status=health.get(m.id);
      return {id:m.id,slots:m.slots,online:Boolean(status?.online),lastSeen:status?.lastSeen?.toISOString()??null,
        freeSlots: Math.max(0,m.slots-(status?.occupied??0))};
    });
    const availability: DiscoveredCommand['availability']=!hosts.length?'unconfigured':hosts.some(h=>h.online && h.freeSlots>0)?'available':
      hosts.some(h=>h.online)?'busy':'offline';
    const grantedTo = who ? undefined : (registry.agents ?? []).filter(a => agentCommandIds(a).includes(command.id)).map(a => a.id);
    return {...command, permitted:true,availability,hosts,...(grantedTo?{grantedTo}:{}),
      inputSchema: command.inputSchema ?? {oneOf:[{required:['text'],properties:{text:{type:'string',maxLength:65536}}},
        {required:['input'], properties:{input:{type:'object',required:['id','sha256','bytes']}}}]},
      outputSchema:{type:'object',properties:{count:{type:'integer',minimum:0},output:{type:'object',required:['id','sha256','bytes']}}}};
  });
}

const deliveryOf: Record<string, HostCommandHistoryEntry['delivery']> = {
  queued: 'queued', reserved: 'claimed', running: 'running', succeeded: 'delivered', failed: 'failed', unknown: 'reconciling',
};

export async function history(db: DB, who: AgentCaller | undefined,
  filters: {command?:string;machine?:string;state?:string;ticket?:string}, allowed?: string[]): Promise<{runs:HostCommandHistoryEntry[]}> {
  const {rows}=await db.query(`SELECT id,command,machine,state,attempt_id AS attempt,parent_ticket AS "parentTicket",pid,
    requester,created_at AS "createdAt",started_at AS "startedAt",finished_at AS "finishedAt",failure_before_claim AS "failureBeforeClaim",result,
    command_revision AS "commandRevision",registry_revision AS "registryRevision",input_ref AS "inputRef"
    FROM hc_requests WHERE ($1::text IS NULL OR caller_id=$1) AND ($2::text IS NULL OR command=$2)
    AND ($3::text IS NULL OR machine=$3) AND ($4::text IS NULL OR state=$4) AND ($5::text IS NULL OR parent_ticket=$5)
    AND ($6::text[] IS NULL OR command=ANY($6)) ORDER BY created_at DESC,id LIMIT 100`,
  [who?.caller??null,filters.command??null,filters.machine??null,filters.state??null,filters.ticket??null,allowed??null]);
  return {runs:rows.map(({pid,inputRef,...r})=>{
    const stopped = r.state==='failed' || r.state==='unknown';
    const reason = r.failureBeforeClaim ?? (r.result && 'reason' in r.result ? r.result.reason : null);
    const failurePhase: HostCommandHistoryEntry['failurePhase'] = !stopped ? null : r.state==='unknown' ? 'unknown' :
      r.failureBeforeClaim || !r.machine ? 'authorization' : pid===null ? 'preflight' : 'execution';
    const failureReason = reason ? redactLog(String(reason)) : null;
    const output = r.result && 'output' in r.result ? r.result.output ?? null : null;
    const shown = r.result && 'reason' in r.result ? {...r.result, reason: redactLog(r.result.reason)} : r.result;
    return {...r, result:shown, delivery:deliveryOf[r.state] ?? 'failed', failurePhase, failureReason, input:inputRef ?? null, output,
      logs:[{at:r.createdAt,event:'submitted'},...(r.startedAt?[{at:r.startedAt,event:'started'}]:[]),
        ...(r.finishedAt?[{at:r.finishedAt,event:failureReason ? r.state+': '+failureReason : r.state}]:[])]};
  })};
}
