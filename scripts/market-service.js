/** [N59/N63] 插件安装 + 市场查询/镜像巡检领域服务（自 main.js 迁出）：
 *  plugins:install（清单 → 哈希 → ed25519 → TOFU 钉扎 → 依赖解析/lock/缓存）、
 *  plugins:installFromLock（离线缓存全命中即零网络 + 旧 lock 迁移写盘）、
 *  market:list / market:check / market:verifyChain（市场索引/更新检测/透明日志与见证核对）、
 *  [N63 R268] market:mirrorCheck（主索引 vs 镜像 diffIndexes，漂移审计 + webhook + >10 自动隔离 30min）
 *  与 syncWatch（定时巡检 15min，settings.market.watch 开关驱动）。
 *  状态/主进程能力经 deps 注入：getDb()、saveDb()、t()、auditLog()、outboundOk()、sanitizeDeep()、
 *  fetchAny()、fetchBufAny()、marketHeaders()、marketCacheDir()、pluginsDir()、pluginSandbox、refreshPlugins()、
 *  marketOrigins()、isQuarantined()、quarantineOrigin()、sendWebhook()；可选 fetchFn/now/setIntervalFn/clearIntervalFn/watchMs 供单测。
 *  IPC 注册由 registerIpc 承接（main.js P3 迁出）。 */
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const crypto = require('crypto');
const { stableStringify } = require('./canon-lib.js');
const { verifyChain } = require('./trust-lib.js');
const { resolveDeps, satisfies, cmpVers, bestWithin } = require('./dep-lib.js');
const { migrateLock } = require('./lock-migrate.js');
const { packageHashOf } = require('./util-lib.js');
const { diffIndexes } = require('./mirror-watch-lib.js');
const { normalizePluginMeta } = require('./plugin-manifest-lib.js');

/* [C-04] canonical 单源化：签名/验签共用 scripts/canon-lib.js */
function rawPubToKey(rawB64) {
  const raw = Buffer.from(rawB64, 'base64');
  if (raw.length !== 32) return null;
  const spki = Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), raw]);
  return crypto.createPublicKey({ key: spki, format: 'der', type: 'spki' });
}

