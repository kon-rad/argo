import express from 'express';
import request from 'supertest';
import { afterAll, beforeEach, expect, it } from 'vitest';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pool } from '../src/db.js';
import { importOrg } from '../src/org.js';
import { createToken } from '../src/board.js';
import { boardRouter } from '../src/features/board/routes.js';
import { remoteMain } from '../src/features/board/cli-remote.js';
import { HttpError, errorHandlerFor } from '../src/routes/http.js';
import { truncateAll } from './helpers.js';

const registry = {
  commands: [], environmentProfiles: [{ id: 'research', tools: ['node'] }],
  machines: [{ id: 'worker-a', enabled: true, slots: 1, commands: [], tools: ['node'],
    runtimes: ['claude-code'], taskKinds: ['vault'], environments: ['research'] }],
};
const contract = {
  version: 1, kind: 'vault', kindVersion: 1, persona: 'analyst',
  targetMachine: 'worker-a', harness: { runtime: 'claude-code', model: 'example-model' },
  capabilities: ['node'], workspace: { type: 'temp-readonly' }, environment: { profile: 'research' },
  credentialRefs: [], vault: { read: ['Areas/example'], write: [] }, limits: { minutes: 10 },
};
function app(active: Record<string, unknown> = registry) {
  const app = express();
  app.use(express.json());
  app.use('/api/board', boardRouter({ owner: 'owner', getRegistry: () => active as typeof registry,
    sessionGate: (_req, _res, next) => next(new HttpError(401, 'Login required')) }));
  app.use(errorHandlerFor(true));
  return app;
}
beforeEach(async () => {
  await truncateAll();
  await importOrg({
    version: 'execution-test', company: 'Example', ceo: 'owner',
    agents: { owner: { runtime: 'human', role: 'Owner', channels: ['*'] },
      analyst: { runtime: 'claude-code', role: 'Analyst', team: 'research', reports_to: 'owner' } },
    teams: { research: { name: 'Research', lead: 'analyst' } }, channels: {},
  });
  await pool.query("INSERT INTO boards(slug,name) VALUES('exo','Exo') ON CONFLICT DO NOTHING");
  await pool.query("INSERT INTO cards(id,board_slug,title,status,assignee,created_by,work_type) VALUES('t_abcdef12','exo','Execution fixture','blocked','analyst','owner','research')");
});
afterAll(() => pool.end());

it('registers through the owner HTTPS door, preserves immutability and reports malformed input', async () => {
  const token = (await createToken('owner', 'owner fixture')).token;
  const a = app();
  const post = (value: unknown) => request(a).post('/api/board/cards/t_abcdef12/execution')
    .set('Authorization', 'Bearer ' + token).send(value);
  const first = await post(contract).expect(200);
  expect(first.body).toMatchObject({ created: true, digest: expect.any(String) });
  expect((await post(contract).expect(200)).body).toEqual({ ...first.body, created: false });
  await post({ ...contract, limits: { minutes: 11 } }).expect(409);
  await post({ ...contract, arbitrarySecret: 'refused' }).expect(400);
  const stored = (await pool.query("SELECT contract FROM hc_task_contracts WHERE card_id='t_abcdef12'")).rows[0];
  expect(stored.contract.targetMachine).toBe('worker-a');
});
it('denies anonymous requests and non-owner board tokens before registering a contract', async () => {
  await request(app()).post('/api/board/cards/t_abcdef12/execution').send(contract).expect(401);
  const token = (await createToken('analyst', 'agent fixture')).token;
  await request(app()).post('/api/board/cards/t_abcdef12/execution')
    .set('Authorization', 'Bearer ' + token).send(contract).expect(403);
  expect((await pool.query("SELECT 1 FROM hc_task_contracts WHERE card_id='t_abcdef12'")).rowCount).toBe(0);
});
it('the client sends the execution contract over HTTPS without opening a database', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'execution-cli-'));
  try {
    const path = join(dir, 'contract.json');
    writeFileSync(path, JSON.stringify(contract));
    const calls: { url: string; body: unknown }[] = [];
    const fetchFn: typeof fetch = async (input, init) => {
      calls.push({ url: String(input), body: JSON.parse(String(init?.body)) });
      return new Response(JSON.stringify({ digest: 'fixture-digest', created: true }), { status: 200 });
    };
    const output: string[] = [];
    expect(await remoteMain(['execution', 't_abcdef12', path, '--json'], s => output.push(s),
      { BOARD_URL: 'https://example.test', BOARD_TOKEN: 'owner-fixture' }, fetchFn)).toBe(0);
    expect(calls).toEqual([{ url: 'https://example.test/api/board/cards/t_abcdef12/execution', body: contract }]);
    expect(JSON.parse(output[0]!)).toEqual({ digest: 'fixture-digest', created: true });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

it('lets a roster member register a contract when the registry policy is advisory, and still refuses anonymous callers', async () => {
  const token = (await createToken('analyst', 'analyst fixture')).token;
  const a = app({ ...registry, policy: { enforcement: 'advisory' } });
  const post = (auth?: string) => {
    const call = request(a).post('/api/board/cards/t_abcdef12/execution');
    return (auth ? call.set('Authorization', 'Bearer ' + auth) : call).send(contract);
  };
  await post().expect(401);
  expect((await post(token).expect(200)).body).toMatchObject({ created: true });
  const stored = (await pool.query("SELECT registered_by FROM hc_task_contracts WHERE card_id='t_abcdef12'")).rows[0];
  expect(stored.registered_by).toBe('analyst');
});
