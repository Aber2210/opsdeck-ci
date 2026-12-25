/** 日志环形缓冲与批量 IPC 合并器单测（真实现 scripts/log-ring.js） */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { RingBuffer, LogBatcher } = require('../../scripts/log-ring.js');

test('RingBuffer: 固定容量覆盖最旧，toArray 保持时间序', () => {
  const r = new RingBuffer(3);
  for (const n of [1, 2, 3, 4, 5]) r.push(n);
  assert.equal(r.length, 3);
  assert.deepEqual(r.toArray(), [3, 4, 5]);
  r.push(6);
  assert.deepEqual(r.toArray(), [4, 5, 6]);
  assert.equal(r.toArray().length, 3);
});

test('RingBuffer: 未满/清空/容量边界', () => {
  const r = new RingBuffer(2);
  r.push('a');
  assert.deepEqual(r.toArray(), ['a']);
  r.clear();
  assert.equal(r.length, 0);
  assert.deepEqual(r.toArray(), []);
  r.push('b'); r.push('c'); r.push('d');
  assert.deepEqual(r.toArray(), ['c', 'd']);
  const one = new RingBuffer(1);
  one.push(1); one.push(2);
  assert.deepEqual(one.toArray(), [2]);
  const bad = new RingBuffer(0);
  bad.push(9);
  assert.deepEqual(bad.toArray(), [9]);
  assert.deepEqual(RingBuffer.from([1, 2, 3, 4], 2).toArray(), [3, 4]);
});

test('LogBatcher: 按服务合并，定时器到点批量 flush', () => {
  const flushed = [];
  let timerFn = null, cleared = 0;
  const b = new LogBatcher({
    flush: (id, entries) => flushed.push([id, entries]),
    maxEntries: 100, intervalMs: 50,
    setTimer: (fn) => { timerFn = fn; return 1; },
    clearTimer: () => { cleared++; },
  });
  b.push('s1', { n: 1 });
  b.push('s1', { n: 2 });
  b.push('s2', { n: 3 });
  assert.equal(flushed.length, 0);
  assert.ok(timerFn);
  timerFn();
  assert.equal(flushed.length, 2);
  assert.deepEqual(flushed, [['s1', [{ n: 1 }, { n: 2 }]], ['s2', [{ n: 3 }]]]);
  assert.equal(b.pending.size, 0);
  assert.equal(cleared, 0);
  b.flush();
  assert.equal(flushed.length, 2, '空 flush 不应触发回调');
});

test('LogBatcher: 达到 maxEntries 立即 flush 并清定时器；discard 仅丢指定服务', () => {
  const flushed = [];
  let cleared = 0, timers = 0;
  const b = new LogBatcher({
    flush: (id, entries) => flushed.push([id, entries.length]),
    maxEntries: 3, intervalMs: 50,
    setTimer: () => { timers++; return timers; },
    clearTimer: () => { cleared++; },
  });
  b.push('s1', 1);
  b.push('s1', 2);
  b.push('s1', 3);
  assert.deepEqual(flushed, [['s1', 3]]);
  assert.equal(cleared, 1, '立即 flush 应清理已排定的定时器');
  b.push('s1', 4);
  b.push('s2', 5);
  b.discard('s1');
  b.flush();
  assert.deepEqual(flushed, [['s1', 3], ['s2', 1]]);
  b.discard('s2');
  assert.equal(b.pending.size, 0);
  assert.equal(b.count, 0);
});

test('LogBatcher: 单服务 flush 异常不影响其他服务', () => {
  const seen = [];
  let timerFn = null;
  const b = new LogBatcher({
    flush: (id) => { if (id === 'bad') throw new Error('boom'); seen.push(id); },
    maxEntries: 10, intervalMs: 50,
    setTimer: (fn) => { timerFn = fn; return 1; },
    clearTimer: () => {},
  });
  b.push('bad', 1);
  b.push('ok', 2);
  assert.ok(timerFn);
  timerFn();
  assert.deepEqual(seen, ['ok']);
  assert.equal(b.pending.size, 0);
});
