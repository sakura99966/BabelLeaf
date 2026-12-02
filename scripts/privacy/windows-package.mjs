import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, lstatSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { compareNsisExecutable } from '../../apps/readest-app/scripts/nsis-binary-identity.mjs';
import { localMarkers, nsisOuterPathEvidence, privacyFindings } from './scan.mjs';

const mib = 1024 * 1024;
const maxSize = 450 * mib;
const names = [
  '$PLUGINSDIR/System.dll', '$PLUGINSDIR/modern-wizard.bmp', '$PLUGINSDIR/nsDialogs.dll',
  '$PLUGINSDIR/nsis_tauri_utils.dll', '$PLUGINSDIR/StartMenu.dll',
  '$TEMP/MicrosoftEdgeWebView2RuntimeInstaller.exe', 'babelleaf.exe', 'uninstall.exe',
];
const allowedNames = new Map(names.map((name) => [name.toLowerCase(), name]));
// With some solid NSIS archives, 7-Zip reports an offset-derived size for the
// stock StartMenu plugin. Only the exact reviewed plugin may use this exception.
const startMenuSha256 = 'fe330320459637d8dd2b5d84d07925c38ec264152ffd3b1760a4d44d76536caa';

export function parseNsisList(list) {
  const seen = new Set();
  const entries = list.trim().split(/\r?\n\s*\r?\n/).map((record) => {
    const paths = [...record.matchAll(/^Path = (.+)\r?$/gm)];
    const sizes = [...record.matchAll(/^Size = (\d+)\r?$/gm)];
    const raw = paths[0]?.[1];
    const key = raw?.replaceAll('\\', '/').toLowerCase();
    if (paths.length !== 1 || sizes.length > 1 || !allowedNames.has(key) || seen.has(key)) {
      throw new Error('unknown, unsafe or duplicate NSIS member');
    }
    seen.add(key);
    const size = sizes[0] ? Number(sizes[0][1]) : null;
    if (size !== null && (!Number.isSafeInteger(size) || size <= 0 || size > maxSize)) {
      throw new Error('invalid NSIS member size');
    }
    return { name: allowedNames.get(key), raw, size };
  });
  return entries;
}

export function validateProductPe(bytes) {
  // Locate the actual CodeView directory; do not rely on a strings match for RSDS.
  if (bytes.length < 64 || bytes.toString('ascii', 0, 2) !== 'MZ') throw new Error('invalid product PE');
  const pe = bytes.readUInt32LE(60);
  if (pe + 24 > bytes.length || bytes.readUInt32LE(pe) !== 0x4550) throw new Error('invalid product PE signature');
  const sections = bytes.readUInt16LE(pe + 6);
  const opt = pe + 24;
  const optSize = bytes.readUInt16LE(pe + 20);
  const sectionTable = opt + optSize;
  if (sections < 1 || sections > 96 || sectionTable + 40 * sections > bytes.length || optSize < 112) {
    throw new Error('invalid product PE headers');
  }
  if (bytes.readUInt32LE(pe + 12)) throw new Error('product PE contains a COFF symbol table');
  const magic = bytes.readUInt16LE(opt);
  const directoryStart = magic === 0x20b ? 112 : magic === 0x10b ? 96 : 0;
  if (!directoryStart || optSize < directoryStart + 56) throw new Error('invalid product PE data directory');
  const rva = bytes.readUInt32LE(opt + directoryStart + 48);
  const size = bytes.readUInt32LE(opt + directoryStart + 52);
  let debug = -1;
  for (let i = 0; i < sections; i++) {
    const start = sectionTable + 40 * i;
    const section = bytes.toString('ascii', start, start + 8).replace(/\0.*$/, '');
    if (/^\.z?debug/i.test(section)) throw new Error('product PE contains inline debug sections');
    const address = bytes.readUInt32LE(start + 12);
    const length = bytes.readUInt32LE(start + 16);
    const offset = bytes.readUInt32LE(start + 20);
    if (rva >= address && rva + size <= address + length) debug = offset + rva - address;
  }
  if (!rva && !size) return 0;
  if (!rva || !size || size % 28 || debug < 0 || debug + size > bytes.length) {
    throw new Error('invalid product PE debug directory');
  }
  let codeView = 0;
  for (let entry = debug; entry < debug + size; entry += 28) {
    if (bytes.readUInt32LE(entry + 12) !== 2) continue;
    const length = bytes.readUInt32LE(entry + 16);
    const offset = bytes.readUInt32LE(entry + 24);
    if (length < 17 || offset + length > bytes.length) throw new Error('invalid product CodeView entry');
    const signature = bytes.toString('ascii', offset, offset + 4);
    const start = offset + (signature === 'RSDS' ? 24 : signature === 'NB10' ? 16 : length);
    const terminator = bytes.indexOf(0, start);
    if (terminator < start || terminator >= offset + length
      || !/^[a-z0-9_.-]+\.pdb$/i.test(bytes.toString('utf8', start, terminator))) {
      throw new Error('CodeView reference is not a PDB basename');
    }
    codeView++;
  }
  return codeView;
}

