/** [N121 R316] calibrate-render 纯函数单测：最小样本保护、p50×1.5 对齐 50ms、clamp 与过滤。 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { calibrateRender, DEFAULTS } = require('../../scripts/calibrate-render.js');

test('样本不足（默认 3）拒绝校准，不编造预算', () => {
  const r = calibrateRender([10, 20]);
  assert.equal(r.ok, false);
  assert.equal(r.samples, 2);
  assert.match(r.reason, /2 < 3/);
  assert.equal(calibrateRender([]).ok, false);
});

test('过滤非正/非数值样本后再判最小样本', () => {
  const r = calibrateRender([10, NaN, -5, 'x', 20, 0]);
  assert.equal(r.ok, false);
  assert.equal(r.samples, 2);
});

test('p50×1.5 对齐 50ms', () => {
  const r = calibrateRender([200, 300, 400]);
  assert.equal(r.ok, true);
  assert.equal(r.p50, 300);
  assert.equal(r.budget, 450);
  assert.equal(r.samples, 3);
});

test('下限 200ms / 上限 2000ms clamp 与自定义覆盖', () => {
  assert.equal(calibrateRender([1, 2, 3]).budget, 200);
  assert.equal(calibrateRender([3000, 3000, 3000]).budget, 2000);
  assert.deepEqual(DEFAULTS, { minSamples: 3, min: 200, max: 2000, step: 50 });
  const r = calibrateRender([100, 100, 100], { min: 50, max: 120 });
  assert.equal(r.budget, 120);
});
