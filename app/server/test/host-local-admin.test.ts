import { randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';
import { afterAll, describe, expect, it } from 'vitest';
import { HostService } from '../src/hosts/service.js';
import { approvePairing, assertOwnerShell, issueEnrollmentCode, type WithService } from '../src/hosts/local-admin.js';
import { resolveCliCredentials } from '../src/hosts/owner-client.js';

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
afterAll(() => pool.end());
const setup = () => {
  const id = randomUUID();
  const service = new HostService(pool, { commands: [], machines: [{ id, enabled: true, slots: 1, commands: [] }] });
  const withService: WithService = action => action(service);
  return { id, service, withService };
};

describe('pairing from the server shell', () => {
  it('issues a code that enrolls the machine once', async () => {
    const { id, service, withService } = setup();
    const code = await issueEnrollmentCode(withService, id);
    const enrolled = await service.enroll(code);
    expect(enrolled.machine).toBe(id);
    expect(await service.authenticate(enrolled.token)).toBe(id);
    await expect(service.enroll(code)).rejects.toMatchObject({ status: 401 });
  });
  it('refuses a code for a machine the registry does not enable', async () => {
    const { withService } = setup();
    await expect(issueEnrollmentCode(withService, randomUUID())).rejects.toMatchObject({ status: 403 });
  });
  it('approves a device code only after the machine is confirmed', async () => {
    const { id, service, withService } = setup();
    const start = await service.pairStart(id);
    const asked: string[] = [];
    expect(await approvePairing(withService, start.userCode, async name => { asked.push(name); return false; }))
      .toEqual({ machine: id, approved: false });
    expect(await service.pairPoll(start.deviceCode)).toEqual({ status: 'pending' });
    expect(await approvePairing(withService, start.userCode.toLowerCase(), async () => true)).toEqual({ machine: id, approved: true });
    expect(asked).toEqual([id]);
    expect(await service.pairPoll(start.deviceCode)).toMatchObject({ status: 'approved', machine: id });
  });
  it('rejects an unknown code before asking anything', async () => {
    const { withService } = setup();
    await expect(approvePairing(withService, 'ZZZZ-ZZZZ', async () => { throw new Error('asked'); })).rejects.toMatchObject({ status: 404 });
  });
  it('refuses to run inside an agent run', () => {
    expect(() => assertOwnerShell({})).not.toThrow();
    expect(() => assertOwnerShell({ ORG_AGENT: 'forge' })).toThrow(/agent run/);
    expect(() => assertOwnerShell({ SECONDBRAIN_AGENT_TOKEN: 'hca_x' })).toThrow(/agent run/);
  });
});

describe('client credential on a paired machine', () => {
  const token = 'sbn_' + 'a'.repeat(43);
  const home = () => {
    const dir = mkdtempSync(join(tmpdir(), 'sb-client-'));
    const state = join(dir, '.config', 'secondbrain', 'host-worker');
    mkdirSync(state, { recursive: true, mode: 0o700 });
    return { dir, file: join(state, 'enrollment.json') };
  };
  it('uses the host worker enrollment when no node.json exists', () => {
    const { dir, file } = home();
    try {
      writeFileSync(file, JSON.stringify({ origin: 'https://board.example.com', machine: 'm4', token }), { mode: 0o600 });
      expect(resolveCliCredentials({ env: {}, homeDir: dir })).toEqual({ kind: 'host', origin: 'https://board.example.com', token, source: file });
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  it('prefers node.json and returns null when the machine is not paired', () => {
    const { dir, file } = home();
    try {
      expect(resolveCliCredentials({ env: {}, homeDir: dir })).toBeNull();
      writeFileSync(file, JSON.stringify({ origin: 'https://board.example.com', machine: 'm4', token }), { mode: 0o600 });
      mkdirSync(join(dir, '.secondbrain', 'node'), { recursive: true });
      const other = 'sbn_' + 'b'.repeat(43);
      writeFileSync(join(dir, '.secondbrain', 'node', 'node.json'), JSON.stringify({ origin: 'https://board.example.com', token: other }));
      expect(resolveCliCredentials({ env: {}, homeDir: dir })?.token).toBe(other);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  it('refuses an enrollment file other users can read', () => {
    const { dir, file } = home();
    try {
      writeFileSync(file, JSON.stringify({ origin: 'https://board.example.com', machine: 'm4', token }), { mode: 0o600 });
      chmodSync(file, 0o644);
      expect(() => resolveCliCredentials({ env: {}, homeDir: dir })).toThrow(/0600/);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
