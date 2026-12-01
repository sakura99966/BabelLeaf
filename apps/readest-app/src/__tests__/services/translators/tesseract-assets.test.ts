import { readFileSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, test } from 'vitest';
import {
  containsWasmBuildPath,
  redactWasmBuildPaths,
} from '../../../../../../scripts/privacy/wasm-build-paths.mjs';
import { RUNTIME_VENDORS } from '../../../../../../scripts/runtime-vendor-policy.mjs';

const appRoot = process.cwd();

describe('Tesseract WASM packaged runtime assets', () => {
  test('ships the pinned worker and correctly redacted WASM variants', () => {
    const pkg = JSON.parse(readFileSync(resolve(appRoot, 'package.json'), 'utf8')) as {
      scripts: Record<string, string>;
      dependencies: Record<string, string>;
    };
    expect(pkg.dependencies['tesseract-wasm']).toBe('0.11.0');
    expect(pkg.scripts['setup-vendors']).toContain('setup-runtime-vendors.mjs');
    expect(RUNTIME_VENDORS.find((vendor) => vendor.id === 'tesseract')?.sources).toContainEqual({
      directory: 'apps/readest-app/node_modules/tesseract-wasm/dist',
      files: ['tesseract-worker.js', 'tesseract-core.wasm', 'tesseract-core-fallback.wasm'],
    });

    for (const file of [
      'tesseract-worker.js',
      'tesseract-core.wasm',
      'tesseract-core-fallback.wasm',
    ]) {
      const source = resolve(appRoot, 'node_modules/tesseract-wasm/dist', file);
      const packaged = resolve(appRoot, 'public/vendor/tesseract', file);
      expect(statSync(packaged).size).toBe(statSync(source).size);
      const sourceBytes = readFileSync(source);
      const packagedBytes = readFileSync(packaged);
      if (file.endsWith('.wasm')) {
        const expected = redactWasmBuildPaths(sourceBytes);
        expect(expected.transform?.name).toBe('wasm-build-path-redaction-v1');
        expect(packagedBytes.equals(expected.bytes), 'Unexpected packaged WASM: ' + file).toBe(
          true,
        );
        expect(containsWasmBuildPath(packagedBytes)).toBe(false);
      } else {
        expect(packagedBytes.equals(sourceBytes), 'Modified OCR worker: ' + file).toBe(true);
      }
    }
  }, 60_000);
});
