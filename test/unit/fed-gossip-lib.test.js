/** [N130 R230/R231] 联邦 gossip v2 纯函数单测：版本向量/脏集/delta/幂等合并/3 节点收敛/分区状态机 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const g = require('../../scripts/fed-gossip-lib.js');

function liveView(state) {
  const out = { services: {}, profiles: {}, alerts: {} };
  for (const kind of g.KINDS) {
    for (const [id, item] of Object.entries(state.items[kind])) {
      if (!item.deleted) out[kind][id] = item.value;
    }
  }
  return out;
}
function pull(from, to, opts = {}) {
  const delta = g.buildDelta(from, to.known, { now: 1000, ...opts });
  const res = g.applyDelta(to, delta);
  return { delta, res };
}
function exchangeAll(states, maxRounds = 8) {
  for (let r = 0; r < maxRounds; r++) {
    let changed = 0;
    for (const a of states) for (const b of states) {
      if (a === b) continue;
      changed += pull(a, b).res.changed;
    }
    if (!changed) return r + 1;
  }
  return maxRounds;
}

test('[N130 R230] 向量归一/known 上限/稳定序列化/定向选点', () => {
  assert.deepEqual(g.emptyVector(), { services: 0, profiles: 0, alerts: 0 });
  assert.deepEqual(g.normalizeVector({ services: 5, profiles: -1, alerts: '2', extra: 9 }), { services: 5, profiles: 0, alerts: 2 });
  assert.deepEqual(g.normalizeVector({ services: 9999999999 }), { services: g.MAX_CLOCK, profiles: 0, alerts: 0 });
  assert.deepEqual(g.normalizeVector(null), { services: 0, profiles: 0, alerts: 0 });
  const known = g.normalizeKnown({ p1: { services: 1 }, bad: 'x', ['z'.repeat(80)]: { services: 2 }, '': { services: 3 } });
  assert.deepEqual(Object.keys(known), ['p1', 'bad']);
  assert.deepEqual(known.bad, { services: 0, profiles: 0, alerts: 0 });
  const many = {};
  for (let i = 0; i < 210; i++) many['p' + i] = { services: i };
  assert.equal(Object.keys(g.normalizeKnown(many)).length, 200);
  assert.equal(Object.keys(g.normalizeKnown(many, { maxOrigins: 3 })).length, 3);
  assert.equal(g.stableJson({ b: 1, a: { d: 2, c: [1, { y: 1, x: 2 }] } }), '{"a":{"c":[1,{"x":2,"y":1}],"d":2},"b":1}');

  assert.deepEqual(g.pickGossipPeers(['c', 'a', 'b', 'a'], 2, 0), ['a', 'b']);
  assert.deepEqual(g.pickGossipPeers(['c', 'a', 'b'], 2, 1), ['b', 'c']);
  assert.deepEqual(g.pickGossipPeers(['c', 'a', 'b'], 2, 2), ['c', 'a']);
  assert.deepEqual(g.pickGossipPeers(['c', 'a', 'b'], 2, 3), ['a', 'b']);
  assert.deepEqual(g.pickGossipPeers(['a', 'b'], 5, 0), ['a', 'b']);
  assert.deepEqual(g.pickGossipPeers([], 2, 0), []);
  assert.deepEqual(g.pickGossipPeers(['a'], 0, 0), []);
});

test('[N130 R230] 本地读写/脏集/快照同步/墓碑删除与远端条目保护', () => {
  const st = g.createGossipState('A', 100);
  assert.equal(st.node, 'A');
  assert.equal(g.dirtyCount(st), 0);
  assert.equal(g.localPut(st, 'services', 's1', { name: 'S1' }, 101), true);
  assert.equal(g.localPut(st, 'services', 's1', { name: 'S1' }, 102), false);
  assert.equal(g.localPut(st, 'services', 's1', { name: 'S1b' }, 103), true);
  assert.equal(st.items.services.s1.seq, 2);
  assert.equal(st.items.services.s1.origin, 'A');
  assert.equal(st.known.A.services, 2);
  assert.equal(g.dirtyCount(st), 1);
  assert.deepEqual(g.dirtyEntries(st).services, ['s1']);
  assert.equal(g.localDelete(st, 'services', 's1', 104), true);
  assert.equal(st.items.services.s1.deleted, true);
  assert.equal(g.localDelete(st, 'services', 's1', 105), false);

  /* 快照同步：新增/变更/删除；远端条目不在本地快照也不被删 */
  const s2 = g.createGossipState('B', 100);
  g.localPut(s2, 'profiles', 'remoteP', { name: 'RP' }, 101);
  g.applyDelta(st, g.buildDelta(s2, st.known, { now: 100 }));
  assert.equal(st.items.profiles.remoteP.origin, 'B');
  const r1 = g.syncSnapshot(st, {
    services: { s1: { name: 'S1' }, s2: { name: 'S2' } },
    profiles: { p1: { name: 'P1' } },
    alerts: {},
  }, { now: 200 });
  assert.equal(r1.put, 3);
  assert.equal(r1.deleted, 0);
  assert.equal(st.items.services.s1.deleted, false);
  assert.equal(g.dirtyCount(st) > 0, true);
  const r2 = g.syncSnapshot(st, {
    services: { s1: { name: 'S1' } },
    profiles: { p1: { name: 'P1' } },
    alerts: {},
  }, { now: 201 });
  assert.equal(r2.put, 0);
  assert.equal(r2.deleted, 1);
  assert.equal(st.items.services.s2.deleted, true);
  assert.equal(st.items.services.s2.origin, 'A');
  assert.ok(st.items.profiles.remoteP && st.items.profiles.remoteP.deleted === false);
  g.clearDirty(st);
  assert.equal(g.dirtyCount(st), 0);

  /* 墓碑上限裁剪（只裁本地墓碑） */
  const t = g.createGossipState('T', 1);
  for (let i = 0; i < 5; i++) g.localPut(t, 'alerts', 'a' + i, { i }, i + 1);
  g.syncSnapshot(t, { services: {}, profiles: {}, alerts: {} }, { now: 100, tombstoneLimit: 2 });
  const liveTombs = Object.values(t.items.alerts).filter(x => x.deleted);
  assert.equal(liveTombs.length, 2);
  assert.deepEqual(liveTombs.map(x => x.id).sort(), ['a3', 'a4']);
  assert.throws(() => g.localPut(st, 'bad', 'x', 1), /kind\/id/);
  assert.throws(() => g.localDelete(st, 'services', ''), /kind\/id/);
});

