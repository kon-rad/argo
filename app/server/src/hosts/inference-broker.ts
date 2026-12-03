import { randomBytes, timingSafeEqual } from 'node:crypto';
import { connect as netConnect, createServer, type Server, type Socket } from 'node:net';

/**
 * Provider-only inference broker for `sandboxed-inference` coding runs.
 *
 * The trusted coordinator starts one broker per launch. It is an HTTP CONNECT proxy bound to 127.0.0.1 on a random
 * port, guarded by a per-launch random credential, that opens a raw TCP tunnel to exactly one of a fixed list of
 * provider endpoints. It never forwards plain HTTP, never terminates TLS and never sees request content: TLS stays
 * end to end between the native CLI and the provider.
 *
 * The allowlist is a constant. It is not read from the registry, the contract or the environment, so a profile can
 * select the broker but cannot widen it. Each entry needs evidence that the native CLI cannot finish without it:
 * - `api.anthropic.com:443`: the Messages API, the model transport itself.
 * - `claude.ai:443`: subscription (OAuth) account endpoints the CLI calls for a logged-in Claude account.
 *
 * Nothing here logs. Callers get counters only: no authority, header, credential or payload text.
 */
export const PROVIDER_ALLOWLIST: readonly string[] = Object.freeze(['api.anthropic.com:443', 'claude.ai:443']);

/** Opens the upstream TCP connection. Production uses `net.connect`; unit fixtures inject an offline stand-in. */
export type BrokerConnector = (host: string, port: number) => Socket;

export interface InferenceBrokerOptions {
  /** Offline unit fixtures only. Receives an authority already matched against the fixed allowlist. */
  connector?: BrokerConnector;
  /** Time allowed for a client to send the complete CONNECT head (default 10 s). */
  headerTimeoutMs?: number;
  /** Time allowed to open the upstream connection (default 15 s). */
  connectTimeoutMs?: number;
  /** A tunnel with no traffic in either direction for this long is closed (default 10 min). */
  idleTimeoutMs?: number;
  /** Maximum bytes of request line plus headers (default 8 KiB). */
  maxHeaderBytes?: number;
  /** Maximum concurrent client sockets (default 32). */
  maxConnections?: number;
  /** Closes the broker and every socket when aborted. */
  signal?: AbortSignal;
}

export interface BrokerStats {
  tunnels: number;
  rejected: number;
  open: number;
}

export interface InferenceBroker {
  readonly host: '127.0.0.1';
  readonly port: number;
  /** `http://<user>:<secret>@127.0.0.1:<port>`. Give it only to the native runtime's proxy variables; never log it. */
  readonly proxyUrl: string;
  stats(): BrokerStats;
  /** Destroys every client and upstream socket and closes the listener. Idempotent. */
  close(): Promise<void>;
}

