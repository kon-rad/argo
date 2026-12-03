import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { connect } from 'node:net';
import { tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import type { HostRegistry } from '@secondbrain/contracts/hosts';
import type { TicketLease } from '@secondbrain/contracts/tasks';
import { claudeCodingLauncher, codingIsolation, hostCodingRuntime } from '../src/hosts/coding-worker.js';
import {
  CLAUDE_CREDENTIALS,
  CLAUDE_QUIET_ENV,
  ClaudeCodeAdapter,
  CodexAdapter,
  TRANSPORT_OVERRIDES,
  assertInferenceSupported,
  hostIdentityEnv,
  nativeClaudeEnv,
} from '../src/hosts/harness-adapter.js';

const dir = realpathSync(mkdtempSync(join(tmpdir(), 'claude-inference-')));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const init = (id: string) => JSON.stringify({ type: 'system', subtype: 'init', session_id: id });
const result = (id: string, over: Record<string, unknown> = {}) =>
  JSON.stringify({ type: 'result', subtype: 'success', is_error: false, session_id: id, result: '{"summary":"s","tests":"t"}', ...over });

function fake(name: string, body: string) {
  const path = join(dir, name);
  writeFileSync(path, '#!/bin/sh\n' + body + '\n');
  chmodSync(path, 0o755);
  return path;
}

const lease = (runtime = 'claude-code', profile = 'coding-env', machine = 'host-a') => ({
  card: 't_x', attempt: 'a1', title: 'Fix the thing', body: 'Details', deadline: new Date(Date.now() + 3_600_000).toISOString(),
  coding: { machine, persona: 'builder', repo: 'engine', checkout: '/nonexistent-checkout' },
  contract: { persona: 'builder', harness: { runtime, model: 'example-model' }, environment: { profile }, limits: { minutes: 5 } },
}) as unknown as TicketLease;

const hostileEnv = {
  PATH: '/usr/bin:/bin', HOME: dir, USER: 'spoofed-user', LOGNAME: 'spoofed-user',
  ANTHROPIC_API_KEY: 'must-not-leak', ANTHROPIC_AUTH_TOKEN: 'must-not-leak', ANTHROPIC_BASE_URL: 'http://192.0.2.5',
  CLAUDE_CODE_OAUTH_TOKEN: 'must-not-leak', CLAUDE_CONFIG_DIR: '/tmp/other-config',
  HTTPS_PROXY: 'http://192.0.2.9:3128', https_proxy: 'http://192.0.2.9:3128', NO_PROXY: '*', no_proxy: '*', ALL_PROXY: 'socks5://192.0.2.9:1080',
  NODE_TLS_REJECT_UNAUTHORIZED: '0', GH_TOKEN: 'must-not-leak-either',
};

/** Whether this process may apply a Seatbelt profile at all. A process already inside a sandbox may not. */
function seatbeltApplies(): boolean {
  return spawnSync('/usr/bin/sandbox-exec', ['-p', '(version 1)(allow default)', '/usr/bin/true']).status === 0;
}

describe('native Claude environment: identity kept, credentials and transport overrides stripped', () => {
  it('reads USER/LOGNAME from the OS account and refuses names it cannot trust', () => {
    expect(hostIdentityEnv()).toEqual({ USER: userInfo().username, LOGNAME: userInfo().username });
    expect(hostIdentityEnv(() => ({ username: 'example.user-1' }))).toEqual({ USER: 'example.user-1', LOGNAME: 'example.user-1' });
    for (const bad of ['', 'a b', 'x\ny', '-flag', 'a'.repeat(65), 'evil;rm']) expect(hostIdentityEnv(() => ({ username: bad }))).toEqual({});
    expect(hostIdentityEnv(() => { throw new Error('no passwd entry'); })).toEqual({});
  });

  it('offline: identity present, every credential and proxy override gone, even when a profile re-adds them', () => {
    const env = nativeClaudeEnv({
      env: hostileEnv, isolation: 'sandboxed-offline',
      allowedEnv: ['ANTHROPIC_API_KEY=from-profile', 'HTTPS_PROXY=http://192.0.2.7:8080', 'NO_PROXY', 'USER=profile-user', 'EXAMPLE_FLAG=1'],
    }, '/opt/example/bin', dir, undefined, { USER: 'host-account', LOGNAME: 'host-account' });
    expect(env).toMatchObject({ USER: 'host-account', LOGNAME: 'host-account', HOME: dir, LANG: 'C.UTF-8', EXAMPLE_FLAG: '1' });
    expect(env.PATH!.startsWith('/opt/example/bin:')).toBe(true);
    for (const key of [...CLAUDE_CREDENTIALS, ...TRANSPORT_OVERRIDES]) expect(env[key], key).toBeUndefined();
    for (const key of Object.keys(CLAUDE_QUIET_ENV)) expect(env[key]).toBeUndefined();
  });

  it('inference: the only proxy is the broker URL, bypass lists are gone and nonessential traffic is off', () => {
    const proxy = 'http://sb:' + 'a'.repeat(64) + '@127.0.0.1:50123';
    const env = nativeClaudeEnv({ env: hostileEnv, isolation: 'sandboxed-inference', allowedEnv: ['no_proxy=*'] }, '/bin', dir, proxy,
      { USER: 'host-account', LOGNAME: 'host-account' });
    expect(env).toMatchObject({ HTTPS_PROXY: proxy, HTTP_PROXY: proxy, USER: 'host-account', ...CLAUDE_QUIET_ENV });
    for (const key of ['https_proxy', 'http_proxy', 'NO_PROXY', 'no_proxy', 'ALL_PROXY', 'NODE_TLS_REJECT_UNAUTHORIZED', ...CLAUDE_CREDENTIALS])
      expect(env[key], key).toBeUndefined();
    expect(() => nativeClaudeEnv({ env: {}, isolation: 'sandboxed-inference' }, '/bin', dir)).toThrow(/needs a broker/);
  });
});

describe('inference support gate', () => {
  it('refuses non-macOS hosts and any launch without the OS sandbox', () => {
    expect(() => assertInferenceSupported({}, 'linux', () => true)).toThrow(/only supported on macOS/);
    expect(() => assertInferenceSupported({ useOsSandbox: false }, 'darwin', () => true)).toThrow(/requires the macOS sandbox/);
    expect(() => assertInferenceSupported({}, 'darwin', () => false)).toThrow(/requires the macOS sandbox/);
    expect(() => assertInferenceSupported({}, 'darwin', () => true)).not.toThrow();
  });

  it('Codex never runs in sandboxed-inference', async () => {
    await expect(new CodexAdapter({ executable: '/usr/bin/true' }).launch({
      workspace: dir, prompt: 'p', model: 'm', isolation: 'sandboxed-inference', protectedPaths: [], env: {},
      signal: new AbortController().signal, onLog: () => undefined,
    })).rejects.toThrow(/only supported for claude-code/);
  });

  it('Claude Code refuses inference without the OS sandbox and never starts the child', async () => {
    const marker = join(dir, 'started-no-sandbox');
    const exe = fake('claude-marker', `touch "${marker}"\necho '${init('s')}'\necho '${result('s')}'`);
    await expect(new ClaudeCodeAdapter({ executable: exe }).launch({
      workspace: dir, prompt: 'p', model: 'm', isolation: 'sandboxed-inference', protectedPaths: [], env: { PATH: '/usr/bin:/bin' },
      signal: new AbortController().signal, onLog: () => undefined, useOsSandbox: false,
    })).rejects.toThrow(/sandbox/);
    expect(existsSync(marker)).toBe(false);
  });
});

describe('coding isolation comes from the local registry profile', () => {
  const registry = (isolation?: string, extra: Partial<HostRegistry['machines'][number]> = {}) => ({
    commands: [],
    environmentProfiles: [{ id: 'coding-env', ...(isolation ? { isolation } : {}) }],
    machines: [{ id: 'host-a', enabled: true, slots: 1, commands: [], environments: ['coding-env'], ...extra }],
  }) as HostRegistry;

  it('keeps the offline default for old profiles and opts in only on an explicit sandboxed-inference profile', () => {
    expect(codingIsolation(registry(), lease(), 'darwin')).toBe('sandboxed-offline');
    expect(codingIsolation(registry(), lease('codex'), 'linux')).toBe('sandboxed-offline');
    expect(codingIsolation(registry('sandboxed-offline'), lease(), 'darwin')).toBe('sandboxed-offline');
    expect(codingIsolation(registry('sandboxed-inference'), lease(), 'darwin')).toBe('sandboxed-inference');
  });

  it('rejects unsupported modes, runtimes, platforms and profiles the machine does not offer', () => {
    expect(() => codingIsolation(registry('sandboxed-inference'), lease('codex'), 'darwin')).toThrow(/claude-code/);
    expect(() => codingIsolation(registry('sandboxed-inference'), lease(), 'linux')).toThrow(/macOS/);
    for (const mode of ['trusted-worktree', 'coordinator-only', 'compiled-handler'])
      expect(() => codingIsolation(registry(mode), lease(), 'darwin'), mode).toThrow(/does not support environment isolation/);
    expect(() => codingIsolation(registry(), lease('claude-code', 'other-env'), 'darwin')).toThrow(/not registered/);
    expect(() => codingIsolation(registry(), lease('claude-code', 'coding-env', 'host-b'), 'darwin')).toThrow(/not registered/);
    expect(() => codingIsolation(registry(undefined, { environments: [] }), lease(), 'darwin')).toThrow(/not registered/);
    expect(() => codingIsolation(registry(undefined, { enabled: false }), lease(), 'darwin')).toThrow(/not registered/);
  });

  it('the host coding runtime reads the vault registry and refuses before any process starts', async () => {
    const vault = join(dir, 'vault');
    const config = join(vault, '.agents', 'org', 'config');
    mkdirSync(join(config, 'machines'), { recursive: true });
    mkdirSync(join(config, 'environments'), { recursive: true });
    writeFileSync(join(config, 'machines', 'host-a.yaml'),
      'id: host-a\nenabled: true\nslots: 1\ncommands: []\nruntimes: [claude-code]\ntaskKinds: [coding]\nenvironments: [coding-env]\n');
    const marker = join(dir, 'runtime-started');
    const exe = fake('claude-runtime', `touch "${marker}"`);
    const { launcher } = hostCodingRuntime(vault, join(dir, 'home'), exe, exe);
    for (const isolation of ['trusted-worktree', 'coordinator-only']) {
      writeFileSync(join(config, 'environments', 'coding-env.yaml'), `id: coding-env\nisolation: ${isolation}\n`);
      await expect(launcher(lease(), dir, new AbortController().signal)).rejects.toThrow(/does not support environment isolation/);
    }
    writeFileSync(join(config, 'environments', 'coding-env.yaml'), 'id: coding-env\nisolation: sandboxed-inference\n');
    await expect(launcher(lease('codex'), dir, new AbortController().signal)).rejects.toThrow(/only supported for claude-code/);
    await expect(launcher(lease('claude-code', 'missing-env'), dir, new AbortController().signal)).rejects.toThrow(/not registered/);
    expect(existsSync(marker)).toBe(false);
  });
});

describe('Claude Code launch: identity and auth outcomes', () => {
  const run = (exe: string, env: NodeJS.ProcessEnv = hostileEnv) =>
    claudeCodingLauncher({ executable: exe, persona: null, protectedPaths: ['/vault'], env, useOsSandbox: false })(lease(), dir, new AbortController().signal);

  it('offline launch carries the host identity, no credential, no proxy and no inventory flag', async () => {
    const me = userInfo().username;
    const exe = fake('claude-env', [
      `[ "$USER" = "${me}" ] && [ "$LOGNAME" = "${me}" ] || exit 11`,
      '[ -z "$ANTHROPIC_API_KEY$ANTHROPIC_AUTH_TOKEN$ANTHROPIC_BASE_URL$CLAUDE_CODE_OAUTH_TOKEN$CLAUDE_CONFIG_DIR" ] || exit 12',
      '[ -z "$HTTPS_PROXY$https_proxy$NO_PROXY$no_proxy$ALL_PROXY$NODE_TLS_REJECT_UNAUTHORIZED" ] || exit 13',
      'for a in "$@"; do [ "$a" = "--tools" ] && exit 14; done',
      `echo '${init('s1')}'`, `echo '${result('s1')}'`,
    ].join('\n'));
    const launched = await run(exe);
    await expect(launched.done).resolves.toMatchObject({ report: '{"summary":"s","tests":"t"}' });
  });

  it('a missing login is still a failure: no session, or an error result, never a success', async () => {
    await expect(run(fake('claude-no-login', 'echo "Not logged in" >&2\nexit 1'))).rejects.toThrow('did not report a native session');
    const errored = await run(fake('claude-auth-error',
      `echo '${init('s2')}'\necho '${result('s2', { subtype: 'error_during_execution', is_error: true, result: 'Invalid API key' })}'\nexit 1`));
    await expect(errored.done).rejects.toThrow('no verifiable native session');
    const zeroButError = await run(fake('claude-auth-error-0',
      `echo '${init('s3')}'\necho '${result('s3', { is_error: true, result: 'OAuth token expired' })}'`));
    await expect(zeroButError.done).rejects.toThrow('no verifiable native session');
  });
});

function refused(port: number): Promise<boolean> {
  return new Promise(resolve => {
    const s = connect(port, '127.0.0.1');
    s.once('connect', () => { s.destroy(); resolve(false); });
    s.once('error', () => resolve(true));
  });
}

describe.runIf(process.platform === 'darwin')('Claude Code launch in sandboxed-inference under the real macOS sandbox', () => {
  const launch = (exe: string, signal: AbortSignal, logs: string[]) => new ClaudeCodeAdapter({ executable: exe }).launch({
    workspace: dir, prompt: 'p', model: 'example-model', isolation: 'sandboxed-inference', protectedPaths: ['/vault'], env: hostileEnv,
    signal, onLog: line => logs.push(line),
  });
  const portFrom = (logs: string[]) => Number(logs.find(line => line.startsWith('broker-port='))?.slice('broker-port='.length));

  it('gives the child the broker URL, the fixed tool inventory and the empty tool network; closes the broker at exit', async () => {
    expect(seatbeltApplies(), 'sandbox-exec cannot apply a profile in this process (it is already inside a sandbox)').toBe(true);
    const me = userInfo().username;
    const exe = fake('claude-inference', [
      `[ "$USER" = "${me}" ] || exit 11`,
      'case "$HTTPS_PROXY" in http://sb:*@127.0.0.1:*) ;; *) exit 12;; esac',
      '[ "$HTTP_PROXY" = "$HTTPS_PROXY" ] || exit 13',
      '[ -z "$ANTHROPIC_API_KEY$NO_PROXY$no_proxy$https_proxy$GH_TOKEN_UNUSED" ] || exit 14',
      '[ "$CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC" = "1" ] || exit 15',
      'printf "%s\\n" "$@" > "$PWD/inference-args.txt"',
      'echo "broker-port=${HTTPS_PROXY##*:}" >&2',
      'echo "proxy error talking to $HTTPS_PROXY" >&2',
      `echo '${init('s9')}'`, `echo '${result('s9')}'`,
    ].join('\n'));
    const logs: string[] = [];
    const launched = await launch(exe, new AbortController().signal, logs);
    await expect(launched.done).resolves.toMatchObject({ report: '{"summary":"s","tests":"t"}' });
    const args = readFileSync(join(dir, 'inference-args.txt'), 'utf8').split('\n');
    expect(args[args.indexOf('--tools') + 1]).toBe('Read,Edit,Write,Glob,Grep,Bash');
    expect(args).not.toContain('--dangerously-skip-permissions');
    const settings = JSON.parse(args[args.indexOf('--settings') + 1]!);
    expect(settings.sandbox).toMatchObject({ enabled: true, allowUnsandboxedCommands: false, network: { allowedDomains: [] } });
    expect(settings.sandbox.filesystem.denyRead).toEqual(expect.arrayContaining(['/vault']));
    expect(logs.join('\n')).not.toMatch(/[0-9a-f]{64}/);
    expect(logs.some(line => line.includes('proxy error talking to') && line.includes('[redacted]'))).toBe(true);
    const port = portFrom(logs);
    expect(port).toBeGreaterThan(1023);
    await expect(refused(port)).resolves.toBe(true);
  });

  it('closes the broker when the run is aborted', async () => {
    expect(seatbeltApplies(), 'sandbox-exec cannot apply a profile in this process (it is already inside a sandbox)').toBe(true);
    const exe = fake('claude-slow', ['echo "broker-port=${HTTPS_PROXY##*:}" >&2', `echo '${init('s10')}'`, 'sleep 30'].join('\n'));
    const logs: string[] = [];
    const controller = new AbortController();
    const launched = await launch(exe, controller.signal, logs);
    for (let i = 0; i < 50 && !portFrom(logs); i++) await new Promise(r => setTimeout(r, 20));
    const port = portFrom(logs);
    await expect(refused(port)).resolves.toBe(false);
    controller.abort();
    await expect(launched.done).rejects.toThrow();
    await expect(refused(port)).resolves.toBe(true);
  });
});
