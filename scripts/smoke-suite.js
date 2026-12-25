/** [C-09] 冒烟/基准套件（自 main.js 外置）：运行时依赖经 ctx 注入（单例收集见 main.js buildSuiteCtx）。
 *  纯函数断言已迁 node --test（test/unit/），此处仅保留需 Electron/main 内部状态的集成断言。 */
async function runSmoke(C) {
  const { db, os, crypto, fs, path, __dirname, app, buildScript, saveServiceDirect, uuid, fedMac, detectConflicts, stableStringify, rawPubToKey, proposeAction, decideProposal, fedPeers, fedMergePeers, renderTpl, apiAuthOk, normalizeFedProfile, AGENT_DRY, pathSet, pathGet, fedClaimLocal, fedLeases, leaseKey, fedLeaseSave, healthHistory, running, fedSign, fedVerify, normalizeBaseArray, sloSnapshot, pushLog, logBuf, logBatcher } = C;

  const startTs = Date.now();
  let peakRss = process.memoryUsage().rss;
  const memWatch = setInterval(() => { peakRss = Math.max(peakRss, process.memoryUsage().rss); }, 300);
  const report = { time: new Date().toISOString(), platform: process.platform, startTs, results: [] };
  const T = (name, fn) => Promise.resolve().then(fn).then(
    () => report.results.push({ name, ok: true }),
    e => report.results.push({ name, ok: false, error: String(e && e.message || e) }));
  await T('buildScript:seq', () => {
    const s = buildScript([{ cmd: 'a', exec: 'and' }, { cmd: 'b', exec: 'any' }, { cmd: 'c', exec: 'parallel' }], 'bash', { keepAlive: true });
    /* [v15.0.1] 期望串与实现及 Rust 单测（core.rs script_seq）对齐：连接符由前驱命令的 exec 决定（and→&& / any→; / parallel→空格） */
    if (s !== 'a && b; (c) & wait') throw new Error(s);
  });
  await T('buildScript:and', () => {
    const s = buildScript([{ cmd: 'a', exec: 'and' }, { cmd: 'b', exec: 'and' }], 'bash');
    if (s !== 'a && b') throw new Error(s);
  });
  await T('buildScript:par-then-serial', () => {
    /* [R3-A-03/B-02] 并行后接串行：bash 先 wait 再 &&（串行不并入后台列表）；cmd 独立 start 块 & 分隔（不并入首块参数）。
       [F2-04 邻接] 并行接并行保持并发启动（bash 空格、cmd 独立 & 块），不得被 wait 序列化 */
    const b = buildScript([{ cmd: 'a', exec: 'and' }, { cmd: 'b', exec: 'parallel' }, { cmd: 'c', exec: 'and' }], 'bash', {});
    if (b !== 'a && (b) & wait && c') throw new Error(b);
    const c = buildScript([{ cmd: 'a', exec: 'parallel' }, { cmd: 'b', exec: 'parallel' }, { cmd: 'c', exec: 'and' }], 'cmd', {});
    if (c !== 'start "" /b cmd /c "a" & start "" /b cmd /c "b" & c') throw new Error(c);
    const pp = buildScript([{ cmd: 'a', exec: 'parallel' }, { cmd: 'b', exec: 'parallel' }, { cmd: 'c', exec: 'and' }], 'bash', {});
    if (pp !== '(a) & (b) & wait && c') throw new Error(pp);
    const ppk = buildScript([{ cmd: 'a', exec: 'parallel' }, { cmd: 'b', exec: 'parallel' }], 'bash', { keepAlive: true });
    if (ppk !== '(a) & (b) & wait') throw new Error(ppk);
  });




  await T('service save/delete roundtrip', () => {
    const before = db.services.length;
    const r = saveServiceDirect({ name: '__smoke__', path: os.homedir(), commands: [{ id: uuid(), cmd: 'echo hi', cmdType: 'generic', enabled: true, exec: 'and' }] });
    if (!r.ok) throw new Error('save');
    db.services = db.services.filter(s => s.id !== r.service.id);
    if (db.services.length !== before) throw new Error('delete');
  });


  await T('fed PSK mac', () => {
    db.settings.federation = db.settings.federation || {};
    db.settings.federation.secret = 's3';
    const core = JSON.stringify({ app: 'lsm', v: 1, id: 'x', name: 'n', host: 'h', version: '1', apiPort: 1, ts: 1 });
    if (fedMac(core) !== fedMac(core)) throw new Error('unstable');
    if (fedMac(core) === fedMac(core.replace('"x"', '"y"'))) throw new Error('no mac');
    db.settings.federation.secret = '';
  });
  await T('conflict detect', () => {
    /* [v15.0.1] 修正用例数据：冲突语义=双方同字段都改（原数据本地未改 commands，属干净的远端变更，不应报冲突） */
    const base = { id: 'a', note: 'b', commands: [1] };
    db.configBase = { services: { a: JSON.parse(JSON.stringify(base)) }, profiles: {} };
    const l = { id: 'a', note: 'local', commands: [3], updatedAt: 2 };
    const r = { id: 'a', note: 'b', commands: [2], updatedAt: 3 };
    const c = detectConflicts(l, r);
    if (!c || c.fields.join() !== 'commands') throw new Error(JSON.stringify(c));
    if (detectConflicts({ ...l, commands: [1], note: 'local' }, { ...r, commands: [1] })) throw new Error('false positive');
    db.configBase = undefined;
  });

  await T('plugin sign→verify roundtrip (C-04)', () => {
    /* 签名方（plugin-sign 的 canonical 路径）与验签方（plugins:install 的 stableStringify 路径）必须同源：
       manifest 含嵌套 dist 对象 + 顶层之外键序差异时仍可验证 */
    const { stableStringify: signCanon } = require('./canon-lib.js');
    if (signCanon !== stableStringify) throw new Error('canon lib not single-sourced');
    const man = { name: 't', version: '1.0.0', description: '', dist: { url: './t.js', sha256: 'ab'.repeat(32) } };
    if (signCanon(man) !== '{"description":"","dist":{"sha256":"' + 'ab'.repeat(32) + '","url":"./t.js"},"name":"t","version":"1.0.0"}') throw new Error('nested sort');
    const kp = crypto.generateKeyPairSync('ed25519');
    const sig = crypto.sign(null, Buffer.from(stableStringify(man), 'utf8'), kp.privateKey);
    const pubRaw = kp.publicKey.export({ type: 'spki', format: 'der' }).slice(-32);
    const key = rawPubToKey(pubRaw.toString('base64'));
    if (!key || !crypto.verify(null, Buffer.from(stableStringify(man), 'utf8'), key, sig)) throw new Error('verify failed');
    const tampered = JSON.parse(JSON.stringify(man)); tampered.dist.sha256 = 'cd'.repeat(32);
    if (crypto.verify(null, Buffer.from(stableStringify(tampered), 'utf8'), key, sig)) throw new Error('tampered accepted');
  });

  await T('agent propose/decide', async () => {
    db.settings.agent = { enabled: true, whitelist: ['prune-logs'], autoApprove: false };
    const svc = saveServiceDirect({ name: '__agent__', path: os.homedir(), commands: [{ id: uuid(), cmd: 'x', cmdType: 'generic', enabled: true, exec: 'and' }] });
    const pr = await proposeAction('smoke', svc.service.id, 'prune-logs', {}, 'test');
    if (!pr) throw new Error('propose');
    const d = await decideProposal(pr.id, true);
    if (!d.ok || !String(d.result).startsWith('pruned')) throw new Error(JSON.stringify(d));   /* [v15.0.1] 实现返回 'pruned (backed up)' */
    if (await proposeAction('smoke', svc.service.id, 'restart-service', {}, 'x')) throw new Error('whitelist bypass');
    /* [S-12] autoApprove 仅对无损动作生效：kill-port 即便 autoApprove 也保持 pending */
    db.settings.agent = { enabled: true, whitelist: ['prune-logs', 'kill-port'], autoApprove: true };
    const kp = await proposeAction('log', svc.service.id, 'kill-port', { port: 59999 }, 'x');
    if (!kp || kp.status !== 'pending') throw new Error('S-12: kill-port 应保持 pending');
    db.agentProposals = (db.agentProposals || []).filter(p => p.id !== kp.id);
    db.services = db.services.filter(s => s.id !== svc.service.id);
    db.settings.agent = { enabled: false };
  });
  await T('gossip seq merge', () => {
    fedPeers.clear();
    fedMergePeers({ p1: { name: 'n', host: 'h', version: '1', apiPort: 1, seq: 5 } });
    fedMergePeers({ p1: { name: 'n2', host: 'h', version: '1', apiPort: 1, seq: 3 } });   /* 低 seq 不覆盖 */
    if (fedPeers.get('p1').info.name !== 'n') throw new Error('stale overwrite');
    fedMergePeers({ p1: { name: 'n3', host: 'h', version: '1', apiPort: 1, seq: 9 } });
    if (fedPeers.get('p1').info.name !== 'n3') throw new Error('no merge');
    fedPeers.clear();
  });



  await T('renderTpl', () => {
    if (renderTpl('[{host}] {name} {cond}', { host: 'h1', name: 'n', cond: 'c' }) !== '[h1] n c') throw new Error('1');
    if (renderTpl('{missing} {name}', { name: 'x' }) !== '{missing} x') throw new Error('keep');
  });
  await T('roleAllows 镜像一致性 (D4)', () => {
    const { LEVEL } = require('./rbac-lib.js');
    const src = fs.readFileSync(path.join(__dirname, 'src', 'js', 'ui.js'), 'utf8');
    const rm = /const ROLE_LEVEL = \{([^}]*)\}/.exec(src);
    if (!rm) throw new Error('no map');
    const got = {};
    for (const kv of rm[1].split(',')) { const [k, v] = kv.split(':'); if (k?.trim()) got[k.trim().replace(/['"]/g, '')] = +v; }
    for (const [k, v] of Object.entries(LEVEL)) if (got[k] !== v) throw new Error(`${k}:${got[k]}!=${v}`);
    if (!/if \(r == null\) return false/.test(src)) throw new Error('deny-by-default 缺失');
  });
  await T('apiAuthOk fed secret (D2)', () => {
    db.settings.api = { token: 't1' };
    db.settings.federation = db.settings.federation || {};
    db.settings.federation.secret = 'psk1';
    const fakeReq = (h, u) => ({ headers: h, url: u });
    if (!apiAuthOk(fakeReq({ authorization: 'Bearer psk1' }, '/api/v1/status'))) throw new Error('psk');
    /* [S-10] ?token= 默认拒绝（deprecations.json 兑现）；LSM_ALLOW_QUERY_TOKEN=1 显式兼容 */
    if (apiAuthOk(fakeReq({}, '/api/v1/status?token=t1'))) throw new Error('q should be rejected by default');
    process.env.LSM_ALLOW_QUERY_TOKEN = '1';
    try { if (!apiAuthOk(fakeReq({}, '/api/v1/status?token=t1'))) throw new Error('q opt-in'); }
    finally { delete process.env.LSM_ALLOW_QUERY_TOKEN; }
    if (apiAuthOk(fakeReq({ authorization: 'Bearer nope' }, '/x'))) throw new Error('forged');
    db.settings.federation.secret = '';
  });

  await T('fedProfile normalize', () => {
    const p = normalizeFedProfile({ placement: [{ serviceId: 'a', node: '' }, { node: 'x' }, { serviceId: 'b', node: 'n1' }] });
    if (p.placement.length !== 2 || p.placement[1].node !== 'n1') throw new Error(JSON.stringify(p));
  });




  await T('agent dry desc', async () => {
    if (!(await AGENT_DRY['kill-port']({ port: 3000 }))) throw new Error('empty');
  });
  await T('log ring + batch flush', async () => {
    const sid = 'abcdef12';
    let captured = null;
    const origFlush = logBatcher.flushFn;
    try {
      logBatcher.flushFn = (id, entries) => { captured = { id, entries }; };
      pushLog(sid, 'stdout', 'ring-a');
      pushLog(sid, 'stderr', 'ring-b');
      const r = logBuf.get(sid);
      if (!r || typeof r.toArray !== 'function') throw new Error('ring missing');
      const arr = r.toArray();
      if (arr.length !== 2 || arr[1].text !== 'ring-b') throw new Error('ring order');
      logBatcher.flush();
      if (!captured || captured.id !== sid || captured.entries.length !== 2) throw new Error('batch flush');
    } finally {
      logBatcher.flushFn = origFlush;
      logBatcher.discard(sid);
      logBuf.delete(sid);
    }
  });
  await T('pathSet/get deep', () => {
    const o = { commands: [{ cmd: 'a' }, { cmd: 'b' }] };
    pathSet(o, 'commands[1].cmd', 'B');
    if (pathGet(o, 'commands[1].cmd') !== 'B') throw new Error('deep');
    pathSet(o, 'health.port', '9');
    if (o.health.port !== '9') throw new Error('dotted');
  });
  await T('lease claim/guard', () => {
    if (!fedClaimLocal('__x__')) throw new Error('claim');
    /* [v15.0.1] 修正键：fedClaimLocal 按 leaseKey(serviceId)=`domain|id` 读写，原测试裸用 id 作键导致守卫永不命中 */
    fedLeases.set(leaseKey('__x__'), { holder: 'other', expiresAt: Date.now() + 5000 });
    if (fedClaimLocal('__x__')) throw new Error('no guard');
    fedLeases.delete(leaseKey('__x__'));
    fedLeaseSave();                                    /* 【D8】回存空表，不残留 60s 租约到磁盘 */
  });
  await T('SLO pct', () => {
    if (typeof sloSnapshot !== 'function') throw new Error('XTEST: buildSuiteCtx 未注入 sloSnapshot（[F-17] 待接线）');
    const id = '__slo__';
    healthHistory.set(id, [{ t: Date.now() - 60000, state: 'ready' }, { t: Date.now() - 30000, state: 'timeout' }]);
    running.set(id, {});          /* 占位使 slo 统计包含 */
    const snap = sloSnapshot(healthHistory, running, Date.now());   /* [F-17] 注入的真实实现（原内联复刻=伪覆盖） */
    running.delete(id); healthHistory.delete(id);
    const s = (snap[id] || {}).pct;
    if (!(s >= 49 && s <= 51)) throw new Error('pct=' + s);
  });
  await T('fedSign/verify roundtrip (D2)', () => {
    db.settings.federation = db.settings.federation || {};
    db.settings.federation.secret = 'k9';
    const wire = JSON.parse(fedSign({ app: 'lsm-claim', v: 1, serviceId: 's1', holder: 'h1', expiresAt: 1 }));
    if (!fedVerify(wire)) throw new Error('valid rejected');
    wire.serviceId = 'evil';
    if (fedVerify(wire)) throw new Error('tamper accepted');
    wire.mac = undefined;
    if (fedVerify(wire)) throw new Error('unsigned accepted');
    db.settings.federation.secret = '';
  });
  await T('normalizeBaseArray (D4)', () => {
    const m = normalizeBaseArray([{ id: 'a', name: 'x' }, { name: 'no-id' }]);
    if (!m || m.a.name !== 'x' || Object.keys(m).length !== 1) throw new Error(JSON.stringify(m));
    if (normalizeBaseArray(null) !== null) throw new Error('null');
  });

  await T('surfaceCheck side-effect file', () => {
    const f = path.join(app.getPath('userData'), 'surface-check.ok');
    if (!fs.existsSync(f)) throw new Error('missing surface-check.ok');
    const j = JSON.parse(fs.readFileSync(f, 'utf8'));
    if (!j || j.ok !== true) throw new Error('surface not ok: ' + JSON.stringify(j && j.missing));
    if (!Array.isArray(j.missing) || j.missing.length) throw new Error('missing channels');
    if (!(j.required >= 8) || !(j.handlers >= j.required)) throw new Error('counts invalid');
  });

  const fail = report.results.filter(r => !r.ok).length;
  clearInterval(memWatch);
  report.endTs = Date.now();
  report.elapsedMs = report.endTs - startTs;
  report.peakRss = peakRss;
  report.summary = { total: report.results.length, failed: fail };
  try { fs.writeFileSync(path.join(process.env.LSM_REPORT_DIR || app.getPath('userData'), 'smoke-report.json'), JSON.stringify(report, null, 2)); } catch {}
  console.log('[LSM-SMOKE]', JSON.stringify(report.summary));
  app.exit(fail ? 1 : 0);
}
async function runBench(C) {
  const { db, os, uuid, normalizeService, getDataPayload, clampNum, app, clusterFeed, errClusters, fts, ftsSearch, fs, path } = C;

  const N = clampNum(process.env.LSM_BENCH_N, 100, 100000, 10000);
  const R = [];
  const t = fn => { const t0 = Date.now(); const r = fn(); return { r, ms: Date.now() - t0 }; };
  db.services = [];
  for (let i = 0; i < N; i++) db.services.push(normalizeService({ id: 'b' + i, name: 'bench-' + i, path: os.tmpdir(),
    commands: [{ id: uuid(), cmd: 'echo ' + i, cmdType: 'generic', enabled: true, exec: 'and' }],
    tags: [i % 2 ? 'a' : 'b'], health: { type: 'tcp', port: 3000 + i % 100 } }));
const m1 = t(() => JSON.stringify(getDataPayload()).length);
  R.push({ name: `data:get 序列化 @${N}`, ms: m1.ms, budget: 800, detail: `${(m1.r / 1048576).toFixed(1)}MB` });
  const m2 = t(() => { const l = db.services.filter(s => s.name.includes('bench-1')); l.sort((a, b) => (a.name < b.name ? -1 : 1)); return l.length; });
  R.push({ name: `过滤+排序 @${N}`, ms: m2.ms, budget: 400, detail: `${m2.r} 命中` });
  const m3 = t(() => { let out = ''; for (const s of db.services.slice(0, 60))
    out += `<div class="card"><div class="card-name">${s.name}</div><div class="card-path">${s.path}</div><div class="card-cmds"><span class="cmd-chip">${s.commands[0].cmd}</span></div></div>`; return out.length; });
  R.push({ name: '卡片模板×60（字符串）', ms: m3.ms, budget: 50 });
const m4 = t(() => { for (let i = 0; i < 5000; i++) clusterFeed('bench-x', { ts: Date.now(), stream: i % 3 ? 'stdout' : 'stderr', text: `Error ECONNREFUSED 127.0.0.1:${i % 9000} at ${i}` }); return (errClusters.get('bench-x') || new Map()).size; });
  R.push({ name: '聚类喂料×5000', ms: m4.ms, budget: 600, detail: `${m4.r} 簇` });
  if (fts.ready) {
    const t0 = Date.now();
    for (let i = 0; i < 2000; i++) fts.worker.postMessage({ cmd: 'insert', id: 'bench-x', entry: { ts: Date.now(), stream: 'stdout', text: 'bench line ' + i } });
    await ftsSearch({ q: 'bench line 1999', limit: 1 });
    R.push({ name: 'FTS 插入×2000+检索确认', ms: Date.now() - t0, budget: 5000 });
  }
  const failed = R.filter(x => x.ms > x.budget).length;
  const report = { time: new Date().toISOString(), N, results: R, failed,
    note: '卡片模板为内联等价串（渲染层 e2e 另测）；预算=发布口径，CI 再乘 2 宽松系数' };
  try { fs.writeFileSync(path.join(process.env.LSM_REPORT_DIR || app.getPath('userData'), 'bench-report.json'), JSON.stringify(report, null, 2)); } catch {}
  console.log('[LSM-BENCH]', JSON.stringify({ N, failed, results: R.map(x => `${x.name}:${x.ms}ms/${x.budget}ms`) }));
  app.exit(failed ? 1 : 0);
}
module.exports = { runSmoke, runBench };
