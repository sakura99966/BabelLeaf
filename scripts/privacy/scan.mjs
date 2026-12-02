import { homedir, hostname, tmpdir, userInfo } from 'node:os';
import { isAbsolute, resolve, win32 } from 'node:path';

const credential = /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----|\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,}|sk-(?:proj-|ant-|svcacct-)?[A-Za-z0-9_-]{32,}|(?:AKIA|ASIA)[A-Z0-9]{16}|xox[baprs]-[A-Za-z0-9-]{20,}|npm_[A-Za-z0-9]{30,}|hf_[A-Za-z0-9]{30,}|eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{20,})\b/;
// Keep runtime constants such as /usr/local, URLs and loopback out of the rule.
const machinePath = /(?:^|[^\p{L}\p{N}_])(?:[a-z]:[\\/]+(?:users|documents and settings|a|work|workspace|build|src|dev|projects?|agent|actions-runner|temp)[\\/]+|[\\/](?:users|home|workspaces|__w|runner\/work|private\/var\/folders)[\\/]+[^\\/\s\0]+[\\/]+|file:\/{2,3}[a-z]:[\\/]|\\\\[^\\\s]+\\(?:[a-z]\$|Users)\\)/iu;
const contact = /[\w.!#$%&'*+/=?^`{|}~-]+@(?:[\w-]+\.)+[a-z]{2,}(?![\w-])/gi;
const privateNetwork = /\b(?:10|192\.168|172\.(?:1[6-9]|2\d|3[01]))(?:\.\d{1,3}){2,3}\b/g;
const namedCredential = /\b(?:api[_-]?key|access[_-]?token|client[_-]?secret|password|auth[_-]?token)["']?\s*[:=]\s*["']([\w+/=.%~-]{16,})["']/gi;
const hardwareAddress = /\b(?:[a-f0-9]{2}:){5}[a-f0-9]{2}\b/i;
const syntheticDomains = new Set(['example.com', 'example.net', 'example.org', 'example.invalid']);
const sharedTempRoots = new Set(['/tmp', '/var/tmp', '/private/tmp']);

export const anonymousGitEmail = (address) => /^(?:(?:\d+\+)?[a-z0-9][a-z0-9-]*(?:\[bot\])?@users\.noreply\.github\.com|noreply@github\.com)$/i.test(address);

const normalize = (value) => value.normalize('NFC').toLowerCase().replace(/[\\/]+/g, '/');

function scopedPath(value, repo) {
  if (!value) return '';
  if (isAbsolute(value) || win32.isAbsolute(value)) return value;
  // Relative build-directory settings are paths, not usernames. Match their
  // resolved location rather than words also found in HTML or program text.
  return repo ? resolve(repo, value) : '';
}

export function localMarkerEntries(repo, extra = [], env = process.env) {
  const account = env.GITHUB_ACTIONS === 'true' ? '' : (env.USERNAME || env.USER || userInfo().username);
  const paths = [
    ['repo-root', repo], ['user-home', homedir()], ['process-temp', tmpdir()],
    ['cargo-home', env.CARGO_HOME], ['cargo-output', env.CARGO_TARGET_DIR],
    ['cargo-output', env.CARGO_BUILD_TARGET_DIR], ['cargo-output', env.CARGO_BUILD_BUILD_DIR],
    ['rustup-home', env.RUSTUP_HOME], ['checkout-root', env.GITHUB_WORKSPACE],
    ['runner-temp', env.RUNNER_TEMP], ['runner-workspace', env.RUNNER_WORKSPACE],
    ['user-app-data', env.LOCALAPPDATA], ['user-app-data', env.APPDATA],
  ];
  return [...paths.map(([kind, value]) => [kind, scopedPath(value, repo)]),
    ['user-account', account], ['machine-name', hostname()],
    ...[...extra, ...(env.BABELLEAF_PRIVACY_MARKERS || '').split(/\r?\n/)].map((value) => ['explicit-marker', value])]
    .filter(([, part]) => part && part.length >= 4 && !/^(?:root|admin|user|runner|build|temp|service)$/i.test(part)
      && !sharedTempRoots.has(normalize(part).replace(/\/+$/, '')))
    .map(([kind, value]) => ({ kind, value }));
}

export function localMarkers(repo, extra = []) {
  return localMarkerEntries(repo, extra).map(({ value }) => value);
}

function matchesMarker(normalized, marker) {
  const candidate = normalize(marker);
  if (candidate.includes('/') || candidate.includes('@')) {
    if (normalized.includes(candidate)) return true;
    const escaped = candidate.split('/').map((part) => encodeURIComponent(part.toWellFormed())).join('/').toLowerCase();
    const fileSpelling = escaped.replace(/^([a-z])%3a\//, '$1:/');
    return normalized.includes(escaped) || normalized.includes(fileSpelling);
  }
  const escaped = candidate.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?:^|[^\\p{L}\\p{N}_-])${escaped}(?![\\p{L}\\p{N}_-])`, 'u').test(normalized);
}

export function fingerprintKinds(value, entries) {
  const normalized = normalize(value);
  return [...new Set(entries.filter((entry) => matchesMarker(normalized, entry.value)).map((entry) => entry.kind))];
}

export function nsisOuterPathEvidence(value) {
  let incompleteAgentRoots = 0;
  for (const match of value.matchAll(new RegExp(machinePath.source, 'giu'))) {
    const token = match[0];
    const shortAgentRoot = /^(?:[^\p{L}\p{N}_])?[a-z]:[\\/]+a[\\/]+$/iu.test(token);
    // A generic agent drive root with no following path component does not
    // identify a machine. Solid compressed bytes can contain this short token
    // by chance. Do not extrapolate this exception to other shapes or members.
    const next = value.charCodeAt(match.index + token.length);
    if (shortAgentRoot && (Number.isNaN(next) || next < 32)) {
      incompleteAgentRoots++;
      continue;
    }
    const kind = shortAgentRoot ? 'agent-path'
      : /file:\//i.test(token) ? 'file-url'
        : /[a-z]:[\\/]+users[\\/]+/i.test(token) ? 'windows-user-path'
          : /\\\\/u.test(token) ? 'unc-path' : 'other-machine-path';
    return { kind, incompleteAgentRoots };
  }
  return { kind: null, incompleteAgentRoots };
}

function pnpmToken(text, match) {
  const [token] = match;
  const end = match.index + token.length;
  const next = text.slice(end, end + 256);
  // A quoted scope with a dotted name is not a mailbox: it has a slash and
  // a package name before the closing YAML key quote.
  if (/^'@[a-z0-9][a-z0-9.-]+$/i.test(token) && /^\/[a-z0-9._-]+(?:@[^'\s]+)?':/i.test(next)) return true;
  if (!/^(?:[\s'"]|$)/.test(next)) return false;
  // Exact repo-relative pnpm patch filenames, not arbitrary contact-shaped text.
  return /^'?patches\/[a-z0-9._-]+@\d+\.\d+\.\d+\.patch$/i.test(token)
    || (/[\s'"]patches\/@$/.test(text.slice(Math.max(0, match.index - 16), match.index))
      && /^[a-z0-9._-]+@\d+\.\d+\.\d+\.patch$/i.test(token));
}

function pinnedZipSpecifier(text, match) {
  const [token] = match;
  // Only these two exact quoted upstream module paths have a quote or slash
  // as the apparent local part. Real mailbox local parts still fail the gate.
  if (!/^'\/?@zip\.js$/.test(token)) return false;
  const end = match.index + token.length;
  return /^\/zip\.js(?:\/lib\/zip-core-base\.js)?'/.test(text.slice(end, end + 48));
}

export function privacyFindings(value, markers = [], { binary = false, pnpmMetadata = false } = {}) {
  const found = [];
  if (credential.test(value)) found.push('credential-shaped-content');
  if (machinePath.test(value)) found.push('absolute-machine-path');
  if (markers.length) {
    const normalized = normalize(value);
    if (markers.some((marker) => matchesMarker(normalized, marker))) found.push('local-fingerprint');
  }
  if (!binary) {
    if (!found.includes('credential-shaped-content') && [...value.matchAll(namedCredential)].some(([, secret]) =>
      !/^(?:test|fake|example|fixture|dummy|placeholder|replace(?:[-_]me)?|not[-_](?:a[-_])?real)[-_]/i.test(secret))) {
      found.push('credential-shaped-content');
    }
    if ([...value.matchAll(contact)].some((match) => !anonymousGitEmail(match[0])
      && !syntheticDomains.has(match[0].split('@').at(-1).toLowerCase())
      && !pinnedZipSpecifier(value, match)
      && !(pnpmMetadata && pnpmToken(value, match)))) found.push('direct-contact');
    if ([...value.matchAll(privateNetwork)].some(([ip]) => ip !== '10.0.2.2' && ip.split('.').length === 4
      && ip.split('.').every((part) => Number(part) <= 255))) found.push('private-network-address');
    if (hardwareAddress.test(value)) found.push('hardware-address');
  }
  return found;
}

export function privateFile(path) {
  return /(?:^|\/)(?:_local_checkpoints|target|\.pnpm-store|node_modules|artifacts|\.claude\/worktrees|\.aws|\.ssh|\.git-credentials|\.npmrc\.local|\.claude\/settings\.local\.json)(?:\/|$)/i.test(path)
    || /\.(?:log|dmp|etl|har|pdb|pfx|p12|pem|key|sqlite3?|db|lnk|rdp|mobileprovision)$/i.test(path);
}
