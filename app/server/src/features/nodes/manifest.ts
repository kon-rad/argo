import { defineFeature } from '../types.js';

export default defineFeature({
  name: 'nodes',
  core: true,
  summary: 'Pair machines, apply the node registry, and run registered commands and tickets on enrolled hosts',
  cli: [
    { command: 'reusable-command', entry: 'cli-reusable-command.js', summary: 'register, list and run reusable scripts on this machine' },
    { command: 'host-config', entry: 'cli-host-config.js', summary: 'generate private machine and command YAML (setup is repeatable)' },
    { command: 'host-worker', entry: 'cli-host-worker.js', summary: 'poll for host commands' },
    { command: 'host', entry: 'cli-host.js', summary: "enroll, install, start, drain and revoke this machine's host worker" },
    { command: 'host-command', entry: 'cli-host-command.js', summary: 'list, describe, submit and read host commands as the owner or an agent' },
  ],
  nav: [{ section: 'Work', label: 'Hosts', path: '/hosts' }],
  timers: [],
  wrappers: [],
  env: ['SECONDBRAIN_HOST_TOKEN'],
  docs: 'docs/hosts-and-commands.md',
});
