import { spawn } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { resolve, win32 } from 'node:path';
import { fileURLToPath } from 'node:url';

const rustArgSeparator = '\x1f';

export function privateBuildFlags(workspace, profile, env) {
  const current = env.CARGO_ENCODED_RUSTFLAGS !== undefined
    ? env.CARGO_ENCODED_RUSTFLAGS.split(rustArgSeparator).filter(Boolean)
    : (env.RUSTFLAGS ?? env.CARGO_BUILD_RUSTFLAGS ?? '').trim().split(/\s+/).filter(Boolean);
  const prefixes = new Map();
  const add = (from, alias) => {
    if (!from) return;
    const path = win32.normalize(from).replace(/\\$/, '');
    if (!win32.isAbsolute(path) || path.length < 4) throw new Error('Invalid compiler path prefix');
    for (const spelling of new Set([path, path.replaceAll('\\', '/')])) {
      prefixes.set(spelling, alias);
      if (/^[a-z]:/i.test(spelling)) {
        prefixes.set(spelling[0].toLowerCase() + spelling.slice(1), alias);
        prefixes.set(spelling[0].toUpperCase() + spelling.slice(1), alias);
      }
    }
  };
  add(profile, 'profile');
  add(env.LOCALAPPDATA, 'appdata-local');
  add(env.APPDATA, 'appdata-roaming');
  add(env.RUNNER_WORKSPACE, 'runner-work');
  add(env.RUNNER_TEMP, 'temporary');
  add(env.TEMP, 'temporary');
  add(env.TMP, 'temporary');
  add(env.GITHUB_WORKSPACE, 'source');
  add(workspace, 'source');
  add(win32.resolve(workspace, env.CARGO_HOME || win32.join(profile, '.cargo')), 'cargo');
  add(win32.resolve(workspace, env.RUSTUP_HOME || win32.join(profile, '.rustup')), 'rustup');
  add(win32.resolve(workspace, env.CARGO_TARGET_DIR || env.CARGO_BUILD_TARGET_DIR || 'target'), 'target');
  if (env.CARGO_BUILD_BUILD_DIR) add(win32.resolve(workspace, env.CARGO_BUILD_BUILD_DIR), 'build');
  // rustc uses the last matching flag. Specific paths must win over parent paths.
  const remaps = [...prefixes].sort(([a], [b]) => a.length - b.length)
    .map(([path, alias]) => `--remap-path-prefix=${path}=/__babelleaf_build/${alias}`);
  return [...current, ...remaps, '-Clink-arg=/PDBALTPATH:%_PDB%'];
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const args = process.argv.slice(2);
    const targetIndex = args.indexOf('--target');
    const target = targetIndex >= 0 ? args[targetIndex + 1] : undefined;
    if (process.platform !== 'win32' || !['x86_64-pc-windows-msvc', 'aarch64-pc-windows-msvc'].includes(target)) {
      throw new Error('Expected a Windows MSVC installer build');
    }
    const workspace = realpathSync(fileURLToPath(new URL('../..', import.meta.url)));
    const flags = privateBuildFlags(workspace, homedir(), process.env);
    const cli = resolve(workspace, 'apps/readest-app/node_modules/@tauri-apps/cli/tauri.js');
    console.log('Windows build: source/Cargo path remapping and PDB basenames enabled. Inspect the exact installer before upload.');
    const child = spawn(process.execPath, [cli, 'build', ...args], { cwd: process.cwd(), stdio: 'inherit',
      env: { ...process.env, CARGO_ENCODED_RUSTFLAGS: flags.join(rustArgSeparator) } });
    child.once('error', () => { console.error('Windows build launcher failed.'); process.exitCode = 1; });
    child.once('exit', (code) => { process.exitCode = code ?? 1; });
  } catch {
    console.error('Windows build privacy settings could not be established.');
    process.exitCode = 1;
  }
}
