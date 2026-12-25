/** [N54] 应用生命周期编排领域服务单测：scripts/lifecycle-service.js */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createLifecycleService } = require('../../scripts/lifecycle-service.js');

const flush = async () => { await new Promise(r => setTimeout(r, 0)); await new Promise(r => setTimeout(r, 0)); };

function mk(overrides = {}) {
  const calls = {
    quit: 0, exit: [], steps: [], intervals: [], timeouts: [], unref: 0, sleep: [],
    createWindow: [], tray: 0, resetTray: 0, shortcuts: 0, login: 0, restore: 0,
    metrics: 0, lan: 0, api: 0, fed: 0, surface: 0, leaseLoad: 0, leaseSave: 0,
    save: [], saveDbArg: [], stopAll: 0, unregister: 0, crash: [], updates: 0,
    post: [], terminated: 0, prevent: 0, smokeCtx: null, benchCtx: null, show: [], focus: [],
    mirrorWatch: 0, otel: 0, gossip: 0,
  };
  const state = { quitting: false };
  const app = new EventEmitter();
  app.quit = () => { calls.quit++; };
  app.exit = code => calls.exit.push(code);
  app.whenReady = () => Promise.resolve();
  app.requestSingleInstanceLock = overrides.lock || (() => true);
  const windows = overrides.windows || new Set();
  const db = overrides.db || { services: [], lastRunning: [] };
  const running = overrides.running || new Map([['s1', {}], ['s2', {}]]);
  const leases = overrides.leases || new Map();
  const fts = overrides.fts || { ready: true, worker: { postMessage: m => calls.post.push(m), terminate: () => { calls.terminated++; } } };
  const svc = createLifecycleService({
    app, E2E: !!overrides.E2E, SMOKE: !!overrides.SMOKE, BENCH: !!overrides.BENCH, appDir: '/app-dir',
    windows, globalShortcut: { unregisterAll: () => { calls.unregister++; } },
    getQuitting: () => state.quitting, setQuitting: v => { state.quitting = v; },
    sleep: ms => { calls.sleep.push(ms); return Promise.resolve(); },
    writeCrash: (k, v) => calls.crash.push([k, v]),
    migrateLegacyUserData: () => calls.steps.push('migrate'),
    initStorage: async () => { calls.steps.push('init'); },
    vaultInit: async () => { calls.steps.push('vault'); },
    normalizeBioCreds: () => calls.steps.push('bio'),
    credStateLoad: () => calls.steps.push('cred'),
    refreshPlugins: () => calls.steps.push('plugins'),
    ftsStart: () => calls.steps.push('fts'),
    fts, persistClusters: () => calls.steps.push('clusters'),
    getDb: () => db, saveDb: immediate => { calls.save.push(immediate); return overrides.saveDb ? overrides.saveDb(immediate) : Promise.resolve(); },
    running,
    createWindow: id => { calls.createWindow.push(id); calls.steps.push('window'); windows.add({ id, isVisible: () => true, show() {}, focus() {} }); },
    buildTray: overrides.buildTray || (() => { calls.tray++; calls.steps.push('tray'); }),
    resetTray: () => { calls.resetTray++; calls.steps.push('resetTray'); },
    rebuildShortcuts: () => { calls.shortcuts++; calls.steps.push('shortcuts'); },
    applyLoginItem: () => { calls.login++; calls.steps.push('login'); },
    restoreLastRunning: () => { calls.restore++; calls.steps.push('restore'); },
    startMetricsServer: () => { calls.metrics++; calls.steps.push('metrics'); },
    startLanServer: () => { calls.lan++; calls.steps.push('lan'); },
    startApiServer: () => { calls.api++; calls.steps.push('api'); },
    startFed: () => { calls.fed++; calls.steps.push('fed'); },
    syncMirrorWatch: () => { calls.mirrorWatch++; calls.steps.push('mirrorWatch'); },
    fedHubLoop: () => {}, fedGossipLoop: () => { calls.gossip++; }, setupOpenTelemetry: () => { calls.otel++; },
    surfaceCheck: () => { calls.surface++; calls.steps.push('surface'); },
    fedLeaseLoad: () => { calls.leaseLoad++; calls.steps.push('leaseLoad'); },
    fedLeaseSave: () => { calls.leaseSave++; },
    fedLeases: leases, fedSelfName: () => 'self',
    autoUpdater: overrides.autoUpdater === undefined ? { checkForUpdates: () => { calls.updates++; return Promise.resolve(); } } : overrides.autoUpdater,
    stopAllEmbedded: () => { calls.stopAll++; calls.steps.push('stopAll'); },
    suiteDeps: { probe: 1 },
    platform: overrides.platform || 'win32',
    setTimeoutFn: (fn, ms) => { calls.timeouts.push({ fn, ms }); return { unref() {} }; },
    setIntervalFn: (fn, ms) => { calls.intervals.push({ fn, ms }); return { unref() { calls.unref++; } }; },
    runSmokeFn: ctx => { calls.smokeCtx = ctx; return 'smoke-ok'; },
    runBenchFn: overrides.runBenchFn || (ctx => { calls.benchCtx = ctx; return 'bench-ok'; }),
  });
  return { svc, app, calls, state, windows, db, running, leases, fts };
}

