import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import express from 'express';
import request from 'supertest';
import { expect, it } from 'vitest';
import { pool } from '../src/db.js';
import { routes } from '../src/features/nodes/routes.js';
import {
  executableReusableCommand, listReusableCommands, registerReusableCommand, unregisterReusableCommand,
} from '../src/hosts/reusable-commands.js';
import { errorHandlerFor, HttpError } from '../src/routes/http.js';

it('registers executable snapshots and rejects name traversal and replacement', async () => {
  const vault = await mkdtemp(resolve('reusable-command-fixture-'));
  try {
    const script = join(vault, 'source');
    await writeFile(script, '#!/bin/sh\nexit 0\n');
    expect(await listReusableCommands(vault)).toEqual([]);
    await registerReusableCommand(vault, 'render-test', script);
    await expect(registerReusableCommand(vault, 'render-test', script)).rejects.toMatchObject({ code: 'EEXIST' });
    await expect(registerReusableCommand(vault, '../escape', script)).rejects.toThrow();
    expect(await executableReusableCommand(vault, 'render-test')).toBe(join(vault, '.reusable-commands', 'render-test'));
    expect(await listReusableCommands(vault)).toEqual(['render-test']);
    await unregisterReusableCommand(vault, 'render-test');
    expect(await listReusableCommands(vault)).toEqual([]);
  } finally {
    await rm(vault, { recursive: true, force: true });
  }
});

it('accepts catalog updates only from a paired machine and exposes names to a session', async () => {
  const machine = 'command-catalog-fixture';
  const token = 'x'.repeat(43);
  const hash = createHash('sha256').update(token).digest('hex');
  const app = express();
  app.use(express.json());
  const sessionGate: express.RequestHandler = (req, _res, next) =>
    next(req.header('X-Test-Session') ? undefined : new HttpError(401, 'Login required'));
  for (const mount of routes({
    app, opts: {}, remote: true, vaultRoot: process.cwd(), sessionGate,
  })) {
    if (mount.path !== '/api/nodes') continue;
    if (mount.mount === 'session') app.use(mount.path, sessionGate, mount.router);
    else app.use(mount.path, mount.router);
  }
  app.use(errorHandlerFor(true));
  const endpoint = '/api/nodes/reusable-commands';
  await pool.query('INSERT INTO node_credentials (id, machine_id, token_hash) VALUES ($1, $1, $2)', [machine, hash]);
  try {
    await request(app).put(endpoint).send({ commands: ['render-test'] }).expect(401);
    await request(app).put(endpoint).set('Authorization', 'Bearer ' + token)
      .send({ commands: ['render-test'], machine: 'other' }).expect(400);
    await request(app).put(endpoint).set('Authorization', 'Bearer ' + token)
      .send({ commands: ['render-test', 'render-test'] }).expect(204);
    await request(app).get(endpoint).expect(401);
    const report = await request(app).get(endpoint).set('X-Test-Session', 'yes').expect(200);
    expect(report.body.machines).toContainEqual({
      machine, commands: ['render-test'], reported_at: expect.any(String),
    });
    await pool.query('UPDATE node_credentials SET revoked_at = now() WHERE id = $1', [machine]);
    await request(app).put(endpoint).set('Authorization', 'Bearer ' + token)
      .send({ commands: [] }).expect(401);
    const revoked = await request(app).get(endpoint).set('X-Test-Session', 'yes').expect(200);
    expect(revoked.body.machines).not.toContainEqual(expect.objectContaining({ machine }));
  } finally {
    await pool.query('DELETE FROM node_reusable_commands WHERE machine = $1', [machine]);
    await pool.query('DELETE FROM node_credentials WHERE id = $1', [machine]);
  }
});
