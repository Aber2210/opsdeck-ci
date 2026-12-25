/** [F-07] 审批合并单源（config-server approve 接线）：三节段 CRDT 三方合并 + 策略即代码校验。
 *  README v13.0 承诺「配置 CRDT 自动合并与策略即代码」——原 approve 路径对提案整体替换（applyConfigFull
 *  直吞 pr.config），并发双改静默互相覆盖、policy.json 无任何强制点。
 *  resolveApproval(current, base, proposal, policy)：services/terminals/profiles/templates 四节按 id 转
 *  map → autoMergeProposal（merge-lib 单源，crdt-property-test 200 例性质锁）→ validatePolicy
 *  （policy-lib 单源）→ { ok, merged } 或 { ok:false, violations }（冲突与策略违规一并列入 409 语义）。
 *  零依赖纯函数；base 缺省（首次审批无 base.json）以 current 为参考系（提案相对当前全量自动采纳）。 */
const { autoMergeProposal } = require('./merge-lib.js');
const { validatePolicy } = require('./policy-lib.js');
const { SUPPORTED_SCHEMA } = require('./config-schema-lib.js');   /* [N112 R116] 合并默认版本与独立 schema 单源 */

const SECTIONS = ['services', 'terminals', 'profiles', 'templates'];

function toMap(arr, map, noId) {
  for (const it of (arr || [])) {
    if (!it || typeof it !== 'object') continue;
    if (it.id != null && !(it.id in map)) map[it.id] = it;
    else if (noId && !noId.some(x => JSON.stringify(x) === JSON.stringify(it))) noId.push(it);
  }
}

/* 单节段三方合并 → 合并后数组；冲突明细追加进 violations（保留 current 侧值，不静默覆盖） */
function mergeSection(curArr, baseArr, propArr, violations, label) {
  const cur = Array.isArray(curArr) ? curArr : [];
  const curMap = {}, baseMap = {}, propMap = {}, curNoId = [], propNoId = [];
  toMap(cur, curMap, curNoId);
  toMap(baseArr, baseMap, null);
  toMap(propArr, propMap, propNoId);
  const r = autoMergeProposal(curMap, baseMap, propMap);
  for (const c of r.conflicts) {
    const f = c.fields.includes('__deleted__') ? '提案删除 vs 本地改动' : '字段 [' + c.fields.join(', ') + '] 双侧改动';
    violations.push(`${label} ${c.id}: ${f}冲突（需人工裁决，不自动采纳）`);
  }
  const out = [];
  for (const it of cur) {
    if (!it || typeof it !== 'object' || it.id == null) { out.push(it); continue; }
    if (r.auto[it.id]) { out.push(r.auto[it.id]); continue; }        /* 本地未动 → 采纳提案 */
    if (propMap[it.id]) { out.push(it); continue; }                  /* 冲突项 → 保留本地 */
    /* 提案删除：本地未动 → 应用删除（不入 out）；本地改过 → conflict 已报，保留本地 */
    if (JSON.stringify(it) !== JSON.stringify(baseMap[it.id])) out.push(it);
  }
  for (const it of (propArr || [])) {                                 /* 新增项按提案顺序追加 */
    if (!it || typeof it !== 'object' || it.id == null) { if (curNoId.every(x => JSON.stringify(x) !== JSON.stringify(it))) out.push(it); continue; }
    if (!(it.id in curMap) && r.auto[it.id]) out.push(r.auto[it.id]);
  }
  return out;
}

/* [note-1 回归收口] 形状防御：提案/状态/基线任一节段非数组（标量/对象/null 项混入）一律判 malformed，
   绝不向调用方抛异常——approve 路由据此回 400，而非 unhandled rejection 崩进程。 */
function sectionOrThrow(v, label) {
  if (v == null) return [];
  if (!Array.isArray(v)) throw Object.assign(new Error('malformed ' + label), { malformed: true });
  return v.filter(it => it && typeof it === 'object');   /* null 项与标量项直接剔除，不入合并 */
}

function resolveApproval(current, base, proposal, policy) {
  try {
    if (!proposal || typeof proposal !== 'object' || Array.isArray(proposal)) return { ok: false, error: 'malformed proposal' };
    const cur = current || {}, prop = proposal;
    const b = base || cur;                       /* [F-07] 无 base 快照 → 以 current 为参考系 */
    const violations = [];
    const merged = { schemaVersion: prop.schemaVersion || cur.schemaVersion || SUPPORTED_SCHEMA };
    for (const sec of SECTIONS) merged[sec] = mergeSection(sectionOrThrow(cur[sec], 'state:' + sec), sectionOrThrow(b[sec], 'base:' + sec), sectionOrThrow(prop[sec], 'proposal:' + sec), violations, sec);
    let policyRes;
    try { policyRes = validatePolicy(merged.services, policy); } catch { return { ok: false, error: 'malformed policy' }; }
    violations.push(...((policyRes && policyRes.violations) || []));   /* 策略即代码：对合并结果强制 */
    if (violations.length) return { ok: false, violations };
    return { ok: true, merged };
  } catch (e) {
    if (e && e.malformed) return { ok: false, error: e.message };
    return { ok: false, error: 'internal: ' + (e && e.message || String(e)) };   /* 绝不抛出：approve 据此回 400 */
  }
}

module.exports = { resolveApproval, mergeSection, SECTIONS };
