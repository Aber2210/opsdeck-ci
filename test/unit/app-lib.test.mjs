/** [N68] app.js 拆分纯函数库单测：src/js/app-lib.js */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { hourlyAlertCounts, cfgProposalStats, alertsCsv, renderPreview, os_hostname_placeholder } from '../../src/js/app-lib.js';

test('hourlyAlertCounts: 24 桶、近 24h 过滤与空列表兜底', () => {
  const now = new Date(2026, 11, 19, 12, 30, 0).getTime();
  const t0 = new Date(2026, 11, 19, 5, 0, 0).getTime();
  const t1 = new Date(2026, 11, 19, 5, 30, 0).getTime();
  const old = new Date(2026, 11, 18, 5, 0, 0).getTime();
  const arr = hourlyAlertCounts([{ ts: t0 }, { ts: t1 }, { ts: old }, { ts: now - 86400000 }], now);
  assert.equal(arr.length, 24);
  assert.equal(arr[5], 2);
  assert.equal(arr.reduce((a, b) => a + b, 0), 2);
  assert.deepEqual(hourlyAlertCounts([]), new Array(24).fill(0));
  assert.deepEqual(hourlyAlertCounts(null), new Array(24).fill(0));
});

test('cfgProposalStats: 提案统计与平均裁决分钟', () => {
  const base = 1700000000000;
  const props = [
    { by: 'alice', status: 'approved', ts: base, decidedAt: base + 120000 },
    { by: 'alice', status: 'rejected', ts: base, decidedAt: base + 60000 },
    { by: 'alice', status: 'pending', ts: base },
    { status: 'approved', decidedAt: base + 999999 },
    { by: 'bob', status: 'rejected', ts: base, decidedAt: base - 60000 },
  ];
  const stats = cfgProposalStats(props);
  assert.deepEqual(stats.alice, { propose: 3, approve: 1, reject: 1, avgDecideMin: 2 });
  assert.deepEqual(stats['?'], { propose: 1, approve: 1, reject: 0, avgDecideMin: null });
  assert.deepEqual(stats.bob, { propose: 1, approve: 0, reject: 1, avgDecideMin: 0 });
  assert.deepEqual(cfgProposalStats(), {});
});

test('alertsCsv: 表头、ISO 时间、引号转义与空值', () => {
  const ts = Date.UTC(2026, 11, 19, 3, 4, 5);
  const csv = alertsCsv([
    { ts, kind: 'fire', name: 'a"b', services: 'svc1', cond: 'cpu > 80' },
    { ts, kind: 'resolve', name: 'x, y', services: undefined, cond: null },
  ]);
  const lines = csv.split('\n');
  assert.equal(lines.length, 3);
  assert.equal(lines[0], 'ts,kind,name,services,cond');
  assert.equal(lines[1], '"2026-12-19T03:04:05.000Z","fire","a""b","svc1","cpu > 80"');
  assert.equal(lines[2], '"2026-12-19T03:04:05.000Z","resolve","x, y","",""');
  assert.equal(alertsCsv([]), 'ts,kind,name,services,cond\n');
});

test('renderPreview: 占位替换、主机占位与未知占位保留', () => {
  assert.equal(os_hostname_placeholder, '\u0000h');
  assert.equal(renderPreview('{name}@{host}:{metric} {unknown} {{service}}'), 'api-server@my-host:cpu {unknown} {api-server}');
  assert.equal(renderPreview('{service}|{name}|{cond}|{metric}|{value}|{message}'), 'api-server|api-server|cpu > 80 for 30s|cpu|92|…');
  assert.equal(renderPreview(''), '');
  assert.equal(renderPreview(null), '');
});
