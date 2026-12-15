/**
 * The launcher's and deploy script's window into the feature manifests. Reads no config
 * and opens no database, so it runs anywhere the build exists:
 *
 *   list [--modules a,b] [--json]   every feature, on or off for that module list
 *   units --modules a,b             systemd unit stems to install (one per line)
 *   wrappers --modules a,b          PATH wrappers to install (one per line)
 *   agent-clis                      every wrapper with its client door, as bin/agent-clis.json
 *   help                            the `secondbrain <command>` lines for the launcher's help
 *   run <command> [args...]         run a feature's CLI entry in this process
 *   addon list [--json]            list add-ons configured for this vault
 *   addon <id> <verb> [args...]    dispatch an enabled add-on command
 *
 * `run` exits 64 for a command no manifest owns, so the launcher can tell "unknown command"
 * from the CLI's own failure.
 */
import { spawnSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import { agentClisJson, ALL_MANIFESTS, cliFor, commandsFor, unitsFor, wrapperScript, wrappersFor } from './features/registry.js';
import { moduleSet } from './modules.js';
import { catalogEntries, extensionSettings, externalAddonStatus, liveAddonStatus } from './addons/catalog.js';

const EX_USAGE = 64;

/** The module set for a deploy: the core five plus whatever `--modules` (or MODULES) lists. */
function modulesArg(argv: string[]): ReadonlySet<string> {
  const i = argv.indexOf('--modules');
  const raw = i >= 0 ? (argv[i + 1] ?? '') : (process.env.MODULES ?? '');
  return moduleSet(raw);
}

function list(argv: string[]): void {
  const modules = modulesArg(argv);
  if (argv.includes('--json')) {
    console.log(JSON.stringify(ALL_MANIFESTS.map((m) => ({ ...m, on: modules.has(m.name) })), null, 2));
    return;
  }
  for (const m of ALL_MANIFESTS) {
    const state = modules.has(m.name) ? 'on ' : 'off';
    const parts = [
      m.nav.length ? `page ${m.nav.map((n) => n.path).join(', ')}` : 'no page',
      m.cli.length ? `cli ${m.cli.map((c) => c.command).join(', ')}` : 'no cli',
      m.timers.length ? `timers ${m.timers.map((t) => t.unit.replace(/^secondbrain-/, '')).join(', ')}` : 'no timers',
    ];
    console.log(`${state}  ${m.name.padEnd(10)} ${m.core ? 'core ' : 'addon'}  ${parts.join('; ')}  (${m.docs})`);
  }
}

function help(): void {
  for (const c of commandsFor()) console.log(`secondbrain ${c.command.padEnd(14)} ${c.summary}`);
}

async function run(argv: string[]): Promise<void> {
  const [command, ...rest] = argv;
  const found = command ? cliFor(command) : undefined;
  if (!found) {
    console.error(command ? `secondbrain: no feature owns the command "${command}"` : 'secondbrain features run <command> [args...]');
    process.exit(EX_USAGE);
  }
  const entry = join(import.meta.dirname, found.cli.entry);
  // The entries read process.argv themselves (and some check argv[1] to decide whether they are the
  // main module), so hand them the argv they would see when run directly.
  process.argv = [process.argv[0] ?? 'node', entry, ...rest];
  await import(entry);
}

async function addon(argv: string[]): Promise<void> {
  const callerEnv = { ...process.env };
  const { config } = await import('./config.js');
  const addons = ALL_MANIFESTS.filter((manifest) => !manifest.core);
  const [id, verb, ...args] = argv;
  const builtins = addons.map(({ name, summary, cli, docs }) => ({
    id: name,
    summary,
    state: config.modules.has(name) ? 'enabled' : 'disabled',
    commands: cli.map(({ command }) => command),
    installed: true,
    docs,
  }));

  const entries = catalogEntries(config.appRoot);
  const configured = extensionSettings(config.vaultRoot);
  const external = externalAddonStatus(entries, configured.enabled);
  const catalog = [...builtins, ...external];

  if (id === 'list') {
    if (argv.includes('--live')) {
      try {
        const live = await liveAddonStatus(config.port);
        for (const item of external) {
          const status = live.get(item.id);
          if (status) Object.assign(item, status);
        }
      } catch {
        console.error('zovo: could not read add-on activation from the local server. Run zovo status, or omit --live.');
        process.exitCode = 1;
        return;
      }
    }
    if (argv.includes('--json')) {
      console.log(JSON.stringify(catalog, null, 2));
    } else {
      for (const item of catalog) {
        console.log(`${item.id.padEnd(12)} ${item.state.padEnd(8)} ${item.summary}`);
      }
    }
    return;
  }
  if (id === 'help') {
    console.log('\nEnabled add-ons:');
    const enabled = catalog.filter(({ state }) => state === 'enabled');
    if (!enabled.length) console.log('  None. Run zovo addon list to explore.');
    for (const item of enabled) {
      console.log(`  ${item.id}: ${item.commands.join(', ') || item.summary}`);
    }
    return;
  }

  const extension = addons.some(({ name }) => name === id) ? undefined : external.find((item) => item.id === id);
  if (extension) {
    if (extension.state !== 'enabled' || !verb || !extension.commands.includes(verb)) {
      console.error(`zovo: ${extension.reason ?? (extension.state === 'disabled'
        ? `"${id}" is disabled. Add it to the vault's addons setting and run zovo doctor, or run zovo help for core commands.`
        : `Unknown command "${verb ?? ''}" for "${id}". Available commands: ${extension.commands.join(', ')}.`)}`);
      process.exitCode = EX_USAGE;
      return;
    }
    const { addonCaller, bootExternalAddons } = await import('./addons/external.js');
    const { boardClient, HttpBoard } = await import('./features/board/cli.js');
    const { resolveCliCredentials } = await import('./hosts/owner-client.js');
    const db = await import('./db.js');
    const extensions = await bootExternalAddons({
      appRoot: config.appRoot, vaultRoot: config.vaultRoot, entries, only: id,
      logger: { info: console.error, warn: console.error },
    });
    try {
      const active = extensions.active.get(id!);
      const handler = active?.commands.get(verb);
      if (!active || !handler) {
        console.error(`zovo: ${extensions.statuses.find((status) => status.id === id)?.reason ?? 'Add-on command is unavailable'}`);
        process.exitCode = 1;
        return;
      }
      const caller = addonCaller(active.manifest, async () => {
        // An explicit attempt token must never fall back to database or owner's configured board credentials.
        let client = null;
        if (process.env.SECONDBRAIN_AGENT_TOKEN !== undefined) {
          try {
            const creds = process.env.SECONDBRAIN_AGENT_TOKEN.trim() ? resolveCliCredentials() : null;
            if (creds?.kind === 'agent') client = new HttpBoard(creds.origin, creds.token);
          } catch {
            // The credential error below deliberately avoids exposing any supplied token or config.
          }
          if (!client) throw new (await import('./routes/http.js')).HttpError(401,
            'A valid agent token and its server origin are required to read the board.');
        }
        return (await (client ?? boardClient()).list({})).map(({ id: cardId, title, status }) => ({ id: cardId, title, status }));
      });
      const separator = args.indexOf('--');
      const result = await handler(args.filter((arg, index) =>
        arg !== '--json' || (separator >= 0 && index > separator)), caller);
      console.log(JSON.stringify(result, null, 2));
    } catch (error) {
      if (error instanceof Error && ['OrgError', 'HttpError', 'BoardError'].includes(error.constructor.name)) {
        console.error(`zovo: ${error.message}`);
      } else console.error('zovo: add-on command failed. Check its configuration and activation logs.');
      process.exitCode = 1;
    } finally {
      await extensions.close();
      await db.pool.end();
    }
    return;
  }

  const manifest = addons.find(({ name }) => name === id);
  if (!manifest || !config.modules.has(manifest.name)) {
    const detail = manifest
      ? `"${id}" is disabled. Add it to the vault's addons setting and run zovo doctor, or run zovo help for core commands.`
      : `Unknown add-on "${id ?? ''}". Run zovo addon list to see available add-ons.`;
    console.error(`zovo: ${detail}`);
    process.exitCode = EX_USAGE;
    return;
  }
  const cli = manifest.cli.find(({ command }) => command === verb);
  if (!cli) {
    const commands = manifest.cli.map(({ command }) => command).join(', ');
    console.error(commands
      ? `zovo: unknown command "${verb ?? ''}" for "${id}". Available commands: ${commands}.`
      : `zovo: "${id}" exposes no CLI commands. See ${manifest.docs}.`);
    process.exitCode = EX_USAGE;
    return;
  }

  // Use the legacy launcher too: some entries have launcher-level guards and setup.
  const launcher = resolve(import.meta.dirname, '../../bin/secondbrain');
  const child = spawnSync(launcher, [cli.command, ...args], { stdio: 'inherit', env: callerEnv });
  if (child.error) {
    console.error(`zovo: could not start add-on command: ${child.error.message}`);
    process.exitCode = 1;
  } else if (child.signal) {
    process.kill(process.pid, child.signal);
  } else {
    process.exitCode = child.status ?? 1;
  }
}

const [sub = 'list', ...argv] = process.argv.slice(2);
switch (sub) {
  case 'list':
    list(argv);
    break;
  case 'units':
    for (const u of unitsFor(modulesArg(argv))) console.log(u);
    break;
  case 'wrappers':
    for (const w of wrappersFor(modulesArg(argv))) console.log(w);
    break;
  case 'wrapper': {
    // The script deploy.sh writes to the app user's PATH, generated from the table.
    const name = argv.find((a) => !a.startsWith('--'));
    const script = name ? wrapperScript(name) : undefined;
    if (!script) {
      console.error(`secondbrain features wrapper <name>: no command owns the wrapper "${name ?? ''}"`);
      process.exit(EX_USAGE);
    }
    process.stdout.write(script);
    break;
  }
  case 'agent-clis':
    // bin/agent-clis.json: what `secondbrain-vault clis install` puts on a client machine's PATH.
    process.stdout.write(agentClisJson());
    break;
  case 'help':
    help();
    break;
  case 'addon':
    await addon(argv);
    break;
  case 'run':
    await run(argv);
    break;
  default:
    console.error(`secondbrain features: unknown subcommand "${sub}" (list | units | wrappers | agent-clis | help | run)`);
    process.exit(EX_USAGE);
}
