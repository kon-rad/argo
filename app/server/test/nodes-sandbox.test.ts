import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import type { EnvironmentProfile } from '@secondbrain/contracts/hosts';
import {
  ClaudeCodeAdapter,
  CodexAdapter,
  getHarnessAdapter,
} from '../src/hosts/harness-adapter.js';
import {
  buildSandboxCommand,
  buildSeatbeltProfile,
  isSandboxAvailable,
  spawnSandboxed,
} from '../src/hosts/os-sandbox.js';
import { runOwnerCommand } from '../src/hosts/owner-client.js';
import {
  HydrationError,
  WorkspaceManager,
  hydrateWorkspace,
} from '../src/hosts/workspace-manager.js';

function withTempDir<T>(prefix: string, fn: (dir: string) => Promise<T> | T): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => rmSync(dir, { recursive: true, force: true }));
}

function collectSpawn(
  cmd: string,
  args: string[],
  opts: Parameters<typeof spawnSandboxed>[2],
): Promise<{ code: number | null; stdout: string; stderr: string; profilePath?: string }> {
  return new Promise((resolve, reject) => {
    const { child, sandbox } = spawnSandboxed(cmd, args, opts);
    let stdout = '';
    let stderr = '';
    child.stdout?.on('data', (d: Buffer) => {
      stdout += d.toString('utf8');
    });
    child.stderr?.on('data', (d: Buffer) => {
      stderr += d.toString('utf8');
    });
    child.on('error', reject);
    child.on('close', code => {
      resolve({ code, stdout, stderr, profilePath: sandbox.profilePath });
    });
  });
}

describe('WorkspaceManager layout, completion & GC', () => {
  it('prepares standardized run layout, cleans workspace on success, retains on failure, and lists/GCs runs', async () => {
    await withTempDir('nodes-ws-', async root => {
      const manager = new WorkspaceManager({ stateRoot: root });

      const run1 = await manager.prepareRun({
        cardId: 'card_001',
        attemptId: 'att_001',
        persona: 'builder-bot',
        type: 'ticket',
        subtype: 'coding',
        workspaceMode: 'git-worktree',
      });

      assert.equal(run1.runId, 'card_001_att_001');
      assert.ok(existsSync(manager.mirrorsDir));
      assert.ok(existsSync(manager.cachesDir));
      assert.ok(existsSync(run1.workspaceDir));
      assert.ok(existsSync(run1.artifactsDir));
      assert.ok(existsSync(run1.logsDir));
      assert.ok(existsSync(run1.metaPath));
      assert.equal(manager.mirrorPath('demo-repo'), join(root, 'mirrors', 'demo-repo.git'));

      writeFileSync(join(run1.workspaceDir, 'hello.txt'), 'temp workspace file');
      writeFileSync(join(run1.logsDir, 'worker.log'), 'redacted log line\n');

      const completed1 = await manager.completeRun(run1.runId, 'succeeded');
      assert.equal(completed1.state, 'succeeded');
      assert.ok(completed1.finishedAt);
      assert.equal(existsSync(run1.workspaceDir), false, 'workspace/ must be removed on succeeded');
      assert.equal(existsSync(run1.metaPath), true, 'meta.json must be preserved on succeeded');
      assert.equal(existsSync(join(run1.logsDir, 'worker.log')), true, 'logs/ must be preserved on succeeded');

      const run2 = await manager.prepareRun({
        cardId: 'card_002',
        attemptId: 'att_001',
        persona: 'builder-bot',
        type: 'ticket',
        subtype: 'coding',
        workspaceMode: 'git-worktree',
      });
      writeFileSync(join(run2.workspaceDir, 'debug.txt'), 'keep me for inspection');
      const completed2 = await manager.completeRun(run2.runId, 'failed');
      assert.equal(completed2.state, 'failed');
      assert.equal(existsSync(run2.workspaceDir), true, 'workspace/ must be retained on failed');

      const listed = await manager.listWorkspaces();
      assert.equal(listed.length, 2);
      const summary1 = listed.find(r => r.runId === 'card_001_att_001');
      const summary2 = listed.find(r => r.runId === 'card_002_att_001');
      assert.ok(summary1);
      assert.ok(summary2);
      assert.equal(summary1.hasWorkspace, false);
      assert.equal(summary1.state, 'succeeded');
      assert.equal(summary2.hasWorkspace, true);
      assert.equal(summary2.state, 'failed');

      // GC at +25h: should prune run2's workspace/ (past 24h) but keep run1 and run2 meta/logs (under 7d)
      const nowPlus25h = Date.now() + 25 * 60 * 60 * 1000;
      const gc1 = await manager.gcWorkspaces({ nowMs: nowPlus25h });
      assert.deepEqual(gc1.prunedWorkspaces, ['card_002_att_001']);
      assert.deepEqual(gc1.prunedRuns, []);
      assert.equal(existsSync(run2.workspaceDir), false);
      assert.equal(existsSync(run2.metaPath), true);

      // GC at +8d: should prune both run directories completely
      const nowPlus8d = Date.now() + 8 * 24 * 60 * 60 * 1000;
      const gc2 = await manager.gcWorkspaces({ nowMs: nowPlus8d });
      assert.equal(gc2.prunedRuns.length, 2);
      assert.equal((await manager.listWorkspaces()).length, 0);
    });
  });
});

