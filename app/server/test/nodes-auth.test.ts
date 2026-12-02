import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type AddressInfo } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { hostRegistry, type HostRegistry } from '@secondbrain/contracts/hosts';
import {
  authenticatePrincipal,
  hasAgentScope,
  intersectAgentScopes,
  mintAgentToken,
  requirePrincipal,
  requireScope,
  revokeAttemptTokens,
  revokeHostTokens,
  sha256Hex,
  TERMINAL_ATTEMPT_STATES,
  type AgentTokenScopes,
  type QueryableDb,
  type QueryResultLike,
} from '../src/auth/principal.js';
import { resolveCliCredentials } from '../src/hosts/owner-client.js';
import { errorHandlerFor } from '../src/routes/http.js';

interface FakeCredentialRow {
  id: string;
  machine_id: string;
  token_hash: string;
  scopes: unknown;
  revoked_at: Date | null;
}

interface FakeJobRow {
  id: string;
  card_id: string | null;
}

interface FakeAttemptRow {
  id: string;
  item_id: string;
  machine_id: string;
  state: string;
  deadline_at: Date;
}

interface FakeAgentTokenRow {
  id: string;
  attempt_id: string;
  token_hash: string;
  persona: string;
  host_id: string;
  scopes: AgentTokenScopes;
  expires_at: Date;
  revoked_at: Date | null;
}

class InMemoryNodesDb implements QueryableDb {
  credentials: FakeCredentialRow[] = [];
  jobs: FakeJobRow[] = [];
  attempts: FakeAttemptRow[] = [];
  agentTokens: FakeAgentTokenRow[] = [];

  async query<T = Record<string, unknown>>(text: string, params: unknown[] = []): Promise<QueryResultLike<T>> {
    const sql = text.replace(/\s+/g, ' ').trim();

    if (sql.startsWith('SELECT id, machine_id, scopes FROM node_credentials')) {
      const hash = String(params[0]);
      const match = this.credentials.find(c => c.token_hash === hash && c.revoked_at === null);
      return { rows: (match ? [match] : []) as T[], rowCount: match ? 1 : 0 };
    }

    if (sql.startsWith('SELECT machine FROM hc_tokens')) {
      return { rows: [], rowCount: 0 };
    }

    if (sql.startsWith('INSERT INTO node_agent_tokens')) {
      const [id, attemptId, tokenHash, persona, hostId, scopesJson, expiresAtIso] = params;
      this.agentTokens.push({
        id: String(id),
        attempt_id: String(attemptId),
        token_hash: String(tokenHash),
        persona: String(persona),
        host_id: String(hostId),
        scopes: JSON.parse(String(scopesJson)) as AgentTokenScopes,
        expires_at: new Date(String(expiresAtIso)),
        revoked_at: null,
      });
      return { rows: [], rowCount: 1 };
    }

    if (sql.startsWith('SELECT t.persona, t.host_id, t.attempt_id, j.card_id, t.scopes FROM node_agent_tokens t')) {
      const hash = String(params[0]);
      const now = Date.now();
      const tok = this.agentTokens.find(
        t => t.token_hash === hash && t.revoked_at === null && t.expires_at.getTime() > now,
      );
      if (!tok) return { rows: [], rowCount: 0 };
      const attempt = this.attempts.find(a => a.id === tok.attempt_id);
      if (!attempt || (TERMINAL_ATTEMPT_STATES as readonly string[]).includes(attempt.state)) {
        return { rows: [], rowCount: 0 };
      }
      const hostLive = this.credentials.some(c => c.machine_id === tok.host_id && c.revoked_at === null);
      if (!hostLive) return { rows: [], rowCount: 0 };
      const job = this.jobs.find(j => j.id === attempt.item_id);
      return {
        rows: [
          {
            persona: tok.persona,
            host_id: tok.host_id,
            attempt_id: tok.attempt_id,
            card_id: job?.card_id ?? null,
            scopes: tok.scopes,
          },
        ] as T[],
        rowCount: 1,
      };
    }

    if (sql.startsWith('UPDATE node_agent_tokens SET revoked_at = COALESCE(revoked_at, now()) WHERE attempt_id = $1')) {
      const attemptId = String(params[0]);
      let count = 0;
      for (const tok of this.agentTokens) {
        if (tok.attempt_id === attemptId && tok.revoked_at === null) {
          tok.revoked_at = new Date();
          count++;
        }
      }
      return { rows: [], rowCount: count };
    }

    if (sql.startsWith('UPDATE node_agent_tokens SET revoked_at = COALESCE(revoked_at, now()) WHERE host_id = $1')) {
      const hostId = String(params[0]);
      let count = 0;
      for (const tok of this.agentTokens) {
        if (tok.host_id === hostId && tok.revoked_at === null) {
          tok.revoked_at = new Date();
          count++;
        }
      }
      return { rows: [], rowCount: count };
    }

    if (sql.startsWith('UPDATE node_credentials SET revoked_at = COALESCE(revoked_at, now()) WHERE machine_id = $1')) {
      const machineId = String(params[0]);
      let count = 0;
      for (const cred of this.credentials) {
        if (cred.machine_id === machineId && cred.revoked_at === null) {
          cred.revoked_at = new Date();
          count++;
        }
      }
      return { rows: [], rowCount: count };
    }

    throw new Error(`Unhandled fake DB query: ${sql}`);
  }
}

