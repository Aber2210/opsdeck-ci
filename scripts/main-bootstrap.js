/** [N67] 主进程启动引导（自 main.js 外移，行为等价）：
 *  i18n 字典加载/语言解析/翻译、userData 路径、data.json 初始化（版本闸门/损坏隔离/归一）、
 *  旧品牌目录迁移、防抖原子保存与审计日志。状态经 getDb()/setDb() 注入，环境经 app/dialog/__dirname 注入；
 *  日志/定时器/原子写可注入供单测。 */
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const { coercePort, normalizeFederationManual, normalizeMarketMirrors, writeJsonAtomic } = require('./util-lib.js');
const { DEFAULT_HOTKEYS, DEFAULT_SETTINGS, normalizeService, normalizeProfile, normalizeWorkspace, normalizeFedProfile, normalizeCard } = require('./normalize-lib.js');
const { normalizeAlert } = require('./alert-lib.js');

const DATA_VERSION = 9;

function makeDefaultDb() {
  return { version: DATA_VERSION, services: [], terminals: [], settings: {}, lastRunning: [], profiles: [], workspaces: [], templates: [], history: [], pluginPins: {}, alertHistory: [], audit: [], fedProfiles: [], syncQueue: [], agentProposals: [] };
}

function createMainBootstrap(deps) {
  const {
    app, dialog, __dirname: appDir,
    getDb, setDb,
    onAudit,                                               /* [N126 R214] 审计旁路钩子（SIEM 转发，默认关闭） */
    logger = console,
    writeJsonAtomicFn = writeJsonAtomic,
    setTimeoutFn = setTimeout,
    clearTimeoutFn = clearTimeout,
  } = deps;
  let i18nCache = null;
  function loadI18n() {
    if (!i18nCache) { try { i18nCache = JSON.parse(fs.readFileSync(path.join(appDir, 'src', 'js', 'i18n-strings.json'), 'utf8')); } catch { i18nCache = {}; } }
    return i18nCache;
  }
  function resolvedLang() {
    const db = getDb();
    const l = (db.settings && db.settings.language) || 'system';
    if (l === 'system') return String(app.getLocale()).toLowerCase().startsWith('zh') ? 'zh-CN' : 'en';
    return l === 'en' ? 'en' : 'zh-CN';
  }
  function t(key, params) {
    const d = loadI18n(), lang = resolvedLang();
    let s = (d[lang] && d[lang][key]) ?? (d['zh-CN'] && d['zh-CN'][key]);
    if (s == null) s = key;
    if (params) for (const k in params) s = String(s).split('{' + k + '}').join(String(params[k]));
    return s;
  }

  const dbFile = () => path.join(app.getPath('userData'), 'data.json');
  const iconsDir = () => path.join(app.getPath('userData'), 'icons');
  const logsDir = () => path.join(app.getPath('userData'), 'logs');
  const crashDir = () => path.join(app.getPath('userData'), 'crash-reports');
  const pluginsDir = () => path.join(app.getPath('userData'), 'plugins');
  const gitDir = () => path.join(app.getPath('userData'), 'git-config');
  const analysisDir = () => path.join(app.getPath('userData'), 'analysis');
  const rollbackFile = () => path.join(app.getPath('userData'), 'config-rollback.json');

  async function initStorage() {
    for (const d of [iconsDir(), logsDir(), crashDir(), pluginsDir(), analysisDir()]) await fsp.mkdir(d, { recursive: true }).catch(() => {});
    try {
      const parsed = JSON.parse(await fsp.readFile(dbFile(), 'utf-8'));
      /* [O-1/B-06] 版本闸门：高于当前版本的 data.json 含本版未知字段，静默归一化会丢弃未知字段并按 v9 覆写——
         备份隔离（与损坏隔离同语义）后以空库启动并显式告警，提示升级应用 */
      if (Number(parsed.version) > DATA_VERSION) {
        const bak = dbFile() + '.future-' + Date.now();
        await fsp.rename(dbFile(), bak).catch(() => {});
        logger.error('[LSM] data.json 版本', parsed.version, '高于当前支持', DATA_VERSION, '，已保留为', bak, '——请升级应用后再启动');
        try { dialog.showErrorBox('数据版本过高', `数据文件版本（v${parsed.version}）高于当前应用（v${DATA_VERSION}），已备份为 ${path.basename(bak)}，请升级应用。`); } catch {}
        return;
      }
      setDb({
        version: DATA_VERSION,
        services: (Array.isArray(parsed.services) ? parsed.services : []).map(s => normalizeService(Object.assign({}, s))),
        terminals: Array.isArray(parsed.terminals) ? parsed.terminals : [],
        settings: Object.assign({}, DEFAULT_SETTINGS, parsed.settings || {}, {
          hotkeys: Object.assign({}, DEFAULT_HOTKEYS, (parsed.settings || {}).hotkeys || {}),
          sync: Object.assign({}, DEFAULT_SETTINGS.sync, (parsed.settings || {}).sync || {}),
          notify: Object.assign({}, DEFAULT_SETTINGS.notify, (parsed.settings || {}).notify || {},
            { webhook: Object.assign({}, DEFAULT_SETTINGS.notify.webhook, ((parsed.settings || {}).notify || {}).webhook || {}),
              events: Object.assign({}, DEFAULT_SETTINGS.notify.events, ((parsed.settings || {}).notify || {}).events || {}) }),
          crash: Object.assign({}, DEFAULT_SETTINGS.crash, (parsed.settings || {}).crash || {}),
          configRepo: Object.assign({}, DEFAULT_SETTINGS.configRepo, (parsed.settings || {}).configRepo || {}),
          metrics: Object.assign({}, DEFAULT_SETTINGS.metrics, (parsed.settings || {}).metrics || {}),
          lan: Object.assign({}, DEFAULT_SETTINGS.lan, (parsed.settings || {}).lan || {}),
          api: Object.assign({}, DEFAULT_SETTINGS.api, (parsed.settings || {}).api || {}),
          llm: Object.assign({}, DEFAULT_SETTINGS.llm, (parsed.settings || {}).llm || {}),
          configService: Object.assign({}, DEFAULT_SETTINGS.configService, (parsed.settings || {}).configService || {}),
          market: (function () {
            const m = Object.assign({}, DEFAULT_SETTINGS.market, (parsed.settings || {}).market || {});
            m.mirrors = normalizeMarketMirrors(m.mirrors);
            m.watch = !!m.watch;
            return m;
          })(),
          federation: (function () {
            const f = Object.assign({}, DEFAULT_SETTINGS.federation, (parsed.settings || {}).federation || {});
            f.manual = normalizeFederationManual(f.manual);
            return f;
          })(),
          ssrf: (function () {
            const x = Object.assign({}, DEFAULT_SETTINGS.ssrf, (parsed.settings || {}).ssrf || {});
            x.allowPrivate = !!x.allowPrivate;
            return x;
          })(),
          card: normalizeCard((parsed.settings || {}).card),
        }),
        lastRunning: Array.isArray(parsed.lastRunning) ? parsed.lastRunning : [],
        profiles: (Array.isArray(parsed.profiles) ? parsed.profiles : []).map(normalizeProfile),
        workspaces: (Array.isArray(parsed.workspaces) ? parsed.workspaces : []).map(normalizeWorkspace),
        templates: Array.isArray(parsed.templates) ? parsed.templates.filter(x => x && x.name) : [],
        history: Array.isArray(parsed.history) ? parsed.history.slice(-500) : [],
        pluginPins: (parsed.pluginPins && typeof parsed.pluginPins === 'object') ? parsed.pluginPins : {},
        alertHistory: Array.isArray(parsed.alertHistory) ? parsed.alertHistory.slice(0, 500) : [],
        audit: Array.isArray(parsed.audit) ? parsed.audit.slice(0, 1000) : [],
        fedProfiles: (Array.isArray(parsed.fedProfiles) ? parsed.fedProfiles : []).map(normalizeFedProfile),
        syncQueue: Array.isArray(parsed.syncQueue) ? parsed.syncQueue.slice(0, 4) : [],
        agentProposals: Array.isArray(parsed.agentProposals) ? parsed.agentProposals.slice(0, 20) : [],
      });
      const db = getDb();
      db.settings.alerts = (Array.isArray(db.settings.alerts) ? db.settings.alerts : []).map(normalizeAlert);
      for (const k of Object.keys(db.pluginPins))                     /* v6 字符串钉扎 → v7 对象 */
        if (typeof db.pluginPins[k] === 'string') db.pluginPins[k] = { hash: db.pluginPins[k], pub: null };
      db.settings.metrics.port = coercePort(db.settings.metrics.port, 9927);
      db.settings.lan.port = coercePort(db.settings.lan.port, 9928);
      db.settings.api.port = coercePort(db.settings.api.port, 9929);
    } catch (e) {
      /* [C-06] 损坏隔离：解析失败不再静默回落空库并覆盖原文件（原实现一次崩溃写坏即全量丢数据）——
         把损坏文件改名保留供抢救，再以空库启动。首次运行无 data.json 属正常，不隔离不告警 */
      try {
        if (fs.existsSync(dbFile())) {
          const bak = dbFile() + '.corrupt-' + Date.now();
          await fsp.rename(dbFile(), bak).catch(() => {});
          logger.error('[LSM] data.json 解析失败，已保留为', bak, '：', e.message);
        }
      } catch {}
    }
  }

  let saveTimer = null;
  /* [C-06] 原子写（tmp+rename）单源迁 util-lib（[F-13] 单飞链+唯一 tmp 名）；main.js 经 [E-07] 头部解构引入 */
  /* [品牌] OpsDeck 改名一次性迁移：新 userData 目录缺 data.json 时，从旧目录无损搬迁（改名不丢数据） */
  function migrateLegacyUserData() {
    try {
      const cur = app.getPath('userData');
      fs.mkdirSync(cur, { recursive: true });
      if (fs.existsSync(path.join(cur, 'data.json'))) return;
      const appData = app.getPath('appData');
      for (const legacy of ['local-service-manager', 'Local Service Manager']) {
        const dir = path.join(appData, legacy);
        if (!fs.existsSync(path.join(dir, 'data.json'))) continue;
        for (const f of ['data.json', 'vault.lsm', 'cred-state.json'])
          if (fs.existsSync(path.join(dir, f))) fs.copyFileSync(path.join(dir, f), path.join(cur, f));
        /* [O-9] 补齐迁移清单：plugins/（已装插件）、crash-reports/（崩溃报告）、market-cache/（离线安装缓存）
           原缺失导致更名迁移后插件与 PIN 锁定状态、崩溃历史、离线安装能力全部丢失 */
        for (const d of ['logs', 'icons', 'analysis', 'plugins', 'crash-reports', 'market-cache'])
          if (fs.existsSync(path.join(dir, d))) fs.cpSync(path.join(dir, d), path.join(cur, d), { recursive: true });
        logger.warn('[LSM] 已从旧目录迁移用户数据：', legacy, '→', cur);
        break;
      }
    } catch (e) { logger.warn('[LSM] 旧数据迁移失败（不影响启动）：', e.message); }
  }

  function saveDb(immediate = false) {
    clearTimeoutFn(saveTimer);
    const write = () => writeJsonAtomicFn(dbFile(), JSON.stringify(getDb(), null, 2)).catch(e => logger.error('[LSM] 保存失败:', e));
    if (immediate) return write(); else saveTimer = setTimeoutFn(write, 150);   /* [F-23] immediate 返回 promise */
  }
  /* ==================== 审计日志（v7） ==================== */
  function auditLog(action, detail) {
    const db = getDb();
    db.audit = db.audit || [];
    const entry = { ts: Date.now(), actor: 'local', action: String(action).slice(0, 40), detail: String(detail ?? '').slice(0, 200) };
    db.audit.unshift(entry);
    if (db.audit.length > 1000) db.audit.length = 1000;
    saveDb();
    if (typeof onAudit === 'function') { try { onAudit({ ...entry }); } catch {} }   /* [N126 R214] SIEM 旁路（失败不影响审计落盘） */
  }

  return {
    DATA_VERSION, defaultDb: makeDefaultDb(),
    loadI18n, resolvedLang, t,
    iconsDir, logsDir, crashDir, pluginsDir, gitDir, analysisDir, rollbackFile,
    initStorage, migrateLegacyUserData, saveDb, auditLog,
  };
}

module.exports = { createMainBootstrap, DATA_VERSION };