describe('hydrateWorkspace (environment.setup)', () => {
  it('runs setup steps sequentially with pathPrepend and throws HydrationError (preflight) on failure', async () => {
    await withTempDir('nodes-hydrate-', async root => {
      const binDir = join(root, 'custom-bin');
      const workspace = join(root, 'workspace');
      mkdirSync(binDir, { recursive: true });
      mkdirSync(workspace, { recursive: true });

      const customTool = join(binDir, 'demo-hydrate-tool');
      writeFileSync(customTool, '#!/bin/sh\necho "hydrated-ok" > "$1"\n');
      chmodSync(customTool, 0o755);

      const okProfile: EnvironmentProfile = {
        id: 'demo-env',
        isolation: 'sandboxed-offline',
        pathPrepend: [binDir],
        setup: [
          { name: 'hydrate-deps', command: ['demo-hydrate-tool', 'hydrated.txt'], timeoutSeconds: 15 },
        ],
      };

      const res = await hydrateWorkspace(workspace, okProfile);
      assert.equal(res.steps.length, 1);
      assert.equal(res.steps[0]?.name, 'hydrate-deps');
      assert.equal(readFileSync(join(workspace, 'hydrated.txt'), 'utf8').trim(), 'hydrated-ok');

      const failingProfile: EnvironmentProfile = {
        id: 'demo-env-fail',
        isolation: 'sandboxed-offline',
        pathPrepend: [binDir],
        setup: [
          { name: 'step-one', command: ['/bin/sh', '-c', 'echo ok > step1.txt'] },
          { name: 'step-fail', command: ['/bin/sh', '-c', 'echo "boom" >&2; exit 42'] },
          { name: 'step-never', command: ['/bin/sh', '-c', 'echo never > step3.txt'] },
        ],
      };

      await assert.rejects(
        () => hydrateWorkspace(workspace, failingProfile),
        (err: unknown) => {
          assert.ok(err instanceof HydrationError);
          assert.equal(err.failurePhase, 'preflight');
          assert.equal(err.stepName, 'step-fail');
          assert.equal(err.exitCode, 42);
          return true;
        },
      );
      assert.equal(existsSync(join(workspace, 'step1.txt')), true);
      assert.equal(existsSync(join(workspace, 'step3.txt')), false, 'subsequent setup steps must not run');
    });
  });
});

