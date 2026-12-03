import { constants } from 'node:fs';
import { open, writeFile } from 'node:fs/promises';
import { agentSession, commandSession, parseCatalogArgs, parsePreflightArgs, resolveCliCredentials, runOwnerCommand, usage, validatedOrigin } from './hosts/owner-client.js';

async function main() {
  const args = process.argv.slice(2);
  if (!args.length || ['--help', '-h', 'help'].includes(args[0]!)) {
    console.log(usage);
    return;
  }
  if (args[0] === 'authorize') {
    const [,ticket,run,dest] = args;
    if (args.length !== 4 || !/^t_[0-9a-f]{6,32}$/.test(ticket!) || !/^[1-9][0-9]{0,17}$/.test(run!)) throw Error(usage);
    const board = new URL(process.env.BOARD_URL ?? '');
    if (board.username || board.password || board.search || board.hash || !['/','/api/board','/api/board/'].includes(board.pathname))
      throw Error('Expected the configured board origin');
    const origin = validatedOrigin(board.origin).origin;
    const token = process.env.BOARD_TOKEN;
    if (!token || !/^sbb_[A-Za-z0-9_-]{43}$/.test(token)) throw Error('Set BOARD_TOKEN to the agent board credential');
    const res = await fetch(origin+'/api/host-pilot/agent-grants',{
      method:'POST',redirect:'error',signal:AbortSignal.timeout(30_000),
      headers:{'content-type':'application/json', Authorization:'Bearer '+token},body:JSON.stringify({ticket,run}),
    });
    if (!res.ok) throw Error('Agent grant exchange returned HTTP '+res.status);
    const output = await res.json() as {token?:string};
    const credentials = agentSession.parse({origin,token:output.token});
    await writeFile(dest!,JSON.stringify(credentials),{flag:'wx',mode:0o600});
    console.log('Saved private command session.');
    return;
  }
  const path = process.env.SECONDBRAIN_HOST_SESSION_FILE ?? process.env.SECONDBRAIN_OWNER_SESSION_FILE;
  let session;
  if (path) {
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) || stat.size > 4096)
        throw new Error('Expected a private session file owned by the current user');
      session = commandSession.parse(JSON.parse(await file.readFile('utf8')));
    } finally { await file.close(); }
  } else {
    const resolved = resolveCliCredentials();
    if (!resolved) throw new Error('Set SECONDBRAIN_AGENT_TOKEN, pair this node (~/.secondbrain/node/node.json), or set SECONDBRAIN_HOST_SESSION_FILE');
    session = commandSession.parse({ origin: resolved.origin, token: resolved.token });
  }

  const result = await runOwnerCommand(args, session, async () => {
    const chunks: Buffer[] = [];
    let bytes = 0;
    for await (const chunk of process.stdin) {
      bytes += chunk.length;
      if (bytes > 4 * 65536) throw new Error('Inline text exceeds the pilot limit');
      chunks.push(chunk);
    }
    return Buffer.concat(chunks).toString('utf8');
  });

  if (args[0] === 'preflight' && !parsePreflightArgs(args).json) {
    const preflight = result as {
      ok: boolean;
      eligibleHosts?: string[];
      blockers?: Array<{ machine?: string; reason?: string } | string>;
    };
    if (preflight.ok) {
      const hosts = preflight.eligibleHosts?.length ? preflight.eligibleHosts.join(', ') : 'none';
      console.log(`OK — eligible hosts: ${hosts}`);
    } else {
      console.log('BLOCKED');
      for (const b of preflight.blockers ?? []) {
        if (typeof b === 'string') {
          console.log(`  - ${b}`);
        } else {
          const prefix = b.machine ? `[${b.machine}] ` : '';
          console.log(`  - ${prefix}${b.reason ?? JSON.stringify(b)}`);
        }
      }
      process.exitCode = 1;
    }
    return;
  }

  if (args[0] === 'catalog' && !parseCatalogArgs(args).json) {
    const catalog = result as {
      persona?: string;
      commands?: Array<{
        id: string;
        availability?: string;
        description?: string;
        hosts?: Array<{ id: string; online: boolean; freeSlots: number; slots: number }>;
      }>;
    };
    const cmds = catalog.commands ?? [];
    if (cmds.length === 0) {
      console.log(catalog.persona ? `No permitted commands for persona '${catalog.persona}'.` : 'No commands in catalog.');
      return;
    }
    for (const cmd of cmds) {
      const hostSummary = (cmd.hosts ?? [])
        .map(h => `${h.id}(${h.online ? `${h.freeSlots}/${h.slots} free` : 'offline'})`)
        .join(', ');
      console.log(`${cmd.id}\t${cmd.availability ?? 'unknown'}\t${hostSummary || 'no hosts'}${cmd.description ? `\t${cmd.description}` : ''}`);
    }
    return;
  }

  console.log(JSON.stringify(result, null, 2));
}

main().catch(error => {
  console.error(error instanceof SyntaxError ? 'Invalid owner session or response JSON' :
    error instanceof Error ? error.message : 'Host command failed');
  process.exitCode = 1;
});
