import { existsSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { commandDefinition, commandRequest } from '@secondbrain/contracts/hosts';

export const usage = 'exoc node list | catalog [--persona <id>] | preflight [<card-id>] [--persona <id>] [--type <type>] [--subtype <subtype>] [--repo <id>] [--environment <id>] | describe <command> | submit <command> <request-key> | status <run-id> | result <run-id> | history | authorize <ticket-id> <board-run-id> <new-session-file>';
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
  return readWorkerEnrollment(home);
}

/**
 * A machine paired with `secondbrain host pair` or `host enroll` already holds its identity in the worker's
 * enrollment file. Use it as the client credential so a paired machine needs no second file.
 */
function readWorkerEnrollment(home: string): { path: string; origin?: string; token: string } | null {
  const path = join(home, '.config', 'secondbrain', 'host-worker', 'enrollment.json');
  if (!existsSync(path)) return null;
  const stat = statSync(path);
  if (!stat.isFile() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) || stat.size > 8192) {
    throw new Error('Host enrollment file requires private owner permissions (0600): ' + path);
  }
  const parsed = nodeCredentialFile.safeParse(JSON.parse(readFileSync(path, 'utf8')) as unknown);
  if (!parsed.success) throw new Error('Host enrollment file is not a usable client credential: ' + path);
  return { path, origin: parsed.data.origin, token: parsed.data.token };
}

export const missingCredentialMessage =
  'No client credential on this machine. Pair it once with `secondbrain host pair <origin> <machine>` ' +
  '(the paired identity is then used automatically), or set SECONDBRAIN_AGENT_TOKEN and SECONDBRAIN_ORIGIN for an agent run.';

