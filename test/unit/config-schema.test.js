/** [N112][R116] 独立配置 schema 文件与迁移提示判定单测：scripts/config-schema-lib.js + lsm-schema.json */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const { SCHEMA_FILE, SECTIONS, loadSchema, validateSchema, schemaNoteKey, SCHEMA, SUPPORTED_SCHEMA } = require('../../scripts/config-schema-lib.js');
const { SECTIONS: MERGE_SECTIONS } = require('../../scripts/config-merge-lib.js');

test('lsm-schema.json: 独立 schema 文件存在、版本为正整数且四节段齐全', () => {
  assert.equal(fs.existsSync(SCHEMA_FILE), true);
  const raw = JSON.parse(fs.readFileSync(SCHEMA_FILE, 'utf8'));
  assert.equal(Number.isInteger(raw.version), true);
  assert.ok(raw.version >= 1);
  assert.equal(SUPPORTED_SCHEMA, raw.version);
  assert.deepEqual(SCHEMA.sections, SECTIONS);
  assert.deepEqual(SECTIONS, MERGE_SECTIONS);
  for (const sec of SECTIONS) assert.ok(raw.properties[sec], 'schema 缺少节段 ' + sec);
  assert.equal(loadSchema().version, raw.version);
});

test('validateSchema: 非对象/缺版本/缺节段抛错', () => {
  assert.throws(() => validateSchema(null), /root must be object/);
  assert.throws(() => validateSchema([]), /root must be object/);
  assert.throws(() => validateSchema({ properties: { services: {}, terminals: {}, profiles: {}, templates: {} } }), /version/);
  assert.throws(() => validateSchema({ version: 0, properties: {} }), /version/);
  assert.throws(() => validateSchema({ version: 2, properties: { services: {} } }), /missing section/);
});

test('schemaNoteKey: 高于支持版本提示升级、低于支持版本提示迁移、相等无提示', () => {
  assert.deepEqual(schemaNoteKey(SUPPORTED_SCHEMA + 1), { key: 'cf.schemaNewer', params: { v: SUPPORTED_SCHEMA + 1 } });
  assert.deepEqual(schemaNoteKey(SUPPORTED_SCHEMA - 1), { key: 'cf.schemaMigrated' });
  assert.equal(schemaNoteKey(SUPPORTED_SCHEMA), null);
  assert.deepEqual(schemaNoteKey(undefined), { key: 'cf.schemaMigrated' });
  assert.deepEqual(schemaNoteKey(5, 4), { key: 'cf.schemaNewer', params: { v: 5 } });
});
