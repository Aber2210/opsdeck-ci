/** [N113][R274] 提案影响提示纯函数单测：scripts/impact-lib.js */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { computeImpact } = require('../../scripts/impact-lib.js');

test('computeImpact: 删除服务的上游依赖者进入 dependents（标记 removed）', () => {
  const cur = [
    { id: 'a', name: 'A', dependsOn: [] },
    { id: 'b', name: 'B', dependsOn: ['a'] },
    { id: 'c', name: 'C', dependsOn: ['b'] },
  ];
  const prop = [{ id: 'b', name: 'B', dependsOn: ['a'] }, { id: 'c', name: 'C', dependsOn: ['b'] }];
  const r = computeImpact(cur, prop);
  assert.deepEqual(r.dependents, [{ serviceId: 'b', service: 'B', dependsOn: 'a', dependsOnName: 'A', removed: true }]);
  assert.equal(r.missingHealth.length, 0);
  assert.deepEqual(r.brokenDeps, [{ serviceId: 'b', service: 'B', missing: 'a' }]);
});

test('computeImpact: 修改服务影响上游，新增/修改缺健康检查与悬空依赖', () => {
  const cur = [
    { id: 'db', name: 'DB', health: { type: 'tcp' }, dependsOn: [] },
    { id: 'api', name: 'API', health: { type: 'tcp' }, dependsOn: ['db'] },
    { id: 'web', name: 'Web', health: { type: 'http' }, dependsOn: ['api'] },
    { id: 'cache', name: 'Cache', health: { type: 'tcp' }, dependsOn: [] },
  ];
  const prop = [
    { id: 'db', name: 'DB', health: { type: 'tcp' }, dependsOn: [] },
    { id: 'api', name: 'API', health: { type: 'tcp' }, dependsOn: ['db', 'ghost'] },
    { id: 'web', name: 'Web', health: { type: 'http' }, dependsOn: ['api'] },
    { id: 'worker', name: 'Worker', health: { type: 'none' }, dependsOn: ['api'] },
    { id: 'cache', name: 'Cache', health: { type: 'none' }, dependsOn: [] },
  ];
  const r = computeImpact(cur, prop);
  assert.deepEqual(r.dependents, [{ serviceId: 'web', service: 'Web', dependsOn: 'api', dependsOnName: 'API', removed: false }]);
  assert.deepEqual(r.missingHealth.map(x => x.serviceId), ['worker', 'cache']);
  assert.deepEqual(r.brokenDeps, [{ serviceId: 'api', service: 'API', missing: 'ghost' }]);
});

test('computeImpact: 空/非法输入与非对象项安全处理', () => {
  assert.deepEqual(computeImpact(null, undefined), { dependents: [], missingHealth: [], brokenDeps: [] });
  const r = computeImpact([null, 5, { id: 'a', name: 'A', dependsOn: ['a'] }], [{ id: 'a', name: 'A', dependsOn: ['a'] }]);
  assert.equal(r.dependents.length, 0);
  assert.equal(r.brokenDeps.length, 0);
});
