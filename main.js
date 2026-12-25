/**
 * OpsDeck v15.0.2 · 主进程（原 Local Service Manager）
 * v6 全部能力 + 告警DSL/历史/静默 + 聚类持久化/LLM多轮/出站脱敏 + PR集成/schema版本/审计
 * + FTS worker分片 + REST API + 插件市场安装 + 冒烟套件 + 卡片设置
 */
const { app, BrowserWindow, Tray, Menu, ipcMain, dialog, shell, nativeImage, globalShortcut, crashReporter } = require('electron');
const { resolveHeadlessFlags } = require('./scripts/headless-lib.js');   /* [N113 R264] SMOKE/BENCH/E2E 旗标统一 */
const { e2e: E2E, smoke: SMOKE, bench: BENCH, headless: HEADLESS, tag: HEADLESS_TAG, userDataPrefix: HEADLESS_PREFIX } = resolveHeadlessFlags(process.env, process.argv);
const path = require('path');
const os = require('os');
const fs = require('fs');
const { spawnSync } = require('child_process');
const { createWhichSync } = require('./scripts/which-lib.js');   /* [N125] PATH 探测缓存归位工具库 */
const whichSync = createWhichSync({ spawnSync });
if (HEADLESS) {
  try {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), HEADLESS_PREFIX));
    app.setPath('userData', tmp);          /* 必须在 ready 前调用 */
    console.log(`[LSM-${HEADLESS_TAG}] userData → ${tmp}`);
  } catch (e) { console.warn('[LSM-E2E] userData 隔离失败：', e.message); }
}
try { crashReporter.start({ uploadToServer: false }); } catch (e) { console.warn('[LSM] crashReporter:', e.message); }
let ptyMod = null;
try { ptyMod = require('node-pty'); } catch (e) { console.warn('[LSM] node-pty 不可用：', e.message); }
let autoUpdater = null;
try {
  if (app.isPackaged) {
    autoUpdater = require('electron-updater').autoUpdater;
    autoUpdater.autoDownload = true;
    autoUpdater.on('update-downloaded', info => send('update:status', { event: 'downloaded', version: info && info.version }));
    autoUpdater.on('error', err => send('update:status', { event: 'error', message: String(err && err.message || err) }));
  }
} catch (e) { console.warn('[LSM] electron-updater 不可用：', e.message); }
const windows = new Set();
let focusWindow = null, quitting = false;

const sleep = ms => new Promise(r => setTimeout(r, ms));
function send(ch, payload) { for (const w of windows) if (!w.isDestroyed()) w.webContents.send(ch, payload); }
function anyWin() { return (focusWindow && !focusWindow.isDestroyed()) ? focusWindow : ([...windows][0] || null); }
/* ==================== 工具：净化 / 钳制 / 脱敏 ==================== */
/* [E-07] 通用纯函数单源化（原 9 段内联实现迁 scripts/util-lib.js） */
const { sanitizeDeep, coercePort, normalizeFederationManual, redactText, toWslPath, packageHashOf, extractLsmAction, writeJsonAtomic, eqToken } = require('./scripts/util-lib.js');   /* [E-07] 通用纯函数单源（N67 normalizeMarketMirrors 随引导外移） */
const { closeHttpServer, listenHttp } = require('./scripts/http-lifecycle-lib.js');   /* [N123] HTTP 服务生命周期工具（原内联 main.js） */
const { normalizeService, normalizeFedProfile, isValidServiceId, uuid } = require('./scripts/normalize-lib.js');   /* [E-07] 数据归一层单源（N67 默认值/归一化随引导外移） */
/* [R309/N71] SSRF 防线接线（safe-url-lib，docs/07 威胁模型）：出站 URL 协议/凭据约束 +
 * DNS 解析后私网/回环校验 + 连接期 lookup 锁定；默认拒绝内网/回环，设置 ssrf.allowPrivate 显式放行 */
