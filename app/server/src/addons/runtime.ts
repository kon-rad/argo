import type { AppOptions } from '../app-factory.js';
import type { Feature, FeatureContext, FeatureRoute, FeatureRoutes } from '../features/types.js';
import type { AddonModuleName } from '../modules.js';
import { ADDON_MANIFESTS } from './registry.js';

type AppConfig = typeof import('../config.js').config;

interface AddonLifecycle {
  boot?: (deps: { config: AppConfig; modules: ReadonlySet<string> }) => Promise<Partial<AppOptions> | void>;
  close?: () => Promise<void>;
}

interface AddonLoader extends AddonLifecycle {
  load: () => Promise<{ routes: FeatureRoutes }>;
}

export interface AddonFeature extends Feature, AddonLifecycle {}

/** First-party router implementations, in their existing order within each mount point. */
const ADDON_LOADERS = {
  localai: { load: () => import('./localai/routes.js') },
  ring: { load: () => import('./ring/routes.js') },
  agents: { load: () => import('./agents/routes.js') },
  map: { load: () => import('./map/routes.js') },
  tv: { load: () => import('./tv/routes.js') },
  media: { load: () => import('./media/routes.js') },
  uploads: { load: () => import('./uploads/routes.js') },
  social: { load: () => import('./social/routes.js') },
  fund: { load: () => import('./fund/routes.js') },
  chat: { load: () => import('./chat/routes.js') },
  voice: { load: () => import('./voice/routes.js') },
  warehouse: { load: () => import('./warehouse/routes.js') },
  skills: { load: () => import('./skills/routes.js') },
  observatory: { load: () => import('./observatory/routes.js') },
  desk: {
    load: () => import('./desk/routes.js'),
    boot: async ({ config, modules }) => {
      const { bootDesk } = await import('./desk/boot.js');
      return { desk: await bootDesk(modules, config.desk) };
    },
  },
} satisfies Partial<Record<AddonModuleName, AddonLoader>>;

type RoutedAddonId = keyof typeof ADDON_LOADERS;
const ROUTED_ADDONS = Object.keys(ADDON_LOADERS) as RoutedAddonId[];
const manifests = new Map(ADDON_MANIFESTS.map((manifest) => [manifest.name, manifest]));

function addonFeature(id: RoutedAddonId, routes: FeatureRoutes): AddonFeature {
  const manifest = manifests.get(id);
  if (!manifest) throw new Error(`No manifest for first-party add-on '${id}'`);
  const { load: _load, ...lifecycle }: AddonLoader = ADDON_LOADERS[id];
  return { ...manifest, ...lifecycle, routes };
}

/** Compose synchronously from callers' preloaded route factories. */
export function composeAddonFeatures(factories: Record<RoutedAddonId, FeatureRoutes>): AddonFeature[] {
  return ROUTED_ADDONS.map((id) => addonFeature(id, factories[id]));
}

/** Resolve route factories only for the selected first-party add-ons. */
export function loadAddonFeatures(modules: ReadonlySet<string>): Promise<AddonFeature[]> {
  return Promise.all(ROUTED_ADDONS.filter((id) => modules.has(id)).map(async (id) => {
    const { routes } = await ADDON_LOADERS[id].load();
    return addonFeature(id, routes);
  }));
}

/** Boot enabled add-ons before the HTTP app is built. */
export async function bootAddons(modules: ReadonlySet<string>, config: AppConfig): Promise<Partial<AppOptions>> {
  const options: Partial<AppOptions> = {};
  for (const id of ROUTED_ADDONS) {
    const loader: AddonLoader = ADDON_LOADERS[id];
    if (modules.has(id) && loader.boot) Object.assign(options, await loader.boot({ config, modules }));
  }
  return options;
}

/** Close enabled add-on resources in reverse composition order. */
export async function closeAddons(modules: ReadonlySet<string>): Promise<void> {
  for (const id of [...ROUTED_ADDONS].reverse()) {
    const loader: AddonLoader = ADDON_LOADERS[id];
    if (modules.has(id)) await loader.close?.();
  }
}

/** Construct the chosen routers after the app, authentication and overrides are available. */
export function addonRoutesFor(
  addons: readonly AddonFeature[],
  modules: ReadonlySet<string>,
  ctx: FeatureContext,
): FeatureRoute[] {
  return addons.filter(({ name }) => modules.has(name)).flatMap(({ routes }) => routes(ctx));
}
