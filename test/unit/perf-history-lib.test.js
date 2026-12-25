/** [N121 R290] 性能历史基线纯函数单测：中位数基线、容差回归检测、render 对比、追加上限。 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { quantile, compareHistory, appendHistory } = require('../../scripts/perf-history-lib.js');

test('quantile nearest-rank 与空集', () => {
  assert.equal(quantile([], 0.5), null);
  assert.equal(quantile([30, 10, 20], 0.5), 20);
  assert.equal(quantile([10, 20, 30, 40], 0.9), 40);
  assert.equal(quantile([10, NaN, 30], 0.5), 10);
});

test('无历史基线：视为首次记录，不报回归', () => {
  const r = compareHistory({ bench: { start: 100 }, renderMs: 10 }, { entries: [] });
  assert.deepEqual(r, { ok: true, baseline: null, regressions: [], tolPct: 20, compared: 0 });
});

test('bench 各项与历史中位数比较：容差内通过，超出容差报回归', () => {
  const history = { entries: [
    { bench: { start: 100, stop: 50 }, renderMs: 10 },
    { bench: { start: 110, stop: 52 }, renderMs: 12 },
    { bench: { start: 120, stop: 54 }, renderMs: 14 },
  ] };
  const ok = compareHistory({ bench: { start: 130, stop: 60 }, renderMs: 14 }, history, { tolPct: 20 });
  assert.equal(ok.ok, true);
  assert.equal(ok.compared, 3);
  assert.equal(ok.baseline.start, 110);
  assert.equal(ok.baseline.stop, 52);
  assert.equal(ok.baseline.renderMs, 12);
  const bad = compareHistory({ bench: { start: 140, stop: 60 }, renderMs: 15.5 }, history, { tolPct: 20 });
  assert.equal(bad.ok, false);
  assert.deepEqual(bad.regressions.map(x => x.metric), ['bench:start', 'render']);
  assert.equal(bad.regressions[0].base, 110);
  assert.equal(bad.regressions[0].cur, 140);
  assert.equal(bad.regressions[0].pct, 27.3);
});

test('缺失当前指标跳过（不计 compared / 不报回归）', () => {
  const history = { entries: [{ bench: { start: 100 }, renderMs: 10 }, { bench: { start: 100 }, renderMs: 10 }] };
  const r = compareHistory({ bench: {}, renderMs: null }, history);
  assert.equal(r.ok, true);
  assert.equal(r.compared, 0);
});

test('appendHistory 截断到上限（默认 50）', () => {
  const hist = { entries: Array.from({ length: 60 }, (_, i) => ({ i })) };
  const next = appendHistory(hist, { i: 60 });
  assert.equal(next.entries.length, 50);
  assert.equal(next.entries[0].i, 11);
  assert.equal(next.entries[49].i, 60);
  assert.equal(hist.entries.length, 60, '不修改入参');
  assert.deepEqual(appendHistory(null, { a: 1 }, 3).entries, [{ a: 1 }]);
});