const { assertSafeUrl, createSafeFetch } = require('./scripts/safe-url-lib.js');
const { verifyPluginDir } = require('./scripts/plugin-verify-lib.js');   /* [F-05] 插件完整性核验单源 */
const ssrfAllowPrivate = () => !!(db && db.settings && db.settings.ssrf && db.settings.ssrf.allowPrivate);
function outboundOk(u) {
  const r = assertSafeUrl(u, { allowPrivate: ssrfAllowPrivate() });
  if (!r.ok) console.warn('[LSM-SSRF] 出站拦截：' + r.error + ' ← ' + String(u).slice(0, 100));
  return r.ok;
}
const safeFetch = createSafeFetch({ allowPrivate: ssrfAllowPrivate });   /* [N71] 出站请求统一入口（DNS 锁定 + 重定向拒绝） */
const { clampNum, sloSnapshot } = require('./scripts/alert-lib.js');   /* [E-02/N30] 纯函数单源（告警求值/文案已在 scripts/alert-service.js；N67 normalizeAlert 随引导外移） */
/* ==================== i18n / 存储 / 审计引导 ——[N67] 见 scripts/main-bootstrap.js ==================== */
const { createMainBootstrap } = require('./scripts/main-bootstrap.js');
/* [N126 R214] 审计 SIEM 旁路转发（默认关闭；dgram UDP / OTLP HTTP 均无新依赖） */
const { createSiemForwarder, createUdpSender } = require('./scripts/siem-lib.js');
const siemForwarder = createSiemForwarder({
  getConfig: () => db.settings || {},
  sendUdp: createUdpSender(require('dgram')),
  fetchFn: safeFetch,
  hostname: os.hostname(),
  logger: console,
});
const bootstrap = createMainBootstrap({ app, dialog, __dirname, getDb: () => db, setDb: v => { db = v; }, onAudit: entry => siemForwarder.forward(entry) });
let db = bootstrap.defaultDb;
const { t, loadI18n, resolvedLang, initStorage, migrateLegacyUserData, saveDb, auditLog,
  iconsDir, logsDir, crashDir, pluginsDir, gitDir, analysisDir, rollbackFile } = bootstrap;
const HANDLERS = new Map();                  /* [v14] 官方兼容注册表（surface check/弃用共用） */
let otelTraceSpan = (name, fn) => fn();      /* [N117 R283] restSvc 装配后指向 traceSpan（IPC 埋点） */
let deprecations = (() => { try {
  return JSON.parse(fs.readFileSync(path.join(__dirname, 'deprecations.json'), 'utf8')) || {};
} catch { return {}; } })();
function wrapDeprecated(ch, d, fn) {         /* 纯函数（冒烟直测——【D3】修复） */
  return async (ev, ...args) => {
    console.warn(`[LSM-DEPRECATED] ${ch} → ${d.message || ''}（since ${d.since}）`);
    auditLog('ipc.deprecated', ch);
    return fn(ev, ...args);
  };
}
/* [v15 P2][D5] 通道型弃用查映射而非扁平表（schema 与查表结构同构） */
function buildDeprecChannels(dep) {
  const map = {};
  for (const x of (dep && dep.entries) || [])
    if (x.type === 'channel' && x.target && !x.target.startsWith('__')) map[x.target] = x;
  return map;
}
const deprecChannels = buildDeprecChannels(deprecations);
/* [N103] IPC 来源校验：仅主窗口应用页（src/index.html，忽略 ?ws=）可调用；阻断被注入/外部导航 frame */
const { isTrustedSender, allowedPageUrl } = require('./scripts/ipc-guard-lib.js');
const APP_PAGE_URL = allowedPageUrl(__dirname);
function ipcHandle(ch, fn) {
  const d = deprecChannels[ch];
  const base = d ? wrapDeprecated(ch, d, fn) : fn;
  const wrapped = (event, ...args) => {
    if (!isTrustedSender(event, APP_PAGE_URL)) {
      const u = event && event.senderFrame && event.senderFrame.url;
      console.warn('[LSM-IPC] blocked untrusted sender:', ch, String(u || '').slice(0, 160));
      throw new Error('ipc: untrusted sender');
    }
    return otelTraceSpan('ipc:' + ch, () => base(event, ...args));
  };
  HANDLERS.set(ch, wrapped);
  ipcMain.handle(ch, wrapped);   /* 唯一的 ipcMain.handle 注册点 */
}
/* ==================== 内置模板 ——[N67] 数据见 scripts/builtin-templates.js ==================== */
const { BUILTIN_TEMPLATES } = require('./scripts/builtin-templates.js');
/* ==================== 密钥保险库 ——[N58] 领域服务见 scripts/vault-service.js ==================== */
const { createVaultService } = require('./scripts/vault-service.js');
const vaultSvc = createVaultService({
  getDb: () => db, saveDb, t, auditLog,
  vaultFile: () => path.join(app.getPath('userData'), 'vault.lsm'),
});
const { vault, vaultInit, resolveEnvValue } = vaultSvc;
vaultSvc.registerIpc(ipcHandle);                         /* [N58] 领域 IPC 注册迁入服务（vault:*） */
let agentSvc = null;   /* [N53] Agent 提案/动作服务（后置实例化，日志/分析/健康回调延迟委托） */
/* ==================== 日志（缓冲 + 持久化 + 聚类）——[N31] 领域服务见 scripts/log-service.js ==================== */
const { createLogService } = require('./scripts/log-service.js');
const stripAnsiMain = require('./scripts/stripansi-lib.js').stripAnsi;   /* [Q-07] 单源（原内联副本 OSC 语义不一致） */
const logSvc = createLogService({
  getDb: () => db, send, logsDir, analysisDir, isValidServiceId, sanitizeDeep, t,
  dialog, getAnyWin: () => anyWin(), getDownloadsDir: () => app.getPath('downloads') || os.homedir(),
  proposeAction: (...a) => agentSvc.proposeAction(...a),
  onOtlp: (...a) => { if (typeof otlpFeed === 'function') otlpFeed(...a); },
  isQuitting: () => quitting,
});
const { logBuf, logWriteQ, logWriteDepth, LOG_LIMIT, logBatcher, errClusters, clusterDirty,
  ensureClusters, clusterFeed, persistClusters, pushLog, rotateIfNeeded, fts, ftsStart, ftsSearch } = logSvc;
