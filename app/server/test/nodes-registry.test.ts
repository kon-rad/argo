import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import {
  agentCommandIds,
  hostRegistry,
  normalizeAgentCommand,
  type HostRegistry,
} from '@secondbrain/contracts/hosts';
import {
  registryProblems,
  resolveCodingPolicy,
  taskContract,
} from '@secondbrain/contracts/tasks';
import { readHostRegistry } from '../src/hosts/config.js';
import { registrySnapshot } from '../src/hosts/revisions.js';
import { CORE_MODULES, isCoreModule } from '../src/modules.js';
import { MANIFESTS } from '../src/features/registry.js';

function sharedAccountRegistry(): HostRegistry {
  return hostRegistry.parse({
    commands: [
      { id: 'word-count', handler: 'word-count' },
      { id: 'site-build', handler: 'word-count' },
    ],
    repositories: [
      { id: 'web-app', url: 'github.com/example-org/web-app', base: 'main' },
      { id: 'core-engine', url: 'github.com/example-org/core-engine', base: 'main' },
    ],
    environmentProfiles: [
      { id: 'web-env', tools: ['git', 'node'], credentialRefs: ['gh-user.shared-bot'] },
      { id: 'ops-env', tools: ['git', 'node'], credentialRefs: ['gh-user.shared-bot', 'deploy.prod'] },
      { id: 'writing-env', tools: ['codex-cli'], credentialRefs: ['notes.read'] },
    ],
    agents: [
      {
        id: 'writer-bot',
        githubIdentity: 'shared-bot',
        repos: [{ repo: 'web-app', operations: ['read', 'push', 'pull-request'] }],
        environments: ['web-env', 'writing-env'],
        credentialRefs: ['gh-user.shared-bot', 'notes.read'],
        commands: ['word-count', { id: 'site-build', approval: 'owner-required' }],
        vaultReadRoots: ['Areas/docs', 'Research/notes'],
        vaultWriteRoots: ['Areas/docs/drafts'],
        scopes: { board: ['comment'], org: ['post:media'], memory: ['recall'] },
      },
      {
        id: 'core-bot',
        githubIdentity: 'shared-bot',
        repos: [{ repo: 'core-engine', operations: ['read', 'push', 'pull-request'] }],
        environments: ['ops-env'],
        credentialRefs: ['gh-user.shared-bot', 'deploy.prod'],
        commands: ['word-count'],
      },
    ],
    machines: [
      {
        id: 'worker-alpha',
        enabled: true,
        slots: 2,
        commands: ['word-count', 'site-build'],
        tools: ['git', 'node', 'codex-cli'],
        runtimes: ['codex', 'claude-code'],
        taskKinds: ['coding', 'research', 'vault-write'],
        environments: ['web-env', 'ops-env', 'writing-env'],
        repositories: [
          {
            repo: 'web-app',
            checkout: '/srv/checkouts/web-app',
            githubIdentity: 'shared-bot',
            credentialRef: 'gh-user.shared-bot',
            operations: ['read', 'push', 'pull-request'],
          },
          {
            repo: 'core-engine',
            checkout: '/srv/checkouts/core-engine',
            githubIdentity: 'shared-bot',
            credentialRef: 'gh-user.shared-bot',
            operations: ['read', 'push', 'pull-request'],
          },
        ],
      },
    ],
  });
}