function sampleRegistry(): HostRegistry {
  return hostRegistry.parse({
    commands: [
      { id: 'word-count', handler: 'word-count' },
      { id: 'site-build', handler: 'word-count' },
      { id: 'admin-sync', handler: 'word-count' },
    ],
    agents: [
      {
        id: 'writer-bot',
        commands: ['word-count', { id: 'site-build', approval: 'owner-required' }],
        scopes: {
          board: ['comment'],
          org: ['post:media'],
          memory: ['recall'],
        },
      },
    ],
    machines: [
      {
        id: 'host-a',
        enabled: true,
        slots: 2,
        ownerWorkstation: true,
        commands: ['word-count'],
      },
      {
        id: 'host-b',
        enabled: true,
        slots: 2,
        ownerWorkstation: false,
        commands: ['word-count', 'site-build'],
      },
    ],
  });
}

async function withServer(
  app: express.Express,
  fn: (baseUrl: string) => Promise<void>,
): Promise<void> {
  const server = createServer(app);
  await new Promise<void>(resolveReady => server.listen(0, '127.0.0.1', resolveReady));
  const { port } = server.address() as AddressInfo;
  try {
    await fn(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise<void>(resolveClose => server.close(() => resolveClose()));
  }
}

describe('Lane-1 principal auth, hca_ minting, and scope enforcement', () => {
  it('mints hca_ token storing only SHA-256 hash and enforces 3-way scope intersection', async () => {
    const db = new InMemoryNodesDb();
    const registry = sampleRegistry();
    const persona = registry.agents![0]!;
    const machine = registry.machines.find(m => m.id === 'host-a')!;

    // Persona has [word-count, site-build]; host-a has [word-count]; requested asks for [word-count, site-build, admin-sync].
    // 3-way intersection must yield only ['word-count'], and board/org/memory must never exceed persona grants.
    const scopes = intersectAgentScopes(persona, machine, {
      board: ['comment', 'delete'],
      org: ['post:media', 'post:engineering'],
      memory: ['recall', 'retire'],
      commands: ['word-count', 'site-build', 'admin-sync'],
    });
    assert.deepEqual(scopes, {
      board: ['comment'],
      org: ['post:media'],
      memory: ['recall'],
      commands: ['word-count'],
    });

    const deadline = new Date(Date.now() + 10 * 60_000);
    const minted = await mintAgentToken(db, {
      attemptId: 'att-1',
      persona: 'writer-bot',
      hostId: 'host-a',
      scopes,
      deadlineAt: deadline,
      ttlSeconds: 3600,
    });

    assert.match(minted.token, /^hca_[A-Za-z0-9_-]{43}$/);
    assert.equal(new Date(minted.expiresAt).getTime(), deadline.getTime());
    assert.equal(db.agentTokens.length, 1);
    const stored = db.agentTokens[0]!;
    assert.equal(stored.token_hash, sha256Hex(minted.token));
    assert.notEqual(stored.token_hash, minted.token);
    assert.equal(JSON.stringify(stored).includes(minted.token), false);
  });

  it('resolves valid hca_ to agent principal, enforces card/org/owner scopes, and returns 401 on revocation or terminal state', async () => {
    const db = new InMemoryNodesDb();
    const registry = sampleRegistry();
    const hostToken = 'sbn_' + randomBytes(32).toString('base64url');
    db.credentials.push({
      id: 'cred-a',
      machine_id: 'host-a',
      token_hash: sha256Hex(hostToken),
      scopes: {},
      revoked_at: null,
    });
    db.jobs.push({ id: 'job-1', card_id: 'card_123' });
    db.attempts.push({
      id: 'att-1',
      item_id: 'job-1',
      machine_id: 'host-a',
      state: 'running',
      deadline_at: new Date(Date.now() + 15 * 60_000),
    });

    const minted = await mintAgentToken(db, {
      attemptId: 'att-1',
      persona: 'writer-bot',
      hostId: 'host-a',
      scopes: { board: ['comment'], org: ['post:media'], memory: ['recall'], commands: ['word-count'] },
      deadlineAt: new Date(Date.now() + 15 * 60_000),
    });

    const app = express();
    app.use(express.json());
    app.use(authenticatePrincipal(db, { getRegistry: () => registry, required: true }));

    app.get('/whoami', (req, res) => res.json({ principal: req.principal }));
    app.post(
      '/board/cards/:id/comment',
      requireScope('board', 'comment', req => req.params.id),
      (req, res) => res.json({ ok: true, cardId: req.params.id, principal: req.principal }),
    );
    app.post(
      '/org/post',
      requireScope('org', 'post', req => String(req.body?.channel ?? '')),
      (req, res) => res.json({ ok: true, channel: req.body?.channel }),
    );
    app.post(
      '/nodes/pair/approve',
      requirePrincipal(['owner']),
      (_req, res) => res.json({ ok: true }),
    );
    app.post(
      '/nodes/registry/apply',
      requirePrincipal(['owner']),
      (_req, res) => res.json({ ok: true }),
    );
    app.post(
      '/nodes/revoke',
      requirePrincipal(['owner']),
      (_req, res) => res.json({ ok: true }),
    );
    app.use(errorHandlerFor(false));

    await withServer(app, async baseUrl => {
      const headers = { Authorization: `Bearer ${minted.token}`, 'Content-Type': 'application/json' };

      // Resolves exact agent principal
      const whoRes = await fetch(`${baseUrl}/whoami`, { headers });
      assert.equal(whoRes.status, 200);
      const whoBody = (await whoRes.json()) as { principal: Record<string, unknown> };
      assert.deepEqual(whoBody.principal, {
        kind: 'agent',
        persona: 'writer-bot',
        hostId: 'host-a',
        attemptId: 'att-1',
        cardId: 'card_123',
        scopes: { board: ['comment'], org: ['post:media'], memory: ['recall'], commands: ['word-count'] },
      });

      // Allowed: own card comment and granted org channel
      const ownCardRes = await fetch(`${baseUrl}/board/cards/card_123/comment`, { method: 'POST', headers, body: '{}' });
      assert.equal(ownCardRes.status, 200);
      const mediaPostRes = await fetch(`${baseUrl}/org/post`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ channel: 'media' }),
      });
      assert.equal(mediaPostRes.status, 200);

      // Denied (403): foreign card, ungranted org channel, owner-only actions
      const foreignCardRes = await fetch(`${baseUrl}/board/cards/card_999/comment`, { method: 'POST', headers, body: '{}' });
      assert.equal(foreignCardRes.status, 403);
      const engPostRes = await fetch(`${baseUrl}/org/post`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ channel: 'engineering' }),
      });
      assert.equal(engPostRes.status, 403);
      for (const path of ['/nodes/pair/approve', '/nodes/registry/apply', '/nodes/revoke']) {
        const adminRes = await fetch(`${baseUrl}${path}`, { method: 'POST', headers, body: '{}' });
        assert.equal(adminRes.status, 403, `Expected 403 on ${path}`);
      }

      // Pure helper check for commands
      assert.equal(
        hasAgentScope(whoBody.principal as unknown as Parameters<typeof hasAgentScope>[0], 'commands', 'word-count', 'word-count'),
        true,
      );
      assert.equal(
        hasAgentScope(whoBody.principal as unknown as Parameters<typeof hasAgentScope>[0], 'commands', 'site-build', 'site-build'),
        false,
      );

      // Immediate 401 after revokeAttemptTokens
      await revokeAttemptTokens(db, 'att-1');
      const revokedRes = await fetch(`${baseUrl}/whoami`, { headers });
      assert.equal(revokedRes.status, 401);

      // Mint a fresh token and verify immediate 401 when attempt flips to terminal (succeeded / cancelled)
      const minted2 = await mintAgentToken(db, {
        attemptId: 'att-1',
        persona: 'writer-bot',
        hostId: 'host-a',
        scopes: { board: ['comment'] },
        deadlineAt: new Date(Date.now() + 15 * 60_000),
      });
      const headers2 = { Authorization: `Bearer ${minted2.token}` };
      assert.equal((await fetch(`${baseUrl}/whoami`, { headers: headers2 })).status, 200);

      db.attempts[0]!.state = 'succeeded';
      assert.equal((await fetch(`${baseUrl}/whoami`, { headers: headers2 })).status, 401);

      db.attempts[0]!.state = 'cancelled';
      assert.equal((await fetch(`${baseUrl}/whoami`, { headers: headers2 })).status, 401);

      // Reset to running, verify 200, then revoke host credential -> immediate 401
      db.attempts[0]!.state = 'running';
      assert.equal((await fetch(`${baseUrl}/whoami`, { headers: headers2 })).status, 200);
      await revokeHostTokens(db, 'host-a');
      assert.equal((await fetch(`${baseUrl}/whoami`, { headers: headers2 })).status, 401);
    });
  });

  it('distinguishes ownerWorkstation: true vs false on sbn_ host tokens', async () => {
    const db = new InMemoryNodesDb();
    const registry = sampleRegistry();
    const workstationToken = 'sbn_' + randomBytes(32).toString('base64url');
    const serverToken = 'sbn_' + randomBytes(32).toString('base64url');

    db.credentials.push(
      { id: 'cred-a', machine_id: 'host-a', token_hash: sha256Hex(workstationToken), scopes: {}, revoked_at: null },
      { id: 'cred-b', machine_id: 'host-b', token_hash: sha256Hex(serverToken), scopes: {}, revoked_at: null },
    );

    const app = express();
    app.use(authenticatePrincipal(db, { getRegistry: () => registry, required: true }));
    app.get(
      '/interactive-cli',
      requirePrincipal(['owner'], { allowOwnerWorkstation: true }),
      (req, res) => res.json({ ok: true, principal: req.principal }),
    );
    app.post(
      '/high-risk-owner',
      requirePrincipal(['owner']),
      (_req, res) => res.json({ ok: true }),
    );
    app.use(errorHandlerFor(false));

    await withServer(app, async baseUrl => {
      // ownerWorkstation: true -> 200 on interactive CLI, 403 on high-risk owner-session-only action
      const wsCli = await fetch(`${baseUrl}/interactive-cli`, {
        headers: { Authorization: `Bearer ${workstationToken}` },
      });
      assert.equal(wsCli.status, 200);
      const wsBody = (await wsCli.json()) as { principal: { kind: string; machineId: string; ownerWorkstation: boolean } };
      assert.equal(wsBody.principal.kind, 'host');
      assert.equal(wsBody.principal.machineId, 'host-a');
      assert.equal(wsBody.principal.ownerWorkstation, true);

      const wsHighRisk = await fetch(`${baseUrl}/high-risk-owner`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${workstationToken}` },
      });
      assert.equal(wsHighRisk.status, 403);

      // ownerWorkstation: false -> 403 on both interactive CLI owner routes and high-risk routes
      const srvCli = await fetch(`${baseUrl}/interactive-cli`, {
        headers: { Authorization: `Bearer ${serverToken}` },
      });
      assert.equal(srvCli.status, 403);

      const srvHighRisk = await fetch(`${baseUrl}/high-risk-owner`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${serverToken}` },
      });
      assert.equal(srvHighRisk.status, 403);
    });
  });

  it('resolves SECONDBRAIN_AGENT_TOKEN before node credential files and runs exoc CLI wrapper', () => {
    const home = mkdtempSync(join(tmpdir(), 'exoc-cli-creds-'));
    try {
      const nodeDir = join(home, '.secondbrain', 'node');
      mkdirSync(nodeDir, { recursive: true });
      const sbnToken = 'sbn_' + randomBytes(32).toString('base64url');
      const hcaToken = 'hca_' + randomBytes(32).toString('base64url');

      writeFileSync(
        join(nodeDir, 'node.json'),
        JSON.stringify({ origin: 'https://brain.example.test', token: sbnToken }),
      );

      // Without SECONDBRAIN_AGENT_TOKEN -> reads ~/.secondbrain/node/node.json
      const fromFile = resolveCliCredentials({ env: {}, homeDir: home });
      assert.ok(fromFile);
      assert.equal(fromFile.kind, 'host');
      assert.equal(fromFile.token, sbnToken);
      assert.equal(fromFile.origin, 'https://brain.example.test');

      // With SECONDBRAIN_AGENT_TOKEN -> prefers agent token over node.json, and honors EXOC_ORIGIN override
      const fromEnv = resolveCliCredentials({
        env: {
          SECONDBRAIN_AGENT_TOKEN: hcaToken,
          EXOC_ORIGIN: 'https://override.example.test',
        },
        homeDir: home,
      });
      assert.ok(fromEnv);
      assert.equal(fromEnv.kind, 'agent');
      assert.equal(fromEnv.token, hcaToken);
      assert.equal(fromEnv.origin, 'https://override.example.test');

      // Verify exoc CLI wrapper exists and prints usage cleanly
      const here = dirname(fileURLToPath(import.meta.url));
      const exocBin = resolve(here, '..', '..', 'bin', 'exoc');
      const run = spawnSync(exocBin, ['help'], { encoding: 'utf8' });
      assert.equal(run.status, 0);
      assert.match(run.stdout, /exoc node/);
      assert.match(run.stdout, /exoc board/);
      assert.match(run.stdout, /exoc org/);
      assert.match(run.stdout, /exoc memory/);
      assert.match(run.stdout, /exoc usage/);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
