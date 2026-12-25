/** [v13] 配置策略即代码：approve 时强制校验（config-policy.json）
 *  { forbiddenEnvKeys: ['password','token'],     // env 值非 ${SECRET:} 引用即违规
 *    requiredHealthTags: ['production'],        // 打标服务必须配置健康检查
 *    allowTagsPerUser: { alice: ['web'], '*': [] } }  // [N127 R215] 服务级读掩码 ACL 策略校验
 */
const USER_RE = /^[A-Za-z0-9._@*-]{1,64}$/;
const MAX_USERS = 200;
const MAX_TAGS = 50;
const MAX_TAG_LEN = 40;
function validateAllowTagsPerUser(policy, violations) {
  const out = violations || [];
  if (!policy || typeof policy !== 'object' || Array.isArray(policy)) return out;
  if (!Object.prototype.hasOwnProperty.call(policy, 'allowTagsPerUser')) return out;
  const m = policy.allowTagsPerUser;
  if (!m || typeof m !== 'object' || Array.isArray(m)) {
    out.push('allowTagsPerUser: 必须为用户到标签数组的对象');
    return out;
  }
  const keys = Object.keys(m);
  if (keys.length > MAX_USERS) out.push(`allowTagsPerUser: 用户数超过上限 ${MAX_USERS}`);
  for (const user of keys) {
    if (!USER_RE.test(user)) out.push(`allowTagsPerUser.${user}: 用户名不合法`);
    const tags = m[user];
    if (!Array.isArray(tags)) { out.push(`allowTagsPerUser.${user}: 必须为标签数组`); continue; }
    if (tags.length > MAX_TAGS) out.push(`allowTagsPerUser.${user}: 标签数超过上限 ${MAX_TAGS}`);
    for (const tag of tags) {
      if (typeof tag !== 'string' || !tag.trim() || tag.trim().length > MAX_TAG_LEN)
        out.push(`allowTagsPerUser.${user}: 标签须为非空字符串且 ≤${MAX_TAG_LEN} 字`);
    }
  }
  return out;
}
function validatePolicy(services, policy) {
  const violations = [];
  const p = policy || {};
  validateAllowTagsPerUser(p, violations);
  const forbidden = p.forbiddenEnvKeys || [];
  for (const s of services || []) {
    for (const ev of (s.env || [])) {
      if (forbidden.some(k => String(ev.key || '').toLowerCase().includes(k)) && !/\$\{SECRET:/.test(String(ev.value || '')))
        violations.push(`${s.name || s.id}.env.${ev.key}: 明文敏感键（应使用 \${SECRET:} 引用）`);
    }
    if ((p.requiredHealthTags || []).some(tag => (s.tags || []).includes(tag)) && (!s.health || s.health.type === 'none'))
      violations.push(`${s.name || s.id}: 标签 [${(p.requiredHealthTags || []).join('/')}] 要求配置健康检查`);
  }
  return { ok: violations.length === 0, violations };
}
module.exports = { validatePolicy, validateAllowTagsPerUser };
