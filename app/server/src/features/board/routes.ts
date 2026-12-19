import { Router, type Request, type RequestHandler, type Response } from 'express';
import { z } from 'zod';
import {
  assignCard, BLOCK_KINDS, blockCard, BoardBus, BoardError, CARD_KINDS, claimCard, commentCard, finishCard, flagCard, getCard, heartbeat, linkCards, listBoards,
  listCards, listTokens, moveCard, OUTCOMES, reclaim, recordRunOutput, revokeToken, STATUSES, findToken, tagCard, type BoardNotice,
} from './service/index.js';
import {
  authenticatePrincipal,
  hasAgentScope,
  type Principal,
  type QueryableDb,
} from '../../auth/principal.js';
import { config } from '../../config.js';
import { pool } from '../../db.js';
import { HostRegistryStore } from '../../hosts/registry.js';
import { isAdvisory, type HostRegistry } from '@secondbrain/contracts/hosts';
import { taskContract } from '@secondbrain/contracts/tasks';
import { TicketService, codingDecisionInput } from '../../hosts/tickets.js';
import { HostService, HostServiceError } from '../../hosts/service.js';
import { NodeQueueService } from '../../hosts/node-queue.js';
import { readHostRegistry } from '../../hosts/config.js';
import { getAgent, OrgError, redoTask, trackerRef, type Agent } from '../../org.js';
import { assignBoardTask, createBoardTask } from './mutations.js';
import { log } from '../../logger.js';
import { HttpError, intParam, parseOr400, wrap } from '../../routes/http.js';
import type { HubOptions } from '../../routes/hub.js';
import type { FeatureRoutes } from '../types.js';
import type { BoardBoardsResponse, BoardCardDetail, BoardCardResponse, BoardCardsResponse } from '@secondbrain/contracts/board';

/**
 * /api/board: the board module's API (docs/board-design.md section 5). Three doors, one identity: a browser
 * session acts as the owner (ORG_OWNER); a request with `Authorization: Bearer sbb_…` acts as the roster member
 * its board token names; a process on the server uses the CLI, not this router. The rules live in the SQL
 * functions, so these handlers only parse and call.
 */

/** An older client still spoke the pre-rename words: the request works, and the server log says who should move. */
const oldSpelling = (line: string): void => log.warn(`board API: ${line}`);

export interface BoardRouterOptions {
  /** The app's session check, applied to requests without a token. Absent on a local install (no login). */
  sessionGate?: RequestHandler;
  /** Who a session acts as; defaults to ORG_OWNER. */
  owner?: string;
  /** The live feed's source; one per process. */
  bus?: BoardBus;
  /** agent-hub, while the Claude lanes' worker logs still live there: GET /cards/:id/log forwards to it. */
  hub?: HubOptions;
  /** Optional DB override for principal token lookups in tests. */
  db?: QueryableDb;
  /** Optional registry loader to resolve machine.ownerWorkstation. */
  getRegistry?: () => Promise<HostRegistry | null> | HostRegistry | null;
  /** The private registry candidate the owner previews and applies; defaults to the vault's YAML on this server. */
  readRegistryCandidate?: () => unknown;
}

