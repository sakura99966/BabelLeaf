import { spawnSync } from 'node:child_process';
import { lstatSync, readFileSync } from 'node:fs';
import { anonymousGitEmail, localMarkers, privacyFindings, privateFile } from './scan.mjs';

const maxBlob = 16 * 1024 * 1024;
const oid = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const zero = /^0+$/;
const checkedDotenv = new Set(['apps/readest-app/.env', 'apps/readest-app/.env.tauri', 'apps/readest-app/.env.tauri.example']);
const decode = new TextDecoder('utf-8', { fatal: true });
const gitEnv = { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0', GIT_NO_REPLACE_OBJECTS: '1' };

function git(args, { optional = false, input } = {}) {
  const result = spawnSync('git', args, { input, env: gitEnv, windowsHide: true, timeout: 30000,
    maxBuffer: maxBlob + 1024, stdio: ['pipe', 'pipe', 'ignore'] });
  if (result.status === 0) return result.stdout;
  if (optional && result.status !== null) return null;
  throw new Error(`unavailable Git operation: ${args[0]}`);
}
const gitText = (args, options) => git(args, options)?.toString('utf8').trim() || '';
const findings = new Set();
let markers;

function inspectText(text, locator, options) {
  for (const issue of privacyFindings(text, markers, options)) findings.add(`${issue} (${locator})`);
}

function inspectIdentity(value, role, locator) {
  const ident = /^(.*?) <([^<>]+)> \d+ [+-]\d{4}$/.exec(value);
  if (!ident || !anonymousGitEmail(ident[2])) findings.add(`${role}-identity (${locator})`);
  if (ident) inspectText(ident[1], `${locator} ${role} name`);
}

const rawDiff = ['--raw', '-z', '--no-abbrev', '--no-renames', '--diff-filter=ACMRTUXB'];
const checkedBlobs = new Set();

function inspectDiff(raw, locator) {
  if (!raw.length) return;
  const records = decode.decode(raw).split('\0');
  if (records.pop() !== '' || records.length % 2 !== 0) throw new Error('unrecognized Git diff records');
  for (let i = 0; i < records.length; i += 2) {
    const path = records[i + 1];
    const fields = records[i].replace(/^:+/, '').split(' ');
    const next = fields.at(-2);
    const mode = fields[(fields.length - 3) / 2];
    if (!path || !oid.test(next) || zero.test(next) || !mode) throw new Error('unmerged or unrecognized Git entry');
    const pathFindings = privacyFindings(path, markers);
    const id = `${locator} entry ${i / 2 + 1}`;
    for (const issue of pathFindings) findings.add(`${issue} in name (${id})`);
    if (privateFile(path) || (/(?:^|\/)\.env(?:\.|$)/i.test(path) && !checkedDotenv.has(path))) {
      findings.add(`local-only-file (${id})`);
      continue;
    }
    if (mode === '160000') {
      findings.add(`submodule pointer requires a separately reviewed upstream update (${id})`);
      continue;
    }
    if (checkedBlobs.has(`${path}\0${next}`)) continue;
    checkedBlobs.add(`${path}\0${next}`);
    const size = Number(gitText(['cat-file', '-s', next]));
    if (!Number.isSafeInteger(size) || size < 0 || size > maxBlob) {
      findings.add(`unreviewed large Git blob (${id})`);
      continue;
    }
    const blob = git(['cat-file', 'blob', next]);
    let text;
    try { text = blob.includes(0) ? null : decode.decode(blob); } catch { text = null; }
    if (text === null) {
      findings.add(`opaque Git blob requires separate content and metadata review (${id})`);
      continue;
    }
    inspectText(text, id, { pnpmMetadata: path === 'pnpm-lock.yaml' || path === 'pnpm-workspace.yaml' });
    if (checkedDotenv.has(path) && text.split(/\r?\n/).some((line) => line.trim() && !line.trimStart().startsWith('#')
      && !/^(?:PDFJS_(?:BUILD|FONTS|STYLE)_PATH|NEXT_PUBLIC_APP_PLATFORM|DBUS_ID)=[a-z0-9_./-]+$/i.test(line))) {
      findings.add(`unapproved build dotenv setting (${id})`);
    }
  }
}

function inspectObject(id, expectedType) {
  const raw = git(['cat-file', expectedType, id]).toString('utf8');
  const end = raw.indexOf('\n\n');
  if (end < 0) throw new Error('malformed Git metadata');
  const headers = raw.slice(0, end).split('\n');
  const header = (key) => headers.find((line) => line.startsWith(`${key} `))?.slice(key.length + 1) || '';
  const name = `${expectedType} ${id.slice(0, 12)}`;
  inspectText(raw.slice(end + 2), `${name} message`);
  if (expectedType === 'commit') {
    for (const role of ['author', 'committer']) inspectIdentity(header(role), role, name);
    // The combined diff checks conflict-resolution changes, not copies from any
    // parent. New parent commits are independently covered by rev-list below.
    inspectDiff(git(['diff-tree', '--root', '--cc', '--no-commit-id', '-r', ...rawDiff, id]), name);
  } else {
    inspectIdentity(header('tagger'), 'tagger', name);
    inspectText(header('tag'), `${name} name`);
    if (header('type') !== 'commit' || !oid.test(header('object'))) throw new Error('annotated tag is not a direct commit reference');
    return header('object');
  }
}

function inspectRange(heads, bases) {
  if (!heads.length) return 0;
  const input = [...new Set(heads), ...[...new Set(bases)].map((base) => `^${base}`)].join('\n') + '\n';
  const commits = gitText(['rev-list', '--max-count=1001', '--stdin'], { input }).split('\n').filter(Boolean);
  if (commits.length > 1000) throw new Error('commit range exceeds audit bound');
  for (const commit of commits) inspectObject(commit, 'commit');
  return commits.length;
}

function inspectPush(remote) {
  if (!remote) throw new Error('missing push destination');
  const updates = readFileSync(0, 'utf8').trim().split('\n').filter(Boolean).map((line) => {
    const parts = line.trim().split(/\s+/);
    if (parts.length !== 4 || !oid.test(parts[1]) || !oid.test(parts[3])) throw new Error('unrecognized pre-push record');
    return parts;
  }).filter((parts) => !zero.test(parts[1]));
  if (!updates.length) return 0;
  const advertised = gitText(['ls-remote', '--refs', '--', remote]).split('\n').filter(Boolean);
  const knownRemote = new Set(advertised.map((line) => line.split('\t')[0]));
  const bases = [];
  for (const ref of knownRemote) {
    if (!oid.test(ref)) throw new Error('invalid advertised Git object');
    const base = gitText(['rev-parse', '--verify', `${ref}^{commit}`], { optional: true });
    if (oid.test(base)) bases.push(base);
  }
  const heads = [];
  for (const [localRef, object, remoteRef] of updates) {
    inspectText(`${localRef} ${remoteRef}`, 'outgoing ref name');
    const type = gitText(['cat-file', '-t', object]);
    if (type === 'commit') heads.push(object);
    else if (type === 'tag') {
      if (knownRemote.has(object)) continue;
      heads.push(inspectObject(object, 'tag'));
    } else throw new Error('push contains a non-commit, non-tag object');
  }
  return inspectRange(heads, bases);
}

try {
  const repo = gitText(['rev-parse', '--show-toplevel']);
  const directConfigured = gitText(['config', '--global', '--get-all', 'user.email'], { optional: true })
    .split(/\r?\n/).filter((item) => item && !anonymousGitEmail(item));
  markers = localMarkers(repo, directConfigured);
  const [mode, first, second] = process.argv.slice(2);
  let commits = 0;
  if (mode === 'staged') {
    for (const role of ['author', 'committer']) inspectIdentity(
      gitText(['var', `GIT_${role.toUpperCase()}_IDENT`], { optional: true }), role, 'effective Git configuration');
    inspectDiff(git(['diff', '--cached', ...rawDiff, '--']), 'staged');
  } else if (mode === 'message' && first && lstatSync(first).size <= maxBlob) {
    inspectText(gitText(['stripspace', '--strip-comments'], { input: readFileSync(first) }), 'commit message');
  } else if (mode === 'range' && oid.test(first) && oid.test(second) && !zero.test(first) && !zero.test(second)) {
    commits = inspectRange([second], [first]);
  } else if (mode === 'push') {
    commits = inspectPush(first);
  } else throw new Error('expected staged, message, range, or push with valid arguments');
  if (findings.size) {
    for (const issue of findings) console.error(`Privacy check blocked: ${issue}`);
    process.exitCode = 1;
  } else console.log(`Repository privacy check passed (${mode}; ${commits} commits, ${checkedBlobs.size} blobs).`);
} catch {
  // Native Git errors, paths, filenames and values are deliberately not echoed.
  console.error('Repository privacy check could not establish coverage; operation blocked. See docs/PRIVACY_CHECKS.md.');
  process.exitCode = 1;
}
