/** [N113][R264] headless 旗标统一单测：SMOKE/BENCH/E2E 优先级与命令行/环境变量 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { resolveHeadlessFlags } = require('../../scripts/headless-lib.js');

test('resolveHeadlessFlags: 默认非 headless', () => {
  assert.deepEqual(resolveHeadlessFlags({}, []), { e2e: false, smoke: false, bench: false, headless: false, tag: null, userDataPrefix: null });
  assert.deepEqual(resolveHeadlessFlags(), { e2e: false, smoke: false, bench: false, headless: false, tag: null, userDataPrefix: null });
});

test('resolveHeadlessFlags: 命令行与服务端环境变量均识别', () => {
  assert.deepEqual(resolveHeadlessFlags({}, ['--smoke']), { e2e: false, smoke: true, bench: false, headless: true, tag: 'SMOKE', userDataPrefix: 'lsm-smoke-data-' });
  assert.equal(resolveHeadlessFlags({ LSM_BENCH: '1' }, []).tag, 'BENCH');
  assert.equal(resolveHeadlessFlags({}, ['--e2e']).tag, 'E2E');
  assert.equal(resolveHeadlessFlags({ LSM_E2E: '1' }, []).e2e, true);
  assert.equal(resolveHeadlessFlags({ LSM_SMOKE: '1' }, []).headless, true);
});

test('resolveHeadlessFlags: 组合时 tag 优先级 E2E > SMOKE > BENCH', () => {
  const r = resolveHeadlessFlags({ LSM_E2E: '1', LSM_SMOKE: '1', LSM_BENCH: '1' }, ['--bench']);
  assert.equal(r.headless, true);
  assert.equal(r.e2e && r.smoke && r.bench, true);
  assert.equal(r.tag, 'E2E');
  assert.equal(r.userDataPrefix, 'lsm-e2e-data-');
  assert.equal(resolveHeadlessFlags({ LSM_E2E: '0' }, ['--smoke', '--bench']).tag, 'SMOKE');
});
