import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fingerprintKinds, localMarkerEntries, privacyFindings, privateFile } from './scan.mjs';
import { containsWasmBuildPath } from './wasm-build-paths.mjs';

const mib = 1024 * 1024;

export function verifyFrontendPrivacy(directory, entries) {
  const findings = new Set();
  const fingerprintSources = new Set();
  const records = entries.map((entry) => typeof entry === 'string' ? { kind: 'explicit-marker', value: entry } : entry);
  const markers = records.map(({ value }) => value);
  let files = 0;
  let bytes = 0;
  function visit(relative = '') {
    const path = relative ? join(directory, relative) : directory;
    const stat = lstatSync(path);
    if (stat.isSymbolicLink()) throw new Error('Embedded frontend links are not allowed');
    if (stat.isDirectory()) {
      for (const child of readdirSync(path)) visit(relative ? `${relative}/${child}` : child);
      return;
    }
    bytes += stat.size;
    if (!stat.isFile() || ++files > 4096 || stat.size > 64 * mib || bytes > 256 * mib) {
      throw new Error('Embedded frontend audit bound exceeded');
    }
    if (privateFile(relative) || /(?:\.map$|(?:^|\/)\.env(?:\.|$))/i.test(relative)) findings.add('debug-or-local-file');
    const buffer = readFileSync(path);
    if (/\.wasm$/i.test(relative) && containsWasmBuildPath(buffer)) findings.add('wasm-build-path');
    for (const value of [relative, buffer.toString('utf8'), buffer.toString('utf16le'), buffer.subarray(1).toString('utf16le')]) {
      // Generic file-URL handling and virtual filesystem literals are not
      // workstation identities. For compiled WASM use the dedicated check.
      for (const finding of privacyFindings(value, markers, { binary: true })) {
        if (finding !== 'absolute-machine-path') findings.add(finding);
        if (finding === 'local-fingerprint') {
          for (const kind of fingerprintKinds(value, records)) fingerprintSources.add(kind);
        }
      }
    }
  }
  visit();
  if (!files) throw new Error('No embedded frontend files to verify');
  return { files, bytes, findings: [...findings].sort(), fingerprintSources: [...fingerprintSources].sort() };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const root = fileURLToPath(new URL('../../', import.meta.url));
    const result = verifyFrontendPrivacy(join(root, 'apps/readest-app/out'), localMarkerEntries(root));
    if (result.findings.length) {
      console.error(`Embedded frontend privacy blocked: ${result.findings.join(', ')}`);
      if (result.fingerprintSources.length) console.error(`Embedded frontend fingerprint sources: ${result.fingerprintSources.join(', ')}`);
      process.exitCode = 1;
    } else console.log(`Embedded frontend privacy verified: ${result.files} files, ${result.bytes} bytes.`);
  } catch {
    console.error('Embedded frontend privacy coverage incomplete; build blocked.');
    process.exitCode = 1;
  }
}