logSvc.registerIpc(ipcHandle);                           /* [N57] 领域 IPC 注册迁入服务（logs:history/saveFile/search） */
/* ==================== 智能分析：聚类查询 + LLM 多轮 ==================== */
/* ---- [N36] 智能分析/LLM 对话领域服务见 scripts/analysis-service.js ---- */
const { createAnalysisService } = require('./scripts/analysis-service.js');
const analysisSvc = createAnalysisService({
  getDb: () => db,
  ensureClusters, logBuf, stripAnsi: stripAnsiMain, redactText,
  sanitizeDeep, isValidServiceId, t, resolveEnvValue, outboundOk,
  extractLsmAction, proposeAction: (...a) => agentSvc.proposeAction(...a),
  send, writeJsonAtomic, analysisDir, fetchFn: safeFetch,
});
const { llmSessions } = analysisSvc;
analysisSvc.registerIpc(ipcHandle);                      /* [N57] 领域 IPC 注册迁入服务（analysis:get/llm/llmReset） */
/* ==================== 启动历史 ——[N39] 领域服务见 scripts/history-service.js ==================== */
const { createHistoryService } = require('./scripts/history-service.js');
const historySvc = createHistoryService({
  getDb: () => db,
  saveDb, uuid, crashDir,
  getAppVersion: () => app.getVersion(),
  outboundOk, redactText, fetchFn: safeFetch,
});
const { recordLaunch, recordExit, writeCrash } = historySvc;
historySvc.registerIpc(ipcHandle);                       /* [N57] 领域 IPC 注册迁入服务（history:get） */
/* ==================== 事件通知（v7：出站脱敏）——[N34] 领域服务见 scripts/notify-service.js ==================== */
const { createNotifyService } = require('./scripts/notify-service.js');
const notifySvc = createNotifyService({
  getDb: () => db,
  resolveEnvValue, outboundOk, redactText, pushLog, t, fetchFn: safeFetch,
});
const { sendWebhook, notifyEvent, sendNtfy } = notifySvc;
/* ==================== 插件沙箱 + 市场 ——[N37] 插件运行时见 scripts/plugin-service.js ==================== */
const { createPluginService } = require('./scripts/plugin-service.js');
const pluginSvc = createPluginService({
  getDb: () => db,
  saveDb, pluginsDir, verifyPluginDir, shell, logsDir,
});
const { pluginSandbox, getPlugins, refreshPlugins } = pluginSvc;
/* ==================== 市场客户端 ==================== */
pluginSvc.registerIpc(ipcHandle);                        /* [N57] 领域 IPC 注册迁入服务（plugins:rescan/openPlugins） */
/* [N59] 市场安装/查询领域服务见 scripts/market-service.js（签名/验签 canonical 仍用同一 canon-lib） */
const stableStringify = require('./scripts/canon-lib.js').stableStringify;   /* 冒烟 ctx 同源校验用 */
const { topoSortServices } = require('./scripts/dep-lib.js');
const { buildScript } = require('./scripts/build-script-lib.js');   /* [N30] 命令编排纯函数 */
const { pathSet, pathGet, normalizeBaseArray } = require('./scripts/config-diff-lib.js');   /* [N30] 配置差异/路径纯函数（serviceDiff/detectConflicts 随 N45 迁入 config-service） */
/* ==================== 进程运行 / 依赖拓扑 / Docker ——[N52] 领域服务见 scripts/process-service.js ==================== */
const asQuote = s => '"' + String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"';
const { createProcessService } = require('./scripts/process-service.js');
const processSvc = createProcessService({
  getDb: () => db, send, t, pushLog, rotateIfNeeded, sanitizeDeep,
  resolveEnvValue, whichSync, asQuote, ptyMod, vault,
  recordLaunch, recordExit, notifyEvent,
  evalEventAlerts: (...a) => alertSvc.evalEventAlerts(...a),
  startHealth: (...a) => healthSvc.startHealth(...a),
  stopHealth: (...a) => healthSvc.stopHealth(...a),
  waitReady: (...a) => healthSvc.waitReady(...a),
  cancelAutoRestart: (...a) => healthSvc.cancelAutoRestart(...a),
  maybeAutoRestart: (...a) => healthSvc.maybeAutoRestart(...a),
  startMetrics: (...a) => metricsSvc.startMetrics(...a),
  stopMetrics: (...a) => metricsSvc.stopMetrics(...a),
  getMetricsPrev: () => metricsSvc.metrics.prev,
  getMetricsHistory: () => metricsSvc.metricsHistory,
});
const { running, exiting, urlState, urlTail, broadcastStatus, launchServiceById, stopServiceById,
  startAllRunning, stopAllRunning, stopAllEmbedded, killTree } = processSvc;

