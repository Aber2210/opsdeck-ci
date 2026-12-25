/** [N51] 数据 / 服务管理 / 方案工作区 / 自检示例领域服务单测：scripts/data-service.js */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createDataService } = require('../../scripts/data-service.js');
const { SECRET_MASK } = require('../../scripts/util-lib.js');

const tick = (ms = 40) => new Promise(r => setTimeout(r, ms));
async function waitFor(pred, ms = 3000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (pred()) return true; await tick(20); }
  return !!pred();
}

function mk(overrides = {}) {
  const tmp = overrides.tmp || fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-data-'));
  const logs = path.join(tmp, 'logs'), analysis = path.join(tmp, 'analysis');
  fs.mkdirSync(logs, { recursive: true }); fs.mkdirSync(analysis, { recursive: true });
  const db = { services: [], profiles: [], workspaces: [], terminals: [], lastRunning: [], templates: [], settings: { lan: {} } };
  const maps = {};
  for (const k of ['running', 'logBuf', 'logWriteQ', 'logWriteDepth', 'errClusters', 'clusterDirty', 'llmSessions',
    'healthState', 'healthTimers', 'healthTimeouts', 'healthGen', 'healthHistory', 'alertState', 'urlState',
    'urlTail', 'lastMetrics', 'metricsHistory', 'exiting', 'metricsPrev'])
    maps[k] = new Map();
  maps.running = overrides.running || maps.running;
  maps.metricsPrev = overrides.metricsPrev || maps.metricsPrev;
  const calls = { saveDb: 0, audit: [], kill: [], broadcast: 0, stopped: [], launched: [], cancel: [] };
  const logBatcher = { discarded: [], discard(id) { this.discarded.push(id); } };
  let cycle = false;
  const deps = {
    getDb: () => db,
    saveDb: () => { calls.saveDb++; },
    hasCycle: () => cycle,
    t: (k, p) => (p ? `${k}:${JSON.stringify(p)}` : k),
    auditLog: (a, d) => calls.audit.push([a, d]),
    app: { getPath: () => tmp, getVersion: () => '9.9.9' },
    getPlugins: () => [{ id: 'plug1' }],
    BUILTIN_TEMPLATES: [{ name: 'builtin-tpl' }],
    lanHttpsFingerprint: () => 'FP',
    healthState: maps.healthState,
    fts: { ready: true, fatal: false },
    vault: { blob: { v: 1 }, key: Buffer.from('k'), data: { secrets: { s1: 'x' } } },
    running: maps.running,
    urlState: maps.urlState,
    ptyMod: null,
    logBuf: maps.logBuf, logWriteQ: maps.logWriteQ, logWriteDepth: maps.logWriteDepth,
    logBatcher,
    errClusters: maps.errClusters, clusterDirty: maps.clusterDirty,
    llmSessions: maps.llmSessions,
    healthTimers: maps.healthTimers, healthTimeouts: maps.healthTimeouts, healthGen: maps.healthGen,
    healthHistory: maps.healthHistory,
    cancelAutoRestart: id => calls.cancel.push(id),
    alertState: maps.alertState, urlTail: maps.urlTail,
    lastMetrics: maps.lastMetrics, metricsHistory: maps.metricsHistory,
    metrics: { prev: maps.metricsPrev },
    exiting: maps.exiting,
    stopServiceById: id => { calls.stopped.push(id); maps.running.delete(id); },
    launchServiceById: id => { calls.launched.push(id); return { ok: true }; },
    killTree: pid => calls.kill.push(pid),
    broadcastStatus: () => { calls.broadcast++; },
    whichSync: exe => (overrides.which || {})[exe] || null,
    analysisDir: () => analysis, logsDir: () => logs,
    fetchFn: overrides.fetchFn || (async () => ({ ok: true })),
    platform: overrides.platform || 'win32', arch: 'x64',
  };
  const svc = createDataService(Object.assign(deps, overrides.deps || {}));
  return { svc, db, calls, maps, logBatcher, tmp, logs, analysis, setCycle: v => { cycle = v; } };
}

