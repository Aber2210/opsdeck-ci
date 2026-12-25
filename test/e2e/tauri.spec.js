// [v12] Tauri 双轨 e2e 骨架：tauri-driver + WebDriver；N131 R273 起按 LSM_RUNTIME 选择（默认 electron 跳过，CI continue-on-error）
const test = require('node:test');
const assert = require('assert');
const { specActive, specSkipReason } = require('./runtime-select.js');
const HAS = specActive(process.env, 'tauri-driver');
const D = HAS ? require('selenium-webdriver') : null;
test.skip(!HAS, specSkipReason(process.env, 'tauri-driver') + '（tauri-driver，docs/14 实验位）');
test('tauri 冒烟：窗口出现（WebDriver）', { skip: !HAS }, async () => {
  const drv = await new D.Builder()
    .usingServer('http://127.0.0.1:4444')
    .withCapabilities({ 'tauri:options': { application: '../../src-tauri/target/debug/lsm' } })
    .forBrowser('wry')
    .build();
  try {
    await drv.wait(D.until.elementLocated({ css: '.brand-name' }), 20000);
  } finally { await drv.quit(); }
  assert.ok(true);
});
