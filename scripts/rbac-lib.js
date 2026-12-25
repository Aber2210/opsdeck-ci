/** [v12] RBAC：config-server 与冒烟共用；渲染端 ui.js 有镜像实现（roleAllows）——parity 由冒烟锁定 */
const LEVEL = { viewer: 0, operator: 1, approver: 2, admin: 3 };
const ACTIONS = { read: 0, propose: 1, approve: 2, admin: 3 };
function can(role, action) {
  const r = LEVEL[role];
  if (r == null) return false;
  return r >= (ACTIONS[action] ?? 99);
}
/* [N127 R215] 服务级 ACL：policy.allowTagsPerUser（{ user: [tag,...] } 或 { '*': [...] }）。
   语义：配置该项且用户被显式列出（或命中 '*'）→ 仅可见与 allowed 有标签交集的服务；列出但为空 → 全部不可见（fail-closed）；
   未配置该项 / 用户未被列出 → 不限制（保持既有行为）。admin 恒可见。 */
function aclEntries(policy) {
  const m = policy && policy.allowTagsPerUser;
  return (m && typeof m === 'object' && !Array.isArray(m)) ? m : null;
}
function allowedTagsFor(user, policy) {
  const entries = aclEntries(policy);
  if (!entries) return null;
  let tags;
  if (Object.prototype.hasOwnProperty.call(entries, String(user))) tags = entries[String(user)];
  else if (Object.prototype.hasOwnProperty.call(entries, '*')) tags = entries['*'];
  else return null;
  if (!Array.isArray(tags)) return [];
  return tags.filter(x => typeof x === 'string' && x.trim()).map(x => x.trim());
}
function canAccessService(user, role, svc, policy) {
  if (role === 'admin') return true;
  const allowed = allowedTagsFor(user, policy);
  if (allowed === null) return true;
  if (!allowed.length) return false;
  const tags = Array.isArray(svc && svc.tags) ? svc.tags : [];
  return tags.some(tag => allowed.includes(tag));
}
function filterVisibleServices(user, role, services, policy) {
  const list = Array.isArray(services) ? services : [];
  if (role === 'admin') return list.slice();
  const allowed = allowedTagsFor(user, policy);
  if (allowed === null) return list.slice();
  if (!allowed.length) return [];
  const set = new Set(allowed);
  return list.filter(svc => Array.isArray(svc && svc.tags) && svc.tags.some(tag => set.has(tag)));
}
module.exports = { LEVEL, ACTIONS, can, aclEntries, allowedTagsFor, canAccessService, filterVisibleServices };
