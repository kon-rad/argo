import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import type {
  AddonCaller, AddonCleanup, AddonContextV1, AddonHandler, AddonJson, AddonManifestV1, AddonPageHandler, RegisterAddonV1,
} from '@secondbrain/contracts/addons';
import { log } from '../logger.js';
import { HttpError } from '../routes/http.js';
import { schedulePeriodic } from '../schedule.js';
import { catalogEntries, extensionSettings, externalAddonStatus, type AddonStatus, type CatalogEntry } from './catalog.js';

interface Registration {
  manifest: AddonManifestV1;
  commands: Map<string, AddonHandler<readonly string[]>>;
  routes: Map<string, AddonPageHandler>;
  health: Map<string, () => boolean | Promise<boolean>>;
  close: AddonCleanup;
}

export interface ExternalAddons {
  statuses: AddonStatus[];
  active: ReadonlyMap<string, Registration>;
  close: AddonCleanup;
}

function permission(manifest: AddonManifestV1, key: AddonManifestV1['permissions'][number]): void {
  if (!manifest.permissions.includes(key)) throw new HttpError(403, `Add-on ${manifest.id} did not declare ${key}`);
}

export function addonCaller(
  manifest: AddonManifestV1,
  list: AddonCaller['board']['list'],
): AddonCaller {
  return Object.freeze({
    board: Object.freeze({
      async list() {
        permission(manifest, 'board.read');
        return list();
      },
    }),
  });
}

export function addonStorageDirectory(appRoot: string, vaultRoot: string, id: string): string {
  const vault = createHash('sha256').update(resolve(vaultRoot)).digest('hex');
  return join(appRoot, 'data', 'addons', vault, id);
}

function storageFor(options: ExternalOptions, manifest: AddonManifestV1): AddonContextV1['storage'] {
  const directory = addonStorageDirectory(options.appRoot, options.vaultRoot, manifest.id);
  function location(key: string) {
    permission(manifest, 'storage');
    if (!/^[a-zA-Z0-9_-]{1,80}$/.test(key)) throw new Error('Invalid add-on storage key');
    return join(directory, `${key}.json`);
  }
  return Object.freeze({
    async read(key) {
      return readFile(location(key), 'utf8').then((raw) => JSON.parse(raw) as AddonJson, (error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return undefined;
        throw error;
      });
    },
    async write(key, value) {
      const path = location(key);
      const raw = JSON.stringify(value);
      if (!raw || Buffer.byteLength(raw) > 1024 * 1024) throw new Error('Add-on storage value must be JSON, up to 1 MiB');
      await mkdir(directory, { recursive: true, mode: 0o700 });
      const temporary = `${path}.${randomUUID()}.tmp`;
      try {
        await writeFile(temporary, raw, { mode: 0o600 });
        await rename(temporary, path);
      } finally {
        await rm(temporary, { force: true });
      }
    },
  });
}

class ActivationError extends Error {}

function validatedSettings(manifest: AddonManifestV1, value: unknown) {
  if (value !== undefined && (!value || typeof value !== 'object' || Array.isArray(value))) throw new ActivationError('Invalid settings object');
  const supplied = (value ?? {}) as Record<string, unknown>;
  for (const name of Object.keys(supplied)) {
    if (!Object.hasOwn(manifest.settings, name)) throw new ActivationError('Unknown add-on setting');
  }
  return Object.freeze(Object.fromEntries(Object.entries(manifest.settings).flatMap(([name, field]) => {
    const setting = Object.hasOwn(supplied, name) ? supplied[name] : field.default;
    if (setting === undefined) return [];
    if (typeof setting !== field.type) throw new ActivationError(`Setting ${name} must be ${field.type}`);
    return [[name, setting as string | boolean | number]];
  })));
}

function registrar<T>(map: Map<string,T>, declared: string[], open: () => boolean) {
  return (name: string, handler: T) => {
    if (!open() || !declared.includes(name) || map.has(name) || typeof handler !== 'function') {
      throw new Error(`Unexpected or duplicate registration: ${name}`);
    }
    map.set(name, handler);
  };
}

