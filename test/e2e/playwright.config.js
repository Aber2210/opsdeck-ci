// test/e2e/playwright.config.js
/* [v15.0.1] testMatch 限定 electron.spec：tauri.spec.js 是 node:test 骨架（skip 门控），
   被 playwright 误捡会混入 TAP 输出。
   [N131 R273] LSM_RUNTIME=tauri 时不匹配 Electron 用例（Tauri 轨迹用 node --test 运行
   test/e2e/tauri.spec.js 与 tauri-runtime-cdp.test.js）；默认/electron 保持原匹配不变。 */
const { runtimeFromEnv } = require('./runtime-select.js');
const RT = runtimeFromEnv(process.env);
if (RT.invalid) throw new Error('LSM_RUNTIME 非法：' + RT.invalid + '（仅支持 electron|tauri）');
module.exports = { testDir: __dirname, timeout: 90000, workers: 1, retries: 0,
  testMatch: RT.runtime === 'tauri' ? /a^/ : /electron\.spec\.js$/,
  use: { trace: 'retain-on-failure' }, reporter: [['list']] };