test('getDataPayload: 服务归档分流/设置脱敏/模板合并/URL/健康/运行态快照', () => {
  const h = mk();
  h.db.services = [{ id: 's1', name: 'A' }, { id: 's2', name: 'B', archived: true }];
  h.db.terminals = [{ id: 't1' }];
  h.db.settings = { update: { ghToken: 'secret-token' }, lan: { https: true, token: 'lan-secret' } };
  h.db.profiles = [{ id: 'p1' }];
  h.db.workspaces = [{ id: 'w1' }];
  h.db.templates = [{ name: 'custom-tpl' }];
  h.maps.running.set('s1', { mode: 'embedded', startedAt: 11, pid: 22, terminalId: null, pty: true, token: 9, manual: false });
  h.maps.healthState.set('s1', 'ready');
  h.maps.urlState.set('s1', new Set(['http://localhost:3100']));
  const p = h.svc.getDataPayload();
  assert.equal(p.services.length, 1);
  assert.equal(p.archived.length, 1);
  assert.equal(p.settings.update.ghToken, SECRET_MASK);
  assert.equal(p.settings.lan.token, SECRET_MASK);
  assert.equal(p.settings.lan.ghToken, undefined);
  assert.deepEqual(p.templates, [{ name: 'builtin-tpl' }, { name: 'custom-tpl' }]);
  assert.deepEqual(p.plugins, [{ id: 'plug1' }]);
  assert.equal(p.platform, 'win32');
  assert.equal(p.userDataPath, h.tmp);
  assert.equal(p.lanHttpsFp, 'FP');
  assert.equal(p.version, '9.9.9');
  assert.equal(p.ptyAvailable, false);
  assert.deepEqual(p.urls, { s1: ['http://localhost:3100'] });
  assert.deepEqual(p.health, { s1: 'ready' });
  assert.equal(p.ftsReady, true);
  assert.equal(p.ftsFatal, false);
  assert.deepEqual(p.vault, { initialized: true, unlocked: true, names: ['s1'] });
  assert.deepEqual(p.running, { s1: { mode: 'embedded', startedAt: 11, pid: 22, terminalId: null, pty: true } });
  h.db.settings.lan.https = false;
  assert.equal(h.svc.getDataPayload().lanHttpsFp, null);
});

test('service:save 校验/新建/更新/成环回滚，saveServiceDirect 直存', () => {
  const h = mk();
  assert.deepEqual(h.svc.saveService(null), { ok: false, error: 'ed.errName' });
  assert.deepEqual(h.svc.saveService({ name: 'x' }), { ok: false, error: 'ed.errName' });
  const r = h.svc.saveService({ name: 'Alpha', path: '/tmp/a', id: 'bad id!' });
  assert.equal(r.ok, true);
  assert.ok(r.service.id && r.service.id !== 'bad id!');
  assert.equal(r.service.type, 'generic');
  assert.equal(r.service.archived, false);
  assert.equal(h.db.services.length, 1);
  assert.equal(h.calls.saveDb, 1);
  assert.deepEqual(h.calls.audit[0], ['service.create', 'Alpha']);
  const id = r.service.id;
  const up = h.svc.saveService({ id, name: 'Alpha2', path: '/tmp/a2' });
  assert.equal(up.ok, true);
  assert.equal(up.service.name, 'Alpha2');
  assert.equal(up.service.createdAt, r.service.createdAt);
  assert.equal(h.calls.saveDb, 2);
  assert.deepEqual(h.calls.audit[1], ['service.save', 'Alpha2']);
  /* 新建成环：回滚 */
  h.setCycle(true);
  const cyc = h.svc.saveService({ name: 'Beta', path: '/tmp/b' });
  assert.deepEqual(cyc, { ok: false, error: 'err.cycle' });
  assert.equal(h.db.services.length, 1);
  assert.equal(h.calls.saveDb, 2);
  /* 更新成环：恢复旧对象 */
  const upd = h.svc.saveService({ id, name: 'Alpha3', path: '/tmp/a3' });
  assert.deepEqual(upd, { ok: false, error: 'err.cycle' });
  assert.equal(h.db.services[0].name, 'Alpha2');
  assert.equal(h.calls.saveDb, 2);
  h.setCycle(false);
  /* 直存：不写审计 */
  const beforeAudit = h.calls.audit.length;
  const d = h.svc.saveServiceDirect({ name: 'Direct', path: '/tmp/d' });
  assert.equal(d.ok, true);
  assert.equal(d.service.name, 'Direct');
  assert.equal(h.db.services.length, 2);
  assert.equal(h.calls.audit.length, beforeAudit);
  const d2 = h.svc.saveServiceDirect({ name: 'Direct2', path: '/tmp/d2', id: 'custom-id' });
  assert.equal(d2.ok, true);
  assert.equal(d2.service.id, 'custom-id');
  h.setCycle(true);
  const beforeLen = h.db.services.length;
  assert.deepEqual(h.svc.saveServiceDirect({ name: 'Cycle', path: '/tmp/c' }), { ok: false, error: 'err.cycle' });
  assert.equal(h.db.services.length, beforeLen);
});

