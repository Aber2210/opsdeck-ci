/* global setImmediate */
/** [N123 R317] PWA SW 缓存策略持久化：纯函数/默认值 + IndexedDB 读写 + 页面同步断言 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const mod = require('../../scripts/pwa-sw.js');

function fakeIdb() {
  const mem = new Map();
  return {
    mem,
    indexedDB: {
      open() {
        const req = {};
        setImmediate(() => {
          const txHandlers = [];
          req.result = {
            objectStoreNames: { contains: () => true },
            transaction() {
              const tx = { oncomplete: null, onerror: null };
              txHandlers.push(tx);
              tx.objectStore = () => ({
                get(k) {
                  const g = {};
                  setImmediate(() => { g.result = mem.get(k); if (g.onsuccess) g.onsuccess(); });
                  return g;
                },
                put(v, k) {
                  mem.set(k, v);
                  setImmediate(() => { if (tx.oncomplete) tx.oncomplete(); });
                },
              });
              return tx;
            },
          };
          if (req.onupgradeneeded) req.onupgradeneeded();
          if (req.onsuccess) req.onsuccess();
        });
        return req;
      },
    },
  };
}

test('pwa-sw 缓存策略：默认 nf、swr/未知值规范化', () => {
  assert.equal(mod.DEFAULT_CACHE_POLICY, 'nf');
  assert.equal(mod.normalizeCachePolicy('swr'), 'swr');
  assert.equal(mod.normalizeCachePolicy('nf'), 'nf');
  assert.equal(mod.normalizeCachePolicy('other'), 'nf');
  assert.equal(mod.normalizeCachePolicy(undefined), 'nf');
});

test('pwa-sw 缓存策略：IndexedDB 读写持久化与默认回退', async () => {
  const fake = fakeIdb();
  const prev = global.indexedDB;
  global.indexedDB = fake.indexedDB;
  try {
    assert.equal(await mod.policyLoad(), 'nf');
    await mod.policySave('swr');
    assert.equal(fake.mem.get(mod.POLICY_KEY), 'swr');
    assert.equal(await mod.policyLoad(), 'swr');
    await mod.policySave('bad');
    assert.equal(await mod.policyLoad(), 'nf');
  } finally {
    if (prev === undefined) delete global.indexedDB; else global.indexedDB = prev;
  }
});

test('pwa-sw：启动加载策略、消息写回并 claim、fetch 等待策略就绪', () => {
  const sw = fs.readFileSync(path.join(__dirname, '../../scripts/pwa-sw.js'), 'utf8');
  assert.ok(sw.includes('indexedDB.open(POLICY_DB'));
  assert.ok(sw.includes('const policyReady = policyLoad()'));
  assert.ok(sw.includes('await policyReady;'));
  assert.ok(sw.includes('policySave(CACHE_POLICY)'));
  assert.ok(sw.includes('self.clients.claim()'));
  assert.ok(sw.includes('policyReady.then(() => CACHE_POLICY ==='));
});

test('lan-service PWA 页：缓存策略写 localStorage 并在注册/刷新后同步到 SW', () => {
  const page = fs.readFileSync(path.join(__dirname, '../../scripts/lan-service.js'), 'utf8');
  assert.ok(page.includes("localStorage.setItem('lsmCachePolicy',v)"));
  assert.ok(page.includes("localStorage.getItem('lsmCachePolicy')||'nf'"));
  assert.ok(page.includes("type:'cachepolicy',policy:v"));
  assert.ok(page.includes('if(polSel)applyPolicy(polSel.value);'));
});
