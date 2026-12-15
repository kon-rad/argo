import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { effectiveCommandIds, type HostRegistry } from '@secondbrain/contracts/hosts';
import { HttpError } from '../routes/http.js';

export interface QueryResultLike<T = Record<string, unknown>> {
  rows: T[];
  rowCount?: number | null;
}

export interface QueryableDb {
  query<T = Record<string, unknown>>(text: string, params?: unknown[]): Promise<QueryResultLike<T>>;
}

export interface AgentTokenScopes {
  board?: string[];
  org?: string[];
  memory?: string[];
  commands?: string[];
}

export type ScopeDomain = keyof AgentTokenScopes;

export type OwnerPrincipal = {
  kind: 'owner';
  actor: string;
};

export type HostPrincipal = {
  kind: 'host';
  machineId: string;
  credentialId: string;
  ownerWorkstation: boolean;
  scopes: string[];
};

export type AgentPrincipal = {
  kind: 'agent';
  persona: string;
  hostId: string;
  attemptId: string;
  cardId: string | null;
  scopes: AgentTokenScopes;
};

export type Principal = OwnerPrincipal | HostPrincipal | AgentPrincipal;

declare global {
  namespace Express {
    interface Request {
      principal?: Principal;
    }
  }
}

export const TERMINAL_ATTEMPT_STATES = ['succeeded', 'failed', 'cancelled', 'unknown'] as const;
const DEFAULT_AGENT_TOKEN_TTL_SECONDS = 3600;

export function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function normalizeStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === 'string' && item.length > 0);
}

export function parseAgentScopes(raw: unknown): AgentTokenScopes {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const record = raw as Record<string, unknown>;
  const scopes: AgentTokenScopes = {};
  for (const domain of ['board', 'org', 'memory', 'commands'] as const) {
    const entries = normalizeStringArray(record[domain]);
    if (entries.length > 0) scopes[domain] = entries;
  }
  return scopes;
}

function parseHostScopes(raw: unknown): { scopes: string[]; ownerWorkstation: boolean } {
  if (Array.isArray(raw)) {
    return { scopes: normalizeStringArray(raw), ownerWorkstation: false };
  }
  if (raw && typeof raw === 'object') {
    const record = raw as Record<string, unknown>;
    const scopes = normalizeStringArray(record.scopes);
    const ownerWorkstation = record.ownerWorkstation === true;
    return { scopes, ownerWorkstation };
  }
  return { scopes: [], ownerWorkstation: false };
}

export interface PrincipalAuthOptions {
  /** Browser session middleware used when no Bearer token is supplied. */
  sessionGate?: RequestHandler;
  /** Actor name attached to owner browser sessions (defaults to 'owner'). */
  ownerActor?: string;
  /** Optional registry loader used to resolve machine.ownerWorkstation. */
  getRegistry?: () => Promise<HostRegistry | null> | HostRegistry | null;
  /** When true, missing credentials return 401 instead of falling through as local owner. */
  required?: boolean;
  /** When true, non-sbn_/non-hca_ bearer tokens (e.g. legacy sbb_ / sbd_) pass through unhandled. */
  passThroughUnknownBearer?: boolean;
  /** When true, unprefixed 43-char legacy host tokens are also checked against node_credentials / hc_tokens. */
  allowLegacyHostToken?: boolean;
}

