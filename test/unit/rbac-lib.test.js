/** [N127 R215] 服务级 ACL（allowTagsPerUser）语义单测 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { LEVEL, ACTIONS, can, aclEntries, allowedTagsFor, canAccessService, filterVisibleServices } = require('../../scripts/rbac-lib.js');

test('rbac: can 角色层级保持既有语义', () => {
  assert.equal(can('admin', 'admin'), true);
  assert.equal(can('approver', 'approve'), true);
  assert.equal(can('operator', 'approve'), false);
  assert.equal(can('viewer', 'propose'), false);
  assert.equal(can('nobody', 'read'), false);
  assert.deepEqual(Object.keys(LEVEL), ['viewer', 'operator', 'approver', 'admin']);
  assert.deepEqual(Object.keys(ACTIONS), ['read', 'propose', 'approve', 'admin']);
});

test('rbac ACL: allowedTagsFor 显式列表/通配/未列/非法条目', () => {
  const policy = { allowTagsPerUser: { alice: ['web', ' api ', '', 3], '*': ['base'], bob: [], carol: 'bad' } };
  assert.deepEqual(allowedTagsFor('alice', policy), ['web', 'api']);
  assert.deepEqual(allowedTagsFor('unknown', policy), ['base']);
  assert.deepEqual(allowedTagsFor('bob', policy), []);
  assert.deepEqual(allowedTagsFor('carol', policy), []);
  assert.equal(allowedTagsFor('dave', {}), null);
  assert.equal(allowedTagsFor('dave', { allowTagsPerUser: 'bad' }), null);
  assert.equal(allowedTagsFor('dave', { allowTagsPerUser: [] }), null);
  assert.equal(aclEntries({ allowTagsPerUser: { a: [] } }) !== null, true);
  assert.equal(aclEntries(null), null);
});

test('rbac ACL: canAccessService admin 旁路/未配置不限制/空集与通配', () => {
  const policy = { allowTagsPerUser: { alice: ['web'], bob: [], '*': [] } };
  const web = { id: 'w', tags: ['web', 'prod'] };
  const db = { id: 'd', tags: ['db'] };
  const untagged = { id: 'u' };
  assert.equal(canAccessService('admin', 'admin', db, policy), true);
  assert.equal(canAccessService('alice', 'operator', web, policy), true);
  assert.equal(canAccessService('alice', 'operator', db, policy), false);
  assert.equal(canAccessService('alice', 'operator', untagged, policy), false);
  assert.equal(canAccessService('bob', 'viewer', web, policy), false);
  assert.equal(canAccessService('stranger', 'viewer', web, policy), false);
  assert.equal(canAccessService('alice', 'operator', db, {}), true);
  assert.equal(canAccessService('alice', 'operator', db, null), true);
  assert.equal(canAccessService('alice', 'operator', db, { allowTagsPerUser: { '*': ['db'] } }), true);
  assert.equal(canAccessService('alice', 'operator', null, policy), false);
});

test('rbac ACL: filterVisibleServices 按类型与 tag 交集过滤，返回副本', () => {
  const policy = { allowTagsPerUser: { alice: ['web'], bob: [], '*': ['db'] } };
  const svcs = [{ id: '1', tags: ['web'] }, { id: '2', tags: ['db'] }, { id: '3' }];
  const a = filterVisibleServices('alice', 'operator', svcs, policy);
  assert.deepEqual(a.map(s => s.id), ['1']);
  assert.notEqual(a, svcs);
  assert.deepEqual(filterVisibleServices('bob', 'viewer', svcs, policy), []);
  assert.deepEqual(filterVisibleServices('zed', 'viewer', svcs, policy).map(s => s.id), ['2']);
  assert.equal(filterVisibleServices('admin', 'admin', svcs, policy).length, 3);
  assert.equal(filterVisibleServices('alice', 'operator', svcs, {}).length, 3);
  assert.deepEqual(filterVisibleServices('alice', 'operator', null, policy), []);
});
