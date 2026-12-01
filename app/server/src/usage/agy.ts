import { sha256 } from '../archive/clean.js';
import type { Host, ParsedMessage, SessionInput } from '../archive/types.js';
import type { UsageCall } from './types.js';

type Obj = Record<string, any>;
const obj = (x: unknown): Obj => x && typeof x === 'object' && !Array.isArray(x) ? x as Obj : {};
const str = (x: unknown): string | null => typeof x === 'string' && x.length > 0 ? x : null;
const count = (x: unknown): number => typeof x === 'number' && Number.isSafeInteger(x) && x >= 0 ? x : 0;
const date = (x: unknown): Date | null => typeof x === 'string' && Number.isFinite(Date.parse(x)) ? new Date(x) : null;

const AGY_LOG_SUFFIX = '/.system_generated/logs/transcript.jsonl';

/** True when a path is an Antigravity CLI compact session transcript (skipping transcript_full.jsonl and chunks). */
export function isAgyTranscriptPath(path: string): boolean {
  return path.replaceAll('\\', '/').endsWith(AGY_LOG_SUFFIX);
}

/** Extract the conversation UUID/slug from `<brain>/<id>/.system_generated/logs/transcript.jsonl`. */
export function agySessionIdFromPath(path: string): string | null {
  const norm = path.replaceAll('\\', '/');
  if (!norm.endsWith(AGY_LOG_SUFFIX)) return null;
  const prefix = norm.slice(0, -AGY_LOG_SUFFIX.length);
  const seg = prefix.split('/').pop() ?? '';
  return /^[A-Za-z0-9._-]{1,128}$/.test(seg) ? seg : null;
}

/** Strip Antigravity's `<USER_REQUEST>...</USER_REQUEST>` wrapper around user turns. */
export function stripAgyUserRequest(text: string): string {
  const m = /^\s*<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>\s*$/.exec(text);
  return m ? m[1]! : text;
}

/**
 * Parse a complete prefix of an Antigravity CLI (`agy`) `transcript.jsonl`, replayed on change.
 * Each `PLANNER_RESPONSE` carries disjoint `input_tokens`, `cache_read_tokens` and `output_tokens`
 * for that single model call, and optional `tool_calls` answered by subsequent `GENERIC` steps.
 */
export function parseAgy(records: unknown[], host: Host, path?: string): {
  session: SessionInput | null;
  messages: ParsedMessage[];
  calls: UsageCall[];
} {
  const sid = path ? agySessionIdFromPath(path) : null;
  if (!sid || !records.length) return { session: null, messages: [], calls: [] };

  let model: string | null = null;
  let title: string | null = null;
  let started: Date | null = null;
  let ended: Date | null = null;
  let totalInput = 0;
  let totalCacheRead = 0;
  let totalOutput = 0;
  let totalThinking = 0;

  const messages = new Map<string, ParsedMessage>();
  const calls = new Map<string, UsageCall>();
  const pendingTools: Array<{ id: string; name: string }> = [];

  for (const [seq, v] of records.entries()) {
    const r = obj(v);
    const type = str(r.type);
    if (!type) continue;
    const stepIdx = typeof r.step_index === 'number' && Number.isSafeInteger(r.step_index) ? r.step_index : seq;
    const ts = date(r.created_at ?? r.timestamp);
    if (ts) {
      if (!started || ts < started) started = ts;
      if (!ended || ts > ended) ended = ts;
    }

    const externalId = `${sid}:${stepIdx}`;

    if (type === 'USER_INPUT') {
      const content = stripAgyUserRequest(str(r.content) ?? '');
      const raw = { ...r, harness: 'agy' };
      messages.set(externalId, {
        seq, externalId, parentExternalId: null, role: 'user', kind: type,
        ts, contentText: content, raw, rawSha: sha256(JSON.stringify(raw)), isSidechain: false,
      });
      if (!title && content.trim()) title = content.trim().slice(0, 160);
      continue;
    }

    if (type === 'PLANNER_RESPONSE') {
      const recModel = str(r.model);
      if (recModel) model = recModel;
      const toolCalls = Array.isArray(r.tool_calls) ? r.tool_calls.map(obj) : [];
      const tcIds: string[] = [];
      for (const [i, tc] of toolCalls.entries()) {
        const tcId = `${sid}:${stepIdx}:tc:${i}`;
        tcIds.push(tcId);
        pendingTools.push({ id: tcId, name: str(tc.name) ?? 'tool' });
      }
      const content = str(r.content)
        ?? str(r.thinking)
        ?? (toolCalls.length ? toolCalls.map((tc) => str(tc.name) ?? 'tool').join(', ') : '');
      const raw = { ...r, harness: 'agy', ...(tcIds.length ? { _tool_call_ids: tcIds } : {}) };
      messages.set(externalId, {
        seq, externalId, parentExternalId: null, role: 'assistant', kind: type,
        ts, contentText: content, raw, rawSha: sha256(JSON.stringify(raw)), isSidechain: false,
      });

      const inputTokens = count(r.input_tokens);
      const cacheReadTokens = count(r.cache_read_tokens);
      const outputTokens = count(r.output_tokens);
      const thinkingTokens = count(r.thinking_tokens);
      if (ts && (inputTokens || cacheReadTokens || outputTokens)) {
        totalInput += inputTokens;
        totalCacheRead += cacheReadTokens;
        totalOutput += outputTokens;
        totalThinking += thinkingTokens;
        calls.set(externalId, {
          source: 'agy', host, callId: externalId, requestId: null, sessionExternalId: sid,
          messageExternalId: externalId, ts, model: recModel ?? model ?? 'unknown', entrypoint: 'cli',
          cwd: null, isSidechain: false, inputTokens, cacheReadTokens, cacheWriteTokens: 0,
          outputTokens, thinkingTokens, webSearchRequests: 0,
          tool: toolCalls.length ? (str(toolCalls[0]!.name) ?? null) : null,
          action: null, provider: 'google', costUsd: null,
        });
      }
      continue;
    }

    if (type === 'GENERIC') {
      const matched = pendingTools.shift() ?? null;
      const content = str(r.content) ?? '';
      const raw = {
        ...r,
        harness: 'agy',
        ...(matched ? { _tool_call_id: matched.id, _tool_name: matched.name } : {}),
      };
      messages.set(externalId, {
        seq, externalId, parentExternalId: matched?.id ?? null, role: 'tool', kind: type,
        ts, contentText: content, raw, rawSha: sha256(JSON.stringify(raw)), isSidechain: false,
      });
      continue;
    }

    const content = str(r.content) ?? '';
    const raw = { ...r, harness: 'agy' };
    messages.set(externalId, {
      seq, externalId, parentExternalId: null, role: 'system', kind: type,
      ts, contentText: content, raw, rawSha: sha256(JSON.stringify(raw)), isSidechain: false,
    });
  }

  if (!messages.size) return { session: null, messages: [], calls: [] };

  return {
    messages: [...messages.values()],
    calls: [...calls.values()],
    session: {
      source: 'agy', host, externalId: sid, parentExternalId: null, project: null, title, model,
      startedAt: started, endedAt: ended, messageCount: messages.size,
      inputTokens: calls.size ? totalInput : null,
      outputTokens: calls.size ? totalOutput : null,
      costUsd: null, b2Path: null,
      meta: {
        billing_provider: 'google',
        entrypoint: 'cli',
        api_call_count: calls.size,
        cache_read_tokens: totalCacheRead,
        reasoning_tokens: totalThinking,
        counters: 'available-only',
      },
    },
  };
}