test('[N130 R230] buildDelta 版本过滤/分页 more/full 全表；applyDelta 校验、LWW 幂等与决胜', () => {
  const A = g.createGossipState('A', 1);
  const B = g.createGossipState('B', 1);
  for (let i = 0; i < 5; i++) g.localPut(A, 'services', 's' + i, { n: i }, 10 + i);
  g.localPut(A, 'profiles', 'p1', { name: 'P' }, 20);
  g.localPut(A, 'alerts', 'a1', { ts: 1 }, 21);
  const d0 = g.buildDelta(A, {}, { now: 30 });
  assert.equal(d0.v, 2);
  assert.equal(d0.node, 'A');
  assert.equal(d0.entries.length, 7);
  assert.equal(d0.more, false);
  assert.equal(d0.full, false);
  assert.equal(d0.vector.A.services, 5);
  assert.equal(g.buildDelta(A, g.versionVector(A)).entries.length, 0);

  /* 分页：limit=2 每次按已知向量推进，最终收敛 */
  let pages = 0, total = 0;
  for (;;) {
    const d = g.buildDelta(A, B.known, { limit: 2, now: 31 });
    total += d.entries.length;
    g.applyDelta(B, d);
    pages++;
    if (!d.more) break;
    assert.ok(pages < 10);
  }
  assert.equal(pages, 4);
  assert.equal(total, 7);
  assert.deepEqual(liveView(B), liveView(A));
  /* 再次拉取幂等：空 delta，apply changed=0 */
  const empty = g.buildDelta(A, B.known);
  assert.equal(empty.entries.length, 0);
  assert.equal(g.applyDelta(B, empty).changed, 0);

  /* 更新/删除：仅新增量（含墓碑） */
  g.localPut(A, 'services', 's0', { n: 100 }, 40);
  g.localDelete(A, 'services', 's1', 41);
  const d2 = g.buildDelta(A, B.known, { now: 42 });
  assert.deepEqual(d2.entries.map(e => `${e.kind}:${e.id}:${e.deleted}`).sort(), ['services:s0:false', 'services:s1:true']);
  g.applyDelta(B, d2);
  assert.deepEqual(liveView(B), liveView(A));
  /* full 全表包含墓碑（用于分区愈合） */
  const Fresh = g.createGossipState('C', 1);
  const full = g.buildDelta(A, Fresh.known, { full: true, now: 43 });
  assert.equal(full.full, true);
  assert.ok(full.entries.some(e => e.id === 's1' && e.deleted));
  g.applyDelta(Fresh, full);
  assert.deepEqual(liveView(Fresh), liveView(A));
  assert.equal(g.applyDelta(Fresh, full).changed, 0);

  /* 校验：原子拒绝（坏条目整包不应用） */
  assert.throws(() => g.applyDelta(B, { v: 1, entries: [] }), /版本/);
  assert.throws(() => g.applyDelta(B, { v: 2, entries: 'x' }), /entries/);
  assert.throws(() => g.applyDelta(B, { v: 2, entries: new Array(2001).fill({}) }), /过多/);
  const snapshotBefore = JSON.stringify(B.items);
  assert.throws(() => g.applyDelta(B, { v: 2, entries: [
    { kind: 'services', id: 'ok', origin: 'X', seq: 99, ts: 1, deleted: false, value: { a: 1 } },
    { kind: 'services', id: 'bad', origin: 'X', seq: 0, ts: 1, deleted: false, value: 1 },
  ] }), /seq/);
  assert.equal(JSON.stringify(B.items), snapshotBefore);
  assert.throws(() => g.applyDelta(B, { v: 2, entries: [{ kind: 'nope', id: 'x', origin: 'X', seq: 1, ts: 1, deleted: false, value: 1 }] }), /kind\/id/);
  assert.throws(() => g.applyDelta(B, { v: 2, entries: [{ kind: 'services', id: 'x', origin: '', seq: 1, ts: 1, deleted: false, value: 1 }] }), /origin/);
  assert.throws(() => g.applyDelta(B, { v: 2, entries: [{ kind: 'services', id: 'x', origin: 'X', seq: 1, ts: 1, deleted: false }] }), /value/);

  /* LWW 决胜：seq > ts > origin，按任意顺序应用结果一致 */
  const eB = { kind: 'services', id: 'tie', origin: 'B', seq: 500, ts: 50, deleted: false, value: 'B' };
  const eA = { kind: 'services', id: 'tie', origin: 'A', seq: 500, ts: 50, deleted: false, value: 'A' };
  assert.equal(g.versionGreater(eB, eA), true);
  for (const order of [[eA, eB], [eB, eA]]) {
    const s = g.createGossipState('X', 1);
    g.applyDelta(s, { v: 2, entries: order });
    assert.equal(s.items.services.tie.value, 'B');
    assert.equal(s.items.services.tie.seq, 500);
    assert.equal(s.clock, 500);
  }
  const eOld = { ...eB, seq: 499, ts: 9999 };
  const s2 = g.createGossipState('X', 1);
  g.applyDelta(s2, { v: 2, entries: [eB, eOld] });
  assert.equal(s2.items.services.tie.value, 'B');
});

