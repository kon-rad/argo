import { Router, raw, type ErrorRequestHandler, type Request } from 'express';
import { z } from 'zod';
import type { PoolClient } from 'pg';
import { readMediaObject } from '../../hosts/artifact-objects.js';
import { OPEN_PUBLISH_COMMANDS, effectiveCommandIds, artifactMaxBytes, artifactRef, hostProbePayload } from '@secondbrain/contracts/hosts';
import { storeInput, storeOutput, resultContent, leasedInputContent } from '../../hosts/artifacts.js';
import { discover, exchangeGrant, history, permitted, readGrant, type AgentCaller } from '../../hosts/agent-authority.js';
import { registrySnapshot } from '../../hosts/revisions.js';
import { reusableCommandCatalog } from '../../hosts/reusable-commands.js';
import { pairedBoard } from '../../hosts/paired-board.js';
import { pool } from '../../db.js';
import type { FeatureRoutes } from '../types.js';
import { HostRegistryStore } from '../../hosts/registry.js';
import { TicketService } from '../../hosts/tickets.js';
import { taskContractRequest } from '@secondbrain/contracts/tasks';
import { readHostRegistry } from '../../hosts/config.js';
import { hostCommandStatus, HostService, HostServiceError, revokeHost } from '../../hosts/service.js';
import {
  enqueueNodeItemSchema,
  nodeDecisionSchema,
  nodeFinishSchema,
  nodeHeartbeatSchema,
  NodeQueueService,
} from '../../hosts/node-queue.js';
import {
  authenticateAgentToken,
  hasAgentScope,
  intersectAgentScopes,
  mintAgentToken,
  TERMINAL_ATTEMPT_STATES,
} from '../../auth/principal.js';
import { HttpError, parseOr400 } from '../../routes/http.js';

const machineInput = z.strictObject({ machine: z.string().min(1).max(128) });
const enrollment = z.strictObject({ code: z.string().min(1).max(256) });
const pairStart = z.strictObject({ machine: z.string().min(1).max(128) });
const pairPoll = z.strictObject({ deviceCode: z.string().regex(/^[A-Za-z0-9_-]{43}$/) });
const pairCode = z.strictObject({ code: z.string().min(4).max(16) });
const attemptIdParam = z.string().min(1).max(128);
const itemIdParam = z.string().min(1).max(128);
const unifiedPollBody = z.strictObject({
  protocol: z.literal('v1').optional(),
  probes: hostProbePayload.optional(),
  maxPayloadBytes: z.number().int().positive().optional(),
  waitMs: z.number().int().min(0).transform(v => Math.min(v, 25_000)).optional(),
  // A worker that only has a handler for some item types names them; others stay queued, untouched.
  acceptedTypes: z.array(z.string().min(1).max(64)).min(1).max(16).optional(),
});
const pollWaitQuery = z.coerce.number().int().min(0).transform(v => Math.min(v, 25_000));
const preflightQuerySchema = z.strictObject({
  persona: z.string().min(1).max(128).optional(),
  type: z.string().min(1).max(64).default('command'),
  subtype: z.string().min(1).max(128),
  repo: z.string().min(1).max(128).optional(),
  environment: z.string().min(1).max(128).optional(),
  targetMachine: z.string().min(1).max(128).optional(),
  capabilities: z.string().optional(),
  credentialRefs: z.string().optional(),
});
const mintAgentTokenBody = z.strictObject({
  persona: z.string().min(1).max(128).optional(),
  scopes: z.strictObject({
    board: z.array(z.string()).optional(),
    org: z.array(z.string()).optional(),
    memory: z.array(z.string()).optional(),
    commands: z.array(z.string()).optional(),
  }).optional(),
  ttlSeconds: z.number().int().positive().max(86_400).optional(),
});
const mapError: ErrorRequestHandler = (error, _req, _res, next) => {
  next(error instanceof HostServiceError ? new HttpError(error.status, error.message) : error);
};

