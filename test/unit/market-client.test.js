/** [N38] 市场客户端领域服务单测：scripts/market-client.js */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const { createMarketClient } = require('../../scripts/market-client.js');

function mk(overrides = {}) {
  const db = { settings: { market: {} } };
  const svc = createMarketClient(Object.assign({
    getDb: () => db,
    outboundOk: u => !String(u).includes('blocked'),
    getUserData: () => path.join('ud'),
  }, overrides));
  return { svc, db };
}

async function withFetch(t, fn) {
  const orig = globalThis.fetch;
  t.after(() => { globalThis.fetch = orig; });
  return fn();
}

test('marketOrigins/marketHeaders/marketCacheDir: 主源+镜像、出站过滤、去尾斜杠、令牌与缓存目录', () => {
  const h = mk();
  assert.deepEqual(h.svc.marketOrigins(), []);
  assert.deepEqual(h.svc.marketHeaders(), {});
  assert.equal(h.svc.marketCacheDir(), path.join('ud', 'market-cache'));
  h.db.settings.market = {
    url: 'https://m.example///',
    mirrors: ['https://mirror1.example/', 'ftp://x.example', 'http://mirror2.example', 'https://blocked.example/'],
    token: 'tok',
  };
  assert.deepEqual(h.svc.marketOrigins(), ['https://m.example', 'https://mirror1.example', 'http://mirror2.example']);
  assert.deepEqual(h.svc.marketHeaders(), { Authorization: 'Bearer tok' });
  /* getDb 动态生效 */
  h.db.settings.market = {};
  assert.deepEqual(h.svc.marketOrigins(), []);
  assert.deepEqual(h.svc.marketHeaders(), {});
  h.db.settings.market = { mirrors: 'not-array', token: '' };
  assert.deepEqual(h.svc.marketOrigins(), []);
  assert.deepEqual(h.svc.marketHeaders(), {});
});

test('fetchAny: 镜像回退、鉴权头、JSON/文本返回与错误聚合', async (t) => {
  await withFetch(t, async () => {
    const h = mk();
    h.db.settings.market = { url: 'https://a.example/', mirrors: ['https://b.example'], token: 'T' };
    const calls = [];
    /* 第一源网络失败 → 第二源 JSON 成功 */
    globalThis.fetch = async (url, opts) => {
      calls.push({ url, opts });
      if (url.startsWith('https://a.example')) throw new Error('net a');
      return { ok: true, json: async () => ({ ok: 1 }), text: async () => 'txt' };
    };
    assert.deepEqual(await h.svc.fetchAny('/plugins/x'), { ok: 1 });
    assert.deepEqual(calls.map(c => c.url), ['https://a.example/plugins/x', 'https://b.example/plugins/x']);
    assert.deepEqual(calls[0].opts.headers, { Authorization: 'Bearer T' });
    assert.equal(calls[0].opts.method, undefined);
    assert.ok(calls[0].opts.signal);
    /* asText 返回文本；HTTP 非 2xx 回退 */
    globalThis.fetch = async (url) => url.startsWith('https://a.example')
      ? { ok: false, status: 503 }
      : { ok: true, text: async () => 'hello' };
    assert.equal(await h.svc.fetchAny('/t', true), 'hello');
    /* 全部 HTTP 失败：抛最后一个 HTTP 错误 */
    globalThis.fetch = async () => ({ ok: false, status: 502 });
    await assert.rejects(() => h.svc.fetchAny('/x'), /HTTP 502/);
    /* 无源 */
    h.db.settings.market = {};
    await assert.rejects(() => h.svc.fetchAny('/x'), /no market origin/);
    /* 单源网络错误原样抛出 */
    h.db.settings.market = { url: 'https://a.example' };
    globalThis.fetch = async () => { throw new Error('boom'); };
    await assert.rejects(() => h.svc.fetchAny('/x'), /boom/);
  });
});

