import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import type { TicketLease } from '@secondbrain/contracts/tasks';
import { claudeCodingArgs, claudeCodingLauncher, claudeCodingSettings, parseClaudeResult, resolveExecutable } from '../src/hosts/coding-worker.js';

const dir = mkdtempSync(join(tmpdir(), 'claude-launcher-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const lease = (model: string | null = 'claude-sonnet-5-5') => ({
  title: 'Fix the thing', body: 'Details', deadline: new Date(Date.now() + 3_600_000).toISOString(),
  contract: { persona: 'rune', harness: { runtime: 'claude-code', model }, limits: { minutes: 5 } },
}) as unknown as TicketLease;

const init = (id: string) => JSON.stringify({ type: 'system', subtype: 'init', session_id: id });
const result = (id: string, over: Record<string, unknown> = {}) =>
  JSON.stringify({ type: 'result', subtype: 'success', is_error: false, session_id: id, result: '{"summary":"s","tests":"t"}', ...over });

function fake(name: string, body: string) {
  const path = join(dir, name);
  writeFileSync(path, '#!/bin/sh\n' + body + '\n');
  chmodSync(path, 0o755);
  return path;
}

describe('Claude Code coding settings and arguments', () => {
  it('confines shell commands to the worktree and denies the network, .git and protected paths', () => {
    const s = claudeCodingSettings('/w/ws', ['/home/u', '/vault']);
    expect(s.sandbox).toMatchObject({ enabled: true, allowUnsandboxedCommands: false, network: { allowedDomains: [] },
      filesystem: { allowWrite: ['/w/ws'], denyRead: ['/home/u', '/vault'], denyWrite: ['/w/ws/.git', '/home/u', '/vault'] } });
    expect(s.permissions.deny).toEqual(expect.arrayContaining(['WebFetch', 'WebSearch', 'Task', 'Read(/vault/**)', 'Write(/home/u/**)', 'Edit(/w/ws/.git/**)']));
  });

  it('ignores every other settings source, never asks, and names the model from the contract', () => {
    const args = claudeCodingArgs(lease(), '/w/ws', ['/vault'], null);
    expect(args[args.indexOf('--model') + 1]).toBe('claude-sonnet-5-5');
    expect(args[args.indexOf('--setting-sources') + 1]).toBe('');
    expect(args[args.indexOf('--permission-mode') + 1]).toBe('dontAsk');
    expect(args).not.toContain('--dangerously-skip-permissions');
    expect(() => claudeCodingArgs(lease(null), '/w/ws', [], null)).toThrow('no model');
  });
});

describe('Claude Code result parsing', () => {
  it('accepts one init and one successful result in the same session', () => {
    expect(parseClaudeResult([init('a'), result('a')].join('\n'))).toMatchObject({ state: 'done', sessionId: 'a' });
  });
  it('rejects an error result, a different session and a missing result', () => {
    expect(parseClaudeResult([init('a'), result('a', { is_error: true })].join('\n')).state).toBe('error');
    expect(parseClaudeResult([init('a'), result('b')].join('\n')).state).toBe('error');
    expect(parseClaudeResult(init('a')).state).toBe('error');
  });
});

describe('Claude Code coding launcher', () => {
  const run = (exe: string) => claudeCodingLauncher({ executable: exe, persona: null, protectedPaths: ['/vault'] })(lease(), dir, new AbortController().signal);

  it('reports the native session and the bounded answer, and never gives the child an Anthropic key', async () => {
    process.env.ANTHROPIC_API_KEY = 'must-not-leak';
    const exe = fake('ok', `[ -z "$ANTHROPIC_API_KEY" ] || exit 9\necho '${init('s1')}'\necho '${result('s1')}'`);
    const launched = await run(exe);
    expect(launched.nativeSession).toBe('s1');
    await expect(launched.done).resolves.toMatchObject({ report: '{"summary":"s","tests":"t"}' });
    delete process.env.ANTHROPIC_API_KEY;
  });

  it('fails the launch when no session is announced', async () => {
    await expect(run(fake('silent', 'exit 0'))).rejects.toThrow('did not report a native session');
  });

  it('fails the run when the child exits non-zero even with a result line', async () => {
    const launched = await run(fake('bad', `echo '${init('s2')}'\necho '${result('s2')}'\nexit 3`));
    await expect(launched.done).rejects.toThrow('no verifiable native session');
  });
});

describe('runtime binary resolution', () => {
  it('finds a bare name on the worker PATH or in ~/.local/bin and fails early when absent', () => {
    fake('tool-a', 'exit 0');
    expect(resolveExecutable('tool-a', '/nonexistent', dir)).toBe(join(dir, 'tool-a'));
    expect(resolveExecutable('/abs/claude', '/nonexistent', '')).toBe('/abs/claude');
    expect(() => resolveExecutable('no-such-tool', '/nonexistent', dir)).toThrow('Cannot find no-such-tool');
  });
});

it('uses native structured output instead of a fenced report and keeps auth errors failed', () => {
  const structured = { summary: 'Changed the fixture', tests: 'Fixture verified' };
  const text = [init('schema-session'), result('schema-session', {
    result: 'fenced or explanatory text is not the data contract', structured_output: structured,
  })].join('\n');
  expect(parseClaudeResult(text)).toEqual({ state: 'done', sessionId: 'schema-session', text: JSON.stringify(structured) });
  expect(parseClaudeResult([init('schema-session'), result('schema-session', {
    is_error: true, structured_output: structured,
  })].join('\n')).state).toBe('error');
  const args = claudeCodingArgs(lease(), '/w/ws', [], null);
  expect(JSON.parse(args[args.indexOf('--json-schema') + 1]!)).toMatchObject({
    type: 'object', required: ['summary', 'tests'], additionalProperties: false,
  });
});
