/** [N131 R273] LSM_RUNTIME 双运行时选择纯函数单测（E2E 本体仅 Actions，本机不运行 E2E） */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const rt = require('../../test/e2e/runtime-select.js');

test('[N131 R273] normalizeRuntime 与默认 electron', () => {
  assert.deepEqual(rt.RUNTIMES, ['electron', 'tauri']);
  assert.equal(rt.normalizeRuntime(' Tauri '), 'tauri');
  assert.equal(rt.normalizeRuntime('electron'), 'electron');
  assert.equal(rt.normalizeRuntime('webkit'), '');
  assert.equal(rt.normalizeRuntime(null), '');
  assert.deepEqual(rt.runtimeFromEnv({}), { runtime: 'electron', source: 'default', invalid: '' });
  assert.deepEqual(rt.runtimeFromEnv(undefined), { runtime: 'electron', source: 'default', invalid: '' });
  assert.deepEqual(rt.runtimeFromEnv({ LSM_RUNTIME: 'tauri' }), { runtime: 'tauri', source: 'LSM_RUNTIME', invalid: '' });
  assert.deepEqual(rt.runtimeFromEnv({ LSM_RUNTIME: 'ELECTRON' }), { runtime: 'electron', source: 'LSM_RUNTIME', invalid: '' });
  assert.deepEqual(rt.runtimeFromEnv({ LSM_RUNTIME: 'bad' }), { runtime: 'electron', source: 'LSM_RUNTIME', invalid: 'bad' });
});

test('[N131 R273] 旧门控兼容与显式 LSM_RUNTIME 优先级', () => {
  assert.deepEqual(rt.runtimeFromEnv({ LSM_TAURI_E2E: '1' }), { runtime: 'tauri', source: 'legacy', invalid: '' });
  assert.deepEqual(rt.runtimeFromEnv({ LSM_TAURI_CDP_E2E: '1' }), { runtime: 'tauri', source: 'legacy', invalid: '' });
  /* 显式 LSM_RUNTIME=electron 覆盖旧门控 */
  assert.equal(rt.specActive({ LSM_RUNTIME: 'electron', LSM_TAURI_E2E: '1' }, 'tauri-driver'), false);
  assert.equal(rt.specActive({ LSM_RUNTIME: 'tauri' }, 'tauri-driver'), true);
  assert.equal(rt.specActive({ LSM_RUNTIME: 'tauri' }, 'tauri-cdp'), true);
  assert.equal(rt.specActive({ LSM_TAURI_E2E: '1' }, 'tauri-driver'), true);
  assert.equal(rt.specActive({ LSM_TAURI_E2E: '1' }, 'tauri-cdp'), false);
  assert.equal(rt.specActive({ LSM_TAURI_CDP_E2E: '1' }, 'tauri-cdp'), true);
  assert.equal(rt.specActive({}, 'tauri-driver'), false);
  assert.equal(rt.specActive({ LSM_RUNTIME: 'bad' }, 'tauri-driver'), false);
});

test('[N131 R273] 跳过原因与运行时规格（默认门禁仍为 electron）', () => {
  assert.equal(rt.specSkipReason({}, 'tauri-driver'), 'LSM_RUNTIME=electron：跳过 Tauri 运行时用例');
  assert.match(rt.specSkipReason({ LSM_RUNTIME: 'bad' }, 'tauri-driver'), /LSM_RUNTIME 非法/);
  assert.match(rt.specSkipReason({ LSM_RUNTIME: 'tauri' }, 'tauri-driver'), /^$/);
  assert.match(rt.specSkipReason({ LSM_TAURI_E2E: '1' }, 'tauri-cdp'), /LSM_TAURI_CDP_E2E=1/);
  assert.deepEqual(rt.runtimeSpec({}), { runtime: 'electron', source: 'default', invalid: '', runner: 'playwright-electron', specs: ['test/e2e/electron.spec.js'] });
  assert.deepEqual(rt.runtimeSpec({ LSM_RUNTIME: 'tauri' }), { runtime: 'tauri', source: 'LSM_RUNTIME', invalid: '', runner: 'node:test/tauri-driver', specs: ['test/e2e/tauri.spec.js', 'test/e2e/tauri-runtime-cdp.test.js'] });
});
