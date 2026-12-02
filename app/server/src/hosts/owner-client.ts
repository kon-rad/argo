import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { commandDefinition, commandRequest } from '@secondbrain/contracts/hosts';

export const usage = 'exoc node list | describe <command> | submit <command> <request-key> | status <run-id> | result <run-id> | history | authorize <ticket-id> <board-run-id> <new-session-file>';
export const ownerSession = z.strictObject({
  origin: z.string().url(),
  cookie: z.string().regex(/^(?:__Host-)?sb_session=[A-Za-z0-9_-]{43}$/),
});
export const agentSession = z.strictObject({
  origin: z.string().url(),
  token: z.string().regex(/^hca_[A-Za-z0-9_-]{43}$/),
});
export const hostSession = z.strictObject({
  origin: z.string().url(),
  token: z.string().regex(/^(?:sbn_)?[A-Za-z0-9_-]{43}$/),
});
export const commandSession = z.union([ownerSession, agentSession, hostSession]);

export type ResolvedCliCredentials =
  | { kind: 'agent'; origin: string; token: string; source: 'env' }
  | { kind: 'host'; origin: string; token: string; source: string };

const nodeCredentialFile = z.object({
  origin: z.string().url().optional(),
  token: z.string().regex(/^(?:sbn_)?[A-Za-z0-9_-]{43}$/),
});

export function validatedOrigin(origin: string) {
  const server = new URL(origin);
  const local = ['127.0.0.1', '[::1]', 'localhost'].includes(server.hostname);
  if ((server.protocol !== 'https:' && !(server.protocol === 'http:' && local)) ||
      server.username || server.password || server.search || server.hash || server.pathname !== '/')
    throw new Error('Expected an HTTPS origin or loopback HTTP');
  return server;
}

function readNodeFile(home: string): { path: string; origin?: string; token: string } | null {
  const candidates = [
    join(home, '.secondbrain', 'node', 'node.json'),
    join(home, '.secondbrain', 'node.json'),
    join(home, '.secondbrain', 'host.json'),
  ];
  for (const path of candidates) {
    if (!existsSync(path)) continue;
    const raw = JSON.parse(readFileSync(path, 'utf8')) as unknown;
    const parsed = nodeCredentialFile.parse(raw);
    return { path, origin: parsed.origin, token: parsed.token };
  }
  return null;
}

/**
 * Resolves Lane-1 CLI credentials in strict priority order:
 *   1. `SECONDBRAIN_AGENT_TOKEN` (`hca_...`) from environment
 *   2. `~/.secondbrain/node/node.json` (`sbn_...`), falling back to legacy `~/.secondbrain/node.json` and `~/.secondbrain/host.json`
 * Origin is resolved from `EXOC_ORIGIN` or `SECONDBRAIN_ORIGIN`, falling back to the node credential file's `origin`.
 */
export function resolveCliCredentials(opts: { env?: NodeJS.ProcessEnv; homeDir?: string } = {}): ResolvedCliCredentials | null {
  const env = opts.env ?? process.env;
  const home = opts.homeDir ?? homedir();
  const envOriginRaw = env.EXOC_ORIGIN?.trim() || env.SECONDBRAIN_ORIGIN?.trim() || undefined;
  const envOrigin = envOriginRaw ? validatedOrigin(envOriginRaw).origin : undefined;

  const agentToken = env.SECONDBRAIN_AGENT_TOKEN?.trim();
  if (agentToken) {
    if (!/^hca_[A-Za-z0-9_-]{43}$/.test(agentToken)) {
      throw new Error('SECONDBRAIN_AGENT_TOKEN must be a valid hca_ agent token');
    }
    const origin = envOrigin ?? (() => {
      const file = readNodeFile(home);
      return file?.origin ? validatedOrigin(file.origin).origin : undefined;
    })();
    if (!origin) {
      throw new Error('Set EXOC_ORIGIN or SECONDBRAIN_ORIGIN when using SECONDBRAIN_AGENT_TOKEN');
    }
    return { kind: 'agent', origin, token: agentToken, source: 'env' };
  }

  const file = readNodeFile(home);
  if (!file) return null;
  const originRaw = envOrigin ?? file.origin;
  if (!originRaw) {
    throw new Error('Missing origin: set EXOC_ORIGIN or SECONDBRAIN_ORIGIN, or include origin in node.json');
  }
  const origin = validatedOrigin(originRaw).origin;
  return { kind: 'host', origin, token: file.token, source: file.path };
}

export async function runOwnerCommand(args: string[], session: z.infer<typeof commandSession>,
  readInput: () => Promise<string>, send: typeof fetch = fetch) {
  const credentials = commandSession.parse(session);
  const server = validatedOrigin(credentials.origin);
  const [action, id, key] = args;
  let path: string;
  let body: string | undefined;
  if (action === 'list' && args.length === 1) path = 'commands';
  else if (action === 'history' && args.length === 1) path = 'history';
  else if (action === 'describe' && args.length === 2 && commandDefinition.shape.id.safeParse(id).success) path = 'commands/' + id;
  else if (action === 'submit' && args.length === 3 && commandDefinition.shape.id.safeParse(id).success &&
      commandRequest.shape.requestKey.safeParse(key).success) {
    path = 'requests';
    body = JSON.stringify(commandRequest.parse({command: id, requestKey: key, text: await readInput()}));
  } else if ((action === 'status' || action === 'result') && args.length === 2 && z.uuid().safeParse(id).success) path = 'requests/' + id;
  else throw new Error(usage);
  const headers: Record<string, string> = { Origin: server.origin, 'Content-Type': 'application/json' };
  if ('cookie' in credentials) headers.Cookie = credentials.cookie;
  else headers.Authorization = 'Bearer ' + credentials.token;
  const response = await send(server.origin + '/api/nodes/' + path, {
    method: body ? 'POST' : 'GET', redirect: 'error', signal: AbortSignal.timeout(30_000), headers, body,
  });
  if (!response.ok) throw new Error('Host command ' + action + ' returned HTTP ' + response.status);
  const data = await response.json();
  if (action !== 'result') return data;
  const run = z.object({state: z.string(), result: z.unknown()}).parse(data);
  if (run.state !== 'succeeded') throw new Error('Run is ' + run.state + '. Use status for details.');
  return run.result;
}