export async function authenticateHostToken(
  db: QueryableDb,
  token: string,
  getRegistry?: () => Promise<HostRegistry | null> | HostRegistry | null,
): Promise<HostPrincipal | null> {
  const hash = sha256Hex(token);
  let machineId: string | null = null;
  let credentialId: string | null = null;
  let parsedScopes: { scopes: string[]; ownerWorkstation: boolean } = { scopes: [], ownerWorkstation: false };

  const credResult = await db.query<{ id: string; machine_id: string; scopes: unknown }>(
    `SELECT id, machine_id, scopes
     FROM node_credentials
     WHERE token_hash = $1 AND revoked_at IS NULL`,
    [hash],
  );
  if (credResult.rows[0]) {
    machineId = credResult.rows[0].machine_id;
    credentialId = credResult.rows[0].id;
    parsedScopes = parseHostScopes(credResult.rows[0].scopes);
  } else {
    // Backwards-compatible fallback to legacy hc_tokens table during rollout.
    try {
      const legacyResult = await db.query<{ machine: string }>(
        `SELECT machine FROM hc_tokens WHERE token_hash = $1`,
        [hash],
      );
      if (legacyResult.rows[0]) {
        machineId = legacyResult.rows[0].machine;
        credentialId = `legacy:${hash.slice(0, 12)}`;
      }
    } catch (err) {
      const code = (err as { code?: string })?.code;
      if (code !== '42P01') throw err;
    }
  }

  if (!machineId || !credentialId) return null;

  let ownerWorkstation = parsedScopes.ownerWorkstation;
  if (!ownerWorkstation && getRegistry) {
    const registry = await getRegistry();
    const machine = registry?.machines.find(entry => entry.id === machineId);
    if (machine?.ownerWorkstation === true) ownerWorkstation = true;
  }

  return {
    kind: 'host',
    machineId,
    credentialId,
    ownerWorkstation,
    scopes: parsedScopes.scopes,
  };
}

export async function authenticateAgentToken(db: QueryableDb, token: string): Promise<AgentPrincipal | null> {
  if (!token.startsWith('hca_')) return null;
  const hash = sha256Hex(token);
  const { rows } = await db.query<{
    persona: string;
    host_id: string;
    attempt_id: string;
    card_id: string | null;
    scopes: unknown;
  }>(
    `SELECT t.persona, t.host_id, t.attempt_id, j.card_id, t.scopes
     FROM node_agent_tokens t
     JOIN node_attempts a ON a.id = t.attempt_id
     LEFT JOIN node_jobs j ON j.id = a.item_id
     WHERE t.token_hash = $1
       AND t.revoked_at IS NULL
       AND t.expires_at > now()
       AND a.state NOT IN ('succeeded', 'failed', 'cancelled', 'unknown')
       AND (
         EXISTS (SELECT 1 FROM node_credentials c WHERE c.machine_id = t.host_id AND c.revoked_at IS NULL)
         OR EXISTS (SELECT 1 FROM hc_tokens h WHERE h.machine = t.host_id)
       )`,
    [hash],
  );
  const row = rows[0];
  if (!row) return null;
  return {
    kind: 'agent',
    persona: row.persona,
    hostId: row.host_id,
    attemptId: row.attempt_id,
    cardId: row.card_id ?? null,
    scopes: parseAgentScopes(row.scopes),
  };
}

export function authenticatePrincipal(db: QueryableDb, options: PrincipalAuthOptions = {}): RequestHandler {
  const ownerActor = options.ownerActor ?? 'owner';
  return (req: Request, res: Response, next: NextFunction) => {
    const authHeader = req.headers.authorization ?? '';
    const bearerMatch = /^Bearer (\S+)$/.exec(authHeader);

    if (bearerMatch) {
      const token = bearerMatch[1]!;
      if (token.startsWith('hca_')) {
        authenticateAgentToken(db, token)
          .then((principal) => {
            if (!principal) {
              res.status(401).json({ error: { message: 'Invalid, expired, or revoked agent token' } });
              return;
            }
            req.principal = principal;
            next();
          })
          .catch(next);
        return;
      }

      const isSbn = token.startsWith('sbn_');
      const isLegacyHost = options.allowLegacyHostToken && /^[A-Za-z0-9_-]{43}$/.test(token);
      if (isSbn || isLegacyHost) {
        authenticateHostToken(db, token, options.getRegistry)
          .then((principal) => {
            if (!principal) {
              if (!isSbn && options.passThroughUnknownBearer) return next();
              res.status(401).json({ error: { message: 'Invalid or revoked host token' } });
              return;
            }
            req.principal = principal;
            next();
          })
          .catch(next);
        return;
      }

      if (options.passThroughUnknownBearer) {
        next();
        return;
      }
      res.status(401).json({ error: { message: 'Unsupported bearer credential' } });
      return;
    }

    if (options.sessionGate) {
      options.sessionGate(req, res, (err?: unknown) => {
        if (err) return next(err);
        req.principal = { kind: 'owner', actor: ownerActor };
        next();
      });
      return;
    }

    if (options.required) {
      res.status(401).json({ error: { message: 'Authentication required' } });
      return;
    }

    req.principal = { kind: 'owner', actor: ownerActor };
    next();
  };
}

