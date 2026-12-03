import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import type { TicketLease } from '@secondbrain/contracts/tasks';
import { codingTicketOptions } from '../src/hosts/ticket-poll.js';

const dirs: string[] = [];
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

describe('codingTicketOptions', () => {
  it('refuses a lease that is not a coding ticket before any launch', async () => {
    const home = mkdtempSync(join(tmpdir(), 'host-poll-'));
    dirs.push(home);
    const options = codingTicketOptions(join(home, 'vault'), home, '/nonexistent/codex');
    const lease = { contract: { kind: 'research', persona: 'example' } } as unknown as TicketLease;
    await expect(options.launcher(lease, home, new AbortController().signal)).rejects.toThrow('coding tickets only');
    expect(options.coding.stateRoot.startsWith(home)).toBe(true);
  });
});

it('wires local credential readiness into ticket preflight without exposing a value', async () => {
  const home = mkdtempSync(join(tmpdir(), 'host-credential-poll-'));
  dirs.push(home);
  const node = join(home, '.secondbrain', 'node');
  mkdirSync(node, { recursive: true, mode: 0o700 });
  const source = join(home, 'fixture-source');
  writeFileSync(source, 'EXAMPLE_VALUE=fixture-present', { mode: 0o600 });
  const map = join(node, 'credentials.json');
  writeFileSync(map, JSON.stringify({ example: { kind: 'env-file', path: source, key: 'EXAMPLE_VALUE' } }), { mode: 0o600 });
  const options = codingTicketOptions(join(home, 'vault'), home, '/nonexistent/codex');
  expect(await options.hasCredential('example')).toBe(true);
  expect(await options.hasCredential('missing')).toBe(false);
  writeFileSync(map, 'invalid-json');
  expect(await options.hasCredential('example')).toBe(false);
});
