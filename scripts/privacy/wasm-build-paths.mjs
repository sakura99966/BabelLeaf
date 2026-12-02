import { createHash } from 'node:crypto';

// Only these reviewed, locked upstream images may have their diagnostic
// strings transformed. These input/output pairs bind the changes to exact bytes.
const reviewed = new Map([
  ['f97a59f3e125561134f4b05fb5237c7ca7d3a269abcb8e8ca0b029cf9db59741',
    [4, '80b915618391899dd992c8fd1b5ab4e771e3183ce73ebfc2663c6187eb612a58']], // SimpleCC
  ['f285288e12b2fee4966e2f766cb30cc465637d8679af7006269dfa25871adbf5',
    [83, '004a8afb8a2fc4f2b6bc4ec1489965743dd0fc7667c820cab121df960118c874']], // Jieba
  ['94d9ce820d31a75814d0b4e5d099405b8738b11633bcef8c0d078a53b2b1ded2',
    [59, 'bd33a38ca7ba41c794f0ea754d21002bfce00ef3a376209eaf49b17a45848866']], // Tesseract fallback
  ['3822dc6ee83d507f2bd2f83b97a3dd5dabf3ea71a9836d951602c9054615137e',
    [59, 'ac3409424aeefcf7b2ac7b20279849c8e23d7618f0bc5d115f7097af2de88455']], // Tesseract core
  ['d052af9d00791459c0f80d789257fecd50fee1f98a70246bc435e35f35b8fec2',
    [457, '8dba67766ca742cb9f1330f6323a142eaf688234fc3f6d34dd580845b499509a']], // Turso
]);

const profilePath = /(?:[a-z]:[\\/]+(?:users|a|work|workspace|build|src|dev|projects?|agent|actions-runner|temp)[\\/]+|[\\/](?:users|home|workspaces|__w|runner\/work|private\/var\/folders)[\\/]+)[^\\/\x00-\x1f:\x22\x27<>]{1,80}[\\/]+|\/root\/\.(?:cargo|rustup)\//gi;
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
const virtualHome = ['', 'home', 'web_user', ''].join('/');

function detectedSpans(bytes) {
  return [...bytes.toString('latin1').matchAll(profilePath)]
    // Emscripten's fixed virtual filesystem directory is not a build profile.
    .filter(([path]) => path.toLowerCase() !== virtualHome)
    .map((match) => [match.index, match[0].length]);
}

export function containsWasmBuildPath(bytes) {
  return detectedSpans(bytes).length > 0;
}

function dataSections(bytes) {
  if (!WebAssembly.validate(bytes)) throw new Error('Invalid input WASM');
  let cursor = 8;
  const ranges = [];
  while (cursor < bytes.length) {
    const id = bytes[cursor++];
    let size = 0;
    for (let shift = 0; ; shift += 7) {
      if (cursor >= bytes.length || shift > 28) throw new Error('Invalid WASM section bounds');
      const byte = bytes[cursor++];
      size += (byte & 127) * 2 ** shift;
      if (!(byte & 128)) break;
    }
    if (cursor + size > bytes.length) throw new Error('Truncated WASM section');
    if (id === 11) ranges.push([cursor, cursor + size]);
    cursor += size;
  }
  return ranges;
}

export function redactWasmBuildPaths(bytes) {
  const spans = detectedSpans(bytes);
  if (!spans.length) return { bytes };
  const inputSha = sha(bytes);
  const expected = reviewed.get(inputSha);
  if (!expected || expected[0] !== spans.length) throw new Error('Unreviewed WASM build paths; private asset blocked');
  const ranges = dataSections(bytes);
  const output = Buffer.from(bytes);
  for (const [offset, length] of spans) {
    if (length < 4 || !ranges.some(([start, end]) => offset >= start && offset + length <= end)) {
      throw new Error('WASM build path lies outside a reviewed data section');
    }
    // Same-width ASCII placeholders preserve every data address, length and
    // UTF-8 string boundary. No code, imports, exports or section sizes change.
    output.write('/' + '_'.repeat(length - 2) + '/', offset, length, 'ascii');
  }
  if (containsWasmBuildPath(output) || !WebAssembly.validate(output) || sha(output) !== expected[1]) {
    throw new Error('WASM redaction failed the exact output check');
  }
  return { bytes: output, transform: { name: 'wasm-build-path-redaction-v1', redactedPrefixes: spans.length } };
}
