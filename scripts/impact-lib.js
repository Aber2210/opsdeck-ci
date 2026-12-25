/** [N113][R274] 提案影响提示纯函数：依赖拓扑（dependents）与健康检查缺失（missingHealth）。
 *  computeImpact(currentServices, proposedServices) 比较当前配置与提案配置：
 *  - 被删除或修改的服务，其上游依赖者（dependsOn 指向它）列入 dependents；
 *  - 提案中新增/修改但未配置健康检查（health 缺失或 type=none）的服务列入 missingHealth；
 *  - 提案中 dependsOn 指向最终配置不存在服务 id 的列入 brokenDeps。 */
function asList(v) { return Array.isArray(v) ? v.filter(x => x && typeof x === 'object') : []; }
function canon(s) {
  try { return JSON.stringify(s); } catch { return String(s && s.id); }
}
function computeImpact(currentServices, proposedServices) {
  const cur = asList(currentServices);
  const prop = asList(proposedServices);
  const curMap = new Map(cur.filter(s => s.id != null).map(s => [String(s.id), s]));
  const propMap = new Map(prop.filter(s => s.id != null).map(s => [String(s.id), s]));

  const removed = cur.filter(s => s.id != null && !propMap.has(String(s.id)));
  const modified = cur.filter(s => s.id != null && propMap.has(String(s.id)) && canon(s) !== canon(propMap.get(String(s.id))));
  const added = prop.filter(s => s.id != null && !curMap.has(String(s.id)));
  const changedIds = new Set([...removed, ...modified].map(s => String(s.id)));
  const removedIds = new Set(removed.map(s => String(s.id)));
  const nameOf = id => {
    const s = propMap.get(id) || curMap.get(id);
    return s ? String(s.name || s.id) : id;
  };

  const dependents = [];
  const seen = new Set();
  for (const s of cur) {
    if (s.id == null) continue;
    for (const depId of (Array.isArray(s.dependsOn) ? s.dependsOn : [])) {
      const key = `${s.id}->${depId}`;
      if (!changedIds.has(String(depId)) || String(s.id) === String(depId) || seen.has(key)) continue;
      seen.add(key);
      dependents.push({
        serviceId: s.id, service: String(s.name || s.id),
        dependsOn: depId, dependsOnName: nameOf(String(depId)), removed: removedIds.has(String(depId)),
      });
    }
  }

  const missingHealth = [];
  const changedSvcIds = new Set([...added, ...modified].map(s => String(s.id)));
  for (const s of prop) {
    if (s.id == null || !changedSvcIds.has(String(s.id))) continue;
    if (!s.health || !s.health.type || s.health.type === 'none') {
      missingHealth.push({ serviceId: s.id, service: String(s.name || s.id) });
    }
  }

  const finalIds = new Set([
    ...prop.filter(s => s.id != null).map(s => String(s.id)),
    ...cur.filter(s => s.id != null && !removedIds.has(String(s.id))).map(s => String(s.id)),
  ]);
  const brokenDeps = [];
  const seenBroken = new Set();
  for (const s of prop) {
    if (s.id == null) continue;
    for (const depId of (Array.isArray(s.dependsOn) ? s.dependsOn : [])) {
      const key = `${s.id}->${depId}`;
      if (finalIds.has(String(depId)) || seenBroken.has(key)) continue;
      seenBroken.add(key);
      brokenDeps.push({ serviceId: s.id, service: String(s.name || s.id), missing: depId });
    }
  }
  return { dependents, missingHealth, brokenDeps };
}
module.exports = { computeImpact };
