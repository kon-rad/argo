import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { configDefaults, defineConfig } from 'vitest/config';
import { ADDON_TEST_FILES } from './server/test/addon-test-files.js';
import {
  DISABLED_SERVER_TEST_FILES,
  DISABLED_WEB_TEST_FILES,
} from './server/test/ci-disabled-test-files.js';

// The suite must be hermetic. It runs from inside someone's vault as often as
// from a standalone engine checkout, and config.ts reads VAULT_ROOT/.env and
// VAULT_ROOT/secondbrain.json at import. Left unset, VAULT_ROOT resolves to the
// surrounding vault, so the developer's own settings and secrets leak into every
// test and make results depend on which machine ran them.
//
// Pin VAULT_ROOT to the engine repo (what a standalone checkout already defaults
// to, i.e. what CI runs against) and pin DEPLOYMENT to local, so an ambient
// DEPLOYMENT=server cannot switch the login on and change route behaviour
// (a route that 404s as "no such endpoint" becomes a session-gated 401 instead).
const engineRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

// SB_TEST_ADDONS: unset = core gate (addon test files skipped), 'only' = just the addon files, 'all' = everything.
const addonMode = process.env.SB_TEST_ADDONS;

// SB_TESTS=all re-enables the suite. Unset, nothing runs: the app tests are disabled in the
// gate (owner decision 2026-12-01, list and restore steps in docs/disabled-tests.md).
const enabled = process.env.SB_TESTS === 'all';

export default defineConfig({
  test: {
    passWithNoTests: true,
    projects: [
      {
        test: {
          name: 'server',
          root: './server',
          environment: 'node',
          include: !enabled ? ['test/gate-placeholder.test.ts'] : addonMode === 'only' ? [...ADDON_TEST_FILES] : ['test/**/*.test.ts'],
          exclude: addonMode
            ? configDefaults.exclude
            : [...configDefaults.exclude, ...ADDON_TEST_FILES, ...DISABLED_SERVER_TEST_FILES],
          globalSetup: enabled ? ['./test/globalSetup.ts'] : [],
          // Clear ambient board settings before any test imports config (test/hermetic.ts).
          setupFiles: ['./test/hermetic.ts'],
          // Existing route tests exercise the optional modules; modules.test.ts turns them off itself.
          env: { MODULES: 'ring,agents', RING_PULL_SSH_HOST: 'test-host', VAULT_ROOT: engineRoot, DEPLOYMENT: 'local' },
          fileParallelism: false,
          testTimeout: 30000,
          hookTimeout: 60000,
        },
      },
      {
        test: {
          name: 'web',
          root: './web',
          environment: 'jsdom',
          include: enabled ? ['test/**/*.test.ts', 'test/**/*.test.tsx'] : [],
          exclude:
            addonMode === 'all'
              ? configDefaults.exclude
              : [...configDefaults.exclude, ...DISABLED_WEB_TEST_FILES],
        },
      },
    ],
  },
});
