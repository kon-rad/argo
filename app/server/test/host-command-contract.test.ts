import { describe, expect, it } from 'vitest';
import { commandDefinition, commandRequest, hostRegistry, launchReceipt, machineDefinition, redactLog } from '@secondbrain/contracts/hosts';

it('redacts credentials and home paths from worker-reported text', () => {
  const text = redactLog('failed: Authorization: Bearer abcdefghijklmnop at /Users/someone/work with hca_' + 'A'.repeat(43) + ' and sb_session=' + 'B'.repeat(43));
  expect(text).not.toMatch(/abcdefghijklmnop|someone|AAAA|BBBB/);
  expect(text).toContain('~/work');
  expect(redactLog('x'.repeat(600))).toHaveLength(515);
});

describe('host command protocol', () => {
  it('takes typed text input without an executable or claimed identity', () => {
    const request = { command: 'word-count', requestKey: 'example', text: 'one two three' };
    expect(commandRequest.safeParse(request).success).toBe(true);
    expect(commandRequest.safeParse({ ...request, executable: '/bin/sh' }).success).toBe(false);
  });
  it('rejects references to undeclared commands', () => {
    expect(hostRegistry.safeParse({ machines: [{ id: 'sample', enabled: true, slots: 1, commands: ['missing'] }], commands: [] }).success).toBe(false);
  });
  it('accepts independent session and command permissions, plus optional RAM declared in GiB', () => {
    const machine = { id: 'sample', enabled: true, slots: 1, commands: [] };
    expect(machineDefinition.parse(machine).commands).toEqual([]);
    expect(machineDefinition.parse({ ...machine, allowAgentSessions: true, ramGiB: 1.5 })).toMatchObject({
      allowAgentSessions: true, ramGiB: 1.5, commands: [],
    });
    const command = { id: 'count', handler: 'word-count' };
    expect(commandDefinition.parse({ ...command, minRamGiB: 1.5 }).minRamGiB).toBe(1.5);
    for (const invalid of [0, -1, Infinity, '8']) {
      expect(machineDefinition.safeParse({ ...machine, ramGiB: invalid }).success).toBe(false);
      expect(commandDefinition.safeParse({ ...command, minRamGiB: invalid }).success).toBe(false);
    }
    expect(machineDefinition.safeParse({ ...machine, allowAgentSessions: 'true' }).success).toBe(false);
  });

  it('requires an observed process for the launch receipt', () => {
    expect(launchReceipt.safeParse({ attempt: 'attempt1', generation: 1 }).success).toBe(false);
  });

  it('compiles agent command grants and repository identity permissions', () => {
    const registry = {
      commands: [{ id: 'count', handler: 'word-count' }],
      agents: [{ id: 'writer', commands: ['count'], githubIdentity: 'sample-builder' }],
      repositories: [{ id: 'engine', url: 'github.com/example/engine', base: 'main' }],
      machines: [{ id: 'sample', enabled: true, slots: 1, commands: ['count'],
        tools: ['git'], servers: ['board'], repositories: [{ repo: 'engine', checkout: '/srv/engine',
          githubIdentity: 'sample-builder', credentialRef: 'builder-key', operations: ['read', 'push', 'pull-request'] }] }],
    } as const;
    expect(hostRegistry.safeParse(registry).success).toBe(true);
  });

  it.each([
    ['unknown agent command', { agents: [{ id: 'writer', commands: ['missing'] }] }],
    ['unknown repository', { machines: [{ id: 'sample', enabled: true, slots: 1, commands: [], repositories: [
      { repo: 'missing', checkout: '/srv/engine', githubIdentity: 'sample-builder', credentialRef: 'builder-key', operations: ['read'] },
    ] }] }],
    ['unknown repository identity', { repositories: [{ id: 'engine', url: 'github.com/example/engine', base: 'main' }],
      machines: [{ id: 'sample', enabled: true, slots: 1, commands: [], repositories: [
        { repo: 'engine', checkout: '/srv/engine', githubIdentity: 'unknown-builder', credentialRef: 'builder-key', operations: ['read'] },
      ] }] }],
    ['unknown repository permission', { agents: [{ id: 'writer', commands: [], githubIdentity: 'sample-builder' }],
      repositories: [{ id: 'engine', url: 'github.com/example/engine', base: 'main' }], machines: [
        { id: 'sample', enabled: true, slots: 1, commands: [], repositories: [{ repo: 'engine', checkout: '/srv/engine',
          githubIdentity: 'sample-builder', credentialRef: 'builder-key', operations: ['admin'] }] },
      ] }],
  ])('rejects %s', (_label, extra) => {
    expect(hostRegistry.safeParse({ commands: [], machines: [], ...extra }).success).toBe(false);
  });
});
