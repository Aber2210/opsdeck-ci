/** [N67] 主进程启动引导单测：scripts/main-bootstrap.js */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createMainBootstrap, DATA_VERSION } = require('../../scripts/main-bootstrap.js');

function mk(overrides = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-bootstrap-'));
  const userData = path.join(root, 'userData');
  const appData = path.join(root, 'appData');
  const appDir = path.join(root, 'app');
  fs.mkdirSync(path.join(appDir, 'src', 'js'), { recursive: true });
  fs.writeFileSync(path.join(appDir, 'src', 'js', 'i18n-strings.json'), JSON.stringify({
    'zh-CN': { greet: '你好 {name}', onlyZh: '仅中文' },
    en: { greet: 'Hi {name}' },
  }));
  const logs = { error: [], warn: [], errorBox: [] };
  const logger = { error: (...a) => logs.error.push(a), warn: (...a) => logs.warn.push(a) };
  let db = overrides.db || null;
  const sets = [];
  const timers = [];
  const clearCalls = [];
  const writeCalls = [];
  let locale = overrides.locale || 'en-US';
  const app = { getPath: n => (n === 'userData' ? userData : (n === 'appData' ? appData : root)), getLocale: () => locale };
  const dialog = { showErrorBox: (...a) => logs.errorBox.push(a) };
  const boot = createMainBootstrap({
    app, dialog, __dirname: appDir, logger,
    getDb: () => db, setDb: v => { sets.push(v); db = v; },
    writeJsonAtomicFn: (...a) => { writeCalls.push(a); return overrides.writeJsonAtomicFn ? overrides.writeJsonAtomicFn(...a) : Promise.resolve(); },
    setTimeoutFn: (fn, ms) => { const t = { fn, ms, cleared: false, unref() {} }; timers.push(t); return t; },
    clearTimeoutFn: t => { if (t) { t.cleared = true; clearCalls.push(t); } },
  });
  if (!db) db = boot.defaultDb;
  const writeData = obj => { fs.mkdirSync(userData, { recursive: true }); fs.writeFileSync(path.join(userData, 'data.json'), typeof obj === 'string' ? obj : JSON.stringify(obj)); };
  const cleanup = () => { try { fs.rmSync(root, { recursive: true, force: true }); } catch {} };
  return {
    root, userData, appData, appDir, boot, logs, timers, clearCalls, writeCalls, writeData, cleanup,
    getDb: () => db, setDb: v => { sets.push(v); db = v; }, sets, setLocale: v => { locale = v; },
  };
}

test('i18n 与路径：语言解析/翻译回退/参数替换/字典缓存/全部 userData 路径', () => {
  const h = mk();
  try {
    assert.equal(h.boot.resolvedLang(), 'en');
    assert.equal(h.boot.t('greet', { name: 'A' }), 'Hi A');
    assert.equal(h.boot.t('onlyZh'), '仅中文');
    assert.equal(h.boot.t('missing.key'), 'missing.key');
    const d1 = h.boot.loadI18n(), d2 = h.boot.loadI18n();
    assert.equal(d1, d2);
    assert.equal(d1.en.greet, 'Hi {name}');

    h.getDb().settings.language = 'zh-CN';
    assert.equal(h.boot.resolvedLang(), 'zh-CN');
    assert.equal(h.boot.t('greet', { name: 'B' }), '你好 B');

    h.getDb().settings.language = 'system';
    h.setLocale('zh-TW');
    assert.equal(h.boot.resolvedLang(), 'zh-CN');
    h.getDb().settings.language = 'fr';
    assert.equal(h.boot.resolvedLang(), 'zh-CN');
    h.getDb().settings.language = 'en';
    assert.equal(h.boot.resolvedLang(), 'en');

    assert.equal(h.boot.iconsDir(), path.join(h.userData, 'icons'));
    assert.equal(h.boot.logsDir(), path.join(h.userData, 'logs'));
    assert.equal(h.boot.crashDir(), path.join(h.userData, 'crash-reports'));
    assert.equal(h.boot.pluginsDir(), path.join(h.userData, 'plugins'));
    assert.equal(h.boot.gitDir(), path.join(h.userData, 'git-config'));
    assert.equal(h.boot.analysisDir(), path.join(h.userData, 'analysis'));
    assert.equal(h.boot.rollbackFile(), path.join(h.userData, 'config-rollback.json'));
    assert.equal(h.boot.defaultDb.version, DATA_VERSION);
  } finally { h.cleanup(); }
});

