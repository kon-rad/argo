import { spawnSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { connect, createServer, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  PROVIDER_ALLOWLIST,
  allowedAuthority,
  startInferenceBroker,
  type BrokerConnector,
  type InferenceBroker,
} from '../src/hosts/inference-broker.js';
import { buildSandboxCommand, buildSeatbeltProfile, isSandboxAvailable, spawnSandboxed } from '../src/hosts/os-sandbox.js';

// No test here reaches a provider. Upstream is a local echo server reached through an injected connector, which
// only ever receives an authority the broker has already matched against its fixed allowlist.

const cleanups: (() => unknown)[] = [];
afterEach(async () => { while (cleanups.length) await cleanups.pop()!(); });

async function echoServer(): Promise<{ server: Server; port: number }> {
  const server = createServer(socket => { socket.on('error', () => undefined); socket.pipe(socket); });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  cleanups.push(() => new Promise(r => server.close(r)));
  return { server, port: (server.address() as { port: number }).port };
}

async function brokerWithEcho(over: Parameters<typeof startInferenceBroker>[0] = {}) {
  const echo = await echoServer();
  const calls: [string, number][] = [];
  const upstreams: Socket[] = [];
  const connector: BrokerConnector = (host, port) => {
    calls.push([host, port]);
    const socket = connect(echo.port, '127.0.0.1');
    upstreams.push(socket);
    return socket;
  };
  const broker = await startInferenceBroker({ connector, ...over });
  cleanups.push(() => broker.close());
  return { broker, calls, upstreams, echo };
}

function credentialsOf(broker: InferenceBroker): string {
  const url = new URL(broker.proxyUrl);
  return Buffer.from(`${url.username}:${url.password}`).toString('base64');
}

/** Sends raw bytes to the broker and returns everything it answers until it closes or `until` matches. */
function raw(port: number, payload: string | Buffer, until?: RegExp, timeoutMs = 2_000): Promise<{ text: string; closed: boolean; socket: Socket }> {
  return new Promise(resolve => {
    const socket = connect(port, '127.0.0.1');
    let text = '';
    let done = false;
    const finish = (closed: boolean) => { if (!done) { done = true; resolve({ text, closed, socket }); } };
    socket.on('data', chunk => { text += chunk.toString('latin1'); if (until?.test(text)) finish(false); });
    socket.on('close', () => finish(true));
    socket.on('error', () => finish(true));
    setTimeout(() => finish(false), timeoutMs).unref();
    socket.write(payload);
  });
}

const connectHead = (authority: string, auth?: string, extra = '') =>
  `CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n${auth ? `Proxy-Authorization: Basic ${auth}\r\n` : ''}${extra}\r\n`;

describe('inference broker: authority parsing', () => {
  it('accepts exactly the two provider endpoints and nothing near them', () => {
    expect([...PROVIDER_ALLOWLIST]).toEqual(['api.anthropic.com:443', 'claude.ai:443']);
    expect(allowedAuthority('api.anthropic.com:443')).toEqual({ host: 'api.anthropic.com', port: 443 });
    expect(allowedAuthority('claude.ai:443')).toEqual({ host: 'claude.ai', port: 443 });
    for (const bad of [
      'api.anthropic.com', 'api.anthropic.com:80', 'api.anthropic.com:8443', 'api.anthropic.com:0443', 'api.anthropic.com:',
      'api.anthropic.com.:443', 'API.ANTHROPIC.COM:443', 'x.api.anthropic.com:443', 'api.anthropic.com.example.test:443',
      'anthropic.com:443', 'evil-claude.ai:443', 'user' + '@' + 'api.anthropic.com:443', '192.0.2.10:443', '[::1]:443', '127.0.0.1:443',
      'localhost:443', '*.anthropic.com:443', 'api.anthropic.com:443/', 'api.anthropic.com:99999', '',
    ]) expect(allowedAuthority(bad), bad).toBeNull();
  });
});

describe('inference broker: CONNECT handling', () => {
  it('binds 127.0.0.1 on a random port with a fresh credential per launch', async () => {
    const a = (await brokerWithEcho()).broker;
    const b = (await brokerWithEcho()).broker;
    for (const broker of [a, b]) {
      expect(broker.host).toBe('127.0.0.1');
      expect(broker.proxyUrl).toMatch(new RegExp(`^http://sb:[0-9a-f]{64}@127\\.0\\.0\\.1:${broker.port}$`));
    }
    expect(a.port).not.toBe(b.port);
    expect(new URL(a.proxyUrl).password).not.toBe(new URL(b.proxyUrl).password);
    expect(JSON.stringify(a.stats())).not.toContain(new URL(a.proxyUrl).password);
  });

  it('tunnels an authorized CONNECT to an allowlisted endpoint, including bytes sent with the head', async () => {
    const { broker, calls } = await brokerWithEcho();
    const auth = credentialsOf(broker);
    for (const authority of PROVIDER_ALLOWLIST) {
      const result = await raw(broker.port, Buffer.from(connectHead(authority, auth) + 'early'), /early/);
      expect(result.text.startsWith('HTTP/1.1 200 ')).toBe(true);
      expect(result.text.endsWith('early')).toBe(true);
      const echoed = await new Promise<string>(r => { result.socket.once('data', d => r(d.toString())); result.socket.write('ping'); });
      expect(echoed).toBe('ping');
      result.socket.destroy();
    }
    expect(calls).toEqual([['api.anthropic.com', 443], ['claude.ai', 443]]);
    expect(broker.stats().tunnels).toBe(2);
  });

  it('refuses unauthorized, malformed, non-CONNECT and off-list requests without opening an upstream', async () => {
    const { broker, calls } = await brokerWithEcho();
    const auth = credentialsOf(broker);
    const wrongPass = Buffer.from('sb:' + '0'.repeat(64)).toString('base64');
    const wrongUser = Buffer.from('xx:' + new URL(broker.proxyUrl).password).toString('base64');
    const cases: [string, string | Buffer, number][] = [
      ['no credential', connectHead('api.anthropic.com:443'), 407],
      ['wrong secret', connectHead('api.anthropic.com:443', wrongPass), 407],
      ['wrong user', connectHead('api.anthropic.com:443', wrongUser), 407],
      ['bearer scheme', `CONNECT api.anthropic.com:443 HTTP/1.1\r\nProxy-Authorization: Bearer ${auth}\r\n\r\n`, 407],
      ['other host', connectHead('example.com:443', auth), 403],
      ['other port', connectHead('api.anthropic.com:80', auth), 403],
      ['ip literal', connectHead('192.0.2.10:443', auth), 403],
      ['loopback', connectHead('127.0.0.1:443', auth), 403],
      ['host suffix', connectHead('api.anthropic.com.example.test:443', auth), 403],
      ['plain http forward', `GET http://api.anthropic.com/ HTTP/1.1\r\nHost: api.anthropic.com\r\nProxy-Authorization: Basic ${auth}\r\n\r\n`, 405],
      ['origin-form', `GET / HTTP/1.1\r\nHost: x\r\n\r\n`, 405],
      ['http/2 line', `CONNECT api.anthropic.com:443 HTTP/2\r\nProxy-Authorization: Basic ${auth}\r\n\r\n`, 400],
      ['garbage', 'hello\r\n\r\n', 400],
      ['bare LF', `CONNECT api.anthropic.com:443 HTTP/1.1\nProxy-Authorization: Basic ${auth}\r\n\r\n`, 400],
      ['folded header', `CONNECT api.anthropic.com:443 HTTP/1.1\r\nProxy-Authorization: Basic ${auth}\r\n x\r\n\r\n`, 400],
      ['duplicate credential', connectHead('api.anthropic.com:443', auth, `Proxy-Authorization: Basic ${auth}\r\n`), 400],
      ['non-ascii', Buffer.concat([Buffer.from(connectHead('api.anthropic.com:443', auth, 'X: ')), Buffer.from([0xff, 0x0d, 0x0a, 0x0d, 0x0a])]), 400],
      ['too many headers', connectHead('api.anthropic.com:443', auth, 'X-A: 1\r\n'.repeat(40)), 431],
      ['oversized head', connectHead('api.anthropic.com:443', auth, `X-Pad: ${'a'.repeat(9000)}\r\n`), 431],
    ];
    for (const [name, payload, status] of cases) {
      const result = await raw(broker.port, payload);
      expect(result.text.startsWith(`HTTP/1.1 ${status} `), name).toBe(true);
      if (status === 407) expect(result.text).toContain('Proxy-Authenticate: Basic');
      // A refusal names no allowlist entry, credential or request content.
      expect(result.text).not.toMatch(/anthropic|claude|sb:/);
      result.socket.destroy();
    }
    expect(calls).toEqual([]);
    expect(broker.stats().rejected).toBe(cases.length);
  });

  it('drops a client that never finishes its head and refuses a head that exceeds the byte bound without a blank line', async () => {
    const { broker, calls } = await brokerWithEcho({ headerTimeoutMs: 100 });
    const slow = await raw(broker.port, 'CONNECT api.anthropic.com:443 HTTP/1.1\r\n', undefined, 2_000);
    expect(slow.closed).toBe(true);
    expect(slow.text).toBe('');
    const big = await raw(broker.port, 'CONNECT ' + 'a'.repeat(10_000));
    expect(big.text.startsWith('HTTP/1.1 431 ')).toBe(true);
    expect(calls).toEqual([]);
  });

  it('caps concurrent clients', async () => {
    const { broker } = await brokerWithEcho({ maxConnections: 2 });
    const held = await Promise.all([0, 1].map(() => new Promise<Socket>(r => { const s = connect(broker.port, '127.0.0.1', () => r(s)); })));
    await new Promise(r => setTimeout(r, 50));
    const third = await raw(broker.port, '');
    expect(third.text.startsWith('HTTP/1.1 503 ')).toBe(true);
    held.forEach(s => s.destroy());
  });

  it('answers 502 when the upstream cannot be opened', async () => {
    const broker = await startInferenceBroker({
      connector: () => { const s = connect(1, '127.0.0.1'); return s; },
    });
    cleanups.push(() => broker.close());
    const result = await raw(broker.port, connectHead('api.anthropic.com:443', credentialsOf(broker)));
    expect(result.text.startsWith('HTTP/1.1 502 ')).toBe(true);
  });

  it('closes every tunnel and the listener on close() and on abort', async () => {
    const { broker, upstreams } = await brokerWithEcho();
    const open = await raw(broker.port, connectHead('api.anthropic.com:443', credentialsOf(broker)), /\r\n\r\n/);
    expect(open.text.startsWith('HTTP/1.1 200 ')).toBe(true);
    const clientClosed = new Promise(r => open.socket.once('close', r));
    await broker.close();
    await clientClosed;
    expect(upstreams.every(s => s.destroyed)).toBe(true);
    expect(broker.stats().open).toBe(0);
    await expect(refused(broker.port)).resolves.toBe(true);
    await broker.close();

    const controller = new AbortController();
    const second = await startInferenceBroker({ connector: () => connect(1, '127.0.0.1'), signal: controller.signal });
    controller.abort();
    await new Promise(r => setTimeout(r, 50));
    await expect(refused(second.port)).resolves.toBe(true);
  });
});

function refused(port: number): Promise<boolean> {
  return new Promise(resolve => {
    const s = connect(port, '127.0.0.1');
    s.once('connect', () => { s.destroy(); resolve(false); });
    s.once('error', () => resolve(true));
  });
}

describe('outer sandbox network rules', () => {
  it('keeps sandboxed-offline exactly as before: deny all network, allow nothing back', () => {
    const profile = buildSeatbeltProfile({ workspace: '/tmp/sb-x/ws', isolation: 'sandboxed-offline', deniedPaths: ['/tmp/sb-x/secret'] });
    expect(profile).toContain('(deny network*)');
    expect(profile).not.toMatch(/allow network/);
    // A broker port given to an offline profile is ignored.
    expect(buildSeatbeltProfile({ workspace: '/tmp/sb-x/ws', isolation: 'sandboxed-offline', deniedPaths: ['/tmp/sb-x/secret'], brokerPort: 50000 })).toBe(profile);
  });

  it('allows only the broker loopback port in sandboxed-inference and needs a real port', () => {
    const profile = buildSeatbeltProfile({ workspace: '/tmp/sb-x/ws', isolation: 'sandboxed-inference', deniedPaths: [], brokerPort: 50123 });
    expect(profile).toMatch(/\(deny network\*\)\n\(allow network-outbound \(remote ip "localhost:50123"\)\)\n$/);
    expect(profile.match(/allow network/g)).toHaveLength(1);
    expect(profile).toContain('(deny file-write*)');
    for (const port of [undefined, 0, 80, 70000, 1.5, '50123']) {
      expect(() => buildSeatbeltProfile({ workspace: '/tmp/w', isolation: 'sandboxed-inference', deniedPaths: [], brokerPort: port as number })).toThrow(/broker loopback port/);
    }
  });

  it('fails closed on Linux for sandboxed-inference and leaves Linux offline unchanged', () => {
    expect(() => buildSandboxCommand('/bin/true', [], { workspace: '/tmp/w', isolation: 'sandboxed-inference', platform: 'linux', brokerPort: 50000 }))
      .toThrow(/not supported on linux/);
    expect(buildSandboxCommand('/bin/true', [], { workspace: '/tmp/w', isolation: 'sandboxed-offline', platform: 'linux' }).args).toContain('--unshare-net');
  });
});

// A real child under sandbox-exec: Node connects to the broker, to another loopback listener and to a documentation
// address (RFC 5737). The broker forwards to the local echo server only; nothing leaves the machine.
const PROBE = `
const net = require('node:net');
const dns = require('node:dns');
const [brokerPort, otherPort, auth] = [Number(process.argv[1]), Number(process.argv[2]), process.argv[3]];
function attempt(host, port, payload) {
  return new Promise(resolve => {
    const s = net.connect(port, host);
    let data = '';
    const t = setTimeout(() => { s.destroy(); resolve({ ok: false, code: 'TIMEOUT', data }); }, 3000);
    s.on('connect', () => { if (payload) s.write(payload); else { clearTimeout(t); s.destroy(); resolve({ ok: true }); } });
    s.on('data', d => { data += d; if (data.includes('pong')) { clearTimeout(t); s.destroy(); resolve({ ok: true, data }); } });
    s.on('error', e => { clearTimeout(t); resolve({ ok: false, code: e.code, data }); });
  });
}
(async () => {
  const out = {};
  out.broker = await attempt('127.0.0.1', brokerPort, 'CONNECT api.anthropic.com:443 HTTP/1.1\\r\\nProxy-Authorization: Basic ' + auth + '\\r\\n\\r\\npong');
  out.other = await attempt('127.0.0.1', otherPort);
  out.direct = await attempt('192.0.2.1', 443);
  out.dns = await new Promise(r => dns.lookup('example.com', e => r(e ? e.code : 'resolved')));
  process.stdout.write(JSON.stringify(out));
})();
`;

function runProbe(isolation: 'sandboxed-offline' | 'sandboxed-inference', brokerPort: number, otherPort: number, auth: string, workspace: string) {
  return new Promise<Record<string, { ok: boolean; code?: string; data?: string } | string>>((resolve, reject) => {
    const { child } = spawnSandboxed(process.execPath, ['-e', PROBE, String(brokerPort), String(otherPort), auth], {
      workspace, isolation, brokerPort, cwd: workspace, env: { PATH: '/usr/bin:/bin', HOME: workspace },
    });
    let out = '';
    let err = '';
    child.stdout!.on('data', d => { out += d; });
    child.stderr!.on('data', d => { err += d; });
    child.on('error', reject);
    child.on('close', code => {
      try { resolve(JSON.parse(out)); } catch { reject(new Error(`probe exit ${code}: ${err}`)); }
    });
  });
}

describe.skipIf(process.platform !== 'darwin' || !isSandboxAvailable('darwin'))('real macOS sandbox child', () => {
  it('reaches only the broker port in sandboxed-inference, and nothing in sandboxed-offline', async () => {
    // A process already inside a Seatbelt sandbox may not apply another profile; say so instead of a confusing exit 71.
    expect(spawnSync('/usr/bin/sandbox-exec', ['-p', '(version 1)(allow default)', '/usr/bin/true']).status,
      'sandbox-exec cannot apply a profile in this process (it is already inside a sandbox)').toBe(0);
    const workspace = realpathSync(mkdtempSync(join(tmpdir(), 'inference-sandbox-')));
    cleanups.push(() => rmSync(workspace, { recursive: true, force: true }));
    const { broker, calls } = await brokerWithEcho();
    const other = await echoServer();
    const auth = credentialsOf(broker);

    const inference = await runProbe('sandboxed-inference', broker.port, other.port, auth, workspace);
    expect(inference.broker).toMatchObject({ ok: true });
    expect((inference.broker as { data: string }).data).toMatch(/^HTTP\/1\.1 200 [^]*pong$/);
    expect(inference.other).toMatchObject({ ok: false, code: expect.stringMatching(/^(EPERM|EACCES)$/) });
    expect(inference.direct).toMatchObject({ ok: false, code: expect.stringMatching(/^(EPERM|EACCES)$/) });
    expect(inference.dns).not.toBe('resolved');
    expect(calls).toEqual([['api.anthropic.com', 443]]);

    const offline = await runProbe('sandboxed-offline', broker.port, other.port, auth, workspace);
    expect(offline.broker).toMatchObject({ ok: false, code: expect.stringMatching(/^(EPERM|EACCES)$/) });
    expect(offline.other).toMatchObject({ ok: false, code: expect.stringMatching(/^(EPERM|EACCES)$/) });
    expect(offline.direct).toMatchObject({ ok: false, code: expect.stringMatching(/^(EPERM|EACCES)$/) });
    expect(calls).toHaveLength(1);
  });
});
