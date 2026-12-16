import { spawn } from 'node:child_process';
import {
  executableReusableCommand, listReusableCommands, registerReusableCommand, unregisterReusableCommand,
} from './hosts/reusable-commands.js';

const usage = [
  'secondbrain reusable-command list',
  'secondbrain reusable-command register <name> <script>',
  'secondbrain reusable-command run <name> [args...]',
  'secondbrain reusable-command unregister <name>',
].join('\n');
const [operation, name, ...args] = process.argv.slice(2);
const callerEnv = { ...process.env };
const { config } = await import('./config.js');

try {
  if (!operation || ['help', '-h', '--help'].includes(operation)) {
    console.log(usage);
  } else if (operation === 'list' && !name) {
    console.log(JSON.stringify(await listReusableCommands(config.vaultRoot)));
  } else if (operation === 'register' && name && args.length === 1 && args[0]) {
    await registerReusableCommand(config.vaultRoot, name, args[0]);
  } else if (operation === 'unregister' && name && !args.length) {
    await unregisterReusableCommand(config.vaultRoot, name);
  } else if (operation === 'run' && name) {
    // Only this local CLI runs a command. The board and catalog never send executables.
    const executable = await executableReusableCommand(config.vaultRoot, name);
    const child = spawn(executable, args, { stdio: 'inherit', env: callerEnv });
    process.exitCode = await new Promise<number>((resolve, reject) => {
      child.once('error', reject);
      child.once('close', code => resolve(code ?? 1));
    });
  } else {
    throw new Error(usage);
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