test('initStorage: data.json 归一/默认值/端口钳制/钉扎迁移/目录创建', async () => {
  const h = mk();
  try {
    h.writeData({
      version: 9,
      services: [{ id: 'svc-1', name: 'S', path: '/p', tags: ['x', '', 3], commands: [{ cmd: 'echo hi' }] }],
      terminals: [{ id: 't1' }],
      settings: {
        theme: 'light',
        hotkeys: { startAll: { enabled: false, accel: 'X' } },
        market: { mirrors: ['https://m1/a/', 'https://u:p@m2', 'ftp://x', 'https://m1/a/'], watch: 1 },
        federation: { manual: [{ url: 'https://peer/x', name: 'P', token: 't' }, { url: 'bad' }] },
        metrics: { port: 'bad' },
        lan: { port: '1200' },
        api: { port: '70000' },
        card: { size: 'l' },
        alerts: [],
      },
      profiles: [{ id: 'bad', name: ' P ' }],
      workspaces: [{ id: 'bad', name: ' W ', layout: 'list', statusFilter: 'running' }],
      templates: [{ id: 't1', name: 'T1' }, { id: 'bad' }, { name: '' }],
      history: Array.from({ length: 505 }, (_, i) => ({ i })),
      pluginPins: { p: 'hash1' },
      alertHistory: Array.from({ length: 505 }, (_, i) => i),
      audit: Array.from({ length: 1005 }, (_, i) => i),
      fedProfiles: [{ name: 'F' }],
      syncQueue: Array.from({ length: 6 }, (_, i) => i),
      agentProposals: Array.from({ length: 25 }, (_, i) => i),
    });
    await h.boot.initStorage();
    const db = h.getDb();
    for (const d of ['icons', 'logs', 'crash-reports', 'plugins', 'analysis']) assert.equal(fs.existsSync(path.join(h.userData, d)), true, d);
    assert.equal(h.sets.length, 1);
    assert.equal(db.version, 9);
    assert.equal(db.services[0].id, 'svc-1');
    assert.deepEqual(db.services[0].tags, ['x']);
    assert.equal(db.services[0].health.type, 'none');
    assert.equal(db.services[0].commands[0].exec, 'and');
    assert.equal(db.settings.theme, 'light');
    assert.equal(db.settings.logPanelHeight, 260);
    assert.equal(db.settings.hotkeys.startAll.enabled, false);
    assert.equal(db.settings.hotkeys.startAll.accel, 'X');
    assert.equal(db.settings.hotkeys.toggleWindow.accel, 'Ctrl+Alt+M');
    assert.deepEqual(db.settings.market, { url: '', mirrors: ['https://m1/a'], watch: true });
    assert.deepEqual(db.settings.federation.manual, [{ url: 'https://peer/x', token: 't', name: 'P' }]);
    assert.equal(db.settings.metrics.port, 9927);
    assert.equal(db.settings.lan.port, 1200);
    assert.equal(db.settings.api.port, 9929);
    assert.equal(db.settings.card.size, 'l');
    assert.deepEqual(db.settings.alerts, []);
    assert.deepEqual(db.pluginPins.p, { hash: 'hash1', pub: null });
    assert.equal(db.profiles[0].name, 'P');
    assert.match(db.profiles[0].id, /^[0-9a-f-]{36}$/);
    assert.equal(db.workspaces[0].name, 'W');
    assert.equal(db.workspaces[0].layout, 'list');
    assert.equal(db.workspaces[0].statusFilter, 'running');
    assert.equal(db.templates.length, 1);
    assert.equal(db.templates[0].name, 'T1');
    assert.equal(db.history.length, 500);
    assert.equal(db.history[0].i, 5);
    assert.equal(db.alertHistory.length, 500);
    assert.equal(db.audit.length, 1000);
    assert.equal(db.fedProfiles.length, 1);
    assert.equal(db.syncQueue.length, 4);
    assert.equal(db.agentProposals.length, 20);
    assert.equal(db.lastRunning.length, 0);
    assert.equal(h.logs.error.length, 0);
  } finally { h.cleanup(); }
});

test('initStorage: 高版本闸门备份隔离不覆写；损坏文件隔离并保留默认库', async () => {
  const h = mk();
  try {
    h.writeData({ version: 10, services: [{ name: 'future' }] });
    const before = h.getDb();
    await h.boot.initStorage();
    const files = fs.readdirSync(h.userData);
    assert.equal(files.some(f => f.startsWith('data.json.future-')), true);
    assert.equal(fs.existsSync(path.join(h.userData, 'data.json')), false);
    assert.equal(h.sets.length, 0);
    assert.equal(h.getDb(), before);
    assert.equal(h.logs.error.length, 1);
    assert.equal(h.logs.error[0][1], 10);
    assert.equal(h.logs.errorBox.length, 1);
    assert.match(h.logs.errorBox[0][1], /v10/);

    const h2 = mk();
    try {
      h2.writeData('{not-json');
      const defaultBefore = h2.getDb();
      await h2.boot.initStorage();
      const files2 = fs.readdirSync(h2.userData);
      assert.equal(files2.some(f => f.startsWith('data.json.corrupt-')), true);
      assert.equal(fs.existsSync(path.join(h2.userData, 'data.json')), false);
      assert.equal(h2.sets.length, 0);
      assert.equal(h2.getDb(), defaultBefore);
      assert.equal(h2.logs.error.length, 1);
      assert.match(String(h2.logs.error[0][0]), /解析失败/);
      assert.equal(h2.logs.errorBox.length, 0);
    } finally { h2.cleanup(); }

    const h3 = mk();
    try {
      await h3.boot.initStorage();
      assert.equal(h3.logs.error.length, 0);
      assert.equal(h3.sets.length, 0);
      assert.equal(fs.existsSync(path.join(h3.userData, 'icons')), true);
    } finally { h3.cleanup(); }
  } finally { h.cleanup(); }
});

