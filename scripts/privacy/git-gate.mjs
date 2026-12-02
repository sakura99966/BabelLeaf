import { spawnSync } from 'node:child_process';
import { lstatSync, readFileSync } from 'node:fs';
import { anonymousGitEmail, localMarkers, privacyFindings, privateFile } from './scan.mjs';
import { verifyHistoryTransition } from './history-transition.mjs';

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
const mainRef = 'refs/heads/main';
const reviewRef = 'refs/heads/codex/history-identity-validation';
let identityTransition;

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

function inspectIdentityPush(remote, updates, legacyAddresses) {
  if (!updates.length || legacyAddresses.length !== 1) throw new Error('Identity cutover requires one verified legacy identity');
  const advertised = new Map();
  for (const line of gitText(['ls-remote', '--refs', '--heads', '--tags', '--', remote]).split('\n').filter(Boolean)) {
    const [object, ref, ...rest] = line.split('\t');
    if (rest.length || !oid.test(object) || zero.test(object) || !/^refs\/(?:heads|tags)\/\S+$/.test(ref)
      || advertised.has(ref)) throw new Error('Unverified remote cutover refs');
    advertised.set(ref, object);
  }
  const main = advertised.get(mainRef);
  if (!main) throw new Error('Remote main required for identity cutover');
  const seen = new Set();
  for (const [localRef, after, ref] of updates) {
    if (zero.test(after) || seen.has(ref)) throw new Error('Unexpected cutover ref action');
    seen.add(ref);
    inspectText(localRef + ' ' + ref, 'identity cutover ref name');
  }
  let pairs;
  if (updates.length === 1 && updates[0][2] === reviewRef && zero.test(updates[0][3]) && !advertised.has(reviewRef)) {
    pairs = [{ before: main, after: updates[0][1], type: 'commit' }];
  } else {
    const preview = advertised.get(reviewRef);
    const mainUpdate = updates.find((entry) => entry[2] === mainRef);
    if (!preview || mainUpdate?.[1] !== preview || updates.length !== advertised.size - 1) {
      throw new Error('Entire branch and tag cutover must match the hosted preview');
    }
    pairs = updates.map(([, after, ref, before]) => {
      if (ref === reviewRef || advertised.get(ref) !== before || after === before) throw new Error('Unverified cutover ref pair');
      const type = gitText(['cat-file', '-t', before]);
      if (!['commit', 'tag'].includes(type) || (ref.startsWith('refs/heads/') && type !== 'commit')) {
        throw new Error('Unexpected cutover object type');
      }
      return { before, after, type };
    });
  }
  identityTransition = verifyHistoryTransition({
    git,
    pairs,
    expectedSourceEmail: legacyAddresses[0],
    allowedReplacementEmails: [gitText(['config', '--local', '--get-all', 'user.email'])],
  });
  return identityTransition.commits;
}

function inspectHistoryEvent() {
  const eventFile = process.env.GITHUB_EVENT_PATH;
  const actor = process.env.GITHUB_ACTOR ?? '';
  const actorId = process.env.GITHUB_ACTOR_ID ?? '';
  if (process.env.GITHUB_ACTIONS !== 'true' || !eventFile || lstatSync(eventFile).size > 2 * 1024 * 1024
    || !/^[a-z0-9][a-z0-9-]{0,38}$/i.test(actor) || !/^[1-9]\d{0,19}$/.test(actorId)) {
    throw new Error('Verified hosted identity event required');
  }
  const event = JSON.parse(readFileSync(eventFile, 'utf8'));
  if (event.repository?.full_name !== process.env.GITHUB_REPOSITORY
    || String(event.repository?.owner?.id) !== actorId || String(event.sender?.id) !== actorId) {
    throw new Error('Only the repository owner may validate an identity cutover');
  }
  const after = gitText(['rev-parse', 'HEAD']);
  if (!oid.test(after) || process.env.GITHUB_SHA !== after) throw new Error('Unknown hosted cutover source');
  let before;
  if (process.env.GITHUB_EVENT_NAME === 'workflow_dispatch' && process.env.GITHUB_REF === reviewRef
    && [reviewRef, reviewRef.slice('refs/heads/'.length)].includes(event.ref)) {
    before = gitText(['rev-parse', '--verify', 'refs/remotes/origin/main^{commit}']);
  } else if (process.env.GITHUB_EVENT_NAME === 'push' && event.ref === mainRef && process.env.GITHUB_REF === mainRef
    && event.forced === true && event.deleted === false && event.created === false && event.after === after) {
    before = event.before;
  } else throw new Error('This hosted event cannot perform an identity cutover');
  if (!oid.test(before) || zero.test(before)) throw new Error('Missing prior hosted commit');
  if (gitText(['cat-file', '-t', before], { optional: true }) !== 'commit') {
    git(['fetch', '--no-tags', '--no-write-fetch-head', 'origin', before]);
  }
  identityTransition = verifyHistoryTransition({
    git,
    pairs: [{ before, after, type: 'commit' }],
    allowedReplacementEmails: [
      [actorId + '+' + actor, 'users.noreply.github.com'].join('@'),
      [actor, 'users.noreply.github.com'].join('@'),
    ],
  });
  return identityTransition.commits;
}

function inspectPush(remote, legacyAddresses) {
  if (!remote) throw new Error('missing push destination');
  const updates = readFileSync(0, 'utf8').trim().split('\n').filter(Boolean).map((line) => {
    const parts = line.trim().split(/\s+/);
    if (parts.length !== 4 || !oid.test(parts[1]) || !oid.test(parts[3])) throw new Error('unrecognized pre-push record');
    return parts;
  });
  if (process.env.BABELLEAF_PRIVACY_IDENTITY_ONLY === '1') return inspectIdentityPush(remote, updates, legacyAddresses);
  const existingUpdates = updates.filter((parts) => !zero.test(parts[1]));
  if (!existingUpdates.length) return 0;
  const advertised = gitText(['ls-remote', '--refs', '--', remote]).split('\n').filter(Boolean);
  const knownRemote = new Set(advertised.map((line) => line.split('\t')[0]));
  const bases = [];
  for (const ref of knownRemote) {
    if (!oid.test(ref)) throw new Error('invalid advertised Git object');
    const base = gitText(['rev-parse', '--verify', `${ref}^{commit}`], { optional: true });
    if (oid.test(base)) bases.push(base);
  }
  const heads = [];
  for (const [localRef, object, remoteRef] of existingUpdates) {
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
  } else if (mode === 'history-event' && !first) {
    commits = inspectHistoryEvent();
  } else if (mode === 'push') {
    commits = inspectPush(first, [...new Set(directConfigured.map((email) => email.trim().toLowerCase()).filter(Boolean))]);
  } else throw new Error('unexpected privacy gate invocation');
  if (findings.size) {
    for (const issue of findings) console.error(`Privacy check blocked: ${issue}`);
    process.exitCode = 1;
  } else if (identityTransition) {
    console.log('Repository privacy check passed (identity-only; ' + identityTransition.commits
      + ' commits, ' + identityTransition.tags + ' tags, ' + identityTransition.identities + ' roles; no tree changes).');
  } else console.log(`Repository privacy check passed (${mode}; ${commits} commits, ${checkedBlobs.size} blobs).`);
} catch {
  // Native Git errors, paths, filenames and values are deliberately not echoed.
  console.error('Repository privacy check could not establish coverage; operation blocked. See docs/PRIVACY_CHECKS.md.');
  process.exitCode = 1;
}
