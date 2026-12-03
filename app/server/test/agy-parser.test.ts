import { execFileSync } from 'node:child_process';
import { expect, it } from 'vitest';
import { appendFileSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { agySessionIdFromPath, isAgyTranscriptPath, parseAgy, stripAgyUserRequest } from '../src/usage/agy.js';
import { buildPush } from '../src/usage/push.js';
import { expandSteps, stepFields, toolSummary } from '../src/archive/steps.js';
import { eventTime } from '../src/usage/sourceHealth.js';
import { buildLive } from '../src/usage/live.js';
import { runtimeOf } from '../src/usage/running.js';

const at1 = '2026-12-01T10:16:26Z';
const at2 = '2026-12-01T10:16:33Z';
const at3 = '2026-12-01T10:16:40Z';
const transcriptPath = '/srv/example/.gemini/antigravity-cli/brain/11111111-2222-3333-4444-555555555555/.system_generated/logs/transcript.jsonl';

const fixture = () => [
  { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: at1, content: '<USER_REQUEST>\nInspect the workspace layout\n</USER_REQUEST>' },
  {
    step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: at1,
    model: 'gemini-4-hydrogen-low', input_tokens: 1200, cache_read_tokens: 400, output_tokens: 80,
    thinking: 'Check the folder listing first.',
    tool_calls: [{ name: 'run_command', args: { CommandLine: '"ls -la"', WaitMsBeforeAsync: '5000' } }],
  },
  { step_index: 2, source: 'MODEL', type: 'GENERIC', status: 'DONE', created_at: at2, content: 'Command exited with code 0.\nREADME.md' },
  {
    step_index: 3, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: at3,
    model: 'gemini-4-hydrogen-low', input_tokens: 300, cache_read_tokens: 1600, output_tokens: 120,
    thinking: 'Ready to answer.',
    content: 'The workspace contains README.md.',
  },
];

const jsonl = (records: unknown[]) => records.map((r) => JSON.stringify(r)).join('\n') + '\n';

it('extracts conversation ids from compact transcript paths only and strips USER_REQUEST tags', () => {
  expect(isAgyTranscriptPath(transcriptPath)).toBe(true);
  expect(isAgyTranscriptPath(transcriptPath.replace('transcript.jsonl', 'transcript_full.jsonl'))).toBe(false);
  expect(agySessionIdFromPath(transcriptPath)).toBe('11111111-2222-3333-4444-555555555555');
  expect(agySessionIdFromPath('/tmp/other.jsonl')).toBeNull();
  expect(stripAgyUserRequest('<USER_REQUEST>\nHello world\n</USER_REQUEST>')).toBe('Hello world');
  expect(stripAgyUserRequest('Plain prompt')).toBe('Plain prompt');
  expect(eventTime({ created_at: at1 })).toBe('2026-12-01T10:16:26.000Z');
});

it('parses agy transcripts into session metadata, messages, calls and paired tool calls', () => {
  const parsed = parseAgy(fixture(), 'laptop-a', transcriptPath);
  expect(parsed.session).toMatchObject({
    source: 'agy',
    host: 'laptop-a',
    externalId: '11111111-2222-3333-4444-555555555555',
    title: 'Inspect the workspace layout',
    model: 'gemini-4-hydrogen-low',
    inputTokens: 1500,
    outputTokens: 200,
    costUsd: null,
  });
  expect(parsed.calls).toHaveLength(2);
  expect(parsed.calls[0]).toMatchObject({
    source: 'agy', provider: 'google', model: 'gemini-4-hydrogen-low',
    inputTokens: 1200, cacheReadTokens: 400, outputTokens: 80, tool: 'run_command',
  });
  expect(parsed.messages).toHaveLength(4);

  const promptFields = stepFields(parsed.messages[0]!.raw);
  expect(promptFields.step).toBe('prompt');

  const callFields = stepFields(parsed.messages[1]!.raw);
  expect(callFields.step).toBe('tool_call');
  expect(callFields.toolNames).toEqual(['run_command']);
  const expandedCall = expandSteps({ id: 2, role: 'assistant', kind: 'PLANNER_RESPONSE', ts: at1, raw: parsed.messages[1]!.raw, text: parsed.messages[1]!.contentText });
  expect(expandedCall.map((p) => p.step)).toEqual(['thinking', 'tool_call']);
  expect(toolSummary('run_command', expandedCall[1]!.text)).toBe('ls -la');

  const resultFields = stepFields(parsed.messages[2]!.raw);
  expect(resultFields.step).toBe('tool_result');
  expect(resultFields.toolNames).toEqual(['run_command']);
  expect(resultFields.toolCallId).toBe(expandedCall[1]!.toolCallId);

  const expandedReply = expandSteps({ id: 4, role: 'assistant', kind: 'PLANNER_RESPONSE', ts: at3, raw: parsed.messages[3]!.raw, text: parsed.messages[3]!.contentText });
  expect(expandedReply.map((p) => p.step)).toEqual(['thinking', 'response']);
  expect(expandedReply[1]!.text).toBe('The workspace contains README.md.');
});

it('pushes only compact transcript.jsonl files, redacts secrets, and replays on change', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-parser-'));
  const logs = join(dir, 'aaaa-bbbb', '.system_generated', 'logs');
  mkdirSync(logs, { recursive: true });
  const compact = join(logs, 'transcript.jsonl');
  const full = join(logs, 'transcript_full.jsonl');
  const secret = 'postgres://owner:syntheticpassword@example.invalid/db'; // public-ok: synthetic connection URI
  const rows = [
    ...fixture(),
    { step_index: 4, source: 'MODEL', type: 'GENERIC', status: 'DONE', created_at: at3, content: `${secret} API_TOKEN=brokenvalue` },
  ];
  writeFileSync(compact, jsonl(rows));
  writeFileSync(full, jsonl(rows));

  const input = { claudeProjectsDir: join(dir, 'absent'), agyBrainDir: dir, planLog: null, maxBytes: 1_000_000 };
  const first = buildPush(input, { files: {} });
  expect(first.lines).toHaveLength(1);
  const wire = JSON.parse(first.lines[0]!);
  expect(wire.t).toBe('agy');
  expect(wire.path).toBe(compact);
  expect(first.lines[0]).not.toMatch(/syntheticpassword|brokenvalue/);

  // Unchanged file is skipped; growing file with trailing newline is resent.
  expect(buildPush(input, first.next).lines).toHaveLength(0);
  appendFileSync(compact, JSON.stringify({ step_index: 5, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: at3, content: 'Follow up' }) + '\n');
  expect(buildPush(input, first.next).lines).toHaveLength(1);
});

