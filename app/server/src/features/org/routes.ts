import { orgRouter } from '../../routes/org.js';
import type { FeatureRoutes } from '../types.js';

export const routes: FeatureRoutes = ({ vaultRoot, sessionGate }) => [
  { path: '/api/org', router: orgRouter(vaultRoot, sessionGate ? { sessionGate } : {}), mount: 'public' },
];
