import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const dock = fileURLToPath(new URL('../../../../addons/agent-dock/bin/agent-dock', import.meta.url));

type Ticket = { id: string; run: string; assignee: string; title: string; body: string | null;
  comments?: { id: number; author: string; body: string; created_at: string }[] };

// Pairing selects the worker. Agent Dock selects the local persona, runtime and model exactly as for a chat.
export async function runBoardTicket(origin: string, token: string, vault: string, signal: AbortSignal) {
  async function post(body: object) {
    const res = await fetch(new URL('/api/nodes/board', origin), {
      method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
      body: JSON.stringify(body), redirect: 'error', signal: AbortSignal.timeout(15000),
    });
    if (res.status === 404) return null;
    if (!res.ok) throw new Error('Board returned ' + res.status);
    return (await res.json() as { ticket: Ticket | null }).ticket;
  }
  const card = await post({}).catch(error => { console.error('Board poll failed', error.message); return null; });
  if (!card || signal.aborted) return false;
  const lease = { id: card.id, run: card.run };
  const env = { ...process.env };
  delete env.SECONDBRAIN_HOST_TOKEN;
  const child = spawn('python3', [dock, 'board-run'],
    { cwd: vault, env, detached: true, stdio: 'pipe' });
  let output = '';
  let prefix = '';
  let lost = false;
  const stop = () => {
    lost = true;
    if (child.pid && child.exitCode === null) {
      try { process.kill(-child.pid, 'SIGTERM'); } catch { /* already exited */ }
    }
  };
  signal.addEventListener('abort', stop, { once: true });
  const timer = setInterval(() => {
    void post(lease).then(active => { if (!active) stop(); }).catch(stop);
  }, 30000);
  child.stdout.setEncoding('utf8').on('data', chunk => {
    if (prefix.length < 128) prefix = (prefix + chunk).slice(0,128);
    output = (output + chunk).slice(-4000);
  });
  child.stderr.resume();
  child.stdin.on('error', () => {});
  child.stdin.end(JSON.stringify(card));
  const code = await new Promise<number | null>(resolve => {
    child.once('error', () => resolve(null));
    child.once('close', resolve);
  });
  clearInterval(timer);
  signal.removeEventListener('abort', stop);
  if (!lost) {
    const done = code === 0 && !!output.trim() && !/^BLOCKED/i.test(prefix.trim());
    const result = output.trim() || 'Agent Dock returned no response (exit ' + code + ')';
    await post({ ...lease, done, result });
  }
  return true;
}
