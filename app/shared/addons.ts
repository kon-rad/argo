import { z } from 'zod';

export const addonId = z.string().regex(/^[a-z][a-z0-9-]{0,39}$/);
const description = z.string().trim().min(1).max(160);
const operation = z.strictObject({ name: addonId, summary: description });
const setting = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('string'), default: z.string().optional() }),
  z.strictObject({ type: z.literal('number'), default: z.number().optional() }),
  z.strictObject({ type: z.literal('boolean'), default: z.boolean().optional() }),
]);
const routePath = z.string().regex(/^\/[a-z][a-z0-9-]*(?:\/[a-z][a-z0-9-]*)*$/);
export const addonManifest = z.strictObject({
  id: addonId,
  version: z.string().regex(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/),
  apiVersion: z.literal(1),
  summary: description,
  entry: z.string().regex(/^(?:[a-zA-Z0-9_-]+\/)*[a-zA-Z0-9_-]+\.(?:mjs|js)$/),
  permissions: z.array(z.enum(['board.read', 'storage'])).max(2),
  settings: z.record(addonId, setting).default({}),
  commands: z.array(operation).max(32).default([]),
  routes: z.array(routePath).max(32).default([]),
  navigation: z.strictObject({ label: description, route: routePath }).optional(),
  timers: z.array(operation.extend({ intervalSeconds: z.number().int().min(60).max(86400) })).max(16).default([]),
  health: z.array(operation).max(16).default([]),
}).superRefine((manifest, ctx) => {
  for (const [key, values] of Object.entries({
    permissions: manifest.permissions,
    commands: manifest.commands.map(({ name }) => name),
    routes: manifest.routes,
    timers: manifest.timers.map(({ name }) => name),
    health: manifest.health.map(({ name }) => name),
  })) {
    if (new Set(values).size !== values.length) ctx.addIssue({ code: 'custom', message: `Duplicate ${key}` });
  }
  if (manifest.navigation && !manifest.routes.includes(manifest.navigation.route)) {
    ctx.addIssue({ code: 'custom', message: 'Navigation must name a declared route' });
  }
});

export type AddonManifestV1 = z.infer<typeof addonManifest>;
export type AddonJson = null | boolean | number | string | AddonJson[] | { [key: string]: AddonJson };
export type AddonCard = { id: string; title: string; status: string };
export type AddonPage = { title: string; items: { label: string; detail?: string; cardId?: string }[] };
export type AddonCaller = Readonly<{
  board: { list(): Promise<AddonCard[]> };
}>;
export type AddonHandler<Input> = (input: Input, caller: AddonCaller) => AddonJson | Promise<AddonJson>;
export type AddonPageHandler = (input: Readonly<Record<string, string>>, caller: AddonCaller) => AddonPage | Promise<AddonPage>;
export type AddonCleanup = () => void | Promise<void>;
export type AddonContextV1 = Readonly<{
  settings: Readonly<Record<string, string | number | boolean>>;
  logger: { info(message: string): void; warn(message: string): void };
  storage: { read(key: string): Promise<AddonJson | undefined>; write(key: string, value: AddonJson): Promise<void> };
  command(name: string, handler: AddonHandler<readonly string[]>): void;
  route(path: string, handler: AddonPageHandler): void;
  timer(name: string, handler: () => void | Promise<void>): void;
  health(name: string, handler: () => boolean | Promise<boolean>): void;
  onCleanup(cleanup: AddonCleanup): void;
}>;
export type RegisterAddonV1 = (context: AddonContextV1) => void | AddonCleanup | Promise<void | AddonCleanup>;