/* ---- [N38] 市场客户端领域服务见 scripts/market-client.js ---- */
const { createMarketClient } = require('./scripts/market-client.js');
const marketClient = createMarketClient({
  getDb: () => db,
  outboundOk,
  getUserData: () => app.getPath('userData'),
  fetchFn: safeFetch,
});
const { marketOrigins, marketHeaders, fetchAny, fetchBufAny, marketCacheDir } = marketClient;
/* ---- [N59] 插件安装/市场查询领域服务见 scripts/market-service.js ---- */
const { createMarketService } = require('./scripts/market-service.js');
const marketSvc = createMarketService({
  getDb: () => db, saveDb, t, auditLog, outboundOk, sanitizeDeep,
  fetchAny, fetchBufAny, marketHeaders, marketCacheDir, pluginsDir,
  pluginSandbox, refreshPlugins, fetchFn: safeFetch,
  marketOrigins, isQuarantined: marketClient.isQuarantined, quarantineOrigin: marketClient.quarantineOrigin,
  quarantineList: marketClient.quarantineList, clearQuarantine: marketClient.clearQuarantine, sendWebhook,
});
marketSvc.registerIpc(ipcHandle);                    /* [N59/N63] 领域 IPC 注册迁入服务（plugins:install/installFromLock/market:list|check|verifyChain|mirrorCheck|quarantine） */
/* 注册完整性自检（main() 内全部注册之后调用）：判定/副作用文件归位 scripts/surface-check-lib.js（N125） */
const { surfaceCheck: runSurfaceCheck } = require('./scripts/surface-check-lib.js');
function surfaceCheck() {
  return runSurfaceCheck({ handlers: HANDLERS, e2e: E2E, userDataDir: () => app.getPath('userData'), fs, path, console, exit: code => app.exit(code) });
}
/* ==================== 健康探针/自愈——[N32] 领域服务见 scripts/health-service.js ==================== */
const { createHealthService } = require('./scripts/health-service.js');
const healthSvc = createHealthService({
  send,
  getService: id => db.services.find(s => s.id === id),
  getPlugins,
  pluginCall: (name, svc) => pluginSandbox.call(name, svc),
  isRunning: id => running.has(id),
  isQuitting: () => quitting,
  t, ensureClusters, pushLog,
  notifyEvent: (...a) => notifyEvent(...a),
  evalEventAlerts: (...a) => evalEventAlerts(...a),
  proposeAction: (...a) => agentSvc.proposeAction(...a),
  stopServiceById: id => stopServiceById(id),
  launchServiceById: id => launchServiceById(id),
});
const { healthState, healthHistory, healthTimers, healthGen, healthTimeouts, cancelAutoRestart } = healthSvc;
/* ==================== [v7] 告警引擎（DSL / 历史 / 静默）——[N33] 领域服务见 scripts/alert-service.js ==================== */
let fedSvc = null;
const { createAlertService } = require('./scripts/alert-service.js');
const alertSvc = createAlertService({
  getDb: () => db,
  saveDb, auditLog, t, pushLog, errClusters, ensureClusters,
  isRunning: id => running.has(id),
  runningIds: () => [...running.keys()],
  getMetricsHistory: () => metricsHistory,
  getLastMetrics: () => lastMetrics,
  healthHistory, running,
  sendWebhook,
  sendNtfy: (...a) => sendNtfy(...a),
  isQuitting: () => quitting,
  stopServiceById: id => stopServiceById(id),
  launchServiceById: id => launchServiceById(id),
  getFedSock: () => (fedSvc ? fedSvc.getFedSock() : null),
  fedSign: (...a) => (fedSvc ? fedSvc.fedSign(...a) : null),
  fedSelfName: (...a) => (fedSvc ? fedSvc.fedSelfName(...a) : ''),
});
const { alertState, evalThresholdAlerts, evalEventAlerts } = alertSvc;
alertSvc.registerIpc(ipcHandle);                       /* [N57] 领域 IPC 注册迁入服务（slo:get/alerts:parse|history|historyClear|mute） */
/* ==================== 依赖拓扑 + 进程运行 / Docker ——[N52] 领域服务见 scripts/process-service.js ==================== */
function hasCycle() { return topoSortServices(db.services).cycle; }
processSvc.registerIpc(ipcHandle);                   /* [N56] 领域 IPC 注册迁入服务 */

