import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { readHostRegistry } from '../src/hosts/config.js';
import { scaffoldHostDefinition, setupHost } from '../src/hosts/scaffold.js';

let vault: string;
beforeEach(() => { vault = mkdtempSync(join(tmpdir(), 'host-scaffold-')); });
afterEach(() => rmSync(vault, { recursive: true, force: true }));

it('generates definitions that the registry can preview independently', () => {
  const path = scaffoldHostDefinition(vault, ['machine', 'worker-1']);
  expect(path).toBe(join(vault, '.agents/org/config/machines/worker-1.yaml'));
  expect(readHostRegistry(vault)).toEqual({ machines: [{ id: 'worker-1', enabled: false, slots: 1, commands: [] }], commands: [] });
  scaffoldHostDefinition(vault, ['command', 'true', '--handler', 'word-count']);
  expect(readHostRegistry(vault).commands).toEqual([{ id: 'true', handler: 'word-count' }]);
});

it('preserves a definition the owner edited', () => {
  const args = ['machine', 'sample'];
  const path = scaffoldHostDefinition(vault, args);
  writeFileSync(path, '# owner edits\n');
  expect(() => scaffoldHostDefinition(vault, args)).toThrow(/already exists/);
  expect(readFileSync(path, 'utf8')).toBe('# owner edits\n');
});

it.each([['machine', '../escape'], ['command', 'render', '--handler', 'shell'], ['command', 'count'], ['machine', 'sample', 'extra']])(
  'rejects invalid arguments before writing (%s, %s)', (...args) => {
    expect(() => scaffoldHostDefinition(vault, args)).toThrow();
    expect(existsSync(join(vault, '.agents'))).toBe(false);
  });

it('rejects a symlinked parent directory', () => {
  symlinkSync(tmpdir(), join(vault, '.agents'));
  expect(() => scaffoldHostDefinition(vault, ['machine', 'sample'])).toThrow(/directory/);
});

it('preserves the legacy roster for migration before creating per-machine files', () => {
  const config = join(vault, '.agents/org/config');
  mkdirSync(config, { recursive: true });
  writeFileSync(join(config, 'machines.yaml'), 'machines: {}\n');
  expect(() => scaffoldHostDefinition(vault, ['machine', 'sample'])).toThrow(/legacy/);
  expect(existsSync(join(config, 'machines'))).toBe(false);
});

it('repeats setup without touching an existing definition or an agent roster file', () => {
  const first = setupHost(vault, ['sample', 'count-words', 'writer']);
  expect(first.slice(0, 2)).toEqual(['created command count-words', 'created machine sample']);
  expect(first.join('\n')).toContain('host_commands: [count-words]');
  expect(readHostRegistry(vault).machines).toEqual([{ id: 'sample', enabled: true, slots: 1, commands: ['count-words'] }]);
  const machine = join(vault, '.agents/org/config/machines/sample.yaml');
  writeFileSync(machine, 'id: sample\nenabled: true\nslots: 4\ncommands: [count-words]\n');
  expect(setupHost(vault, ['sample', 'count-words']).slice(0, 2).every(line => line.startsWith('kept '))).toBe(true);
  expect(readFileSync(machine, 'utf8')).toContain('slots: 4');
  expect(existsSync(join(vault, '.agents/org/config/agents'))).toBe(false);
});

it.each([[['sample']], [['../x', 'count']], [['sample', 'count', 'a/b']], [['a', 'b', 'c', 'd']]])(
  'rejects invalid setup arguments before writing (%j)', args => {
    expect(() => setupHost(vault, args)).toThrow();
    expect(existsSync(join(vault, '.agents'))).toBe(false);
  });
