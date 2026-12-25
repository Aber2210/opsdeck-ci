/** [N65] config-service 纯函数外移单测：scripts/config-service-lib.js */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { validateRemoteServices, secretWarnings, buildPushSummary } = require('../../scripts/config-service-lib.js');

const t = (k, p) => (p ? `${k}:${JSON.stringify(p)}` : k);

test('validateRemoteServices: 必填阻断项与命令/端口/依赖类型告警', () => {
  const remotes = [
    { name: 'NoId', path: '/p' },
    { id: 'svc-1', name: '', path: '', commands: [{ cmd: 'node' }, {}, null], health: { port: '8080' }, dependsOn: ['svc-2'] },
    { id: 'svc-2', name: 'BadFields', path: '', commands: [{}], health: { port: 'abc' }, dependsOn: 'svc-1' },
  ];
  const issues = validateRemoteServices(remotes, t);
  const triples = issues.map(x => `${x.service}|${x.field}|${x.blocking}|${x.msg}`);
  assert.ok(triples.includes('NoId|id|true|cf.vNoId'));
  assert.ok(triples.includes('svc-1|name|true|cf.vNoName'));
  assert.ok(triples.includes('svc-1|path|true|cf.vNoPath'));
  assert.ok(triples.includes('svc-1|commands[1]|false|cf.vEmptyCmd'));
  assert.ok(triples.includes('svc-1|commands[2]|false|cf.vEmptyCmd'));
  assert.ok(!issues.some(x => x.service === 'svc-1' && x.field === 'health.port'));
  assert.ok(!issues.some(x => x.service === 'svc-1' && x.field === 'dependsOn'));
  assert.ok(triples.includes('BadFields|commands[0]|false|cf.vEmptyCmd'));
  assert.ok(triples.includes('BadFields|health.port|false|cf.vPort'));
  assert.ok(triples.includes('BadFields|dependsOn|false|cf.vArray'));
  assert.equal(validateRemoteServices([{ id: 'x', name: '', path: '' }], t).filter(x => x.service === 'x').length, 2);
  const unnamed = validateRemoteServices([{}], t);
  assert.ok(unnamed.some(x => x.service === '#0' && x.field === 'id'));
  assert.ok(unnamed.some(x => x.service === '#0' && x.field === 'name'));
  assert.deepEqual(validateRemoteServices([], t), []);
});

test('secretWarnings: 去重并按锁定/缺失/已存分支返回', () => {
  const remotes = [
    { id: 'a', name: 'A', env: [
      { value: 'x ${SECRET:TOKEN} y ${SECRET:TOKEN}' },
      { value: '${SECRET:MISSING}' },
    ] },
    { id: 'a', name: 'A2', env: [{ value: '${SECRET:TOKEN}' }] },
    { id: 'b', name: 'B', env: [{ value: '${SECRET:OK}${SECRET:OK}' }] },
  ];
  const locked = secretWarnings(remotes, { key: null, data: { secrets: {} } }, t);
  assert.deepEqual(locked, [
    { service: 'A', name: 'TOKEN', msg: 'cf.sLocked' },
    { service: 'A', name: 'MISSING', msg: 'cf.sLocked' },
    { service: 'B', name: 'OK', msg: 'cf.sLocked' },
  ]);
  const unlocked = secretWarnings(remotes, { key: Buffer.alloc(1), data: { secrets: { OK: 'v' } } }, t);
  assert.deepEqual(unlocked, [
    { service: 'A', name: 'TOKEN', msg: 'cf.sMissing' },
    { service: 'A', name: 'MISSING', msg: 'cf.sMissing' },
  ]);
  assert.deepEqual(secretWarnings([{ id: 'c', name: 'C' }], { key: null, data: { secrets: {} } }, t), []);
});

test('buildPushSummary: 新增/删除/可能修改与方案模板统计', () => {
  const oldList = [{ id: 'a', name: 'OldA' }, { id: 'b', name: 'OldB' }];
  const newList = [{ id: 'b', name: 'NewB' }, { id: 'c', name: 'NewC' }, { id: 'd', name: 'NewD' }];
  const md = buildPushSummary(oldList, newList, [{ id: 'p1' }, { id: 'p2' }], [{ id: 't1' }]);
  assert.match(md, /^# LSM 配置同步 \d{4}-\d{2}-\d{2}T/);
  assert.match(md, /\| 服务总数 \| 3 \|/);
  assert.match(md, /\| 新增 \| 2：NewC、NewD \|/);
  assert.match(md, /\| 删除 \| 1：OldA \|/);
  assert.match(md, /\| 可能修改 \| 1 \|/);
  assert.match(md, /\| 方案 \| 2 \|/);
  assert.match(md, /\| 模板 \| 1 \|/);
  assert.match(md, /> 由 OpsDeck 生成；推送内容不含密钥\/令牌。/);
  const empty = buildPushSummary(null, [], [], []);
  assert.match(empty, /\| 服务总数 \| 0 \|/);
  assert.match(empty, /\| 新增 \| 0 \|/);
  assert.match(empty, /\| 删除 \| 0 \|/);
  assert.match(empty, /\| 方案 \| 0 \|/);
  assert.match(empty, /\| 模板 \| 0 \|/);
});