/* ==================== 资源监控 + 历史 + Prometheus ——[N35] 采样服务见 scripts/metrics-service.js ==================== */
const { createMetricsService } = require('./scripts/metrics-service.js');
const metricsSvc = createMetricsService({
  getDb: () => db,
  running,
  hasWindow: () => windows.size > 0,
  SMOKE,
  send,
  evalThresholdAlerts,
  healthState, coercePort, eqToken, closeHttpServer, listenHttp,
  appVersion: () => app.getVersion(),
});
const { metrics, lastMetrics, metricsHistory, startMetricsServer } = metricsSvc;
metricsSvc.registerIpc(ipcHandle);                   /* [N56] 领域 IPC 注册迁入服务 */
/* ==================== LAN 只读状态页 + 凭据栈 ——[N41] 领域服务见 scripts/lan-service.js ==================== */
const { createLanService } = require('./scripts/lan-service.js');
const lanSvc = createLanService({
  getDb: () => db, saveDb, getUserData: () => app.getPath('userData'),
  t, resolvedLang, send, auditLog, sendWebhook,
  launchServiceById, stopServiceById,
  running, healthState, lastMetrics, urlState,
  closeHttpServer, listenHttp, eqToken,
  decideAgentProposal: (...a) => agentSvc ? agentSvc.decideProposal(...a) : Promise.resolve({ ok: false, error: 'agent unavailable' }),
  agentLimiter: () => agentSvc ? agentSvc.agentLimiter() : true,
});
const { startLanServer, handleOps, alertsApiPayload, svcUrlsMain, lanHttpsFingerprint, lanIp, normalizeBioCreds, credStateLoad } = lanSvc;
lanSvc.registerIpc(ipcHandle);                       /* [N56] 领域 IPC 注册迁入服务 */
/* ==================== 数据 / 服务管理 / 方案工作区 / 自检示例 ——[N51] 领域服务见 scripts/data-service.js ==================== */
const { createDataService } = require('./scripts/data-service.js');
const dataSvc = createDataService({
  getDb: () => db, saveDb, hasCycle, t, auditLog,
  app, getPlugins, BUILTIN_TEMPLATES, lanHttpsFingerprint,
  healthState, fts, vault, running, urlState, ptyMod,
  logBuf, logWriteQ, logWriteDepth, logBatcher, errClusters, clusterDirty,
  llmSessions, healthTimers, healthTimeouts, healthGen, healthHistory,
  cancelAutoRestart, alertState, urlTail, lastMetrics, metricsHistory, metrics,
  exiting, stopServiceById, launchServiceById, killTree, broadcastStatus,
  whichSync, analysisDir, logsDir,
  loadI18n, resolvedLang,
  openNewWindow: wsId => { if (!SMOKE) createWindow(wsId || ''); return { ok: true }; },
  e2e: E2E,
});
const { getDataPayload, saveServiceDirect, applyProfileById } = dataSvc;
/* ==================== 配置同步/联邦 ——[N42] 领域服务见 scripts/fed-service.js ==================== */
const { createFedService } = require('./scripts/fed-service.js');
fedSvc = createFedService({
  getDb: () => db, saveDb, uuid, resolveEnvValue, outboundOk, t, send, auditLog, sendWebhook,
  lanIp, appVersion: () => app.getVersion(), getUserData: () => app.getPath('userData'),
  running, lastMetrics, launchServiceById, stopServiceById, ftsSearch, fetchFn: safeFetch,
});
const { startFed, fedHubLoop, fedGossipLoop, fedGossipDelta, fedGossipStats, fedLeaseLoad, fedLeaseSave, fedList, fedMergePeers, fedClaimLocal,
  fedSign, fedVerify, fedMac, fedSelfName, fedPeers, fedLeases, leaseKey } = fedSvc;
