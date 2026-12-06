import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import yaml from 'js-yaml';
import { z } from 'zod';
import { effectiveRegistry, hostRegistry, type HostRegistry } from '@secondbrain/contracts/hosts';

const routingMetadata = z.strictObject({
  role: z.string().optional(),
  ssh: z.string().optional(),
  worktree_root: z.string().optional(),
});

function directory(parent: string, name: string): string | null {
  const path = join(parent, name);
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return null;
  if (!stat.isDirectory()) throw new Error(`Host registry requires a regular directory: ${name}`);
  return path;
}

const AGENT_POLICY_KEYS = [
  'host_commands',
  'github_identity',
  'repos',
  'environments',
  'credentialRefs',
  'vaultReadRoots',
  'vaultWriteRoots',
  'host_scopes',
] as const;

function definitions(config: string, kind: 'machines' | 'commands' | 'agents' | 'repos' | 'environments', everyAgent = false): unknown[] {
  const path = directory(config, kind);
  if (!path) return [];
  return readdirSync(path).filter(name => name.endsWith('.yaml')).sort().map(name => {
    const filename = join(path, name);
    const fd = openSync(filename, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.size > 65536) throw new Error('Invalid source');
      const parsed = yaml.safeLoad(readFileSync(fd, 'utf8'));
      const data = z.record(z.string(), z.unknown()).parse(parsed);
      const id = name.slice(0, -5);
      if (kind === 'agents') {
        // Enforced: an agent without a policy key holds no grant and stays out. Advisory: every roster agent may ask.
        if (!everyAgent && !AGENT_POLICY_KEYS.some(key => key in data)) return null;
        const repos = Array.isArray(data.repos)
          ? data.repos.map(entry => (typeof entry === 'string'
              ? { repo: entry, operations: ['read', 'push', 'pull-request'] }
              : entry))
          : data.repos;
        return {
          id,
          commands: 'host_commands' in data ? data.host_commands : [],
          ...('github_identity' in data ? { githubIdentity: data.github_identity } : {}),
          ...('repos' in data ? { repos } : {}),
          ...('environments' in data ? { environments: data.environments } : {}),
          ...('credentialRefs' in data ? { credentialRefs: data.credentialRefs } : {}),
          ...('vaultReadRoots' in data ? { vaultReadRoots: data.vaultReadRoots } : {}),
          ...('vaultWriteRoots' in data ? { vaultWriteRoots: data.vaultWriteRoots } : {}),
          ...('host_scopes' in data ? { scopes: data.host_scopes } : {}),
        };
      }
      if (kind === 'repos') {
        return {
          id,
          url: data.url,
          base: data.base ?? 'main',
          ...('enabled' in data ? { enabled: data.enabled } : {}),
        };
      }
      if (!('id' in data) || data.id !== id)
        throw new Error('ID must match filename');
      if (kind === 'machines' && 'routing' in data) {
        const { routing, ...policy } = data;
        routingMetadata.parse(routing);
        return policy;
      }
      return data;
    } catch {
      // YAML diagnostics may quote private file contents.
      throw new Error(`Invalid host registry definition in ${kind}/${name}`);
    } finally { closeSync(fd); }
  });
}

function readCredentialsFile(config: string): unknown[] | undefined {
  const filename = join(config, 'credentials.yaml');
  const stat = lstatSync(filename, { throwIfNoEntry: false });
  if (!stat) return undefined;
  const fd = openSync(filename, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const fstat = fstatSync(fd);
    if (!fstat.isFile() || fstat.size > 65536) throw new Error('Invalid source');
    const parsed = yaml.safeLoad(readFileSync(fd, 'utf8'));
    if (Array.isArray(parsed)) return parsed;
    const record = z.record(z.string(), z.unknown()).parse(parsed);
    if (!Array.isArray(record.credentials)) throw new Error('Invalid credentials list');
    return record.credentials;
  } catch {
    throw new Error('Invalid host registry definition in credentials.yaml');
  } finally {
    closeSync(fd);
  }
}

/** `host-policy.yaml`: `enforcement: enforced | advisory`. Absent means enforced. */
function readPolicyFile(config: string): unknown {
  const filename = join(config, 'host-policy.yaml');
  if (!lstatSync(filename, { throwIfNoEntry: false })) return undefined;
  const fd = openSync(filename, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > 4096) throw new Error('Invalid source');
    return z.record(z.string(), z.unknown()).parse(yaml.safeLoad(readFileSync(fd, 'utf8')));
  } catch {
    throw new Error('Invalid host registry definition in host-policy.yaml');
  } finally { closeSync(fd); }
}

/** The registry a worker acts on: the YAML as written, with an advisory policy applied. */
export const readEffectiveHostRegistry = (vaultRoot: string): HostRegistry => effectiveRegistry(readHostRegistry(vaultRoot));

/** The registry as written in the vault. The owner previews and applies this; execution uses the effective one. */
export function readHostRegistry(vaultRoot: string): HostRegistry {
  let config: string | null = resolve(vaultRoot);
  for (const part of ['.agents', 'org', 'config']) {
    config = directory(config, part);
    if (!config) return { commands: [], machines: [] };
  }
  const policy = readPolicyFile(config);
  const advisory = (policy as { enforcement?: unknown } | undefined)?.enforcement === 'advisory';
  const agents = definitions(config, 'agents', advisory).filter(row => row !== null);
  const repositories = definitions(config, 'repos');
  const environmentProfiles = definitions(config, 'environments');
  const credentials = readCredentialsFile(config);
  const result = hostRegistry.safeParse({
    ...(agents.length ? { agents } : {}),
    ...(environmentProfiles.length ? { environmentProfiles } : {}),
    ...(repositories.length ? { repositories } : {}),
    ...(credentials !== undefined ? { credentials } : {}),
    commands: definitions(config, 'commands'), machines: definitions(config, 'machines'),
    ...(policy !== undefined ? { policy } : {}),
  });
  if (!result.success) throw new Error('Invalid host registry fields or command reference');
  return result.data;
}
