import type { FeatureContext, FeatureRoute } from '../features/types.js';
import { addonRoutesFor, composeAddonFeatures } from './runtime.js';
import { routes as localai } from './localai/routes.js';
import { routes as ring } from './ring/routes.js';
import { routes as agents } from './agents/routes.js';
import { routes as map } from './map/routes.js';
import { routes as tv } from './tv/routes.js';
import { routes as media } from './media/routes.js';
import { routes as uploads } from './uploads/routes.js';
import { routes as social } from './social/routes.js';
import { routes as fund } from './fund/routes.js';
import { routes as chat } from './chat/routes.js';
import { routes as voice } from './voice/routes.js';
import { routes as warehouse } from './warehouse/routes.js';
import { routes as skills } from './skills/routes.js';
import { routes as observatory } from './observatory/routes.js';
import { routes as desk } from './desk/routes.js';

export { ADDON_MANIFESTS } from './registry.js';
export { bootAddons, closeAddons } from './runtime.js';

/**
 * Compatibility for callers that select an arbitrary module set when they create an app.
 * The production entry point loads only enabled factories, without importing this facade.
 */
export const ADDON_FEATURES = composeAddonFeatures({
  localai, ring, agents, map, tv, media, uploads, social,
  fund, chat, voice, warehouse, skills, observatory, desk,
});

export function addonRoutes(modules: ReadonlySet<string>, ctx: FeatureContext): FeatureRoute[] {
  return addonRoutesFor(ADDON_FEATURES, modules, ctx);
}