test('archive/delete/releaseServiceResources 与 getLogs/clearLogs', async () => {
  const h = mk();
  assert.deepEqual(h.svc.archiveService({ id: 'nope' }), { ok: false, error: 'err.svcNotFound' });
  const r = h.svc.saveService({ name: 'DelSvc', path: '/tmp/del' });
  const id = r.service.id;
  h.maps.running.set(id, { pid: 123, mode: 'embedded' });
  assert.deepEqual(h.svc.archiveService({ id, archived: true }), { ok: false, error: 'err.running' });
  assert.equal(h.svc.archiveService({ id, archived: true, x: 1 }).ok, false);
  h.maps.running.delete(id);
  assert.deepEqual(h.svc.archiveService({ id, archived: true }), { ok: true });
  assert.equal(h.db.services[0].archived, true);
  assert.ok(h.db.services[0].updatedAt > 0);
  /* 资源回收清理各 Map + 定时器 + batcher + metrics.prev */
  const timer = setInterval(() => {}, 60000); timer.unref();
  h.db.services.push({ id: 'other', dependsOn: [id] });
  h.db.profiles.push({ id: 'pf1', serviceIds: [id, 'other'] });
  h.db.lastRunning.push(id);
  h.maps.running.set(id, { pid: 456, mode: 'embedded' });
  for (const k of ['logBuf', 'logWriteQ', 'logWriteDepth', 'exiting', 'errClusters', 'clusterDirty', 'llmSessions',
    'healthState', 'healthHistory', 'alertState', 'urlState', 'urlTail', 'lastMetrics', 'metricsHistory', 'metricsPrev'])
    h.maps[k].set(id, k === 'healthTimers' ? 1 : (k === 'errClusters' ? new Map() : 'v'));
  h.maps.healthTimers.set(id, timer);
  h.maps.healthTimeouts.set(id, timer);
  h.maps.healthGen.set(id, 3);
  const fChat = path.join(h.analysis, id + '-chat.json');
  const fLog = path.join(h.logs, id + '.log');
  const fAna = path.join(h.analysis, id + '.json');
  for (const f of [fChat, fLog, fAna]) fs.writeFileSync(f, '{}');
  const del = h.svc.deleteService({ id });
  assert.deepEqual(del, { ok: true });
  assert.deepEqual(h.calls.kill, [456]);
  assert.equal(h.calls.broadcast, 1);
  assert.ok(h.calls.cancel.includes(id));
  assert.equal(h.maps.running.has(id), false);
  assert.equal(h.db.services.some(s => s.id === id), false);
  assert.deepEqual(h.db.services[0].dependsOn, []);
  assert.deepEqual(h.db.profiles[0].serviceIds, ['other']);
  assert.deepEqual(h.db.lastRunning, []);
  assert.ok(h.logBatcher.discarded.includes(id));
  assert.equal(h.maps.healthTimers.has(id), false);
  assert.equal(h.maps.healthTimeouts.has(id), false);
  assert.equal(h.maps.healthGen.has(id), false);
  for (const k of ['logBuf', 'logWriteQ', 'logWriteDepth', 'exiting', 'errClusters', 'clusterDirty', 'llmSessions',
    'healthState', 'healthHistory', 'alertState', 'urlState', 'urlTail', 'lastMetrics', 'metricsHistory', 'metricsPrev'])
    assert.equal(h.maps[k].has(id), false, k);
  assert.deepEqual(h.calls.audit.at(-1), ['service.delete', 'DelSvc']);
  for (const f of [fChat, fLog, fAna]) assert.equal(await waitFor(() => !fs.existsSync(f)), true, f);
  assert.deepEqual(h.svc.deleteService({ id: 'bad id' }), { ok: false, error: 'invalid id' });
  /* getLogs / clearLogs */
  assert.deepEqual(h.svc.getServiceLogs('none'), []);
  const id2 = h.svc.saveService({ name: 'Logs', path: '/tmp/logs' }).service.id;
  h.maps.logBuf.set(id2, { toArray: () => [{ text: 'hello' }] });
  assert.deepEqual(h.svc.getServiceLogs(id2), [{ text: 'hello' }]);
  h.maps.logBuf.set(id2, { toArray: () => [] });
  h.maps.errClusters.set(id2, new Map());
  h.maps.clusterDirty.set(id2, true);
  const aFile = path.join(h.analysis, id2 + '.json');
  fs.writeFileSync(aFile, 'x');
  const beforeDiscard = h.logBatcher.discarded.length;
  assert.deepEqual(h.svc.clearServiceLogs(id2), { ok: true });
  assert.equal(h.maps.logBuf.has(id2), false);
  assert.equal(h.maps.errClusters.has(id2), false);
  assert.equal(h.maps.clusterDirty.has(id2), false);
  assert.equal(h.logBatcher.discarded.length, beforeDiscard + 1);
  const logFile2 = path.join(h.logs, id2 + '.log');
  assert.equal(await waitFor(() => {
    try { return !fs.existsSync(aFile) && fs.readFileSync(logFile2, 'utf8') === ''; } catch { return false; }
  }), true);
  assert.deepEqual(h.svc.clearServiceLogs('../escape'), { ok: true });
});