export function inspectPackageBlock(bytes, markers, { outerNsis = false } = {}) {
  let incompleteAgentRoots = 0;
  let path;
  for (const [encoding, value] of [
    ['utf8', bytes.toString('utf8')],
    ['utf16-even', bytes.toString('utf16le')],
    ['utf16-odd', bytes.subarray(1).toString('utf16le')],
  ]) {
    const issues = privacyFindings(value, markers, { binary: true });
    // Exact fingerprints and credential patterns are checked in every encoding,
    // including in the raw archive and near an otherwise generic agent root.
    const specific = issues.find((issue) => issue !== 'absolute-machine-path');
    if (specific) return { issue: specific, incompleteAgentRoots };
    if (!issues.includes('absolute-machine-path')) continue;
    if (!outerNsis) return { issue: 'absolute-machine-path', incompleteAgentRoots };
    const evidence = nsisOuterPathEvidence(value);
    incompleteAgentRoots += evidence.incompleteAgentRoots;
    if (evidence.kind && !path) path = { encoding, kind: evidence.kind };
  }
  return { issue: path ? 'absolute-machine-path' : null, path, incompleteAgentRoots };
}

async function inspectBytes(stream, markers, { retain = false, label, onOuterAgentRoots } = {}) {
  const hash = createHash('sha256');
  const parts = [];
  let size = 0;
  let incompleteAgentRoots = 0;
  let tail = Buffer.alloc(0);
  const outerNsis = label === 'NSIS container';
  const fingerprints = markers.flatMap((marker) => [...new Set([marker, marker.replaceAll('\\', '/'), marker.replaceAll('/', '\\')])])
    .filter((marker) => marker.length >= 4);
  for await (const block of stream) {
    size += block.length;
    if (size > (retain ? 128 * mib : maxSize)) throw new Error('binary exceeds privacy size bound');
    hash.update(block);
    if (retain) parts.push(block);
    const bytes = Buffer.concat([tail, block]);
    const observed = inspectPackageBlock(bytes, fingerprints, { outerNsis });
    incompleteAgentRoots += observed.incompleteAgentRoots;
    if (observed.issue) {
      const error = new Error(`${observed.issue} in ${label}`);
      if (observed.path) {
        error.safePathEvidence = { ...observed.path, readMiB: Math.floor((size - block.length) / mib) };
      }
      throw error;
    }
    tail = bytes.subarray(Math.max(0, bytes.length - mib / 1024 * 4));
  }
  if (!size) throw new Error(`empty ${label}`);
  if (outerNsis && incompleteAgentRoots) onOuterAgentRoots?.(incompleteAgentRoots);
  return { bytes: size, sha256: hash.digest('hex'), ...(retain && { codeViewBasenames: validateProductPe(Buffer.concat(parts)) }) };
}

function plainFile(path) {
  const file = lstatSync(path);
  if (!file.isFile() || file.isSymbolicLink() || file.size <= 0 || file.size > maxSize) {
    throw new Error('expected a bounded regular file');
  }
}

