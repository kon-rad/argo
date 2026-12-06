import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { agentCommandIds, effectiveRegistry, hostRegistry, normalizeAgentCommand, type HostRegistry } from '@secondbrain/contracts/hosts';
import { registryProblems, resolveCodingPolicy, taskContract } from '@secondbrain/contracts/tasks';
import { readEffectiveHostRegistry, readHostRegistry } from '../src/hosts/config.js';
import { evaluatePreflight } from '../src/hosts/node-queue.js';
import { registrySnapshot } from '../src/hosts/revisions.js';

const sha = 'a'.repeat(64);
/** Two machines: `big` holds the deploy key and the checkout, `small` holds neither. `writer` is granted one command. */
const base = (policy?: { enforcement: 'enforced' | 'advisory' }): HostRegistry => hostRegistry.parse({
  commands: [
    { id: 'count-words', handler: 'word-count' },
    { id: 'site-deploy', executor: { kind: 'exec', executable: '/opt/example/deploy', sha256: sha }, environment: 'deploy', requiredCredentialRefs: ['ssh.example-prod'] },
    { id: 'post-update', executor: { kind: 'exec', executable: '/opt/example/post', sha256: sha } },
  ],
  environmentProfiles: [
    { id: 'deploy', tools: ['git', 'ssh'], credentialRefs: ['ssh.example-prod'] },
    { id: 'node', tools: ['git', 'node'] },
  ],
  repositories: [{ id: 'engine', url: 'github.com/example/engine', base: 'main' }],
  machines: [
    { id: 'big', enabled: true, slots: 2, commands: ['site-deploy'], tools: ['git', 'node', 'ssh'], runtimes: ['claude-code'],
      taskKinds: ['coding'], environments: ['deploy'], credentialRefs: ['ssh.example-prod'],
      repositories: [{ repo: 'engine', checkout: '/srv/example/engine', githubIdentity: 'example-bot', credentialRef: 'gh-user.example-bot', operations: ['read', 'push', 'pull-request'] }] },
    { id: 'small', enabled: true, slots: 1, commands: ['count-words'], tools: ['git', 'node'], runtimes: ['codex'] },
    { id: 'idle', enabled: true, slots: 1, commands: [] },
    { id: 'off', enabled: false, slots: 1, commands: [], tools: ['git', 'node', 'ssh'], runtimes: ['codex'], credentialRefs: ['ssh.example-prod'] },
  ],
  agents: [
    { id: 'builder', githubIdentity: 'example-bot', commands: [], repos: [{ repo: 'engine', operations: ['read', 'push', 'pull-request'] }] },
    { id: 'writer', commands: ['count-words', { id: 'post-update', approval: 'owner-required' }], environments: ['node'],
      credentialRefs: [], vaultReadRoots: ['Areas/example'], vaultWriteRoots: ['Areas/example/drafts'] },
    { id: 'newcomer', commands: [] },
  ],
  ...(policy ? { policy } : {}),
});
const machine = (registry: HostRegistry, id: string) => registry.machines.find(row => row.id === id)!;
const agent = (registry: HostRegistry, id: string) => registry.agents!.find(row => row.id === id)!;
const vaultContract = (persona: string) => taskContract.parse({
  version: 1, kind: 'vault', kindVersion: 1, persona, harness: { runtime: 'codex' }, capabilities: ['git'],
  workspace: { type: 'scoped-vault' }, environment: { profile: 'node' }, credentialRefs: [],
  vault: { read: ['Projects/example'], write: ['Projects/example/notes'] }, limits: { minutes: 10 },
});

describe('enforced registry (the default)', () => {
  it('is returned unchanged, with or without an explicit policy', () => {
    const plain = base();
    expect(effectiveRegistry(plain)).toBe(plain);
    const explicit = base({ enforcement: 'enforced' });
    expect(effectiveRegistry(explicit)).toBe(explicit);
    expect(registrySnapshot(plain).revision).not.toBe(registrySnapshot(base({ enforcement: 'advisory' })).revision);
  });

  it('keeps refusing what an agent or a machine was not granted', () => {
    const registry = base();
    expect(registryProblems(vaultContract('writer'), registry).join()).toMatch(/not granted vault read path/);
    expect(evaluatePreflight(registry, {}, { type: 'command', subtype: 'site-deploy', persona: 'writer' }).blockers.map(b => b.code)).toContain('command_not_granted');
  });
});

