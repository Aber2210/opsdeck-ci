/** [N119 R311] 15.0 scope 生成器单测：矩阵聚合、弃用议程、quorum 证据判据与 Tauri 复评数据。 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { summarizeMatrix, buildScope } = require('../../scripts/15.0-scope.js');

const MATRIX = [
  '| # | 需求 | 状态 | 实现位置 |',
  '|---|---|---|---|',
  '| R1 | 已实现 | ✅ | scripts/a.js |',
  '| R2 | 部分 | ⚠ | scripts/b.js（未全） |',
  '| R3 | 未做 | ❌ | —（未实现） |',
].join('\n');

const PARITY = [
  '| 通道 | Electron | Tauri |',
  '|---|---|---|',
  '| `a:x` | ✅ | ✅ |',
  '| `b:y` | ✅ | ✅ |',
].join('\n');

test('summarizeMatrix 统计总数与剩余项', () => {
  const m = summarizeMatrix(MATRIX);
  assert.equal(m.total, 3);
  assert.equal(m.ok, 1);
  assert.equal(m.warn, 1);
  assert.equal(m.no, 1);
  assert.deepEqual(m.remaining, [
    { id: 'R2', title: '部分', status: '⚠' },
    { id: 'R3', title: '未做', status: '❌' },
  ]);
});

test('buildScope 聚合三议程并保留诚实判据', () => {
  const scope = buildScope({
    matrixText: MATRIX,
    deprecations: { entries: [
      { target: 'GET /api', field: '?token', since: '14.1', remove: '15.0', removed: '15.0.1', message: '已移除' },
      { target: 'IPC x', field: 'old', since: '14.2', remove: '15.0', message: '待移除' },
    ] },
    quorum: { stats: { conflicts: 11 }, days: 100 },
    tauri: { parityMd: PARITY, cargoTestGreen: false, e2eGreen: false },
    version: '15.0', now: Date.UTC(2026, 0, 2),
  });
  assert.equal(scope.deprecations.length, 2);
  assert.equal(scope.deprecations[0].status, 'removed');
  assert.equal(scope.deprecations[1].status, 'pending');
  assert.equal(scope.quorum.verdict, 'review');
  assert.equal(scope.tauri.verdict, '维持 Electron 默认轨');
  assert.equal(scope.tauri.stats.ok, 2);
  assert.equal(scope.tauri.c3, false);
  assert.match(scope.markdown, /# 15\.0 Scope 与议程/);
  assert.match(scope.markdown, /- \[x\] GET \/api \?token/);
  assert.match(scope.markdown, /- \[ \] IPC x old/);
  assert.match(scope.markdown, /结论：\*\*review\*\*/);
  assert.match(scope.markdown, /剩余 2 项/);
});

test('quorum <90 天为 insufficient；Tauri 显式证据齐备才允许切换', () => {
  const s1 = buildScope({ matrixText: MATRIX, quorum: { stats: null, days: 30 }, tauri: { parityMd: PARITY } });
  assert.equal(s1.quorum.verdict, 'insufficient');
  assert.equal(s1.tauri.verdict, '维持 Electron 默认轨');
  const s2 = buildScope({ matrixText: MATRIX, quorum: { stats: { conflicts: 0 }, days: 90 },
    tauri: { parityMd: PARITY, cargoTestGreen: true, e2eGreen: true } });
  assert.equal(s2.quorum.verdict, 'hold');
  assert.equal(s2.tauri.verdict, '切换 Tauri 默认轨', '仅当静态判据 1/2 与显式 c3/c4 证据全提供时评估函数才给切换裁决');
  assert.equal(s2.tauri.c3, true);
  assert.equal(s2.tauri.c4, true);
});

test('空输入不抛错且给出空议程', () => {
  const s = buildScope({});
  assert.equal(s.matrix.total, 0);
  assert.match(s.markdown, /无条目/);
  assert.equal(s.quorum.verdict, 'insufficient');
});
