import { describe, expect, it } from 'vitest';
import { hostRegistry } from '@secondbrain/contracts/hosts';
import { contractProblems, registryProblems, taskContract, TASK_KINDS, vaultPath, type TaskContract } from '@secondbrain/contracts/tasks';
import { registrySnapshot } from '../src/hosts/revisions.js';

const contract = (over: Record<string, unknown> = {}) => ({
  version: 1, kind: 'vault', kindVersion: 1, persona: 'analyst',
  harness: { runtime: 'codex' }, capabilities: ['codex-cli'], workspace: { type: 'temp-readonly' },
  environment: { profile: 'research-basic' }, credentialRefs: ['notes-read'],
  vault: { read: ['Areas/example'], write: [] }, limits: { minutes: 30 }, ...over,
});
const parsed = (over?: Record<string, unknown>) => taskContract.parse(contract(over));
const registry = (machine: Record<string, unknown> = {}) => ({
  commands: [], environmentProfiles: [{ id: 'research-basic', tools: ['codex-cli'] }],
  machines: [{ id: 'worker-a', enabled: true, slots: 1, commands: [], tools: ['codex-cli'], runtimes: ['codex'],
    taskKinds: ['vault'], environments: ['research-basic'], ...machine }],
});

describe('task contract schema', () => {
  it('accepts the research example and fills the artifact bound', () => {
    expect(parsed().limits).toEqual({ minutes: 30, maxArtifactBytes: 262144 });
  });

  it('does not reuse the board kind and work type fields', () => {
    // cards.kind and cards.work_type are board fields; the contract names its own kind and refuses extras.
    expect(taskContract.safeParse(contract({ work_type: 'research' })).success).toBe(false);
    expect(taskContract.safeParse(contract({ kind: 'work' })).success).toBe(false);
  });

  it('carries credentials by reference only', () => {
    expect(taskContract.safeParse(contract({ credentialRefs: ['ghp_abcdefghijklmnopqrstuvwxyz0123456789'] })).success).toBe(false);
    expect(taskContract.safeParse(contract({ credentialRefs: ['sk-abc'] })).success).toBe(false);
    expect(taskContract.safeParse(contract({ credentialRefs: ['Has Spaces And Caps'] })).success).toBe(false);
    expect(taskContract.safeParse(contract({ credentials: { token: 'x' } })).success).toBe(false);
    expect(taskContract.safeParse(contract({ environment: { profile: 'research-basic', env: { TOKEN: 'x' } } })).success).toBe(false);
  });

  it.each(['/etc/passwd', '../outside', 'Areas/../../x', 'a//b', './a', 'a\\b', 'a/\0b', ''])('refuses vault path %j', path => {
    expect(vaultPath.safeParse(path).success).toBe(false);
    expect(taskContract.safeParse(contract({ vault: { read: [path], write: [] } })).success).toBe(false);
  });
});