test('boot：单实例锁拒绝直接退出；E2E/BENCH 跳过锁并装配监听', () => {
  const denied = mk({ lock: () => false });
  denied.svc.boot();
  assert.equal(denied.calls.quit, 1);
  assert.equal(denied.app.listenerCount('before-quit'), 0);

  const ok = mk();
  ok.svc.boot();
  assert.equal(ok.calls.quit, 0);
  assert.equal(ok.app.listenerCount('second-instance'), 1);
  assert.equal(ok.app.listenerCount('before-quit'), 1);

  let lockCalls = 0;
  const e2e = mk({ E2E: true, lock: () => { lockCalls++; return false; } });
  e2e.svc.boot();
  assert.equal(lockCalls, 0);
  assert.equal(e2e.calls.quit, 0);
  assert.equal(e2e.app.listenerCount('before-quit'), 1);

  const bench = mk({ BENCH: true, lock: () => { lockCalls++; return false; } });
  bench.svc.boot();
  assert.equal(lockCalls, 0);
  assert.equal(bench.calls.quit, 0);
});

test('main：正常启动序列、定时器、激活与第二实例', async () => {
  const env = mk();
  env.svc.boot();
  await flush();
  assert.deepEqual(env.calls.steps, ['migrate', 'init', 'vault', 'bio', 'cred', 'plugins', 'fts',
    'window', 'tray', 'shortcuts', 'login', 'metrics', 'lan', 'api', 'fed', 'mirrorWatch', 'surface', 'leaseLoad']);
  assert.equal(env.calls.mirrorWatch, 1);
  assert.deepEqual(env.calls.createWindow, ['']);
  assert.deepEqual(env.calls.intervals.map(x => x.ms), [10000, 30000, 5000, 20000]);
  assert.equal(env.calls.unref, 4);
  env.calls.intervals.find(x => x.ms === 5000).fn();
  assert.equal(env.calls.gossip, 1);
  assert.equal(env.calls.otel, 1);
  assert.deepEqual(env.calls.timeouts.map(x => x.ms), [10000, 1500]);

  env.calls.timeouts[0].fn();
  assert.equal(env.calls.updates, 1);
  env.calls.timeouts[1].fn();
  assert.equal(env.calls.restore, 1);

  /* 租约续期定时器：到期且本地持有且运行中才续期 */
  const leases = new Map([
    ['peer|s1', { expiresAt: 0, holder: 'self' }],
    ['peer|s2', { expiresAt: 0, holder: 'other' }],
    ['peer|s9', { expiresAt: 0, holder: 'self' }],
    ['s1', { expiresAt: Date.now() + 999999, holder: 'self' }],
  ]);
  env.leases.clear();
  for (const [k, v] of leases) env.leases.set(k, v);
  const before = Date.now();
  env.calls.intervals.find(x => x.ms === 20000).fn();
  assert.equal(env.calls.leaseSave, 1);
  assert.ok(env.leases.get('peer|s1').expiresAt >= before + 60000);
  assert.equal(env.leases.get('peer|s2').expiresAt, 0);
  assert.equal(env.leases.get('peer|s9').expiresAt, 0);

  /* activate：已有窗口不新建；无窗口时新建 */
  env.app.emit('activate');
  assert.deepEqual(env.calls.createWindow, ['']);
  env.windows.clear();
  env.app.emit('activate');
  assert.deepEqual(env.calls.createWindow, ['', '']);

  /* second-instance：隐藏窗口 show + 全部 focus */
  const hidden = { visible: false, isVisible() { return this.visible; }, show() { this.visible = true; env.calls.show.push('hidden'); }, focus() { env.calls.focus.push('hidden'); } };
  const shown = { visible: true, isVisible() { return this.visible; }, show() { env.calls.show.push('shown'); }, focus() { env.calls.focus.push('shown'); } };
  env.windows.add(hidden); env.windows.add(shown);
  env.app.emit('second-instance');
  assert.deepEqual(env.calls.show, ['hidden']);
  assert.deepEqual(env.calls.focus, ['hidden', 'shown']);
});

