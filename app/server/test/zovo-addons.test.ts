import { once } from 'node:events';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { addonManifest } from '@secondbrain/contracts/addons';
import { catalogEntries, extensionSettings, externalAddonStatus, liveAddonStatus } from '../src/addons/catalog.js';
import { addonCaller, addonStorageDirectory, bootExternalAddons, type ExternalAddons } from '../src/addons/external.js';
import { createApp } from '../src/app.js';
import { createCard, createToken } from '../src/board.js';
import { query } from '../src/db.js';
import { importOrg } from '../src/org.js';
import { truncateAll } from './helpers.js';

const appRoot = resolve(import.meta.dirname, '../..');
const source = join(import.meta.dirname, 'fixtures', 'zovo-board-digest');
let fixture: string;
let runtime: ExternalAddons | undefined;
let entry: Awaited<ReturnType<typeof install>>;
async function install() {
  const directory = join(fixture, 'extensions', 'digest');
  await cp(source, directory, { recursive: true });
  const manifest = addonManifest.parse(JSON.parse(await readFile(join(directory, 'zovo-addon.json'), 'utf8')));
  const row = { id: manifest.id, directory: 'digest', manifest, entry: 'extensions/digest/index.mjs' };
  await mkdir(join(fixture, 'dist'), { recursive: true });
  await writeFile(join(fixture, 'dist', 'addon-catalog.json'), JSON.stringify([row]));
  return row;
}
async function boot() {
  await runtime?.close();
  runtime = await bootExternalAddons({ appRoot: fixture, vaultRoot: fixture });
  return runtime;
}
async function configure(addons: string[], extra: unknown = {}) {
  await writeFile(join(fixture, 'secondbrain.json'), JSON.stringify({ addons, addonSettings: extra }));
}

beforeEach(async () => {
  fixture = await mkdtemp(join(appRoot, 'node_modules', 'zovo-addon-test-'));
  entry = await install();
});

afterEach(async () => {
  await runtime?.close();
  runtime = undefined;
  await rm(fixture, { recursive: true, force: true });
});

