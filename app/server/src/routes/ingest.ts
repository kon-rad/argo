import { healthSchema } from '../usage/health-wire.js';
import { recordHealth } from '../usage/health.js';
import express, { Router, type Request } from 'express';
import { authenticateHostToken, sha256Hex, type QueryableDb } from '../auth/principal.js';
import { pool } from '../db.js';
import { BatchError, batchSchema, ingestBatch } from '../ingest/batch.js';
import { findDevice } from '../ingest/devices.js';
import type { WireBatch } from '../ledger/types.js';
import { HttpError, wrap } from './http.js';

async function resolveIngestDevice(db: QueryableDb, token: string): Promise<{ id: number; host: string } | null> {
  if (token.startsWith('sbn_')) {
    const hostPrincipal = await authenticateHostToken(db, token);
    if (!hostPrincipal) return null;
    const tokenHash = sha256Hex(token);
    await db.query(`INSERT INTO usage_hosts (slug) VALUES ($1) ON CONFLICT (slug) DO NOTHING`, [hostPrincipal.machineId]);
    const { rows } = await db.query<{ id: number; host: string }>(
      `INSERT INTO ingest_devices (host, label, token_hash)
       VALUES ($1, $2, $3)
       ON CONFLICT (token_hash) DO UPDATE SET last_seen_at = now()
       RETURNING id, host`,
      [hostPrincipal.machineId, `node:${hostPrincipal.machineId}`, tokenHash],
    );
    if (rows[0]) return { id: Number(rows[0].id), host: rows[0].host };
    return { id: 0, host: hostPrincipal.machineId };
  }
  return findDevice(token);
}

/**
 * POST /api/ingest/batch: a machine's agent ledger posts its rows here (gzip JSON,
 * bearer device token `sbd_` or paired host token `sbn_`). Mounted before the session gate:
 * the token is the only credential, and it decides the host. 422 means "this batch is
 * malformed, split it"; 401 "this token is not live"; anything else is retried.
 */
export function ingestRouter(db: QueryableDb = pool): Router {
  const router = Router();
  router.post(
    '/batch',
    // The token first: nobody without one gets a 64 MB (decompressed) body parsed.
    wrap(async (req, res) => {
      const m = /^Bearer (\S+)$/.exec(req.headers.authorization ?? '');
      const device = m ? await resolveIngestDevice(db, m[1]!) : null;
      if (!device) throw new HttpError(401, 'bad, revoked or missing device token');
      res.locals.device = device;
    }, true),
    express.json({ limit: '64mb' }),
    wrap(async (req: Request, res) => {
      const device = res.locals.device as { id: number; host: string };
      const parsed = batchSchema.safeParse(req.body);
      if (!parsed.success) {
        throw new HttpError(422, `invalid batch: ${parsed.error.issues.slice(0, 5).map((i) => `${i.path.join('.')} ${i.message}`).join('; ')}`);
      }
      try {
        res.json(await ingestBatch(device, parsed.data as WireBatch));
      } catch (err) {
        if (err instanceof BatchError) throw new HttpError(422, err.message);
        // Postgres data exceptions (22xxx) and constraint violations (23xxx) are about the rows, not the server.
        const code = (err as { code?: unknown })?.code;
        if (typeof code === 'string' && /^2[23]/.test(code)) throw new HttpError(422, `rejected by the database (SQLSTATE ${code})`);
        throw err;
      }
    }),
  );
  router.post('/health', wrap(async (req, res) => {
    const m = /^Bearer (\S+)$/.exec(req.headers.authorization ?? '');
    const device = m ? await resolveIngestDevice(db, m[1]!) : null;
    if (!device) throw new HttpError(401, 'bad, revoked or missing device token');
    res.locals.device = device;
  }, true), express.json({ limit: '16kb' }), wrap(async (req, res) => {
    const parsed = healthSchema.safeParse(req.body);
    if (!parsed.success) throw new HttpError(422, 'invalid collection health');
    try { await recordHealth(res.locals.device.host, parsed.data); }
    catch (err) { if ((err as Error).message === 'health clock ahead') throw new HttpError(422, 'health clock ahead'); throw err; }
    res.json({ ok: true });
  }));
  return router;
}