it('detects local agy processes, reports live sessions, and reports agy status in doctor', () => {
  expect(runtimeOf('agy --model gemini-4-hydrogen-low -i hello')).toBe('agy');
  const now = new Date('2026-12-01T10:17:00Z');
  const session = { host: 'laptop-a', source: 'agy', externalId: 'fake', title: null, model: 'gemini-4-hydrogen-low', startedAt: new Date(at1), endedAt: new Date(at3), updatedAt: new Date(at3), messages: 4, input: 1500, output: 200, project: null };
  expect(buildLive([], new Map(), [session], [], 'server', now).total).toBe(1);

  const dir = mkdtempSync(join(tmpdir(), 'agy-doctor-'));
  const run = () => execFileSync(process.execPath, ['--import', 'tsx', 'server/src/cli-usage-push.ts', '--doctor'], {
    encoding: 'utf8',
    env: { ...process.env, CODEX_HOME: join(dir, 'codex'), AGY_HOME: dir, USAGE_PUSH_STATE: join(dir, 'state'), USAGE_HOST: 'laptop-a', USAGE_PUSH_HOST: 'my-server' },
  });
  expect(run()).toContain('Antigravity conversations: brain directory missing');
  const logs = join(dir, 'brain', 'sess-1', '.system_generated', 'logs');
  mkdirSync(logs, { recursive: true });
  writeFileSync(join(logs, 'transcript.jsonl'), jsonl(fixture()));
  writeFileSync(join(logs, 'transcript_full.jsonl'), jsonl(fixture()));
  expect(run()).toContain('Antigravity conversations: 1 transcript.jsonl files found');
});