test('main：托盘异常回退并继续启动；SMOKE/BENCH 分流与上下文字段', async () => {
  const env = mk();
  env.svc.boot();
  await flush();
  assert.ok(env.calls.steps.includes('tray'));

  /* buildTray 抛错：resetTray 后仍继续后续启动 */
  const origWarn = console.warn;
  console.warn = () => {};
  try {
    const bad = mk({ buildTray: () => { throw new Error('no tray'); } });
    bad.svc.boot();
    await flush();
    assert.equal(bad.calls.resetTray, 1);
    assert.equal(bad.calls.metrics, 1);
    assert.equal(bad.calls.shortcuts, 1);
  } finally { console.warn = origWarn; }

  /* SMOKE：sleep 1500 后返回冒烟结果，不建窗/不启动服务 */
  const smoke = mk({ SMOKE: true });
  smoke.svc.boot();
  await flush();
  assert.deepEqual(smoke.calls.sleep, [1500]);
  assert.equal(smoke.calls.surface, 1);
  assert.deepEqual(smoke.calls.createWindow, []);
  assert.equal(smoke.calls.metrics, 0);
  assert.equal(smoke.calls.smokeCtx.db, smoke.db);
  assert.equal(smoke.calls.smokeCtx.probe, 1);
  assert.equal(smoke.calls.smokeCtx.appDir, undefined);
  assert.equal(smoke.calls.smokeCtx.__dirname, '/app-dir');
  assert.equal(smoke.calls.smokeCtx.os, os);
  assert.equal(smoke.calls.smokeCtx.fs, fs);
  assert.equal(smoke.calls.smokeCtx.path, path);
  assert.equal(smoke.calls.intervals.length, 1);

  /* BENCH 失败：记录错误并 app.exit(1) */
  const origErr = console.error;
  const errs = [];
  console.error = (...a) => errs.push(a.join(' '));
  try {
    const bench = mk({ BENCH: true, runBenchFn: async () => { throw new Error('boom'); } });
    bench.svc.boot();
    await flush();
    assert.deepEqual(bench.calls.sleep, [1500]);
    assert.deepEqual(bench.calls.exit, [1]);
    assert.ok(errs.some(x => x.includes('boom')));
  } finally { console.error = origErr; }

  /* 服务入口 runSmoke/runBench 透传上下文 */
  const base = mk();
  const r1 = await base.svc.runSmoke();
  assert.equal(r1, 'smoke-ok');
  const r2 = await base.svc.runBench();
  assert.equal(r2, 'bench-ok');
  assert.equal(base.calls.smokeCtx.__dirname, '/app-dir');
  assert.equal(base.calls.benchCtx.probe, 1);
  assert.equal(base.calls.benchCtx.app, base.app);
});