describe('advisory registry', () => {
  const registry = effectiveRegistry(base({ enforcement: 'advisory' }));

  it('grants every agent every command and keeps the strictest approval for one it did not hold', () => {
    for (const id of ['builder', 'writer', 'newcomer'])
      expect(agentCommandIds(agent(registry, id)).sort()).toEqual(['count-words', 'post-update', 'site-deploy']);
    const approval = (who: string, command: string) => agent(registry, who).commands.map(normalizeAgentCommand).find(row => row.id === command)!.approval;
    expect(approval('newcomer', 'post-update')).toBe('owner-required');
    expect(approval('writer', 'post-update')).toBe('owner-required');
    expect(approval('newcomer', 'site-deploy')).toBe('auto');
  });

  it('removes the per-agent environment, credential, repository and vault limits', () => {
    const writer = agent(registry, 'writer');
    for (const key of ['environments', 'credentialRefs', 'repos', 'vaultReadRoots', 'vaultWriteRoots'] as const) expect(writer[key]).toBeUndefined();
    expect(registryProblems(vaultContract('writer'), registry)).toEqual([]);
    expect(registryProblems(vaultContract('newcomer'), registry)).toEqual([]);
  });

  it('lets a machine serve what its declared tools, credentials and runtimes can run, and nothing else', () => {
    expect(machine(registry, 'big')).toMatchObject({ commands: ['site-deploy', 'count-words', 'post-update'], environments: ['deploy', 'node'], taskKinds: ['coding', 'vault'] });
    // No deploy key and no ssh: the deploy command and its profile stay off this machine.
    expect(machine(registry, 'small')).toMatchObject({ commands: ['count-words', 'post-update'], environments: ['node'], taskKinds: ['coding', 'vault'] });
    // No runtime, no tools: it serves no ticket kind and no profile.
    expect(machine(registry, 'idle')).toMatchObject({ commands: ['count-words', 'post-update'], environments: [], taskKinds: [] });
    expect(machine(registry, 'off')).toEqual(machine(base(), 'off'));
    expect(hostRegistry.safeParse(registry).success).toBe(true);
  });

  it('routes a credentialed command only to the machine that holds the credential', () => {
    const probes = { big: { tools: { git: 'ok', ssh: 'ok' }, credentials: { 'ssh.example-prod': 'ready' } }, small: { tools: { git: 'ok', ssh: 'missing' }, credentials: {} } };
    const result = evaluatePreflight(registry, probes as never, { type: 'command', subtype: 'site-deploy', persona: 'newcomer' });
    expect(result).toMatchObject({ ok: true, eligibleHosts: ['big'] });
  });

  it('lets an agent without its own account build under the one account every checkout uses', () => {
    expect(agent(registry, 'newcomer').githubIdentity).toBe('example-bot');
    const policy = resolveCodingPolicy(registry, { machine: 'big', persona: 'newcomer', repo: 'engine', card: 't_abc123', attempt: 'probe' });
    expect(policy).toMatchObject({ login: 'example-bot', checkout: '/srv/example/engine', branch: 'bot/newcomer/t_abc123' });
    // A machine without the checkout still cannot build: that is a fact, not a permission.
    expect(() => resolveCodingPolicy(registry, { machine: 'small', persona: 'newcomer', repo: 'engine', card: 't_abc123', attempt: 'probe' })).toThrow();
  });

  it('is stable: applying it twice changes nothing', () => {
    expect(registrySnapshot(effectiveRegistry(registry)).revision).toBe(registrySnapshot(registry).revision);
  });
});

describe('host-policy.yaml', () => {
  let root: string | undefined;
  afterEach(() => { if (root) rmSync(root, { recursive: true, force: true }); root = undefined; });
  const vault = (policy?: string) => {
    root = mkdtempSync(join(tmpdir(), 'sb-policy-'));
    const config = join(root, '.agents', 'org', 'config');
    for (const dir of ['machines', 'commands', 'agents']) mkdirSync(join(config, dir), { recursive: true });
    writeFileSync(join(config, 'commands', 'count-words.yaml'), 'id: count-words\nhandler: word-count\n');
    writeFileSync(join(config, 'machines', 'example-host.yaml'), 'id: example-host\nenabled: true\nslots: 1\ncommands: []\n');
    writeFileSync(join(config, 'agents', 'granted.yaml'), 'role: Writer\nhost_commands: []\n');
    writeFileSync(join(config, 'agents', 'plain.yaml'), 'role: Reader\n');
    if (policy !== undefined) writeFileSync(join(config, 'host-policy.yaml'), policy);
    return root;
  };

  it('is enforced when the file is absent: only agents with a policy key are in the registry', () => {
    const registry = readEffectiveHostRegistry(vault());
    expect(registry.policy).toBeUndefined();
    expect(registry.agents!.map(row => row.id)).toEqual(['granted']);
    expect(registry.machines[0]!.commands).toEqual([]);
  });

  it('reads advisory, lists every roster agent, and leaves the written registry as the owner wrote it', () => {
    const path = vault('enforcement: advisory\n');
    const written = readHostRegistry(path);
    expect(written.policy).toEqual({ enforcement: 'advisory' });
    expect(written.machines[0]!.commands).toEqual([]);
    const registry = readEffectiveHostRegistry(path);
    expect(registry.agents!.map(row => row.id)).toEqual(['granted', 'plain']);
    expect(agentCommandIds(agent(registry, 'plain'))).toEqual(['count-words']);
    expect(registry.machines[0]!.commands).toEqual(['count-words']);
  });

  it('refuses an unknown enforcement value instead of guessing', () => {
    expect(() => readHostRegistry(vault('enforcement: open\n'))).toThrow(/Invalid host registry/);
  });
});
