import { memoryRouter } from '../../routes/memory.js';
import type { FeatureRoutes } from '../types.js';

export const routes: FeatureRoutes = ({ sessionGate }) => [
  { path: '/api/memory', router: memoryRouter(sessionGate ? { sessionGate } : {}), mount: 'public' },
];
