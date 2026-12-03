import { constants, closeSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { machineDefinition } from '@secondbrain/contracts/hosts';
import { z } from 'zod';
import { workerOrigin } from './worker.js';

const identity = z.strictObject({
  machine: machineDefinition.shape.id, token: z.string().min(1).max(4096),
});
const enrollment = identity.extend({ origin: z.string() });
export const workerLabel = 'org.secondbrain.host-worker';
export const unit = 'secondbrain-host-worker.service';

export const stateDirectory = (home: string) => join(home, '.config', 'secondbrain', 'host-worker');

function privateDirectory(home: string, create: boolean): string {
  const dir = stateDirectory(home);
  if (create) mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = lstatSync(dir);
  if (!stat.isDirectory() || (stat.mode & 0o077) || stat.uid !== process.getuid?.()) {
    throw new Error('Host enrollment directory requires private owner permissions (0700)');
  }
  return dir;
}

export async function enrollWorker(home: string, origin: string, code: string, send: typeof fetch = fetch) {
  const server = workerOrigin(origin);
  if (!code || code.length > 256) throw new Error('Expected one enrollment code on stdin');
  const file = join(privateDirectory(home, true), 'enrollment.json');
  // Reserve before consuming a one-use code. Only this process may write the new identity.
  const fd = openSync(file, 'wx', 0o600);
  try {
    const response = await send(new URL('/api/host-pilot/enroll', server), {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(30_000),
      headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code }),
    });
    if (!response.ok) throw new Error('Enrollment returned HTTP ' + response.status);
    const result = identity.safeParse(await response.json().catch(() => null));
    if (!result.success) throw new Error('Invalid enrollment response');
    writeFileSync(fd, JSON.stringify({ ...result.data, origin: server.origin }) + '\n');
    fsyncSync(fd);
    return result.data.machine;
  } catch (error) {
    unlinkSync(file);
    throw error;
  } finally { closeSync(fd); }
}

const pairStartResponse = z.strictObject({
  deviceCode: z.string().min(1).max(256), userCode: z.string().min(4).max(32),
  expiresIn: z.number().int().positive().max(3600), interval: z.number().int().min(1).max(60),
});
const pairPollResponse = z.union([z.strictObject({ status: z.literal('pending') }), identity.extend({ status: z.literal('approved') })]);

/**
 * Device-code pairing: show a short code, wait while the signed-in owner approves it in the browser, then keep the
 * credential the same way enrollWorker does. No cookie or one-use code is ever typed or pasted.
 */
export async function pairWorker(
  home: string, origin: string, machine: string,
  show: (info: { userCode: string; approveUrl: string; expiresIn: number }) => void,
  send: typeof fetch = fetch, sleep: (ms: number) => Promise<void> = ms => new Promise(done => setTimeout(done, ms)),
) {
  const server = workerOrigin(origin);
  machineDefinition.shape.id.parse(machine);
  const file = join(privateDirectory(home, true), 'enrollment.json');
  const fd = openSync(file, 'wx', 0o600);
  const post = (path: string, body: unknown) => send(new URL('/api/host-pilot/' + path, server), {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(30_000),
    headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  try {
    const started = await post('pair/start', { machine });
    if (!started.ok) throw new Error('Pairing returned HTTP ' + started.status);
    const grant = pairStartResponse.safeParse(await started.json().catch(() => null));
    if (!grant.success) throw new Error('Invalid pairing response');
    const approveUrl = new URL('/pair', server);
    approveUrl.searchParams.set('code', grant.data.userCode);
    show({ userCode: grant.data.userCode, approveUrl: approveUrl.href, expiresIn: grant.data.expiresIn });
    const deadline = Date.now() + grant.data.expiresIn * 1000;
    while (Date.now() < deadline) {
      await sleep(grant.data.interval * 1000);
      const polled = await post('pair/poll', { deviceCode: grant.data.deviceCode });
      if (polled.status === 410) throw new Error('Pairing code expired. Run pair again.');
      if (!polled.ok) throw new Error('Pairing returned HTTP ' + polled.status);
      const result = pairPollResponse.safeParse(await polled.json().catch(() => null));
      if (!result.success) throw new Error('Invalid pairing response');
      if (result.data.status === 'pending') continue;
      const { status: _status, ...credential } = result.data;
      writeFileSync(fd, JSON.stringify({ ...credential, origin: server.origin }) + '\n');
      fsyncSync(fd);
      return credential.machine;
    }
    throw new Error('Pairing code expired. Run pair again.');
  } catch (error) {
    unlinkSync(file);
    throw error;
  } finally { closeSync(fd); }
}

export function readEnrollment(home: string) {
  const file = join(privateDirectory(home, false), 'enrollment.json');
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) || stat.size > 8192) {
      throw new Error('Host enrollment file requires private owner permissions (0600)');
    }
    let record: unknown;
    try { record = JSON.parse(readFileSync(fd, 'utf8')); }
    catch { throw new Error('Invalid local host enrollment'); }
    const parsed = enrollment.safeParse(record);
    if (!parsed.success) throw new Error('Invalid local host enrollment');
    workerOrigin(parsed.data.origin);
    return parsed.data;
  } finally { closeSync(fd); }
}