fedSvc.registerIpc(ipcHandle);                       /* [N56] 领域 IPC 注册迁入服务 */

/* ==================== [v7] REST 只读 API ——[N43] 领域服务见 scripts/rest-service.js ==================== */
const { createRestService } = require('./scripts/rest-service.js');
const restSvc = createRestService({
  getDb: () => db, saveDb, resolveEnvValue, outboundOk, auditLog, ftsSearch,
  running, healthState, lastMetrics,
  alertsApiPayload, svcUrlsMain, handleOps, fedList, fedLeases, applyProfileById,
  fedGossipDelta, fedGossipStats,
  appVersion: () => app.getVersion(), closeHttpServer, listenHttp, sendWebhook, sendNtfy,
  t, fetchFn: safeFetch,
});
const { startApiServer, apiAuthOk, renderTpl, otlpFeed, traceSpan, setupOpenTelemetry } = restSvc;
otelTraceSpan = traceSpan;   /* [N117 R283] IPC 异步 span 入口（主开关 traces 子开关注入门控） */
restSvc.registerIpc(ipcHandle);                     /* [N55] 领域 IPC 注册迁入服务 */

/* ==================== 自检 / 示例（v7 D1 实修）/ 向导（whichSync 已归位 scripts/which-lib.js） ==================== */
/* ==================== 数据 IPC / 服务管理 / 方案工作区 ——[N51] 领域服务见 scripts/data-service.js ==================== */
dataSvc.registerIpc(ipcHandle);                     /* [N56/N60] 领域 IPC 注册迁入服务（含 audit/i18n/workspace:newWindow/migrate/e2e） */
/* ==================== 终端管理 ——[N40] 领域服务见 scripts/terminal-service.js ==================== */
const { createTerminalService } = require('./scripts/terminal-service.js');
const terminalSvc = createTerminalService({ getDb: () => db, saveDb, uuid, sanitizeDeep, t, whichSync, asQuote });
terminalSvc.registerIpc(ipcHandle);                 /* [N55] 领域 IPC 注册迁入服务 */
/* ==================== 设置 / 系统 IPC ——[N49] 领域服务见 scripts/settings-service.js ==================== */
const { createSettingsService } = require('./scripts/settings-service.js');
const settingsSvc = createSettingsService({
  getDb: () => db, saveDb, t, auditLog, app, dialog, shell, getAnyWin: () => anyWin(),
  iconsDir, crashDir, rebuildShortcuts: (...a) => rebuildShortcuts(...a), rebuildTray: (...a) => rebuildTray(...a),
  startMetricsServer, startLanServer, startApiServer,
  syncMarketWatch: () => marketSvc.syncWatch(),
  setupOpenTelemetry: () => restSvc.setupOpenTelemetry(),   /* [N117 R263] 设置变更重挂 */
});
settingsSvc.registerIpc(ipcHandle);                 /* [N55] 领域 IPC 注册迁入服务 */
/* ==================== 自动更新 ——[N47] 领域服务见 scripts/update-service.js ==================== */
const { createUpdateService } = require('./scripts/update-service.js');
const updateSvc = createUpdateService({
  getDb: () => db, t, app, autoUpdater, auditLog, resolveEnvValue,
  packageJsonPath: path.join(__dirname, 'package.json'), downloadsDir: () => app.getPath('downloads'), fetchFn: safeFetch,
});
updateSvc.registerIpc(ipcHandle);                   /* [N55] 领域 IPC 注册迁入服务 */
/* ==================== 目录分析 ——[N48] 领域服务见 scripts/analyze-service.js ==================== */
const { createAnalyzeService } = require('./scripts/analyze-service.js');
const analyzeSvc = createAnalyzeService({ t });
analyzeSvc.registerIpc(ipcHandle);                  /* [N55] 领域 IPC 注册迁入服务 */
/* ==================== 导入导出 / WebDAV ——[N44] 领域服务见 scripts/data-sync-service.js ==================== */
const { createDataSyncService } = require('./scripts/data-sync-service.js');
let configSvc = null;   /* [N45] 配置服务在其区块惰性赋值，数据同步回调延迟委托 */
const dataSyncSvc = createDataSyncService({
  getDb: () => db, saveDb, uuid, hasCycle, t, auditLog, send, resolveEnvValue, outboundOk,
  dialog, getAnyWin: () => anyWin(), getDownloadsDir: () => app.getPath('downloads') || os.homedir(),
  snapshotConfigBase: (...a) => configSvc.snapshotConfigBase(...a),
  configPushNow: (...a) => configSvc.configPushNow(...a), cfgsvcPushNow: (...a) => configSvc.cfgsvcPushNow(...a),
  fetchFn: safeFetch,
});
const { maskedDb } = dataSyncSvc;
dataSyncSvc.registerIpc(ipcHandle);                 /* [N55] 领域 IPC 注册迁入服务 */
/* ==================== Agent 提案 / 动作 / 日志恢复与回滚 ——[N53] 领域服务见 scripts/agent-service.js ==================== */
const { createAgentService } = require('./scripts/agent-service.js');
agentSvc = createAgentService({
  getDb: () => db, saveDb, uuid, sanitizeDeep, isValidServiceId, t, auditLog, send, pushLog,
  running, launchServiceById, stopServiceById, killTree,
  logBuf, logBatcher, logLimit: LOG_LIMIT, fts, analysisDir, logsDir,
});
const { AGENT_DRY, proposeAction, decideProposal, runCapture } = agentSvc;
agentSvc.registerIpc(ipcHandle);                    /* [N55] 领域 IPC 注册迁入服务 */

