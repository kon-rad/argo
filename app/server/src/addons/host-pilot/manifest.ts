import { defineFeature } from '../../features/types.js';

export default defineFeature({
  name: 'host-pilot', core: false, summary: 'Run a registered text command on an enrolled machine',
  cli: [
    { command: 'host-config', entry: 'cli-host-config.js', summary: 'generate private machine and command YAML (setup is repeatable)' },
    { command: 'host-worker', entry: 'cli-host-worker.js', summary: 'poll for host commands' },
    { command: 'host', entry: 'cli-host.js', summary: 'enroll, install, start, drain and revoke this machine\'s host worker' },
    { command: 'host-command', entry: 'cli-host-command.js', summary: 'list, describe, submit and read host commands as the owner or an agent' },
  ],
  nav: [{ section: 'Work', label: 'Commands', path: '/commands' }], timers: [], wrappers: [], env: ['SECONDBRAIN_HOST_TOKEN'], docs: 'docs/hosts-and-commands.md',
});
