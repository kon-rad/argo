import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ADDON_TEST_FILES } from './addon-test-files.js';
import {
  DISABLED_SERVER_TEST_FILES,
  DISABLED_WEB_TEST_FILES,
} from './ci-disabled-test-files.js';

describe('addon test list', () => {
  it('names only files that exist, once each', () => {
    const root = resolve(import.meta.dirname, '..');
    expect(new Set(ADDON_TEST_FILES).size).toBe(ADDON_TEST_FILES.length);
    expect(ADDON_TEST_FILES.filter((f) => !existsSync(resolve(root, f)))).toEqual([]);
  });

  it('ci-disabled lists name only files that exist, once each, without overlapping addons', () => {
    const serverRoot = resolve(import.meta.dirname, '..');
    const webRoot = resolve(import.meta.dirname, '..', '..', 'web');
    const addonSet = new Set(ADDON_TEST_FILES);

    expect(new Set(DISABLED_SERVER_TEST_FILES).size).toBe(DISABLED_SERVER_TEST_FILES.length);
    expect(DISABLED_SERVER_TEST_FILES.filter((f) => !existsSync(resolve(serverRoot, f)))).toEqual([]);
    expect(DISABLED_SERVER_TEST_FILES.filter((f) => addonSet.has(f))).toEqual([]);

    expect(new Set(DISABLED_WEB_TEST_FILES).size).toBe(DISABLED_WEB_TEST_FILES.length);
    expect(DISABLED_WEB_TEST_FILES.filter((f) => !existsSync(resolve(webRoot, f)))).toEqual([]);
  });
});
