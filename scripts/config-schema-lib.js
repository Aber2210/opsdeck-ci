/** [N112][R116] 配置 schema 单一来源：读取仓库根 lsm-schema.json，导出支持版本与迁移提示判定。
 *  被 config-service（预览提示）、config-server（默认版本与 /api/schema）、config-merge-lib（合并默认版本）共用。 */
const fs = require('fs');
const path = require('path');
const SCHEMA_FILE = path.join(__dirname, '..', 'lsm-schema.json');
const SECTIONS = ['services', 'terminals', 'profiles', 'templates'];

function validateSchema(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) throw new Error('lsm-schema.json: root must be object');
  const version = Number(obj.version);
  if (!Number.isInteger(version) || version < 1) throw new Error('lsm-schema.json: version must be positive integer');
  const props = obj.properties || {};
  for (const sec of SECTIONS) if (!props[sec]) throw new Error('lsm-schema.json: missing section ' + sec);
  return { version, sections: SECTIONS.slice(), raw: obj };
}

function loadSchema(file = SCHEMA_FILE) {
  return validateSchema(JSON.parse(fs.readFileSync(file, 'utf8')));
}

const SCHEMA = loadSchema();
const SUPPORTED_SCHEMA = SCHEMA.version;

/* [R116] 迁移提示判定：高于支持版本 → 提示升级；低于支持版本 → 提示自动迁移；相等无提示 */
function schemaNoteKey(remoteVersion, supportedVersion = SUPPORTED_SCHEMA) {
  const sv = Number(remoteVersion) || 1;
  if (sv > supportedVersion) return { key: 'cf.schemaNewer', params: { v: sv } };
  if (sv < supportedVersion) return { key: 'cf.schemaMigrated' };
  return null;
}

module.exports = { SCHEMA_FILE, SECTIONS, loadSchema, validateSchema, schemaNoteKey, SCHEMA, SUPPORTED_SCHEMA };
