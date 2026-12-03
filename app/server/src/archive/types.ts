/** A slug in usage_hosts (a vault registers its own hosts): 'laptop', 'server', 'pi', ... */
export type Host = string;

export interface ParsedMessage {
  seq: number;
  externalId: string;
  parentExternalId: string | null;
  role: string;
  kind: string;
  ts: Date | null;
  contentText: string;
  raw: unknown;
  rawSha: string;
  isSidechain: boolean;
}

export interface SessionInput {
  source: 'claude-code' | 'hermes' | `hermes:${string}` | 'zen-agent' | 'codex' | 'agy'; // hermes:<profile> comes from agents-sync; zen-agent from its traces
  host: Host;
  externalId: string;
  parentExternalId: string | null;
  project: string | null;
  title: string | null;
  model: string | null;
  startedAt: Date | null;
  endedAt: Date | null;
  messageCount: number | null; // null = compute from archive_messages
  inputTokens: number | null;
  outputTokens: number | null;
  costUsd: number | null;
  meta: Record<string, unknown>;
  b2Path: string | null;
}

export interface LogLine {
  byteOffset: number;
  ts: Date | null;
  level: string | null;
  message: string;
}