export function isOwnerAuthorized(principal: Principal | undefined, opts: { highRisk?: boolean } = {}): boolean {
  if (!principal) return false;
  if (principal.kind === 'owner') return true;
  if (principal.kind === 'host' && principal.ownerWorkstation && !opts.highRisk) return true;
  return false;
}

export function hasAgentScope(
  principal: Principal,
  domain: ScopeDomain,
  action: string,
  target?: string,
): boolean {
  if (principal.kind === 'owner') return true;
  if (principal.kind === 'host') {
    if (principal.ownerWorkstation) return true;
    return (
      principal.scopes.includes('*') ||
      principal.scopes.includes(`${domain}:*`) ||
      principal.scopes.includes(`${domain}:${action}`) ||
      (target ? principal.scopes.includes(`${domain}:${action}:${target}`) : false)
    );
  }

  const granted = principal.scopes[domain] ?? [];
  if (granted.includes('*')) return true;

  if (domain === 'board') {
    if (target) {
      if (granted.includes(`${action}:*`) || granted.includes(`${action}:${target}`)) return true;
      if (principal.cardId && target !== principal.cardId) return false;
      if (granted.includes(action) || granted.includes(`${action}:own`)) return true;
      // An agent granted comment/write on its own card can also read that card.
      if (action === 'read' && principal.cardId && target === principal.cardId && granted.includes('comment')) {
        return true;
      }
      return false;
    }
    return granted.includes(action) || granted.includes(`${action}:*`);
  }

  if (domain === 'org') {
    if (target) {
      if (granted.includes(`${action}:${target}`) || granted.includes(`${action}:*`)) return true;
      if (action === 'read' && (granted.includes('read') || granted.includes(`post:${target}`))) return true;
      return false;
    }
    return granted.includes(action) || granted.includes(`${action}:*`);
  }

  if (domain === 'memory') {
    if (granted.includes(action) || granted.includes(`${action}:*`)) return true;
    if (target && granted.includes(`${action}:${target}`)) return true;
    return false;
  }

  // domain === 'commands'
  if (target && granted.includes(target)) return true;
  return granted.includes(action);
}

export function requirePrincipal(
  allowed: readonly Principal['kind'][],
  opts: { allowOwnerWorkstation?: boolean } = {},
): RequestHandler {
  return (req: Request, _res: Response, next: NextFunction) => {
    const principal = req.principal;
    if (!principal) return next(new HttpError(401, 'Authentication required'));
    if (allowed.includes(principal.kind)) return next();
    if (opts.allowOwnerWorkstation && allowed.includes('owner') && principal.kind === 'host' && principal.ownerWorkstation) {
      return next();
    }
    next(new HttpError(403, 'Insufficient principal permissions'));
  };
}

export function requireScope(
  domain: ScopeDomain,
  action: string,
  targetOf?: (req: Request) => string | undefined,
): RequestHandler {
  return (req: Request, _res: Response, next: NextFunction) => {
    const principal = req.principal;
    if (!principal) return next(new HttpError(401, 'Authentication required'));
    const target = targetOf?.(req);
    if (hasAgentScope(principal, domain, action, target)) return next();
    next(new HttpError(403, `Missing required ${domain} scope: ${action}${target ? `:${target}` : ''}`));
  };
}

function intersectStrings(base: readonly string[], requested?: readonly string[]): string[] {
  const uniqueBase = [...new Set(base)];
  if (!requested) return uniqueBase;
  const reqSet = new Set(requested);
  return uniqueBase.filter(entry => reqSet.has(entry));
}

