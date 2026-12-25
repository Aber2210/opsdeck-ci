/** [N59] 插件安装/市场查询领域服务单测：scripts/market-service.js */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { createMarketService } = require('../../scripts/market-service.js');
const { appendEntry } = require('../../scripts/trust-lib.js');
const { stableStringify } = require('../../scripts/canon-lib.js');

function resp(obj, buf) {
  return {
    ok: true, status: 200,
    json: async () => obj,
    arrayBuffer: async () => { const b = buf || Buffer.from(''); return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength); },
  };
}
function mk(overrides = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-marketsvc-'));
  const db = { settings: { market: { url: 'http://market.test' } }, pluginPins: {} };
  const logs = [];
  let saves = 0, kills = 0, refreshes = 0;
  const dirs = { plugins: path.join(tmp, 'plugins'), cache: path.join(tmp, 'cache') };
  fs.mkdirSync(dirs.plugins, { recursive: true });
  fs.mkdirSync(dirs.cache, { recursive: true });
  const svc = createMarketService(Object.assign({
    getDb: () => db,
    saveDb: () => { saves++; },
    t: (k, p) => k + (p ? ':' + JSON.stringify(p) : ''),
    auditLog: (a, d) => logs.push([a, d]),
    outboundOk: u => /^https?:\/\//i.test(String(u)),
    sanitizeDeep: v => JSON.parse(JSON.stringify(v ?? null)),
    fetchAny: async () => ({}),
    fetchBufAny: async () => null,
    marketHeaders: () => ({}),
    marketCacheDir: () => dirs.cache,
    pluginsDir: () => dirs.plugins,
    pluginSandbox: { kill: () => { kills++; } },
    refreshPlugins: () => { refreshes++; },
  }, overrides));
  return {
    svc, db, dirs, logs,
    saves: () => saves, kills: () => kills, refreshes: () => refreshes,
    cleanup: () => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {} },
  };
}
function signManifest(man, privKey) {
  const pubRaw = crypto.createPublicKey(privKey).export({ format: 'der', type: 'spki' }).subarray(-32);
  man.signature = {
    algo: 'ed25519',
    pubkey: pubRaw.toString('base64'),
    sig: crypto.sign(null, Buffer.from(stableStringify(man), 'utf8'), privKey).toString('base64'),
  };
  return man;
}

test('registerIpc：7 个插件安装/市场通道注册且可驱动', async () => {
  const h = mk();
  try {
    const handlers = {};
    h.svc.registerIpc((ch, fn) => { handlers[ch] = fn; });
    assert.deepEqual(Object.keys(handlers).sort(), ['market:check', 'market:list', 'market:mirrorCheck', 'market:quarantine', 'market:verifyChain', 'plugins:install', 'plugins:installFromLock']);
    const r = await handlers['plugins:install'](null, { url: 'ftp://bad' });
    assert.equal(r.ok, false);
    assert.equal(r.error, 'pm.errUrl');
  } finally { h.cleanup(); }
});

