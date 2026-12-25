/** [N30] 配置差异/路径纯函数（自 main.js 迁出；无主进程状态，投影响应由调用方注入）。
 *  含：short / deepDiff / serviceDiff / detectConflicts / pathSet / pathGet / normalizeBaseArray。
 *  detectConflicts 原从 db.configBase.services 取基线，迁出后由第 4 参数 configBaseServices 注入（main.js 包装保持原签名）。 */
const { BAD_KEYS } = require('./util-lib.js');

function short(v) { const s = JSON.stringify(v); return s == null ? '' : (s.length > 60 ? s.slice(0, 57) + '…' : s); }
function deepDiff(a, b, pfx, out) {
  if (a === b) return;
  const ta = a === null ? 'null' : Array.isArray(a) ? 'array' : typeof a;
  const tb = b === null ? 'null' : Array.isArray(b) ? 'array' : typeof b;
  if (ta !== tb) { out.push({ path: pfx, from: short(a), to: short(b) }); return; }
  if (ta === 'object') {
    const keys = [...new Set([...Object.keys(a || {}), ...Object.keys(b || {})])].sort();
    for (const k of keys) deepDiff((a || {})[k], (b || {})[k], pfx ? pfx + '.' + k : k, out);
    return;
  }
  if (ta === 'array') { if (JSON.stringify(a) !== JSON.stringify(b)) out.push({ path: pfx, from: short(a), to: short(b) }); return; }
  out.push({ path: pfx, from: short(a), to: short(b) });
}
function serviceDiff(local, remote, out) {
  const lc = new Map((local.commands || []).map(c => [c.id, c]));
  const rc = new Map((remote.commands || []).map(c => [c.id, c]));
  const sameLen = (local.commands || []).length === (remote.commands || []).length;
  const sameIds = [...lc.keys()].every(k => rc.has(k)) && [...rc.keys()].every(k => lc.has(k));
  if (!sameLen || !sameIds) out.push({ path: 'commands', from: short((local.commands || []).map(c => c.cmd)), to: short((remote.commands || []).map(c => c.cmd)) });
  else for (const [id, c] of lc) deepDiff(c, rc.get(id), 'commands[' + (c.name || id) + ']', out);
  for (const k of ['name', 'path', 'note', 'type', 'openUrl', 'host']) deepDiff(local[k], remote[k], k, out);
  for (const k of ['tags', 'dependsOn', 'env']) deepDiff(local[k] || [], remote[k] || [], k, out);
  for (const k of ['health', 'autoRestart', 'remote']) deepDiff(local[k] || {}, remote[k] || {}, k, out);
}
function detectConflicts(local, remote, extBase, configBaseServices) {
  let base = extBase && extBase[remote.id];
  if (!base) base = configBaseServices && configBaseServices[remote.id];
  if (!base) return null;
  const fields = [];
  const probe = (l, r, b, pfx) => {
    if (JSON.stringify(l) === JSON.stringify(r)) return;
    const tl = l === null ? 'null' : Array.isArray(l) ? 'array' : typeof l;
    const tr = r === null ? 'null' : Array.isArray(r) ? 'array' : typeof r;
    if (tl !== tr || tl !== 'object' || Array.isArray(l)) {
      const lChg = JSON.stringify(l) !== JSON.stringify(b);
      const rChg = JSON.stringify(r) !== JSON.stringify(b);
      if (lChg && rChg) fields.push(pfx);
      return;
    }
    for (const k of [...new Set([...Object.keys(l || {}), ...Object.keys(r || {}), ...Object.keys(b || {})])]) probe((l || {})[k], (r || {})[k], (b || {})[k], pfx ? pfx + '.' + k : k);
  };
  for (const k of ['name', 'note', 'commands', 'health', 'autoRestart', 'tags', 'dependsOn', 'env', 'openUrl', 'host', 'remote'])
    probe(local[k], remote[k], base[k], k);
  return fields.length ? { fields, updatedAt: { local: local.updatedAt || 0, remote: remote.updatedAt || 0 } } : null;
}
function pathSet(obj, path, value) {
  const parts = String(path).split('.');
  /* [S-03] 拒绝原型链段，防止 resolutions 路径直达 Object.prototype */
  if (parts.some(seg => BAD_KEYS.has(seg.replace(/\[\d+\]$/, '')))) return;
  let o = obj;
  for (let i = 0; i < parts.length - 1; i++) {
    const m = /^(\w+)\[(\d+)\]$/.exec(parts[i]);
    if (m) { o = o[m[1]] = o[m[1]] || []; o = o[+m[2]] = o[+m[2]] || {}; }
    else o = o[parts[i]] = (o[parts[i]] && typeof o[parts[i]] === 'object') ? o[parts[i]] : {};
  }
  const mm = /^(\w+)\[(\d+)\]$/.exec(parts[parts.length - 1]);
  if (mm) { o[mm[1]] = o[mm[1]] || []; o[+mm[2]] = value; }
  else o[parts[parts.length - 1]] = value;
}
function pathGet(obj, path) {
  const parts = String(path).split('.');
  if (parts.some(seg => BAD_KEYS.has(seg.replace(/\[\d+\]$/, '')))) return undefined;   /* [S-03] */
  let o = obj;
  for (const p of String(path).split('.')) {
    if (o == null) return undefined;
    const m = /^(\w+)\[(\d+)\]$/.exec(p);
    o = m ? (o[m[1]] && o[m[1]][+m[2]]) : o[p];
  }
  return o;
}
function normalizeBaseArray(arr) {                 /* 可单测：数组 → 按 id 映射 */
  return Array.isArray(arr) ? Object.fromEntries(arr.filter(s => s && s.id).map(s => [s.id, s])) : null;
}

module.exports = { short, deepDiff, serviceDiff, detectConflicts, pathSet, pathGet, normalizeBaseArray };
