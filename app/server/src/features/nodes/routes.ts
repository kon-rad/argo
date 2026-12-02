import { Router, raw, type ErrorRequestHandler, type Request } from 'express';
import { z } from 'zod';
import type { PoolClient } from 'pg';
import { readMediaObject } from '../../hosts/artifact-objects.js';
import { agentCommandIds, artifactMaxBytes, artifactRef } from '@secondbrain/contracts/hosts';
import { storeInput, storeOutput, resultContent, leasedInputContent } from '../../hosts/artifacts.js';
import { discover, exchangeGrant, history, permitted, readGrant, type AgentCaller } from '../../hosts/agent-authority.js';
import { registrySnapshot } from '../../hosts/revisions.js';
import { pool } from '../../db.js';
import type { FeatureRoutes } from '../types.js';
import { HostRegistryStore } from '../../hosts/registry.js';
import { TicketService } from '../../hosts/tickets.js';
import { taskContractRequest } from '@secondbrain/contracts/tasks';
import { readHostRegistry } from '../../hosts/config.js';
import { hostCommandStatus, HostService, HostServiceError, revokeHost } from '../../hosts/service.js';
import { HttpError, parseOr400 } from '../../routes/http.js';

const machineInput = z.strictObject({ machine: z.string().min(1).max(128) });
const enrollment = z.strictObject({ code: z.string().min(1).max(256) });
const pairStart = z.strictObject({ machine: z.string().min(1).max(128) });
const pairPoll = z.strictObject({ deviceCode: z.string().regex(/^[A-Za-z0-9_-]{43}$/) });
const pairCode = z.strictObject({ code: z.string().min(4).max(16) });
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
    const token = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(req.get('authorization') ?? '')?.[1];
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
  for (const action of ['poll', 'start', 'finish'] as const) {
    host.post('/' + action, async (req, res) => {
      const token = hostToken(req);
      const response = await current(async service => {
        const machine = await service.authenticate(token);
        if (action === 'poll') {
          const input = parseOr400(z.strictObject({ protocol: z.literal(2).optional() }), req.body);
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
  // Ticket execution: the same machine credential, a separate lease and receipt protocol (docs/host-task-contracts.md).
  const tickets = <T>(token: string, action: (service: TicketService, machine: string) => Promise<T>) =>
    current(async (service, db) => action(new TicketService(pool, service.policy, db), await service.authenticate(token)));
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
  host.use(mapError);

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
  function commandRoutes(router: Router, isAgent: boolean) {
    function scoped<T>(req: Request, run: (service: HostService, db: PoolClient, who?: AgentCaller) => Promise<T>) {
      return current(async (service, db) => {
        const who = isAgent ? await readGrant(db, (req.get('authorization') ?? '').slice(7)) : undefined;
        return run(service, db, who);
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
        return history(db, who, filters, who ? (agentRecord ? agentCommandIds(agentRecord) : []) : undefined);
      });
      res.set('Cache-Control', 'no-store').json(rows);
    });
    router.post('/artifacts', async (req, _res, next) => {
      if (isAgent) await scoped(req, async (service, _db, who) => {
        if (!service.policy.agents?.some(a => a.id === who!.agent && a.commands.length)) throw new HttpError(403, 'No command permissions');
      });
      next();
    }, binary, async (req, res) => {
      const { data, digest } = upload(req);
      const output = await scoped(req, (service, db, who) => {
        if (who && !service.policy.agents?.some(a => a.id === who.agent && a.commands.length)) throw new HttpError(403, 'No command permissions');
        return storeInput(db, data, digest, who?.caller);
      });
      res.set('Cache-Control', 'no-store').json(output);
    });
    router.post('/requests', async (req, res) => {
      res.json(await scoped(req, (service, _db, who) => service.submit(req.body, who?.caller, who)));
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
  }
  commandRoutes(owner, false);
  commandRoutes(agent, true);
  agent.use(mapError);
  owner.use(mapError);
  return [
    { path: '/api/nodes', router: host, mount: 'public' },
    { path: '/api/nodes', router: agent, mount: 'public' },
    { path: '/api/nodes', router: owner, mount: 'session' },
    // Backwards-compatible alias for already-paired hosts during rollout.
    { path: '/api/host-pilot', router: host, mount: 'public' },
    { path: '/api/host-pilot', router: agent, mount: 'public' },
    { path: '/api/host-pilot', router: owner, mount: 'session' },
  ];
};
