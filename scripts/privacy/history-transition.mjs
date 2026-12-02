import { anonymousGitEmail } from './scan.mjs';

const oid = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const objectId = (value) => typeof value === 'string' && oid.test(value) && !/^0+$/.test(value);
const mailbox = /^[a-z0-9.!#$%&+_=-]+@[a-z0-9.-]+\.[a-z]{2,}$/i;
const publicName = 'BabelLeaf Maintainer';
const reachLimit = 12000;
const changeLimit = 1000;
const fail = () => { throw new Error('Identity-only history coverage could not be proved'); };

function readObjects(git, ids) {
  const bytes = git(['cat-file', '--batch'], { input: ids.join('\n') + '\n' });
  const objects = new Map();
  let offset = 0;
  for (const id of ids) {
    const newline = bytes.indexOf(10, offset);
    if (newline < offset) fail();
    const fields = bytes.toString('ascii', offset, newline).split(' ');
    const [found, type, length] = fields;
    const size = Number(length), start = newline + 1;
    if (fields.length !== 3 || found !== id || !['commit', 'tag'].includes(type)
      || !/^[1-9]\d*$/.test(length) || size > 1024 * 1024 || bytes[start + size] !== 10) fail();
    const object = bytes.toString('latin1', start, start + size);
    const delimiter = object.indexOf('\n\n');
    if (delimiter < 0) fail();
    const headers = [];
    for (const line of object.slice(0, delimiter).split('\n')) {
      if (line.startsWith(' ')) {
        if (!headers.length) fail();
        headers[headers.length - 1] += '\n' + line;
      } else headers.push(line);
    }
    objects.set(id, { type, headers, message: object.slice(delimiter + 2) });
    offset = start + size + 1;
  }
  if (offset !== bytes.length) fail();
  return objects;
}

const fields = (data, key) => data.headers.filter((line) => line.startsWith(key + ' '));
function field(data, key) {
  const matches = fields(data, key);
  if (matches.length !== 1 || matches[0].includes('\n')) fail();
  return matches[0];
}
const parseIdentity = (line) => /^(?:author|committer|tagger) ([^<>\n]*) <([^<>\n]+)> (-?\d+ [+-]\d{4})$/.exec(line);
const list = (git, options, roots) =>
  git([...options, '--stdin'], { input: roots.join('\n') + '\n' }).toString('latin1').split(/\r?\n/).filter(Boolean);

/**
 * Proves ordered graph equivalence. An identical tree OID refers to the same
 * complete content and modes; no new or different blob can pass this route.
 * No messages, names of unrelated participants, or dates may change.
 */
export function verifyHistoryTransition({ git, pairs, expectedSourceEmail, allowedReplacementEmails }) {
  if (!Array.isArray(pairs) || !pairs.length || pairs.length > 128 || !Array.isArray(allowedReplacementEmails)
    || !allowedReplacementEmails.length || allowedReplacementEmails.length > 2
    || allowedReplacementEmails.some((address) => !anonymousGitEmail(address))) fail();
  const expected = expectedSourceEmail?.toLowerCase();
  if (expected && (!mailbox.test(expected) || anonymousGitEmail(expected))) fail();
  const anonymous = new Set(allowedReplacementEmails.map((address) => address.toLowerCase()));
  const forward = new Map(), inverse = new Map();
  const queue = [], messages = [], taggerAddresses = [];
  let legacy, replacement, identities = 0, commits = 0, tags = 0;
  function enqueue(before, after, type) {
    if (!objectId(before) || !objectId(after) || before.length !== after.length) fail();
    const prior = forward.get(before);
    if (prior) {
      if (prior.after !== after || prior.type !== type) fail();
      return;
    }
    if (inverse.has(after) || forward.size >= reachLimit) fail();
    const pair = { before, after, type };
    forward.set(before, pair);
    inverse.set(after, before);
    if (before !== after) queue.push(pair);
  }
  for (const { before, after, type } of pairs) {
    if (!['commit', 'tag'].includes(type) || before === after) fail();
    enqueue(before, after, type);
  }
  function compareIdentity(old, next, role) {
    const originalLine = field(old, role), newLine = field(next, role);
    if (originalLine === newLine) return newLine;
    const was = parseIdentity(originalLine), now = parseIdentity(newLine);
    if (!was || !now || now[1] !== publicName || was[3] !== now[3]) fail();
    const from = was[2].toLowerCase(), to = now[2].toLowerCase();
    if (!mailbox.test(from) || anonymousGitEmail(from) || !anonymous.has(to)
      || (expected && expected !== from) || (legacy && legacy !== from) || (replacement && replacement !== to)) fail();
    legacy = from;
    replacement = to;
    identities++;
    return newLine;
  }
  let cursor = 0;
  while (cursor < queue.length) {
    if (queue.length > changeLimit) fail();
    const batch = queue.slice(cursor, cursor + 24);
    cursor += batch.length;
    const objects = readObjects(git, [...new Set(batch.flatMap(({ before, after }) => [before, after]))]);
    for (const { before, after, type } of batch) {
      const old = objects.get(before), next = objects.get(after);
      if (old.type !== type || next.type !== type || old.message !== next.message) fail();
      messages.push(next.message);
      const changes = new Map();
      let oldHeaders = old.headers;
      if (type === 'commit') {
        commits++;
        const tree = field(old, 'tree');
        if (!objectId(tree.slice(5)) || tree !== field(next, 'tree')
          || fields(old, 'mergetag').length || fields(next, 'mergetag').length) fail();
        const beforeParents = fields(old, 'parent'), afterParents = fields(next, 'parent');
        if (beforeParents.length !== afterParents.length || new Set(beforeParents).size !== beforeParents.length) fail();
        beforeParents.forEach((line, i) => {
          enqueue(line.slice(7), afterParents[i].slice(7), 'commit');
          changes.set(line, afterParents[i]);
        });
        for (const role of ['author', 'committer']) changes.set(field(old, role), compareIdentity(old, next, role));
        // A changed object cannot retain or invent a cryptographic signature.
        oldHeaders = oldHeaders.filter((line) => !/^gpgsig(?:-sha256)? /.test(line));
      } else {
        tags++;
        if (field(old, 'type') !== 'type commit' || field(next, 'type') !== 'type commit'
          || field(old, 'tag') !== field(next, 'tag')
          || /(?:^|\n)-----BEGIN (?:PGP SIGNATURE|SSH SIGNATURE|SIGNED MESSAGE|CMS)-----/.test(old.message)) fail();
        enqueue(field(old, 'object').slice(7), field(next, 'object').slice(7), 'commit');
        changes.set(field(old, 'object'), field(next, 'object'));
        const tagger = compareIdentity(old, next, 'tagger');
        changes.set(field(old, 'tagger'), tagger);
        const identity = parseIdentity(tagger);
        if (!identity) fail();
        taggerAddresses.push(identity[2].toLowerCase());
      }
      if (oldHeaders.map((line) => changes.get(line) ?? line).join('\n') !== next.headers.join('\n')) fail();
    }
  }
  if (!identities || !legacy || messages.some((message) => message.toLowerCase().includes(legacy))
    || taggerAddresses.includes(legacy)) fail();

  // The identical-object shortcuts above must not permit a second version
  // of an affected ancestor to stay reachable through another shared path.
  const oldRoots = pairs.map(({ before }) => before), newRoots = pairs.map(({ after }) => after);
  const args = ['rev-list', '--max-count=' + (reachLimit + 1)];
  const oldCommits = new Set(list(git, args, oldRoots)), newCommits = new Set(list(git, args, newRoots));
  if (!oldCommits.size || oldCommits.size > reachLimit || oldCommits.size !== newCommits.size
    || [...oldCommits, ...newCommits].some((id) => !objectId(id))) fail();
  for (const { before, after, type } of queue) {
    if (type === 'commit' && (newCommits.has(before) || oldCommits.has(after))) fail();
  }
  const roles = list(git, ['log', '--no-show-signature', '--no-use-mailmap', '--format=%ae%x00%ce',
    '--max-count=' + (reachLimit + 1)], newRoots);
  if (roles.length !== newCommits.size || roles.some((line) => {
    const pair = line.toLowerCase().split('\0');
    return pair.length !== 2 || pair.includes(legacy);
  })) fail();
  return { commits, tags, identities };
}
