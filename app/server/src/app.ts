import type { Express } from 'express';
import { ADDON_FEATURES } from './addons/index.js';
import { createAppWithAddons, type AppOptions } from './app-factory.js';

export { contentSecurityPolicy, type AppOptions } from './app-factory.js';

/** Create an app synchronously, including callers with per-instance add-on overrides. */
export function createApp(opts: AppOptions = {}): Express {
  return createAppWithAddons(ADDON_FEATURES, opts);
}
