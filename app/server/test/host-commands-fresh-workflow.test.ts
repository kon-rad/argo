import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import request from 'supertest';
import { afterAll, expect, it } from 'vitest';
import { pool } from '../src/db.js';
import { createApp } from '../src/app.js';
import { hashPassword } from '../src/auth/password.js';
import { codeAt, currentStep, generateSecret } from '../src/auth/totp.js';
import { createToken } from '../src/features/board/service/index.js';
import { setupHost } from '../src/hosts/scaffold.js';
import { runHostCommandOnce } from '../src/hosts/worker.js';

afterAll(() => pool.end());

// A fresh vault with generic names: repeatable setup, a granted agent that runs the three-word sample through
// the same API the Commands page reads, then the grant is removed and every agent route denies it.
it('runs the fresh-vault and fresh-agent sample workflow and enforces grant removal', async () => {
  await pool.query('DELETE FROM auth_totp_state');
  const vaultRoot = await mkdtemp(join(tmpdir(), 'host-fresh-'));
  try {
    const uid = randomUUID().slice(0, 8);
    const machine = 'sample-host-' + uid, command = 'count-words', agent = 'writer-' + uid, ticket = 't_' + uid;
    const first = setupHost(vaultRoot, [machine, command, agent]);
    expect(first.slice(0, 2)).toEqual([`created command ${command}`, `created machine ${machine}`]);
    const config = join(vaultRoot, '.agents/org/config');
    const machineFile = join(config, 'machines', machine + '.yaml');
    await writeFile(machineFile, (await readFile(machineFile, 'utf8')) + '# owner note\n');
    const before = await readFile(machineFile, 'utf8');
    expect(setupHost(vaultRoot, [machine, command, agent]).slice(0, 2)).toEqual([
      `kept command ${command} (already exists, not modified)`, `kept machine ${machine} (already exists, not modified)`]);
    expect(await readFile(machineFile, 'utf8')).toBe(before);
    await mkdir(join(config, 'agents'));
    const agentFile = join(config, 'agents', agent + '.yaml');
    await writeFile(agentFile, `host_commands: [${command}]\n`);

    const password = randomUUID(), totpSecret = generateSecret(), origin = 'https://board.example';
    const app = createApp({ vaultRoot, modules: new Set(['host-pilot']), deployment: 'server',
      auth: { passwordHash: await hashPassword(password), totpSecret, publicOrigin: origin, secureCookie: false } });
    const api = '/api/host-pilot/';
    const owner = request.agent(app);
    await owner.post('/api/auth/login').set('Origin', origin)
      .send({ password, code: codeAt(totpSecret, currentStep(Date.now())) }).expect(200);
    const apply = async () => {
      const preview = await owner.post(api + 'registry/preview').set('Origin', origin).expect(200);
      await owner.post(api + 'registry/apply').set('Origin', origin)
        .send({ baseRevision: preview.body.baseRevision, revision: preview.body.revision }).expect(200);
    };
    await apply();

    // Owner view: the full registry, including who may request the command and that no host has polled yet.
    const ownerCatalog = await owner.get(api + 'commands').expect(200);
    const ownerEntry = ownerCatalog.body.commands.find((c: { id: string }) => c.id === command);
    expect(ownerEntry).toMatchObject({ availability: 'offline', grantedTo: [agent],
      hosts: [{ id: machine, online: false, lastSeen: null, freeSlots: 1 }] });

    const issued = await owner.post(api + 'enrollment-codes').set('Origin', origin).send({ machine }).expect(200);
    const enrolled = await request(app).post(api + 'enroll').send(issued.body).expect(200);
    const hostAuth = 'Bearer ' + enrolled.body.token;
    await request(app).post(api + 'poll').set('Authorization', hostAuth).send({}).expect(200);

    // The agent: a running board claim exchanged for a short-lived command grant.
    await pool.query("INSERT INTO boards(slug,name) VALUES('exo','Exo') ON CONFLICT DO NOTHING");
    await pool.query("INSERT INTO org_agents(name,runtime,role,org_version) VALUES($1,'session','fixture','test')", [agent]);
    await pool.query("INSERT INTO cards(id,board_slug,title,status,assignee,created_by) VALUES($1,'exo','fixture','running',$2,$2)", [ticket, agent]);
    const { rows: [run] } = await pool.query(
      "INSERT INTO card_runs(card_id,agent_name,runtime,lease_until) VALUES($1,$2,'session',now()+interval '1 hour') RETURNING id", [ticket, agent]);
    const board = await createToken(agent);
    const grant = await request(app).post(api + 'agent-grants').set('Authorization', 'Bearer ' + board.token)
      .send({ ticket, run: String(run.id) }).expect(200);
    const as = { Authorization: 'Bearer ' + grant.body.token };

    const agentCatalog = await request(app).get(api + 'commands').set(as).expect(200);
    expect(agentCatalog.body.commands).toHaveLength(1);
    expect(agentCatalog.body.commands[0]).toMatchObject({ id: command, availability: 'available' });
    expect(agentCatalog.body.commands[0]).not.toHaveProperty('grantedTo');
    expect(agentCatalog.body.commands[0].inputSchema).toBeTruthy();

    const bytes = Buffer.from('one two three');
    const sha = (data: Buffer) => createHash('sha256').update(data).digest('hex');
    const staged = await request(app).post(api + 'artifacts').set(as).type('application/octet-stream')
      .set('x-content-sha256', sha(bytes)).send(bytes).expect(200);
    const submitted = await request(app).post(api + 'requests').set(as)
      .send({ command, requestKey: 'sample-' + uid, input: staged.body }).expect(200);
    const server = app.listen(0, '127.0.0.1');
    try {
      await once(server, 'listening');
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('missing port');
      expect(await runHostCommandOnce('http://127.0.0.1:' + address.port, enrolled.body.token)).toBe(true);
    } finally { server.close(); }

    const status = await request(app).get(api + 'requests/' + submitted.body.id).set(as).expect(200);
    expect(status.body).toMatchObject({ state: 'succeeded', machine, result: { count: 3 } });
    const output = await request(app).get(api + 'requests/' + submitted.body.id + '/output').set(as).expect(200);
    expect(JSON.parse(output.body.toString())).toEqual({ count: 3 });
    expect(status.body.result.output.sha256).toBe(sha(output.body));

    // The page's history: ticket, machine, attempt, timestamps, delivered state and the output reference.
    const agentHistory = await request(app).get(api + 'history').set(as).expect(200);
    expect(agentHistory.body.runs).toHaveLength(1);
    expect(agentHistory.body.runs[0]).toMatchObject({ id: submitted.body.id, parentTicket: ticket, machine, delivery: 'delivered',
      failurePhase: null, requester: expect.any(String), input: staged.body, output: status.body.result.output });
    expect(agentHistory.body.runs[0].attempt).toEqual(expect.any(String));
    expect(agentHistory.body.runs[0].finishedAt).toEqual(expect.any(String));
    const ownerHistory = await owner.get(api + 'history').query({ ticket }).expect(200);
    expect(ownerHistory.body.runs.map((r: { id: string }) => r.id)).toEqual([submitted.body.id]);

    // A second request waits in the queue while the owner removes the agent's grant and applies it.
    const queued = await request(app).post(api + 'requests').set(as)
      .send({ command, requestKey: 'queued-' + uid, text: 'one two three' }).expect(200);
    await writeFile(agentFile, 'host_commands: []\n');
    await apply();

    // Denial: no inventory, no history, no result, no submission, and the queued request never launches.
    const denied = await request(app).get(api + 'commands').set(as).expect(200);
    expect(denied.body.commands).toEqual([]);
    const described = await request(app).get(api + 'commands/' + command).set(as).expect(404);
    expect(JSON.stringify(described.body)).not.toContain(machine);
    await request(app).post(api + 'requests').set(as)
      .send({ command, requestKey: 'late-' + uid, text: 'one two three' }).expect(403);
    await request(app).get(api + 'requests/' + submitted.body.id).set(as).expect(404);
    await request(app).get(api + 'requests/' + submitted.body.id + '/output').set(as).expect(404);
    expect((await request(app).get(api + 'history').set(as).expect(200)).body.runs).toEqual([]);
    const poll = await request(app).post(api + 'poll').set('Authorization', hostAuth).send({}).expect(200);
    expect(poll.body.lease).toBeNull();
    const failed = (await owner.get(api + 'history').query({ ticket }).expect(200)).body.runs
      .find((r: { id: string }) => r.id === queued.body.id);
    expect(failed).toMatchObject({ state: 'failed', delivery: 'failed', failurePhase: 'authorization', startedAt: null });
    expect(failed.failureReason).toMatch(/permission/i);
    // The owner's registry view still shows the command with no grants, and the earlier run stays in history.
    const afterOwner = (await owner.get(api + 'commands').expect(200)).body.commands[0];
    expect(afterOwner.grantedTo).toEqual([]);
  } finally {
    await rm(vaultRoot, { recursive: true, force: true });
  }
}, 60_000);
