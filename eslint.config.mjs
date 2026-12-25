/* [E-06] 最低限度 lint 门禁：no-undef 拦截"注释即代码"类缺陷（settings.js 的 p、lsmctl 的 path、
 * tauri-bridge 的 stub 三例均可被此规则当场拦截）；no-unused-vars 先行 warn，清理后升级 error。 */
const nodeGlobals = { process: 'readonly', Buffer: 'readonly', console: 'readonly', URL: 'readonly', URLSearchParams: 'readonly', AbortController: 'readonly', AbortSignal: 'readonly', fetch: 'readonly', structuredClone: 'readonly', TextDecoder: 'readonly', TextEncoder: 'readonly', setTimeout: 'readonly', clearTimeout: 'readonly', setInterval: 'readonly', clearInterval: 'readonly', require: 'readonly', module: 'writable', exports: 'writable', __dirname: 'readonly', __filename: 'readonly' };
const browserGlobals = { window: 'readonly', document: 'readonly', navigator: 'readonly', localStorage: 'readonly', location: 'readonly', console: 'readonly', process: 'readonly', Buffer: 'readonly', setTimeout: 'readonly', clearTimeout: 'readonly', setInterval: 'readonly', clearInterval: 'readonly', requestAnimationFrame: 'readonly', cancelAnimationFrame: 'readonly', fetch: 'readonly', indexedDB: 'readonly', caches: 'readonly', Response: 'readonly', URL: 'readonly', URLSearchParams: 'readonly', AbortController: 'readonly', AbortSignal: 'readonly', MutationObserver: 'readonly', IntersectionObserver: 'readonly', ResizeObserver: 'readonly', CustomEvent: 'readonly', Event: 'readonly', matchMedia: 'readonly', getComputedStyle: 'readonly', crypto: 'readonly', Worker: 'readonly', File: 'readonly', FileReader: 'readonly' };
export default [
  {
    files: ['main.js', 'preload.js', 'scripts/**/*.js'],
    ignores: ['scripts/pwa-sw.js'],
    languageOptions: { ecmaVersion: 2023, sourceType: 'commonjs', globals: nodeGlobals },
    rules: {
      'no-undef': 'error',
      'no-unused-vars': ['warn', { args: 'none', caughtErrors: 'none' }],
    },
  },
  {
    /* Service Worker（scripts/pwa-sw.js）：worker 全局，非 CJS 非 ESM */
    files: ['scripts/pwa-sw.js'],
    languageOptions: {
      ecmaVersion: 2023,
      sourceType: 'script',
      globals: { self: 'readonly', clients: 'readonly', caches: 'readonly', skipWaiting: 'readonly', Response: 'readonly', fetch: 'readonly', console: 'readonly', setInterval: 'readonly', indexedDB: 'readonly' },
    },
    rules: { 'no-undef': 'error', 'no-unused-vars': ['warn', { args: 'none', caughtErrors: 'none' }] },
  },
  {
    files: ['src/js/**/*.js'],
    ignores: ['src/js/workers/**'],
    languageOptions: { ecmaVersion: 2023, sourceType: 'module', globals: browserGlobals },
    rules: {
      'no-undef': 'error',
      'no-unused-vars': ['warn', { args: 'none', caughtErrors: 'none' }],
    },
  },
  {
    files: ['src/js/workers/**/*.js'],
    languageOptions: {
      ecmaVersion: 2023,
      sourceType: 'module',
      globals: { self: 'readonly', postMessage: 'writable', onmessage: 'writable', console: 'readonly', setTimeout: 'readonly', clearTimeout: 'readonly' },
    },
    rules: { 'no-undef': 'error', 'no-unused-vars': ['warn', { args: 'none', caughtErrors: 'none' }] },
  },
  {
    files: ['test/**/*.js'],
    languageOptions: { ecmaVersion: 2023, sourceType: 'commonjs', globals: Object.assign({}, nodeGlobals, { window: 'readonly', document: 'readonly' }) },
    rules: { 'no-undef': 'error', 'no-unused-vars': ['warn', { args: 'none', caughtErrors: 'none' }] },
  },
  { ignores: ['node_modules/', 'release/', 'dist/', 'docs-site/', 'src-tauri/', 'src/vendor/', 'test-results/'] },
];
