import { runtimeRouter } from '../org-runtime/routes.js';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Router, type Request, type RequestHandler } from 'express';
import { z } from 'zod';
import {
  authenticatePrincipal,
  hasAgentScope,
  type QueryableDb,
} from '../auth/principal.js';
import type { HostRegistry } from '@secondbrain/contracts/hosts';
import { HostRegistryStore } from '../hosts/registry.js';
import {
  agentActivity,
  agentRuns,
  channelMembers,
  dm,
  getAgent,
  getThread,
  listChannels,
  listTasks,
  markChannelRead,
  messagesBy,
  orgChart,
  OrgError,
  pageMessages,
  post,
  searchMessages,
  trackerRef,
  whoami,
  type Agent,
  type Kind,
} from '../org.js';
import { listApprovals, listFacts, shipDecide } from '../org-powers.js';
import { listEpisodes } from '../org-memory.js';
import { config } from '../config.js';
import { pool, query } from '../db.js';
import { log } from '../logger.js';
import { mimeOf, resolveVaultFile } from '../org-avatars.js';
import { HttpError, intParam, parseOr400, wrap } from './http.js';

/**
 * The /org page's API: the agent company's board read as the owner (the
 * human agent named by ORG_OWNER, who sees every channel). Writes are posted
 * as the owner too. Identity is fixed here, not taken from the request: the
 * only person with a session on this app is the owner.
 */

const Name = z.string().regex(/^[a-z0-9][a-z0-9-]{0,31}$/);
const Channel = z.string().regex(/^[a-z0-9][a-z0-9:-]{0,79}$/);
const Page = z.object({
  channel: Channel.optional(),
  after: z.coerce.number().int().nonnegative().optional(),
  before: z.coerce.number().int().positive().optional(),
  limit: z.coerce.number().int().min(1).max(500).optional(),
});
const PostBody = z.object({
  channel: Channel,
  body: z.string().trim().min(1).max(8000),
  kind: z.enum(['message', 'status', 'decision']).optional(),
  thread: z.number().int().positive().optional(),
});
const DmBody = z.object({ to: Name, body: z.string().trim().min(1).max(8000) });
const DecideBody = z.object({ note: z.string().trim().max(2000).optional() });
const Slug = z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/);
const TaskQuery = z.object({ area: Slug.optional(), project: Slug.optional(), feature: Slug.optional(), agent: Name.optional(), limit: z.coerce.number().int().min(1).max(1000).optional() });

interface AgentCaps {
  wakes_per_day: number;
  cooldown_minutes: number;
  max_runtime_minutes: number;
  lane: string | null;
  routines: { name: string; at?: string; on?: string; kind?: string }[];
}

async function orgErrors<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof OrgError) {
      const msg = err.message;
      throw new HttpError(/^unknown agent|^no channel|^no message/.test(msg) ? 404 : 400, msg);
    }
    throw err;
  }
}

async function readText(path: string): Promise<string | null> {
  return readFile(path, 'utf8').catch(() => null);
}

export interface OrgRouterOptions {
  sessionGate?: RequestHandler;
  db?: QueryableDb;
  owner?: string;
  getRegistry?: () => Promise<HostRegistry | null> | HostRegistry | null;
}

