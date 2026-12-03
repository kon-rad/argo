import { linkSync, lstatSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import yaml from 'js-yaml';
import { commandDefinition, machineDefinition } from '@secondbrain/contracts/hosts';

export const usage = [
  'secondbrain host-config setup <machine-id> <command-id> [<agent-name>]',
  'secondbrain host-config machine <id>',
  'secondbrain host-config command <id> --handler word-count',
].join('\n');

function ensureDirectory(parent: string, name: string) {
  const path = join(parent, name);
  try {
    mkdirSync(path, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
  if (!lstatSync(path).isDirectory()) throw new Error('Expected a regular directory: ' + path);
  return path;
}

function publish(dir: string, id: string, data: unknown): string {
  const target = join(dir, id + '.yaml');
  // Publish a complete file with exclusive creation, including for concurrent callers.
  const staging = mkdtempSync(join(dir, '.scaffold-'));
  try {
    const source = join(staging, 'definition');
    writeFileSync(source, yaml.safeDump(data), { mode: 0o600 });
    try {
      linkSync(source, target);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new Error('Definition already exists: ' + target);
      throw error;
    }
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
  return target;
}

function configDirectories(vaultRoot: string) {
  const config = ['.agents', 'org', 'config'].reduce(ensureDirectory, vaultRoot);
  if (lstatSync(join(config, 'machines.yaml'), { throwIfNoEntry: false })) {
    throw new Error('Migrate the legacy machines.yaml roster before scaffolding host definitions.');
  }
  return { config, machines: ensureDirectory(config, 'machines'), commands: ensureDirectory(config, 'commands') };
}

export function scaffoldHostDefinition(vaultRoot: string, args: string[]): string {
  const [kind, id, flag, handler] = args;
  const machine = kind === 'machine' && args.length === 2;
  const command = kind === 'command' && args.length === 4 && flag === '--handler';
  if (!machine && !command) throw new Error(usage);
  const definition = machine
    ? machineDefinition.safeParse({ id, enabled: false, slots: 1, commands: [] })
    : commandDefinition.safeParse({ id, handler });
  if (!definition.success) throw new Error('Invalid ID or unsupported command handler.\n' + usage);
  const dirs = configDirectories(vaultRoot);
  return publish(machine ? dirs.machines : dirs.commands, definition.data.id, definition.data);
}

/**
 * Repeatable first-host setup: creates the sample command and an enabled machine that offers it, and keeps
 * any definition that already exists, byte for byte. It never edits an agent roster file; it reports the one
 * line the owner adds to grant an agent the command.
 */
export function setupHost(vaultRoot: string, args: string[]): string[] {
  if (args.length < 2 || args.length > 3) throw new Error(usage);
  const [machineId, commandId, agent] = args;
  const command = commandDefinition.safeParse({ id: commandId, handler: 'word-count' });
  const machine = machineDefinition.safeParse({ id: machineId, enabled: true, slots: 1, commands: [commandId] });
  const owner = agent === undefined ? null : commandDefinition.shape.id.safeParse(agent);
  if (!command.success || !machine.success || (owner && !owner.success)) throw new Error('Invalid ID.\n' + usage);
  const dirs = configDirectories(vaultRoot);
  const lines: string[] = [];
  for (const [label, dir, data] of [['command', dirs.commands, command.data], ['machine', dirs.machines, machine.data]] as const) {
    if (lstatSync(join(dir, data.id + '.yaml'), { throwIfNoEntry: false })) {
      lines.push(`kept ${label} ${data.id} (already exists, not modified)`);
    } else {
      publish(dir, data.id, data);
      lines.push(`created ${label} ${data.id}`);
    }
  }
  if (owner?.success) {
    lines.push(`To let ${owner.data} request this command, its agents/${owner.data}.yaml must contain:`,
      `  host_commands: [${command.data.id}]`);
  } else {
    lines.push(`Next: preview and apply the registry, then grant an agent the command with host_commands: [${command.data.id}] in its agents/<name>.yaml.`);
  }
  return lines;
}
