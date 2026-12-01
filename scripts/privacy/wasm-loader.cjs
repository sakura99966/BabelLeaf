// Runs before Webpack computes content-addressed names for emitted WASM.
const privacyModule = import('./wasm-build-paths.mjs');

module.exports = function babelleafWasmPrivacyLoader(bytes) {
  this.addDependency(require.resolve('./wasm-build-paths.mjs'));
  const done = this.async();
  privacyModule.then(({ redactWasmBuildPaths }) => {
    let result;
    try { result = redactWasmBuildPaths(bytes).bytes; }
    catch { done(new Error('WASM privacy qualification blocked an unreviewed build asset')); return; }
    done(null, result);
  }, () => done(new Error('Could not load the WASM privacy qualification policy')));
};
module.exports.raw = true;