export function orgRouter(vaultRoot: string, opts: OrgRouterOptions = {}): Router {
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

  // Lane-1 auth: accepts browser owner session, ownerWorkstation sbn_ host token, or scoped hca_ agent token.
  router.use(authenticatePrincipal(db, { sessionGate: opts.sessionGate, ownerActor: ownerName, getRegistry }));
  router.use((req, res, next) => {
    const principal = req.principal;
    if (!principal) return next(new HttpError(401, 'Authentication required'));
    if (principal.kind === 'host' && !principal.ownerWorkstation) {
      return next(new HttpError(403, 'Host credential does not have ownerWorkstation privileges for org access'));
    }
    const actorName = principal.kind === 'agent' ? principal.persona : ownerName;
    res.locals['via'] =
      principal.kind === 'agent'
        ? `${principal.persona}@${principal.hostId}`
        : principal.kind === 'host'
          ? `host:${principal.machineId}`
          : 'app';
    getAgent(actorName).then(
      (a) => {
        res.locals['owner'] = a;
        next();
      },
      () =>
        next(
          principal.kind === 'agent'
            ? new HttpError(403, `unknown org agent persona: ${actorName}`)
            : new HttpError(503, `no org agent named ${actorName} in this database: run cli-org import on the server`),
        ),
    );
  });

  const requireOwnerSessionOnly = (req: Request): void => {
    if (req.principal?.kind !== 'owner') {
      throw new HttpError(403, 'Owner browser session required for this action');
    }
  };
  const checkAgentOrgScope = (req: Request, action: string, target?: string): void => {
    if (req.principal?.kind === 'agent' && !hasAgentScope(req.principal, 'org', action, target)) {
      throw new HttpError(403, `Agent token lacks org scope: ${action}${target ? `:${target}` : ''}`);
    }
  };

  router.use('/runtime', (req, _res, next) => {
    if (req.principal?.kind !== 'owner') return next(new HttpError(403, 'Owner browser session required for runtime management'));
    next();
  }, runtimeRouter());
  const owner = (res: { locals: Record<string, unknown> }): Agent => res.locals['owner'] as Agent;
  const viaOf = (res: { locals: Record<string, unknown> }): string => String(res.locals['via'] ?? 'app');

  /** Caps and routines per agent from the compiled org file in the vault; empty when it is missing. */
  const caps = async (): Promise<Record<string, AgentCaps>> => {
    const text = await readText(join(vaultRoot, '.agents', 'org', 'org-agents.json'));
    if (!text) return {};
    try {
      const doc = JSON.parse(text) as { agents?: Record<string, Partial<AgentCaps>> };
      return Object.fromEntries(
        Object.entries(doc.agents ?? {}).map(([n, a]) => [
          n,
          {
            wakes_per_day: a.wakes_per_day ?? 0,
            cooldown_minutes: a.cooldown_minutes ?? 0,
            max_runtime_minutes: a.max_runtime_minutes ?? 0,
            lane: a.lane ?? null,
            routines: a.routines ?? [],
          },
        ]),
      );
    } catch {
      return {};
    }
  };

  router.get(
    '/chart',
    wrap(async (_req, res) => {
      const [chart, activity, limits] = await Promise.all([orgChart(), agentActivity(), caps()]);
      res.json({
        teams: chart.teams,
        agents: chart.agents.map((a) => ({ ...a, activity: activity[a.name] ?? null, caps: limits[a.name] ?? null })),
      });
    }),
  );

  // An agent's portrait, the vault file its org entry names (docs/org-yaml.md "Avatars"). 404 when it has none or the
  // file is missing, so the pages fall back to the name chip. Cached for an hour: a redraw changes the file, not the URL.
  router.get(
    '/avatar/:name',
    wrap(async (req, res) => {
      const name = parseOr400(Name, req.params['name']);
      const { rows } = await query<{ avatar: string | null }>(`SELECT avatar FROM org_agents WHERE name = $1 AND retired_at IS NULL`, [name]);
      const abs = resolveVaultFile(vaultRoot, rows[0]?.avatar);
      const mime = abs ? mimeOf(abs) : null;
      if (!abs || !mime) throw new HttpError(404, `no avatar for ${name}`);
      res.setHeader('Cache-Control', 'private, max-age=3600');
      res.type(mime);
      res.sendFile(abs, { dotfiles: 'allow' }, (err) => {
        if (err && !res.headersSent) res.status(404).json({ error: `no avatar file for ${name}` });
      });
    }),
  );

  router.get(
    '/channels',
    wrap(async (_req, res) => {
      res.json({ channels: await listChannels(owner(res)) });
    }),
  );

  router.get(
    '/channels/:slug/members',
    wrap(async (req, res) => {
      const slug = parseOr400(Channel, req.params['slug']);
      checkAgentOrgScope(req, 'read', slug);
      res.json({ members: await orgErrors(() => channelMembers(owner(res), slug)) });
    }),
  );

  router.post(
    '/channels/:slug/read',
    wrap(async (req, res) => {
      const slug = parseOr400(Channel, req.params['slug']);
      checkAgentOrgScope(req, 'read', slug);
      await orgErrors(() => markChannelRead(owner(res), slug));
      res.json({ ok: true });
    }),
  );

  router.get(
    '/messages',
    wrap(async (req, res) => {
      const q = parseOr400(Page, req.query);
      checkAgentOrgScope(req, 'read', q.channel);
      const messages = await orgErrors(() => pageMessages(owner(res), q.channel, q));
      res.setHeader('Cache-Control', 'no-store');
      res.json({ messages, cursor: messages.length ? messages[messages.length - 1]!.id : (q.after ?? 0) });
    }),
  );

  router.get(
    '/thread/:id',
    wrap(async (req, res) => {
      const id = intParam(req.params['id'], 'message id');
      res.json({ messages: await orgErrors(() => getThread(owner(res), id)) });
    }),
  );

  router.get(
    '/search',
    wrap(async (req, res) => {
      const { q, limit } = parseOr400(z.object({ q: z.string().trim().min(1).max(200), limit: z.coerce.number().int().min(1).max(200).optional() }), req.query);
      res.json({ messages: await searchMessages(owner(res), q, limit) });
    }),
  );

  router.get(
    '/agents/:name',
    wrap(async (req, res) => {
      const name = parseOr400(Name, req.params['name']);
      const agent = await orgErrors(() => getAgent(name));
      const [who, runs, posts, limits, prompt, memory, episodes] = await Promise.all([
        whoami(agent),
        agentRuns(name),
        messagesBy(owner(res), name),
        caps(),
        readText(join(vaultRoot, '.claude', 'agents', `${name}.md`)),
        readText(join(vaultRoot, '.agents', 'org', 'memory', `${name}.md`)),
        listEpisodes(name, 20),
      ]);
      res.json({
        agent: who.agent,
        team: who.team,
        is_lead: who.is_lead,
        reports: who.reports,
        channels: who.channels,
        open_wakeups: who.wakeups,
        runs,
        posts,
        caps: limits[name] ?? null,
        // The compiled definition minus its frontmatter: the identity, personality and rules the agent runs with.
        prompt: prompt ? prompt.replace(/^---\n[\s\S]*?\n---\n/, '').trim() : null,
        // The hand-written memory file and the finished wakes behind it. The bot's durable claims are memory_facts
        // tagged with its name now (engine core v2 phase 6): read them with `secondbrain memory list --agent <name>`.
        memory,
        memory_path: `.agents/org/memory/${name}.md`,
        episodes,
      });
    }),
  );

  // The work graph: cards for bots with their area and project (task_links). Status lives on the kanban (agent-hub).
  router.get(
    '/tasks',
    wrap(async (req, res) => {
      const { area, project, feature, ...q } = parseOr400(TaskQuery, req.query);
      // An older page may still ask with ?project=<area>&feature=<project>: read it, and say so in the log.
      const ref = await orgErrors(() => trackerRef({ area, project, feature }, (line) => log.warn(`org API: ${line}`)));
      res.setHeader('Cache-Control', 'no-store');
      res.json({ tasks: await listTasks({ ...q, ...ref }) });
    }),
  );

  router.post(
    '/post',
    wrap(async (req, res) => {
      const b = parseOr400(PostBody, req.body);
      checkAgentOrgScope(req, 'post', b.channel);
      const m = await orgErrors(() => post(owner(res), b.channel, b.body, { kind: b.kind as Kind | undefined, thread: b.thread, run: viaOf(res) }));
      res.status(201).json(m);
    }),
  );

  // Ship approvals: the panel on /org. Only the owner has a session here, so approving from the page is the owner's yes.
  router.get(
    '/approvals',
    wrap(async (req, res) => {
      res.json(await listApprovals({ pending: req.query['pending'] === '1', limit: 50 }));
    }),
  );

  router.post(
    '/approvals/:id/:decision',
    wrap(async (req, res) => {
      requireOwnerSessionOnly(req);
      const id = parseOr400(z.coerce.number().int().positive(), req.params['id']);
      const decision = parseOr400(z.enum(['approve', 'deny']), req.params['decision']);
      const b = parseOr400(DecideBody, req.body ?? {});
      if (decision === 'deny' && !b.note) throw new HttpError(400, 'a denial says why');
      res.json(await orgErrors(() => shipDecide(owner(res), id, decision === 'approve', b.note, {})));
    }),
  );

  router.get(
    '/facts',
    wrap(async (req, res) => {
      res.json(await listFacts({ subject: typeof req.query['subject'] === 'string' ? req.query['subject'] : undefined, limit: 100 }));
    }),
  );

  router.post(
    '/dm',
    wrap(async (req, res) => {
      const b = parseOr400(DmBody, req.body);
      checkAgentOrgScope(req, 'dm', b.to);
      const m = await orgErrors(() => dm(owner(res), b.to, b.body, { run: viaOf(res) }));
      res.status(201).json(m);
    }),
  );

  return router;
}