test('方案 / 工作区 / applyProfileById（拓扑顺序、停其他、成环保护）', () => {
  const h = mk();
  assert.deepEqual(h.svc.saveProfile({ name: '  ' }), { ok: false, error: 'pr.errName' });
  const pf = h.svc.saveProfile({ name: ' P ', serviceIds: ['a', 1] });
  assert.equal(pf.ok, true);
  assert.ok(pf.profile.id);
  assert.equal(pf.profile.name, 'P');
  assert.deepEqual(pf.profile.serviceIds, ['a']);
  const pf2 = h.svc.saveProfile({ id: pf.profile.id, name: 'P2' });
  assert.equal(pf2.profile.name, 'P2');
  assert.equal(h.db.profiles.length, 1);
  assert.equal(h.svc.deleteProfile({ id: 'missing' }).ok, false);
  assert.equal(h.svc.deleteProfile({ id: pf.profile.id }).ok, true);
  assert.equal(h.db.profiles.length, 0);
  /* 工作区 */
  assert.deepEqual(h.svc.saveWorkspace({ name: '' }), { ok: false, error: 'ws.errName' });
  const ws = h.svc.saveWorkspace({ name: 'W', layout: 'list', statusFilter: 'running' });
  assert.equal(ws.ok, true);
  assert.equal(ws.workspace.layout, 'list');
  const ws2 = h.svc.saveWorkspace({ id: ws.workspace.id, name: 'W2' });
  assert.equal(ws2.workspace.name, 'W2');
  assert.equal(h.db.workspaces.length, 1);
  assert.equal(h.svc.deleteWorkspace({ id: 'missing' }).ok, false);
  assert.equal(h.svc.deleteWorkspace({ id: ws.workspace.id }).ok, true);
  assert.equal(h.db.workspaces.length, 0);
  /* applyProfileById */
  h.db.services = [{ id: 'a', dependsOn: ['b'] }, { id: 'b', dependsOn: ['a'] }];
  h.db.profiles = [{ id: 'pf', name: 'PF', serviceIds: ['a', 'b'] }];
  h.maps.running.set('out', { pid: 1 });
  assert.deepEqual(h.svc.applyProfileById('nope', true), { ok: false, error: 'err.profileNotFound' });
  const cyc = h.svc.applyProfileById('pf', true);
  assert.deepEqual(cyc, { ok: false, error: 'err.cycle' });
  assert.deepEqual(h.calls.stopped, []);
  assert.deepEqual(h.calls.launched, []);
  h.db.services = [{ id: 'a' }, { id: 'b', dependsOn: ['a'] }, { id: 'arch', archived: true }, { id: 'out' }];
  h.db.profiles = [{ id: 'pf', name: 'PF', serviceIds: ['a', 'b', 'arch'] }];
  const ap = h.svc.applyProfileById('pf', true);
  assert.equal(ap.ok, true);
  assert.deepEqual(ap.stopped, ['out']);
  assert.deepEqual(ap.started, ['a', 'b']);
  assert.deepEqual(h.calls.stopped, ['out']);
  assert.deepEqual(h.calls.launched, ['a', 'b']);
  assert.ok(h.calls.audit.some(x => x[0] === 'profile.apply' && x[1].startsWith('PF (+2/-1)')));
  /* stopOthers=false 不停其他；已在运行的不重复启动 */
  h.calls.stopped = []; h.calls.launched = [];
  h.maps.running.set('out', { pid: 1 });
  h.maps.running.set('a', { pid: 2 });
  const ap2 = h.svc.applyProfileById('pf', false);
  assert.deepEqual(ap2.stopped, []);
  assert.deepEqual(ap2.started, ['b']);
  assert.deepEqual(h.calls.stopped, []);
  assert.deepEqual(h.calls.launched, ['b']);
});