test('[N130 R230/R231] 3 节点模拟：中继收敛、断连重连增量、全表愈合幂等与删除传播', () => {
  const A = g.createGossipState('A', 1);
  const B = g.createGossipState('B', 1);
  const C = g.createGossipState('C', 1);
  g.localPut(A, 'services', 's1', { name: 'S1' }, 10);
  g.localPut(A, 'services', 's2', { name: 'S2' }, 11);
  g.localPut(B, 'profiles', 'p1', { name: 'P1' }, 12);
  g.localPut(C, 'alerts', 'a1', { ts: 1 }, 13);
  exchangeAll([A, B, C]);
  assert.deepEqual(liveView(A), liveView(B));
  assert.deepEqual(liveView(B), liveView(C));
  assert.deepEqual(Object.keys(liveView(C).services).sort(), ['s1', 's2']);
  /* 中继证据：C 侧 s1 的 origin 仍是 A */
  assert.equal(C.items.services.s1.origin, 'A');
  assert.equal(C.known.A.services, A.known.A.services);

  /* 断连 C：A 更新/删除/新增，仅 A↔B 同步 */
  g.localPut(A, 'services', 's1', { name: 'S1-v2' }, 20);
  g.localDelete(A, 'services', 's2', 21);
  g.localPut(A, 'services', 's3', { name: 'S3' }, 22);
  exchangeAll([A, B]);
  assert.equal(liveView(B).services.s2, undefined);
  assert.equal(liveView(B).services.s3.name, 'S3');
  assert.equal(liveView(C).services.s1.name, 'S1');

  /* C 重连：按旧版本向量增量拉取（仅 3 条变更，不重发旧 p1/a1），再双向回传自己的新告警 */
  const beforeKnown = JSON.parse(JSON.stringify(C.known));
  const reconnect = g.buildDelta(B, C.known, { now: 30 });
  const ids = reconnect.entries.map(e => `${e.kind}:${e.id}:${e.deleted}`).sort();
  assert.deepEqual(ids, ['services:s1:false', 'services:s2:true', 'services:s3:false']);
  g.applyDelta(C, reconnect);
  g.localPut(C, 'alerts', 'a2', { ts: 2 }, 31);
  exchangeAll([A, B, C]);
  assert.deepEqual(liveView(A), liveView(C));
  assert.deepEqual(liveView(B), liveView(C));
  assert.equal(liveView(A).services.s2, undefined);
  assert.ok(C.known.A.services >= beforeKnown.A.services);
  assert.ok(liveView(A).alerts.a2 && liveView(B).alerts.a2);
  /* 已收敛后 exchange 无变化 */
  assert.equal(exchangeAll([A, B, C]), 1);

  /* 全表愈合：新节点 D 直接 full 拉取，幂等重放 */
  const D = g.createGossipState('D', 1);
  const full = g.buildDelta(A, D.known, { full: true, limit: 1000, now: 40 });
  const r1 = g.applyDelta(D, full);
  const r2 = g.applyDelta(D, full);
  assert.equal(r1.changed > 0, true);
  assert.equal(r2.changed, 0);
  assert.deepEqual(liveView(D), liveView(A));
});

