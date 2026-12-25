/** [E-07] 数据归一层单测（node --test）：scripts/normalize-lib.js 语义锁 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { DEFAULT_SETTINGS, normalizeService, normalizeProfile, normalizeWorkspace, normalizeFedProfile, normalizeCard, isValidServiceId } = require('../../scripts/normalize-lib.js');

test('normalizeService: 默认填充与枚举钳制', () => {
  const s = normalizeService({ id: 'a1', name: 'demo', health: { type: 'bogus' }, host: 'mars', commands: [{ cmd: 'x' }] });
  assert.equal(s.health.type, 'none');
  assert.equal(s.health.timeout, 120);
  assert.equal(s.host, 'local');
  assert.equal(s.commands[0].cmdType, 'generic');
  assert.equal(s.autoRestart.maxRetries, 3);
  assert.deepEqual(s.dependsOn, []);
});

test('normalizeService: dependsOn 去重且排除自身', () => {
  const s = normalizeService({ id: 'a1', dependsOn: ['b', 'b', 'a1', 'c'] });
  assert.deepEqual(s.dependsOn, ['b', 'c']);
});

test('normalizeService: remote 默认与字段钳制', () => {
  const s = normalizeService({ id: 'a', remote: { sshUser: 'u', sshPort: 'notnum' } });
  assert.equal(s.remote.sshUser, 'u');
  assert.equal(s.remote.sshPort, 22);
});

test('normalizeProfile / normalizeWorkspace / normalizeFedProfile', () => {
  const p = normalizeProfile({ name: ' dev ' });
  assert.equal(p.name, 'dev');
  assert.ok(p.id);
  const w = normalizeWorkspace({ statusFilter: 'bogus', layout: 'weird' });
  assert.equal(w.statusFilter, 'all');
  assert.equal(w.layout, 'grid');
  const fp = normalizeFedProfile({ placement: [{ serviceId: 's1' }, { node: 'n1' }, { serviceId: 's2', node: 5 }] });
  assert.equal(fp.placement.length, 0);   /* 全部不合规 */
});

test('normalizeCard: 默认全开、size 钳制', () => {
  const c = normalizeCard({ showTags: false, size: 'xx' });
  assert.equal(c.showTags, false);
  assert.equal(c.showNote, true);
  assert.equal(c.size, 'm');
});

test('DEFAULT_SETTINGS: 关键默认值存在', () => {
  assert.equal(DEFAULT_SETTINGS.theme, 'dark');
  assert.equal(DEFAULT_SETTINGS.api.port, 9929);
  assert.equal(DEFAULT_SETTINGS.federation.guard, true);
  assert.ok(DEFAULT_SETTINGS.hotkeys.toggleWindow.enabled);
});

test('isValidServiceId', () => {
  assert.ok(isValidServiceId('a1b2c3d4'));
  assert.ok(!isValidServiceId('../evil'));
  assert.ok(!isValidServiceId(''));
});

/* [F-18] 跨运行时归一样例（与 src-tauri/src/core.rs 测试 F18_SAMPLE 逐字同源）：
   Node/Rust 对同一畸形 data.json 的归一投影必须一致 */
const f18Sample = {
  id: 'abcdef12-1111-2222-3333-444455556666',
  name: 'x', path: 'C:\\tmp\\x',
  dependsOn: ['svcB', 'svcB', 'abcdef12-1111-2222-3333-444455556666', 42, null],
  health: { type: 'grpc', port: '', path: '/', interval: 5, timeout: 120, pluginName: '' },
  host: 'kubernetes',
  commands: [
    { id: 'c1', name: '', cmd: 'echo hi', cmdType: 'generic', terminalId: '', enabled: true, exec: null },
    { id: 'c2', name: '', cmd: 'echo yo', cmdType: 'generic', terminalId: '', enabled: true },
  ],
};
test('normalizeService [F-18] 跨运行时投影：与 Rust normalize_service_matches_node_sample 同断言', () => {
  const s = normalizeService(JSON.parse(JSON.stringify(f18Sample)));
  assert.equal(s.health.type, 'none', 'health.type 越界(grpc)→none');
  assert.deepEqual(s.dependsOn, ['svcB'], '去重+排除自身+非字符串过滤');
  assert.equal(s.host, 'local', 'host 越界(kubernetes)→local');
  assert.equal(s.commands[0].exec, 'and', 'exec null→and');
  assert.equal(s.commands[1].exec, 'and', 'exec 缺省→and');
  const ok = normalizeService({ id: 's1', health: { type: 'tcp' }, dependsOn: ['a', 'b'], host: 'wsl', commands: [{ cmd: 'x', exec: 'parallel' }] });
  assert.equal(ok.health.type, 'tcp', '合法 type 不回退');
  assert.deepEqual(ok.dependsOn, ['a', 'b'], '合法 dependsOn 不回退');
  assert.equal(ok.host, 'wsl', '合法 host 不回退');
  assert.equal(ok.commands[0].exec, 'parallel', '合法 exec 不回退');
});
