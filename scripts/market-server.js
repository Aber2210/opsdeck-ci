#!/usr/bin/env node
/** [v8] 插件市场服务端示例：目录/发布/最新版本比较/静态托管。零依赖。
 *  用法：PORT=9311 ROOT=./market-store MARKET_TOKEN=xxx node scripts/market-server.js
 *  发布：POST /publish {token, manifest, distBase64}——服务端校验 sha256 并改写 dist.url 为托管地址 */
const http = require('http'), fs = require('fs'), path = require('path'), crypto = require('crypto'), os = require('os');
const PORT = +process.env.PORT || 9311;
const ROOT = path.resolve(process.env.ROOT || './market-store');
const TOKEN = process.env.MARKET_TOKEN;
if (!TOKEN) { console.error('[market] MARKET_TOKEN env var is required'); process.exit(1); }
fs.mkdirSync(path.join(ROOT, 'store'), { recursive: true });
const IDX = path.join(ROOT, 'index.json');
let index = (() => { try { return JSON.parse(fs.readFileSync(IDX, 'utf8')); } catch { return { plugins: {} }; } })();
const { appendEntry, verifyChain } = require('./trust-lib.js');
const { namespaceOf } = require('./market-owners-lib.js');
const { normalizePluginMeta } = require('./plugin-manifest-lib.js');
let chain = (() => { try { return JSON.parse(fs.readFileSync(path.join(ROOT, 'log.json'), 'utf8')); } catch { return []; } })();
const WITNESS = process.env.MARKET_WITNESS || '';    /* 见证节点 URL（可选） */
let keys = (() => { try { return JSON.parse(fs.readFileSync(path.join(ROOT, 'keys.json'), 'utf8')); } catch { return { revoked: [] }; } })();
let stats = (() => { try { return JSON.parse(fs.readFileSync(path.join(ROOT, 'stats.json'), 'utf8')); } catch { return {}; } })();
let rateWindow = (() => { try { return JSON.parse(fs.readFileSync(path.join(ROOT, 'rate-window.json'), 'utf8')); } catch { return {}; } })();   /* [Q-02] 移至模块顶层（原在请求回调内：TDZ 引用崩进程 + 每请求重建窗口限流失效） */
/* [N26] 评分 IP 限流（1h/60 次）：原仅按客户端自报 device 24h 冷却，可换 device 绕过与刷量。
   计数持久化到 rate-hits.json（原子写），重启不重置窗口；仅存 IP+时间+次数，超过 1h 自动失效清理 */
const RATE_HITS_FILE = path.join(ROOT, 'rate-hits.json');
const rateHits = (() => {
  const m = new Map();
  try {
    const o = JSON.parse(fs.readFileSync(RATE_HITS_FILE, 'utf8')) || {};
    const nowTs = Date.now();
    for (const [ip, v] of Object.entries(o)) if (v && nowTs - +v.ts <= 3600000 && +v.n > 0) m.set(ip, { ts: +v.ts, n: +v.n });
  } catch {}
  return m;
})();
/* [S-19] 常时比较（长度先行，长度差即时拒绝不构成时序侧信道） */
/* [RI-9] 令牌比较摘要化：长度前置比较泄漏令牌长度——sha256 后定长 32B，timingSafeEqual 不再依赖长度相等 */
const tokenOk = s => typeof s === 'string' && crypto.timingSafeEqual(
  crypto.createHash('sha256').update(s).digest(),
  crypto.createHash('sha256').update(TOKEN ?? '').digest());
let ratings = (() => { try { return JSON.parse(fs.readFileSync(path.join(ROOT, 'ratings.json'), 'utf8')); } catch { return {}; } })();
/* [F-16] 原子写（tmp+rename）：透明日志 log.json 是市场信任根，中断/并发写损坏即信任链断裂；
   [SYS-P2-2] keys/stats/ratings/index/owners/quota 同为状态/信任面，一并收编 */