test('installPlugin：URL/清单校验、权限与未签名二段式确认、签名安装落盘/钉扎/lock/缓存/审计', async () => {
  const { privateKey } = crypto.generateKeyPairSync('ed25519');
  // 基础校验：坏 URL / 404 / 非法清单
  const h2 = mk({ fetchFn: async () => ({ ok: false, status: 404 }) });
  try {
    h2.db.settings.market = {};
    assert.equal((await h2.svc.installPlugin({ url: 'file:///x' })).error, 'pm.errUrl');
    assert.equal((await h2.svc.installPlugin()).error, 'pm.errUrl');
    const r404 = await h2.svc.installPlugin({ url: 'http://m.test/p.json' });
    assert.equal(r404.ok, false);
    assert.equal(r404.error, 'HTTP 404');
  } finally { h2.cleanup(); }
  const hBad = mk({ fetchFn: async () => resp({ name: 'bad name!', main: 'x' }) });
  try {
    hBad.db.settings.market = {};
    assert.equal((await hBad.svc.installPlugin({ url: 'http://m.test/p.json' })).error, 'pm.errManifest');
  } finally { hBad.cleanup(); }
  // 未签名多文件：先 needsConsent（带 permissions），consent 后安装
  const fileBuf = Buffer.from('console.log(1)');
  const fileHash = crypto.createHash('sha256').update(fileBuf).digest('hex');
  const manUnsigned = { name: 'multi', version: '2.0.0', main: 'index.js', permissions: ['net', 'bad perm'], files: [{ path: 'index.js', sha256: fileHash, url: 'http://m.test/index.js' }] };
  const h3 = mk({
    outboundOk: u => !String(u).includes('denied'),
    fetchFn: async (u) => {
      if (String(u).endsWith('manifest.json')) return resp(manUnsigned);
      if (String(u).endsWith('index.js')) return resp(null, fileBuf);
      return { ok: false, status: 404 };
    },
  });
  try {
    h3.db.settings.market = {};
    const consent1 = await h3.svc.installPlugin({ url: 'http://m.test/manifest.json' });
    assert.deepEqual(consent1, { needsConsent: true, permissions: ['net'] });
    const ok = await h3.svc.installPlugin({ url: 'http://m.test/manifest.json', consent: true });
    assert.equal(ok.ok, true);
    assert.equal(ok.unsigned, true);
    assert.equal(ok.name, 'multi');
    assert.equal(fs.existsSync(path.join(h3.dirs.plugins, 'multi', 'index.js')), true);
    assert.equal(fs.existsSync(path.join(h3.dirs.cache, 'multi-2.0.0.js')), false);
    const lock = JSON.parse(fs.readFileSync(path.join(h3.dirs.plugins, 'multi-lock.json'), 'utf8'));
    assert.equal(lock.schema, 2);
    assert.equal(lock.entries.length, 1);
    assert.equal(h3.db.pluginPins.multi.pub, null);
    assert.equal(h3.kills(), 1);
    assert.equal(h3.refreshes(), 1);
    assert.equal(h3.logs.some(([a]) => a === 'plugin.install'), true);
  } finally { h3.cleanup(); }
  // 已签名单文件：直接安装（无 consent），校验 sha256，缓存单文件
  const jsBuf = Buffer.from('module.exports = {}');
  const jsHash = crypto.createHash('sha256').update(jsBuf).digest('hex');
  const manSigned = signManifest({ name: 'signed1', version: '1.0.0', main: 'index.js', dist: { url: 'http://m.test/signed1.js', sha256: jsHash } }, privateKey);
  const h4 = mk({
    fetchFn: async () => resp(manSigned),
    fetchBufAny: async () => jsBuf,
  });
  try {
    h4.db.settings.market = {};
    const r = await h4.svc.installPlugin({ url: 'http://m.test/manifest.json' });
    assert.equal(r.ok, true);
    assert.equal(r.signed, true);
    assert.equal(fs.readFileSync(path.join(h4.dirs.plugins, 'signed1.js'), 'utf8'), jsBuf.toString());
    assert.equal(h4.db.pluginPins.signed1.hash, jsHash);
    assert.equal(h4.db.pluginPins.signed1.pub.length > 0, true);
    assert.equal(fs.existsSync(path.join(h4.dirs.cache, 'signed1-1.0.0.js')), true);
    assert.equal(h4.logs.some(([a, d]) => a === 'plugin.install' && d.includes('(signed)')), true);
    // 市场透明日志校验：未上链的签名公钥拒绝
    h4.db.settings.market = { url: 'http://market.test' };
    const h5 = mk({
      fetchFn: async (u) => {
        if (String(u).endsWith('/log')) {
          const log = [];
          appendEntry(log, { ts: 1, name: 'other', version: '1.0.0', pubkey: 'x', sha256: 'y' });
          return resp({ log });
        }
        if (String(u).endsWith('manifest.json')) return resp(manSigned);
        return { ok: false, status: 404 };
      },
      fetchBufAny: async () => jsBuf,
    });
    try {
      const r2 = await h5.svc.installPlugin({ url: 'http://market.test/manifest.json' });
      assert.equal(r2.ok, false);
      assert.equal(r2.error.startsWith('mk.offChain'), true);
    } finally { h5.cleanup(); }
  } finally { h4.cleanup(); }
});

