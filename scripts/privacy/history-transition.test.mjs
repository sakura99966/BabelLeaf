import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { verifyHistoryTransition } from './history-transition.mjs';

const legacy = ['fixture.writer', 'example.org'].join('@');
const replacement = ['123+fixture', 'users.noreply.github.com'].join('@');
const thirdParty = ['42+contributor', 'users.noreply.github.com'].join('@');
const stamp = '1700000000 +0000';
const reviewRef = 'refs/heads/codex/history-identity-validation';
const gate = fileURLToPath(new URL('./git-gate.mjs', import.meta.url));

function fixture(t) {
  const base = realpathSync(tmpdir());
  const path = mkdtempSync(join(base, 'babelleaf-history-test-'));
  t.after(() => {
    if (!/^babelleaf-history-test-[a-z0-9]+$/i.test(relative(base, realpathSync(path)))) {
      throw new Error('Unsafe history rehearsal cleanup target');
    }
    rmSync(path, { recursive: true, force: true });
  });
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^GIT_/i.test(name)));
  const git = (args, { input } = {}) => {
    const result = spawnSync('git', args, { cwd: path, input, env, windowsHide: true });
    assert.equal(result.status, 0, 'Git fixture operation failed: ' + args[0]);
    return result.stdout;
  };
  const text = (args, input) => git(args, { input }).toString('ascii').trim();
  git(['init', '--initial-branch=main']);
  const emptyTree = text(['mktree'], '');
  const blob = text(['hash-object', '-w', '--stdin'], 'generated example\n');
  const changedTree = text(['mktree'], '100644 blob ' + blob + '\tfixture.txt\n');
  const header = (kind, email, name, timestamp = stamp) =>
    kind + ' ' + (name ?? (email === replacement ? 'BabelLeaf Maintainer' : 'Fixture Writer'))
      + ' <' + email + '> ' + timestamp;
  const hash = (kind, lines, message) => text(['hash-object','-w','-t',kind,'--stdin'], lines.join('\n') + '\n\n' + message);
  const commit = ({
    tree = emptyTree, parents = [], author = legacy, committer = legacy, committerName,
    message = 'Preserved test commit\n', timestamp = stamp, signed = false,
  } = {}) => hash('commit', [
    'tree ' + tree, ...parents.map((parent) => 'parent ' + parent),
    header('author', author, undefined, timestamp), header('committer', committer, committerName, timestamp),
    ...(signed ? ['gpgsig generated test metadata', ' continuation'] : []),
  ], message);
  const tag = (target, email, message = 'Archived test label\n') => hash('tag', [
    'object ' + target, 'type commit', 'tag version-fixture', header('tagger', email),
  ], message);
  const pair = (before, after, type = 'commit') => ({ before, after, type });
  const verify = (pairs, options = {}) => verifyHistoryTransition({
    git, pairs, expectedSourceEmail: legacy, allowedReplacementEmails: [replacement], ...options,
  });
  const oldRoot = commit({ signed: true, committer: thirdParty });
  const newRoot = commit({ author: replacement, committer: thirdParty });
  return { git, commit, tag, pair, verify, oldRoot, newRoot, changedTree, path, env };
}

test('identity-only proof preserves exact trees, parents, messages and unrelated roles', (t) => {
  const { commit, tag, pair, verify, oldRoot, newRoot } = fixture(t);
  const oldHead = commit({ parents: [oldRoot] });
  const newHead = commit({ parents: [newRoot], author: replacement, committer: replacement });
  assert.deepEqual(verify([pair(oldHead, newHead), pair(tag(oldHead, legacy), tag(newHead, replacement), 'tag')]), {
    commits: 2, tags: 1, identities: 4,
  });
});

test('identity-only proof denies any change to content, timestamps, messages or other contributors', (t) => {
  const { commit, pair, verify, oldRoot, newRoot, changedTree } = fixture(t);
  for (const edited of [
    { tree: changedTree }, { message: 'An added message\n' }, { timestamp: '1700000100 +0000' },
    { committer: replacement }, { committerName: 'Changed Unrelated Name' }, { signed: true },
  ]) {
    const wrong = commit({ author: replacement, committer: thirdParty, ...edited });
    assert.throws(() => verify([pair(oldRoot, wrong)]));
  }
  assert.throws(() => verify([pair(oldRoot, newRoot)], { expectedSourceEmail: ['different', 'example.org'].join('@') }));
  assert.throws(() => verify([pair(oldRoot, newRoot)], { allowedReplacementEmails: [thirdParty] }));
});

test('identity-only proof denies split graphs, parent changes, and a retained legacy reference', (t) => {
  const { commit, pair, verify, oldRoot, newRoot } = fixture(t);
  const independent = commit({ author: thirdParty, committer: thirdParty, message: 'Another root\n' });
  const oldHead = commit({ parents: [oldRoot, independent] });
  const make = (parents) => commit({ parents, author: replacement, committer: replacement });
  assert.throws(() => verify([pair(oldHead, make([newRoot]))]));
  assert.throws(() => verify([pair(oldHead, make([independent, newRoot]))]));
  assert.throws(() => verify([pair(oldHead, make([newRoot, independent])), pair(oldRoot, oldRoot)]));
  assert.throws(() => verify([pair(oldRoot, oldRoot)]));
});