/* ==================== Git 配置变更流 / 配置服务客户端 ——[N45] 领域服务见 scripts/config-service.js ==================== */
const { createConfigService } = require('./scripts/config-service.js');
configSvc = createConfigService({
  getDb: () => db, saveDb, uuid, hasCycle, t, auditLog, outboundOk, resolveEnvValue, maskedDb,
  gitDir, rollbackFile, runCapture, whichSync, vault, fetchFn: safeFetch,
});
const { detectConflicts } = configSvc;
configSvc.registerIpc(ipcHandle);                    /* [N56] 领域 IPC 注册迁入服务 */
/* ==========【v13.1/v14.2/v14.3/v15 协作链接线】提案详情 / 评论 / 日历 / quorum / owners ——[N50] 日历/quorum/owners 见 scripts/collab-service.js ========== */
const { createCollabService } = require('./scripts/collab-service.js');
const collabSvc = createCollabService({
  getDb: () => db, t, marketOrigins, marketHeaders, fetchFn: safeFetch,
});
collabSvc.registerIpc(ipcHandle);                   /* [N55] 领域 IPC 注册迁入服务 */
/* ==================== 托盘 / 快捷键 / 图标 / 窗口生命周期 ——[N46] 领域服务见 scripts/shell-service.js ==================== */
const { createShellService } = require('./scripts/shell-service.js');
const shellSvc = createShellService({
  getDb: () => db, t, app, BrowserWindow, Tray, Menu, nativeImage, globalShortcut, dialog, appDir: __dirname,
  windows, getFocusWindow: () => focusWindow, setFocusWindow: w => { focusWindow = w; },
  writeCrash, startAllRunning, stopAllRunning, launchServiceById, sleep, isQuitting: () => quitting,
});
const { buildTray, rebuildTray, rebuildShortcuts, applyLoginItem, restoreLastRunning, createWindow } = shellSvc;
/* ==================== 崩溃收集 + 上报（v7：上报脱敏）——[N39] 领域服务见 scripts/history-service.js ==================== */
/* ==================== 冒烟 / 基准 / 生命周期编排 ——[N54] 领域服务见 scripts/lifecycle-service.js ==================== */
/* [C-09] 冒烟/基准已外置 scripts/smoke-suite.js（运行时单例经 ctx 注入）；main()/退出/崩溃接线见服务 */
const { createLifecycleService } = require('./scripts/lifecycle-service.js');
const lifecycleSvc = createLifecycleService({
  app, E2E, SMOKE, BENCH, HEADLESS, appDir: __dirname, windows, globalShortcut,
  getQuitting: () => quitting, setQuitting: v => { quitting = v; },
  sleep, writeCrash,
  migrateLegacyUserData, initStorage, vaultInit, normalizeBioCreds, credStateLoad,
  refreshPlugins, ftsStart, fts, persistClusters, getDb: () => db, saveDb, running,
  createWindow, buildTray, resetTray: () => shellSvc.resetTray(), rebuildShortcuts, applyLoginItem, restoreLastRunning,
  startMetricsServer, startLanServer, startApiServer, startFed, fedHubLoop, fedGossipLoop, setupOpenTelemetry,
  syncMirrorWatch: () => marketSvc.syncWatch(),
  surfaceCheck, fedLeaseLoad, fedLeaseSave, fedLeases, fedSelfName,
  autoUpdater, stopAllEmbedded,
  suiteDeps: {
    buildScript, sanitizeDeep, redactText, coercePort, getDataPayload, saveServiceDirect, uuid, toWslPath,
    normalizeFederationManual, fedMac, detectConflicts, packageHashOf, stableStringify, rawPubToKey: marketSvc.rawPubToKey, extractLsmAction,
    proposeAction, decideProposal, fedPeers, fedMergePeers, renderTpl, apiAuthOk, normalizeFedProfile, AGENT_DRY,
    pathSet, pathGet, fedClaimLocal, fedLeases, leaseKey, fedLeaseSave, healthHistory, running, fedSign, fedVerify,
    normalizeBaseArray, normalizeService, clampNum, clusterFeed, errClusters, fts, ftsSearch, sloSnapshot, pushLog,
    logBuf, logBatcher,
  },
});
lifecycleSvc.installCrashHandler();
lifecycleSvc.boot();
