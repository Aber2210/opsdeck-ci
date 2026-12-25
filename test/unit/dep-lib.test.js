/** [N30] 依赖拓扑单测：topoSortServices / depClosure（自 main.js 迁出的纯函数语义锁） */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { topoSortServices, depClosure, bestWithin, resolveDeps } = require('../../scripts/dep-lib.js');

test('topoSortServices: 依赖先行且检测环', () => {
  const svcs = [{ id: 'a', dependsOn: ['b'] }, { id: 'b', dependsOn: ['c'] }, { id: 'c' }];
  const r = topoSortServices(svcs);
  assert.equal(r.cycle, false);
  assert.ok(r.order.indexOf('c') < r.order.indexOf('b'));
  assert.ok(r.order.indexOf('b') < r.order.indexOf('a'));
  const cyc = topoSortServices([{ id: 'a', dependsOn: ['b'] }, { id: 'b', dependsOn: ['a'] }]);
  assert.equal(cyc.cycle, true);
});

test('topoSortServices: 忽略未知依赖与空输入', () => {
  const r = topoSortServices([{ id: 'a', dependsOn: ['x'] }, { id: 'b' }]);
  assert.equal(r.cycle, false);
  assert.deepEqual(r.order, ['a', 'b']);
  assert.deepEqual(topoSortServices(null), { order: [], cycle: false });
});

test('bestWithin: 范围内取最高版本，无满足返回 null', () => {
  const vers = ['1.0.0', '1.2.0', '2.0.0', '2.1.0'];
  assert.equal(bestWithin(vers, '^1.0.0'), '1.2.0');
  assert.equal(bestWithin(vers, '~2.0.0'), '2.0.0');
  assert.equal(bestWithin(vers, '*'), '2.1.0');
  assert.equal(bestWithin(vers, '>=1.1.0'), '2.1.0');
  assert.equal(bestWithin(vers, '^3.0.0'), null);
  assert.equal(bestWithin([], '*'), null);
  assert.equal(bestWithin(null, '*'), null);
});

test('resolveDeps: 候选报告列出 ranges/candidates/chosen，冲突时同样返回报告', () => {
  const available = { a: ['1.0.0', '1.1.0', '2.0.0'], b: ['3.0.0'] };
  const depsOf = (name) => (name === 'a' ? [{ name: 'b', range: '^3.0.0' }] : []);
  const ok = resolveDeps(available, [{ name: 'a', range: '^1.0.0' }], depsOf);
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.plan, [{ name: 'a', version: '1.1.0' }, { name: 'b', version: '3.0.0' }]);
  const ra = ok.report.find(x => x.name === 'a');
  assert.deepEqual(ra.ranges, ['^1.0.0']);
  assert.deepEqual(ra.candidates, ['1.1.0', '1.0.0']);
  assert.equal(ra.chosen, '1.1.0');
  const rb = ok.report.find(x => x.name === 'b');
  assert.deepEqual(rb.ranges, ['^3.0.0']);
  assert.deepEqual(rb.candidates, ['3.0.0']);
  assert.equal(rb.chosen, '3.0.0');
  const bad = resolveDeps(available, [{ name: 'a', range: '^3.0.0' }], depsOf);
  assert.equal(bad.ok, false);
  assert.ok(bad.error.includes('依赖冲突'));
  assert.equal(bad.report[0].name, 'a');
  assert.deepEqual(bad.report[0].candidates, []);
  assert.equal(bad.report[0].chosen, null);
});

test('depClosure: 传递闭包、跳过 archived 依赖且不反向包含', () => {
  const svcs = [{ id: 'a', dependsOn: ['b', 'c'] }, { id: 'b', dependsOn: ['d'] }, { id: 'c', archived: true }, { id: 'd' }, { id: 'e', dependsOn: ['a'] }];
  const ids = depClosure(svcs, 'a').map(s => s.id);
  assert.equal(ids[0], 'a');
  assert.ok(ids.includes('b') && ids.includes('d'));
  assert.ok(!ids.includes('c'));
  assert.ok(!ids.includes('e'));
});