test('migrateLegacyUserData: 旧目录文件/目录迁移与现有数据不覆盖', () => {
  const h = mk();
  try {
    const legacy = path.join(h.appData, 'local-service-manager');
    fs.mkdirSync(path.join(legacy, 'plugins'), { recursive: true });
    fs.mkdirSync(path.join(legacy, 'logs'), { recursive: true });
    fs.mkdirSync(path.join(legacy, 'market-cache'), { recursive: true });
    fs.writeFileSync(path.join(legacy, 'data.json'), '{"legacy":1}');
    fs.writeFileSync(path.join(legacy, 'vault.lsm'), 'vault');
    fs.writeFileSync(path.join(legacy, 'cred-state.json'), 'cred');
    fs.writeFileSync(path.join(legacy, 'plugins', 'p.js'), 'plugin');
    fs.writeFileSync(path.join(legacy, 'logs', 'a.log'), 'log');
    fs.writeFileSync(path.join(legacy, 'market-cache', 'c.bin'), 'cache');
    fs.mkdirSync(path.join(legacy, 'unknown'), { recursive: true });
    fs.writeFileSync(path.join(legacy, 'unknown', 'x'), 'x');

    h.boot.migrateLegacyUserData();
    assert.equal(fs.readFileSync(path.join(h.userData, 'data.json'), 'utf8'), '{"legacy":1}');
    assert.equal(fs.readFileSync(path.join(h.userData, 'vault.lsm'), 'utf8'), 'vault');
    assert.equal(fs.readFileSync(path.join(h.userData, 'cred-state.json'), 'utf8'), 'cred');
    assert.equal(fs.readFileSync(path.join(h.userData, 'plugins', 'p.js'), 'utf8'), 'plugin');
    assert.equal(fs.readFileSync(path.join(h.userData, 'logs', 'a.log'), 'utf8'), 'log');
    assert.equal(fs.readFileSync(path.join(h.userData, 'market-cache', 'c.bin'), 'utf8'), 'cache');
    assert.equal(fs.existsSync(path.join(h.userData, 'unknown')), false);
    assert.equal(h.logs.warn.length, 1);
    assert.match(String(h.logs.warn[0][0]), /已从旧目录迁移用户数据/);

    fs.writeFileSync(path.join(h.userData, 'data.json'), '{"current":2}');
    h.boot.migrateLegacyUserData();
    assert.equal(fs.readFileSync(path.join(h.userData, 'data.json'), 'utf8'), '{"current":2}');
    assert.equal(h.logs.warn.length, 1);

    const h2 = mk();
    try {
      const old2 = path.join(h2.appData, 'Local Service Manager');
      fs.mkdirSync(old2, { recursive: true });
      fs.writeFileSync(path.join(old2, 'data.json'), '{"legacy2":1}');
      h2.boot.migrateLegacyUserData();
      assert.equal(fs.readFileSync(path.join(h2.userData, 'data.json'), 'utf8'), '{"legacy2":1}');
      assert.equal(h2.logs.warn.length, 1);
    } finally { h2.cleanup(); }
  } finally { h.cleanup(); }
});

test('saveDb/auditLog: 防抖定时 150ms、immediate 立即写、审计截断上限与失败记日志', async () => {
  const h = mk();
  try {
    h.boot.saveDb();
    assert.equal(h.timers.length, 1);
    assert.equal(h.timers[0].ms, 150);
    assert.equal(h.writeCalls.length, 0);
    h.getDb().services.push({ id: 'a' });
    await h.timers[0].fn();
    assert.equal(h.writeCalls.length, 1);
    assert.equal(h.writeCalls[0][0], path.join(h.userData, 'data.json'));
    assert.deepEqual(JSON.parse(h.writeCalls[0][1]), h.getDb());

    await h.boot.saveDb(true);
    assert.equal(h.timers[0].cleared, true);
    assert.equal(h.writeCalls.length, 2);

    for (let i = 0; i < 1000; i++) h.getDb().audit.push({ ts: i, action: 'old', detail: '' });
    h.boot.auditLog('a'.repeat(50), 'd'.repeat(300));
    assert.equal(h.getDb().audit.length, 1000);
    const head = h.getDb().audit[0];
    assert.equal(head.actor, 'local');
    assert.equal(head.action.length, 40);
    assert.equal(head.detail.length, 200);
    assert.equal(typeof head.ts, 'number');
    assert.equal(h.timers.length, 2);
    assert.equal(h.timers[1].ms, 150);

    const h2 = mk({ writeJsonAtomicFn: () => Promise.reject(new Error('disk full')) });
    try {
      await h2.boot.saveDb(true);
      assert.equal(h2.logs.error.length, 1);
      assert.equal(String(h2.logs.error[0][0]), '[LSM] 保存失败:');
      assert.equal(h2.logs.error[0][1].message, 'disk full');
    } finally { h2.cleanup(); }
  } finally { h.cleanup(); }
});
