/** [N123 R318] LTS 13.x ↔ 15.0 数据形状双向校验 fixture 测试 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { V15_ONLY_TOP, upgradeFrom13, projectTo13 } = require('../../scripts/lts-shape-lib.js');

const readFixture = name => JSON.parse(fs.readFileSync(path.join(__dirname, '../fixtures/lts', name), 'utf8'));

test('R318 13.x→15.0：补齐默认字段、归一服务/方案、字符串钉扎迁移为对象', () => {
  const raw = readFixture('v13-data.json');
  const r = upgradeFrom13(raw);
  assert.equal(r.ok, true);
  assert.deepEqual(r.issues, []);
  assert.equal(r.data.version, 9);
  assert.equal(r.data.services.length, 1);
  assert.equal(r.data.services[0].health.type, 'http');
  assert.equal(r.data.services[0].health.port, 8080);
  assert.equal(r.data.services[0].health.timeout, 120);
  assert.deepEqual(r.data.services[0].tags, ['prod']);
  assert.deepEqual(r.data.pluginPins['legacy-plugin'], { hash: 'abcdef', pub: null });
  assert.equal(r.data.settings.metrics.port, 'bad');   /* 形状层不擅自钳制，沿用启动归一职责 */
  assert.equal(Array.isArray(r.data.settings.alerts), true);
  for (const k of V15_ONLY_TOP) assert.equal(Array.isArray(r.data[k]), true);
  assert.deepEqual(r.data.profiles.map(p => p.name), ['prod']);
  assert.deepEqual(r.data.workspaces, []);
});

test('R318 15.0→13.x：保留核心形状并剥离 15.0 扩展字段，非法形状拒绝', () => {
  const db = readFixture('v15-data.json');
  const r = projectTo13(db);
  assert.equal(r.ok, true);
  assert.deepEqual(r.issues, []);
  assert.equal(r.data.services.length, 1);
  assert.equal(r.data.pluginPins['legacy-plugin'].hash, 'abcdef');
  assert.equal(r.data.settings.language, 'zh-CN');
  assert.equal('observability' in r.data.settings, false);
  for (const k of V15_ONLY_TOP) assert.equal(k in r.data, false);
  /* 原对象不被修改 */
  assert.equal('alertHistory' in db, true);
  assert.equal('observability' in db.settings, true);

  assert.equal(upgradeFrom13({ services: 'bad', terminals: [] }).ok, false);
  assert.equal(projectTo13({ services: [], terminals: [], settings: {}, pluginPins: [] }).ok, false);
  assert.equal(projectTo13(null).ok, false);
});