test('installFromLock：迁移旧 lock 写盘、缓存命中安装；缺缓存报错', async () => {
  const h = mk();
  try {
    const body = Buffer.from('plugin-body');
    const hash = crypto.createHash('sha256').update(body).digest('hex');
    const lockPath = path.join(h.dirs.plugins, 'off-lock.json');
    fs.writeFileSync(lockPath, JSON.stringify({ schema: 1, entries: [{ name: 'off', version: '1.0.0', sha256: hash }] }));
    assert.equal((await h.svc.installFromLock({ name: '../bad' })).error, 'pm.errManifest');
    assert.equal((await h.svc.installFromLock({ name: 'nope' })).error, 'no lock');
    const miss = await h.svc.installFromLock({ name: 'off' });
    assert.equal(miss.ok, false);
    assert.match(miss.error, /^mk\.offlineMiss/);
    const migrated = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
    assert.equal(migrated.schema, 2);
    assert.equal(migrated.entries[0].range, '*');
    assert.equal(h.logs.some(([a]) => a === 'plugin.lockMigrated'), true);
    assert.equal(h.kills(), 0);
    fs.writeFileSync(path.join(h.dirs.cache, 'off-1.0.0.js'), body);
    const ok = await h.svc.installFromLock({ name: 'off' });
    assert.deepEqual(ok, { ok: true, entries: 1 });
    assert.equal(fs.readFileSync(path.join(h.dirs.plugins, 'off.js'), 'utf8'), body.toString());
    assert.equal(h.kills(), 1);
    assert.equal(h.refreshes(), 1);
    assert.equal(h.logs.some(([a]) => a === 'plugin.installOffline'), true);
  } finally { h.cleanup(); }
});

test('marketList / marketCheck / marketVerifyChain：源校验、索引与吊销、更新检测与不可达、链与见证核对', async () => {
  const empty = mk({ fetchFn: async () => { throw new Error('should not fetch'); } });
  try {
    empty.db.settings.market = {};
    assert.equal((await empty.svc.marketList()).error, 'mk.errUrl');
    assert.equal((await empty.svc.marketCheck()).error, 'mk.errUrl');
    assert.equal((await empty.svc.marketVerifyChain()).error, 'mk.errUrl');
    empty.db.settings.market = { url: 'ftp://no' };
    assert.equal((await empty.svc.marketList()).error, 'err.marketUrlDenied');
    assert.equal((await empty.svc.marketCheck()).error, 'err.marketUrlDenied');
    assert.equal((await empty.svc.marketVerifyChain()).error, 'err.marketUrlDenied');
  } finally { empty.cleanup(); }

  const h = mk({
    fetchFn: async (u) => {
      if (String(u).endsWith('/plugins')) return resp({ plugins: [{ name: 'a' }] });
      if (String(u).endsWith('/keys')) return resp({ revoked: ['pub1'] });
      if (String(u).includes('/latest?h=h1')) return resp({ update: true, latest: '2.0.0', manifestUrl: 'http://m/2' });
      if (String(u).includes('/latest?h=h2')) return resp({ update: false });
      if (String(u).includes('/latest?h=h3')) return { ok: false, status: 500 };
      if (String(u).includes('/latest?h=h4')) return { ok: false, status: 500 };
      return { ok: false, status: 404 };
    },
  });
  try {
    const list = await h.svc.marketList();
    assert.deepEqual(list, { ok: true, index: { plugins: [{ name: 'a' }] }, revoked: ['pub1'] });
    h.db.pluginPins = {};
    assert.deepEqual(await h.svc.marketCheck(), { ok: true, updates: [], failed: [], unreachable: false });
    h.db.pluginPins = { a: { hash: 'h1' }, b: { hash: 'h2' }, c: { hash: 'h3' }, d: { hash: 'h4', pub: null } };
    const chk = await h.svc.marketCheck();
    assert.equal(chk.ok, true);
    assert.deepEqual(chk.updates, [{ name: 'a', latest: '2.0.0', manifestUrl: 'http://m/2' }]);
    assert.deepEqual(chk.failed.sort(), ['c', 'd']);
    assert.equal(chk.unreachable, false);
    // 全部失败且无可达 → unreachable
    const allFail = mk({ fetchFn: async () => { throw new Error('down'); } });
    try {
      allFail.db.pluginPins = { a: { hash: 'h1' } };
      assert.equal((await allFail.svc.marketCheck()).unreachable, true);
    } finally { allFail.cleanup(); }
  } finally { h.cleanup(); }

  const log = [];
  appendEntry(log, { ts: 10, name: 'a', version: '1.0.0', pubkey: 'pk', sha256: 'sh' });
  const head = log[log.length - 1].hash;
  let witnessHead = head;
  const v = mk({
    fetchFn: async (u) => {
      if (String(u).endsWith('/log')) return resp({ log });
      if (String(u).includes('/witness/')) return resp({ head: witnessHead });
      return { ok: false, status: 404 };
    },
  });
  try {
    v.db.settings.market = { url: 'http://market.test', witness: 'http://witness.test' };
    const ok = await v.svc.marketVerifyChain();
    assert.deepEqual(ok, { ok: true, valid: true, witnessOk: true, length: 1 });
    witnessHead = 'other';
    const bad = await v.svc.marketVerifyChain();
    assert.equal(bad.witnessOk, false);
    // 篡改链 → valid=false 且不询问见证
    log[0].name = 'tampered';
    const broken = await v.svc.marketVerifyChain();
    assert.equal(broken.valid, false);
    assert.equal(broken.witnessOk, null);
  } finally { v.cleanup(); }
});

