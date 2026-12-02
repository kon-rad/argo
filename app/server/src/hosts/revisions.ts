import { createHash } from 'node:crypto';
import { commandDefinition, hostRegistry, normalizeAgentCommand, type HostRegistry } from '@secondbrain/contracts/hosts';

const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const compareIds = (a: { id: string }, b: { id: string }) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0;

export function registrySnapshot(input: HostRegistry) {
  // Parse back into schema key order after a jsonb round trip; sort only the copy.
  const registry = hostRegistry.parse(input);
  registry.commands.sort(compareIds);
  registry.machines.sort(compareIds);
  registry.agents?.sort(compareIds);
  registry.repositories?.sort(compareIds);
  registry.environmentProfiles?.sort(compareIds);
  registry.credentials?.sort(compareIds);
  for (const cred of registry.credentials ?? []) {
    cred.channels?.sort();
  }
  for (const command of registry.commands) {
    command.requiredCredentialRefs?.sort();
  }
  for (const profile of registry.environmentProfiles ?? []) {
    profile.tools?.sort();
    profile.credentialRefs?.sort();
  }
  for (const agent of registry.agents ?? []) {
    agent.commands.sort((a, b) => normalizeAgentCommand(a).id.localeCompare(normalizeAgentCommand(b).id, 'en'));
    for (const repoGrant of agent.repos ?? []) repoGrant.operations.sort();
    agent.repos?.sort((a, b) => a.repo.localeCompare(b.repo, 'en'));
    agent.environments?.sort();
    agent.credentialRefs?.sort();
    agent.vaultReadRoots?.sort();
    agent.vaultWriteRoots?.sort();
    agent.scopes?.board?.sort();
    agent.scopes?.org?.sort();
    agent.scopes?.memory?.sort();
  }
  for (const machine of registry.machines) {
    machine.commands.sort();
    machine.runtimes?.sort();
    machine.taskKinds?.sort();
    machine.environments?.sort();
    machine.tools?.sort();
    machine.servers?.sort();
    machine.credentialRefs?.sort();
    for (const repository of machine.repositories ?? []) repository.operations.sort();
    machine.repositories?.sort((a, b) => a.repo.localeCompare(b.repo, 'en')
      || a.githubIdentity.localeCompare(b.githubIdentity, 'en'));
  }
  return { registry, revision: digest(registry) };
}

export function commandRevision(definition: HostRegistry['commands'][number]) {
  return digest(commandDefinition.parse(definition));
}
