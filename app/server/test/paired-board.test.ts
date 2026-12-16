import { randomUUID } from 'node:crypto';
import { afterAll, expect, it } from 'vitest';
import { pool } from '../src/db.js';
import { pairedBoard } from '../src/hosts/paired-board.js';

afterAll(() => pool.end());

it('includes only the claimed card comments in ID order and refreshes on rerun', async () => {
  const db = await pool.connect();
  await db.query('BEGIN');
  try {
    const suffix = randomUUID().replaceAll('-', '').slice(0, 12);
    const agent = 'writer-' + suffix;
    const machine = 'machine-' + suffix;
    const id = 't_' + suffix;
    const other = 't_' + randomUUID().replaceAll('-', '').slice(0, 12);
    await db.query("INSERT INTO boards(slug,name) VALUES('exo','Exo') ON CONFLICT DO NOTHING");
    await db.query("INSERT INTO org_agents(name,runtime,role,org_version) VALUES($1,'claude-code','writer','test')", [agent]);
    await db.query(`INSERT INTO cards(id,board_slug,title,body,status,assignee,created_by,contract)
      VALUES($1,'exo','Episode','Original request','ready',$2,$2,$3),
            ($4,'exo','Other','Other request','blocked',$2,$2,$3)`,
    [id, agent, JSON.stringify({ runOn: machine }), other]);
    await db.query(`INSERT INTO card_comments(card_id,author,body,created_at) VALUES
      ($1,$3,'Initial context','2030-01-02'), ($2,$3,'Unrelated comment','2030-01-01'),
      ($1,$3,'Corrected source brief','2030-01-01')`, [id, other, agent]);
    const claim = await pairedBoard(db, machine, {});
    expect(claim).toMatchObject({ id, title: 'Episode', body: 'Original request' });
    expect(claim?.comments.map((comment: { body: string }) => comment.body))
      .toEqual(['Initial context', 'Corrected source brief']);
    expect(claim?.comments[1]).toMatchObject({ author: agent, created_at: expect.any(Date) });
    await pairedBoard(db, machine, { id, run: claim!.run, done: false, result: 'Missing source' });
    await db.query("UPDATE cards SET status='ready' WHERE id=$1", [id]);
    await db.query("INSERT INTO card_comments(card_id,author,body) VALUES($1,$2,'New context')", [id, agent]);
    const retry = await pairedBoard(db, machine, {});
    expect(retry?.comments.map((comment: { body: string }) => comment.body))
      .toEqual(['Initial context', 'Corrected source brief', 'New context']);
  } finally {
    await db.query('ROLLBACK');
    db.release();
  }
});