const Name = z.string().regex(/^[a-z0-9][a-z0-9-]{0,31}$/);
const Slug = z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/);
const BoardSlug = z.string().regex(/^[a-z0-9][a-z0-9-]{0,40}$/);
const Id = z.string().regex(/^t_[0-9a-f]{6,32}$/);
const MachineId = z.string().min(1).max(128);
const NodeItemId = z.string().regex(/^nj_[A-Za-z0-9]{1,64}$/);
const Revision = z.string().regex(/^[a-f0-9]{64}$/);
// Owner node controls: one registered command, run for a card's persona on one named machine.
const NodeCommandBody = z.strictObject({
  command: z.string().min(1).max(128),
  requestKey: z.string().min(1).max(256),
  targetMachine: MachineId,
  payload: z.record(z.string(), z.unknown()).default({}),
});
const RegistryApplyBody = z.strictObject({ baseRevision: Revision.nullable(), revision: Revision });
const EnrollmentBody = z.strictObject({ machine: MachineId });
const Contract = z.object({
  runOn: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/).optional(),
  objective: z.string().max(4000).optional(),
  returns: z.array(z.string().max(500)).max(20).optional(),
  budget: z.object({ turns: z.number().int().positive().optional(), tokens: z.number().int().positive().optional(), minutes: z.number().int().positive().optional(), wakes: z.number().int().positive().optional() }).optional(),
  scope: z.array(z.string().max(500)).max(50).optional(),
  verification: z.string().max(2000).optional(),
  cybazaarJobId: z.string().min(1).max(200).optional(),
  deskJobRef: z.string().min(1).max(500).optional(),
});
const ListQuery = z.object({
  board: BoardSlug.optional(), status: z.string().regex(/^[a-z,]+$/).optional(), assignee: z.union([Name, z.literal('none')]).optional(), area: Slug.optional(), project: Slug.optional(), feature: Slug.optional(),
  kind: z.enum(CARD_KINDS).optional(), q: z.string().trim().min(1).max(200).optional(),
  // ?id=t_1d4c0eff,2e5d: a deep link to one or several cards, by full id or prefix.
  id: z.string().regex(/^(?:(?:t_|#)?[0-9a-fA-F]{4,32})(?:,(?:t_|#)?[0-9a-fA-F]{4,32}){0,49}$/).optional(), done_days: z.coerce.number().int().min(0).max(3650).optional(), limit: z.coerce.number().int().min(1).max(2000).optional(),
});
const NewCardBody = z.object({
  board: BoardSlug.optional(), title: z.string().trim().min(1).max(200), body: z.string().max(20000).optional(), contract: Contract.optional(),
  assignee: Name.nullable().optional(), area: Slug.optional(), project: Slug.optional(), feature: Slug.optional(), kind: z.enum(CARD_KINDS).optional(),
  work: z.enum(['research', 'coding', 'design', 'media', 'writing', 'sales', 'education', 'ops']).optional(), needs: z.enum(['code', 'review', 'merge', 'deploy', 'm1', 'web']).optional(),
  repo: z.string().regex(/^[A-Za-z0-9._-]{1,80}$/).optional(), priority: z.number().int().min(1).max(5).optional(), deps: z.array(Id).max(50).optional(), ship_now: z.boolean().optional(),
});
const AssignBody = z.object({ assignee: Name.nullable(), area: Slug.optional(), project: Slug.optional(), feature: Slug.optional(), work: z.string().optional(), needs: z.string().optional(), repo: z.string().regex(/^[A-Za-z0-9._-]{1,80}$/).optional(), ship_now: z.boolean().optional() });
// `feature` is the pre-rename name for a project: an older client (a CLI on another machine, a cached page) may still send
// it, and a lone `project` that names an area. trackerRef reads both until the aliases end, and logs a warning.
const TagBody = z.object({ area: Slug.nullable().optional(), project: Slug.nullable().optional(), feature: Slug.nullable().optional() });
const RedoBody =z.object({ changes: z.string().trim().min(1).max(8000), run_id: z.string().max(200).optional() });
const CommentBody = z.object({ body: z.string().trim().min(1).max(8000) });
const MoveBody = z.object({ status: z.enum(STATUSES), note: z.string().trim().max(2000).optional() });
const LinkBody = z.object({ depends_on: Id });
const FlagsBody = z.object({ ship_now: z.boolean().optional(), needs: z.enum(['code', 'review', 'merge', 'deploy', 'm1', 'web']).optional() });
const ClaimBody = z.object({ runtime: z.string().regex(/^[a-z-]{1,20}$/).optional(), agent: Name.optional(), board: BoardSlug.optional(), lease_minutes: z.number().int().min(1).max(1440).optional(), wakeup: z.number().int().positive().optional(), task_id: Id.optional() });
const HeartbeatBody = z.object({
  tokens: z.number().int().nonnegative().optional(), turns: z.number().int().nonnegative().optional(), lease_minutes: z.number().int().min(1).max(1440).optional(),
  branch: z.string().trim().min(1).max(200).optional(), pr: z.string().trim().min(1).max(500).optional(),
});
const Host = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/);
const BlockBody = z.object({ kind: z.enum(BLOCK_KINDS).optional(), note: z.string().trim().max(2000).optional(), host: Host.optional(), after: z.array(Id).min(1).max(50).optional() });
const HostUpBody = z.object({ hosts: z.array(Host).min(1).max(20) });
const FinishBody = z.object({
  outcome: z.enum(OUTCOMES), result: z.string().trim().max(4000).optional(), block_kind: z.enum(BLOCK_KINDS).optional(),
  verification: z.object({ kind: z.enum(['test', 'manual', 'deploy', 'review', 'metric']).optional(), check: z.string().trim().min(1).max(500), result: z.enum(['pass', 'fail']).optional(), evidence: z.string().max(4000).optional() }).optional(),
  tokens: z.number().int().nonnegative().optional(), turns: z.number().int().nonnegative().optional(), run_id: z.string().max(200).optional(),
});

async function boardErrors<T>(fnc: () => Promise<T>): Promise<T> {
  try {
    return await fnc();
  } catch (err) {
    if (err instanceof HostServiceError) throw new HttpError(err.status, err.message);
    if (err instanceof BoardError) throw new HttpError(err.status, err.message);
    if (err instanceof OrgError) throw new HttpError(/^unknown agent|^no card|^no area|^no project/.test(err.message) ? 404 : /can't|only the owner|doesn't have|not a bot|takes vault work|is worked by/.test(err.message) ? 403 : 400, err.message);
    throw err;
  }
}

interface Caller {
  /** The roster name every write is made as. */
  name: string;
  /** Null for the owner's session: sees every board. A token's agent sees the company boards and its team's. */
  viewer: string | null;
  viaToken: boolean;
  principal?: Principal;
}

function boardRouteIdentity(opts: BoardRouterOptions) {
  const owner = opts.owner ?? config.orgOwner;
  const db = opts.db ?? pool;
  const registryStore = opts.getRegistry ? null : new HostRegistryStore(pool);
  const getRegistry = opts.getRegistry ?? (async () => {
    try {
      return await registryStore!.withActive(async (reg) => reg);
    } catch {
      return null;
    }
  });
  const lane1Auth = authenticatePrincipal(db, {
    ownerActor: owner,
    getRegistry,
    required: true,
  });

  // Identity first. Supports Lane-1 bearer tokens (hca_ / sbn_), legacy board tokens (sbb_), and owner sessions.
  const middleware: RequestHandler = (req, res, next) => {
    const m = /^Bearer (\S+)$/.exec(req.headers.authorization ?? '');
    if (m) {
      const token = m[1]!;
      if (token.startsWith('hca_') || token.startsWith('sbn_')) {
        lane1Auth(req, res, (err?: unknown) => {
          if (err) return next(err);
          const principal = req.principal;
          if (!principal) return next(new HttpError(401, 'Authentication required'));
          if (principal.kind === 'agent') {
            res.locals['caller'] = { name: principal.persona, viewer: principal.persona, viaToken: true, principal } satisfies Caller;
            return next();
          }
          if (principal.kind === 'host') {
            if (!principal.ownerWorkstation) {
              return next(new HttpError(403, 'Host credential does not have ownerWorkstation privileges for board access'));
            }
            res.locals['caller'] = { name: owner, viewer: null, viaToken: true, principal } satisfies Caller;
            return next();
          }
          res.locals['caller'] = { name: owner, viewer: null, viaToken: false, principal } satisfies Caller;
          next();
        });
        return;
      }
      findToken(token).then(
        (t) => {
          if (!t) return next(new HttpError(401, 'bad, revoked or missing board token'));
          res.locals['caller'] = { name: t.agent, viewer: t.agent, viaToken: true } satisfies Caller;
          next();
        },
        next,
      );
      return;
    }
    const asOwner = (): void => {
      const principal: Principal = { kind: 'owner', actor: owner };
      req.principal = principal;
      res.locals['caller'] = { name: owner, viewer: null, viaToken: false, principal } satisfies Caller;
      next();
    };
    if (opts.sessionGate) opts.sessionGate(req, res, (err?: unknown) => (err ? next(err) : asOwner()));
    else asOwner();
  };
  return { middleware, registryStore, getRegistry };
}

export function boardIdentity(opts: BoardRouterOptions): RequestHandler {
  return boardRouteIdentity(opts).middleware;
}

export function boardReadViewer(req: Request, res: Response): string | null {
  if (req.principal?.kind === 'agent' && !hasAgentScope(req.principal, 'board', 'read')) {
    throw new HttpError(403, 'Agent token lacks board scope: read');
  }
  return (res.locals['caller'] as Caller).viewer;
}

export function boardRouter(opts: BoardRouterOptions = {}): Router {
  const router = Router();
  const owner = opts.owner ?? config.orgOwner;
  const bus = opts.bus ?? new BoardBus();
  const { middleware, registryStore, getRegistry } = boardRouteIdentity(opts);
  router.use(middleware);
  const caller = (res: Response): Caller => res.locals['caller'] as Caller;
  const checkAgentBoardScope = (req: Request, action: string, cardId?: string): void => {
    if (req.principal?.kind === 'agent' && !hasAgentScope(req.principal, 'board', action, cardId)) {
      throw new HttpError(403, `Agent token lacks board scope: ${action}${cardId ? ` on ${cardId}` : ''}`);
    }
  };
  const agentOf = async (c: Caller): Promise<Agent> =>
    boardErrors(() => getAgent(c.name)).catch((err: unknown) => {
      if (err instanceof HttpError && err.status === 404 && !c.viaToken) throw new HttpError(503, `no org agent named ${c.name} in this database: run cli-org import on the server`);
      throw err;
    });
  const noStore = (res: Response): void => void res.setHeader('Cache-Control', 'no-store');
  /**
   * Owner administration: the owner's session, the owner's own board token, or an owner workstation's machine
   * credential (the identity middleware already refused a host without that flag). A persona token, even one
   * whose persona shares a name with the owner, and any other roster member's board token are refused.
   */
  const requireOwner = (res: Response, what: string): Caller => {
    const c = caller(res);
    if (c.name !== owner || c.principal?.kind === 'agent') throw new HttpError(403, `Only the owner can ${what}`);
    return c;
  };
  /** Runs against the active registry, inside its read lock when this router owns the store. */
  const withRegistry = <T>(run: (registry: HostRegistry, client?: import('pg').PoolClient) => Promise<T>): Promise<T> =>
    boardErrors(async () => {
      if (registryStore) return registryStore.withActive(run);
      const registry = await getRegistry();
      if (!registry) throw new HttpError(503, 'Host registry has not been applied');
      return run(registry);
    });
  const adminStore = new HostRegistryStore(pool);
  const registryCandidate = (): unknown => {
    try {
      return (opts.readRegistryCandidate ?? (() => readHostRegistry(config.vaultRoot)))();
    } catch {
      throw new HttpError(400, 'Invalid private host registry. Check the machine and command YAML files.');
    }
  };

  router.get('/boards', wrap(async (req, res) => {
    checkAgentBoardScope(req, 'read');
    noStore(res);
    const response = { boards: await boardErrors(() => listBoards(caller(res).viewer)) } as unknown as BoardBoardsResponse;
    res.json(response);
  }));

  router.get('/cards', wrap(async (req, res) => {
    const q = parseOr400(ListQuery, req.query);
    if (req.principal?.kind === 'agent') {
      const ids = q.id?.split(',');
      const ownOnly = ids && ids.length === 1 && ids[0] === req.principal.cardId;
      if (ownOnly) checkAgentBoardScope(req, 'read', ids[0]);
      else checkAgentBoardScope(req, 'read');
    }
    noStore(res);
    const { id, done_days, area: _a, project: _p, feature: _f, ...rest } = q;
    const ref = await boardErrors(() => trackerRef(q, oldSpelling));
    const response = { cards: await boardErrors(() => listCards({ ...rest, ...ref, ids: id?.split(','), doneDays: done_days }, caller(res).viewer)) } as unknown as BoardCardsResponse;
    res.json(response);
  }));

  router.get('/cards/:id', wrap(async (req, res) => {
    const id = parseOr400(Id, req.params['id']);
    checkAgentBoardScope(req, 'read', id);
    noStore(res);
    const response = await boardErrors(() => getCard(id, caller(res).viewer)) as unknown as BoardCardDetail;
    res.json(response);
  }));

  // Register through the authenticated server, never a laptop's read-restricted DB role.
  // Enforced: a persona token cannot promote itself into worker execution authority. Advisory: any authenticated
  // board caller may hand a card to the host workers; the contract checks and the registry facts still apply.
  router.post('/cards/:id/execution', wrap(async (req, res) => {
    const c = (await withRegistry(async registry => isAdvisory(registry))) ? caller(res) : requireOwner(res, 'register an execution contract');
    const id = parseOr400(Id, req.params['id']);
    const contract = parseOr400(taskContract, req.body);
    const result = await withRegistry((registry, client) =>
      new TicketService(pool, registry, client).registerContract(id, contract, c.name));
    noStore(res);
    res.json(result);
  }));

  router.post('/cards/:id/execution-decision', wrap(async (req, res) => {
    const c = requireOwner(res, 'decide a coding execution');
    const id = parseOr400(Id, req.params['id']);
    const input = parseOr400(codingDecisionInput, req.body);
    const result = await withRegistry((registry, client) =>
      new TicketService(pool, registry, client).decide(id, input, c.name));
    noStore(res);
    res.json(result);
  }));

  // Owner node controls (docs/nodes.md, "Owner controls over HTTPS"). Each checks the owner before reading input.
  // Enqueue one registered command for the card's assigned persona on one machine. The persona's grant, the
  // command's enabled flag and the persona's environment and credential grants are checked by enqueueItem; the
  // request key makes a retry return the same item.
  router.post('/cards/:id/node-commands', wrap(async (req, res) => {
    const c = requireOwner(res, 'enqueue a node command');
    const id = parseOr400(Id, req.params['id']);
    const b = parseOr400(NodeCommandBody, req.body);
    const detail = await boardErrors(() => getCard(id, null));
    const persona = detail.card.assignee;
    if (!persona) throw new HttpError(409, `card ${id} has no assignee to run the command as`);
    const created = await withRegistry((registry, client) =>
      new NodeQueueService(client ?? pool).enqueueItem({ kind: 'owner', id: c.name }, {
        type: 'command', subtype: b.command, idempotencyKey: b.requestKey, cardId: id,
        targetMachine: b.targetMachine, persona, payload: b.payload,
      }, registry));
    noStore(res);
    res.status(201).json({ ...created, cardId: id, persona, targetMachine: b.targetMachine });
  }));

  // One item's persisted result and attempts, only when the item belongs to the card named in the path.
  router.get('/cards/:id/node-items/:item', wrap(async (req, res) => {
    requireOwner(res, 'read node results');
    const id = parseOr400(Id, req.params['id']);
    const itemId = parseOr400(NodeItemId, req.params['item']);
    const detail = await boardErrors(() => new NodeQueueService(pool).getItem(itemId));
    // Same answer as a missing item, so a wrong card reveals nothing about another card's work.
    if (detail.item.card_id !== id) throw new HttpError(404, 'Node item not found');
    const attempts = detail.attempts.map(a => ({
      id: a['id'], generation: a['generation'], machineId: a['machine_id'], state: a['state'],
      failurePhase: a['failure_phase'] ?? null, result: a['result'] ?? null,
      startedAt: a['started_at'] ?? null, finishedAt: a['finished_at'] ?? null,
    }));
    const latest = attempts.at(-1);
    noStore(res);
    res.json({
      item: {
        id: detail.item.id, cardId: detail.item.card_id, type: detail.item.type, subtype: detail.item.subtype,
        state: detail.item.state, targetMachine: detail.item.target_machine, approvalMode: detail.item.approval_mode,
        idempotencyKey: detail.item.idempotency_key, createdAt: detail.item.created_at,
      },
      result: latest?.result ?? null,
      attempts,
    });
  }));

  // The registry preview/apply pair over HTTPS, read from the private YAML on this server, with the store's
  // compare-and-swap: apply needs the base and candidate revisions the preview returned.
  router.post('/node-registry/preview', wrap(async (_req, res) => {
    requireOwner(res, 'preview the host registry');
    const preview = await boardErrors(() => adminStore.preview(registryCandidate()));
    noStore(res);
    res.json(preview);
  }));
  router.post('/node-registry/apply', wrap(async (req, res) => {
    requireOwner(res, 'apply the host registry');
    const b = parseOr400(RegistryApplyBody, req.body);
    const applied = await boardErrors(() => adminStore.apply(registryCandidate(), b.baseRevision, b.revision));
    noStore(res);
    res.json(applied);
  }));

  // A one-use enrollment code for a registered machine. The code is in this response only; the CLI writes it to
  // a private file and never prints it.
  router.post('/node-enrollment', wrap(async (req, res) => {
    requireOwner(res, 'issue a machine enrollment code');
    const b = parseOr400(EnrollmentBody, req.body);
    const issued = await boardErrors(() => adminStore.withActive((registry, client) =>
      new HostService(pool, registry, client).issueCode(b.machine)));
    noStore(res);
    res.json({ machine: b.machine, code: issued.code });
  }));

  // Create and assign go through the org's verbs: the repo rule and the team mention live there.
  router.post('/cards', wrap(async (req, res) => {
    checkAgentBoardScope(req, 'create');
    const b = parseOr400(NewCardBody, req.body);
    const me = await agentOf(caller(res));
    const r = await boardErrors(() => createBoardTask(me, b, 'app', oldSpelling));
    res.status(201).json({ card: r.card, message: r.message });
  }));

  router.post('/cards/:id/assign', wrap(async (req, res) => {
    const id = parseOr400(Id, req.params['id']);
    checkAgentBoardScope(req, 'assign', id);
    const b = parseOr400(AssignBody, req.body);
    const me = await agentOf(caller(res));
    if (b.assignee === null) {
      const response = { card: await boardErrors(() => assignCard(me.name, id, null)) } as unknown as BoardCardResponse;
      res.json(response);
      return;
    }
    const r = await boardErrors(() => assignBoardTask(me, id, b.assignee!, b, 'app', oldSpelling));
    res.json({ card: r.card, message: r.message });
  }));

  // The area and project tag alone: set, change or clear (area null) without reassigning or waking anyone.
  // The path keeps its name: the tag is what a card's project chip shows.
  router.post('/cards/:id/project', wrap(async (req, res) => {
    const id = parseOr400(Id, req.params['id']);
    checkAgentBoardScope(req, 'tag', id);
    const b = parseOr400(TagBody, req.body);
    const ref = await boardErrors(() => trackerRef(b, oldSpelling));
    // `area: null` clears both. A project sent without an area is passed on, so the board function refuses it
    // ("a project needs an area") instead of the tag being dropped without a word.
    const tag = b.area === null ? { area: null, project: null } : { area: ref.area ?? null, project: ref.project ?? null };
    const response = { card: await boardErrors(() => tagCard(caller(res).name, id, tag)) } as unknown as BoardCardResponse;
    res.json(response);
  }));

  // Changes requested on a review card: a new round for the builder, the review card parked until it is done.
  router.post('/cards/:id/redo', wrap(async (req, res) => {
    const id = parseOr400(Id, req.params['id']);
    checkAgentBoardScope(req, 'redo', id);
    const b = parseOr400(RedoBody, req.body);
    const me = await agentOf(caller(res));
    const r = await boardErrors(() => redoTask(me, id, b.changes, b.run_id));
    res.json({ escalated: r.escalated, task_id: r.task_id, rounds: r.rounds });
  }));

  router.post('/cards/:id/comment', wrap(async (req, res) => {
    const id = parseOr400(Id, req.params['id']);
    checkAgentBoardScope(req, 'comment', id);
    const b = parseOr400(CommentBody, req.body);
    res.status(201).json({ comment: await boardErrors(() => commentCard(caller(res).name, id, b.body)) });
  }));

  router.post('/cards/:id/move', wrap(async (req, res) => {
    const id = parseOr400(Id, req.params['id']);
    checkAgentBoardScope(req, 'move', id);
    const b = parseOr400(MoveBody, req.body);
    const response = { card: await boardErrors(() => moveCard(caller(res).name, id, b.status, b.note)) } as unknown as BoardCardResponse;
    res.json(response);
  }));

  // Blocked with its cause as data: `after` (dependency links) or `host` (host-down). Clears itself; see board_reclaim.
  router.post('/cards/:id/block', wrap(async (req, res) => {
    const id = parseOr400(Id, req.params['id']);
    checkAgentBoardScope(req, 'block', id);
    const b = parseOr400(BlockBody, req.body);
    const response = { card: await boardErrors(() => blockCard(caller(res).name, id, { kind: b.kind, reason: b.note, host: b.host, after: b.after })) } as unknown as BoardCardResponse;
    res.json(response);
  }));

  router.post('/cards/:id/link', wrap(async (req, res) => {
    const id = parseOr400(Id, req.params['id']);
    checkAgentBoardScope(req, 'link', id);
    const b = parseOr400(LinkBody, req.body);
    await boardErrors(() => linkCards(caller(res).name, id, b.depends_on));
    res.json({ ok: true });
  }));

  router.post('/cards/:id/flags', wrap(async (req, res) => {
    const id = parseOr400(Id, req.params['id']);
    checkAgentBoardScope(req, 'flags', id);
    const b = parseOr400(FlagsBody, req.body);
    const response = { card: await boardErrors(() => flagCard(caller(res).name, id, { shipNow: b.ship_now, needs: b.needs })) } as unknown as BoardCardResponse;
    res.json(response);
  }));

  router.post('/claim', wrap(async (req, res) => {
    checkAgentBoardScope(req, 'claim');
    const b = parseOr400(ClaimBody, req.body ?? {});
    const c = caller(res);
    // The owner's session claims as the owner's process (any lane); a token claims as its agent (its own cards, or any with dispatch).
    const card = await boardErrors(() => claimCard(c.viaToken ? c.name : null, { runtime: b.runtime, agent: b.agent, board: b.board, leaseMinutes: b.lease_minutes, wakeup: b.wakeup, taskId: b.task_id }));
    if (!card) {
      res.status(204).end();
      return;
    }
    res.json({ card });
  }));

  router.post('/cards/:id/heartbeat', wrap(async (req, res) => {
    const id = parseOr400(Id, req.params['id']);
    checkAgentBoardScope(req, 'heartbeat', id);
    const b = parseOr400(HeartbeatBody, req.body ?? {});
    const who = caller(res).name;
    let run = await boardErrors(() => heartbeat(who, id, { tokens: b.tokens, turns: b.turns, leaseMinutes: b.lease_minutes }));
    if (b.branch || b.pr) run = await boardErrors(() => recordRunOutput(who, id, { branch: b.branch, pr: b.pr }));
    res.json({ run });
  }));

  router.post('/cards/:id/finish', wrap(async (req, res) => {
    const id = parseOr400(Id, req.params['id']);
    checkAgentBoardScope(req, 'finish', id);
    const b = parseOr400(FinishBody, req.body);
    const response = { card: await boardErrors(() => finishCard(caller(res).name, id, { outcome: b.outcome, result: b.result, blockKind: b.block_kind, verification: b.verification, tokens: b.tokens, turns: b.turns, runId: b.run_id })) } as unknown as BoardCardResponse;
    res.json(response);
  }));

  // The live feed: one line per board event, a comment every 25 s so proxies keep the stream open.
  router.get('/events', (req: Request, res: Response) => {
    const vis = caller(res).viewer;
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    res.write(`: connected\n\n`);
    const send = (n: BoardNotice): void => {
      res.write(`data: ${JSON.stringify(n)}\n\n`);
    };
    let unsubscribe: (() => void) | null = null;
    const start = async (): Promise<void> => {
      // A token's agent hears only about the boards it may read.
      const allowed = vis === null ? null : new Set((await listBoards(vis)).map((b) => b.slug));
      unsubscribe = bus.subscribe((n) => {
        if (allowed === null || (n.board && allowed.has(n.board))) send(n);
      });
    };
    void start();
    const beat = setInterval(() => res.write(`: ping\n\n`), 25_000);
    req.on('close', () => {
      clearInterval(beat);
      unsubscribe?.();
    });
  });

  // While the Claude lanes' worker logs live on agent-hub, the card's log comes from there.
  router.get('/cards/:id/log', wrap(async (req, res) => {
    const id = parseOr400(Id, req.params['id']);
    if (!opts.hub?.url || !opts.hub.token) throw new HttpError(404, 'no worker log for this card: no agent-hub is configured here');
    const offset = typeof req.query['offset'] === 'string' ? req.query['offset'] : '0';
    let upstream: globalThis.Response;
    try {
      upstream = await fetch(`${opts.hub.url.replace(/\/+$/, '')}/tasks/${id}/log?offset=${encodeURIComponent(offset)}`, {
        headers: { Authorization: `Bearer ${opts.hub.token}` }, signal: AbortSignal.timeout(30_000),
      });
    } catch (err) {
      throw new HttpError(502, `agent-hub unreachable: ${(err as Error).message}`);
    }
    const body = (await upstream.json().catch(() => null)) as Record<string, unknown> | null;
    if (!upstream.ok) throw new HttpError(upstream.status === 401 ? 502 : upstream.status, typeof body?.error === 'string' ? body.error : `agent-hub ${upstream.status}`);
    noStore(res);
    res.json(body);
  }));

  // Tokens: who may reach the board from elsewhere. The owner's session only; minting stays on the CLI (the secret is shown once, in a terminal).
  const ownerOnly = (res: Response): void => {
    if (caller(res).viaToken) throw new HttpError(403, 'tokens are managed by the owner, from a session or the CLI');
  };
  router.get('/tokens', wrap(async (_req, res) => {
    ownerOnly(res);
    noStore(res);
    res.json({ tokens: await listTokens() });
  }));
  router.post('/tokens/:id/revoke', wrap(async (req, res) => {
    ownerOnly(res);
    const id = intParam(req.params['id'], 'token id');
    if (!(await revokeToken(id))) throw new HttpError(404, `no live token ${id}`);
    res.json({ ok: true });
  }));

  // The sweep a timer runs: lost leases and due schedules. Owner only.
  router.post('/reclaim', wrap(async (_req, res) => {
    ownerOnly(res);
    res.json({ reclaimed: await reclaim() });
  }));

  // A machine reports a host back up: host-down blocks on it go back to ready (at most 3 times a card), plus the
  // usual sweep. Any caller: it can only re-queue cards a host-down block already parked. The engine never probes a host.
  router.post('/host-up', wrap(async (req, res) => {
    const b = parseOr400(HostUpBody, req.body);
    res.json({ reclaimed: await boardErrors(() => reclaim(b.hosts)) });
  }));

  return router;
}

// The board accepts a per-machine bearer token, so it owns its session and origin checks.
export const routes: FeatureRoutes = ({ sessionGate, opts }) => [
  {
    path: '/api/board',
    router: boardRouter({
      ...(sessionGate ? { sessionGate } : {}),
      hub: opts.hub ?? { url: config.agentHubUrl, token: config.agentHubToken },
      ...opts.board,
    }),
    mount: 'public',
  },
];
