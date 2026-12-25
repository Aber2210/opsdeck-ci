/** [N130 R230/R231] 联邦 gossip v2 纯函数库（零依赖）：
 *  - 版本向量 CRDT 键值表（services/profiles/alerts），本地写入带 per-origin per-kind 版本向量；
 *  - 脏集标记 + delta 构造（按对端已知向量过滤，limit 分页 more，full 全表用于分区愈合）；
 *  - applyDelta 幂等 LWW 合并（seq > ts > origin 确定性决胜）并推进已知向量与逻辑时钟；
 *  - 定向选点 pickGossipPeers（每轮 k 个对端轮转）与分区状态机 advancePeerHealth（失联超阈值一次、恢复愈合一次、冷却限速）。 */
const KINDS = ['services', 'profiles', 'alerts'];
const MAX_CLOCK = 0x7fffffff;
const MAX_ID = 128;
const MAX_ORIGIN = 64;

function emptyVector() { return { services: 0, profiles: 0, alerts: 0 }; }
function normalizeVector(v) {
  const out = emptyVector();
  if (!v || typeof v !== 'object' || Array.isArray(v)) return out;
  for (const k of KINDS) {
    const n = Number(v[k]);
    if (Number.isFinite(n) && n >= 0) out[k] = Math.min(MAX_CLOCK, Math.floor(n));
  }
  return out;
}
function normalizeKnown(raw, { maxOrigins = 200 } = {}) {
  const out = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  let n = 0;
  for (const [origin, vec] of Object.entries(raw)) {
    if (n >= maxOrigins) break;
    if (typeof origin !== 'string') continue;
    const o = origin.trim();
    if (!o || o.length > MAX_ORIGIN) continue;
    out[o] = normalizeVector(vec);
    n++;
  }
  return out;
}
function stableJson(v) {
  if (v === null || typeof v !== 'object') return JSON.stringify(v);
  if (Array.isArray(v)) return '[' + v.map(stableJson).join(',') + ']';
  return '{' + Object.keys(v).sort().map(k => JSON.stringify(k) + ':' + stableJson(v[k])).join(',') + '}';
}
function createGossipState(nodeId = 'self', now = Date.now()) {
  const node = String(nodeId || 'self').slice(0, MAX_ORIGIN);
  return {
    node,
    clock: 0,
    items: { services: {}, profiles: {}, alerts: {} },
    known: { [node]: emptyVector() },
    local: { services: {}, profiles: {}, alerts: {} },
    dirty: { services: {}, profiles: {}, alerts: {} },
    createdAt: now,
  };
}
function versionGreater(a, b) {
  if (!a) return false;
  if (!b) return true;
  if (a.seq !== b.seq) return a.seq > b.seq;
  if (a.ts !== b.ts) return a.ts > b.ts;
  return String(a.origin) > String(b.origin);
}
function versionVector(state) {
  return normalizeKnown(state && state.known);
}
function dirtyEntries(state) {
  const out = { services: [], profiles: [], alerts: [] };
  if (!state || !state.dirty) return out;
  for (const k of KINDS) out[k] = Object.keys(state.dirty[k] || {});
  return out;
}
function dirtyCount(state) {
  const d = dirtyEntries(state);
  return KINDS.reduce((n, k) => n + d[k].length, 0);
}
function clearDirty(state) {
  if (!state || !state.dirty) return;
  for (const k of KINDS) state.dirty[k] = {};
}
function writeLocal(state, kind, id, value, deleted, now) {
  state.clock = Math.min(MAX_CLOCK, Math.max(0, Number(state.clock) || 0) + 1);
  const seq = state.clock;
  const item = {
    kind, id,
    value: deleted ? null : value,
    deleted: !!deleted,
    seq,
    ts: Math.max(0, Number.isFinite(Number(now)) ? Number(now) : 0),
    origin: state.node,
  };
  state.items[kind][id] = item;
  state.known[state.node] = state.known[state.node] || emptyVector();
  state.known[state.node][kind] = Math.max(state.known[state.node][kind] || 0, seq);
  state.dirty[kind][id] = true;
  return item;
}
function validKindId(kind, id) {
  return KINDS.includes(kind) && typeof id === 'string' && id.length > 0 && id.length <= MAX_ID;
}
function localPut(state, kind, id, value, now = Date.now()) {
  if (!state || !validKindId(kind, id)) throw new Error('gossip kind/id 非法');
  const canon = stableJson(value);
  const cur = state.items[kind][id];
  if (cur && !cur.deleted && stableJson(cur.value) === canon) {
    state.local[kind][id] = canon;
    return false;
  }
  writeLocal(state, kind, id, value, false, now);
  state.local[kind][id] = canon;
  return true;
}
function localDelete(state, kind, id, now = Date.now()) {
  if (!state || !validKindId(kind, id)) throw new Error('gossip kind/id 非法');
  const cur = state.items[kind][id];
  const hadLocal = Object.prototype.hasOwnProperty.call(state.local[kind] || {}, id);
  delete state.local[kind][id];
  if ((!cur || cur.deleted) && !hadLocal) return false;
  writeLocal(state, kind, id, null, true, now);
  return true;
}
function trimTombstones(state, kind, limit) {
  const tombs = Object.values(state.items[kind] || {})
    .filter(x => x && x.origin === state.node && x.deleted)
    .sort((a, b) => a.seq - b.seq);
  for (const t of tombs.slice(0, Math.max(0, tombs.length - limit))) delete state.items[kind][t.id];
}
/* 将本地快照（{services:{id:value}, profiles:{...}, alerts:{...}}）同步进 gossip 状态：
   新增/变更 → localPut；本地快照消失的本地条目 → 墓碑删除；远端条目不受本地快照缺失影响。 */