test('marketMirrorCheck：单源自检（链一致/漂移/多余链项/坏链）与审计/webhook', async () => {
  const none = mk({ marketOrigins: () => [] });
  try {
    assert.equal((await none.svc.marketMirrorCheck()).error, 'mk.errUrl');
  } finally { none.cleanup(); }

  const audits = [], webhooks = [];
  let idx = { plugins: { a: { latest: { version: '1.0.0', distSha256: 'h1' } } } };
  const chainLog = [];
  appendEntry(chainLog, { ts: 1, name: 'a', version: '1.0.0', pubkey: 'p', sha256: 'h1' });
  const h = mk({
    marketOrigins: () => ['http://market.test'],
    fetchFn: async (u) => {
      if (u.endsWith('/plugins')) return resp(idx);
      if (u.endsWith('/log')) return resp({ log: chainLog });
      return { ok: false, status: 404 };
    },
    auditLog: (a, d) => audits.push([a, d]),
    sendWebhook: (...a) => webhooks.push(a),
  });
  try {
    h.db.settings.market = { url: 'http://market.test' };
    const ok = await h.svc.marketMirrorCheck();
    assert.equal(ok.ok, true);
    assert.equal(ok.selfcheck, true);
    assert.equal(ok.valid, true);
    assert.equal(ok.drifted, 0);
    assert.equal(audits.length, 0);
    assert.equal(webhooks.length, 0);

    idx = { plugins: { a: { latest: { version: '1.0.0', distSha256: 'zzz' } }, b: { latest: { distSha256: 'bh' } } } };
    const drift = await h.svc.marketMirrorCheck();
    assert.equal(drift.drifted, 2);
    assert.equal(drift.drift.find(x => x.plugin === 'a').there, 'h1');
    assert.equal(drift.drift.find(x => x.plugin === 'b').there, null);
    assert.equal(audits.at(-1)[0], 'market.mirrorDrift');
    assert.equal(webhooks.length, 1);
    assert.equal(webhooks[0][0], 'market.mirrorDrift');
    assert.match(webhooks[0][2], /mk\.driftAlert/);

    idx = { plugins: { a: { latest: { version: '1.0.0', distSha256: 'h1' } } } };
    appendEntry(chainLog, { ts: 2, name: 'c', version: '1.0.0', sha256: 'h3' });
    const extra = await h.svc.marketMirrorCheck();
    assert.equal(extra.drifted, 1);
    assert.equal(extra.drift[0].plugin, 'c');
    assert.equal(extra.drift[0].extra, true);

    chainLog[0].sha256 = 'tampered';
    const tam = await h.svc.marketMirrorCheck();
    assert.equal(tam.valid, false);
  } finally { h.cleanup(); }
});

