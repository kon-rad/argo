import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { main as memoryMain } from '../src/cli-memory.js';
import { main as orgMain } from '../src/cli-org.js';
import { query } from '../src/db.js';
import { embedVault } from '../src/embeddings/embed.js';
import * as embeddingFactory from '../src/embeddings/factory.js';
import { importOrg } from '../src/org.js';
import { listFacts, recallFacts, remember, type RecallHit } from '../src/org-powers.js';
import { resetSettings } from '../src/settings.js';
import { fakeProvider } from './embedProvider.js';
import { truncateAll } from './helpers.js';

/**
 * The golden set for `secondbrain memory recall` (engine core v2 phase 6). These facts and the hits each query must
 * keep returning were recorded before the shared memory was lifted out of `cli-org` into its own feature; the tables
 * are `memory_facts` and the ranking is `org-powers.recallFacts`, so a move that loses, adds or reorders a hit shows
 * up here as a diff rather than as a quiet change in what a bot recalls.
 */

const ORG = {
  version: 'memory-1',
  company: 'Argo',
  ceo: 'owner',
  agents: {
    owner: { runtime: 'human', role: 'CEO', channels: ['*'] },
    rune: { role: 'Engineer', team: 'platform', reports_to: 'owner' },
  },
  teams: { platform: { name: 'Platform', lead: 'rune' } },
  channels: { 'all-hands': { members: '*' } },
};

const FACTS: { key: string; subject: string; claim: string; agent?: string }[] = [
  { key: 'auth', subject: 'cli-board auth', claim: 'a dead BOARD_TOKEN in the environment wins over a working door and returns 401; unset it to use the database door' },
  { key: 'ring', subject: 'ring sync', claim: 'the server is the master for ring data; a local copy only mirrors it' },
  { key: 'vitest', subject: 'vitest run', claim: 'a vitest run transforms test files once at its start, so a suite started before an edit reports the old version' },
  { key: 'deploy', subject: 'deploy window', claim: 'the deploy timer deploys once main is green but never notices an env-file change' },
  { key: 'scratch', subject: 'scratch notes', claim: 'I keep scratch notes under the cache directory', agent: 'rune' },
];

/** What each query must return, in order, by fact key. */
const QUERIES: { q: string; keys: string[] }[] = [
  { q: 'why does cli-board return 401', keys: ['auth'] },
  { q: 'ring sync master', keys: ['ring'] },
  { q: 'vitest run old version', keys: ['vitest'] },
  { q: 'deploy env-file change', keys: ['deploy'] },
  { q: 'scratch notes', keys: ['scratch'] },
  { q: 'unicorn rainbow glitter nonsense', keys: [] },
];

beforeEach(async () => {
  await truncateAll();
  await importOrg(ORG);
});

describe('memory recall golden set', () => {
  it('returns the same hits, in the same order, for every recorded query', async () => {
    const owner = { name: 'owner' };
    const id = new Map<string, number>();
    for (const f of FACTS) id.set(f.key, (await remember(owner, { subject: f.subject, claim: f.claim, source: 'docs/memory.md', agent: f.agent })).id);

    for (const { q, keys } of QUERIES) {
      const hits = await recallFacts(q);
      expect(hits.map((h) => h.ref), q).toEqual(keys.map((k) => `fact #${id.get(k)}`));
    }
  });

  it('tags a fact as one agent\'s and filters on it, without hiding the company-wide ones', async () => {
    const owner = { name: 'owner' };
    for (const f of FACTS) await remember(owner, { subject: f.subject, claim: f.claim, source: 'docs/memory.md', agent: f.agent });
    expect((await listFacts({ agent: 'rune' })).map((f) => f.subject)).toEqual(['scratch notes']);
    expect((await listFacts({ agent: 'rune' })).every((f) => f.agent === 'rune')).toBe(true);
    expect((await listFacts({})).length).toBe(FACTS.length);
    expect((await listFacts({})).filter((f) => f.agent === null).length).toBe(FACTS.length - 1);
  });

  it('refuses an agent that is not on the roster', async () => {
    await expect(remember({ name: 'owner' }, { subject: 'x', claim: 'y', source: 'z', agent: 'nobody' })).rejects.toThrow(/no active agent/);
    expect((await query(`SELECT 1 FROM memory_facts`)).rowCount).toBe(0);
  });
});

