import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { fingerprintKinds, localMarkerEntries, localMarkers, privacyFindings } from './scan.mjs';
import { privateBuildFlags } from './windows-build.mjs';
import { inspectPackageBlock, parseNsisList, validateProductPe } from './windows-package.mjs';
import { projectIdle, projectRuntime } from './windows-evidence.mjs';
import { containsWasmBuildPath, redactWasmBuildPaths } from './wasm-build-paths.mjs';

const exampleHome = ['Q:', 'Users', 'Fixture Analyst'].join('\\');
const exampleCredential = 'gh' + 'p_' + 'f'.repeat(36);
const directAddress = ['fixture.user', 'example.net'].join('@');
const safeAddress = ['123+fixture', 'users.noreply.github.com'].join('@');
const gate = fileURLToPath(new URL('./git-gate.mjs', import.meta.url));

test('classifies synthetic paths and tokens but permits project-relative examples', () => {
  assert.deepEqual(privacyFindings(`${exampleHome}\\src\\file.rs ${exampleCredential}`), [
    'credential-shaped-content', 'absolute-machine-path',
  ]);
  assert.deepEqual(privacyFindings('workspace/src/main.rs https://example.org/build'), []);
  assert.deepEqual(privacyFindings('node=fixture-node', ['fixture-node']), ['local-fingerprint']);
});

test('treats shared POSIX temp roots as generic but preserves private temp locations', () => {
  const shared = ['/tmp', '/var/tmp', '/private/tmp'];
  const specific = '/tmp/babelleaf-fixture-profile';
  const markers = localMarkers(undefined, [...shared, specific]);
  assert(shared.every((path) => !markers.includes(path)));
  assert(markers.includes(specific));
  assert(!privacyFindings('virtual filesystem mounts /tmp', markers, { binary: true }).length);
  assert.deepEqual(privacyFindings(`${specific}/cache`, markers, { binary: true }), ['local-fingerprint']);
});

test('scopes relative build paths and reports marker kinds without values', () => {
  const entries = localMarkerEntries(process.cwd(), [], { GITHUB_ACTIONS: 'true', CARGO_TARGET_DIR: 'fixture-output' });
  const cargo = entries.find((entry) => entry.kind === 'cargo-output');
  assert(cargo);
  assert.notEqual(cargo.value, 'fixture-output');
  assert.deepEqual(fingerprintKinds('attribute=fixture-output', [cargo]), []);
  assert.deepEqual(fingerprintKinds(`${cargo.value}/source`, [cargo]), ['cargo-output']);
});

test('detects a URL-escaped checkout path including spaces and Unicode', () => {
  const checkout = ['Q:', 'Fixture Workspace', '合成'].join('/');
  const url = 'file:///' + encodeURI(`${checkout}/runtime.mjs`);
  assert(privacyFindings(url, [checkout], { binary: true }).includes('local-fingerprint'));
});

test('allows the exact pinned ZIP package paths without accepting a direct mailbox', () => {
  assert.deepEqual(privacyFindings("require('@zip.js/zip.js')"), []);
  assert.deepEqual(privacyFindings("'/@zip.js/zip.js/lib/zip-core-base.js'"), []);
  const mailbox = ['maintainer', 'zip.js'].join('@');
  assert(privacyFindings("'" + mailbox + "'").includes('direct-contact'));
  assert(privacyFindings("'@" + "zip.js/unrelated'").includes('direct-contact'));
});

test('distinguishes pnpm scopes and patch paths from direct email addresses', () => {
  const scoped = "  '" + '@' + "example.scope/demo@2.1.0': {}";
  const unscopedPatch = '  demo@2.1.0: patches/demo' + '@' + '2.1.0.patch';
  const scopedPatch = "  '" + '@' + "example.scope/demo@2.1.0': patches/" + '@' + 'example.scope__demo' + '@' + '2.1.0.patch';
  const input = [scoped, unscopedPatch, scopedPatch].join('\n');
  assert.deepEqual(privacyFindings(input, [], { pnpmMetadata: true }), []);
  assert(privacyFindings(input).includes('direct-contact'));
  const address = 'fixture-contact' + '@' + 'private-mail.invalid';
  assert.deepEqual(privacyFindings(`${input}\ncontact: ${address}`, [], { pnpmMetadata: true }), ['direct-contact']);
});

test('NSIS outer scan distinguishes an incomplete agent prefix from a real path or exact fingerprint', () => {
  const agentRoot = ['Q:', 'a', ''].join('/');
  const incomplete = Buffer.from(agentRoot + '\0');
  const fullPath = agentRoot + 'fixture-owner/source';
  const oddUtf16Path = Buffer.concat([Buffer.from([0]), Buffer.from(fullPath + '\0', 'utf16le')]);
  assert.equal(inspectPackageBlock(incomplete, []).issue, 'absolute-machine-path');
  assert.deepEqual(inspectPackageBlock(incomplete, [], { outerNsis: true }), {
    issue: null, path: undefined, incompleteAgentRoots: 1,
  });
  assert.equal(inspectPackageBlock(incomplete, [agentRoot], { outerNsis: true }).issue, 'local-fingerprint');
  assert.deepEqual(inspectPackageBlock(oddUtf16Path, [], { outerNsis: true }).path, {
    encoding: 'utf16-odd', kind: 'agent-path',
  });
  const otherPath = ['', 'home', 'fixture-account', 'source'].join('/');
  assert.deepEqual(inspectPackageBlock(Buffer.from(agentRoot + '\0' + otherPath), [], { outerNsis: true }).path, {
    encoding: 'utf8', kind: 'other-machine-path',
  });
});