test('system:selfcheck 与 examples:create', async () => {
  const h = mk({ which: { node: '/usr/bin/node', python: '/usr/bin/python', pwsh: '/usr/bin/pwsh' } });
  h.db.terminals = [{ id: 't1' }];
  const sc = await h.svc.selfCheck();
  assert.equal(sc.platform, 'win32');
  assert.equal(sc.arch, 'x64');
  assert.equal(sc.version, '9.9.9');
  assert.equal(sc.node, '/usr/bin/node');
  assert.equal(sc.npm, null);
  assert.equal(sc.wsl, null);
  assert.equal(sc.pwsh, '/usr/bin/pwsh');
  assert.equal(sc.python, '/usr/bin/python');
  assert.equal(sc.pty, false);
  assert.equal(sc.fts, true);
  assert.equal(sc.terminals, 1);
  assert.equal(sc.ollama, 'http://localhost:11434/v1');
  assert.ok(!Number.isNaN(Date.parse(sc.time)));
  const hf = mk({ platform: 'linux', which: {}, fetchFn: async () => { throw new Error('down'); } });
  const sc2 = await hf.svc.selfCheck();
  assert.equal(sc2.platform, 'linux');
  assert.equal(sc2.wsl, null);
  assert.equal(sc2.python, null);
  assert.equal(sc2.ollama, null);
  /* 示例创建 */
  assert.deepEqual(await h.svc.createExamples(123), { ok: false, error: 'ex.errDir' });
  assert.deepEqual(await h.svc.createExamples(path.join(h.tmp, 'no-such-dir')), { ok: false, error: 'an.noAccess' });
  const file = path.join(h.tmp, 'afile.txt');
  fs.writeFileSync(file, 'x');
  assert.deepEqual(await h.svc.createExamples(file), { ok: false, error: 'an.notDir' });
  const parent = path.join(h.tmp, 'examples');
  fs.mkdirSync(parent, { recursive: true });
  const r = await h.svc.createExamples(parent);
  assert.equal(r.ok, true);
  assert.deepEqual(r.created, ['hello-node', 'hello-python']);
  assert.equal(r.dir, parent);
  assert.equal(fs.existsSync(path.join(parent, 'hello-node', 'package.json')), true);
  assert.equal(fs.existsSync(path.join(parent, 'hello-node', 'index.js')), true);
  assert.equal(fs.existsSync(path.join(parent, 'hello-python', 'app.py')), true);
  assert.equal(h.db.services.length, 2);
  assert.ok(h.db.services[0].name.includes('hello-node'));
  assert.equal(h.db.services[0].health.port, 3100);
  assert.ok(h.db.services[1].name.includes('hello-python'));
  assert.equal(h.db.services[1].health.port, 3200);
  assert.deepEqual(h.calls.audit.at(-1), ['examples.create', 'hello-node,hello-python']);
  /* 无 node/python 时创建空列表 */
  const hn = mk({ which: {}, tmp: h.tmp });
  const rn = await hn.svc.createExamples(parent);
  assert.deepEqual(rn, { ok: true, created: [], dir: parent });
  assert.deepEqual(hn.calls.audit.at(-1), ['examples.create', '']);
});

