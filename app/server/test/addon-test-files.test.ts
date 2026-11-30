import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ADDON_TEST_FILES } from './addon-test-files.js';

describe('addon test list', () => {
  it('names only files that exist, once each', () => {
    const root = resolve(import.meta.dirname, '..');
    expect(new Set(ADDON_TEST_FILES).size).toBe(ADDON_TEST_FILES.length);
    expect(ADDON_TEST_FILES.filter((f) => !existsSync(resolve(root, f)))).toEqual([]);
  });
});