describe('OS Sandbox wrapper (macOS Seatbelt & Linux bwrap)', () => {
  it('generates Linux bwrap arguments with read-only toolchains, workspace bind, and --unshare-net for sandboxed-offline', () => {
    const offline = buildSandboxCommand('/usr/bin/node', ['app.js'], {
      workspace: '/var/tmp/node/runs/card_001_att_001/workspace',
      isolation: 'sandboxed-offline',
      platform: 'linux',
      readOnlyPaths: ['/opt/toolchains/node22'],
    });
    assert.equal(offline.command, 'bwrap');
    assert.ok(offline.args.includes('--unshare-net'));
    assert.ok(offline.args.includes('--bind'));
    const bindIdx = offline.args.indexOf('--bind');
    assert.equal(offline.args[bindIdx + 1], '/var/tmp/node/runs/card_001_att_001/workspace');
    assert.equal(offline.args[bindIdx + 2], '/var/tmp/node/runs/card_001_att_001/workspace');
    assert.ok(offline.args.includes('--tmpfs'));
    assert.ok(offline.args.includes('/opt/toolchains/node22'));
    assert.deepEqual(offline.args.slice(-3), ['--', '/usr/bin/node', 'app.js']);

    const trusted = buildSandboxCommand('/usr/bin/node', ['app.js'], {
      workspace: '/var/tmp/node/runs/card_001_att_001/workspace',
      isolation: 'trusted-worktree',
      platform: 'linux',
    });
    assert.equal(trusted.args.includes('--unshare-net'), false);
  });

  it('generates macOS Seatbelt profile denying sensitive paths and network when sandboxed-offline', () => {
    const profile = buildSeatbeltProfile({
      workspace: '/tmp/sb-test/runs/card_001_att_001/workspace',
      isolation: 'sandboxed-offline',
      deniedPaths: ['/tmp/sb-test', '/tmp/mock-ssh'],
    });
    assert.ok(profile.includes('(deny file-write*)'));
    assert.ok(profile.includes('(deny network*)'));
    assert.ok(profile.includes('/tmp/mock-ssh'));
    assert.ok(profile.includes('/tmp/sb-test/runs/card_001_att_001/workspace'));
  });

  it('enforces filesystem isolation on macOS via sandbox-exec: writes inside workspace, denies mock node.json and id_rsa', async () => {
    if (process.platform !== 'darwin' || !isSandboxAvailable('darwin')) {
      return;
    }

    await withTempDir('nodes-seatbelt-', async root => {
      const mockHome = join(root, 'home');
      const mockNodeDir = join(mockHome, '.secondbrain', 'node');
      const mockSshDir = join(mockHome, '.ssh');
      const workspace = join(mockNodeDir, 'runs', 'card_001_att_001', 'workspace');
      mkdirSync(mockNodeDir, { recursive: true });
      mkdirSync(mockSshDir, { recursive: true });
      mkdirSync(workspace, { recursive: true });

      const mockNodeJson = join(mockNodeDir, 'node.json');
      const mockIdRsa = join(mockSshDir, 'id_rsa');
      writeFileSync(mockNodeJson, '{"token":"sbn_secret_test_value"}', { mode: 0o600 });
      writeFileSync(mockIdRsa, 'PRIVATE-KEY-TEST-FIXTURE', { mode: 0o600 });

      // 1. Child CAN write inside workspace/
      const writeRes = await collectSpawn(
        '/bin/sh',
        ['-c', 'echo "inside-workspace" > "$1/out.txt" && cat "$1/out.txt"', 'sh', workspace],
        {
          workspace,
          isolation: 'sandboxed-offline',
          homeDir: mockHome,
          deniedPaths: [join(mockHome, '.secondbrain'), mockSshDir],
          cwd: workspace,
        },
      );
      assert.equal(writeRes.code, 0, `Expected sandbox write in workspace to succeed; stderr=${writeRes.stderr}`);
      assert.equal(writeRes.stdout.trim(), 'inside-workspace');
      assert.equal(readFileSync(join(workspace, 'out.txt'), 'utf8').trim(), 'inside-workspace');
      if (writeRes.profilePath) {
        assert.equal(existsSync(writeRes.profilePath), false, 'temporary .sb profile should be cleaned up on exit');
      }

      // 2. Child FAILS reading mock ~/.secondbrain/node/node.json
      const readNodeRes = await collectSpawn(
        '/bin/sh',
        ['-c', 'cat "$1"', 'sh', mockNodeJson],
        {
          workspace,
          isolation: 'sandboxed-offline',
          homeDir: mockHome,
          deniedPaths: [join(mockHome, '.secondbrain'), mockSshDir],
          cwd: workspace,
        },
      );
      assert.notEqual(readNodeRes.code, 0, 'Reading denied node.json must fail inside sandbox');
      assert.equal(readNodeRes.stdout.includes('sbn_secret_test_value'), false);

      // 3. Child FAILS reading mock ~/.ssh/id_rsa
      const readSshRes = await collectSpawn(
        '/bin/sh',
        ['-c', 'cat "$1"', 'sh', mockIdRsa],
        {
          workspace,
          isolation: 'sandboxed-offline',
          homeDir: mockHome,
          deniedPaths: [join(mockHome, '.secondbrain'), mockSshDir],
          cwd: workspace,
        },
      );
      assert.notEqual(readSshRes.code, 0, 'Reading denied id_rsa must fail inside sandbox');
      assert.equal(readSshRes.stdout.includes('PRIVATE-KEY-TEST-FIXTURE'), false);
    });
  });
});