export async function verifyWindowsPackage(installer, binary, sevenZip, markers, { bareBuild = false, onOuterAgentRoots } = {}) {
  plainFile(installer);
  plainFile(binary);
  plainFile(sevenZip);
  const list = spawnSync(sevenZip, ['l', '-tNsis', '-slt', '-ba', '-sccUTF-8', '--', installer], {
    stdio: ['ignore', 'pipe', 'ignore'], encoding: 'utf8', windowsHide: true, timeout: 60000, maxBuffer: 128 * 1024,
  });
  if (list.status !== 0) throw new Error('could not enumerate NSIS members');
  const entries = parseNsisList(list.stdout);
  if (entries.length !== allowedNames.size) throw new Error('incomplete NSIS allowlist');
  // Fail on first-party build fingerprints before scanning the large runtime.
  entries.sort((a, b) => Number(b.name === 'babelleaf.exe') - Number(a.name === 'babelleaf.exe'));
  const members = [];
  for (const entry of entries) {
    const child = spawn(sevenZip, ['x', '-tNsis', '-so', '-bd', '-bso0', '-bsp0', '-bse0', '-spd', '--', installer, entry.raw], {
      stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true,
    });
    const closed = new Promise((done) => { child.once('error', () => done(null)); child.once('close', done); });
    const timeout = setTimeout(() => child.kill(), 180000);
    let checked;
    try {
      checked = await inspectBytes(child.stdout, markers, { retain: entry.name === 'babelleaf.exe', label: entry.name });
    } catch (error) {
      child.kill();
      await closed;
      throw error;
    } finally { clearTimeout(timeout); }
    const reviewedSizeHint = entry.name === '$PLUGINSDIR/StartMenu.dll' && checked.sha256 === startMenuSha256;
    if (await closed !== 0 || (entry.size !== null && entry.size !== checked.bytes && !reviewedSizeHint)) {
      throw new Error('incomplete NSIS member extraction');
    }
    members.push({ member: entry.name, ...checked,
      ...(reviewedSizeHint && entry.size !== checked.bytes && { listedSizeWasOnlyAHint: true }) });
  }
  const checkedBinary = await inspectBytes(createReadStream(binary, { highWaterMark: mib }), markers, {
    retain: true, label: bareBuild ? 'built executable' : 'installed executable',
  });
  let expected = checkedBinary.sha256;
  if (bareBuild) {
    // Local unsigned diagnostic only. This proves the packaged bytes are the
    // build after Tauri's one marker substitution, not that it installed.
    const raw = readFileSync(binary);
    const identity = compareNsisExecutable(raw, raw);
    if (identity.builtSha256 !== checkedBinary.sha256) throw new Error('build changed during inspection');
    expected = identity.expectedNsisSha256;
  }
  if (members.find((entry) => entry.member === 'babelleaf.exe').sha256 !== expected) {
    throw new Error('embedded executable differs from the supplied binary identity');
  }
  const outer = await inspectBytes(createReadStream(installer, { highWaterMark: mib }), markers, { label: 'NSIS container', onOuterAgentRoots });
  return { schemaVersion: 1, passed: true, installer: outer,
    ...(bareBuild ? { builtExecutable: checkedBinary } : { installedExecutable: checkedBinary }), members };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const [installer, binary, extractor, report, mode] = process.argv.slice(2);
    if (!installer || !binary || !extractor || !report || (mode && mode !== '--bare-build')) throw new Error('invalid inputs');
    const root = fileURLToPath(new URL('../../', import.meta.url)).replace(/[\\/]$/, '');
    const result = await verifyWindowsPackage(resolve(installer), resolve(binary), resolve(extractor), localMarkers(root), {
      bareBuild: mode === '--bare-build',
      onOuterAgentRoots: (count) => console.log(`NSIS outer scan: ${count} incomplete generic agent-root observations, not paths.`),
    });
    writeFileSync(report, `${JSON.stringify(result, null, 2)}\n`, { flag: 'wx' });
    console.log(mode ? 'Windows package privacy check passed: eight members and exact built-EXE identity (not installation).'
      : 'Windows package privacy check passed: exact installer, eight members and installed-EXE identity.');
  } catch (error) {
    // Only emit static categories and allowlisted member names, never paths.
    const category = /^(credential-shaped-content|absolute-machine-path|local-fingerprint) in (.+)$/.exec(error.message);
    const label = category && (names.includes(category[2]) || ['built executable', 'installed executable', 'NSIS container'].includes(category[2]));
    console.error(label ? `Package privacy check blocked: ${category[1]} in ${category[2]}.`
      : 'Package privacy check blocked: invalid inventory, debug data, extraction, or binary identity. See docs/PRIVACY_CHECKS.md.');
    const evidence = error.safePathEvidence;
    if (category?.[2] === 'NSIS container' &&
      ['utf8', 'utf16-even', 'utf16-odd'].includes(evidence?.encoding) &&
      ['agent-path', 'file-url', 'windows-user-path', 'unc-path', 'other-machine-path'].includes(evidence?.kind) &&
      Number.isInteger(evidence.readMiB) && evidence.readMiB >= 0 && evidence.readMiB < maxSize / mib) {
      console.error(`NSIS outer path classification: ${evidence.encoding}, ${evidence.kind}, read-block=${evidence.readMiB}.`);
    }
    process.exitCode = 1;
  }
}
