import type { PoolClient } from 'pg';

// The machine comes only from the authenticated pairing. A ticket supplies text, never an executable.
export async function pairedBoard(db: PoolClient, machine: string, input: { id?: string; run?: string; done?: boolean; result?: string }) {
  if (!input.id) {
    const { rows: [card] } = await db.query(`SELECT k.id,k.assignee,k.board_slug FROM cards k
      JOIN org_agents_effective a ON a.name=k.assignee
      WHERE k.status='ready' AND k.contract->>'runOn'=$1 AND board_dispatch_enabled(k.board_slug)
        AND a.retired_at IS NULL AND NOT a.paused AND a.runtime NOT IN ('human','session')
        AND NOT EXISTS (SELECT FROM hc_task_contracts WHERE card_id=k.id)
        AND NOT EXISTS (SELECT FROM card_runs WHERE card_id=k.id AND finished_at IS NULL)
      ORDER BY k.priority,k.created_at FOR UPDATE OF k SKIP LOCKED LIMIT 1`, [machine]);
    if (!card) return null;
    await db.query("SELECT set_config('board.claim_machine',$1,true)", [machine]);
    const claimed = await db.query('SELECT id,title,body,assignee FROM board_card_claim(NULL,NULL,$1,5,$2,NULL,$3)', [card.assignee,card.board_slug,card.id]);
    if (!claimed.rows[0]?.id) return null;
    const run = await db.query('SELECT id::text FROM card_runs WHERE card_id=$1 AND finished_at IS NULL', [card.id]);
    const comments = await db.query(
      'SELECT id, author, body, created_at FROM card_comments WHERE card_id=$1 ORDER BY id', [card.id],
    );
    return { ...claimed.rows[0], run: run.rows[0].id, comments: comments.rows };
  }
  const { rows: [lease] } = await db.query(`SELECT k.assignee FROM cards k JOIN card_runs r ON k.id=r.card_id
    WHERE k.id=$1 AND k.contract->>'runOn'=$2 AND r.id::text=$3 AND k.status='running'
    AND r.finished_at IS NULL AND r.lease_until>now() FOR UPDATE OF k,r`, [input.id,machine,input.run]);
  if (!lease) return null;
  if (input.done === undefined) {
    await db.query('SELECT board_card_heartbeat($1,$2,NULL,NULL,5)', [lease.assignee,input.id]);
  } else {
    await db.query('SELECT board_card_finish($1,$2,$3,$4,$5,NULL,NULL,NULL,NULL)', [
      lease.assignee,input.id,input.done ? 'done' : 'blocked',input.result,input.done ? null : 'tool-error',
    ]);
  }
  return { active: true };
}
