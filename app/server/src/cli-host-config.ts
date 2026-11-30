import { config } from './config.js';
import { scaffoldHostDefinition, setupHost, usage } from './hosts/scaffold.js';

const args = process.argv.slice(2);
if (args.length === 1 && ['--help', '-h', 'help'].includes(args[0]!)) {
  console.log(usage);
} else {
  try {
    if (args[0] === 'setup') console.log(setupHost(config.vaultRoot, args.slice(1)).join('\n'));
    else console.log(scaffoldHostDefinition(config.vaultRoot, args));
  } catch (error) {
    console.error(error instanceof Error ? error.message : 'Could not generate the definition');
    process.exitCode = 1;
  }
}