describe('HarnessAdapter registry & probing', () => {
  it('returns ClaudeCodeAdapter and CodexAdapter from registry and rejects unknown runtimes', () => {
    const claude = getHarnessAdapter('claude-code');
    const codex = getHarnessAdapter('codex');
    assert.ok(claude instanceof ClaudeCodeAdapter);
    assert.ok(codex instanceof CodexAdapter);
    assert.equal(claude.runtime, 'claude-code');
    assert.equal(codex.runtime, 'codex');
    assert.throws(() => getHarnessAdapter('nonexistent-runtime'), /Unsupported harness runtime/);
  });

  it('probes missing binaries cleanly without throwing and detects executable binaries', async () => {
    const missingClaude = new ClaudeCodeAdapter({ executable: 'definitely-missing-claude-bin-xyz' });
    const missingCodex = new CodexAdapter({ executable: 'definitely-missing-codex-bin-xyz' });
    assert.deepEqual(await missingClaude.probe({ PATH: '/nonexistent-dir', HOME: '/nonexistent-home' }), { ok: false });
    assert.deepEqual(await missingCodex.probe({ PATH: '/nonexistent-dir', HOME: '/nonexistent-home' }), { ok: false });

    await withTempDir('nodes-probe-', async dir => {
      const fakeBin = join(dir, 'fake-harness');
      writeFileSync(fakeBin, '#!/bin/sh\necho "fake-harness 1.2.3"\n');
      chmodSync(fakeBin, 0o755);

      const adapter = getHarnessAdapter('claude-code', { executable: fakeBin });
      const probe = await adapter.probe({ PATH: dir, HOME: dir });
      assert.equal(probe.ok, true);
      assert.equal(probe.executable, fakeBin);
      assert.equal(probe.version, 'fake-harness 1.2.3');
    });
  });
});

describe('exoc node preflight & catalog client helpers', () => {
  it('calls GET /api/nodes/preflight with parsed query params and filters GET /api/nodes/commands by persona', async () => {
    const seenUrls: string[] = [];
    const fakeFetch: typeof fetch = async input => {
      const url = String(input);
      seenUrls.push(url);
      if (url.includes('/api/nodes/preflight')) {
        return new Response(JSON.stringify({ ok: true, eligibleHosts: ['host-a'], blockers: [] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(
        JSON.stringify({
          revision: 'rev1',
          commands: [
            { id: 'cmd-allowed', availability: 'available', grantedTo: ['builder-bot'], hosts: [] },
            { id: 'cmd-other', availability: 'available', grantedTo: ['other-bot'], hosts: [] },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    };

    const session = {
      origin: 'http://127.0.0.1:5123',
      token: 'sbn_' + 'a'.repeat(43),
    };

    const preflightRes = await runOwnerCommand(
      ['preflight', '--persona', 'builder-bot', '--type', 'command', '--subtype', 'demo-cmd', '--repo', 'demo-repo'],
      session,
      async () => '',
      fakeFetch,
    );
    assert.deepEqual(preflightRes, { ok: true, eligibleHosts: ['host-a'], blockers: [] });
    assert.ok(seenUrls[0]?.includes('/api/nodes/preflight?'));
    assert.ok(seenUrls[0]?.includes('persona=builder-bot'));
    assert.ok(seenUrls[0]?.includes('subtype=demo-cmd'));
    assert.ok(seenUrls[0]?.includes('repo=demo-repo'));

    const catalogRes = (await runOwnerCommand(
      ['catalog', '--persona', 'builder-bot'],
      session,
      async () => '',
      fakeFetch,
    )) as { persona: string; commands: Array<{ id: string }> };
    assert.equal(catalogRes.persona, 'builder-bot');
    assert.deepEqual(catalogRes.commands.map(c => c.id), ['cmd-allowed']);
  });
});