describe('external package catalog and lifecycle', () => {
  it('does not import a disabled package or mount its surfaces', async () => {
    const load = vi.fn(async () => ({ register: vi.fn() }));
    runtime = await bootExternalAddons({ appRoot: fixture, vaultRoot: fixture, entries: [entry], load });
    expect(load).not.toHaveBeenCalled();
    expect(runtime.statuses).toMatchObject([{ id: 'digest', state: 'disabled', installed: true }]);
    const app = createApp({ externalAddons: runtime });
    expect((await request(app).get('/api/meta').expect(200)).body.nav).not.toContainEqual(expect.objectContaining({ path: '/addons/digest' }));
    await request(app).get('/api/addons/digest/cards').expect(404);
  });

  it('activates a real separately packaged digest, keeps its data disabled, and registers once on reinstall', async () => {
    await configure(['digest'], { digest: { title: 'Visible work' } });
    const active = await boot();
    const digest = active.active.get('digest')!;
    expect(digest.commands.size).toBe(1);
    const list = vi.fn(async () => [{ id: 't_12345678', status: 'ready', title: 'Synthetic task' }]);
    const caller = addonCaller(digest.manifest, list);
    expect(await digest.commands.get('list')!([], caller)).toEqual(await list());
    expect(await digest.routes.get('/cards')!({}, caller)).toMatchObject({ title: 'Visible work', items: [{ cardId: 't_12345678' }] });
    await configure([]);
    expect((await boot()).active.size).toBe(0);
    const stored = join(addonStorageDirectory(fixture, fixture, 'digest'), 'installed.json');
    expect(JSON.parse(await readFile(stored, 'utf8'))).toEqual({ initialized: true });
    await rm(join(fixture, 'extensions', 'digest'), { recursive: true, force: true });
    await rm(join(fixture, 'dist', 'addon-catalog.json'));
    expect((await boot()).statuses).toEqual([]);
    await install();
    await configure(['digest']);
    expect((await boot()).active.get('digest')?.commands.size).toBe(1);
    expect(JSON.parse(await readFile(stored, 'utf8'))).toEqual({ initialized: true });
  });

  it('reports incompatible and missing packages without activating either', async () => {
    await configure(['missing', 'digest']);
    await writeFile(join(fixture, 'dist', 'addon-catalog.json'), JSON.stringify([{ ...entry, manifest: { ...entry.manifest, apiVersion: 2 } }]));
    const statuses = externalAddonStatus(catalogEntries(fixture), extensionSettings(fixture).enabled);
    expect(statuses).toMatchObject([
      { id: 'digest', installed: true, state: 'incompatible' },
      { id: 'missing', installed: false, state: 'incompatible' },
    ]);
    expect((await boot()).active.size).toBe(0);
  });

  it('removes partial handlers and cleans up once on activation failure', async () => {
    await configure(['digest']);
    const clean = vi.fn();
    runtime = await bootExternalAddons({
      appRoot: fixture, vaultRoot: fixture, entries: [entry],
      load: async () => ({ register: (ctx) => {
        ctx.onCleanup(clean);
        ctx.command('list', () => []);
        ctx.command('list', () => []);
      } }),
    });
    expect(runtime.active.size).toBe(0);
    expect(runtime.statuses).toMatchObject([{ id: 'digest', state: 'failed' }]);
    expect(externalAddonStatus([entry], new Set(['digest']))).toMatchObject([{ id: 'digest', state: 'enabled' }]);
    const server = createApp({ externalAddons: runtime }).listen(0, '127.0.0.1');
    try {
      await once(server, 'listening');
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('Expected a loopback port');
      expect((await liveAddonStatus(address.port)).get('digest')).toEqual({
        state: 'failed', reason: 'Activation failed. Check the add-on settings and package, or disable it.',
      });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    await runtime.close();
    expect(clean).toHaveBeenCalledOnce();
  });

  it('keeps undeclared board calls out of the board service', async () => {
    const list = vi.fn(async () => []);
    const caller = addonCaller({ ...entry.manifest, permissions: [] }, list);
    await expect(caller.board.list()).rejects.toMatchObject({ status: 403 });
    expect(list).not.toHaveBeenCalled();
  });

  it('uses the board caller for add-on pages, excluding another team’s private cards', async () => {
    await truncateAll();
    await importOrg({
      version: 'addon-fixture', company: 'Fixture', ceo: 'owner',
      agents: {
        owner: { role: 'Owner', runtime: 'human' },
        nova: { role: 'Reader', runtime: 'zen-agent', reports_to: 'owner', team: 'examples' },
        sol: { role: 'Other reader', runtime: 'zen-agent', reports_to: 'owner', team: 'other' },
      },
      teams: { examples: { name: 'Examples', lead: 'nova' }, other: { name: 'Other', lead: 'sol' } },
      channels: { 'all-hands': { members: '*' } },
    });
    await query("INSERT INTO boards (slug, name, team_slug) VALUES ('other', 'Other team only', 'other')");
    const visible = await createCard('owner', { title: 'Example task', board: 'exo' });
    const hidden = await createCard('owner', { title: 'Private task', board: 'other' });
    const { token } = await createToken('nova');
    await configure(['digest']);
    const app = createApp({ externalAddons: await boot() });
    const auth = { Authorization: `Bearer ${token}` };
    const digest = await request(app).get('/api/addons/digest/cards').set(auth).expect(200);
    const board = await request(app).get('/api/board/cards').set(auth).expect(200);
    expect(digest.headers['cache-control']).toBe('no-store');
    expect(digest.body.items).toMatchObject([{ cardId: visible.id }]);
    expect(digest.body.items.map(({ cardId }: { cardId: string }) => cardId))
      .toEqual(board.body.cards.map(({ id }: { id: string }) => id));
    expect((await request(app).get('/api/addons/digest/cards').expect(200)).body.items)
      .toEqual(expect.arrayContaining([expect.objectContaining({ cardId: hidden.id })]));
    await request(app).get('/api/addons/digest/cards').set({ Authorization: 'Bearer invalid' }).expect(401);
    expect((await request(app).get('/api/meta').expect(200)).body.nav)
      .toContainEqual({ section: 'Work', label: 'Board digest', path: '/addons/digest' });
  });
});