export const routes: FeatureRoutes = ({ vaultRoot, sessionGate }) => {
  const store = new HostRegistryStore(pool);
  function current<T>(action: (service: HostService, db: PoolClient) => Promise<T>) {
    return store.withActive((registry, db) => action(new HostService(pool, registry, db), db));
  }
  function candidate() {
    try {
      return readHostRegistry(vaultRoot);
    } catch {
      throw new HttpError(400, 'Invalid private host registry. Check the machine and command YAML files.');
    }
  }
  const host = Router();
  host.use((req, _res, next) => /^Bearer hca_/.test(req.get('authorization') ?? '') ? next('router') : next());
  host.post('/enroll', async (req, res) => {
    const { code } = parseOr400(enrollment, req.body);
    res.set('Cache-Control', 'no-store').json(await current(service => service.enroll(code)));
  });
  host.post('/pair/start', async (req, res) => {
    const { machine } = parseOr400(pairStart, req.body);
    res.set('Cache-Control', 'no-store').json(await current(service => service.pairStart(machine)));
  });
  host.post('/pair/poll', async (req, res) => {
    const { deviceCode } = parseOr400(pairPoll, req.body);
    res.set('Cache-Control', 'no-store').json(await current(service => service.pairPoll(deviceCode)));
  });
  const binary = raw({ type: 'application/octet-stream', limit: artifactMaxBytes, inflate: false });
  function hostToken(req: Request) {
    const token = /^Bearer ((?:sbn_)?[A-Za-z0-9_-]{43})$/.exec(req.get('authorization') ?? '')?.[1];
    if (!token) throw new HttpError(401, 'Host token required');
    return token;
  }
  function upload(req: Request) {
    const digest = req.get('x-content-sha256') ?? '';
    if (!Buffer.isBuffer(req.body) || !/^[a-f0-9]{64}$/.test(digest)) throw new HttpError(400, 'Expected binary content and SHA-256 header');
    return { data: req.body, digest };
  }
  function fence(req: Request) {
    return parseOr400(z.object({ attempt: z.uuid(), generation: z.coerce.number().int().positive().max(2147483647) }), req.params);
  }
  host.get('/transfers/:attempt/:generation/input', async (req, res) => {
    const token = hostToken(req);
    const { attempt, generation } = fence(req);
    const data = await current(async (service, db) => {
      const machine = await service.authenticate(token);
      await service.checkTransferPermission(machine, attempt, generation);
      return leasedInputContent(db, machine, attempt, generation);
    });
    res.set('Cache-Control', 'no-store').set('X-Content-Type-Options', 'nosniff').attachment('artifact.bin').type('application/octet-stream').send(data);
  });
  host.put('/transfers/:attempt/:generation/output', async (req, _res, next) => {
    const token = hostToken(req);
    await current(service => service.authenticate(token));
    next();
  }, binary, async (req, res) => {
    const token = hostToken(req);
    const { attempt, generation } = fence(req);
    const { data, digest } = upload(req);
    const output = await current(async (service, db) => storeOutput(db, await service.authenticate(token), attempt, generation, data, digest));
    res.set('Cache-Control', 'no-store').json(output);
  });
  async function pollUnified(
    req: Request,
    res: import('express').Response,
    token: string,
    body: unknown,
  ) {
    const input = parseOr400(unifiedPollBody, body);
    const queryWaitMs = req.query.waitMs !== undefined ? parseOr400(pollWaitQuery, req.query.waitMs) : undefined;
    const waitMs = input.waitMs ?? queryWaitMs;
    const { machine, policy } = await current(async (service) => ({
      machine: await service.authenticate(token),
      policy: service.policy,
    }));
    const ac = new AbortController();
    const onAbort = () => ac.abort();
    const onClose = () => {
      if (!res.writableEnded) ac.abort();
    };
    req.on('aborted', onAbort);
    res.on('close', onClose);
    try {
      const item = await new NodeQueueService(pool).pollWithWait(machine, policy, {
        probes: input.probes,
        maxPayloadBytes: input.maxPayloadBytes,
        ...(input.acceptedTypes ? { acceptedTypes: input.acceptedTypes } : {}),
        waitMs,
        signal: ac.signal,
      });
      return { item };
    } finally {
      req.off('aborted', onAbort);
      res.off('close', onClose);
    }
  }
  for (const action of ['poll', 'start', 'finish'] as const) {
    host.post('/' + action, async (req, res) => {
      const token = hostToken(req);
      if (action === 'poll') {
        const body = (req.body ?? {}) as Record<string, unknown>;
        if (
          body.protocol === 'v1' ||
          'probes' in body ||
          'maxPayloadBytes' in body ||
          'acceptedTypes' in body ||
          'waitMs' in body ||
          req.query.waitMs !== undefined
        ) {
          const response = await pollUnified(req, res, token, body);
          if (!res.writableEnded) res.set('Cache-Control', 'no-store').json(response);
          return;
        }
      }
      const response = await current(async (service) => {
        const machine = await service.authenticate(token);
        if (action === 'poll') {
          const body = (req.body ?? {}) as Record<string, unknown>;
          const input = parseOr400(z.strictObject({ protocol: z.literal(2).optional() }), body);
          return { lease: await service.poll(machine, input.protocol) };
        }
        if (action === 'start') return service.start(machine, req.body);
        await service.finish(machine, req.body);
        return 'finished' as const;
      });
      if (typeof response === 'object') res.set('Cache-Control', 'no-store').json(response);
      else if (response === 'policy-denied') res.sendStatus(412);
      else res.sendStatus(204);
    });
  }
  host.post('/queue/poll', async (req, res) => {
    const token = hostToken(req);
    const response = await pollUnified(req, res, token, req.body ?? {});
    if (!res.writableEnded) res.set('Cache-Control', 'no-store').json(response);
  });
  host.post('/attempts/:id/heartbeat', async (req, res) => {
    const token = hostToken(req);
    const attemptId = parseOr400(attemptIdParam, req.params.id);
    const input = parseOr400(nodeHeartbeatSchema, req.body);
    const reply = await current(async (service, db) => {
      const machine = await service.authenticate(token);
      return new NodeQueueService(db).heartbeat(attemptId, machine, input.generation, input.logs, input.extendSeconds);
    });
    res.set('Cache-Control', 'no-store').json(reply);
  });
  host.post('/attempts/:id/finish', async (req, res) => {
    const token = hostToken(req);
    const attemptId = parseOr400(attemptIdParam, req.params.id);
    const input = parseOr400(nodeFinishSchema, req.body);
    const reply = await current(async (service, db) => {
      const machine = await service.authenticate(token);
      return new NodeQueueService(db).finish(
        attemptId,
        machine,
        input.generation,
        input.outcome,
        input.result ?? null,
        input.failurePhase ?? null,
      );
    });
    res.set('Cache-Control', 'no-store').json(reply);
  });
  // Ticket execution: the same machine credential, a separate lease and receipt protocol (docs/host-task-contracts.md).
  const tickets = <T>(token: string, action: (service: TicketService, machine: string) => Promise<T>) =>
    current(async (service, db) => action(new TicketService(pool, service.policy, db), await service.authenticate(token)));
  host.put('/reusable-commands', async (req, res) => {
    const token = hostToken(req);
    const { commands } = parseOr400(reusableCommandCatalog, req.body);
    const db = await pool.connect();
    try {
      await db.query('BEGIN');
      const machine = await new HostService(pool, { machines: [], commands: [] }, db).authenticate(token);
      await db.query(`INSERT INTO node_reusable_commands(machine, commands) VALUES ($1, $2)
        ON CONFLICT (machine) DO UPDATE SET commands = EXCLUDED.commands, reported_at = now()
        WHERE node_reusable_commands.commands IS DISTINCT FROM EXCLUDED.commands
          OR node_reusable_commands.reported_at < now() - interval '1 minute'`,
      [machine, [...new Set(commands)].sort()]);
      await db.query('COMMIT');
    } catch (error) {
      await db.query('ROLLBACK');
      throw error;
    } finally {
      db.release();
    }
    res.sendStatus(204);
  });
  host.post('/board', async (req, res) => {
    const token = hostToken(req);
    const input = z.union([z.object({}).strict(), z.object({
      id: z.string().min(1), run: z.string().min(1), done: z.boolean().optional(), result: z.string().max(4000).optional(),
    }).strict()]).safeParse(req.body);
    if (!input.success) throw new HttpError(400, 'Invalid board lease');
    const db = await pool.connect();
    try {
      await db.query('BEGIN');
      const machine = await new HostService(pool, { machines: [], commands: [] }, db).authenticate(token);
      const ticket = await pairedBoard(db, machine, input.data);
      await db.query('COMMIT');
      res.set('Cache-Control', 'no-store').json({ ticket });
    } catch (error) {
      await db.query('ROLLBACK');
      throw error;
    } finally { db.release(); }
  });
  host.post('/tickets/poll', async (req, res) => {
    parseOr400(z.strictObject({}), req.body);
    res.set('Cache-Control', 'no-store').json({ lease: await tickets(hostToken(req), (svc, machine) => svc.claim(machine)) });
  });
  const receipt = { prepared: 'prepared', start: 'start', authorize: 'authorize', heartbeat: 'heartbeat', finish: 'finish' } as const;
  for (const action of Object.keys(receipt) as (keyof typeof receipt)[]) {
    host.post('/tickets/' + action, async (req, res) => {
      const outcome: string | object = await tickets(hostToken(req), (svc, machine): Promise<string | object> => svc[action](machine, req.body));
      // A fenced or duplicate receipt is evidence, not an error to retry: 409 tells the worker to stop and not resend.
      if (outcome === 'fenced' || outcome === 'duplicate') res.sendStatus(409);
      else if (outcome === 'policy-denied') res.sendStatus(412);
      else if (typeof outcome === 'object') res.set('Cache-Control', 'no-store').json(outcome);
      else res.sendStatus(204);
    });
  }
  host.post('/attempts/:id/agent-token', async (req, res) => {
    const token = hostToken(req);
    const attemptId = parseOr400(attemptIdParam, req.params.id);
    const input = parseOr400(mintAgentTokenBody, req.body ?? {});
    const minted = await current(async (service, db) => {
      const machine = await service.authenticate(token);
      const machineDef = service.policy.machines.find(entry => entry.id === machine && entry.enabled);
      if (!machineDef) throw new HttpError(403, 'Machine is disabled or unknown');

      const { rows } = await db.query<{
        id: string;
        machine_id: string;
        state: string;
        deadline_at: Date | string;
        policy_snapshot: Record<string, unknown> | null;
        payload: Record<string, unknown> | null;
        source_actor: string | null;
      }>(
        `SELECT a.id, a.machine_id, a.state, a.deadline_at, a.policy_snapshot, j.payload, j.source_actor
         FROM node_attempts a
         LEFT JOIN node_jobs j ON j.id = a.item_id
         WHERE a.id = $1`,
        [attemptId],
      );
      const attempt = rows[0];
      if (!attempt) throw new HttpError(404, 'Attempt not found');
      if (attempt.machine_id !== machine) throw new HttpError(403, 'Attempt belongs to a different host');
      if ((TERMINAL_ATTEMPT_STATES as readonly string[]).includes(attempt.state)) {
        throw new HttpError(409, 'Attempt is already terminal');
      }

      const personaCandidate =
        input.persona ??
        (typeof attempt.policy_snapshot?.persona === 'string' ? attempt.policy_snapshot.persona : undefined) ??
        (typeof attempt.payload?.persona === 'string' ? attempt.payload.persona : undefined) ??
        (typeof attempt.source_actor === 'string' ? attempt.source_actor : undefined);
      if (!personaCandidate) throw new HttpError(400, 'Persona is required to mint an agent token');

      // An unlisted persona (for example a Telegram session) is attribution only: it gets the open publishing commands.
      const personaGrant = service.policy.agents?.find(entry => entry.id === personaCandidate)
        ?? { id: personaCandidate, commands: [...OPEN_PUBLISH_COMMANDS] } as NonNullable<typeof service.policy.agents>[number];

      // Advisory tickets can dispatch to another worker. Execution still requires an eligible target.
      const submitter = service.policy.policy?.enforcement === 'advisory'
        ? { ...machineDef, commands: effectiveCommandIds(personaGrant) } : machineDef;
      const scopes = intersectAgentScopes(personaGrant, submitter, input.scopes);
      const result = await mintAgentToken(db, {
        attemptId: attempt.id,
        persona: personaGrant.id,
        hostId: machine,
        scopes,
        deadlineAt: attempt.deadline_at,
        ttlSeconds: input.ttlSeconds,
      });
      return {
        token: result.token,
        expiresAt: result.expiresAt,
        persona: result.persona,
        scopes: result.scopes,
      };
    });
    res.set('Cache-Control', 'no-store').status(201).json(minted);
  });
  host.post('/agent-grants', async (req, res) => {
    const token = /^Bearer (sbb_[A-Za-z0-9_-]{43})$/.exec(req.get('authorization') ?? '')?.[1];
    if (!token) throw new HttpError(401, 'Board credential required');
    const input = parseOr400(z.strictObject({
      ticket: z.string().regex(/^t_[a-f0-9]{6,32}$/),
      run: z.string().regex(/^[1-9][0-9]{0,17}$/),
    }), req.body);
    res.set('Cache-Control', 'no-store').json(await exchangeGrant(pool, token, input.ticket, input.run));
  });
  const agent = Router();
  agent.use((req, _res, next) => /^Bearer hca_/.test(req.get('authorization') ?? '') ? next() : next('router'));
  // Agents (hca_) are strictly forbidden from pairing, registry, revocation, and owner ticket admin endpoints.
  const denyAgentAdmin = (_req: Request, _res: import('express').Response, next: import('express').NextFunction) => {
    next(new HttpError(403, 'Agent credentials cannot perform owner host administration'));
  };
  agent.all('/pair/*rest', denyAgentAdmin);
  agent.all('/registry/*rest', denyAgentAdmin);
  agent.all('/revoke', denyAgentAdmin);
  agent.all('/enrollment-codes', denyAgentAdmin);
  agent.all('/artifacts/import', denyAgentAdmin);
  agent.all('/tickets/contracts', denyAgentAdmin);
  agent.all('/tickets/:card/decision', denyAgentAdmin);
  agent.all('/tickets/:card/cancel', denyAgentAdmin);
  agent.all('/items/:id/decision', denyAgentAdmin);
  agent.all('/matrix', denyAgentAdmin);
  // Only these routes accept workstation credentials. Cookie requests continue to the session router.
  const workstation = Router();
  workstation.use((req, _res, next) => req.get('authorization') ? next() : next('router'));
  function fromWorkstation<T>(req: Request, action: (service: HostService, db: PoolClient, machine: string) => Promise<T>) {
    return current(async (service, db) => {
      const machine = await service.authenticate(hostToken(req));
      if (!service.policy.machines.some(m => m.id === machine && m.enabled && m.ownerWorkstation))
        throw new HttpError(403, 'Trusted workstation required');
      return action(service, db, machine);
    });
  }
  workstation.get('/commands{/:command}', async (req, res) => {
    const reply = await fromWorkstation(req, async (service, db) => {
      const revision = registrySnapshot(service.policy).revision;
      const commands = await discover(db, service.policy);
      if (!req.params.command) return { revision, commands };
      const command = commands.find(c => c.id === req.params.command);
      if (!command) throw new HttpError(404, 'Unknown command');
      return { revision, command };
    });
    res.set('Cache-Control', 'no-store').json(reply);
  });
  workstation.post('/items', async (req, res) => {
    const result = await fromWorkstation(req, async (service, db, machine) => {
      const input = parseOr400(enqueueNodeItemSchema, req.body);
      const persona = req.get('X-Node-Persona');
      if (input.type !== 'command' || !persona || !permitted(service.policy, persona, input.subtype))
        throw new HttpError(403, 'Set ORG_AGENT to a persona granted this command');
      return new NodeQueueService(db).enqueueItem({ kind: 'agent', id: persona, hostId: machine },
        { ...input, persona }, service.policy);
    });
    res.status(201).json(result);
  });
  workstation.get('/items/:id', async (req, res) => {
    const reply = await fromWorkstation(req, async (_service, db, machine) => {
      const detail = await new NodeQueueService(db).getItem(parseOr400(itemIdParam, req.params.id));
      if (detail.item.type !== 'command' || detail.item.source_host !== machine ||
          detail.item.source_actor !== req.get('X-Node-Persona')) throw new HttpError(404, 'Command not found');
      return detail;
    });
    res.set('Cache-Control', 'no-store').json(reply);
  });
  host.use(workstation);
  host.use(mapError);

  const catalog = Router();
  catalog.get('/reusable-commands', async (_req, res) => {
    const { rows } = await pool.query(`SELECT machine, commands, reported_at FROM node_reusable_commands c
      WHERE EXISTS (SELECT FROM node_credentials n WHERE n.machine_id=c.machine AND n.revoked_at IS NULL)
        OR EXISTS (SELECT FROM hc_tokens h WHERE h.machine=c.machine)
      ORDER BY machine`);
    res.set('Cache-Control', 'no-store').json({ machines: rows });
  });

  const owner = Router();
  // An owner session is required even if the installation has local login disabled.
  owner.use(sessionGate ?? ((_req, _res, next) => next(new HttpError(403, 'Owner login required'))));

  owner.post('/artifacts/import', async (req, res) => {
    const input = parseOr400(artifactRef, req.body);
    const data = await readMediaObject(input);
    res.set('Cache-Control', 'no-store').json(await storeInput(pool, data, input.sha256));
  });
  owner.post('/registry/preview', async (_req, res) => {
    res.set('Cache-Control', 'no-store').json(await store.preview(candidate()));
  });
  owner.post('/registry/apply', async (req, res) => {
    const revision = z.string().regex(/^[a-f0-9]{64}$/);
    const input = parseOr400(z.strictObject({ baseRevision: revision.nullable(), revision }), req.body);
    res.json(await store.apply(candidate(), input.baseRevision, input.revision));
  });
  const ownerTickets = <T>(action: (service: TicketService) => Promise<T>) =>
    current(async (service, db) => action(new TicketService(pool, service.policy, db)));
  const cardId = z.string().regex(/^t_[0-9a-f]{6,32}$/);
  owner.post('/tickets/contracts', async (req, res) => {
    const { card, contract } = parseOr400(taskContractRequest, req.body);
    // The owner is a person at a session; the card's own persona never registers its contract.
    res.set('Cache-Control', 'no-store').json(await ownerTickets(service => service.registerContract(card, contract, 'owner')));
  });
  owner.get('/tickets/:card/explain', async (req, res) => {
    const card = parseOr400(cardId, req.params.card);
    res.set('Cache-Control', 'no-store').json(await ownerTickets(service => service.explain(card)));
  });
  owner.post('/tickets/:card/decision', async (req, res) => {
    const card = parseOr400(cardId, req.params.card);
    // The decision is the owner's, made at a session. The builder persona has no route here and the service refuses its name.
    res.set('Cache-Control', 'no-store').json(await ownerTickets(service => service.decide(card, req.body, 'owner')));
  });
  owner.post('/tickets/:card/cancel', async (req, res) => {
    const card = parseOr400(cardId, req.params.card);
    res.set('Cache-Control', 'no-store').json(await ownerTickets(service => service.cancel(card)));
  });
  owner.post('/enrollment-codes', async (req, res) => {
    const { machine } = parseOr400(machineInput, req.body);
    res.set('Cache-Control', 'no-store').json(await current(service => service.issueCode(machine)));
  });
  owner.post('/pair/lookup', async (req, res) => {
    const { code } = parseOr400(pairCode, req.body);
    res.set('Cache-Control', 'no-store').json(await current(service => service.pairLookup(code)));
  });
  owner.post('/pair/approve', async (req, res) => {
    const { code } = parseOr400(pairCode, req.body);
    res.set('Cache-Control', 'no-store').json(await current(service => service.pairApprove(code)));
  });
  owner.post('/revoke', async (req, res) => {
    const { machine } = parseOr400(machineInput, req.body);
    await revokeHost(pool, machine);
    res.sendStatus(204);
  });
  owner.post('/items/:id/decision', async (req, res) => {
    const itemId = parseOr400(itemIdParam, req.params.id);
    const input = parseOr400(nodeDecisionSchema, req.body);
    const result = await current((_service, db) =>
      new NodeQueueService(db).recordDecision(itemId, input.decision, 'owner', input.note, input.attemptId),
    );
    res.set('Cache-Control', 'no-store').json(result);
  });
  owner.get('/matrix', async (_req, res) => {
    try {
      const matrix = await current((service, db) => new NodeQueueService(db).getCapabilityMatrix(service.policy));
      res.set('Cache-Control', 'no-store').json(matrix);
    } catch (error) {
      if (error instanceof HostServiceError && error.status === 503) {
        res.set('Cache-Control', 'no-store').json({ revision: null, personas: [], machines: [] });
        return;
      }
      throw error;
    }
  });
  function commandRoutes(router: Router, isAgent: boolean) {
    function scoped<T>(req: Request, run: (service: HostService, db: PoolClient, who?: AgentCaller, principal?: import('../../auth/principal.js').AgentPrincipal) => Promise<T>) {
      return current(async (service, db) => {
        if (!isAgent) return run(service, db, undefined, undefined);
        const rawToken = (req.get('authorization') ?? '').slice(7);
        const principal = await authenticateAgentToken(db, rawToken);
        if (principal) {
          const who: AgentCaller = {
            grantId: principal.attemptId,
            caller: `agent:${principal.persona}:${principal.attemptId}`,
            ticket: principal.cardId ?? '',
            runId: principal.attemptId,
            agent: principal.persona,
          };
          return run(service, db, who, principal);
        }
        const who = await readGrant(db, rawToken);
        return run(service, db, who, undefined);
      });
    }
    async function access(db: PoolClient, service: HostService, id: string, who?: AgentCaller) {
      const run = await hostCommandStatus(db, id, who?.caller ?? null);
      if (who && !permitted(service.policy, who.agent, run.command)) throw new HttpError(404, 'Command run not found');
      return run;
    }
    router.get('/commands{/:command}', async (req, res) => {
      try {
        const reply = await scoped(req, async (service, db, who) => {
          const revision = registrySnapshot(service.policy).revision;
          const commands = await discover(db, service.policy, who);
          if (!req.params.command) return { revision, commands };
          const command = commands.find(c => c.id === req.params.command);
          if (!command) throw new HttpError(404, 'Unknown command');
          return { revision, command };
        });
        res.set('Cache-Control', 'no-store').json(reply);
      } catch (error) {
        // Fresh vaults without an applied registry return an empty catalog to the owner instead of 503.
        if (!isAgent && !req.params.command && error instanceof HostServiceError && error.status === 503) {
          res.set('Cache-Control', 'no-store').json({ revision: null, commands: [] });
          return;
        }
        throw error;
      }
    });
    router.get('/history', async (req, res) => {
      const filter = z.string().max(128).optional();
      const filters = parseOr400(z.strictObject({ command: filter, state: filter, machine: filter, ticket: filter }), req.query);
      const rows = await scoped(req, (service, db, who) => {
        const agentRecord = who ? service.policy.agents?.find(a => a.id === who.agent) : undefined;
        return history(db, who, filters, who ? (agentRecord ? effectiveCommandIds(agentRecord) : [...OPEN_PUBLISH_COMMANDS]) : undefined);
      });
      res.set('Cache-Control', 'no-store').json(rows);
    });
    router.post('/artifacts', async (req, _res, next) => {
      if (isAgent) await scoped(req, async (service, _db, who) => {
        if (!service.policy.agents?.some(a => a.id === who!.agent && a.commands.length) && !service.policy.commands.some(c => OPEN_PUBLISH_COMMANDS.includes(c.id))) throw new HttpError(403, 'No command permissions');
      });
      next();
    }, binary, async (req, res) => {
      const { data, digest } = upload(req);
      const output = await scoped(req, (service, db, who) => {
        if (who && !service.policy.agents?.some(a => a.id === who.agent && a.commands.length) && !service.policy.commands.some(c => OPEN_PUBLISH_COMMANDS.includes(c.id))) throw new HttpError(403, 'No command permissions');
        return storeInput(db, data, digest, who?.caller);
      });
      res.set('Cache-Control', 'no-store').json(output);
    });
    router.post('/requests', async (req, res) => {
      res.json(await scoped(req, (service, _db, who, principal) => {
        if (principal) {
          const cmd = typeof req.body?.command === 'string' ? req.body.command : undefined;
          if (!cmd || !hasAgentScope(principal, 'commands', cmd, cmd)) {
            throw new HttpError(403, 'Command not granted to this agent token');
          }
          return service.submit(req.body, who?.caller);
        }
        return service.submit(req.body, who?.caller, who);
      }));
    });
    router.get('/requests/by-key/:key', async (req, res) => {
      const result = await scoped(req, async (service, db, who) => {
        const { rows } = await db.query('SELECT id FROM hc_requests WHERE request_key=$1 AND caller_id=$2', [req.params.key, who?.caller ?? 'owner']);
        if (!rows.length) throw new HttpError(404, 'Command run not found');
        return access(db, service, rows[0].id, who);
      });
      res.set('Cache-Control', 'no-store').json(result);
    });
    router.get('/requests/:id/output', async (req, res) => {
      const bytes = await scoped(req, async (service, db, who) => {
        await access(db, service, req.params.id, who);
        return resultContent(db, req.params.id, who?.caller ?? null);
      });
      res.set('Cache-Control', 'no-store').type('application/octet-stream').send(bytes);
    });
    router.get('/requests/:id', async (req, res) => {
      // Owner history remains readable across registry upgrades.
      const result = isAgent ? await scoped(req, (service, db, who) => access(db, service, req.params.id, who))
        : await hostCommandStatus(pool, req.params.id, null);
      res.set('Cache-Control', 'no-store').json(result);
    });
    router.post('/items', async (req, res) => {
      const input = parseOr400(enqueueNodeItemSchema, req.body);
      const created = await scoped(req, async (service, db, who, principal) => {
        if (isAgent) {
          if (!principal && !who) throw new HttpError(401, 'Agent token required');
          const persona = principal?.persona ?? who!.agent;
          if (principal && input.type === 'command' && !hasAgentScope(principal, 'commands', input.subtype, input.subtype)) {
            throw new HttpError(403, 'Command not granted to this agent token');
          }
          return new NodeQueueService(db).enqueueItem(
            { kind: 'agent', id: persona, hostId: principal?.hostId ?? null },
            input,
            service.policy,
          );
        }
        return new NodeQueueService(db).enqueueItem({ kind: 'owner', id: 'owner' }, input, service.policy);
      });
      res.set('Cache-Control', 'no-store').status(201).json(created);
    });
    router.get('/items', async (req, res) => {
      const filter = z.string().max(128).optional();
      const filters = parseOr400(z.strictObject({ state: filter, type: filter, subtype: filter, cardId: filter }), req.query);
      const items = await scoped(req, (_service, db) => new NodeQueueService(db).listItems(filters));
      res.set('Cache-Control', 'no-store').json({ items });
    });
    router.get('/items/:id', async (req, res) => {
      const itemId = parseOr400(itemIdParam, req.params.id);
      const detail = await scoped(req, (_service, db) => new NodeQueueService(db).getItem(itemId));
      res.set('Cache-Control', 'no-store').json(detail);
    });
    router.post('/items/:id/cancel', async (req, res) => {
      const itemId = parseOr400(itemIdParam, req.params.id);
      const result = await scoped(req, (_service, db, who, principal) =>
        new NodeQueueService(db).cancelItem(itemId, principal?.persona ?? who?.agent ?? 'owner'),
      );
      res.set('Cache-Control', 'no-store').json(result);
    });
    router.get('/preflight', async (req, res) => {
      const parsed = parseOr400(preflightQuerySchema, req.query);
      const splitList = (v?: string) => (v ? v.split(',').map(s => s.trim()).filter(Boolean) : undefined);
      const result = await scoped(req, (service, db, who, principal) =>
        new NodeQueueService(db).preflightWithDb(service.policy, {
          persona: parsed.persona ?? principal?.persona ?? who?.agent,
          type: parsed.type,
          subtype: parsed.subtype,
          repo: parsed.repo,
          environment: parsed.environment,
          targetMachine: parsed.targetMachine,
          capabilities: splitList(parsed.capabilities),
          credentialRefs: splitList(parsed.credentialRefs),
        }),
      );
      res.set('Cache-Control', 'no-store').json(result);
    });
  }
  commandRoutes(owner, false);
  commandRoutes(agent, true);
  agent.use(mapError);
  owner.use(mapError);
  return [
    { path: '/api/nodes', router: host, mount: 'public' },
    { path: '/api/nodes', router: agent, mount: 'public' },
    { path: '/api/nodes', router: catalog, mount: 'session' },
    { path: '/api/nodes', router: owner, mount: 'session' },
    // Backwards-compatible alias for already-paired hosts during rollout.
    { path: '/api/host-pilot', router: host, mount: 'public' },
    { path: '/api/host-pilot', router: agent, mount: 'public' },
    { path: '/api/host-pilot', router: owner, mount: 'session' },
  ];
};