test('[N130 R231] advancePeerHealth：阈值前不报、失联一次、恢复愈合一次、冷却期抑制抖动', () => {
  let h = { state: {}, event: null };
  h = g.advancePeerHealth(undefined, true, 100000);
  assert.equal(h.event, null);
  assert.equal(h.state.reachable, true);
  /* 断连未达 30s 阈值：无事件 */
  h = g.advancePeerHealth(h.state, false, 110000);
  assert.equal(h.state.reachable, false);
  assert.equal(h.state.downSince, 110000);
  assert.equal(h.event, null);
  h = g.advancePeerHealth(h.state, false, 125000);
  assert.equal(h.event, null);
  /* 超过阈值：一次 partition，重复不重复报 */
  h = g.advancePeerHealth(h.state, false, 140000);
  assert.equal(h.event, 'partition');
  assert.equal(h.state.partitioned, true);
  assert.equal(h.state.lastEventAt, 140000);
  h = g.advancePeerHealth(h.state, false, 150000);
  assert.equal(h.event, null);
  /* 恢复：heal 一次；再健康不再报 */
  h = g.advancePeerHealth(h.state, true, 160000);
  assert.equal(h.event, 'heal');
  assert.equal(h.state.partitioned, false);
  assert.equal(h.state.reachable, true);
  h = g.advancePeerHealth(h.state, true, 165000);
  assert.equal(h.event, null);
  /* 冷却期（默认 30s）：再次抖动恢复被抑制但状态仍恢复 */
  h = g.advancePeerHealth(h.state, false, 170000);
  h = g.advancePeerHealth(h.state, false, 200000);
  assert.equal(h.event, 'partition');
  h = g.advancePeerHealth(h.state, true, 205000);   /* 距上次 heal 45s? 205000-160000=45000 > 30000 -> 应 heal */
  assert.equal(h.event, 'heal');
  h = g.advancePeerHealth(h.state, false, 210000);
  h = g.advancePeerHealth(h.state, false, 240000);
  assert.equal(h.event, 'partition');
  const cooled = g.advancePeerHealth(h.state, true, 242000, { minHealIntervalMs: 60000 });
  assert.equal(cooled.event, null);   /* 242000-205000=37000 < 60000：抑制 */
  assert.equal(cooled.state.reachable, true);
  assert.equal(cooled.state.partitioned, false);
  /* 冷却后再次失联恢复可正常 heal */
  let x = g.advancePeerHealth({}, false, 100, { downAfterMs: 0 });
  assert.equal(x.event, 'partition');
  x = g.advancePeerHealth(x.state, true, 200, { minHealIntervalMs: 1000 });
  assert.equal(x.event, 'heal');
  x = g.advancePeerHealth(x.state, false, 300, { downAfterMs: 0 });
  assert.equal(x.event, 'partition');
  x = g.advancePeerHealth(x.state, true, 1800, { minHealIntervalMs: 1000 });
  assert.equal(x.event, 'heal');
});