function syncSnapshot(state, snapshot = {}, { now = Date.now(), tombstoneLimit = 200 } = {}) {
  if (!state) throw new Error('缺少 gossip state');
  let put = 0, deleted = 0;
  for (const kind of KINDS) {
    const next = (snapshot && snapshot[kind] && typeof snapshot[kind] === 'object' && !Array.isArray(snapshot[kind])) ? snapshot[kind] : {};
    const prev = state.local[kind] || {};
    for (const id of Object.keys(next)) {
      if (id.length > MAX_ID) continue;
      const canon = stableJson(next[id]);
      if (prev[id] === canon) continue;
      writeLocal(state, kind, id, next[id], false, now);
      state.local[kind][id] = canon;
      put++;
    }
    for (const id of Object.keys(prev)) {
      if (Object.prototype.hasOwnProperty.call(next, id)) continue;
      writeLocal(state, kind, id, null, true, now);
      delete state.local[kind][id];
      deleted++;
    }
    trimTombstones(state, kind, tombstoneLimit);
  }
  return { changed: put + deleted, put, deleted };
}
function normalizeEntry(e) {
  if (!e || typeof e !== 'object' || Array.isArray(e)) throw new Error('delta 条目非法');
  const kind = e.kind;
  const id = e.id;
  const origin = typeof e.origin === 'string' ? e.origin.trim() : '';
  const seq = Number(e.seq);
  const ts = Number(e.ts);
  if (!KINDS.includes(kind) || typeof id !== 'string' || !id || id.length > MAX_ID) throw new Error('delta 条目 kind/id 非法');
  if (!origin || origin.length > MAX_ORIGIN) throw new Error('delta 条目 origin 非法');
  if (!Number.isInteger(seq) || seq < 1 || seq > MAX_CLOCK) throw new Error('delta 条目 seq 非法');
  if (!Number.isFinite(ts) || ts < 0) throw new Error('delta 条目 ts 非法');
  if (typeof e.deleted !== 'boolean') throw new Error('delta 条目 deleted 非法');
  let value = null;
  if (!e.deleted) {
    if (e.value === undefined) throw new Error('delta 条目缺少 value');
    try { value = JSON.parse(JSON.stringify(e.value)); } catch { throw new Error('delta 条目 value 非 JSON'); }
  }
  return { kind, id, origin, seq, ts, deleted: e.deleted, value };
}
function applyDelta(state, delta, { maxEntries = 2000 } = {}) {
  if (!state) throw new Error('缺少 gossip state');
  if (!delta || typeof delta !== 'object' || delta.v !== 2) throw new Error('delta 版本非法');
  if (!Array.isArray(delta.entries)) throw new Error('delta entries 非法');
  if (delta.entries.length > maxEntries) throw new Error('delta 条目过多');
  const entries = delta.entries.map(normalizeEntry);
  let changed = 0;
  for (const entry of entries) {
    state.known[entry.origin] = normalizeVector(state.known[entry.origin]);
    if (entry.seq > state.known[entry.origin][entry.kind]) state.known[entry.origin][entry.kind] = entry.seq;
    const cur = state.items[entry.kind][entry.id];
    if (!cur || versionGreater(entry, cur)) {
      state.items[entry.kind][entry.id] = entry;
      changed++;
    }
    if (entry.seq > state.clock) state.clock = entry.seq;
  }
  return { applied: entries.length, changed };
}
function buildDelta(state, since = {}, { full = false, limit = 200, now = Date.now() } = {}) {
  if (!state) throw new Error('缺少 gossip state');
  const sinceNorm = normalizeKnown(since);
  const lim = Math.min(1000, Math.max(1, Math.floor(Number(limit) || 200)));
  const all = [];
  for (const kind of KINDS) {
    const items = state.items[kind] || {};
    for (const id of Object.keys(items)) {
      const item = items[id];
      if (!item) continue;
      if (!full) {
        const known = (sinceNorm[item.origin] && sinceNorm[item.origin][kind]) || 0;
        if (item.seq <= known) continue;
      }
      all.push({ kind: item.kind, id: item.id, origin: item.origin, seq: item.seq, ts: item.ts, deleted: !!item.deleted, value: item.deleted ? null : item.value });
    }
  }
  const order = { services: 0, profiles: 1, alerts: 2 };
  all.sort((a, b) => (order[a.kind] - order[b.kind]) || (a.seq - b.seq) || String(a.id).localeCompare(String(b.id)));
  const entries = all.slice(0, lim);
  return {
    v: 2, node: state.node, entries, more: all.length > lim, full: !!full,
    clock: state.clock, vector: versionVector(state), generatedAt: now,
  };
}
function pickGossipPeers(peerIds, k = 2, round = 0) {
  const list = [...new Set((Array.isArray(peerIds) ? peerIds : [])
    .filter(x => typeof x === 'string' && x.trim()).map(x => x.trim()))].sort();
  const n = Math.max(0, Math.min(Math.floor(Number(k) || 0), list.length));
  if (!list.length || n <= 0) return [];
  const r = Number.isFinite(Number(round)) ? Math.floor(Number(round)) : 0;
  const start = ((r % list.length) + list.length) % list.length;
  return Array.from({ length: n }, (_, i) => list[(start + i) % list.length]);
}
function advancePeerHealth(prev, reachable, now, opts = {}) {
  const downAfterMs = Number.isFinite(Number(opts.downAfterMs)) ? Math.max(0, Number(opts.downAfterMs)) : 30000;
  const minHealIntervalMs = Number.isFinite(Number(opts.minHealIntervalMs)) ? Math.max(0, Number(opts.minHealIntervalMs)) : 30000;
  const t = Number.isFinite(Number(now)) ? Number(now) : Date.now();
  const p = prev && typeof prev === 'object' ? { ...prev } : {};
  const up = !!reachable;
  let event = null;
  if (!up) {
    if (p.reachable !== false) { p.reachable = false; p.downSince = t; }
    else if (!Number.isFinite(Number(p.downSince))) p.downSince = t;
    if (!p.partitioned && t - Number(p.downSince) >= downAfterMs) {
      p.partitioned = true;
      p.lastEventAt = t;
      event = 'partition';
    }
  } else {
    if (p.partitioned) {
      p.partitioned = false;
      p.downSince = 0;
      const lastHeal = Number(p.lastHealAt) || 0;
      if (!lastHeal || t - lastHeal >= minHealIntervalMs) {
        p.lastHealAt = t;
        p.lastEventAt = t;
        event = 'heal';
      }
    } else if (p.reachable === false) {
      p.downSince = 0;
    }
    p.reachable = true;
  }
  p.lastCheckAt = t;
  return { state: p, event };
}

module.exports = {
  KINDS, MAX_CLOCK, MAX_ID, MAX_ORIGIN,
  emptyVector, normalizeVector, normalizeKnown, stableJson,
  createGossipState, localPut, localDelete, syncSnapshot,
  applyDelta, buildDelta, versionGreater, versionVector,
  dirtyEntries, dirtyCount, clearDirty,
  pickGossipPeers, advancePeerHealth,
};