test('核心 IPC（N60）：audit:get/clear、i18n:get、workspace:newWindow、migrate:*、e2e:* 与通道注册', async () => {
  const opened = [];
  const h = mk({ deps: {
    e2e: true,
    loadI18n: () => ({ 'zh-CN': { a: '甲' }, en: { a: 'A' } }),
    resolvedLang: () => 'en',
    openNewWindow: wsId => { opened.push(wsId); return { ok: true, wsId }; },
  } });
  try {
    const handlers = {};
    h.svc.registerIpc((ch, fn) => { handlers[ch] = fn; });
    for (const ch of ['audit:get', 'audit:clear', 'i18n:get', 'workspace:newWindow', 'migrate:scan', 'migrate:import', 'e2e:seed', 'e2e:seedProposals', 'e2e:benchLogs'])
      assert.equal(typeof handlers[ch], 'function', ch);
    /* 审计查询与清空 */
    h.db.audit = Array.from({ length: 305 }, (_, i) => ({ i }));
    assert.equal(h.svc.getAudit().length, 300);
    assert.equal(h.svc.getAudit()[0].i, 0);
    const saves0 = h.calls.saveDb;
    assert.deepEqual(h.svc.clearAudit(), { ok: true });
    assert.deepEqual(h.db.audit, []);
    assert.equal(h.calls.saveDb, saves0 + 1);
    /* i18n 与 新窗口 */
    assert.deepEqual(h.svc.getI18n(), { dict: { 'zh-CN': { a: '甲' }, en: { a: 'A' } }, lang: 'en' });
    assert.deepEqual(h.svc.newWindow('w9'), { ok: true, wsId: 'w9' });
    assert.deepEqual(h.svc.newWindow(''), { ok: true, wsId: '' });
    assert.deepEqual(opened, ['w9', '']);
    /* migrate:scan 参数校验（不实际 spawn） */
    assert.deepEqual(h.svc.migrateScan({}), { ok: false, error: 'mg.errPath' });
    assert.deepEqual(await h.svc.migrateScan({ kind: 'compose' }), { ok: false, error: 'mg.errPath' });
    assert.deepEqual(await handlers['migrate:scan'](null, { kind: 'supervisor' }), { ok: false, error: 'mg.errPath' });
    /* migrate:import 有效项写入、无效项跳过、计数与审计 */
    const imp = await h.svc.migrateImport({ items: [
      { name: 'Imp A', cwd: h.tmp, cmd: 'echo a', type: 'generic', source: 'pm2', port: 4321 },
      { name: 'bad' },
    ] });
    assert.deepEqual(imp, { ok: true, n: 1 });
    assert.equal(h.db.services.length, 1);
    assert.equal(h.db.services[0].name, 'Imp A');
    assert.equal(h.db.services[0].health.port, 4321);
    assert.equal(h.db.services[0].note, '导入自 pm2');
    assert.deepEqual(h.calls.audit.at(-1), ['migrate.import', '1/2']);
    /* e2e:seed 与 e2e:seedProposals */
    const seeded = await handlers['e2e:seed'](null, { name: 'e2e-svc', path: h.tmp });
    assert.equal(seeded.ok, true);
    assert.equal(seeded.service.name, 'e2e-svc');
    const sp = handlers['e2e:seedProposals'](null, { n: 50 });
    assert.deepEqual(sp, { ok: true, n: 10 });
    assert.equal(h.db.agentProposals.length, 10);
    assert.equal(h.db.agentProposals[0].serviceId, h.db.services[0].id);
    assert.equal(h.db.agentProposals[0].status, 'pending');
    assert.deepEqual(handlers['e2e:seedProposals'](null, {}), { ok: true, n: 2 });
    /* [N118 R296] e2e:benchLogs 填充日志环（默认 100、上限 5000、不写盘） */
    const bl = handlers['e2e:benchLogs'](null, { n: 10000, serviceId: 'bench1' });
    assert.deepEqual(bl, { ok: true, serviceId: 'bench1', n: 5000 });
    assert.equal(h.svc.getServiceLogs('bench1').length, 3000);
    const blDefault = handlers['e2e:benchLogs'](null, {});
    assert.equal(blDefault.ok, true); assert.equal(blDefault.n, 100); assert.ok(blDefault.serviceId.startsWith('e2e-bench-'));
  } finally { try { fs.rmSync(h.tmp, { recursive: true, force: true }); } catch {} }
});

test('核心 IPC（N60）：无 e2e 标记时不注册 e2e 通道', () => {
  const h = mk();
  try {
    const handlers = {};
    h.svc.registerIpc((ch, fn) => { handlers[ch] = fn; });
    assert.equal(handlers['e2e:seed'], undefined);
    assert.equal(handlers['e2e:seedProposals'], undefined);
    assert.equal(handlers['e2e:benchLogs'], undefined);
    assert.equal(typeof handlers['audit:get'], 'function');
  } finally { try { fs.rmSync(h.tmp, { recursive: true, force: true }); } catch {} }
});
