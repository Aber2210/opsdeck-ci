/** [N54] 应用生命周期编排领域服务（自 main.js 迁出）：
 *  单实例锁与 `main()` 装配（second-instance / whenReady 启动序列 / SMOKE·BENCH 分流 / activate /
 *  window-all-closed / before-quit 两段式落盘退出 / will-quit）、`uncaughtException` 崩溃落盘接线，
 *  以及冒烟/基准上下文装配 `buildSuiteCtx` 与运行入口 `runSmoke`/`runBench`。
 *  状态/能力经 deps 注入（getDb/getQuitting/setQuitting 等）；IPC 注册仍留 main.js（P3 迁移）。 */
const os = require('os');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { runSmoke: runSmokeSuite, runBench: runBenchSuite } = require('./smoke-suite.js');

function createLifecycleService(deps) {
  const {
    app, E2E, SMOKE, BENCH, appDir,
    windows, globalShortcut,
    getQuitting, setQuitting,
    sleep, writeCrash,
    migrateLegacyUserData, initStorage, vaultInit, normalizeBioCreds, credStateLoad,
    refreshPlugins, ftsStart, fts, persistClusters, getDb, saveDb, running,
    createWindow, buildTray, resetTray, rebuildShortcuts, applyLoginItem, restoreLastRunning,
    startMetricsServer, startLanServer, startApiServer, startFed, fedHubLoop, fedGossipLoop = () => {}, setupOpenTelemetry = () => {},
    syncMirrorWatch = () => {},
    surfaceCheck, fedLeaseLoad, fedLeaseSave, fedLeases, fedSelfName,
    autoUpdater, stopAllEmbedded,
    suiteDeps = {},
    platform = process.platform,
    setTimeoutFn = (fn, ms) => setTimeout(fn, ms),
    setIntervalFn = (fn, ms) => setInterval(fn, ms),
    runSmokeFn = runSmokeSuite,
    runBenchFn = runBenchSuite,
  } = deps;

  function buildSuiteCtx() {
    return Object.assign({ db: getDb(), os, crypto, fs, path, __dirname: appDir, app }, suiteDeps);
  }
  async function runSmoke() { return runSmokeFn(buildSuiteCtx()); }
  async function runBench() { return runBenchFn(buildSuiteCtx()); }

  function main() {
    app.on('second-instance', () => { for (const w of windows) { if (!w.isVisible()) w.show(); w.focus(); } });
    app.whenReady().then(async () => {
      migrateLegacyUserData();
      await initStorage();
      await vaultInit();
      normalizeBioCreds();                          /* [v14.1 P7] 单凭据迁移 */
      credStateLoad();                              /* [v14.1 P8] 锁定状态跨重启保持 */
      refreshPlugins();
      ftsStart();                                   /* worker 异步就绪 */
      setIntervalFn(persistClusters, 10000).unref?.();
      if (SMOKE) { surfaceCheck(); await sleep(1500); return runSmoke(); }   /* [N113 R291] 冒烟前先写 surface 副作用文件 */
      if (BENCH) { await sleep(1500); try { return await runBench(); } catch (e) { console.error('[LSM-BENCH] 失败：', e.message); app.exit(1); } }   /* [缺陷 #12] 接住异步失败并落退出码（原静默拒绝→挂起） */
      createWindow('');
      try { buildTray(); } catch (e) { resetTray(); console.warn('[LSM] 托盘不可用：', e.message); }
      rebuildShortcuts();
      applyLoginItem();
      startMetricsServer();
      startLanServer();
      startApiServer();
      startFed();
      syncMirrorWatch();                           /* [N63] market.watch → 15min 镜像巡检定时器 */
      setIntervalFn(fedHubLoop, 30000).unref?.();
      setIntervalFn(fedGossipLoop, 5000).unref?.();   /* [N130 R230] gossip v2 5s 定向增量 + 失联检测 */
      setupOpenTelemetry();                       /* [N117 R263] OTLP 主开关：日志/trace 15s 与 metrics 30s 统一编排 */
      surfaceCheck();                               /* [v14] 注册完整性自检（缺失即显式失败） */
      fedLeaseLoad();
      setIntervalFn(() => { fedLeaseSave(); for (const [k, v] of [...fedLeases]) if (v.expiresAt < Date.now() && v.holder === fedSelfName() && running.has(k.includes('|') ? k.slice(k.indexOf('|') + 1) : k)) { v.expiresAt = Date.now() + 60000; } }, 20000).unref?.();
      if (autoUpdater) setTimeoutFn(() => autoUpdater.checkForUpdates().catch(() => {}), 10000);
      setTimeoutFn(() => restoreLastRunning(), 1500);
      app.on('activate', () => { if (windows.size === 0) createWindow(''); });
    });
    app.on('window-all-closed', () => { if (platform !== 'darwin') app.quit(); });
    let quitFlushed = false;   /* [F-23] 二段式防重入：flush 只做一次，再入即放行 quit */
    app.on('before-quit', e => {
      if (!getQuitting()) {                          /* 两段式退出：先等 worker 落盘 */
        e.preventDefault();
        setQuitting(true);
        (async () => {
          try { if (fts.worker && fts.ready) { fts.worker.postMessage({ cmd: 'persist' }); await sleep(700); } } catch {}
          try { fts.worker && fts.worker.terminate(); } catch {}
          persistClusters();
          app.quit();
        })();
        return;
      }
      if (!quitFlushed) {
        /* [F-23] preventDefault + 有界等待（≤2s race）await saveDb(true) 后 app.quit()——原直接
           saveDb(true) 即放行退出，单飞链异步写与进程退出竞争，lastRunning/审计可能未刷盘 */
        const db = getDb();
        db.lastRunning = [...running.keys()];
        e.preventDefault();
        quitFlushed = true;
        Promise.race([Promise.resolve(saveDb(true)), sleep(2000)]).then(() => { stopAllEmbedded(); app.quit(); });
        return;
      }
      stopAllEmbedded();
    });
    app.on('will-quit', () => globalShortcut.unregisterAll());
  }

  function boot() {
    if (!E2E && !BENCH && !app.requestSingleInstanceLock()) app.quit();
    else main();
  }

  function installCrashHandler() {
    const onUncaught = err => { writeCrash('uncaughtException', { message: err.message, stack: err.stack }); };
    process.on('uncaughtException', onUncaught);
    return onUncaught;
  }

  return { main, boot, installCrashHandler, buildSuiteCtx, runSmoke, runBench };
}

module.exports = { createLifecycleService };