describe('the memory CLI', () => {
  it('remembers, lists, recalls and retires, and rejects an unknown flag', async () => {
    const lines: string[] = [];
    const out = (s: string): void => lines.push(s);
    expect(await memoryMain(['remember', 'deploy window', 'the timer never notices an env change', '--source', 'docs/memory.md'], out)).toBe(0);
    expect(lines.join('\n')).toMatch(/fact #\d+ saved/);

    lines.length = 0;
    expect(await memoryMain(['list', '--subject', 'deploy', '--json'], out)).toBe(0);
    const listed = JSON.parse(lines.join('\n')) as { id: number; subject: string }[];
    expect(listed.map((f) => f.subject)).toEqual(['deploy window']);

    lines.length = 0;
    expect(await memoryMain(['stats'], out)).toBe(0);
    expect(lines.join('\n')).toMatch(/1 current facts/);

    await expect(memoryMain(['list', '--wat'], out)).rejects.toThrow(/unknown flag --wat/);

    lines.length = 0;
    expect(await memoryMain(['retire', String(listed[0]!.id), 'no longer true'], out)).toBe(0);
    expect(lines.join('\n')).toBe(`fact #${listed[0]!.id} closed`);
    expect((await listFacts({ all: true }))[0]!.valid_to).not.toBeNull();
  });
});


describe('recall vault privacy across CLI entry points', () => {
  const paths = ['Projects/public.md', 'Areas/settings-private/note.md', 'Areas/env-private/note.md', 'Areas/example/.env'];
  let fixture: string;

  beforeEach(async () => {
    fixture = mkdtempSync(join(tmpdir(), 'recall-settings-'));
    const settingsPath = join(fixture, 'secondbrain.json');
    writeFileSync(settingsPath, JSON.stringify({ memory: { exclude: ['Areas/settings-private/'] } }));
    vi.stubEnv('SECONDBRAIN_SETTINGS', settingsPath);
    vi.stubEnv('ORG_RECALL_EXCLUDE', ' Areas/env-private/ ');
    resetSettings();
    for (const path of paths) {
      await query(
        `INSERT INTO vault_files (path,parent_path,name,title,ext,is_markdown,size_bytes,mtime,content_hash,body)
         VALUES ($1,'',$2,$1,'.md',true,30,now(),$1,'Sourdough starter with flour.')`,
        [path, path.split('/').at(-1)],
      );
    }
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    resetSettings();
    rmSync(fixture, { recursive: true, force: true });
  });

  it.each(['keyword', 'hybrid'] as const)('excludes settings, env and default paths during %s recall', async (mode) => {
    const warning = vi.spyOn(console, 'error').mockImplementation(() => {});
    const provider = fakeProvider();
    const getProvider = vi.spyOn(embeddingFactory, 'defaultEmbeddingProvider');
    if (mode === 'hybrid') {
      await embedVault({ provider, maxChunkTokens: 200, overlapTokens: 20, batchSize: 8 });
      getProvider.mockReturnValue(provider);
    } else {
      getProvider.mockImplementation(() => { throw new Error('no embedding provider'); });
    }
    const callsBefore = provider.calls;
    const results: RecallHit[][] = [];
    for (const main of [memoryMain, orgMain]) {
      const stdout: string[] = [];
      expect(await main(['recall', 'sourdough', '--json', '--limit', '4'], (s) => stdout.push(s))).toBe(0);
      results.push(JSON.parse(stdout.join('')) as RecallHit[]);
    }
    expect(getProvider).toHaveBeenCalledTimes(2);
    expect(provider.calls - callsBefore).toBe(mode === 'hybrid' ? 2 : 0);
    expect(warning).toHaveBeenCalledWith('deprecated: use `secondbrain memory recall`; this alias goes in one release.');
    expect(results[0]?.map((hit) => hit.ref)).toEqual([paths[0]]);
    expect(results[1]).toEqual(results[0]);
  });
});