describe('nodes core feature promotion', () => {
  it('registers nodes as a core module and core manifest', () => {
    assert.ok((CORE_MODULES as readonly string[]).includes('nodes'));
    assert.equal(isCoreModule('nodes'), true);
    const manifest = MANIFESTS.find(m => m.name === 'nodes');
    assert.ok(manifest);
    assert.equal(manifest.core, true);
  });

  it('reads a fresh vault without .agents/org/config/machines cleanly as an empty registry', () => {
    const root = mkdtempSync(join(tmpdir(), 'nodes-fresh-vault-'));
    try {
      assert.deepEqual(readHostRegistry(root), { commands: [], machines: [] });
      mkdirSync(join(root, '.agents', 'org', 'config'), { recursive: true });
      assert.deepEqual(readHostRegistry(root), { commands: [], machines: [] });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('persona-centered coding policy enforcement', () => {
  it('prevents cross-repo access when two personas share one GitHub login', () => {
    const reg = sharedAccountRegistry();

    const allowed = resolveCodingPolicy(reg, {
      machine: 'worker-alpha',
      persona: 'writer-bot',
      repo: 'web-app',
      card: 't_111111',
      attempt: 'att-1',
    });
    assert.equal(allowed.login, 'shared-bot');
    assert.equal(allowed.repo, 'web-app');
    assert.equal(allowed.branch, 'bot/writer-bot/t_111111');

    // writer-bot is NOT granted core-engine even though worker-alpha maps shared-bot to core-engine.
    assert.throws(() =>
      resolveCodingPolicy(reg, {
        machine: 'worker-alpha',
        persona: 'writer-bot',
        repo: 'core-engine',
        card: 't_222222',
        attempt: 'att-2',
      }),
    );

    // core-bot is allowed on core-engine and rejected on web-app.
    const coreAllowed = resolveCodingPolicy(reg, {
      machine: 'worker-alpha',
      persona: 'core-bot',
      repo: 'core-engine',
      card: 't_333333',
      attempt: 'att-3',
    });
    assert.equal(coreAllowed.repo, 'core-engine');
    assert.throws(() =>
      resolveCodingPolicy(reg, {
        machine: 'worker-alpha',
        persona: 'core-bot',
        repo: 'web-app',
        card: 't_444444',
        attempt: 'att-4',
      }),
    );
  });

  it('rejects coding when persona repo grant lacks full coding operations', () => {
    const reg = sharedAccountRegistry();
    reg.agents![0]!.repos = [{ repo: 'web-app', operations: ['read', 'push'] }];
    assert.throws(() =>
      resolveCodingPolicy(reg, {
        machine: 'worker-alpha',
        persona: 'writer-bot',
        repo: 'web-app',
        card: 't_555555',
        attempt: 'att-5',
      }),
    );
  });
});

describe('persona environment, credentialRef, and vault root enforcement in registryProblems', () => {
  it('allows contracts within persona grants and rejects ungranted environments, credentials, and vault roots', () => {
    const reg = sharedAccountRegistry();

    const okResearch = taskContract.parse({
      version: 1,
      kind: 'research',
      kindVersion: 1,
      persona: 'writer-bot',
      harness: { runtime: 'codex' },
      capabilities: ['codex-cli'],
      workspace: { type: 'temp-readonly' },
      environment: { profile: 'writing-env' },
      credentialRefs: ['notes.read'],
      vault: { read: ['Areas/docs/guide'], write: [] },
      limits: { minutes: 20 },
    });
    assert.deepEqual(registryProblems(okResearch, reg), []);

    // Ungranted environment profile
    const badEnv = taskContract.parse({
      ...okResearch,
      environment: { profile: 'ops-env' },
      capabilities: ['git'],
    });
    assert.match(registryProblems(badEnv, reg).join('; '), /not granted environment profile ops-env/);

    // Ungranted credentialRef
    const badCred = taskContract.parse({
      ...okResearch,
      credentialRefs: ['deploy.prod'],
    });
    assert.match(registryProblems(badCred, reg).join('; '), /not granted credential reference deploy\.prod/);

    // Ungranted vaultReadRoots (prefix trap: Areas/docs-extra must NOT match Areas/docs)
    const badRead = taskContract.parse({
      ...okResearch,
      vault: { read: ['Areas/docs-extra'], write: [] },
    });
    assert.match(registryProblems(badRead, reg).join('; '), /not granted vault read path Areas\/docs-extra/);

    // Vault write within vs outside vaultWriteRoots
    const okWrite = taskContract.parse({
      version: 1,
      kind: 'vault-write',
      kindVersion: 1,
      persona: 'writer-bot',
      harness: { runtime: 'codex' },
      capabilities: ['codex-cli'],
      workspace: { type: 'scoped-vault' },
      environment: { profile: 'writing-env' },
      credentialRefs: ['notes.read'],
      vault: { read: ['Areas/docs'], write: ['Areas/docs/drafts/post-1'] },
      limits: { minutes: 20 },
    });
    assert.deepEqual(registryProblems(okWrite, reg), []);

    const badWrite = taskContract.parse({
      ...okWrite,
      vault: { read: ['Areas/docs'], write: ['Areas/docs/published'] },
    });
    assert.match(registryProblems(badWrite, reg).join('; '), /not granted vault write path Areas\/docs\/published/);
  });
});

describe('hostRegistry schema validation and helpers', () => {
  it('normalizes string and object command grants and extracts IDs', () => {
    assert.deepEqual(normalizeAgentCommand('word-count'), { id: 'word-count', approval: 'auto' });
    assert.deepEqual(normalizeAgentCommand({ id: 'site-build', approval: 'owner-required' }), {
      id: 'site-build',
      approval: 'owner-required',
    });
    const reg = sharedAccountRegistry();
    assert.deepEqual(agentCommandIds(reg.agents![0]!), ['word-count', 'site-build']);
    const snap = registrySnapshot(reg);
    assert.match(snap.revision, /^[a-f0-9]{64}$/);
  });

  it('rejects unknown persona repos, environments, or commands', () => {
    const base = sharedAccountRegistry();

    const unknownRepo = structuredClone(base);
    unknownRepo.agents![0]!.repos = [{ repo: 'missing-repo', operations: ['read'] }];
    assert.equal(hostRegistry.safeParse(unknownRepo).success, false);

    const unknownEnv = structuredClone(base);
    unknownEnv.agents![0]!.environments = ['missing-env'];
    assert.equal(hostRegistry.safeParse(unknownEnv).success, false);

    const unknownCmdString = structuredClone(base);
    unknownCmdString.agents![0]!.commands = ['missing-cmd'];
    assert.equal(hostRegistry.safeParse(unknownCmdString).success, false);

    const unknownCmdObj = structuredClone(base);
    unknownCmdObj.agents![0]!.commands = [{ id: 'missing-cmd', approval: 'owner-required' }];
    assert.equal(hostRegistry.safeParse(unknownCmdObj).success, false);

    const duplicateCmd = structuredClone(base);
    duplicateCmd.agents![0]!.commands = ['word-count', { id: 'word-count', approval: 'owner-required' }];
    assert.equal(hostRegistry.safeParse(duplicateCmd).success, false);
  });
});

describe('YAML persona parsing in hosts/config.ts', () => {
  it('parses repos, environments, credentialRefs, host_commands, vault roots, and host_scopes from agent YAML', () => {
    const root = mkdtempSync(join(tmpdir(), 'nodes-yaml-parse-'));
    try {
      const cfg = join(root, '.agents', 'org', 'config');
      for (const dir of ['commands', 'machines', 'agents', 'repos', 'environments']) {
        mkdirSync(join(cfg, dir), { recursive: true });
      }
      writeFileSync(join(cfg, 'commands', 'word-count.yaml'), 'id: word-count\nhandler: word-count\n');
      writeFileSync(join(cfg, 'commands', 'site-build.yaml'), 'id: site-build\nhandler: word-count\n');
      writeFileSync(join(cfg, 'repos', 'web-app.yaml'), 'url: github.com/example-org/web-app\nbase: main\n');
      writeFileSync(join(cfg, 'environments', 'web-env.yaml'), 'id: web-env\ntools: [git, node]\n');
      writeFileSync(
        join(cfg, 'machines', 'worker-alpha.yaml'),
        JSON.stringify({
          id: 'worker-alpha',
          enabled: true,
          slots: 1,
          commands: ['word-count', 'site-build'],
          environments: ['web-env'],
        }),
      );
      writeFileSync(
        join(cfg, 'agents', 'writer-bot.yaml'),
        [
          'team: content',
          'github_identity: shared-bot',
          'repos:',
          '  - repo: web-app',
          '    operations: [read, push, pull-request]',
          'environments: [web-env]',
          'credentialRefs: [gh-user.shared-bot, notes.read]',
          'host_commands:',
          '  - word-count',
          '  - id: site-build',
          '    approval: owner-required',
          'vaultReadRoots: [Areas/docs]',
          'vaultWriteRoots: [Areas/docs/drafts]',
          'host_scopes:',
          '  board: [comment]',
          '  org: [post:media]',
          '  memory: [recall]',
          '',
        ].join('\n'),
      );

      const parsed = readHostRegistry(root);
      assert.equal(parsed.agents?.length, 1);
      assert.deepEqual(parsed.agents![0], {
        id: 'writer-bot',
        githubIdentity: 'shared-bot',
        repos: [{ repo: 'web-app', operations: ['read', 'push', 'pull-request'] }],
        environments: ['web-env'],
        credentialRefs: ['gh-user.shared-bot', 'notes.read'],
        commands: ['word-count', { id: 'site-build', approval: 'owner-required' }],
        vaultReadRoots: ['Areas/docs'],
        vaultWriteRoots: ['Areas/docs/drafts'],
        scopes: {
          board: ['comment'],
          org: ['post:media'],
          memory: ['recall'],
        },
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