test('mirrorOfUrl/fetchBufAny: 同路径镜像候选、出站拒绝跳过、2MB 上限、回退与全失败', async (t) => {
  await withFetch(t, async () => {
    const h = mk();
    h.db.settings.market = { url: 'https://blocked.example/', mirrors: ['https://m.example', 'https://m2.example'] };
    assert.deepEqual(h.svc.mirrorOfUrl('https://cdn.example/p/x.js?v=1'),
      ['https://cdn.example/p/x.js?v=1', 'https://m.example/p/x.js', 'https://m2.example/p/x.js']);
    assert.deepEqual(h.svc.mirrorOfUrl('not a url'), ['not a url']);
    /* 出站拒绝的候选不请求；首个允许候选直接成功 */
    const calls = [];
    globalThis.fetch = async (url) => {
      calls.push(url);
      return { ok: true, arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer };
    };
    const buf = await h.svc.fetchBufAny('https://cdn.example/p/x.js');
    assert.deepEqual([...buf], [1, 2, 3]);
    assert.deepEqual(calls, ['https://cdn.example/p/x.js']);
    /* 超过 2MB 不接受 → null */
    globalThis.fetch = async () => ({ ok: true, arrayBuffer: async () => new ArrayBuffer(2 * 1024 * 1024 + 1) });
    assert.equal(await h.svc.fetchBufAny('https://cdn.example/p/x.js'), null);
    /* 首候选 404 → 镜像回退成功 */
    const calls2 = [];
    globalThis.fetch = async (url) => {
      calls2.push(url);
      if (url.startsWith('https://cdn.example')) return { ok: false };
      return { ok: true, arrayBuffer: async () => new Uint8Array([9, 8, 7, 6]).buffer };
    };
    const buf2 = await h.svc.fetchBufAny('https://cdn.example/p/x.js');
    assert.deepEqual([...buf2], [9, 8, 7, 6]);
    assert.deepEqual(calls2, ['https://cdn.example/p/x.js', 'https://m.example/p/x.js']);
    /* 全部失败/异常 → null */
    globalThis.fetch = async () => { throw new Error('down'); };
    assert.equal(await h.svc.fetchBufAny('https://cdn.example/p/x.js'), null);
  });
});

test('隔离：quarantineOrigin/列表/过期/clear 与 fetchAny/mirrorOfUrl/fetchBufAny 跳过隔离源', async (t) => {
  await withFetch(t, async () => {
    let now = 1000;
    const h = mk({ now: () => now, quarantineMs: 1000 });
    h.db.settings.market = { url: 'https://a.example/', mirrors: ['https://m1.example', 'https://m2.example'] };
    assert.equal(h.svc.isQuarantined('https://m1.example'), false);
    assert.equal(h.svc.quarantineOrigin('https://m1.example/'), 2000);
    assert.equal(h.svc.quarantineOrigin(''), 0);
    assert.equal(h.svc.isQuarantined('https://m1.example'), true);
    assert.deepEqual(h.svc.quarantineList(), [{ url: 'https://m1.example', until: 2000 }]);
    assert.deepEqual(h.svc.activeOrigins(), ['https://a.example', 'https://m2.example']);

    const calls = [];
    globalThis.fetch = async (url) => {
      calls.push(url);
      if (url.startsWith('https://a.example')) return { ok: false, status: 500 };
      return { ok: true, json: async () => ({ ok: 2 }), text: async () => 't', arrayBuffer: async () => new Uint8Array([9]).buffer };
    };
    assert.deepEqual(await h.svc.fetchAny('/x'), { ok: 2 });
    assert.deepEqual(calls, ['https://a.example/x', 'https://m2.example/x']);   /* m1 隔离被跳过 */
    assert.deepEqual(h.svc.mirrorOfUrl('https://cdn.example/p.js'),
      ['https://cdn.example/p.js', 'https://a.example/p.js', 'https://m2.example/p.js']);

    calls.length = 0;
    globalThis.fetch = async (url) => {
      calls.push(url);
      if (url.startsWith('https://cdn.example') || url.startsWith('https://a.example')) return { ok: false };
      return { ok: true, arrayBuffer: async () => new Uint8Array([7]).buffer };
    };
    const b = await h.svc.fetchBufAny('https://cdn.example/p.js');
    assert.deepEqual([...b], [7]);
    assert.deepEqual(calls, ['https://cdn.example/p.js', 'https://a.example/p.js', 'https://m2.example/p.js']);

    now = 2000;   /* 到期自动恢复 */
    assert.equal(h.svc.isQuarantined('https://m1.example'), false);
    assert.deepEqual(h.svc.quarantineList(), []);
    h.svc.quarantineOrigin('https://m2.example');
    h.svc.quarantineOrigin('https://a.example');
    assert.equal(h.svc.clearQuarantine('https://m2.example/'), 1);
    assert.deepEqual(h.svc.quarantineList().map(x => x.url), ['https://a.example']);
    assert.equal(h.svc.clearQuarantine(true), 1);
    assert.deepEqual(h.svc.quarantineList(), []);
    assert.equal(h.svc.clearQuarantine('https://none.example'), 0);
  });
});