test('marketMirrorCheck：多源 diff/审计/webhook、>10 漂移隔离 30min、跳过隔离源与 quarantine 查询解除', async () => {
  const basePlugins = {};
  for (let i = 0; i < 12; i++) basePlugins['p' + i] = { latest: { version: '1.0.0', distSha256: 'h' + i } };
  const baseIdx = { plugins: basePlugins };
  const sameIdx = JSON.parse(JSON.stringify(baseIdx));
  const oneDrift = JSON.parse(JSON.stringify(baseIdx));
  oneDrift.plugins.p0.latest.distSha256 = 'changed';
  const manyDrift = JSON.parse(JSON.stringify(baseIdx));
  for (let i = 0; i < 11; i++) manyDrift.plugins['p' + i].latest.distSha256 = 'x' + i;

  const q = new Map();
  const audits = [], webhooks = [];
  const h = mk({
    marketOrigins: () => ['http://m.test', 'http://m1.test', 'http://m2.test', 'http://m3.test'],
    fetchFn: async (u) => {
      if (u === 'http://m.test/plugins') return resp(baseIdx);
      if (u === 'http://m1.test/plugins') return resp(sameIdx);
      if (u === 'http://m2.test/plugins') return resp(oneDrift);
      if (u === 'http://m3.test/plugins') return resp(manyDrift);
      return { ok: false, status: 404 };
    },
    isQuarantined: u => q.has(u),
    quarantineOrigin: u => { const until = Date.now() + 1800000; q.set(u, until); return until; },
    quarantineList: () => [...q.entries()].map(([url, until]) => ({ url, until })),
    clearQuarantine: u => (q.delete(u) ? 1 : 0),
    auditLog: (a, d) => audits.push([a, d]),
    sendWebhook: (...a) => webhooks.push(a),
  });
  try {
    h.db.settings.market = { url: 'http://m.test', mirrors: ['http://m1.test', 'http://m2.test', 'http://m3.test'] };
    const r = await h.svc.marketMirrorCheck();
    assert.equal(r.ok, true);
    assert.equal(r.selfcheck, false);
    assert.equal(r.drifted, 12);
    assert.equal(r.mirrors.find(x => x.url === 'http://m1.test').drifted, 0);
    assert.equal(r.mirrors.find(x => x.url === 'http://m2.test').drifted, 1);
    const m3 = r.mirrors.find(x => x.url === 'http://m3.test');
    assert.equal(m3.drifted, 11);
    assert.equal(m3.quarantined, true);
    assert.deepEqual(r.newlyQuarantined, ['http://m3.test']);
    assert.equal(webhooks.length, 1);
    assert.equal(webhooks[0][0], 'market.mirrorDrift');
    assert.ok(audits.some(([a]) => a === 'market.mirrorDrift'));
    assert.ok(audits.some(([a, d]) => a === 'market.mirrorQuarantine' && d === 'http://m3.test'));

    const r2 = await h.svc.marketMirrorCheck();   /* 隔离源跳过，不再计漂移 */
    assert.equal(r2.drifted, 1);
    assert.equal(r2.mirrors.find(x => x.url === 'http://m3.test').skipped, true);
    assert.deepEqual(r2.newlyQuarantined, []);

    const ql = h.svc.marketQuarantine();
    assert.deepEqual(ql.list.map(x => x.url), ['http://m3.test']);
    const cleared = h.svc.marketQuarantine({ clear: 'http://m3.test' });
    assert.equal(cleared.cleared, 1);
    assert.deepEqual(cleared.list, []);
    assert.ok(audits.some(([a]) => a === 'market.quarantineCleared'));
    const r3 = await h.svc.marketMirrorCheck();
    assert.equal(r3.drifted, 12);
  } finally { h.cleanup(); }
});

