/** [N119 R316] 性能年报纯函数单测：月度聚合、nearest-rank 分位数、样本采集与 Markdown 输出。 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { monthKey, quantile, summarizeSamples, collectSamplesFromDir, renderReport } = require('../../scripts/gen-perf-report.js');

test('monthKey 按 UTC 分月，非法时间归 unknown', () => {
  assert.equal(monthKey(Date.UTC(2026, 0, 15)), '2026-01');
  assert.equal(monthKey(Date.UTC(2026, 11, 1)), '2026-12');
  assert.equal(monthKey('not-a-date'), 'unknown');
});

test('quantile nearest-rank', () => {
  assert.equal(quantile([], 0.5), null);
  assert.equal(quantile([5, 1, 3], 0.5), 3);
  assert.equal(quantile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 0.9), 9);
  assert.equal(quantile([5, NaN, 3], 0.5), 3);
});

test('summarizeSamples 按月份×类别聚合 count/p50/p90/max', () => {
  const tsJan = Date.UTC(2026, 0, 10);
  const tsFeb = Date.UTC(2026, 1, 10);
  const rows = summarizeSamples([
    { ts: tsJan, kind: 'bench', ms: 100 }, { ts: tsJan, kind: 'bench', ms: 300 },
    { ts: tsJan, kind: 'bench', ms: 200 }, { ts: tsFeb, kind: 'bench', ms: 400 },
    { ts: tsJan, kind: 'render', ms: 'bad' },
  ]);
  assert.equal(rows.length, 3);
  assert.deepEqual(rows[0], { month: '2026-01', kind: 'bench', count: 3, p50: 200, p90: 300, max: 300 });
  assert.deepEqual(rows[1], { month: '2026-01', kind: 'render', count: 0, p50: null, p90: null, max: null });
  assert.equal(rows[2].month, '2026-02');
});

test('collectSamplesFromDir 采集 render/bench/smoke 样本', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-perf-'));
  fs.writeFileSync(path.join(dir, 'render-last.json'), JSON.stringify({ ms: 12.5, ts: Date.UTC(2026, 2, 1) }));
  fs.writeFileSync(path.join(dir, 'bench-report.json'), JSON.stringify({ ts: Date.UTC(2026, 2, 1), results: [{ name: 'start', ms: 80 }] }));
  fs.writeFileSync(path.join(dir, 'smoke-report.json'), JSON.stringify({ endTs: Date.UTC(2026, 2, 2), elapsedMs: 5000, peakRss: 200 * 1048576 }));
  const samples = collectSamplesFromDir(dir);
  assert.deepEqual(samples.map(s => [s.kind, s.name, s.ms]).sort(), [
    ['bench', 'start', 80], ['render', 'render', 12.5], ['smoke', 'peakRssMB', 200], ['smoke', 'wall', 5000],
  ]);
  assert.deepEqual(collectSamplesFromDir(path.join(dir, 'missing')), []);
});

test('renderReport 空样本给出诚实说明，非空输出矩阵与口径', () => {
  const empty = renderReport([], { now: Date.UTC(2026, 0, 1), source: 'test' });
  assert.equal(empty.months.length, 0);
  assert.match(empty.markdown, /暂无样本/);
  const rep = renderReport([{ ts: Date.UTC(2026, 0, 1), kind: 'bench', ms: 123.456 }], { now: Date.UTC(2026, 0, 1) });
  assert.match(rep.markdown, /\| 2026-01 \| bench \| 1 \| 123\.456 \| 123\.456 \| 123\.456 \|/);
  assert.match(rep.markdown, /perf-history\.json/);
});