test('maps both Windows separator forms, prioritizes Cargo home, and removes PDB directories', () => {
  const workspace = ['Q:', 'Checkout Space', 'reader'].join('\\');
  const home = `${exampleHome}\\.cargo`;
  const flags = privateBuildFlags(workspace, exampleHome, { CARGO_HOME: home, RUSTFLAGS: '-C opt-level=2' });
  assert.deepEqual(flags.slice(0, 2), ['-C', 'opt-level=2']);
  assert(flags.includes(`--remap-path-prefix=${workspace}=/__babelleaf_build/source`));
  assert(flags.includes(`--remap-path-prefix=${home.replaceAll('\\', '/')}=/__babelleaf_build/cargo`));
  assert(flags.indexOf(`--remap-path-prefix=${exampleHome}=/__babelleaf_build/profile`) <
    flags.indexOf(`--remap-path-prefix=${home}=/__babelleaf_build/cargo`));
  assert(flags.includes('-Clink-arg=/PDBALTPATH:%_PDB%'));
});

test('blocks an unreviewed WASM path rather than rewriting unknown bytes', () => {
  const unknown = Buffer.from(`${exampleHome}\\.cargo\\registry\\src\\lib.rs`);
  assert(containsWasmBuildPath(unknown));
  assert.throws(() => redactWasmBuildPaths(unknown), /Unreviewed WASM/);
  const clean = Buffer.from('resource-relative identifier');
  assert.equal(redactWasmBuildPaths(clean).bytes, clean);
});

test('blocks unknown, duplicate and traversing installer members', () => {
  const list = (names) => names.map((path) => `Path = ${path}\nSize = 2\n`).join('\n');
  assert.deepEqual(parseNsisList(list(['babelleaf.exe', 'uninstall.exe'])).map((x) => x.name), ['babelleaf.exe', 'uninstall.exe']);
  for (const names of [['babelleaf.exe', '../extra.dll'], ['babelleaf.exe', 'profile.db'], ['babelleaf.exe', 'BabelLeaf.exe']]) {
    assert.throws(() => parseNsisList(list(names)), /member/i);
  }
});

test('reads CodeView metadata and rejects directory-bearing PDB references', () => {
  const imageWithPdb = (path) => {
    const image = Buffer.alloc(1024);
    image.write('MZ');
    image.writeUInt32LE(0x80, 0x3c);
    image.writeUInt32LE(0x4550, 0x80);
    image.writeUInt16LE(1, 0x86);
    image.writeUInt16LE(0xf0, 0x94);
    const opt = 0x98;
    image.writeUInt16LE(0x20b, opt);
    image.writeUInt32LE(0x1080, opt + 112 + 48);
    image.writeUInt32LE(28, opt + 112 + 52);
    const section = opt + 0xf0;
    image.write('.rdata', section);
    image.writeUInt32LE(0x1000, section + 12);
    image.writeUInt32LE(0x200, section + 16);
    image.writeUInt32LE(0x200, section + 20);
    image.writeUInt32LE(2, 0x280 + 12);
    image.writeUInt32LE(25 + Buffer.byteLength(path), 0x280 + 16);
    image.writeUInt32LE(0x310, 0x280 + 24);
    image.write('RSDS', 0x310);
    image.write(path, 0x310 + 24);
    return image;
  };
  assert.equal(validateProductPe(imageWithPdb('babelleaf.pdb')), 1);
  assert.throws(() => validateProductPe(imageWithPdb(`${exampleHome}\\app.pdb`)), /CodeView/);
  assert.throws(() => validateProductPe(imageWithPdb('symbols/app.pdb')), /CodeView/);
});

test('publishes only typed idle evidence and does not copy local context', () => {
  const sha = 'b'.repeat(64);
  const raw = { schemaVersion: 3, ownershipSchemaVersion: 1, status: 'pass', executableSha256: sha,
    executable: exampleHome, host: 'fixture workstation', portableStatePaths: [{ Path: exampleHome }],
    isolatedProfile: true, profileCleanupPass: true, portableStatePass: true,
    startupPass: true, idleWorkingSetPass: true, startupMs: 150, startupBudgetMs: 4000,
    workingSetBudgetMb: 200, peakWorkingSetMb: 90, peakPrivateMb: 21 };
  const safe = projectIdle(raw, sha);
  assert.equal(safe.status, 'pass');
  assert.equal(safe.peakWorkingSetMb, 90);
  for (const unexpected of ['executable', 'host', 'portableStatePaths']) assert(!(unexpected in safe));
  assert.throws(() => projectIdle({ ...raw, startupMs: exampleHome }, sha));
  assert.throws(() => projectIdle(raw, 'a'.repeat(64)));
});