test('syncWatch：watch 开关驱动 15min 定时器、不重复创建、关闭清理、回调触发巡检', async () => {
  const intervals = [], cleared = [], fetchCalls = [];
  let nextId = 1, unrefs = 0;
  const h = mk({
    marketOrigins: () => ['http://market.test'],
    fetchFn: async (u) => {
      fetchCalls.push(u);
      if (u.endsWith('/plugins')) return resp({ plugins: {} });
      if (u.endsWith('/log')) return resp({ log: [] });
      return { ok: false, status: 404 };
    },
    setIntervalFn: (fn, ms) => { const id = nextId++; intervals.push({ id, fn, ms }); return { unref() { unrefs++; } }; },
    clearIntervalFn: id => cleared.push(id),
  });
  try {
    h.db.settings.market = { url: 'http://market.test', watch: false };
    assert.deepEqual(h.svc.syncWatch(), { ok: true, watching: false });
    assert.equal(intervals.length, 0);
    h.db.settings.market.watch = true;
    assert.deepEqual(h.svc.syncWatch(), { ok: true, watching: true });
    assert.equal(intervals.length, 1);
    assert.equal(intervals[0].ms, 15 * 60 * 1000);
    assert.equal(unrefs, 1);
    h.svc.syncWatch();
    assert.equal(intervals.length, 1);
    await intervals[0].fn();
    await new Promise(r => setTimeout(r, 0));
    assert.ok(fetchCalls.some(u => u.endsWith('/plugins')));
    assert.ok(fetchCalls.some(u => u.endsWith('/log')));
    assert.equal(cleared.length, 0);
    h.db.settings.market.watch = false;
    assert.deepEqual(h.svc.syncWatch(), { ok: true, watching: false });
    assert.equal(cleared.length, 1);
    h.svc.syncWatch();
    assert.equal(cleared.length, 1);
    h.db.settings.market.watch = true;
    h.svc.syncWatch();
    assert.equal(intervals.length, 2);
  } finally { h.cleanup(); }
});

test('[N112 R312] installPlugin deps：bestWithin 选版本、候选报告 depsReport 与 lock 记录真实 range', async () => {
  const rootBuf = Buffer.from('module.exports = 1');
  const depBuf = Buffer.from('module.exports = 2');
  const sha = b => crypto.createHash('sha256').update(b).digest('hex');
  const rootMan = {
    name: 'root', version: '1.0.0', main: 'index.js',
    deps: [{ name: 'depA', range: '^1.0.0' }],
    dist: { url: 'http://m.test/root.js', sha256: sha(rootBuf) },
  };
  const depMan = { name: 'depA', version: '1.2.0', main: 'index.js', dist: { url: 'http://m.test/depA-1.2.0.js', sha256: sha(depBuf) } };
  const h = mk({
    fetchFn: async (u) => {
      if (String(u).endsWith('/root.json')) return resp(rootMan);
      if (String(u).endsWith('/depA/1.2.0/lsm-plugin.json')) return resp(depMan);
      return { ok: false, status: 404 };
    },
    fetchAny: async (u) => {
      if (u === '/plugins/depA/versions') return {
        ok: true,
        versions: [
          { version: '1.0.0', manifestUrl: 'http://m.test/store/depA/1.0.0/lsm-plugin.json' },
          { version: '1.2.0', manifestUrl: 'http://m.test/store/depA/1.2.0/lsm-plugin.json' },
          { version: '2.0.0', manifestUrl: 'http://m.test/store/depA/2.0.0/lsm-plugin.json' },
        ],
      };
      return {};
    },
    fetchBufAny: async (u) => (String(u).endsWith('/root.js') ? rootBuf : depBuf),
  });
  try {
    h.db.settings.market = {};
    const r = await h.svc.installPlugin({ url: 'http://m.test/root.json', consent: true });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(r.depsReport.length, 1);
    assert.equal(r.depsReport[0].name, 'depA');
    assert.deepEqual(r.depsReport[0].ranges, ['^1.0.0']);
    assert.deepEqual(r.depsReport[0].candidates, ['1.2.0', '1.0.0']);
    assert.equal(r.depsReport[0].chosen, '1.2.0');
    const lock = JSON.parse(fs.readFileSync(path.join(h.dirs.plugins, 'root-lock.json'), 'utf8'));
    assert.equal(lock.schema, 2);
    const depEntry = lock.entries.find(e => e.name === 'depA');
    assert.equal(depEntry.version, '1.2.0');
    assert.equal(depEntry.range, '^1.0.0');
    assert.equal(fs.existsSync(path.join(h.dirs.plugins, 'depA.js')), true);
  } finally { h.cleanup(); }
});
