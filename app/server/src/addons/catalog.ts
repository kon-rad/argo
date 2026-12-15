import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { addonManifest, type AddonManifestV1 } from '@secondbrain/contracts/addons';
import { MODULE_NAMES } from '../modules.js';
import { loadSettingsFile } from '../settings-file.js';

export interface CatalogEntry {
  id: string;
  directory?: string;
  manifest?: AddonManifestV1;
  entry?: string;
  reason?: string;
}

export interface AddonStatus {
  id: string;
  summary: string;
  state: 'enabled' | 'disabled' | 'incompatible' | 'failed';
  commands: string[];
  installed: boolean;
  reason?: string;
  version?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

export function catalogEntries(appRoot: string): CatalogEntry[] {
  try {
    const raw: unknown = JSON.parse(readFileSync(join(appRoot, 'dist', 'addon-catalog.json'), 'utf8'));
    if (!Array.isArray(raw)) throw new Error('expected a list');
    return raw.map((row: unknown) => {
      if (!isRecord(row) || typeof row.id !== 'string') throw new Error('invalid catalog row');
      const { id, manifest, entry, directory, reason } = row;
      if (typeof reason === 'string') return { id, directory: String(directory ?? ''), reason };
      const parsed = addonManifest.safeParse(manifest);
      if (!parsed.success || parsed.data.id !== id || typeof entry !== 'string' ||
          !/^extensions\/(?:[A-Za-z0-9._-]+\/)+[A-Za-z0-9_-]+\.(?:mjs|js)$/.test(entry) ||
          entry.split('/').includes('..') || (MODULE_NAMES as readonly string[]).includes(id) ||
          ['help', 'list', 'status'].includes(id)) {
        return { id, reason: 'Invalid catalog metadata. Rebuild the add-on catalog.' };
      }
      return { id, directory: String(directory ?? ''), manifest: parsed.data, entry };
    });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    return [{ id: 'addon-catalog', reason: 'Generated add-on catalog is invalid. Rebuild it with npm run build:addons.' }];
  }
}

export function extensionSettings(vaultRoot: string) {
  const { raw } = loadSettingsFile(vaultRoot);
  const settings = isRecord(raw) ? raw : {};
  return {
    enabled: new Set(Array.isArray(settings.addons) ? settings.addons.filter((id): id is string => typeof id === 'string') : []),
    values: isRecord(settings.addonSettings) ? settings.addonSettings : {},
  };
}

export function externalAddonStatus(entries: readonly CatalogEntry[], enabled: ReadonlySet<string>): AddonStatus[] {
  const statuses: AddonStatus[] = entries.map(({ id, manifest, reason }) => ({
    id,
    summary: manifest?.summary ?? 'External add-on',
    installed: true,
    state: reason ? 'incompatible' : enabled.has(id) ? 'enabled' : 'disabled',
    commands: manifest?.commands.map(({ name }) => name) ?? [],
    ...(manifest ? { version: manifest.version } : {}),
    ...(reason ? { reason } : {}),
  }));
  const known = new Set<string>([...MODULE_NAMES, ...statuses.map(({ id }) => id)]);
  for (const id of enabled) {
    if (!known.has(id)) statuses.push({
      id, installed: false, state: 'incompatible', summary: 'Configured add-on', commands: [],
      reason: 'Package missing. Install it and rebuild, or remove the ID from the addons setting.',
    });
  }
  return statuses;
}
