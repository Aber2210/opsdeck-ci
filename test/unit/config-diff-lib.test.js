/** [N30] 配置差异/路径纯函数单测：scripts/config-diff-lib.js 语义锁 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { short, deepDiff, serviceDiff, detectConflicts, pathSet, pathGet, normalizeBaseArray } = require('../../scripts/config-diff-lib.js');

test('short: 截断与空值', () => {
  assert.equal(short(undefined), '');
  assert.equal(short('abc'), '"abc"');
  const s = short('x'.repeat(80));
  assert.equal(s.length, 58);
  assert.ok(s.endsWith('…'));
});

test('deepDiff: 类型/数组/对象键排序', () => {
  const out = [];
  deepDiff({ a: 1, b: [1] }, { a: 1, b: [2] }, 'x', out);
  assert.deepEqual(out.map(x => x.path), ['x.b']);
  const out2 = [];
  deepDiff('a', 1, 'r', out2);
  assert.equal(out2[0].path, 'r');
  assert.equal(out2[0].from, '"a"');
  assert.equal(out2[0].to, '1');
});

test('serviceDiff: 命令结构变化与字段差异', () => {
  const l = { name: 'l', commands: [{ id: 'c1', cmd: 'a' }] };
  const r = { name: 'r', commands: [{ id: 'c1', cmd: 'b' }] };
  const out = [];
  serviceDiff(l, r, out);
  const paths = out.map(x => x.path);
  assert.ok(paths.includes('name'));
  assert.ok(paths.includes('commands[c1].cmd'));
  const out2 = [];
  serviceDiff({ commands: [{ id: 'c1', cmd: 'a' }] }, { commands: [{ id: 'c1', cmd: 'a' }, { id: 'c2', cmd: 'b' }] }, out2);
  assert.equal(out2[0].path, 'commands');
});

test('detectConflicts: 仅双方同改才报冲突，支持 extBase 与 db 基线', () => {
  const base = { id: 'a', note: 'b', commands: [1] };
  const ext = { a: base };
  const c1 = detectConflicts({ ...base, note: 'L' }, { ...base, note: 'R' }, ext);
  assert.deepEqual(c1.fields, ['note']);
  assert.equal(detectConflicts({ ...base, note: 'L' }, { ...base }, ext), null);
  const c3 = detectConflicts({ ...base, note: 'L', commands: [3] }, { ...base, note: 'b', commands: [2] }, ext);
  assert.deepEqual(c3.fields, ['commands']);
  const c4 = detectConflicts({ ...base, note: 'L' }, { ...base, note: 'R' }, null, { a: base });
  assert.deepEqual(c4.fields, ['note']);
  assert.equal(detectConflicts({ ...base, note: 'L' }, { ...base, note: 'R' }, null, {}), null);
});

test('pathSet/pathGet: 点号/数组索引与原型链拒绝', () => {
  const o = { commands: [{ cmd: 'a' }, { cmd: 'b' }] };
  pathSet(o, 'commands[1].cmd', 'B');
  assert.equal(pathGet(o, 'commands[1].cmd'), 'B');
  pathSet(o, 'health.port', '9');
  assert.equal(o.health.port, '9');
  pathSet(o, '__proto__.polluted', 1);
  pathSet(o, 'constructor.prototype.polluted', 1);
  assert.equal({}.polluted, undefined);
  assert.equal(pathGet(o, '__proto__'), undefined);
  assert.equal(pathGet(o, 'missing.deep'), undefined);
});

test('normalizeBaseArray: 数组转 map，非法输入 null', () => {
  const m = normalizeBaseArray([{ id: 'a', name: 'x' }, { name: 'no-id' }]);
  assert.equal(m.a.name, 'x');
  assert.equal(Object.keys(m).length, 1);
  assert.equal(normalizeBaseArray(null), null);
});
