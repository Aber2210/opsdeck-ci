/** [N112][R119] 仪表盘降采样单测：>600 点峰值保持、时间顺序、边界输入 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { downsampleSeries, MAX_POINTS } from '../../src/js/views/dashboard-lib.js';

test('downsampleSeries: 空/非数组/未超限原样返回', () => {
  assert.deepEqual(downsampleSeries(null), []);
  assert.deepEqual(downsampleSeries(undefined), []);
  const small = [{ t: 1, v: 2 }, { t: 2, v: 3 }];
  assert.equal(downsampleSeries(small), small);
  const exactly = Array.from({ length: 600 }, (_, i) => ({ t: i, v: i }));
  assert.equal(downsampleSeries(exactly).length, 600);
});

test('downsampleSeries: >600 点降采样且峰值/谷值保持、按时间有序', () => {
  const pts = Array.from({ length: 2000 }, (_, i) => ({ t: i, v: 10 }));
  pts[77].v = 1;
  pts[1234].v = 99;
  const out = downsampleSeries(pts, MAX_POINTS);
  assert.ok(out.length <= MAX_POINTS && out.length > 0);
  assert.ok(out.includes(pts[77]), '谷值点必须保留');
  assert.ok(out.includes(pts[1234]), '峰值点必须保留');
  for (let i = 1; i < out.length; i++) assert.ok(out[i].t > out[i - 1].t, '输出必须按时间顺序且无重复');
  const vals = out.map(p => p.v);
  assert.equal(Math.max(...vals), 99);
  assert.equal(Math.min(...vals), 1);
});

test('downsampleSeries: 自定义取值器与较小上限', () => {
  const pts = Array.from({ length: 100 }, (_, i) => ({ t: i, cpu: i, mem: 100 - i }));
  const byMem = downsampleSeries(pts, 10, p => p.mem);
  assert.ok(byMem.length <= 10);
  assert.ok(byMem.includes(pts[0]), '最大值点保留');
  assert.ok(byMem.includes(pts[99]), '最小值点保留');
  const cpu = downsampleSeries(pts, 10, p => p.cpu);
  assert.ok(cpu.includes(pts[99]));
  const single = downsampleSeries(pts, 1);
  assert.equal(single.length, 1);
  assert.equal(single[0], pts[0]);
});
