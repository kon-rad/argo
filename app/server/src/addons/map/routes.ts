import { Router } from 'express';
import type { FeatureRoutes } from '../../features/types.js';

/** The legacy map API keeps its payloads and session mount. Load it only when an enabled map is requested. */
export const routes: FeatureRoutes = () => {
  const router = Router();
  let implementation: Promise<Router> | undefined;
  router.use((req, res, next) => {
    implementation ??= import('../../routes/map.js').then(({ mapRouter }) => mapRouter()).catch((error) => {
      implementation = undefined;
      throw error;
    });
    void implementation.then((map) => map(req, res, next), next);
  });
  return [{ path: '/api/map', router }];
};