test('[N131 R286] 共享 JSON 向量（Node/Rust gossip 对齐）', () => {
  const f = require('../../test/fixtures/gossip-vectors.json');
  for (const c of f.normalizeVector) assert.deepEqual(g.normalizeVector(c.in), c.out);
  const nk = g.normalizeKnown(f.normalizeKnown.in);
  assert.deepEqual(Object.keys(nk), f.normalizeKnown.outKeys);
  assert.deepEqual(nk.p1, f.normalizeKnown.outP1);
  assert.deepEqual(nk.bad, f.normalizeKnown.outBad);
  for (const c of f.stableJson) assert.equal(g.stableJson(c.in), c.out);
  for (const c of f.versionGreater) assert.equal(g.versionGreater(c.a, c.b), c.out);
  for (const c of f.pickPeers) assert.deepEqual(g.pickGossipPeers(c.ids, c.k, c.round), c.out);

  const fx = f.applyDelta;
  const st = g.createGossipState(fx.node, 1);
  for (const op of fx.ops) {
    if (op.op === 'delete') g.localDelete(st, op.kind, op.id, op.now);
    else g.localPut(st, op.kind, op.id, op.value, op.now);
  }
  const res = g.applyDelta(st, fx.delta);
  assert.deepEqual(res, { applied: fx.expect.applied, changed: fx.expect.changed });
  assert.equal(g.applyDelta(st, fx.delta).changed, fx.expect.reapplyChanged);
  assert.equal(st.clock, fx.expect.clock);
  assert.deepEqual(Object.fromEntries(Object.entries(st.items).map(([k, m]) => [k, Object.fromEntries(Object.entries(m).filter(([, it]) => !it.deleted).map(([id, it]) => [id, it.value]))])), fx.expect.live);
  assert.deepEqual(st.known.A, fx.expect.knownA);
  assert.deepEqual(st.known.B, fx.expect.knownB);
  for (const bad of fx.invalidEntries) {
    const before = JSON.stringify(st);
    assert.throws(() => g.applyDelta(st, { v: 2, entries: [bad] }));
    assert.equal(JSON.stringify(st), before);
  }

  const bf = f.buildDelta;
  const b = g.createGossipState(bf.node, 1);
  for (const op of bf.ops) {
    if (op.op === 'delete') g.localDelete(b, op.kind, op.id, op.now);
    else g.localPut(b, op.kind, op.id, op.value, op.now);
  }
  assert.equal(b.clock, bf.expectClock);
  for (const c of bf.calls) {
    const d = g.buildDelta(b, c.since, { full: c.full, limit: c.limit, now: 30 });
    assert.deepEqual(d.entries.map(e => e.kind + ':' + e.id), c.expectKeys);
    assert.equal(d.more, c.expectMore);
    assert.equal(d.full, c.expectFull);
    assert.equal(d.entries.filter(e => e.deleted).length, c.expectDeleted);
    assert.deepEqual(d.vector.A, bf.expectVector);
  }

  const sf = f.syncSnapshot;
  const a = g.createGossipState('A', 1);
  g.localPut(a, 'services', 's1', { name: 'S1' }, 100);
  const rb = g.createGossipState('B', 1);
  g.localPut(rb, 'profiles', 'remoteP', { name: 'RP' }, 101);
  g.applyDelta(a, g.buildDelta(rb, a.known, { now: 100 }));
  assert.deepEqual(g.syncSnapshot(a, { services: { s1: { name: 'S1' }, s2: { name: 'S2' } }, profiles: { p1: { name: 'P1' } }, alerts: {} }, { now: 200 }), sf.expectFirst);
  assert.deepEqual(g.syncSnapshot(a, { services: { s1: { name: 'S1' } }, profiles: { p1: { name: 'P1' } }, alerts: {} }, { now: 201 }), sf.expectSecond);
  assert.equal(a.items.services.s2.deleted, true);
  assert.equal(a.items.services.s2.origin, 'A');
  assert.equal(a.items.profiles.remoteP.deleted, false);
  const t = g.createGossipState('T', 1);
  for (let i = 0; i < 5; i++) g.localPut(t, 'alerts', 'a' + i, { i }, i + 1);
  g.syncSnapshot(t, { services: {}, profiles: {}, alerts: {} }, { now: 100, tombstoneLimit: 2 });
  assert.deepEqual(Object.values(t.items.alerts).filter(x => x.deleted).map(x => x.id).sort(), sf.expectTombstones);

  const hf = f.health;
  let hp = {};
  const events = [];
  for (const step of hf.steps) {
    const r = g.advancePeerHealth(hp, step.reachable, step.now, { downAfterMs: hf.downAfterMs, minHealIntervalMs: hf.minHealIntervalMs });
    hp = r.state; events.push(r.event);
  }
  assert.deepEqual(events, hf.expectEvents);
  assert.deepEqual(hp, hf.expectState);
});