describe('supported combinations', () => {
  it('passes the research contract', () => {
    expect(contractProblems(parsed())).toEqual([]);
  });

  it.each([
    ['an undefined kind revision', { kindVersion: 2 }, /version 1, not 2/],
    ['a harness the kind does not run on', { harness: { runtime: 'hermes' } }, /does not run on hermes/],
    ['a workspace the kind does not use', { workspace: { type: 'git-worktree' } }, /does not use a git-worktree/],
    ['a write root on a read-only kind', { vault: { read: [], write: ['Areas/example'] } }, /may not write the vault/],
  ])('refuses %s before any preparation', (_name, over, message) => {
    expect(contractProblems(parsed(over)).join()).toMatch(message);
  });

  it('names the repository of a coding contract and only of a coding contract', () => {
    const coding = parsed({ kind: 'coding', harness: { runtime: 'codex', model: 'example-model' }, workspace: { type: 'git-worktree' }, vault: { read: [], write: [] } });
    expect(contractProblems(coding).join()).toMatch(/names a registry repository/);
    expect(contractProblems({ ...coding, repository: 'engine' })).toEqual([]);
    expect(contractProblems(parsed({ repository: 'engine' })).join()).toMatch(/takes no repository/);
    expect(contractProblems({ ...coding, repository: 'engine', harness: { runtime: 'hermes' } }).join()).toMatch(/does not run on hermes/);
  });

  it('lets a vault ticket write only through a scoped-vault workspace with a write root', () => {
    const writing = parsed({ harness: { runtime: 'claude-code' }, workspace: { type: 'scoped-vault' }, vault: { read: [], write: ['Areas/example'] } });
    expect(contractProblems(writing)).toEqual([]);
    expect(contractProblems(parsed({ workspace: { type: 'scoped-vault' } })).join()).toMatch(/needs at least one write root/);
    expect(contractProblems(parsed({ vault: { read: [], write: [] } })).join()).toMatch(/names at least one vault root/);
    expect(contractProblems(parsed({ vault: { read: [], write: ['Areas/example'] } })).join()).toMatch(/may not write the vault/);
  });

  it('has exactly two kinds, coding and vault, both executable', () => {
    expect(Object.entries(TASK_KINDS).filter(([, kind]) => kind.status === 'executable').map(([name]) => name)).toEqual(['coding', 'vault']);
  });

  it('reads the legacy research and vault-write names as vault, in contracts and in machine lists', () => {
    expect(parsed({ kind: 'research' }).kind).toBe('vault');
    expect(parsed({ kind: 'vault-write', workspace: { type: 'scoped-vault' }, vault: { read: [], write: ['Areas/example'] } }).kind).toBe('vault');
    expect(taskContract.safeParse(contract({ kind: 'teleport' })).success).toBe(false);
    const old = hostRegistry.parse(registry({ taskKinds: ['coding', 'research', 'vault-write'] }));
    expect(old.machines[0]!.taskKinds).toEqual(['coding', 'vault']);
    expect(registrySnapshot(old).revision).toBe(registrySnapshot(hostRegistry.parse(registry({ taskKinds: ['vault', 'coding'] }))).revision);
  });
});

describe('registry validation', () => {
  const fits = (contractValue: TaskContract, value: ReturnType<typeof registry>) => registryProblems(contractValue, value);

  it('accepts a machine that serves the contract', () => {
    expect(hostRegistry.safeParse(registry()).success).toBe(true);
    expect(fits(parsed(), registry())).toEqual([]);
  });

  it('rejects registries with unknown profiles or an unsupported kind and runtime pairing', () => {
    expect(hostRegistry.safeParse(registry({ environments: ['missing'] })).success).toBe(false);
    expect(hostRegistry.safeParse(registry({ runtimes: ['hermes'] })).success).toBe(false);
    expect(hostRegistry.safeParse(registry({ taskKinds: ['teleport'] })).success).toBe(false);
    expect(hostRegistry.safeParse({ ...registry(), environmentProfiles: [{ id: 'a' }, { id: 'a' }] }).success).toBe(false);
  });

  it('names the reason when no machine fits', () => {
    expect(fits(parsed({ environment: { profile: 'nope' } }), registry()).join()).toMatch(/not in the registry/);
    expect(fits(parsed({ capabilities: ['browser'] }), registry()).join()).toMatch(/does not declare browser/);
    expect(fits(parsed(), registry({ enabled: false }))[0]).toMatch(/no enabled machine/);
    expect(fits(parsed(), registry({ runtimes: [] }))[0]).toMatch(/no enabled machine/);
    expect(fits(parsed(), registry({ tools: [] }))[0]).toMatch(/no enabled machine/);
  });

  it('keeps existing registries and revisions stable and revisions the new fields', () => {
    const plain = { commands: [], machines: [{ id: 'm', enabled: true, slots: 1, commands: [] }] };
    expect(hostRegistry.parse(plain)).toEqual(plain);
    const before = registrySnapshot(hostRegistry.parse(registry())).revision;
    const reordered = registry({ runtimes: ['codex'] });
    expect(registrySnapshot(hostRegistry.parse(reordered)).revision).toBe(before);
    expect(registrySnapshot(hostRegistry.parse(registry({ environments: ['research-basic'], taskKinds: ['vault', 'coding'], runtimes: ['codex'] }))).revision).not.toBe(before);
  });
});