async function activate(
  entry: CatalogEntry,
  options: ExternalOptions,
  settings: ReturnType<typeof extensionSettings>['values'],
): Promise<Registration> {
  const manifest = entry.manifest!;
  const commands = new Map<string, AddonHandler<readonly string[]>>();
  const routes = new Map<string, AddonPageHandler>();
  const timers = new Map<string, () => void | Promise<void>>();
  const health = new Map<string, () => boolean | Promise<boolean>>();
  const callbacks: AddonCleanup[] = [];
  const logger = options.logger ?? log;
  let registering = true;
  let closed = false;
  const open = () => registering && !closed;
  const close = async () => {
    if (closed) return;
    closed = true;
    for (const cleanup of callbacks.reverse()) {
      try { await cleanup(); }
      catch { logger.warn(`Add-on ${manifest.id} cleanup failed`); }
    }
  };
  const context: AddonContextV1 = Object.freeze({
    settings: validatedSettings(manifest, Object.hasOwn(settings, manifest.id) ? settings[manifest.id] : undefined),
    logger: Object.freeze({
      info: (message: string) => logger.info(`Add-on ${manifest.id}: ${message}`),
      warn: (message: string) => logger.warn(`Add-on ${manifest.id}: ${message}`),
    }),
    storage: storageFor(options, manifest),
    command: registrar(commands, manifest.commands.map(({ name }) => name), open),
    route: registrar(routes, manifest.routes, open),
    timer: registrar(timers, manifest.timers.map(({ name }) => name), open),
    health: registrar(health, manifest.health.map(({ name }) => name), open),
    onCleanup(cleanup: AddonCleanup) {
      if (!open() || typeof cleanup !== 'function') throw new Error('Cleanup can only be registered during activation');
      callbacks.push(cleanup);
    },
  });
  try {
    const { register } = options.load
      ? await options.load(entry)
      : await import(pathToFileURL(join(options.appRoot, entry.entry!)).href) as { register?: RegisterAddonV1 };
    if (typeof register !== 'function') throw new ActivationError('Package entry must export register');
    const cleanup = await register(context);
    if (cleanup !== undefined) {
      if (typeof cleanup !== 'function') throw new ActivationError('register must return a cleanup function or undefined');
      callbacks.push(cleanup);
    }
    registering = false;
    if (commands.size !== manifest.commands.length || routes.size !== manifest.routes.length ||
        timers.size !== manifest.timers.length || health.size !== manifest.health.length) {
      throw new ActivationError('Package did not register all declared handlers');
    }
    if (options.schedule) {
      for (const { name, intervalSeconds } of manifest.timers) {
        let running: Promise<void> | undefined;
        const stop = schedulePeriodic(1000 * intervalSeconds, () => {
          if (running || closed) return;
          running = Promise.resolve().then(timers.get(name)!).finally(() => { running = undefined; });
          return running;
        }, () => logger.warn(`Add-on ${manifest.id} timer ${name} failed`));
        callbacks.push(async () => { stop(); await running?.catch(() => {}); });
      }
    }
    return { manifest, commands, routes, health, close };
  } catch (error) {
    await close();
    throw error;
  }
}

interface ExternalOptions {
  appRoot: string;
  vaultRoot: string;
  schedule?: boolean;
  only?: string;
  logger?: AddonContextV1['logger'];
  entries?: CatalogEntry[];
  load?: (entry: CatalogEntry) => Promise<{ register?: RegisterAddonV1 }>;
}

export async function bootExternalAddons(options: ExternalOptions): Promise<ExternalAddons> {
  const entries = options.entries ?? catalogEntries(options.appRoot);
  const { enabled, values } = extensionSettings(options.vaultRoot);
  const statuses = externalAddonStatus(entries, enabled);
  const active = new Map<string, Registration>();
  for (const status of statuses) {
    if (status.state !== 'enabled' || (options.only && options.only !== status.id)) continue;
    const entry = entries.find(({ id }) => id === status.id)!;
    try {
      active.set(status.id, await activate(entry, options, values));
    } catch (error) {
      status.state = 'failed';
      const reason = error instanceof ActivationError ? error.message : 'Activation failed';
      status.reason = `${reason}. Check the add-on settings and package, or disable it.`;
      (options.logger ?? log).warn(`Add-on ${status.id}: ${reason}`);
    }
  }
  return {
    statuses, active,
    async close() {
      const registrations = [...active.values()].reverse();
      active.clear();
      for (const registration of registrations) await registration.close();
    },
  };
}