/**
 * Resolves Lane-1 CLI credentials in strict priority order:
 *   1. `SECONDBRAIN_AGENT_TOKEN` (`hca_...`) from environment
 *   2. `~/.secondbrain/node/node.json` (`sbn_...`), falling back to legacy `~/.secondbrain/node.json` and `~/.secondbrain/host.json`
 *   3. The host worker's own enrollment, `~/.config/secondbrain/host-worker/enrollment.json`, written by `host pair` and `host enroll`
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

export function parsePreflightArgs(args: readonly string[]): {
  params: URLSearchParams;
  cardId?: string;
  json: boolean;
} {
  const params = new URLSearchParams();
  let cardId: string | undefined;
  let type: string | undefined;
  let subtype: string | undefined;
  let json = false;

  for (let i = 1; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '--json') {
      json = true;
    } else if (arg === '--persona' && args[i + 1]) {
      params.set('persona', args[++i]!);
    } else if (arg === '--type' && args[i + 1]) {
      type = args[++i]!;
    } else if (arg === '--subtype' && args[i + 1]) {
      subtype = args[++i]!;
    } else if (arg === '--repo' && args[i + 1]) {
      params.set('repo', args[++i]!);
    } else if (arg === '--environment' && args[i + 1]) {
      params.set('environment', args[++i]!);
    } else if ((arg === '--machine' || arg === '--target-machine') && args[i + 1]) {
      params.set('targetMachine', args[++i]!);
    } else if (arg === '--capabilities' && args[i + 1]) {
      params.set('capabilities', args[++i]!);
    } else if ((arg === '--credentials' || arg === '--credential-refs') && args[i + 1]) {
      params.set('credentialRefs', args[++i]!);
    } else if (!arg.startsWith('-') && !cardId) {
      cardId = arg;
    } else {
      throw new Error(usage);
    }
  }

  if (cardId) {
    type ??= 'ticket';
    subtype ??= 'coding';
  }
  if (!subtype) {
    throw new Error('preflight requires either <card-id> or --subtype <subtype>');
  }
  params.set('type', type ?? 'command');
  params.set('subtype', subtype);
  return { params, cardId, json };
}

export function parseCatalogArgs(args: readonly string[]): { persona?: string; json: boolean } {
  let persona: string | undefined;
  let json = false;
  for (let i = 1; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '--json') {
      json = true;
    } else if (arg === '--persona' && args[i + 1]) {
      persona = args[++i]!;
    } else {
      throw new Error(usage);
    }
  }
  return { persona, json };
}

export async function runOwnerCommand(args: string[], session: z.infer<typeof commandSession>,
  readInput: () => Promise<string>, send: typeof fetch = fetch) {
  const credentials = commandSession.parse(session);
  const workstation = hostSession.safeParse(credentials).success;
  const server = validatedOrigin(credentials.origin);
  const [action, id, key] = args;
  let path: string;
  let body: string | undefined;
  let catalogPersona: string | undefined;
  if (action === 'list' && args.length === 1) path = 'commands';
  else if (action === 'catalog') {
    const parsed = parseCatalogArgs(args);
    catalogPersona = parsed.persona;
    path = 'commands';
  } else if (action === 'preflight') {
    const parsed = parsePreflightArgs(args);
    path = 'preflight?' + parsed.params.toString();
  }
  else if (action === 'history' && args.length === 1) path = 'history';
  else if (action === 'describe' && args.length === 2 && commandDefinition.shape.id.safeParse(id).success) path = 'commands/' + id;
  else if (action === 'submit' && args.length === 3 && commandDefinition.shape.id.safeParse(id).success &&
      commandRequest.shape.requestKey.safeParse(key).success) {
    const text = await readInput();
    const json = text.trimStart().startsWith('{');
    if (workstation || json) {
      if (workstation && !process.env.ORG_AGENT) throw new Error('Set ORG_AGENT to the requesting persona');
      path = 'items';
      const payload = json ? JSON.parse(text) : { text };
      body = JSON.stringify({ type: 'command', subtype: id, idempotencyKey: key, payload });
    } else {
      path = 'requests';
      body = JSON.stringify(commandRequest.parse({command: id, requestKey: key, text}));
    }
  } else if ((action === 'status' || action === 'result') && args.length === 2 && /^nj_[a-f0-9]{20}$/.test(id!)) {
    path = 'items/' + id;
  } else if ((action === 'status' || action === 'result') && args.length === 2 && z.uuid().safeParse(id).success) path = 'requests/' + id;
  else throw new Error(usage);
  const headers: Record<string, string> = { Origin: server.origin, 'Content-Type': 'application/json' };
  if ('cookie' in credentials) headers.Cookie = credentials.cookie;
  else headers.Authorization = 'Bearer ' + credentials.token;
  if (workstation && process.env.ORG_AGENT) headers['X-Node-Persona'] = process.env.ORG_AGENT;
  const response = await send(server.origin + '/api/nodes/' + path, {
    method: body ? 'POST' : 'GET', redirect: 'error', signal: AbortSignal.timeout(30_000), headers, body,
  });
  if (response.status === 401 && 'token' in credentials && !credentials.token.startsWith('hca_')) {
    throw new Error('Host command ' + action + ' returned HTTP 401. Check enrollment and gateway version.');
  }
  if (!response.ok) throw new Error('Host command ' + action + ' returned HTTP ' + response.status);
  const data = await response.json();
  if (action === 'catalog' && catalogPersona && data && typeof data === 'object' && Array.isArray((data as { commands?: unknown }).commands)) {
    const payload = data as { revision?: string | null; commands: Array<{ grantedTo?: string[] }> };
    const filtered = payload.commands.filter(cmd => !Array.isArray(cmd.grantedTo) || cmd.grantedTo.includes(catalogPersona!));
    return { ...payload, persona: catalogPersona, commands: filtered };
  }
  if (action !== 'result') return data;
  if (path.startsWith('items/')) {
    const detail = z.object({item:z.object({state:z.string()}), attempts:z.array(z.object({result:z.unknown()}))}).parse(data);
    if (detail.item.state !== 'succeeded') throw new Error('Run is ' + detail.item.state + '. Use status for details.');
    return detail.attempts.at(-1)?.result;
  }
  const run = z.object({state: z.string(), result: z.unknown()}).parse(data);
  if (run.state !== 'succeeded') throw new Error('Run is ' + run.state + '. Use status for details.');
  return run.result;
}
