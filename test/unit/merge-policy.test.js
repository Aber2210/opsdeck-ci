/** [E-02] 三方合并与策略单测（node --test）：scripts/merge-lib.js + scripts/policy-lib.js 语义锁 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { autoMergeProposal, diffFields } = require('../../scripts/merge-lib.js');
const { validatePolicy } = require('../../scripts/policy-lib.js');
const { can, allowedTagsFor, canAccessService, filterVisibleServices } = require('../../scripts/rbac-lib.js');

test('autoMerge: 双改冲突 + 仅提案改自动', () => {
  const base = { s1: { id: 's1', note: 'b', port: 1 }, s2: { id: 's2', note: 'b' } };
  const cur = { s1: { id: 's1', note: 'local', port: 2 }, s2: { id: 's2', note: 'b' } };
  const prop = { s1: { id: 's1', note: 'local', port: 9 }, s2: { id: 's2', note: 'remote' } };
  const r = autoMergeProposal(cur, base, prop);
  assert.equal(r.conflicts.length, 1);
  assert.equal(r.conflicts[0].id, 's1');
  assert.ok(r.conflicts[0].fields.includes('port'));
  assert.equal(r.auto.s2.note, 'remote');
});

test('autoMerge: 新增自动 / 本地未动删除自动 / 本地改过删除冲突', () => {
  const base = { s1: { id: 's1', note: 'b' }, s2: { id: 's2', note: 'b' }, s3: { id: 's3', note: 'b' } };
  const cur = { s1: { id: 's1', note: 'b' }, s2: { id: 's2', note: 'local-edit' } };
  const prop = { s9: { id: 's9', note: 'new' } };   /* s2/s3 被提案删除 */
  const r = autoMergeProposal(cur, base, prop);
  assert.ok(r.auto.s9);
  const delConflict = r.conflicts.find(c => c.id === 's2');
  assert.ok(delConflict && delConflict.fields.includes('__deleted__'));   /* 本地改过 → 冲突 */
  assert.ok(!r.conflicts.find(c => c.id === 's3'));                        /* 本地未动 → 自动删 */
});

test('validatePolicy: 违规收集与通过', () => {
  const bad = validatePolicy([{ name: 'x', tags: ['production'], health: { type: 'none' }, env: [{ key: 'password', value: 'plain' }] }],
    { forbiddenEnvKeys: ['password', 'token'], requiredHealthTags: ['production'] });
  assert.equal(bad.ok, false);
  assert.equal(bad.violations.length, 2);
  const good = validatePolicy([{ name: 'y', tags: [], health: { type: 'http' }, env: [{ key: 'password', value: '${SECRET:pw}' }] }],
    { forbiddenEnvKeys: ['password'], requiredHealthTags: ['production'] });
  assert.equal(good.ok, true);
});

test('validateAllowTagsPerUser: 合法通过 / 结构非法与越界入违规', () => {   /* [N127 R215] */
  const ok = validatePolicy([], { allowTagsPerUser: { alice: ['web', 'api'], '*': [] } });
  assert.equal(ok.ok, true);
  const bad = validatePolicy([], { allowTagsPerUser: { 'bad user': ['x'], bob: 'nope', carol: [1, '  ', 'x'.repeat(41)] } });
  assert.equal(bad.ok, false);
  assert.ok(bad.violations.some(v => v.includes('allowTagsPerUser.bad user')));
  assert.ok(bad.violations.some(v => v.includes('allowTagsPerUser.bob')));
  assert.ok(bad.violations.some(v => v.includes('allowTagsPerUser.carol')));
  assert.equal(bad.violations.filter(v => v.includes('allowTagsPerUser.carol')).length, 3);
  const notObj = validatePolicy([], { allowTagsPerUser: ['x'] });
  assert.equal(notObj.ok, false);
  const many = {}; for (let i = 0; i < 201; i++) many['u' + i] = [];
  assert.ok(validatePolicy([], { allowTagsPerUser: many }).violations.some(v => v.includes('上限')));
  const manyTags = { a: Array.from({ length: 51 }, (_, i) => 't' + i) };
  assert.ok(validatePolicy([], { allowTagsPerUser: manyTags }).violations.some(v => v.includes('上限')));
});

test('[N131 R299] 共享 JSON 向量（merge_lib/rbac.rs 对齐）', () => {
  const mf = require('../../test/fixtures/merge-vectors.json');
  for (const c of mf.diffCases) assert.deepEqual(diffFields(c.cur, c.base, c.prop), c.expect);
  for (const c of mf.mergeCases) assert.deepEqual(autoMergeProposal(c.current, c.base, c.proposal), c.expect, c.name);
  const rf = require('../../test/fixtures/rbac-vectors.json');
  for (const c of rf.canCases) assert.equal(can(c.role, c.action), c.expect);
  for (const c of rf.allowedTagsCases) assert.deepEqual(allowedTagsFor(c.user, c.policy), c.expect);
  for (const c of rf.canAccessCases) assert.equal(canAccessService(c.user, c.role, c.svc, c.policy), c.expect);
  for (const c of rf.filterCases) assert.deepEqual(filterVisibleServices(c.user, c.role, c.services, c.policy).map(s => s.id), c.expect);
  for (const c of rf.policyCases) assert.deepEqual(validatePolicy(c.services, c.policy), c.expect);
});
