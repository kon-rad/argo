import { Router, type Request, type RequestHandler } from 'express';
import { z } from 'zod';
import {
  authenticatePrincipal,
  hasAgentScope,
  type QueryableDb,
} from '../auth/principal.js';
import type { HostRegistry } from '@secondbrain/contracts/hosts';
import { config } from '../config.js';
import { pool } from '../db.js';
import { HostRegistryStore } from '../hosts/registry.js';
import { log } from '../logger.js';
import { areaFlag, OrgError } from '../org.js';
import { factById, forget, listCandidates, listFacts, remember } from '../org-powers.js';
import { HttpError, parseOr400, wrap } from './http.js';

/**
 * Memory (docs/memory.md, engine core v2 phase 6): the sourced claims every runtime recalls (`memory_facts`), the
 * automatically saved session facts and the retire button. Read-mostly; the
 * one CLI (`secondbrain memory`) is the agent-facing door and this is the page's.
 */
const listFactsQuery = z.object({
  subject: z.string().trim().max(200).optional(),
  area: z.string().trim().max(100).optional(),
  /** The pre-rename name for `area`; read until the aliases end. */
  project: z.string().trim().max(100).optional(),
  agent: z.string().trim().max(64).optional(),
  author: z.string().trim().max(64).optional(),
  all: z.coerce.boolean().default(false),
  limit: z.coerce.number().int().min(1).max(500).default(100),
});

const rememberBody = z.object({
  subject: z.string().trim().min(1).max(200),
  claim: z.string().trim().min(1).max(1000),
  source: z.string().trim().min(1).max(500),
  area: z.string().trim().max(100).optional(),
  /** The pre-rename name for `area`; read until the aliases end, so an older client's fact is not saved untagged. */
  project: z.string().trim().max(100).optional(),
  agent: z.string().trim().max(64).optional(),
  inferred: z.boolean().default(false),
  supersedes: z.coerce.number().int().positive().optional(),
  via: z.string().trim().max(60).optional(),
});

/** A write the caller got wrong (a bad source, an agent not on the roster) is a 400, not a 500. */
function badRequest(err: unknown): never {
  if (err instanceof OrgError) throw new HttpError(400, err.message);
  throw err;
}

/** `area`, or the old `project` for as long as the aliases last; a refused old spelling is a 400. */
function oldArea(area: string | undefined, project: string | undefined): string | undefined {
  try {
    return areaFlag(area || undefined, project || undefined, (line) => log.warn(`memory API: ${line}`));
  } catch (err) {
    return badRequest(err);
  }
}

export interface MemoryRouterOptions {
  sessionGate?: RequestHandler;
  db?: QueryableDb;
  owner?: string;
  getRegistry?: () => Promise<HostRegistry | null> | HostRegistry | null;
}

export function memoryRouter(opts: MemoryRouterOptions = {}): Router {
  const router = Router();
  const ownerName = opts.owner ?? config.orgOwner;
  const db = opts.db ?? pool;
  const registryStore = opts.getRegistry ? null : new HostRegistryStore(pool);
  const getRegistry = opts.getRegistry ?? (async () => {
    try {
      return await registryStore!.withActive(async (reg) => reg);
    } catch {
      return null;
    }
  });

  router.use(authenticatePrincipal(db, { sessionGate: opts.sessionGate, ownerActor: ownerName, getRegistry }));
  router.use((req, _res, next) => {
    const principal = req.principal;
    if (!principal) return next(new HttpError(401, 'Authentication required'));
    if (principal.kind === 'host' && !principal.ownerWorkstation) {
      return next(new HttpError(403, 'Host credential does not have ownerWorkstation privileges for memory access'));
    }
    next();
  });

  const actorOf = (req: Request): { name: string } => {
    if (req.principal?.kind === 'agent') return { name: req.principal.persona };
    return { name: ownerName };
  };
  const checkMemoryScope = (req: Request, actions: readonly string[]): void => {
    if (req.principal?.kind === 'agent' && !actions.some((action) => hasAgentScope(req.principal!, 'memory', action))) {
      throw new HttpError(403, `Agent token lacks memory scope: ${actions.join(' or ')}`);
    }
  };

  // Facts, newest first. `agent` narrows to one bot's own memory; without it, every fact, company-wide ones included.
  router.get('/', wrap(async (req, res) => {
    checkMemoryScope(req, ['recall', 'read']);
    const { project, area, ...q } = parseOr400(listFactsQuery, req.query);
    res.json({ facts: await listFacts({ ...q, area: oldArea(area, project) }) });
  }));

  // Legacy read endpoint for session-fact history. New session facts are saved automatically.
  router.get('/candidates', wrap(async (req, res) => {
    checkMemoryScope(req, ['recall', 'read']);
    const q = parseOr400(z.object({ status: z.enum(['proposed', 'promoted', 'rejected']).default('proposed'), limit: z.coerce.number().int().min(1).max(200).default(50) }), req.query);
    res.json({ candidates: await listCandidates(q) });
  }));

  router.post(['/candidates/:id/promote', '/candidates/:id/reject'], (_req, res) => {
    res.status(410).json({ error: 'Memory is saved automatically. Retire a saved fact if it is incorrect.' });
  });

  // One claim, written by the caller's principal (owner session, ownerWorkstation host, or scoped agent).
  router.post('/', wrap(async (req, res) => {
    checkMemoryScope(req, ['remember', 'write']);
    const { project, area, ...body } = parseOr400(rememberBody, req.body ?? {});
    const via =
      body.via ??
      (req.principal?.kind === 'agent' ? `${req.principal.persona}@${req.principal.hostId}` : undefined);
    res.json(await remember(actorOf(req), { ...body, via, area: oldArea(area, project) }).catch(badRequest));
  }));

  router.post('/:id/retire', wrap(async (req, res) => {
    checkMemoryScope(req, ['retire']);
    const id = parseOr400(z.coerce.number().int().positive(), req.params.id);
    const why = parseOr400(z.object({ why: z.string().trim().min(1).max(500) }), req.body ?? {}).why;
    if (!(await factById(id))) throw new HttpError(404, `no fact #${id}`);
    await forget(actorOf(req), id, why).catch(badRequest);
    res.json({ id, status: 'retired' });
  }));

  return router;
}
