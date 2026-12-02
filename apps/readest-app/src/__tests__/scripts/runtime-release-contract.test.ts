import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { expect, it } from 'vitest';
import { verifyRuntimeVendorEvidence } from '../../../../../scripts/runtime-vendors.mjs';
import { RUNTIME_VENDORS } from '../../../../../scripts/runtime-vendor-policy.mjs';

const root = resolve(process.cwd(), '../..');
const read = (path: string) => readFileSync(resolve(root, path), 'utf8');

it('disables PDF document scripting at the annotation-layer boundary', () => {
  const source = read('packages/foliate-js/pdf.js');
  expect(source).toMatch(/AnnotationLayer[\s\S]*?render\(\{[\s\S]*?enableScripting:\s*false/);
  expect(source).toMatch(/AnnotationLayer[\s\S]*?render\(\{[\s\S]*?hasJSActions:\s*false/);
});

it('reproducibly disposes the PDF.js loading task and awaits comic extraction teardown', () => {
  const source = read('packages/foliate-js/pdf.js');
  expect(source).toContain('return pdf.loadingTask.destroy()');
  expect(source).toContain(
    "await page.render({ canvasContext, viewport, intent: 'print' }).promise",
  );
  expect(source).not.toMatch(/\bpdf\.destroy\(\)/);
  const owner = read('apps/readest-app/src/app/reader/components/ComicWorkspaceDialog.tsx');
  expect(owner).toContain('await book.destroy?.();');
});

it('requires verified copied-runtime evidence before declaring SBOM source completeness', () => {
  const source = read('scripts/generate-sbom.mjs');
  expect(source).toContain('verifyRuntimeVendorEvidence');
  expect(source).toContain('...runtimeGaps');
  expect(source).toContain('...runtimeComponents');
  expect(source).toContain('babelleaf.runtime.assets');
});

it('checks final static-output copies before every production build can be embedded by Tauri', () => {
  const manifest = JSON.parse(read('apps/readest-app/package.json')) as {
    scripts: Record<string, string>;
  };
  for (const name of ['build', 'build-web', 'build-tauri']) {
    expect(manifest.scripts[name]).toContain('&& pnpm check:all');
  }
});

it('rewrites only the audited browser module source URLs and refuses an upstream byte change', () => {
  const appRequire = createRequire(resolve(root, 'apps/readest-app/package.json'));
  const foliateRequire = createRequire(resolve(root, 'packages/foliate-js/package.json'));
  const loader = appRequire(resolve(root, 'scripts/privacy/browser-module-url-loader.cjs')) as (
    this: { resourcePath: string },
    source: string,
  ) => string;
  const pdfPath = foliateRequire.resolve('pdfjs-dist/legacy/build/pdf.min.mjs');
  const publicPdf = resolve(root, 'apps/readest-app/public/vendor/pdfjs/pdf.min.mjs');
  const zipPath = resolve(dirname(appRequire.resolve('@zip.js/zip.js')), 'lib/zip-core-base.js');
  for (const [resourcePath, lockedSource, portable] of [
    [pdfPath, pdfPath, '__babelleaf_pdfjs__'],
    [publicPdf, pdfPath, '__babelleaf_pdfjs__'],
    [zipPath, zipPath, 'globalThis.document?.baseURI ?? globalThis.location?.href'],
  ] as const) {
    const original = readFileSync(lockedSource, 'utf8');
    const context = { resourcePath };
    const rewritten = loader.call(context, original);
    expect(original.includes('import.meta.url')).toBe(true);
    expect(rewritten.includes('import.meta.url')).toBe(false);
    expect(rewritten.includes(portable)).toBe(true);
    expect(() => loader.call(context, original + '\n')).toThrow('Pinned browser module changed');
  }
});

it('does not launch Windows command shims through dotenv', () => {
  const { scripts } = JSON.parse(read('apps/readest-app/package.json')) as {
    scripts: Record<string, string>;
  };
  for (const [name, command] of Object.entries(scripts).filter(([, value]) =>
    value.includes('dotenv '),
  )) {
    expect(command, name).toMatch(
      /\bdotenv [^&]+ -- node (?:node_modules\/|\.\.\/\.\.\/scripts\/)/,
    );
  }
});

it('reconciles all installed runtime copies, notices, versions and hashes', async () => {
  const manifest = await verifyRuntimeVendorEvidence(root);
  expect(manifest.components.map((component: { id: string }) => component.id).sort()).toEqual([
    'inter',
    'jieba',
    'onnxruntime',
    'pdfjs',
    'pdfjs-styles',
    'simplecc',
    'tesseract',
  ]);
  expect(manifest.assets.length).toBeGreaterThan(200);
  expect(
    manifest.assets.some(
      (asset: { path: string }) => asset.path === 'vendor/onnxruntime/ThirdPartyNotices.txt',
    ),
  ).toBe(true);
});

it('binds path-redacted WASM copies to their exact upstream input and output hashes', async () => {
  const manifest = await verifyRuntimeVendorEvidence(root);
  const assets = manifest.assets.filter((asset: { path: string }) =>
    /\/(?:simplecc_wasm_bg|jieba_rs_wasm_bg|tesseract-core(?:-fallback)?)\.wasm$/.test(asset.path),
  );
  expect(assets).toHaveLength(4);
  for (const asset of assets) {
    expect(asset.transform?.name).toBe('wasm-build-path-redaction-v1');
    expect(asset.sha256).not.toBe(asset.sourceSha256);
  }
});

it('retains native process-interruption qualification for ordinary book annotations', () => {
  const runner = read('apps/readest-app/scripts/test-windows-crash-recovery.mjs');
  const fixture = read('apps/readest-app/src/__tests__/fixtures/native-crash.ts');
  for (const phase of ['config-before-main', 'config-after-main', 'recover-config']) {
    expect(runner.includes(phase)).toBe(true);
    expect(fixture.includes(phase)).toBe(true);
  }
});

it('builds notices without requiring the uninitialized OpenCC development submodule', () => {
  const simplecc = RUNTIME_VENDORS.find((vendor) => vendor.id === 'simplecc');
  expect(JSON.stringify(simplecc?.sources)).not.toContain('packages/simplecc-wasm/OpenCC/');
  expect(JSON.stringify(simplecc?.sources)).toContain('licenses/runtime/OpenCC-');
});

it('archives only successfully installed and hash-verified Windows candidates with a strict SBOM', () => {
  const workflow = read('.github/workflows/pull-request.yml');
  const verify = workflow.indexOf(
    '- name: verify packaged UI hydration and embedded runtime hashes',
  );
  const archive = workflow.indexOf('- name: archive verified Windows candidate');
  const upload = workflow.indexOf('- name: upload verified Windows candidate');
  expect(archive).toBeGreaterThan(verify);
  expect(upload).toBeGreaterThan(archive);
  const step = workflow.slice(archive, upload);
  expect(step).toContain('$probe.executableSha256');
  expect(step).toContain('$probe.probeSourceCommit');
  expect(step).toContain('success.txt');
  expect(step).toContain('generate-sbom.mjs --strict --artifact');
  expect(step).toContain('candidate-inventory.json');
  expect(step).toContain('Get-CandidateSha256');
  expect(step).toContain('$env:RUNNER_TEMP');
  expect(step).toContain('scripts/privacy/windows-package.mjs');
  expect(step).toContain('scripts/privacy/windows-evidence.mjs');
  expect(workflow.slice(upload, workflow.indexOf('  windows_browser_tests:'))).toContain(
    'if-no-files-found: error',
  );
  expect(workflow).not.toContain('upload installer smoke failure logs');
  expect(workflow).not.toContain('path: target/windows-crash-recovery/result.json');
});

it('requires the installed executable to match the exact build before accepting its launch', () => {
  const installer = read('apps/readest-app/scripts/test-windows-installer.ps1');
  const check = installer.indexOf('Installed executable hash differs from the built candidate');
  expect(check).toBeGreaterThan(0);
  expect(check).toBeLessThan(installer.indexOf('$applicationProcess = Start-Process'));
  expect(installer).toContain('--built $builtExecutable --installed $applicationPath');
  expect(installer).toContain('Installed executable SHA256: $installedExecutableHash');
});

it('does not require Get-FileHash from a legacy child PowerShell module path', () => {
  const installer = read('apps/readest-app/scripts/test-windows-installer.ps1');
  expect(installer).not.toContain('Get-FileHash');
  expect(installer).toContain('$binaryIdentity.installedSha256');
  expect(installer).toContain('$binaryIdentity.markerReplacements -ne 1');
});

it('prepares the complete locked target graph before a cold-cache release build', () => {
  const workflow = read('.github/workflows/pull-request.yml');
  const prepare = workflow.indexOf('- name: prepare locked Windows SBOM dependencies');
  const build = workflow.indexOf('- name: build unsigned Windows x64 NSIS installer');
  expect(prepare).toBeGreaterThan(0);
  expect(prepare).toBeLessThan(build);
  const step = workflow.slice(prepare, build);
  expect(step).toContain('cargo fetch --locked --target x86_64-pc-windows-msvc');
  expect(step).toContain('cargo metadata --format-version 1 --locked --offline');
  expect(step).toContain('--filter-platform x86_64-pc-windows-msvc');
  expect(step).toContain('if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }');
});

it('keeps diagnostics for a rejected strict SBOM off public artifacts', () => {
  const workflow = read('.github/workflows/pull-request.yml');
  const start = workflow.indexOf('- name: archive verified Windows candidate');
  const archive = workflow.slice(start, workflow.indexOf('  windows_browser_tests:', start));
  const runnerTemporary = '$' + '{{ runner.temp }}';
  expect(archive).toContain('Strict package SBOM generation failed.');
  expect(archive).toContain('sbom-private.log');
  expect(archive).not.toContain('if: failure()');
  expect(archive).not.toContain(`${runnerTemporary}/babelleaf-windows-metadata.json`);
});

it('pins the copied font notice to the same LF bytes as its licensed source', () => {
  expect(read('.gitattributes')).toContain('apps/readest-app/public/fonts/OFL.txt text eol=lf');
  expect(read('apps/readest-app/public/fonts/OFL.txt')).toBe(
    read('licenses/runtime/Inter-4.001-OFL.txt'),
  );
});