test('projects verified runtime evidence but omits names, provider context, and local paths', () => {
  const sha = 'b'.repeat(64);
  const commit = 'c'.repeat(40);
  const raw = { passed: true, executableSha256: sha, declaredBuildSource: commit, probeSourceCommit: commit,
    productName: 'BabelLeaf', productVersion: '0.4.6', libraryHydrated: true, processCleanupPass: true,
    policyCleanupPass: true, profileCleanupPass: true, components: 3, assets: 4, verifiedBytes: 5,
    origin: exampleHome, startup: { launchToInteractiveMs: 150, navigationToInteractiveMs: 90, budgetMs: 1000 },
    pcWorkflows: { mode: 'automated-core', manualComicPending: true, passed: true,
      steps: [{ name: exampleHome, passed: true }], providerRequests: [exampleCredential] },
    pcResources: { ownershipSchemaVersion: 1, passed: true, samples: 5, peakWorkingSetBytes: 6,
      peakPrivateBytes: 6, budgetBytes: 8, measurements: [exampleHome] } };
  const safe = projectRuntime(raw, sha, commit, '0.4.6');
  assert.equal(safe.pcWorkflows.stepCount, 1);
  assert.equal(safe.pcResources.samples, 5);
  assert(!Object.hasOwn(safe, 'origin'));
  assert(!Object.hasOwn(safe.pcWorkflows, 'providerRequests'));
  assert(!Object.hasOwn(safe.pcResources, 'measurements'));
  assert.throws(() => projectRuntime(raw, sha, 'd'.repeat(40), '0.4.6'));
});

test('reads real index blobs, checks push history even when the tip is clean, and checks taggers', (t) => {
  const temp = realpathSync(tmpdir());
  const fixture = mkdtempSync(join(temp, 'babelleaf-privacy-test-'));
  t.after(() => {
    if (!/^babelleaf-privacy-test-[a-z0-9]+$/i.test(relative(temp, realpathSync(fixture)))) {
      throw new Error('Unsafe privacy test cleanup target');
    }
    rmSync(fixture, { recursive: true, force: true });
  });
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
  const git = (...args) => {
    const proc = spawnSync('git', ['-c', 'core.hooksPath=.git/no-hooks', ...args], { cwd: fixture, env, encoding: 'utf8' });
    assert.equal(proc.status, 0, `Fixture Git command failed: ${args[0]}`);
    return proc.stdout.trim();
  };
  const scan = (args, input) => spawnSync(process.execPath, [gate, ...args], { cwd: fixture, env, input, encoding: 'utf8' });
  git('init', '--initial-branch=main');
  git('config', 'user.name', 'Privacy Fixture');
  git('config', 'user.email', safeAddress);
  git('config', 'commit.gpgsign', 'false');
  git('config', 'tag.gpgsign', 'false');
  writeFileSync(join(fixture, 'example.txt'), 'safe old content\n');
  git('add', 'example.txt');
  git('commit', '-m', 'Baseline');
  const baseline = git('rev-parse', 'HEAD');
  git('clone', '--bare', '.', 'receiver.git');
  writeFileSync(join(fixture, 'example.txt'), exampleCredential);
  git('add', 'example.txt');
  writeFileSync(join(fixture, 'example.txt'), 'clean unstaged content\n');
  const rejected = scan(['staged']);
  assert.equal(rejected.status, 1);
  assert.match(rejected.stderr, /credential-shaped-content/);
  assert(!rejected.stderr.includes(exampleCredential));
  git('commit', '-m', 'Earlier staged detail');
  git('add', 'example.txt');
  assert.equal(scan(['staged']).status, 0);
  git('commit', '-m', 'Remove the detail');
  const head = git('rev-parse', 'HEAD');
  const ref = 'refs/heads/topic';
  const rejectedPush = scan(['push', join(fixture, 'receiver.git')], `${ref} ${head} ${ref} ${'0'.repeat(40)}\n`);
  assert.equal(rejectedPush.status, 1);
  assert.match(rejectedPush.stderr, /credential-shaped-content/);
  assert(!rejectedPush.stderr.includes(exampleCredential));
  assert.equal(scan(['range', baseline, head]).status, 1);
  git('config', 'user.email', directAddress);
  const rejectedIdentity = scan(['staged']);
  assert.match(rejectedIdentity.stderr, /author-identity/);
  assert.match(rejectedIdentity.stderr, /committer-identity/);
  assert(!rejectedIdentity.stderr.includes(directAddress));
  git('tag', '-a', '-m', 'Private tag fixture', 'v-test', baseline);
  const tag = git('rev-parse', 'refs/tags/v-test');
  const rejectedTag = scan(['push', join(fixture, 'receiver.git')], `refs/tags/v-test ${tag} refs/tags/v-test ${'0'.repeat(40)}\n`);
  assert.equal(rejectedTag.status, 1);
  assert.match(rejectedTag.stderr, /tagger-identity/);
  assert(!rejectedTag.stderr.includes(directAddress));
});
