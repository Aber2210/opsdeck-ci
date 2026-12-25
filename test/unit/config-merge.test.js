/** [F-07] 审批 CRDT 三方合并 + 策略校验单测（node --test）：
 *  两客户端并发改不同字段 → approve 双方保留（不整体覆盖）；同字段双改 → 409 冲突语义；
 *  策略违规（production 标签 + 明文 env）→ 409 violations；提案删除/新增/无 base 首审批语义。 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { resolveApproval } = require('../../scripts/config-merge-lib.js');

const svc = (id, extra) => Object.assign({ id, name: 'svc-' + id, type: 'generic' }, extra);
const LOOSE_POLICY = undefined;   /* config-server 无 policy.json 时的内置宽松默认（与 policy-lib 默认语义一致） */

test('并发改不同字段：approve 后双方字段均保留（README:58 CRDT 承诺落地，不再整体覆盖）', () => {
  const base = { schemaVersion: 2, services: [svc('s0', { note: 'a', openUrl: 'u0' })], terminals: [], profiles: [], templates: [] };
  /* 客户端 A 改 note 并获批落地 → current；客户端 B 基于 base 改 openUrl 后提交提案 */
  const current = { ...base, services: [svc('s0', { note: 'A1', openUrl: 'u0' })] };
  const proposalB = { schemaVersion: 2, services: [svc('s0', { note: 'a', openUrl: 'B1' })] };
  const r = resolveApproval(current, base, proposalB, LOOSE_POLICY);
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.merged.services[0].note, 'A1', 'A 侧改动被整体覆盖');
  assert.equal(r.merged.services[0].openUrl, 'B1', 'B 侧改动丢失');
});

test('同字段双改 → ok:false + 冲突进 violations（409 语义，保留 current 不静默取舍）', () => {
  const base = { services: [svc('s0', { note: 'a' })] };
  const current = { services: [svc('s0', { note: 'A1' })] };
  const proposal = { services: [svc('s0', { note: 'B1' })] };
  const r = resolveApproval(current, base, proposal, LOOSE_POLICY);
  assert.equal(r.ok, false);
  assert.ok(r.violations.some(v => v.includes('s0') && v.includes('note')), JSON.stringify(r.violations));
});

test('策略即代码：production 标签 + 明文 env → violations（409），SECRET 引用放行', () => {
  const policy = { forbiddenEnvKeys: ['password'], requiredHealthTags: ['production'] };
  const cfgOf = envVal => ({ schemaVersion: 2, services: [svc('prod1', { tags: ['production'], health: { type: 'http' }, env: [{ key: 'DB_PASSWORD', value: envVal }] })] });
  const bad = resolveApproval(cfgOf('plain-pass'), cfgOf('plain-pass'), cfgOf('plain-pass'), policy);
  assert.equal(bad.ok, false);
  assert.ok(bad.violations.some(v => v.includes('DB_PASSWORD') && v.includes('SECRET')), JSON.stringify(bad.violations));
  const good = resolveApproval(cfgOf('${SECRET:dbpass}'), cfgOf('${SECRET:dbpass}'), cfgOf('${SECRET:dbpass}'), policy);
  assert.equal(good.ok, true);
  /* production 标签服务缺健康检查 → 违规 */
  const noHealth = resolveApproval({ services: [svc('prod2', { tags: ['production'] })] }, { services: [svc('prod2', { tags: ['production'] })] }, { services: [svc('prod2', { tags: ['production'] })] }, policy);
  assert.equal(noHealth.ok, false);
});

test('新增/删除语义：新服务自动采纳；未改动服务被提案删除生效；本地改过则冲突保留', () => {
  const base = { services: [svc('s0')], terminals: [], profiles: [], templates: [] };
  const current = { services: [svc('s0', { note: 'local' })] };   /* 本地改过 s0 */
  const proposal = { services: [svc('new1', { note: 'added' })] };   /* 删 s0 + 增 new1 */
  const r = resolveApproval(current, base, proposal, LOOSE_POLICY);
  assert.equal(r.ok, false);   /* 删除 vs 本地改动 → 冲突 */
  assert.ok(r.violations.some(v => v.includes('s0') && v.includes('删除')), JSON.stringify(r.violations));
  /* 本地未动 → 删除生效、新增自动采纳 */
  const cur2 = { services: [svc('s0')] };
  const r2 = resolveApproval(cur2, base, proposal, LOOSE_POLICY);
  assert.equal(r2.ok, true);
  assert.deepEqual(r2.merged.services.map(s => s.id), ['new1']);
});

