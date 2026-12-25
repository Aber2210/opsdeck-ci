/** [v13.1][N112][R312] 插件依赖解析（semver-lite 子集：^ ~ >= > 精确 *）+ bestWithin 选版本 + 闭包求解与候选报告 */
function parseVer(v) { const m = /^(\d+)\.(\d+)\.(\d+)/.exec(String(v)); return m ? [+m[1], +m[2], +m[3]] : null; }
const cmp = (a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
const cmpVers = (x, y) => cmp(parseVer(x) || [0, 0, 0], parseVer(y) || [0, 0, 0]);
function satisfies(ver, range) {
  range = String(range || '').trim();
  if (!range || range === '*') return true;
  const v = parseVer(ver);
  if (!v) return false;
  if (range.startsWith('^')) { const w = parseVer(range.slice(1)); if (!w) return false;
    if (v[0] !== w[0]) return false;
    if (v[0] === 0) return v[1] === w[1] && v[2] >= w[2];
    return v[1] > w[1] || (v[1] === w[1] && v[2] >= w[2]); }
  if (range.startsWith('~')) { const w = parseVer(range.slice(1)); return !!w && v[0] === w[0] && v[1] === w[1] && v[2] >= w[2]; }
  if (range.startsWith('>=')) { const w = parseVer(range.slice(2)); return !!w && cmp(v, w) >= 0; }
  if (range.startsWith('>')) { const w = parseVer(range.slice(1)); return !!w && cmp(v, w) > 0; }
  const w = parseVer(range);
  return !!w && cmp(v, w) === 0;
}
function bestWithin(versions, range) {
  const list = (Array.isArray(versions) ? versions : []).filter(v => satisfies(v, range || '*'));
  if (!list.length) return null;
  return list.slice().sort(cmpVers).pop();
}
function resolveDeps(available, wants, depsOf) {
  const reqs = {}, chosen = {}, report = [];
  const stack = (wants || []).map(w => ({ name: w.name, range: w.range || '*' }));
  while (stack.length) {
    const { name, range } = stack.shift();
    (reqs[name] = reqs[name] || []).push(range);
    if (chosen[name]) continue;
    const vers = (available[name] || []).slice().sort(cmpVers).reverse();
    const candidates = vers.filter(x => reqs[name].every(r => satisfies(x, r)));
    const ranges = [...new Set(reqs[name])];
    const v = candidates[0];
    report.push({ name, ranges, candidates, chosen: v || null });
    if (!v) return { ok: false, error: `依赖冲突：${name} 需满足 ${ranges.join(' / ')}`, report };
    chosen[name] = v;
    for (const d of (depsOf(name, v) || [])) stack.push(d);
  }
  return { ok: true, plan: Object.entries(chosen).map(([name, version]) => ({ name, version })), report };
}
/* [N30] 服务依赖拓扑（自 main.js 迁出）：纯函数，入参为 services 数组 */
function topoSortServices(services) {
  const list = Array.isArray(services) ? services : [];
  const map = new Map(list.map(s => [s.id, s]));
  const state = new Map();
  const order = [];
  let cycle = false;
  const visit = id => {
    const st = state.get(id);
    if (st === 2) return;
    if (st === 1) { cycle = true; return; }
    state.set(id, 1);
    const svc = map.get(id);
    for (const dep of (svc && svc.dependsOn) || []) if (map.has(dep)) visit(dep);
    state.set(id, 2);
    order.push(id);
  };
  for (const s of list) visit(s.id);
  return { order, cycle };
}
function depClosure(services, id) {
  const list = Array.isArray(services) ? services : [];
  const set = new Set([id]);
  const stack = [id];
  while (stack.length) {
    const curId = stack.pop();   /* [N30] 修复：原 main.js 把 stack.pop() 写在 find 谓词内，每次比较都弹栈导致闭包漏依赖 */
    const cur = list.find(s => s.id === curId);
    for (const d of (cur && cur.dependsOn) || [])
      if (!set.has(d) && list.some(s => s.id === d && !s.archived)) { set.add(d); stack.push(d); }
  }
  return [...set].map(x => list.find(s => s.id === x));
}
module.exports = { parseVer, satisfies, bestWithin, resolveDeps, cmpVers, topoSortServices, depClosure };
