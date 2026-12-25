/** [v13] 三方自动合并：仅提案方相对 base 变化的字段自动生效；双改进冲突清单（进审批）。
 *  服务级操作语义：新增（base 无→自动）；删除（本地未改→自动，本地改过→冲突）。 */
function diffFields(cur, base, prop) {
  const auto = {}, conflicts = [];
  const keys = [...new Set([...Object.keys(cur || {}), ...Object.keys(base || {}), ...Object.keys(prop || {})])];
  for (const k of keys) {
    const c = JSON.stringify((cur || {})[k]), b = JSON.stringify((base || {})[k]), p = JSON.stringify((prop || {})[k]);
    if (p === c) continue;
    if (c === b) auto[k] = (prop || {})[k];                        /* 本地未动 → 采纳提案 */
    else if (p !== b) conflicts.push(k);                            /* 双方都改 → 冲突 */
    /* p===b 且 p!==c：提案退回本地值 → 忽略 */
  }
  return { auto, conflicts };
}
function autoMergeProposal(currentMap, baseMap, proposalMap) {
  const auto = {}, conflicts = [];
  for (const [id, prop] of Object.entries(proposalMap || {})) {
    const cur = (currentMap || {})[id];
    const base = (baseMap || {})[id];
    if (!cur) { auto[id] = prop; continue; }                        /* 新增：自动 */
    const r = diffFields(cur, base || {}, prop);
    if (r.conflicts.length) conflicts.push({ id, fields: r.conflicts });
    else auto[id] = Object.assign({}, cur, r.auto);
  }
  for (const [id, cur] of Object.entries(currentMap || {})) {
    if ((proposalMap || {})[id]) continue;
    const base = (baseMap || {})[id];
    if (JSON.stringify(cur) === JSON.stringify(base)) { /* 删除：本地未动 → 自动（不写入 auto 即删除） */ }
    else conflicts.push({ id, fields: ['__deleted__'] });
  }
  return { auto, conflicts, fullyAuto: conflicts.length === 0 };
}
module.exports = { autoMergeProposal, diffFields };