const PROXY_USER = 'sb';
const MAX_HEADERS = 32;
const REQUEST_LINE = /^CONNECT ([^\s]{1,300}) HTTP\/1\.[01]$/;
const HEADER_LINE = /^([!#$%&'*+.^_`|~0-9A-Za-z-]{1,64}):[ \t]*([^\r\n]*?)[ \t]*$/;
// Lower-case DNS name with at least one dot, then an explicit decimal port. IP literals, brackets, userinfo,
// trailing dots, wildcards and suffixes are not names this pattern can carry, and the allowlist check is exact.
const AUTHORITY = /^([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+):([1-9][0-9]{0,4})$/;

/** Parses a CONNECT authority and returns it only when it is exactly an allowlisted provider endpoint. */
export function allowedAuthority(raw: string): { host: string; port: number } | null {
  const match = AUTHORITY.exec(raw);
  if (!match) return null;
  const host = match[1]!;
  const port = Number(match[2]);
  if (port > 65535) return null;
  if (!PROVIDER_ALLOWLIST.includes(`${host}:${port}`)) return null;
  return { host, port };
}

type ParsedHead =
  | { ok: true; host: string; port: number; rest: Buffer }
  | { ok: false; status: 400 | 403 | 405 | 407 | 431; rest?: undefined };

function credentialMatches(header: string | undefined, expected: Buffer): boolean {
  if (!header) return false;
  const match = /^Basic ([A-Za-z0-9+/]{1,512}={0,2})$/.exec(header);
  if (!match) return false;
  const given = Buffer.from(match[1]!, 'base64');
  // Compare fixed-length digests of equal size so length does not short-circuit the comparison.
  const a = Buffer.alloc(256);
  const b = Buffer.alloc(256);
  given.copy(a, 0, 0, 256);
  expected.copy(b, 0, 0, 256);
  return timingSafeEqual(a, b) && given.length === expected.length;
}

/** Validates one complete request head (bytes before the blank line). Exported for unit tests. */
export function parseConnectHead(head: string, expectedCredential: Buffer): ParsedHead {
  const lines = head.split('\r\n');
  const requestLine = lines.shift() ?? '';
  if (/^[A-Z]+ /.test(requestLine) && !requestLine.startsWith('CONNECT ')) return { ok: false, status: 405 };
  const request = REQUEST_LINE.exec(requestLine);
  if (!request) return { ok: false, status: 400 };
  if (lines.length > MAX_HEADERS) return { ok: false, status: 431 };
  let auth: string | undefined;
  for (const line of lines) {
    const header = HEADER_LINE.exec(line);
    if (!header) return { ok: false, status: 400 };
    if (header[1]!.toLowerCase() === 'proxy-authorization') {
      if (auth !== undefined) return { ok: false, status: 400 };
      auth = header[2];
    }
  }
  if (!credentialMatches(auth, expectedCredential)) return { ok: false, status: 407 };
  const target = allowedAuthority(request[1]!);
  if (!target) return { ok: false, status: 403 };
  return { ok: true, ...target, rest: Buffer.alloc(0) };
}

const REASONS: Record<number, string> = {
  400: 'Bad Request', 403: 'Forbidden', 405: 'Method Not Allowed', 407: 'Proxy Authentication Required',
  431: 'Request Header Fields Too Large', 502: 'Bad Gateway', 503: 'Service Unavailable', 504: 'Gateway Timeout',
};

function refuse(socket: Socket, status: number): void {
  const extra = status === 407 ? 'Proxy-Authenticate: Basic realm="inference"\r\n' : '';
  if (!socket.destroyed && socket.writable) {
    socket.end(`HTTP/1.1 ${status} ${REASONS[status] ?? 'Error'}\r\n${extra}Connection: close\r\nContent-Length: 0\r\n\r\n`);
  }
  // Do not wait for the peer: a slow or hostile client cannot hold the socket open after refusal.
  setTimeout(() => socket.destroy(), 1_000).unref();
}

/**
 * Starts a broker on 127.0.0.1 with a random port and a fresh 256-bit credential. Resolves once listening.
 */
export async function startInferenceBroker(options: InferenceBrokerOptions = {}): Promise<InferenceBroker> {
  const connector = options.connector ?? ((host: string, port: number) => netConnect({ host, port }));
  const headerTimeoutMs = options.headerTimeoutMs ?? 10_000;
  const connectTimeoutMs = options.connectTimeoutMs ?? 15_000;
  const idleTimeoutMs = options.idleTimeoutMs ?? 10 * 60_000;
  const maxHeaderBytes = options.maxHeaderBytes ?? 8 * 1024;
  const maxConnections = options.maxConnections ?? 32;

  const secret = randomBytes(32).toString('hex');
  const credential = Buffer.from(`${PROXY_USER}:${secret}`);
  const sockets = new Set<Socket>();
  const clients = new Set<Socket>();
  const stats = { tunnels: 0, rejected: 0 };
  let closing: Promise<void> | null = null;

  const track = (socket: Socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
    // Errors end the socket; they carry no information worth keeping and must not crash the coordinator.
    socket.on('error', () => socket.destroy());
  };

  const server: Server = createServer({ pauseOnConnect: false, noDelay: true }, client => {
    track(client);
    clients.add(client);
    client.once('close', () => clients.delete(client));
    if (closing || clients.size > maxConnections) {
      stats.rejected += 1;
      refuse(client, 503);
      return;
    }
    let buffered = Buffer.alloc(0);
    let decided = false;
    const headerTimer = setTimeout(() => {
      if (decided) return;
      decided = true;
      stats.rejected += 1;
      client.destroy();
    }, headerTimeoutMs);
    headerTimer.unref();

    const onData = (chunk: Buffer) => {
      if (decided) return;
      buffered = Buffer.concat([buffered, chunk]);
      const end = buffered.indexOf('\r\n\r\n');
      if (end < 0) {
        if (buffered.length > maxHeaderBytes) {
          decided = true;
          clearTimeout(headerTimer);
          client.off('data', onData);
          stats.rejected += 1;
          refuse(client, 431);
        }
        return;
      }
      decided = true;
      clearTimeout(headerTimer);
      client.off('data', onData);
      client.pause();
      if (end > maxHeaderBytes) {
        stats.rejected += 1;
        return refuse(client, 431);
      }
      const head = buffered.subarray(0, end);
      // Reject bare LF, NUL and other control bytes outright rather than guessing at line structure.
      if (head.some(byte => (byte < 0x20 && byte !== 0x0d && byte !== 0x0a && byte !== 0x09) || byte === 0x7f || byte > 0x7e)) {
        stats.rejected += 1;
        return refuse(client, 400);
      }
      const text = head.toString('latin1');
      if (/\r(?!\n)|(?<!\r)\n/.test(text)) {
        stats.rejected += 1;
        return refuse(client, 400);
      }
      const parsed = parseConnectHead(text, credential);
      if (!parsed.ok) {
        stats.rejected += 1;
        return refuse(client, parsed.status);
      }
      const early = buffered.subarray(end + 4);
      openTunnel(client, parsed.host, parsed.port, early);
    };
    client.on('data', onData);
  });

  function openTunnel(client: Socket, host: string, port: number, early: Buffer): void {
    let upstream: Socket;
    try {
      upstream = connector(host, port);
    } catch {
      stats.rejected += 1;
      return refuse(client, 502);
    }
    track(upstream);
    let established = false;
    const connectTimer = setTimeout(() => {
      if (established) return;
      stats.rejected += 1;
      upstream.destroy();
      refuse(client, 504);
    }, connectTimeoutMs);
    connectTimer.unref();
    upstream.once('error', () => {
      clearTimeout(connectTimer);
      if (!established) {
        stats.rejected += 1;
        refuse(client, 502);
      } else {
        client.destroy();
      }
    });
    upstream.once('connect', () => {
      clearTimeout(connectTimer);
      if (closing || client.destroyed) {
        upstream.destroy();
        return;
      }
      established = true;
      stats.tunnels += 1;
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (early.length) upstream.write(early);
      for (const socket of [client, upstream]) {
        socket.setTimeout(idleTimeoutMs, () => {
          client.destroy();
          upstream.destroy();
        });
      }
      client.on('close', () => upstream.destroy());
      upstream.on('close', () => client.destroy());
      client.pipe(upstream);
      upstream.pipe(client);
      client.resume();
    });
  }

  server.on('error', () => undefined);
  server.maxConnections = maxConnections + 1;

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen({ host: '127.0.0.1', port: 0, exclusive: true }, () => {
      server.off('error', reject);
      resolve();
    });
  });
  const address = server.address();
  if (!address || typeof address === 'string' || address.address !== '127.0.0.1') {
    server.close();
    throw new Error('Inference broker failed to bind to loopback');
  }
  const port = address.port;

  const close = (): Promise<void> => {
    if (closing) return closing;
    closing = new Promise<void>(resolve => {
      server.close(() => resolve());
      for (const socket of sockets) socket.destroy();
      sockets.clear();
    });
    options.signal?.removeEventListener('abort', onAbort);
    return closing;
  };
  const onAbort = () => { void close(); };
  if (options.signal?.aborted) {
    await close();
    throw new Error('Inference broker aborted before start');
  }
  options.signal?.addEventListener('abort', onAbort, { once: true });

  return {
    host: '127.0.0.1',
    port,
    proxyUrl: `http://${PROXY_USER}:${secret}@127.0.0.1:${port}`,
    stats: () => ({ ...stats, open: sockets.size }),
    close,
  };
}