test('before-quit 两段式退出：FTS 落盘 → 有界保存 lastRunning → 再入放行', async () => {
  const env = mk();
  env.svc.boot();
  await flush();
  env.calls.steps.length = 0;

  /* 第一次：未 quitting → 置 quitting、阻止默认、等待 FTS 落盘与聚类持久化后 app.quit */
  const ev1 = { prevented: false, preventDefault() { this.prevented = true; env.calls.prevent++; } };
  env.app.emit('before-quit', ev1);
  assert.equal(ev1.prevented, true);
  assert.equal(env.state.quitting, true);
  await flush();
  assert.deepEqual(env.calls.post, [{ cmd: 'persist' }]);
  assert.equal(env.calls.terminated, 1);
  assert.deepEqual(env.calls.sleep, [700]);
  assert.ok(env.calls.steps.includes('clusters'));
  assert.equal(env.calls.quit, 1);

  /* 第二次：quitting 且未 flush → 写 lastRunning、阻止默认、saveDb(true) 后 stopAllEmbedded + quit */
  const ev2 = { prevented: false, preventDefault() { this.prevented = true; env.calls.prevent++; } };
  env.app.emit('before-quit', ev2);
  assert.equal(ev2.prevented, true);
  assert.deepEqual(env.db.lastRunning, ['s1', 's2']);
  assert.deepEqual(env.calls.save, [true]);
  await flush();
  assert.equal(env.calls.stopAll, 1);
  assert.equal(env.calls.quit, 2);

  /* 第三次：放行退出，不再 preventDefault，直接 stopAllEmbedded */
  const ev3 = { prevented: false, preventDefault() { this.prevented = true; env.calls.prevent++; } };
  env.app.emit('before-quit', ev3);
  assert.equal(ev3.prevented, false);
  assert.equal(env.calls.stopAll, 2);
  assert.equal(env.calls.quit, 2);
});

test('before-quit：FTS 不可用/异常仍继续退出；saveDb 悬挂时由 sleep 上限放行', async () => {
  /* FTS ready=false：不 postMessage，但 terminate/persistClusters/quit 仍执行 */
  const env = mk();
  env.fts.ready = false;
  env.fts.worker = { postMessage: () => { throw new Error('x'); }, terminate: () => { env.calls.terminated++; } };
  env.svc.boot();
  await flush();
  env.app.emit('before-quit', { preventDefault() { env.calls.prevent++; } });
  await flush();
  assert.deepEqual(env.calls.post, []);
  assert.equal(env.calls.terminated, 1);
  assert.ok(env.calls.steps.includes('clusters'));
  assert.equal(env.calls.quit, 1);

  /* saveDb(true) 永不 resolve：Promise.race 由 sleep(2000) 立即 resolve 放行 quit */
  const stuck = mk({ saveDb: () => new Promise(() => {}) });
  stuck.svc.boot();
  await flush();
  stuck.app.emit('before-quit', { preventDefault() { stuck.calls.prevent++; } });
  await flush();
  assert.equal(stuck.calls.quit, 1);
  stuck.calls.sleep.length = 0;
  stuck.app.emit('before-quit', { preventDefault() { stuck.calls.prevent++; } });
  await flush();
  assert.deepEqual(stuck.calls.save, [true]);
  assert.deepEqual(stuck.calls.sleep, [2000]);
  assert.equal(stuck.calls.stopAll, 1);
  assert.equal(stuck.calls.quit, 2);
});

test('window-all-closed / will-quit 与崩溃处理器接线', () => {
  const env = mk({ platform: 'win32' });
  env.svc.boot();
  env.app.emit('window-all-closed');
  assert.equal(env.calls.quit, 1);
  env.app.emit('will-quit');
  assert.equal(env.calls.unregister, 1);

  const mac = mk({ platform: 'darwin' });
  mac.svc.boot();
  mac.app.emit('window-all-closed');
  assert.equal(mac.calls.quit, 0);

  const h = env.svc.installCrashHandler();
  try {
    assert.equal(typeof h, 'function');
    h(new Error('boom'));
    assert.equal(env.calls.crash.length, 1);
    assert.equal(env.calls.crash[0][0], 'uncaughtException');
    assert.equal(env.calls.crash[0][1].message, 'boom');
    assert.ok(String(env.calls.crash[0][1].stack).includes('boom'));
  } finally { process.removeListener('uncaughtException', h); }
});
