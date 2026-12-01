import { createHash } from 'node:crypto';
import { lstatSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { validatePackagedRuntimeManifest } from '../../apps/readest-app/scripts/packaged-runtime-manifest.mjs';
import { localMarkers, privacyFindings } from './scan.mjs';

const shaPattern = /^[a-f0-9]{64}$/;
const commitPattern = /^[a-f0-9]{40}$/;
const ensure = (condition) => { if (!condition) throw new Error('invalid qualification evidence'); };
const yes = (value) => { ensure(value === true); return true; };
const numeric = (value) => { ensure(typeof value === 'number' && Number.isFinite(value) && value >= 0); return value; };
const fields = (raw, names, type) => Object.fromEntries(names.map((name) => [name, type(raw[name])]));

export function projectIdle(raw, expectedHash) {
  ensure(raw.schemaVersion === 3 && raw.ownershipSchemaVersion === 1 && raw.status === 'pass'
    && shaPattern.test(expectedHash) && raw.executableSha256 === expectedHash);
  return { schemaVersion: 4, ownershipSchemaVersion: 1, status: 'pass', executableSha256: expectedHash,
    ...fields(raw, ['isolatedProfile', 'profileCleanupPass', 'portableStatePass', 'startupPass', 'idleWorkingSetPass'], yes),
    ...fields(raw, ['startupMs', 'startupBudgetMs', 'workingSetBudgetMb', 'peakWorkingSetMb', 'peakPrivateMb'], numeric) };
}

export function projectRuntime(raw, hash, commit, version) {
  ensure(raw.executableSha256 === hash && raw.declaredBuildSource === commit && raw.probeSourceCommit === commit
    && raw.productName === 'BabelLeaf' && raw.productVersion === version && raw.pcResources.ownershipSchemaVersion === 1
    && raw.pcWorkflows.mode === 'automated-core' && typeof raw.pcWorkflows.manualComicPending === 'boolean');
  ensure(Array.isArray(raw.pcWorkflows.steps) && raw.pcWorkflows.steps.length > 0
    && raw.pcWorkflows.steps.every((step) => step.passed === true));
  return { schemaVersion: 1, executableSha256: hash, declaredBuildSource: commit, probeSourceCommit: commit,
    productName: 'BabelLeaf', productVersion: version,
    ...fields(raw, ['passed', 'libraryHydrated', 'processCleanupPass', 'policyCleanupPass', 'profileCleanupPass'], yes),
    ...fields(raw, ['components', 'assets', 'verifiedBytes'], numeric),
    startup: fields(raw.startup, ['launchToInteractiveMs', 'navigationToInteractiveMs', 'budgetMs'], numeric),
    pcWorkflows: { passed: yes(raw.pcWorkflows.passed), mode: 'automated-core', stepCount: raw.pcWorkflows.steps.length,
      manualComicPending: raw.pcWorkflows.manualComicPending },
    pcResources: { passed: yes(raw.pcResources.passed), ownershipSchemaVersion: 1,
      ...fields(raw.pcResources, ['samples', 'peakWorkingSetBytes', 'peakPrivateBytes', 'budgetBytes'], numeric) } };
}

function plainBytes(path, limit = 2 * 1024 * 1024) {
  const stat = lstatSync(path);
  ensure(stat.isFile() && !stat.isSymbolicLink() && stat.size > 0 && stat.size <= limit);
  return readFileSync(path);
}
const json = (path) => JSON.parse(plainBytes(path).toString('utf8').replace(/^\ufeff/, ''));
const sha256 = (data) => createHash('sha256').update(data).digest('hex');

function validateGenerated(value, markers) {
  if (typeof value === 'string') ensure(!privacyFindings(value, markers, { binary: true }).length);
  else if (value && typeof value === 'object') {
    for (const [key, item] of Object.entries(value)) {
      ensure(!privacyFindings(key, markers, { binary: true }).length);
      validateGenerated(item, markers);
    }
  }
}

export function publishWindowsEvidence({ repo, candidate, version, commit, tree, workflowRun, workflowCommit }) {
  ensure(/^\d+\.\d+\.\d+(?:\.\d+)?$/.test(version) && commitPattern.test(commit) && commitPattern.test(tree)
    && /^\d+$/.test(workflowRun) && workflowCommit === commit);
  const installer = `BabelLeaf_${version}_x64-setup.exe`;
  const allowed = [installer, 'babelleaf.exe', 'binary-identity.json', 'package-privacy.json', 'runtime-manifest.json', 'sbom.json'];
  ensure(readdirSync(candidate).length === allowed.length && allowed.every((name) => lstatSync(join(candidate, name)).isFile()));
  const descriptor = json(join(candidate, 'package-privacy.json'));
  ensure(descriptor.schemaVersion === 1 && descriptor.passed === true && descriptor.members.length === 8
    && descriptor.installedExecutable && !descriptor.builtExecutable);
  const binary = descriptor.installedExecutable;
  ensure(shaPattern.test(binary.sha256) && shaPattern.test(descriptor.installer.sha256));
  const runtime = join(repo, 'target/windows-packaged-runtime');
  const installerReceipt = plainBytes(join(repo, 'apps/readest-app/artifacts/windows-installer-smoke/success.txt')).toString('utf8');
  ensure(installerReceipt.includes(`Installed executable SHA256: ${binary.sha256}`)
    && installerReceipt.includes('Uninstall preserved user data: true'));
  const binaryIdentity = json(join(candidate, 'binary-identity.json'));
  ensure(binaryIdentity.passed === true && binaryIdentity.installedSha256 === binary.sha256
    && binaryIdentity.expectedNsisSha256 === binary.sha256 && shaPattern.test(binaryIdentity.builtSha256));
  const ownership = json(join(repo, 'target/windows-process-identity/result.json'));
  ensure(ownership.passed === true && ownership.live === true && Array.isArray(ownership.cases) && ownership.cases.length >= 15);
  const sbom = json(join(candidate, 'sbom.json'));
  ensure(sbom.bomFormat === 'CycloneDX' && Array.isArray(sbom.gaps) && sbom.gaps.length === 0
    && sbom.artifact.path === installer && sbom.artifact.sha256.toLowerCase() === descriptor.installer.sha256
    && sbom.artifact.bytes === descriptor.installer.bytes);
  validatePackagedRuntimeManifest(json(join(candidate, 'runtime-manifest.json')));
  const markers = localMarkers(repo);
  for (const name of allowed.filter((name) => name.endsWith('.json'))) validateGenerated(json(join(candidate, name)), markers);
  const projected = {
    'packaged-runtime.json': projectRuntime(json(join(runtime, 'result.json')), binary.sha256, commit, version),
    'packaged-idle.json': projectIdle(json(join(runtime, 'idle.json')), binary.sha256),
    'process-identity.json': { schemaVersion: 1, passed: true, live: true, caseCount: ownership.cases.length },
  };
  for (const [name, value] of Object.entries(projected)) {
    writeFileSync(join(candidate, name), `${JSON.stringify(value, null, 2)}\n`, { flag: 'wx' });
  }
  writeFileSync(join(candidate, 'installer-success.txt'), [
    'Windows NSIS installer smoke test passed.', 'Product: BabelLeaf', `Version: ${version}`,
    `Installed executable SHA256: ${binary.sha256}`, 'Uninstall preserved user data: true', '',
  ].join('\n'), { flag: 'wx' });
  const files = readdirSync(candidate).sort().map((file) => {
    const installerOrBinary = file === installer ? descriptor.installer : file === 'babelleaf.exe' ? binary : null;
    const bytes = plainBytes(join(candidate, file), installerOrBinary ? 450 * 1024 ** 2 : undefined);
    const hash = sha256(bytes);
    if (installerOrBinary) ensure(hash === installerOrBinary.sha256 && bytes.length === installerOrBinary.bytes);
    return { file, bytes: bytes.length, sha256: hash };
  });
  const result = { schemaVersion: 2, sourceCommit: commit, sourceTree: tree, workflowRun, workflowCommit,
    installedExecutableSha256: binary.sha256, files,
    scope: 'Unsigned NSIS candidate; exact lifecycle, runtime, package privacy and automated PC checks. External and full native picker/export checks are separate.' };
  writeFileSync(join(candidate, 'candidate-inventory.json'), `${JSON.stringify(result, null, 2)}\n`, { flag: 'wx' });
  return result;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const [candidate, version, commit, tree] = process.argv.slice(2);
    const repo = fileURLToPath(new URL('../../', import.meta.url)).replace(/[\\/]$/, '');
    publishWindowsEvidence({ repo, candidate: resolve(candidate), version, commit, tree,
      workflowRun: process.env.GITHUB_RUN_ID, workflowCommit: process.env.GITHUB_SHA });
    console.log('Verified candidate contains only explicit product files and sanitized receipts.');
  } catch {
    console.error('Candidate publication evidence blocked: the file set, schema or exact hashes did not validate.');
    process.exitCode = 1;
  }
}