const atomicWrite = (f, data) => { const tmp = f + '.tmp-' + process.pid + '-' + Date.now(); try { fs.writeFileSync(tmp, data); fs.renameSync(tmp, f); } catch (e) { try { fs.unlinkSync(tmp); } catch {} throw e; } };
const saveMeta = () => { atomicWrite(path.join(ROOT, 'keys.json'), JSON.stringify(keys)); atomicWrite(path.join(ROOT, 'stats.json'), JSON.stringify(stats)); atomicWrite(path.join(ROOT, 'ratings.json'), JSON.stringify(ratings)); };
const saveRateHits = () => { try { atomicWrite(RATE_HITS_FILE, JSON.stringify(Object.fromEntries(rateHits))); } catch (e) { console.warn('[market] rate-hits 写入失败：', e.message); } };
const save = () => atomicWrite(IDX, JSON.stringify(index, null, 2));
/* [R3-A-04] 属性键安全：字符白名单之外还须排除保留键（'__proto__' 恰好匹配 [a-zA-Z0-9_-]，仅白名单不够） */
const RESERVED_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const safeKey = k => typeof k === 'string' && /^[a-zA-Z0-9_-]{1,40}$/.test(k) && !RESERVED_KEYS.has(k);
const abs = u => `http://${os.hostname()}:${PORT}${u}`;
http.createServer((req, res) => {
  /* 移除通配 ACAO：桌面端为 Node fetch 无需 CORS；避免任意网页跨源读取本机市场数据 */
  const json = (c, o) => { res.writeHead(c, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(o)); };
  let m;   /* [eslint no-undef 擒获] 路由正则捕获（原为隐式全局，strict 下必崩） */
  const u = req.url.split('?')[0];
  if (req.method === 'GET' && (u === '/plugins' || u === '/plugins/')) {
    for (const [n, p] of Object.entries(index.plugins)) { p.stats = { downloads: (stats[n] || {}).downloads || 0 };
      const rs = Object.values(ratings[n] || {}); p.rating = rs.length ? { avg: (rs.reduce((a, b) => a + b, 0) / rs.length).toFixed(1), n: rs.length } : null; }
    return json(200, index);
  }
  if ((m = /^\/plugins\/([^\/]+)\/lsm-plugin\.json$/.exec(u)) && req.method === 'GET') {
    const p = index.plugins[decodeURIComponent(m[1])];
    if (!p) return json(404, { ok: false });
    res.writeHead(302, { Location: p.latest.manifestUrl });
    return res.end();
  }
  if ((m = /^\/plugins\/([^\/]+)\/versions$/.exec(u)) && req.method === 'GET') {   /* [v13.1] 依赖求解版本源 */
    const p = index.plugins[decodeURIComponent(m[1])];
    if (!p) return json(404, { ok: false });
    return json(200, { ok: true, versions: p.versions || [] });
  }
  if (u === '/whoami' && req.method === 'GET') {                                     /* [v14.2] owners UI 的 admin 判定 */
    const tk = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
    return json(200, { ok: true, admin: tokenOk(tk), namespace: namespaceOf(tk) });
  }
  if (u === '/owners' && req.method === 'POST') {                                    /* [v14.2][R307] registry owners 管理 */
    let b = '';
    req.on('data', d => { b += d; if (b.length > 1e5) req.destroy(); });
    req.on('end', () => {
      let j;
      try { j = JSON.parse(b); } catch { return json(400, { ok: false }); }
      const tk = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
      if (!tokenOk(tk)) return json(403, { ok: false, error: 'admin token required' });   /* [O-6] 与同文件 tokenOk 统一（原为非常时比较，时序侧信道） */
      const ns = String((j || {}).namespace || '');
      if (!/^[a-z0-9][a-z0-9/_-]{0,40}$/i.test(ns) || ns.startsWith('personal/')) return json(400, { ok: false, error: 'bad namespace' });
      const ownersFile = path.join(ROOT, 'owners.json');
      let owners = (() => { try { return JSON.parse(fs.readFileSync(ownersFile, 'utf8')); } catch { return {}; } })();
      owners[ns] = owners[ns] || [];
      const rm = new Set(((j || {}).remove || []).map(String));
      owners[ns] = owners[ns].filter(x => !rm.has(x));
      for (const a of ((j || {}).add || []).map(String)) if (a && !owners[ns].includes(a)) owners[ns].push(a);
      const quotaFile = path.join(ROOT, 'quota.json');
      let quota = (() => { try { return JSON.parse(fs.readFileSync(quotaFile, 'utf8')); } catch { return {}; } })();
      if ((j || {}).quota && +j.quota.plugins > 0 && +j.quota.mb > 0) quota[ns] = { plugins: +j.quota.plugins, mb: +j.quota.mb };
      atomicWrite(ownersFile, JSON.stringify(owners, null, 2));   /* [SYS-P2-2] 信任链 owners 原子写 */
      atomicWrite(quotaFile, JSON.stringify(quota, null, 2));
      return json(200, { ok: true, namespace: ns, owners: owners[ns], quota: quota[ns] || null });
    });
    return;
  }
  if ((m = /^\/plugins\/([^\/]+)\/latest$/.exec(u)) && req.method === 'GET') {
    const p = index.plugins[decodeURIComponent(m[1])];
    if (!p) return json(404, { ok: false });
    const h = new URL(req.url, 'http://x').searchParams.get('h') || '';
    return json(200, { ok: true, name: m[1], latest: p.latest.version, manifestUrl: p.latest.manifestUrl, update: !!h && h !== p.latest.distSha256 });
  }
  if ((m = /^\/store\/(.+)$/.exec(u)) && req.method === 'GET') {
    /* [S-06] 路径穿越修复：拒绝 .. 段 + 分隔符感知前缀校验 */
    const storeDir = path.join(ROOT, 'store');
    const f = path.resolve(storeDir, decodeURIComponent(m[1]));
    if (f !== storeDir && (!f.startsWith(storeDir + path.sep) || !fs.existsSync(f) || !fs.statSync(f).isFile())) return json(404, { ok: false });
    res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
    return fs.createReadStream(f).pipe(res);
  }
  if (u === '/keys' && req.method === 'GET') {
    const all = [...new Set(chain.map(e => e.pubkey).filter(Boolean))];
    return json(200, { all, revoked: keys.revoked || [] });
  }
  if (u === '/rotate' && req.method === 'POST') {          /* 密钥轮换登记（MARKET_TOKEN） */
    let b = ''; req.on('data', d => { b += d; if (b.length > 1e5) req.destroy(); }); req.on('end', () => {
      try { const j = JSON.parse(b);
        if (!tokenOk(j.token)) return json(403, { ok: false });
        const from = String(j.from || ''), to = String(j.to || '');
        if (from.length < 8 || to.length < 8) return json(400, { ok: false, error: 'bad keys' });
        appendEntry(chain, { ts: Date.now(), name: '__rotate__', version: '', pubkey: to, sha256: `${from}>${to}`, rotate: { from, to } });
        atomicWrite(path.join(ROOT, 'log.json'), JSON.stringify(chain));   /* [F-16] */
        console.log('[market] rotate', from.slice(0, 8), '→', to.slice(0, 8));
        return json(200, { ok: true });
      } catch { return json(400, { ok: false }); } }); return;
  }
  if (u === '/log' && req.method === 'GET') return json(200, { ok: true, log: chain, valid: verifyChain(chain) });
  if (u === '/revoked' && req.method === 'POST') {          /* 管理操作：MARKET_TOKEN */
    let b = ''; req.on('data', d => { b += d; if (b.length > 1e5) req.destroy(); }); req.on('end', () => {
      try { const j = JSON.parse(b); if (!tokenOk(j.token)) return json(403, { ok: false });
        keys.revoked = [...new Set([...(keys.revoked || []), String(j.pubkey || '')])]; saveMeta();
        console.log('[market] revoked', String(j.pubkey).slice(0, 12)); return json(200, { ok: true });
      } catch { return json(400, { ok: false }); } }); return;
  }
  if ((m = /^\/plugins\/([^\/]+)\/track$/.exec(u)) && req.method === 'GET') {
    const n = decodeURIComponent(m[1]);
    /* [R3-A-04] name 白名单 + 保留键排除：未校验的 n 直接作属性键，__proto__ 可经 GET 触发原型污染 */
    if (!safeKey(n)) return json(400, { ok: false, error: 'invalid name' });
    stats[n] = stats[n] || { downloads: 0 }; stats[n].downloads++; saveMeta();
    return json(200, { ok: true, downloads: stats[n].downloads });
  }
  if (u === '/rate' && req.method === 'POST') {
    let b = ''; req.on('data', d => { b += d; if (b.length > 1e5) req.destroy(); }); req.on('end', () => {
      try { const j = JSON.parse(b);
        /* [R3-A-04] name/device 白名单 + 保留键排除：二者均作 ratings/rateWindow 属性键，未校验时 __proto__ 污染
           Object.prototype（任意网页可以 text/plain 简单请求跨源触发） */
        if (!safeKey(j.name) || ![1,2,3,4,5].includes(j.stars) || !safeKey(j.device)) return json(400, { ok: false });
        const ip = String((req.socket && req.socket.remoteAddress) || 'unknown');
        const nowTs = Date.now();
        let rl = rateHits.get(ip);
        if (!rl || nowTs - rl.ts > 3600000) { rl = { ts: nowTs, n: 0 }; rateHits.set(ip, rl); }
        if (rl.n >= 60) return json(429, { ok: false, error: 'rate limited' });
        rl.n++;
        if (rateHits.size > 5000) for (const [k, v] of rateHits) if (nowTs - v.ts > 3600000) rateHits.delete(k);
        saveRateHits();
        ratings[j.name] = ratings[j.name] || {};
        const prev = rateWindow[j.name] || {};
        const dv = String(j.device).slice(0, 40);
        if (prev[dv] && Date.now() - prev[dv] < 86400000) return json(429, { ok: false, error: 'cooldown' });
        prev[dv] = Date.now(); rateWindow[j.name] = prev;
        ratings[j.name][dv] = j.stars; saveMeta();
        return json(200, { ok: true });
      } catch { return json(400, { ok: false }); } }); return;
  }
  if (req.method === 'POST' && u === '/publish') {
    let b = '';
    req.on('data', d => { b += d; if (b.length > 4e6) req.destroy(); });
    req.on('end', () => {
      let j;
      try { j = JSON.parse(b); } catch { return json(400, { ok: false }); }
      if (!j || !tokenOk(j.token)) return json(403, { ok: false, error: 'bad market token' });
      const man = j.manifest || {};
      const name = man.name;
      if (!safeKey(name) || !man.dist || !/^[0-9a-f]{64}$/.test(String(man.dist.sha256 || '')))
        return json(400, { ok: false, error: 'invalid manifest' });
      const metaChk = normalizePluginMeta(man);
      if (!metaChk.ok) return json(400, { ok: false, error: 'invalid manifest meta: ' + metaChk.errors[0] });
      const metaFields = {};
      if (metaChk.audit) metaFields.audit = metaChk.audit;
      if (metaChk.sbom) metaFields.sbom = metaChk.sbom;
      if (metaChk.provenance) metaFields.provenance = metaChk.provenance;
      const hasMeta = Object.keys(metaFields).length > 0;
      const metaSummary = { audit: metaChk.audit, sbom: metaChk.sbomSummary, provenance: metaChk.provenance };
      const buf = Buffer.from(String(j.distBase64 || ''), 'base64');
      if (crypto.createHash('sha256').update(buf).digest('hex') !== man.dist.sha256) return json(400, { ok: false, error: 'sha256 mismatch' });
      const v = String(man.version || '1.0.0');
  if (!/^\d+(\.\d+){0,2}$/.test(v)) return json(400, { ok: false, error: 'invalid version' });;
      const dir = path.join(ROOT, 'store', name, v);
      fs.mkdirSync(dir, { recursive: true });
      /* [S-06] man.main 任意值曾可直写任意路径（../ 穿越覆盖服务端文件 → RCE）；basename + 白名单 + resolve 复核 */
      const fname = path.basename(String(man.main || `${name}.js`));
      if (!/^[a-zA-Z0-9._-]{1,64}$/.test(fname) || fname.includes('..')) return json(400, { ok: false, error: 'invalid main' });
      const dest = path.resolve(dir, fname);
      if (!dest.startsWith(dir + path.sep)) return json(400, { ok: false, error: 'invalid main' });
      fs.writeFileSync(dest, buf);
      const hosted = Object.assign({}, man, metaFields, { dist: Object.assign({}, man.dist, { url: abs(`/store/${name}/${v}/${encodeURIComponent(fname)}`) }) });
      fs.writeFileSync(path.join(dir, 'lsm-plugin.json'), JSON.stringify(hosted, null, 2));
      index.plugins[name] = index.plugins[name] || { title: man.description || name, versions: [] };
      index.plugins[name].versions = (index.plugins[name].versions || []).filter(x => x.version !== v);
      index.plugins[name].versions.push({ version: v, manifestUrl: abs(`/store/${name}/${v}/lsm-plugin.json`) });
      index.plugins[name].latest = { version: v, manifestUrl: abs(`/store/${name}/${v}/lsm-plugin.json`), distSha256: man.dist.sha256,
        pubkey: man.signature && man.signature.pubkey ? man.signature.pubkey : null, ...(hasMeta ? { meta: metaSummary } : {}) };
      appendEntry(chain, { ts: Date.now(), name, version: v, pubkey: (man.signature || {}).pubkey || null, sha256: man.dist.sha256 });
      atomicWrite(path.join(ROOT, 'log.json'), JSON.stringify(chain));   /* [F-16] */
      save();   /* [eslint warning 分诊] save 原从未被调用——发布后 index.json 不落盘，服务重启丢全部插件注册 */
    if (WITNESS) { (async () => { try { await fetch(WITNESS.replace(/\/+$/, '') + '/witness', { method: 'POST',
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ market: abs('/'), head: chain[chain.length - 1].hash, ts: Date.now() }),
      signal: AbortSignal.timeout(6000) }); } catch (e) { console.warn('[market] witness 提交失败：', e.message); } })(); }
      return json(200, { ok: true, manifestUrl: index.plugins[name].latest.manifestUrl });
    });
    return;
  }
  json(404, { ok: false });
}).listen(PORT, '127.0.0.1', () => console.log(`[market-server] http://localhost:${PORT}  token=${TOKEN === 'dev-token' ? 'dev-token（默认，请改）' : '***'}`));
