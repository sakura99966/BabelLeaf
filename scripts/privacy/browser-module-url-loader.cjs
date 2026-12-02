const { createHash } = require('node:crypto');

const rules = [
  {
    modules: [
      '/pdfjs-dist/legacy/build/pdf.min.mjs',
      '/apps/readest-app/public/vendor/pdfjs/pdf.min.mjs',
    ],
    sha256: '9fab0c910bf1484835c5c2aeb68f7eb3dfce7f9eb435a004526c5af86d70890c',
    pattern: /\bcreateRequire\(import\.meta\.url\)/g,
    count: 2,
    // This is PDF.js's Node-only canvas branch; the browser bundle must not
    // resolve native modules from a developer's source file location.
    replacement: 'createRequire("file:///__babelleaf_pdfjs__/pdf.min.mjs")',
  },
  {
    modules: ['/@zip.js/zip.js/lib/zip-core-base.js'],
    sha256: '7f2d744860441f5296294051ba91cabc853e574dfeb666399135a8b2df250a2d',
    pattern: /\bbaseURI\s*:\s*import\.meta\.url/g,
    count: 1,
    // In the deployed browser/worker, any relative worker URL is based on
    // its real runtime origin, not on the bundler's checkout.
    replacement: 'baseURI: globalThis.document?.baseURI ?? globalThis.location?.href',
  },
];

module.exports = function browserModuleUrlLoader(source) {
  const resource = this.resourcePath.replaceAll('\\', '/');
  const rule = rules.find((item) => item.modules.some((module) => resource.endsWith(module)));
  if (!rule) return source;
  if (createHash('sha256').update(source).digest('hex') !== rule.sha256
      || [...source.matchAll(rule.pattern)].length !== rule.count) {
    throw new Error('Pinned browser module changed; review the source-URL privacy transform');
  }
  return source.replace(rule.pattern, () => rule.replacement);
};
