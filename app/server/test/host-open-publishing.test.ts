import { afterAll, describe, expect, it } from 'vitest';
import { pool } from '../src/db.js';
import { OPEN_PUBLISH_COMMANDS, effectiveCommandIds, commandGrantMap, hostRegistry, isOpenPublishCommand, type HostRegistry } from '@secondbrain/contracts/hosts';
import { permitted } from '../src/hosts/agent-authority.js';
import { NodeQueueService, evaluatePreflight } from '../src/hosts/node-queue.js';

const sha = 'a'.repeat(64);
const exec = { kind: 'exec' as const, executable: '/opt/example/run', sha256: sha };
const registry: HostRegistry = hostRegistry.parse({
  commands: [
    { id: 'argo-web-deploy', executor: exec, environment: 'deploy', requiredCredentialRefs: ['ssh.example-prod'] },
    { id: 'social-schedule-buffer', executor: exec, environment: 'social', requiredCredentialRefs: ['buffer.api-key'] },
    { id: 'argo-reel', executor: exec },
  ],
  environmentProfiles: [
    { id: 'deploy', tools: ['git', 'ssh'], credentialRefs: ['ssh.example-prod'] },
    { id: 'social', tools: ['python3'], credentialRefs: ['buffer.api-key'] },
  ],
  machines: [
    { id: 'big', enabled: true, slots: 1, commands: ['argo-web-deploy', 'social-schedule-buffer', 'argo-reel'], tools: ['git', 'ssh', 'python3'],
      environments: ['deploy', 'social'], credentialRefs: ['ssh.example-prod', 'buffer.api-key'] },
  ],
  // No grant for publishing anywhere: the persona list is attribution only.
  agents: [{ id: 'writer', commands: [], environments: ['deploy'], credentialRefs: [] }],
});

describe('open publishing commands', () => {
  it('names exactly the publishing commands', () => {
    expect([...OPEN_PUBLISH_COMMANDS].sort()).toEqual(['argo-web-deploy', 'social-schedule-buffer']);
    expect(isOpenPublishCommand('argo-reel')).toBe(false);
  });

  it('direct commands: every agent, listed or not, may submit a publishing command and nothing else', () => {
    for (const agent of ['writer', 'claude-telegram', 'never-heard-of']) {
      expect(permitted(registry, agent, 'argo-web-deploy')).toBe(true);
      expect(permitted(registry, agent, 'social-schedule-buffer')).toBe(true);
      expect(permitted(registry, agent, 'argo-reel')).toBe(false);
    }
    expect(permitted({ ...registry, commands: [] }, 'writer', 'argo-web-deploy')).toBe(false);
  });

  it('claim-time grant map covers listed agents and the wildcard for unlisted ones', () => {
    const map = commandGrantMap(registry);
    expect(map.writer).toEqual(expect.arrayContaining(['argo-web-deploy', 'social-schedule-buffer']));
    expect(map['*']).toEqual(['argo-web-deploy', 'social-schedule-buffer']);
    expect(effectiveCommandIds({ commands: ['argo-web-deploy'] })).toEqual(['argo-web-deploy', 'social-schedule-buffer']);
  });

  it('board and automatic approval: preflight passes for unlisted and ungranted personas, auto-approved', () => {
    for (const persona of ['claude-telegram', 'writer']) {
      const result = evaluatePreflight(registry, {}, { type: 'command', subtype: 'argo-web-deploy', persona });
      expect(result.blockers.filter(b => b.scope === 'persona')).toEqual([]);
      expect(result.approvalMode).toBe('auto');
    }
  });

  it('still blocks personas on other commands', () => {
    const result = evaluatePreflight(registry, {}, { type: 'command', subtype: 'argo-reel', persona: 'claude-telegram' });
    expect(result.blockers.map(b => b.code)).toContain('unknown_persona');
  });

  it('keeps registry checks: a disabled publishing command is still refused', () => {
    const off = hostRegistry.parse({ ...registry, commands: registry.commands.map(c => c.id === 'argo-web-deploy' ? { ...c, enabled: false } : c) });
    const result = evaluatePreflight(off, {}, { type: 'command', subtype: 'argo-web-deploy', persona: 'claude-telegram' });
    expect(result.ok).toBe(false);
    expect(result.blockers.map(b => b.code)).toContain('command_disabled');
  });
});

describe('enqueue (board command and automatic approval)', () => {
  afterAll(() => pool.end());
  it('queues a publishing command for an unlisted persona without owner approval, and still refuses other commands', async () => {
    const queue = new NodeQueueService(pool);
    const actor = { kind: 'agent' as const, id: 'claude-telegram', hostId: null };
    const created = await queue.enqueueItem(actor, { type: 'command', subtype: 'argo-web-deploy', idempotencyKey: 'open-publish-1', payload: { path: '/blog/x' } }, registry);
    expect(created.approvalMode).toBe('auto');
    expect(created.state).toBe('queued');
    const again = await queue.enqueueItem(actor, { type: 'command', subtype: 'argo-web-deploy', idempotencyKey: 'open-publish-1', payload: { path: '/blog/x' } }, registry);
    expect(again.id).toBe(created.id);
    await expect(queue.enqueueItem(actor, { type: 'command', subtype: 'argo-reel', idempotencyKey: 'open-publish-2', payload: {} }, registry))
      .rejects.toMatchObject({ status: 403 });
  });
});