/**
 * Computes the strict 3-way intersection:
 *   (persona YAML scopes & commands) ∩ (machine YAML) ∩ (requested attempt scopes)
 */
export function intersectAgentScopes(
  personaGrant: NonNullable<HostRegistry['agents']>[number],
  machineDef: HostRegistry['machines'][number],
  requested?: AgentTokenScopes,
): AgentTokenScopes {
  const personaCommands = effectiveCommandIds(personaGrant);
  const machineCommands = new Set(machineDef.commands);
  const baseCommands = personaCommands.filter(cmd => machineCommands.has(cmd));
  const commands = intersectStrings(baseCommands, requested?.commands);

  const board = intersectStrings(personaGrant.scopes?.board ?? [], requested?.board);
  const org = intersectStrings(personaGrant.scopes?.org ?? [], requested?.org);
  const memory = intersectStrings(personaGrant.scopes?.memory ?? [], requested?.memory);

  const result: AgentTokenScopes = {};
  if (board.length > 0) result.board = board;
  if (org.length > 0) result.org = org;
  if (memory.length > 0) result.memory = memory;
  if (commands.length > 0) result.commands = commands;
  return result;
}

export interface MintAgentTokenInput {
  attemptId: string;
  persona: string;
  hostId: string;
  scopes: AgentTokenScopes;
  deadlineAt: Date | string;
  ttlSeconds?: number;
  now?: Date;
}

export interface MintedAgentToken {
  id: string;
  token: string;
  expiresAt: string;
  persona: string;
  scopes: AgentTokenScopes;
}

export async function mintAgentToken(db: QueryableDb, input: MintAgentTokenInput): Promise<MintedAgentToken> {
  const now = input.now ?? new Date();
  const deadline = input.deadlineAt instanceof Date ? input.deadlineAt : new Date(input.deadlineAt);
  if (Number.isNaN(deadline.getTime()) || deadline.getTime() <= now.getTime()) {
    throw new HttpError(409, 'Attempt deadline has already passed');
  }
  const ttlMs = Math.max(1, Math.min(input.ttlSeconds ?? DEFAULT_AGENT_TOKEN_TTL_SECONDS, 86_400)) * 1000;
  const expiresAt = new Date(Math.min(deadline.getTime(), now.getTime() + ttlMs));
  const id = randomUUID();
  const token = 'hca_' + randomBytes(32).toString('base64url');
  const tokenHash = sha256Hex(token);

  await db.query(
    `INSERT INTO node_agent_tokens (id, attempt_id, token_hash, persona, host_id, scopes, expires_at)
     VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7)`,
    [id, input.attemptId, tokenHash, input.persona, input.hostId, JSON.stringify(input.scopes), expiresAt.toISOString()],
  );

  return {
    id,
    token,
    expiresAt: expiresAt.toISOString(),
    persona: input.persona,
    scopes: input.scopes,
  };
}

export async function revokeAttemptTokens(db: QueryableDb, attemptId: string): Promise<void> {
  try {
    await db.query(
      `UPDATE node_agent_tokens
       SET revoked_at = COALESCE(revoked_at, now())
       WHERE attempt_id = $1 AND revoked_at IS NULL`,
      [attemptId],
    );
  } catch (err) {
    if ((err as { code?: string })?.code !== '42P01') throw err;
  }
}

export async function revokeHostTokens(db: QueryableDb, machineId: string): Promise<void> {
  try {
    await db.query(
      `UPDATE node_agent_tokens
       SET revoked_at = COALESCE(revoked_at, now())
       WHERE host_id = $1 AND revoked_at IS NULL`,
      [machineId],
    );
  } catch (err) {
    if ((err as { code?: string })?.code !== '42P01') throw err;
  }
  try {
    await db.query(
      `UPDATE node_credentials
       SET revoked_at = COALESCE(revoked_at, now())
       WHERE machine_id = $1 AND revoked_at IS NULL`,
      [machineId],
    );
  } catch (err) {
    if ((err as { code?: string })?.code !== '42P01') throw err;
  }
}
