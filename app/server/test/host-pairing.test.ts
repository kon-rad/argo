import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';
import { afterAll, describe, expect, it } from 'vitest';
import { HostService, normalizeUserCode } from '../src/hosts/service.js';
import { pairWorker, readEnrollment } from '../src/hosts/lifecycle.js';

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
afterAll(() => pool.end());
const machine = () => randomUUID();
const service = (ids: string[]) => new HostService(pool, {
  commands: [], machines: ids.map(id => ({ id, enabled: true, slots: 1, commands: [] })),
});

describe('device-code pairing', () => {
  it('hands the credential over once, only after the owner approves', async () => {
    const id = machine();
    const svc = service([id]);
    const start = await svc.pairStart(id);
    expect(start.userCode).toMatch(/^[A-HJKMNP-Z2-9]{4}-[A-HJKMNP-Z2-9]{4}$/);
    expect(await svc.pairPoll(start.deviceCode)).toEqual({ status: 'pending' });
    expect(await svc.pairLookup(start.userCode.toLowerCase())).toEqual({ machine: id, approved: false });
    await svc.pairApprove(normalizeUserCode(start.userCode));
    const done = await svc.pairPoll(start.deviceCode);
    expect(done).toMatchObject({ status: 'approved', machine: id });
    if (done.status !== 'approved') throw new Error('unreachable');
    expect(await svc.authenticate(done.token)).toBe(id);
    await expect(svc.pairPoll(start.deviceCode)).rejects.toMatchObject({ status: 410 });
    await expect(svc.pairStart(id)).rejects.toMatchObject({ status: 409 });
  });
  it('refuses unknown or expired codes and a wrong device code', async () => {
    const id = machine();
    const svc = service([id]);
    await expect(svc.pairApprove('ZZZZ-ZZZZ')).rejects.toMatchObject({ status: 404 });
    await expect(svc.pairPoll('A'.repeat(43))).rejects.toMatchObject({ status: 410 });
    const start = await svc.pairStart(id);
    await pool.query("UPDATE hc_pair SET expires_at=now()-interval '1 second' WHERE machine=$1", [id]);
    await expect(svc.pairApprove(start.userCode)).rejects.toMatchObject({ status: 404 });
    await expect(svc.pairPoll(start.deviceCode)).rejects.toMatchObject({ status: 410 });
  });
  it('a new pairing replaces the earlier one, and an unknown machine cannot pair', async () => {
    const id = machine();
    const svc = service([id]);
    const first = await svc.pairStart(id);
    const second = await svc.pairStart(id);
    await expect(svc.pairApprove(first.userCode)).rejects.toMatchObject({ status: 404 });
    await svc.pairApprove(second.userCode);
    await expect(svc.pairPoll(first.deviceCode)).rejects.toMatchObject({ status: 410 });
    await expect(service([]).pairStart(machine())).rejects.toMatchObject({ status: 403 });
  });
  it('revoking a machine drops its pending pairing', async () => {
    const id = machine();
    const svc = service([id]);
    const start = await svc.pairStart(id);
    await svc.revoke(id);
    await expect(svc.pairApprove(start.userCode)).rejects.toMatchObject({ status: 404 });
  });
});

describe('pairWorker', () => {
  it('shows the code, polls until approved and writes a private enrollment', async () => {
    const home = mkdtempSync(join(tmpdir(), 'host-pair-'));
    try {
      let polls = 0;
      const shown: string[] = [];
      const send = (async (input: URL) => {
        if (input.pathname.endsWith('/pair/start')) return Response.json({ deviceCode: 'd'.repeat(43), userCode: 'ABCD-2345', expiresIn: 600, interval: 1 });
        polls += 1;
        return Response.json(polls < 3 ? { status: 'pending' } : { status: 'approved', machine: 'sample', token: 'tok' });
      }) as unknown as typeof fetch;
      const name = await pairWorker(home, 'https://board.example', 'sample', info => shown.push(info.userCode + ' ' + info.approveUrl), send, async () => {});
      expect(name).toBe('sample');
      expect(shown).toEqual(['ABCD-2345 https://board.example/pair?code=ABCD-2345']);
      expect(readEnrollment(home)).toEqual({ origin: 'https://board.example', machine: 'sample', token: 'tok' });
      expect(statSync(join(home, '.config', 'secondbrain', 'host-worker', 'enrollment.json')).mode & 0o777).toBe(0o600);
    } finally { rmSync(home, { recursive: true, force: true }); }
  });
  it('leaves nothing behind when the code expires, so pairing can be retried', async () => {
    const home = mkdtempSync(join(tmpdir(), 'host-pair-'));
    try {
      const send = (async (input: URL) => input.pathname.endsWith('/pair/start')
        ? Response.json({ deviceCode: 'd'.repeat(43), userCode: 'ABCD-2345', expiresIn: 600, interval: 1 })
        : new Response(null, { status: 410 })) as unknown as typeof fetch;
      await expect(pairWorker(home, 'https://board.example', 'sample', () => {}, send, async () => {})).rejects.toThrow(/expired/);
      expect(() => readEnrollment(home)).toThrow();
      const ok = (async (input: URL) => input.pathname.endsWith('/pair/start')
        ? Response.json({ deviceCode: 'd'.repeat(43), userCode: 'ABCD-2345', expiresIn: 600, interval: 1 })
        : Response.json({ status: 'approved', machine: 'sample', token: 'tok' })) as unknown as typeof fetch;
      expect(await pairWorker(home, 'https://board.example', 'sample', () => {}, ok, async () => {})).toBe('sample');
    } finally { rmSync(home, { recursive: true, force: true }); }
  });
});