test('无 base 快照（首次审批）→ 以 current 为参考系，提案全量自动采纳', () => {
  const current = { services: [svc('s0', { note: 'live' })] };
  const proposal = { services: [svc('s0', { note: 'new-note' }), svc('s9')] };
  const r = resolveApproval(current, null, proposal, LOOSE_POLICY);
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.merged.services[0].note, 'new-note');
  assert.ok(r.merged.services.some(s => s.id === 's9'));
});

test('四节段全覆盖：terminals/profiles/templates 同语义（按 id 键合并，其余节段原样保留）', () => {
  const base = { services: [svc('s0')], terminals: [{ id: 't0', title: 'T', path: '/x' }], profiles: [{ id: 'p0', name: 'P' }], templates: [{ id: 'tpl0', name: 'TPL' }] };
  const current = { services: [svc('s0')], terminals: [{ id: 't0', title: 'T2', path: '/x' }], profiles: [{ id: 'p0', name: 'P' }], templates: [{ id: 'tpl0', name: 'TPL' }] };
  const proposal = { services: [svc('s0')], terminals: [{ id: 't0', title: 'T', path: '/y' }], profiles: [{ id: 'p0', name: 'P' }, { id: 'p1', name: 'P2' }], templates: [{ id: 'tpl0', name: 'TPL' }] };
  const r = resolveApproval(current, base, proposal, LOOSE_POLICY);
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.merged.terminals[0].title, 'T2', 'A 侧终端改动被覆盖');
  assert.equal(r.merged.terminals[0].path, '/y', 'B 侧终端改动丢失');
  assert.deepEqual(r.merged.profiles.map(p => p.id), ['p0', 'p1']);
  assert.equal(r.merged.templates[0].name, 'TPL');
});

/* [note-1 回归收口] 畸形输入形状防御：resolveApproval 绝不 throw，malformed 一律 {ok:false,error} */
test('note-1: 节段标量/对象/null 项/非对象提案 → malformed error 不 throw', () => {
  const base = { services: [svc('s0')] };
  const current = { services: [svc('s0', { note: 'live' })] };
  for (const [label, proposal] of Object.entries({
    '节段标量': { services: 5, terminals: [] },
    '节段对象': { services: { s0: { name: 'x' } } },
    '提案为字符串': 'not-an-object',
    '提案为数组': [svc('s0')],
    '提案为null': null,
    'current节段标量': undefined,   /* 单独处理 */
  })) {
    const r = resolveApproval(current, base, label === 'current节段标量' ? { services: [svc('s1')] } : proposal, LOOSE_POLICY);
    if (label === 'current节段标量') continue;
    assert.equal(r.ok, false, label + ' 应判 not ok');
    assert.ok(r.error, label + ' 应带 error 而非 violations');
    assert.ok(!('violations' in r && r.violations), label + ' 不应带 violations 字段');
  }
  /* current 节段标量 → malformed state */
  const rBadState = resolveApproval({ services: 5 }, base, { services: [svc('s1')] }, LOOSE_POLICY);
  assert.equal(rBadState.ok, false);
  assert.ok(rBadState.error.includes('malformed state'));
});

test('note-1: 数组混入 null 项被剔除，合并照常完成', () => {
  const base = { services: [svc('s0')] };
  const current = { services: [svc('s0', { note: 'live' }), null] };
  const proposal = { services: [svc('s0'), svc('s1'), null] };
  const r = resolveApproval(current, base, proposal, LOOSE_POLICY);
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.ok(!r.merged.services.includes(null), 'null 项不得穿透进合并结果');
  assert.deepEqual(r.merged.services.map(s => s.id).sort(), ['s0', 's1']);
});

test('note-1: 任意 policy 形状 resolveApproval 绝不 throw', () => {
  for (const policy of [undefined, null, 5, 'x', { forbiddenEnvKeys: 'not-an-array' }, { requiredHealthTags: 5 }, []]) {
    const r = resolveApproval({ services: [svc('s0')] }, null, { services: [svc('s0')] }, policy);
    assert.equal(typeof r.ok, 'boolean', 'policy=' + JSON.stringify(policy) + ' → ' + JSON.stringify(r));
  }
});