test('identity-only proof does not substitute tag objects for branch or differently labelled objects', (t) => {
  const { tag, pair, verify, oldRoot, newRoot } = fixture(t);
  assert.throws(() => verify([pair(tag(oldRoot, legacy), tag(newRoot, replacement))]));
  assert.throws(() => verify([
    pair(tag(oldRoot, legacy), tag(newRoot, replacement, 'Edited annotation\n'), 'tag'),
  ]));
});

test('identity pre-push proof requires the exact preview and all advertised branches and tags', (t) => {
  const { git, tag, oldRoot, newRoot, path, env } = fixture(t);
  const tagRef = 'refs/tags/version-fixture';
  const oldTag = tag(oldRoot, legacy), newTag = tag(newRoot, replacement);
  const receiver = join(path, 'receiver.git');
  const globalConfig = join(path, 'fixture-global.cfg');
  writeFileSync(globalConfig, '[user]\n\temail = ' + legacy + '\n');
  git(['config', 'user.email', replacement]);
  git(['update-ref', 'refs/heads/main', oldRoot]);
  git(['update-ref', tagRef, oldTag]);
  git(['clone', '--bare', '.', receiver]);
  const inspect = (rows, identityMode = true) => spawnSync(process.execPath, [gate, 'push', receiver], {
    cwd: path,
    env: { ...env, GIT_CONFIG_GLOBAL: globalConfig, BABELLEAF_PRIVACY_IDENTITY_ONLY: identityMode ? '1' : '' },
    input: rows.map((row) => row.join(' ')).join('\n') + '\n',
    encoding: 'utf8',
  });
  const proposed = ['HEAD', newRoot, reviewRef, '0'.repeat(40)];
  const preview = inspect([proposed]);
  assert.equal(preview.status, 0, preview.stderr);
  assert.match(preview.stdout, /identity-only/);
  assert.doesNotMatch(inspect([proposed], false).stdout, /identity-only/);
  git(['-C', receiver, 'update-ref', reviewRef, newRoot]);
  const main = ['HEAD', newRoot, 'refs/heads/main', oldRoot];
  const archived = [tagRef, newTag, tagRef, oldTag];
  assert.equal(inspect([main]).status, 1);
  assert.equal(inspect([main, [tagRef, newTag, tagRef, newTag]]).status, 1);
  assert.equal(inspect([main, [tagRef, '0'.repeat(40), tagRef, oldTag]]).status, 1);
  const full = inspect([main, archived]);
  assert.equal(full.status, 0, full.stderr);
  assert.match(full.stdout, /1 commits, 1 tags/);
  assert(!full.stdout.includes(legacy));
});

test('hosted identity gate accepts only the owner, exact checkout and intended preview or forced main event', (t) => {
  const { git, oldRoot, newRoot, path, env } = fixture(t);
  const eventFile = join(path, 'fixture-event.json');
  const repository = { full_name: 'fixture/repository', owner: { id: 123 } };
  git(['update-ref', 'refs/remotes/origin/main', oldRoot]);
  git(['checkout', '--detach', newRoot]);
  const inspect = (event, overrides = {}) => {
    writeFileSync(eventFile, JSON.stringify({ repository, sender: { id: 123 }, ref: reviewRef, ...event }));
    return spawnSync(process.execPath, [gate, 'history-event'], {
      cwd: path,
      env: { ...env, GITHUB_ACTIONS: 'true', GITHUB_ACTOR: 'fixture', GITHUB_ACTOR_ID: '123',
        GITHUB_REPOSITORY: 'fixture/repository', GITHUB_REF: reviewRef, GITHUB_SHA: newRoot,
        GITHUB_EVENT_NAME: 'workflow_dispatch', GITHUB_EVENT_PATH: eventFile, ...overrides },
      encoding: 'utf8',
    });
  };
  const preview = inspect({});
  assert.equal(preview.status, 0, preview.stderr);
  assert.match(preview.stdout, /identity-only/);
  assert.equal(inspect({ sender: { id: 456 } }).status, 1);
  assert.equal(inspect({}, { GITHUB_SHA: oldRoot }).status, 1);
  assert.equal(inspect({}, { GITHUB_EVENT_NAME: 'pull_request' }).status, 1);
  const main = { before: oldRoot, after: newRoot, ref: 'refs/heads/main', forced: true, deleted: false, created: false };
  const push = { GITHUB_EVENT_NAME: 'push', GITHUB_REF: 'refs/heads/main' };
  assert.equal(inspect(main, push).status, 0);
  assert.equal(inspect({ ...main, forced: false }, push).status, 1);
});