function xml(value: string) {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}
function systemdArg(value: string) {
  return '"' + value.replaceAll('\\', '\\\\').replaceAll('"', '\\"').replaceAll('%', '%%').replaceAll('$', '$$') + '"';
}
/** Variables the worker needs under launchd/systemd, which start with a bare environment. Captured when `host install` runs. */
export const SERVICE_ENV_KEYS = ['PATH', 'SECONDBRAIN_HOST_CODING_VAULT', 'SECONDBRAIN_HOST_CODEX', 'SECONDBRAIN_HOST_CLAUDE'] as const;

export function serviceDefinition(platform: string, home: string, node: string, entry: string, env: Record<string, string | undefined> = {}) {
  const vars = SERVICE_ENV_KEYS.flatMap(key => {
    const value = env[key];
    if (!value) return [];
    if (/[\x00-\x1f\x7f]/.test(value)) throw new Error('Expected ' + key + ' without control characters');
    return [[key, value] as const];
  });
  for (const path of [home, node, entry]) {
    if (!path.startsWith('/') || /[\x00-\x1f\x7f]/.test(path)) throw new Error('Expected an absolute service path without control characters');
  }
  const args = [node, entry, '--enrolled'];
  if (platform === 'darwin') {
    const log = xml(join(stateDirectory(home), 'worker.log'));
    return {
      file: join(home, 'Library', 'LaunchAgents', workerLabel + '.plist'),
      contents: '<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0"><dict>\n' +
        '<key>Label</key><string>' + workerLabel + '</string>\n<key>ProgramArguments</key><array>' +
        args.map(arg => '<string>' + xml(arg) + '</string>').join('') + '</array>\n' +
        (vars.length ? '<key>EnvironmentVariables</key><dict>' + vars.map(([k, v]) => '<key>' + k + '</key><string>' + xml(v) + '</string>').join('') + '</dict>\n' : '') +
        '<key>RunAtLoad</key><true/>\n<key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>\n' +
        '<key>ThrottleInterval</key><integer>30</integer>\n<key>ExitTimeOut</key><integer>240</integer>\n' +
        '<key>StandardOutPath</key><string>' + log + '</string>\n' +
        '<key>StandardErrorPath</key><string>' + log + '</string>\n</dict></plist>\n',
    };
  }
  if (platform === 'linux') {
    return {
      file: join(home, '.config', 'systemd', 'user', unit),
      contents: '[Unit]\nDescription=Second Brain host worker\n\n[Service]\nExecStart=' +
        args.map(systemdArg).join(' ') + vars.map(([k, v]) => '\nEnvironment=' + systemdArg(k + '=' + v)).join('') + '\nRestart=on-failure\nRestartSec=30\nTimeoutStopSec=240\nUMask=0077\n' +
        '\n[Install]\nWantedBy=default.target\n',
    };
  }
  throw new Error('Host service installation requires macOS or Linux');
}
