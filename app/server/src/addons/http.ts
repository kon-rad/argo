import { Router, type RequestHandler } from 'express';
import { z } from 'zod';
import { boardIdentity, boardReadViewer, type BoardRouterOptions } from '../features/board/routes.js';
import { listCards } from '../features/board/service/index.js';
import type { FeatureNav } from '../features/types.js';
import { HttpError, parseOr400, wrap } from '../routes/http.js';
import { addonCaller, type ExternalAddons } from './external.js';

const Query = z.record(z.string(), z.string());
const Page = z.strictObject({
  title: z.string().min(1).max(160),
  items: z.array(z.strictObject({
    label: z.string(),
    detail: z.string().optional(),
    cardId: z.string().regex(/^t_[0-9a-f]{6,32}$/).optional(),
  })).max(2000),
});

export function extensionNavigation(extensions: ExternalAddons): FeatureNav[] {
  return [...extensions.active.values()].flatMap(({ manifest: { id, navigation } }) =>
    navigation ? [{ section: 'Work', label: navigation.label, path: `/addons/${id}` }] : []);
}

export function externalAddonRouter(
  extensions: ExternalAddons,
  board: BoardRouterOptions,
  checkOrigin?: RequestHandler,
): Router {
  const router = Router();
  if (checkOrigin) router.use(checkOrigin);
  router.use(boardIdentity(board));
  router.use((_req, res, next) => { res.setHeader('Cache-Control', 'no-store'); next(); });
  router.get('/status', (_req, res) => { res.json(extensions.statuses); });
  router.get('/:id', wrap(async (req, res) => {
    const entry = extensions.active.get(String(req.params.id));
    if (!entry?.manifest.navigation) throw new HttpError(404, 'Add-on page is unavailable');
    res.redirect(307, `/api/addons/${entry.manifest.id}${entry.manifest.navigation.route}`);
  }));
  router.get('/:id/*path', wrap(async (req, res) => {
    const entry = extensions.active.get(String(req.params.id));
    const segments = req.params.path;
    const path = Array.isArray(segments) ? `/${segments.join('/')}` : '';
    const handler = entry?.routes.get(path);
    if (!entry || !handler) throw new HttpError(404, 'Add-on route is unavailable');
    const caller = addonCaller(entry.manifest, async () => (await listCards({}, boardReadViewer(req, res)))
      .map(({ id, title, status }) => ({ id, title, status })));
    const page = Page.parse(await handler(parseOr400(Query, req.query), caller));
    res.json(page);
  }));
  return router;
}
