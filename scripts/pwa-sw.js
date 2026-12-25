/* global module */
const SHELL = 'lsm-shell-v24', Q = 'lsm-ops-queue';
const POLICY_DB = 'lsm-sw-prefs', POLICY_STORE = 'kv', POLICY_KEY = 'cachePolicy', DEFAULT_CACHE_POLICY = 'nf';
let CACHE_POLICY = DEFAULT_CACHE_POLICY;
function normalizeCachePolicy(v) { return v === 'swr' ? 'swr' : DEFAULT_CACHE_POLICY; }
function policyIdb() { return new Promise((res, rej) => {
  if (typeof indexedDB === 'undefined') return rej(new Error('no indexedDB'));
  const r = indexedDB.open(POLICY_DB, 1);
  r.onupgradeneeded = () => { try { if (!r.result.objectStoreNames.contains(POLICY_STORE)) r.result.createObjectStore(POLICY_STORE); } catch {} };
  r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); }); }
function policyLoad() { return policyIdb().then(db => new Promise((res, rej) => {
  const tx = db.transaction(POLICY_STORE, 'readonly');
  const g = tx.objectStore(POLICY_STORE).get(POLICY_KEY);
  g.onsuccess = () => res(normalizeCachePolicy(g.result));
  g.onerror = () => rej(g.error);
})).catch(() => CACHE_POLICY); }
function policySave(v) { const policy = normalizeCachePolicy(v); CACHE_POLICY = policy;
  return policyIdb().then(db => new Promise(res => {
    const tx = db.transaction(POLICY_STORE, 'readwrite');
    tx.objectStore(POLICY_STORE).put(policy, POLICY_KEY);
    tx.oncomplete = res; tx.onerror = res;
  })).catch(() => {}); }
const policyReady = policyLoad().then(v => { CACHE_POLICY = v; return v; });
function idb() { return new Promise((res, rej) => { const r = indexedDB.open(Q, 1);
  r.onupgradeneeded = () => r.result.createObjectStore('ops', { autoIncrement: true });
  r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); }); }
async function qAdd(item) { const db = await idb(); return new Promise((res, rej) => { const tx = db.transaction('ops', 'readwrite');
  tx.objectStore('ops').add({ ts: Date.now(), url: item.url || 'api/ops', body: item.body });
  tx.oncomplete = res; tx.onerror = () => rej(tx.error); }); }
async function qAll() { const db = await idb(); return new Promise(res => { const out = []; const tx = db.transaction('ops', 'readonly');
  const rq = tx.objectStore('ops').openCursor(); rq.onsuccess = () => { const c = rq.result;
    if (c) { out.push({ key: c.key, ts: (c.value && c.value.ts) || 0, url: (c.value && c.value.url) || 'api/ops', body: c.value && c.value.body }); c.continue(); } else res(out); };
  rq.onerror = () => res([]); }); }
async function qDel(key) { const db = await idb(); return new Promise(res => { const tx = db.transaction('ops', 'readwrite');
  tx.objectStore('ops').delete(key); tx.oncomplete = res; tx.onerror = res; }); }
async function broadcastQ() { const rest = (await qAll()).length;
  const cs = await self.clients.matchAll({ includeUncontrolled: true });
  cs.forEach(c => c.postMessage({ type: 'qsize', n: rest })); }
async function drain() { const items = await qAll();
  for (const it of items) {
    if (it.ts && Date.now() - it.ts > 60000) { await qDel(it.key); continue; }   /* [S-22] 队列项 60s 过期，防共享/丢失手机上的旧指令重放 */
    try {
      const r = await fetch(it.url || 'api/ops', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(it.body || {}) });
      if (r.ok || [400, 403, 404, 409].includes(r.status)) { await qDel(it.key); } else { break; }
    } catch { break; }
  }
  await broadcastQ(); }
function cachePut(req, r) { if (r && r.ok) { const copy = r.clone(); caches.open(SHELL).then(c => c.put(req, copy)).catch(() => {}); } }
function offlineShell() { return new Response(JSON.stringify({ ok: false, error: 'offline' }), { status: 503, headers: { 'Content-Type': 'application/json' } }); }
function netFirst(req) {
  return fetch(req).then(r => { cachePut(req, r); return r; })
    .catch(() => caches.match(req).then(hit => hit || offlineShell()));
}
function staleWhileRevalidate(req) {
  return caches.match(req).then(hit => {
    const net = fetch(req).then(r => { cachePut(req, r); return r; }).catch(() => null);
    return hit || net.then(r => r || offlineShell());
  });
}
if (typeof self !== 'undefined' && typeof self.addEventListener === 'function') {
  self.addEventListener('install', e => e.waitUntil(caches.open(SHELL).then(c => c.addAll(['./'])).then(() => self.skipWaiting())));
  self.addEventListener('activate', e => e.waitUntil((async () => {
    await policyReady;   /* [N123 R317] SW 激活即恢复持久化缓存策略（此前仅页面消息写内存，SW 重启即回 nf） */
    const keys = await caches.keys();
    await Promise.all(keys.filter(k => k !== SHELL && k.indexOf('lsm-shell-') === 0).map(k => caches.delete(k)));
    await self.clients.claim();
  })()));
  self.addEventListener('message', e => {
    const d = e.data || {};
    if (d.type === 'drain') { drain(); return; }
    if (d.type === 'cachepolicy' && (d.policy === 'nf' || d.policy === 'swr')) {
      CACHE_POLICY = normalizeCachePolicy(d.policy);
      policySave(CACHE_POLICY);
      try { if (self.clients && self.clients.claim) self.clients.claim(); } catch {}
    }
  });
  self.addEventListener('fetch', e => {
    const u = e.request.url;
    const isOps = /(?:^|\/)api\/ops(?:\?|$)/.test(u);
    const isAgent = /(?:^|\/)api\/agent(?:\?|$)/.test(u);
    if (e.request.method === 'POST' && (isOps || isAgent)) {
      const target = isAgent ? 'api/agent' : 'api/ops';
      e.respondWith(e.request.clone().text().then(async body => {
        try { const r = await fetch(e.request); if (r.ok) drain(); return r; }
        catch {
          let parsed = {};
          try { parsed = JSON.parse(body || '{}'); } catch {}
          await qAdd({ url: target, body: parsed });
          await broadcastQ();
          return new Response(JSON.stringify({ ok: false, queued: true }), { status: 202, headers: { 'Content-Type': 'application/json' } });
        }
      }));
      return;
    }
    if (u.includes('api/')) { e.respondWith(fetch(e.request).catch(offlineShell)); return; }   /* [S-22] api 响应不落 SW 缓存（共享/丢失手机上的 CacheStorage 泄露服务清单与健康数据） */
    e.respondWith(policyReady.then(() => CACHE_POLICY === 'swr' ? staleWhileRevalidate(e.request) : netFirst(e.request)));
  });
  setInterval(drain, 15000);
}
if (typeof module !== 'undefined' && module.exports) module.exports = { DEFAULT_CACHE_POLICY, normalizeCachePolicy, policyLoad, policySave, POLICY_DB, POLICY_STORE, POLICY_KEY };