function createMarketService(deps) {
  const {
    getDb, saveDb, t, auditLog, outboundOk, sanitizeDeep,
    fetchAny, fetchBufAny, marketHeaders, marketCacheDir, pluginsDir,
    pluginSandbox, refreshPlugins,
    marketOrigins = () => [],
    isQuarantined = () => false,
    quarantineOrigin = () => 0,
    quarantineList = () => [],
    clearQuarantine = () => 0,
    sendWebhook = () => {},
    fetchFn = (...a) => fetch(...a),
    setIntervalFn = (fn, ms) => setInterval(fn, ms),
    clearIntervalFn = (id) => clearInterval(id),
    watchMs = 15 * 60 * 1000,
  } = deps;

  async function installPlugin(payload) {                  /* [v7] 市场安装：清单 → 哈希 → ed25519 → TOFU 钉扎 */
    const db = getDb();
    const { url, consent } = payload || {};
    const u = String(url || '').trim();
    if (!/^https?:\/\//i.test(u)) return { ok: false, error: t('pm.errUrl') };
    if (!outboundOk(u)) return { ok: false, error: t('pm.errUrl') };   /* [R309] */
    let man;
    try {
      const r = await fetchFn(u, { signal: AbortSignal.timeout(15000) });
      if (!r.ok) return { ok: false, error: 'HTTP ' + r.status };
      man = await r.json();
    } catch (e2) { return { ok: false, error: String(e2.message || e2) }; }
    const name = man && man.name;
    if (!name || !/^[a-zA-Z0-9_-]{1,40}$/.test(name)) return { ok: false, error: t('pm.errManifest') };
    if (!man.main && !man.probeCmd) return { ok: false, error: t('pm.errManifest') };
    /* [N123 R172/R251/R252] 供应链元数据：缺失放行；出现即严格校验（非法 URL/超长/未知字段拒绝） */
    const metaChk = normalizePluginMeta(man, { outboundOk });
    if (!metaChk.ok) return { ok: false, error: t('pm.errManifest') };
    const metaFields = {};
    if (metaChk.audit) metaFields.audit = metaChk.audit;
    if (metaChk.sbom) metaFields.sbom = metaChk.sbom;
    if (metaChk.provenance) metaFields.provenance = metaChk.provenance;
    const hasMeta = Object.keys(metaFields).length > 0;
    const metaSummary = { audit: metaChk.audit, sbom: metaChk.sbomSummary, provenance: metaChk.provenance };
    /* [v12] 二段式授权：清单声明权限且未确认 → 先回 needsConsent（渲染端确认后带 consent 重调） */
    const perms = Array.isArray(man.permissions) ? man.permissions.filter(x => typeof x === 'string' && /^[a-z_]{1,30}$/.test(x)).slice(0, 10) : [];
    if (perms.length && !consent) return { needsConsent: true, permissions: perms };
    /* 吊销检查（市场配置时） */
    const mkt = String((db.settings.market || {}).url || '').replace(/\/+$/, '');
    if (mkt && man.signature && man.signature.pubkey) {
      try {
        const kr = await fetchFn(mkt + '/keys', { signal: AbortSignal.timeout(6000) });
        if (kr.ok) {
          const keys = await kr.json();
          if ((keys.revoked || []).includes(man.signature.pubkey)) return { ok: false, error: t('pm.revoked') };
        }
      } catch {}
    }
    if (mkt) {
      try {
        const lr = await fetchFn(mkt + '/log', { signal: AbortSignal.timeout(6000) });
        if (lr.ok) {
          const j = await lr.json();
          if (!verifyChain(j.log || [])) return { ok: false, error: t('mk.badChain') };
          /* [S-02] 信任锚强制：市场可达时，签名公钥必须归属该市场透明日志（原仅 auditLog 登记即放行，
             任何人可用自生成密钥签出"验签有效"的插件） */
          const sigPub = (man.signature || {}).pubkey || null;
          const onChain = (j.log || []).some(e => e.name === name && (!sigPub || e.pubkey === sigPub));
          if (!onChain && (j.log || []).length) {
            if (sigPub) return { ok: false, error: t('mk.offChain') };
            auditLog('plugin.offChain', name);   /* 未签名插件不强制（本地手动放置场景），仅登记 */
          }
        }
      } catch {}
    }
    let verified = false, pubB64 = null;
    if (man.signature && man.signature.algo === 'ed25519' && man.signature.pubkey && man.signature.sig) {
      try {
        const key = rawPubToKey(man.signature.pubkey);
        verified = !!(key && crypto.verify(null, Buffer.from(stableStringify(man), 'utf8'), key, Buffer.from(man.signature.sig, 'base64')));
        if (verified) pubB64 = String(man.signature.pubkey);
      } catch {}
      if (!verified) return { ok: false, error: t('pm.errSig') };
    }
    /* [F-10/F-21] 未签名插件显式高危确认：签名可选（用户已批准承诺措辞变更），未签名 = 完整性与
       来源不可验证——首装/安装一律 needsConsent 二段式（渲染端文案注明风险），不再静默放行 */
    if (!pubB64 && !consent) return { needsConsent: true, unsigned: true, permissions: perms };
    const multi = Array.isArray(man.files) && man.files.length;
    if (!multi && (!man.dist || !/^https?:\/\//i.test(String(man.dist.url || '')) || !/^[0-9a-f]{64}$/.test(String(man.dist.sha256 || ''))))
      return { ok: false, error: t('pm.errManifest') };
    const resolveUrl = rel => rel.startsWith('http') ? rel : new URL(rel, u).href;
    let pkgHash, singleBuf = null, singleHash = null;   /* [eslint no-undef 擒获] hash/buf 原为分支内作用域，deps 闭包行（函数级）引用必抛 */
    if (multi) {
      const written = [];
      for (const f of man.files) {
        if (!f || !f.path || !/^[0-9a-f]{64}$/.test(String(f.sha256 || '')) || f.path.includes('..')) return { ok: false, error: t('pm.errManifest') };
        let buf;
        try {
          const fu = resolveUrl(f.url || f.path);
          if (!outboundOk(fu)) return { ok: false, error: t('pm.errUrl') };   /* [R309] */
          const r = await fetchFn(fu, { signal: AbortSignal.timeout(60000) });
          if (!r.ok) return { ok: false, error: 'HTTP ' + r.status };
          const ab = await r.arrayBuffer();
          if (ab.byteLength > 2 * 1024 * 1024) return { ok: false, error: t('pm.errTooLarge') };
          buf = Buffer.from(ab);
        } catch (e2) { return { ok: false, error: String(e2.message || e2) }; }
        if (crypto.createHash('sha256').update(buf).digest('hex') !== f.sha256) return { ok: false, error: t('pm.errHash') };
        written.push({ path: f.path, buf });
      }
      /* [F-05] files 以落盘 buf 实际内容计算（与 man.files 逐个 sha256 校验等值），落盘 manifest 携带
         files 基准——原 manifest 仅 {name,version,main,probeCmd}，rescan 无 files 可比 → 多文件插件
         安装后完整性永不复验（改任意 js 静默通过） */
      const files = written.map(w => ({ path: w.path, sha256: crypto.createHash('sha256').update(w.buf).digest('hex') }));
      pkgHash = packageHashOf(files);
      const pin = db.pluginPins[name];
      if (pin && pin.pub && pubB64 && pin.pub !== pubB64) return { ok: false, error: t('pm.errKeyChange') };
      /* [S-02] 未签名首装（pin.pub=null）后的首次签名升级：公钥锚定从无到有，须用户显式确认 */
      if (pin && !pin.pub && pubB64 && !consent) return { needsConsent: true, keyChange: true, permissions: perms };
      if (pin && !pin.pub && pin.hash && pin.hash !== pkgHash) return { ok: false, error: t('pm.tampered') };
      db.pluginPins[name] = { hash: pkgHash, pub: pubB64 };
      saveDb();
      const dir = path.join(pluginsDir(), name);
      fs.rmSync(dir, { recursive: true, force: true });
      for (const w of written) {
        const dest = path.join(dir, path.normalize(w.path).replace(/^(\.\.[\\/])+/, ''));
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.writeFileSync(dest, w.buf);
      }
      fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({ name, version: man.version || '1.0.0', main: man.main, probeCmd: man.probeCmd, files, ...metaFields }, null, 2));   /* [F-05] */
    } else {
      /* v7 单文件路径：dist.url 下载 → sha256 校验 → pin 兼容 {hash:fileHash, pub}
         [v15.0.1 修复] 补齐下载与 hash 计算（原实现引用未定义的 hash/buf，安装必抛 ReferenceError） */
      let buf = null;
      try { buf = await fetchBufAny(resolveUrl(String(man.dist.url))); } catch {}
      if (!buf) return { ok: false, error: 'HTTP fetch failed: ' + String(man.dist.url) };
      singleBuf = buf;
      singleHash = crypto.createHash('sha256').update(buf).digest('hex');
      if (singleHash !== String(man.dist.sha256)) return { ok: false, error: t('pm.errHash') };
      const pin = db.pluginPins[name];
      if (pin && pin.pub && pubB64 && pin.pub !== pubB64) return { ok: false, error: t('pm.errKeyChange') };
      if (pin && !pin.pub && pubB64 && !consent) return { needsConsent: true, keyChange: true, permissions: perms };   /* [S-02] 未签→签首升确认 */
      if (pin && !pin.pub && pin.hash && pin.hash !== singleHash) return { ok: false, error: t('pm.tampered') };
      db.pluginPins[name] = Object.assign({ hash: singleHash, pub: pubB64 }, hasMeta ? { meta: metaFields } : {});
      saveDb();
      try {
        if (man.main) await fsp.writeFile(path.join(pluginsDir(), name + '.js'), buf);
        else {
          await fsp.mkdir(path.join(pluginsDir(), name), { recursive: true });
          await fsp.writeFile(path.join(pluginsDir(), name, 'manifest.json'),
            JSON.stringify({ name, probeCmd: man.probeCmd, version: man.version || '1.0.0', ...metaFields }, null, 2));
        }
      } catch (e2) { return { ok: false, error: e2.message }; }
    }
    /* ——[v13.1 P7][N112 R312] deps 解析（bestWithin 选版本 + 候选报告）+ lock + market-cache—— */
    const closure = [{ name, version: man.version || '1.0.0', sha256: multi ? pkgHash : singleHash, manifestUrl: u, range: '*' }];
    let depsReport = [];
    if (Array.isArray(man.deps) && man.deps.length) {
      const available = {}, manifestOf = {}, manifestUrlOf = {}, candidateOf = {};
      for (const d of man.deps) {
        try {
          const vr = await fetchAny(`/plugins/${encodeURIComponent(d.name)}/versions`);
          const vers = ((vr || {}).versions || []).map(x => x.version).filter(Boolean);
          if (!vers.length) return { ok: false, error: t('mk.depMissing', { n: d.name }) };
          available[d.name] = vers;
          const range = d.range || '*';
          candidateOf[d.name] = vers.filter(v => satisfies(v, range)).sort(cmpVers).reverse();
          const best = bestWithin(vers, range);
          if (!best) return { ok: false, error: t('mk.depMissing', { n: d.name }) };
          const idx = (vr.versions || []).find(x => x.version === best) || {};
          const depMan = (idx.manifestUrl && outboundOk(idx.manifestUrl)) ? await (await fetchFn(idx.manifestUrl, { headers: marketHeaders(), signal: AbortSignal.timeout(8000) })).json() : null;   /* [R309] */
          if (!depMan || !depMan.dist || !depMan.dist.sha256) return { ok: false, error: t('mk.depMissing', { n: d.name }) };
          available[d.name] = [depMan.version || best];
          manifestOf[d.name] = depMan;
          manifestUrlOf[d.name] = idx.manifestUrl || '';
        } catch { return { ok: false, error: t('mk.depMissing', { n: d.name }) }; }
      }
      const plan = resolveDeps(available, man.deps, nm2 => (manifestOf[nm2] && manifestOf[nm2].deps) || []);
      if (!plan.ok) return { ok: false, error: plan.error };
      depsReport = (plan.report || []).map(x => Object.assign({}, x, {
        candidates: candidateOf[x.name] && candidateOf[x.name].length ? candidateOf[x.name] : x.candidates,
      }));
      for (const item of plan.plan) {
        if (!/^[a-zA-Z0-9_-]{1,40}$/.test(String(item.name || ''))) return { ok: false, error: t('pm.errManifest') };   /* [S-17] 依赖名白名单，防路径穿越 */
        const dm = manifestOf[item.name];
        const buf2 = await fetchBufAny(dm.dist && dm.dist.url);
        if (!buf2 || crypto.createHash('sha256').update(buf2).digest('hex') !== dm.dist.sha256) return { ok: false, error: t('pm.errHash') + ' (dep ' + item.name + ')' };
        await fsp.writeFile(path.join(pluginsDir(), `${item.name}.js`), buf2);
        db.pluginPins[item.name] = { hash: dm.dist.sha256, pub: (dm.signature || {}).pubkey || null, perms: [] };
        fs.mkdirSync(marketCacheDir(), { recursive: true });
        fs.writeFileSync(path.join(marketCacheDir(), `${item.name}-${item.version}.js`), buf2);
        const rep = depsReport.find(x => x.name === item.name);
        const range = rep && rep.ranges && rep.ranges.length ? rep.ranges.join(' ') : '*';
        closure.push({ name: item.name, version: item.version, sha256: dm.dist.sha256, manifestUrl: manifestUrlOf[item.name] || (dm.dist && dm.dist.url) || '', range });
      }
      saveDb();
    }
    /* ——lock 与缓存（lock 即依赖闭包快照；[v15 P6] 写盘即 schema:2）—— */
    fs.mkdirSync(marketCacheDir(), { recursive: true });
    if (!multi && singleBuf) fs.writeFileSync(path.join(marketCacheDir(), `${name}-${man.version || '1.0.0'}.js`), singleBuf);
    await fsp.writeFile(path.join(pluginsDir(), `${name}-lock.json`), JSON.stringify({ schema: 2, ts: Date.now(), entries: closure }, null, 2));
    pluginSandbox.kill();
    refreshPlugins();
    auditLog('plugin.install', `${name}${verified ? ' (signed)' : ' (unsigned)'}${multi ? ' multi' : ''}${closure.length > 1 ? ` deps=${closure.length - 1}` : ''}`);
    if (man.deprecated) auditLog('plugin.deprecated', name);   /* 非阻断：仅登记 */
    return { ok: true, name, signed: verified, unsigned: !man.signature, deprecated: man.deprecated || null, ...(hasMeta ? { meta: metaSummary } : {}), ...(depsReport.length ? { depsReport } : {}) };
  }

  async function installFromLock(pRaw) {                   /* 离线安装：缓存全命中即零网络 */
    const name = String((sanitizeDeep(pRaw) || {}).name || '');
    if (!/^[a-zA-Z0-9_-]{1,40}$/.test(name)) return { ok: false, error: t('pm.errManifest') };
    const lockPath = path.join(pluginsDir(), `${name}-lock.json`);
    let lock;
    try { lock = JSON.parse(fs.readFileSync(lockPath, 'utf8')); } catch { return { ok: false, error: 'no lock' }; }
    /* [v15 P6][D7] 读锁即迁移写盘（range 补默认 + schema:2；幂等） */
    const mig = migrateLock(lock);
    if (mig.changed) { lock = mig.lock; await fsp.writeFile(lockPath, JSON.stringify(mig.lock, null, 2)); auditLog('plugin.lockMigrated', name); }
    const miss = [];
    const bufs = {};
    for (const en of lock.entries || []) {
      let cached = null;
      try { cached = fs.readFileSync(path.join(marketCacheDir(), `${en.name}-${en.version}.js`)); } catch {}
      if (!cached || crypto.createHash('sha256').update(cached).digest('hex') !== en.sha256) miss.push(en.name);
      else bufs[en.name] = cached;
    }
    if (miss.length) return { ok: false, error: t('mk.offlineMiss', { list: miss.join('、') }) };
    for (const en of lock.entries) await fsp.writeFile(path.join(pluginsDir(), `${en.name}.js`), bufs[en.name]);
    pluginSandbox.kill();
    refreshPlugins();
    auditLog('plugin.installOffline', name);
    return { ok: true, entries: (lock.entries || []).length };
  }

  async function marketList() {
    const db = getDb();
    const u = String((db.settings.market || {}).url || '').replace(/\/+$/, '');
    if (!u) return { ok: false, error: t('mk.errUrl') };
    if (!outboundOk(u)) return { ok: false, error: t('err.marketUrlDenied') };   /* [R309] */
    try {
      const r = await fetchFn(u + '/plugins', { signal: AbortSignal.timeout(8000) });
      if (!r.ok) return { ok: false, error: 'HTTP ' + r.status };
      const index = await r.json();
      let revoked = [];
      try { const kr = await fetchFn(u + '/keys', { signal: AbortSignal.timeout(5000) }); if (kr.ok) revoked = (await kr.json()).revoked || []; } catch {}
      return { ok: true, index, revoked };
    } catch (e) { return { ok: false, error: String(e.message || e) }; }
  }

  async function marketCheck() {                           /* 【D9】主进程真实汇总 */
    const db = getDb();
    const u = String((db.settings.market || {}).url || '').replace(/\/+$/, '');
    if (!u) return { ok: false, error: t('mk.errUrl') };
    if (!outboundOk(u)) return { ok: false, error: t('err.marketUrlDenied') };   /* [R309] */
    const pins = Object.entries(db.pluginPins || {}).filter(([, pin]) => pin && pin.hash);
    if (!pins.length) return { ok: true, updates: [], failed: [], unreachable: false };
    const updates = [], failed = [];
    let reachable = false;
    await Promise.all(pins.map(async ([name]) => {
      try {
        const r = await fetchFn(`${u}/plugins/${encodeURIComponent(name)}/latest?h=${db.pluginPins[name].hash}`, { signal: AbortSignal.timeout(8000) });
        if (!r.ok) { if (r.status === 404) return; failed.push(name); return; }
        reachable = true;
        const j = await r.json();
        if (j.update) updates.push({ name, latest: j.latest, manifestUrl: j.manifestUrl });
      } catch { failed.push(name); }
    }));
    const unreachable = !reachable && failed.length === pins.length;
    return { ok: true, updates, failed, unreachable };
  }

  async function marketVerifyChain() {                     /* 升级：见证交叉核对 */
    const db = getDb();
    const u = String((db.settings.market || {}).url || '').replace(/\/+$/, '');
    if (!u) return { ok: false, error: t('mk.errUrl') };
    if (!outboundOk(u)) return { ok: false, error: t('err.marketUrlDenied') };   /* [R309] */
    const w = String((db.settings.market || {}).witness || '').replace(/\/+$/, '');
    try {
      const r = await fetchFn(u + '/log', { signal: AbortSignal.timeout(8000) });
      if (!r.ok) return { ok: false, error: 'HTTP ' + r.status };
      const j = await r.json();
      const valid = !!verifyChain(j.log || []);
      let witnessOk = null;
      if (w && valid && (j.log || []).length) {
        try {
          const wr = await fetchFn(w + '/witness/' + encodeURIComponent(u), { signal: AbortSignal.timeout(6000) });
          if (wr.ok) {
            const wj = await wr.json();
            const head = (j.log || [])[j.log.length - 1];
            witnessOk = wj.head === head.hash;       /* 见证头与市场链头一致 */
          } else witnessOk = false;
        } catch { witnessOk = false; }
      }
      return { ok: true, valid, witnessOk, length: (j.log || []).length };
    } catch (e) { return { ok: false, error: String(e.message || e) }; }
  }

  async function selfcheckAgainstChain(base) {              /* [N63 R267] 单源：索引 latest 对比透明日志链 */
    let index, log;
    try {
      const r = await fetchFn(base + '/plugins', { signal: AbortSignal.timeout(8000) });
      if (!r.ok) return { ok: false, error: 'HTTP ' + r.status };
      index = await r.json();
      const lr = await fetchFn(base + '/log', { signal: AbortSignal.timeout(8000) });
      if (!lr.ok) return { ok: false, error: 'HTTP ' + lr.status };
      log = (await lr.json()).log || [];
    } catch (e) { return { ok: false, error: String(e.message || e) }; }
    const valid = verifyChain(log);
    const chainBy = {};
    for (const e of log) if (e && e.name && e.name !== '__rotate__') chainBy[e.name] = e;
    const bp = (index && index.plugins) || {};
    const drift = [];
    for (const n of Object.keys(bp)) {
      const latest = (bp[n] || {}).latest || {};
      const ce = chainBy[n];
      if (!ce || ce.sha256 !== latest.distSha256 || (latest.version != null && ce.version !== latest.version))
        drift.push({ plugin: n, base: latest.distSha256 || null, there: ce ? ce.sha256 : null });
    }
    for (const n of Object.keys(chainBy)) if (!bp[n]) drift.push({ plugin: n, extra: true, base: null, there: chainBy[n].sha256 || null });
    if (drift.length > 0) {
      auditLog('market.mirrorDrift', `${base} selfcheck (${drift.length}): ${drift.slice(0, 20).map(x => x.plugin).join(',')}`);
      try { sendWebhook('market.mirrorDrift', null, t('mk.driftAlert', { n: drift.length })); } catch {}
    }
    return { ok: true, selfcheck: true, base, valid, drifted: drift.length, drift, mirrors: [], newlyQuarantined: [],
      quarantine: typeof quarantineList === 'function' ? quarantineList() : [] };
  }

  async function marketMirrorCheck() {                    /* [N63 R268/R280/R267] 多源 diffIndexes → 审计/webhook/隔离；单源自检 */
    const all = (typeof marketOrigins === 'function' ? marketOrigins() : [])
      .map(u => String(u || '').replace(/\/+$/, '')).filter(u => u && outboundOk(u));
    if (!all.length) return { ok: false, error: t('mk.errUrl') };
    if (all.length < 2) return selfcheckAgainstChain(all[0]);
    const active = all.filter(u => !isQuarantined(u));
    const base = active[0] || all[0];
    let baseIndex;
    try {
      const r = await fetchFn(base + '/plugins', { signal: AbortSignal.timeout(8000) });
      if (!r.ok) return { ok: false, error: 'HTTP ' + r.status };
      baseIndex = await r.json();
    } catch (e) { return { ok: false, error: String(e.message || e) }; }
    const mirrors = [], newlyQuarantined = [];
    let total = 0;
    for (const url of all.slice(1)) {
      if (isQuarantined(url)) { mirrors.push({ url, ok: false, skipped: true, quarantined: true, drifted: 0, drift: [] }); continue; }
      try {
        const r = await fetchFn(url + '/plugins', { signal: AbortSignal.timeout(8000) });
        if (!r.ok) { mirrors.push({ url, ok: false, error: 'HTTP ' + r.status, drifted: 0, drift: [] }); continue; }
        const idx = await r.json();
        const drift = diffIndexes(baseIndex, idx);
        total += drift.length;
        let quarantined = false;
        if (drift.length > 0) {
          auditLog('market.mirrorDrift', `${url} (${drift.length}): ${drift.slice(0, 20).map(x => x.plugin).join(',')}`);
          if (drift.length > 10) {
            quarantineOrigin(url);
            newlyQuarantined.push(url);
            quarantined = true;
            auditLog('market.mirrorQuarantine', url);
          }
        }
        mirrors.push({ url, ok: true, drifted: drift.length, drift, quarantined });
      } catch (e) { mirrors.push({ url, ok: false, error: String(e.message || e), drifted: 0, drift: [] }); }
    }
    if (total > 0) {
      try { sendWebhook('market.mirrorDrift', null, t('mk.driftAlert', { n: total })); } catch {}
    }
    return { ok: true, selfcheck: false, base, drifted: total, mirrors, newlyQuarantined,
      quarantine: typeof quarantineList === 'function' ? quarantineList() : [] };
  }

  function marketQuarantine(p) {                         /* [N63 R293] 查询 / 解除隔离（clear=origin|true） */
    let cleared = 0;
    const clear = p && typeof p === 'object' ? p.clear : undefined;
    if (clear) {
      cleared = clearQuarantine(clear);
      if (cleared) auditLog('market.quarantineCleared', String(clear === true ? '*' : clear));
    }
    return { ok: true, cleared, list: typeof quarantineList === 'function' ? quarantineList() : [] };
  }

  let watchTimer = null, watchBusy = false;
  function stopWatchTimer() {
    if (watchTimer != null) { try { clearIntervalFn(watchTimer); } catch {} watchTimer = null; }
  }
  function syncWatch() {                                 /* [N63 R268/R280] 15min 定时巡检，开关 market.watch 驱动 */
    const db = getDb();
    const enabled = !!(((db.settings || {}).market || {}).watch);
    if (!enabled) { stopWatchTimer(); return { ok: true, watching: false }; }
    if (watchTimer == null) {
      watchTimer = setIntervalFn(() => {
        const cur = getDb();
        if (!(((cur.settings || {}).market || {}).watch)) { stopWatchTimer(); return; }
        if (watchBusy) return;
        watchBusy = true;
        Promise.resolve().then(() => marketMirrorCheck()).catch(() => {}).finally(() => { watchBusy = false; });
      }, watchMs);
      if (watchTimer && typeof watchTimer.unref === 'function') watchTimer.unref();
    }
    return { ok: true, watching: true };
  }

  function registerIpc(ipcHandle) {
    ipcHandle('plugins:install', (e, p) => installPlugin(p));
    ipcHandle('plugins:installFromLock', (e, pRaw) => installFromLock(pRaw));
    ipcHandle('market:list', () => marketList());
    ipcHandle('market:check', () => marketCheck());
    ipcHandle('market:verifyChain', () => marketVerifyChain());
    ipcHandle('market:mirrorCheck', () => marketMirrorCheck());
    ipcHandle('market:quarantine', (e, p) => marketQuarantine(p));
  }

  return { installPlugin, installFromLock, marketList, marketCheck, marketVerifyChain, marketMirrorCheck, marketQuarantine, syncWatch, rawPubToKey, registerIpc };
}

module.exports = { createMarketService, rawPubToKey };
