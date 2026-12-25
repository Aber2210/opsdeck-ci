/** [N50] 协作链接线领域服务单测：scripts/collab-service.js */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createCollabService } = require('../../scripts/collab-service.js');
const { Response } = globalThis;

function mk(overrides = {}) {
  const db = { fedLeaseStats: overrides.stats === undefined ? null : overrides.stats };
  const calls = { fetch: [] };
  const svc = createCollabService(Object.assign({
    getDb: () => db,
    t: (k, p) => (p ? `${k}:${JSON.stringify(p)}` : k),
    marketOrigins: () => overrides.origins || [],
    marketHeaders: () => ({ 'X-Market': '1', Authorization: 'Bearer T' }),
    fetchFn: async (url, opts) => { calls.fetch.push({ url, opts }); if (overrides.fetch) return overrides.fetch(url, opts); throw new Error('no fetch'); },
    now: () => overrides.now === undefined ? Date.UTC(2026, 0, 10) : overrides.now,
  }, {}));
  return { svc, db, calls };
}

test('calMonth: 空参数/非法 props 容错与事件月份归组', () => {
  const h = mk();
  const r = h.svc.calMonth(null);
  assert.ok(r && typeof r === 'object');
  const r2 = h.svc.calMonth({ props: [{ name: 'a', startAt: Date.UTC(2026, 0, 5), endAt: Date.UTC(2026, 0, 6) }, { name: 'b', startAt: Date.UTC(2025, 11, 31) }] });
  assert.ok(r2 && typeof r2 === 'object');
  assert.deepEqual(h.svc.calMonth({ props: 'bad' }), r);
});

test('quorumReview: 无统计/起止天数/判定透传', () => {
  let h = mk({ stats: null });
  assert.deepEqual(h.svc.quorumReview(), { ok: true, stats: null, daysCollected: 0, verdict: 'insufficient' });
  h = mk({ stats: { firstAt: Date.UTC(2026, 0, 1) }, now: Date.UTC(2026, 0, 4, 12) });
  const r = h.svc.quorumReview();
  assert.equal(r.daysCollected, 3);
  assert.equal(r.verdict, 'insufficient');
  h = mk({ stats: { firstAt: Date.UTC(2026, 0, 1), conflicts: 2 }, now: Date.UTC(2026, 4, 1) });
  assert.equal(h.svc.quorumReview().verdict, 'hold');
  h = mk({ stats: { firstAt: Date.UTC(2026, 0, 1), conflicts: 20 }, now: Date.UTC(2026, 4, 1) });
  assert.equal(h.svc.quorumReview().verdict, 'review');
  /* 非对象 stats.firstAt 容错 */
  h = mk({ stats: {}, now: 10 });
  assert.equal(h.svc.quorumReview().daysCollected, 0);
});

test('ownersSave: 无源/请求体与头/成功解析/异常', async () => {
  let h = mk({ origins: [] });
  assert.deepEqual(await h.svc.ownersSave({ namespace: 'ns' }), { ok: false, error: 'mk.errUrl' });
  h = mk({ origins: ['https://market.example/'], fetch: async () => new Response(JSON.stringify({ ok: true }), { status: 200 }) });
  const r = await h.svc.ownersSave({ namespace: 'ns', add: ['a', 1], remove: ['b'], quota: 5 });
  assert.deepEqual(r, { ok: true });
  assert.equal(h.calls.fetch[0].url, 'https://market.example//owners');
  assert.equal(h.calls.fetch[0].opts.method, 'POST');
  assert.equal(h.calls.fetch[0].opts.headers['Content-Type'], 'application/json');
  assert.equal(h.calls.fetch[0].opts.headers.Authorization, 'Bearer T');
  assert.deepEqual(JSON.parse(h.calls.fetch[0].opts.body), { namespace: 'ns', add: ['a', '1'], remove: ['b'], quota: 5 });
  /* 缺省归一化 */
  h = mk({ origins: ['https://m'], fetch: async () => new Response(JSON.stringify({ ok: true, n: 0 }), { status: 200 }) });
  assert.deepEqual(await h.svc.ownersSave(null), { ok: true, n: 0 });
  assert.deepEqual(JSON.parse(h.calls.fetch[0].opts.body), { namespace: '', add: [], remove: [], quota: null });
  /* 网络异常 */
  h = mk({ origins: ['https://m'], fetch: async () => { throw new Error('down'); } });
  assert.deepEqual(await h.svc.ownersSave({}), { ok: false, error: 'down' });
});
