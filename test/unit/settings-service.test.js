/** [N49] 设置 / 系统 IPC 领域服务单测：scripts/settings-service.js */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createSettingsService } = require('../../scripts/settings-service.js');

function mk(overrides = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-settings-'));
  const userData = path.join(tmp, 'ud'); const iconsDir = path.join(tmp, 'icons'); const crashDir = path.join(tmp, 'crash');
  for (const d of [userData, iconsDir, crashDir]) fs.mkdirSync(d, { recursive: true });
  const db = {
    services: overrides.services || [],
    settings: overrides.settings || {
      language: 'zh-CN', theme: 'dark',
      api: { token: 'REAL', port: 0, enabled: true },
      sync: { password: 'PW' },
      notify: { webhook: { url: 'https://hook', tplAlert: 'old' }, templates: { alert: 'old' } },
      federation: { secret: 'FSEC', manual: [{ url: 'https://f', token: 'REALFED' }] },
      agent: { autoApprove: false, whitelist: ['keep'] },
      metrics: { port: 0 }, lan: { port: 0 }, openAtLogin: false,
    },
  };
  const calls = { saves: 0, audits: [], shortcutErrors: [], shortcuts: 0, tray: 0, metricsSrv: 0, lanSrv: 0, apiSrv: 0, login: null, dialogs: [], saveDialogs: [], openPath: [], openExternal: [], marketWatch: 0, otel: 0 };
  const state = { dialog: { canceled: true, filePaths: [] }, saveDialog: { canceled: true }, openPathThrow: false };
  const app = {
    getPath(p) { return p === 'userData' ? userData : tmp; },
    setLoginItemSettings(o) { calls.login = o; },
  };
  const dialog = {
    async showOpenDialog(win, opts) { calls.dialogs.push({ win, opts }); return state.dialog; },
    async showSaveDialog(win, opts) { calls.saveDialogs.push({ win, opts }); return state.saveDialog; },
  };
  const shell = {
    openPath(p) { if (state.openPathThrow) throw new Error('boom'); calls.openPath.push(p); },
    openExternal(u) { calls.openExternal.push(u); },
  };
  const svc = createSettingsService({
    getDb: () => db, saveDb: () => { calls.saves++; }, t: k => k, auditLog: (...a) => calls.audits.push(a), app, dialog, shell,
    getAnyWin: () => ({ win: 1 }), iconsDir: () => iconsDir, crashDir: () => crashDir,
    rebuildShortcuts: () => { calls.shortcuts++; return calls.shortcutErrors; },
    rebuildTray: () => { calls.tray++; },
    startMetricsServer: () => { calls.metricsSrv++; },
    startLanServer: () => { calls.lanSrv++; },
    startApiServer: () => { calls.apiSrv++; },
    syncMarketWatch: () => { calls.marketWatch++; },
    setupOpenTelemetry: () => { calls.otel++; },
  });
  return {
    svc, db, tmp, userData, iconsDir, crashDir, calls, state,
    cleanup: () => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {} },
  };
}

test('saveSettings: 深合并、掩码凭据保留、联邦节点归并、告警归一化、端口钳制与关联服务触发', () => {
  const h = mk();
  try {
    h.calls.shortcutErrors = ['Ctrl+Alt+Bad'];
    const r = h.svc.saveSettings({
      theme: 'light',
      language: 'en',
      api: { token: '••••••••', port: 99999 },
      sync: { password: '••••••••' },
      agent: { whitelist: ['a', 'b'] },
      federation: { secret: '••••••••', manual: [{ url: 'https://f', token: '••••••••' }, { url: 'bad', token: 'x' }] },
      notify: { webhook: { tplAlert: 'NEW' } },
      alerts: [{ name: 'A', serviceId: '*', expr: 'cpu > 1', enabled: false }],
      hotkeys: { toggleWindow: { enabled: true, accel: 'X' } },
      openAtLogin: true,
      metrics: {},
      lan: { port: 99999 },
    });
    assert.equal(r.ok, true);
    assert.equal(r.settings, h.db.settings);
    assert.deepEqual(r.shortcutErrors, ['Ctrl+Alt+Bad']);
    assert.equal(h.db.settings.theme, 'light');
    assert.equal(h.db.settings.language, 'en');
    assert.equal(h.db.settings.api.token, 'REAL');          /* 掩码不覆盖真实凭据 */
    assert.equal(h.db.settings.api.port, 9929);            /* 端口钳制到默认合法值 */
    assert.equal(h.db.settings.sync.password, 'PW');
    assert.deepEqual(h.db.settings.agent, { autoApprove: false, whitelist: ['a', 'b'] });   /* 一层深合并保留 autoApprove */
    assert.equal(h.db.settings.federation.secret, 'FSEC');
    assert.deepEqual(h.db.settings.federation.manual, [{ url: 'https://f', token: 'REALFED', name: '' }]);
    assert.equal(h.db.settings.notify.templates.alert, 'NEW');
    assert.equal(h.db.settings.alerts.length, 1);
    assert.equal(h.db.settings.alerts[0].name, 'A');
    assert.equal(h.db.settings.alerts[0].enabled, false);
    assert.equal(h.db.settings.hotkeys.toggleWindow.accel, 'X');
    assert.equal(h.db.settings.hotkeys.startAll.accel, 'Ctrl+Alt+A');
    assert.equal(h.db.settings.metrics.port, 9927);
    assert.equal(h.db.settings.lan.port, 9928);
    assert.equal(h.calls.saves, 1);
    assert.deepEqual(h.calls.login, { openAtLogin: true });
    assert.equal(h.calls.shortcuts, 1);
    assert.equal(h.calls.tray, 1);
    assert.equal(h.calls.metricsSrv, 1);
    assert.equal(h.calls.lanSrv, 1);
    assert.equal(h.calls.apiSrv, 1);
    assert.deepEqual(h.calls.audits.at(-1), ['settings.api', 'enabled=true']);
  } finally { h.cleanup(); }
});

test('saveSettings: 无变更不触发重载、语言/热键仅按需重建、非对象 patch 与 null', () => {
  const h = mk();
  try {
    let r = h.svc.saveSettings({ theme: 'dark' });
    assert.equal(r.ok, true);
    assert.equal(h.calls.shortcuts, 0);
    assert.equal(h.calls.tray, 0);
    assert.equal(h.calls.metricsSrv, 0);
    assert.equal(h.calls.lanSrv, 0);
    assert.equal(h.calls.apiSrv, 0);
    assert.equal(h.calls.saves, 1);
    r = h.svc.saveSettings({ hotkeys: { toggleWindow: { enabled: false, accel: 'Y' } } });
    assert.equal(h.calls.shortcuts, 1);
    assert.equal(h.calls.tray, 0);
    assert.equal(h.db.settings.hotkeys.toggleWindow.enabled, false);
    h.db.settings.language = 'en';
    r = h.svc.saveSettings({ language: 'zh-CN' });
    assert.equal(h.calls.shortcuts, 2);   /* 语言变化触发热键重建 */
    assert.equal(h.calls.tray, 1);
    r = h.svc.saveSettings({ metrics: {} });
    assert.equal(h.calls.metricsSrv, 1);
    r = h.svc.saveSettings(null);
    assert.equal(r.ok, true);
    assert.equal(h.calls.saves, 5);
  } finally { h.cleanup(); }
});

test('system IPC: 对话框取消/选择、图标拷贝与失败', async () => {
  const h = mk();
  try {
    assert.equal(await h.svc.selectDirectory(), null);
    assert.deepEqual(h.calls.dialogs[0].win, { win: 1 });
    assert.equal(h.calls.dialogs[0].opts.title, 'ed.path');
    assert.deepEqual(h.calls.dialogs[0].opts.properties, ['openDirectory']);
    h.state.dialog = { canceled: false, filePaths: ['/picked/dir'] };
    assert.equal(await h.svc.selectDirectory(), '/picked/dir');

    h.state.dialog = { canceled: false, filePaths: ['/bin/tool.exe'] };
    assert.equal(await h.svc.pickExecutable(), '/bin/tool.exe');
    const exeOpts = h.calls.dialogs.at(-1).opts;
    assert.equal(exeOpts.title, 'tm.path');
    assert.deepEqual(exeOpts.filters, [{ name: 'exe', extensions: ['exe', 'cmd', 'bat', 'sh'] }]);
    assert.deepEqual(exeOpts.properties, ['openFile']);

    h.state.dialog = { canceled: true };
    assert.equal(await h.svc.pickIcon(), null);
    const src = path.join(h.tmp, 'Icon.PNG'); fs.writeFileSync(src, 'IMGDATA');
    h.state.dialog = { canceled: false, filePaths: [src] };
    const dest = await h.svc.pickIcon();
    assert.equal(path.dirname(dest), h.iconsDir);
    assert.match(path.basename(dest), /^[0-9a-f-]{36}\.png$/);
    assert.equal(fs.readFileSync(dest, 'utf8'), 'IMGDATA');
    const iconOpts = h.calls.dialogs.at(-1).opts;
    assert.equal(iconOpts.title, 'ed.icon');
    assert.deepEqual(iconOpts.filters[0].extensions, ['png', 'jpg', 'jpeg', 'svg', 'webp', 'ico', 'gif', 'bmp']);
    /* 拷贝失败返回 null */
    h.state.dialog = { canceled: false, filePaths: [path.join(h.tmp, 'missing.png')] };
    assert.equal(await h.svc.pickIcon(), null);
    /* 空 filePaths 容错 */
    h.state.dialog = { canceled: false, filePaths: [] };
    assert.equal(await h.svc.pickIcon(), null);
  } finally { h.cleanup(); }
});

test('system IPC: openPath 白名单与可执行扩展名拒绝、openUrl/openUserData/openCrashes', () => {
  const svcRoot = path.join(os.tmpdir(), 'lsm-svc-root-' + process.pid);
  const h = mk({ services: [{ path: svcRoot }, { path: '' }, { path: 'x' }] });
  try {
    const inside = path.join(h.userData, 'logs', 'a.log');
    assert.deepEqual(h.svc.openPath(inside), { ok: true });
    assert.equal(h.calls.openPath.at(-1), path.resolve(inside));
    assert.deepEqual(h.svc.openPath(path.join(svcRoot, 'sub', 'f.txt')), { ok: true });
    assert.deepEqual(h.svc.openPath(path.resolve(h.userData)), { ok: true });
    /* 外部路径、前缀相似兄弟目录、可执行扩展名、非法参数 */
    assert.deepEqual(h.svc.openPath(path.join(h.tmp, 'outside.txt')), { ok: false, error: 'not allowed' });
    assert.deepEqual(h.svc.openPath(h.userData + '-evil/x'), { ok: false, error: 'not allowed' });
    assert.deepEqual(h.svc.openPath(path.join(h.userData, 'm.exe')), { ok: false, error: 'not allowed' });
    assert.deepEqual(h.svc.openPath(path.join(h.userData, 's.JS')), { ok: false, error: 'not allowed' });
    assert.deepEqual(h.svc.openPath(123), { ok: false, error: 'bad path' });
    assert.deepEqual(h.svc.openPath('a'.repeat(4096)), { ok: false, error: 'bad path' });
    h.state.openPathThrow = true;
    assert.deepEqual(h.svc.openPath(inside), { ok: false, error: 'boom' });
    h.state.openPathThrow = false;

    assert.deepEqual(h.svc.openUrl('https://example.com/x'), { ok: true });
    assert.equal(h.calls.openExternal.at(-1), 'https://example.com/x');
    const before = h.calls.openExternal.length;
    h.svc.openUrl('javascript:alert(1)');
    h.svc.openUrl('ftp://x');
    h.svc.openUrl(null);
    assert.equal(h.calls.openExternal.length, before);
    assert.deepEqual(h.svc.openUserData(), { ok: true });
    assert.equal(h.calls.openPath.at(-1), h.userData);
    assert.deepEqual(h.svc.openCrashes(), { ok: true });
    assert.equal(h.calls.openPath.at(-1), h.crashDir);
  } finally { h.cleanup(); }
});

test('system:saveFile：取消返回 null、文本/base64 落盘与对话框参数（N60）', async () => {
  const h = mk();
  try {
    h.state.saveDialog = { canceled: true };
    assert.equal(await h.svc.saveFile({ name: 'a.txt' }), null);
    const d1 = h.calls.saveDialogs.at(-1);
    assert.equal(d1.opts.title, 'log.export');
    assert.deepEqual(d1.opts.filters, [{ name: 'File', extensions: ['txt'] }]);
    assert.equal(d1.opts.defaultPath, path.join(h.tmp, 'a.txt'));
    assert.deepEqual(d1.win, { win: 1 });

    const out = path.join(h.tmp, 'out.txt');
    h.state.saveDialog = { canceled: false, filePath: out };
    assert.equal(await h.svc.saveFile({ name: 'x.log', ext: '.log', text: 'hello' }), out);
    assert.equal(fs.readFileSync(out, 'utf8'), 'hello');
    assert.deepEqual(h.calls.saveDialogs.at(-1).opts.filters, [{ name: 'File', extensions: ['log'] }]);

    const out2 = path.join(h.tmp, 'bin.dat');
    h.state.saveDialog = { canceled: false, filePath: out2 };
    assert.equal(await h.svc.saveFile({ base64: Buffer.from('BIN').toString('base64') }), out2);
    assert.equal(fs.readFileSync(out2, 'utf8'), 'BIN');
    assert.equal(h.calls.saveDialogs.at(-1).opts.defaultPath, path.join(h.tmp, 'export'));

    let handler = null;
    h.svc.registerIpc((ch, fn) => { if (ch === 'system:saveFile') handler = fn; });
    assert.equal(typeof handler, 'function');
    h.state.saveDialog = { canceled: false, filePath: path.join(h.tmp, 'ipc.txt') };
    assert.equal(await handler(null, { text: 'via-ipc' }), path.join(h.tmp, 'ipc.txt'));
    assert.equal(fs.readFileSync(path.join(h.tmp, 'ipc.txt'), 'utf8'), 'via-ipc');
  } finally { h.cleanup(); }
});

test('saveSettings: market 镜像归一/watch 布尔化/非对象忽略/触发 syncMarketWatch（N63）', () => {
  const h = mk();
  try {
    const r1 = h.svc.saveSettings({ market: { url: 'http://m/', mirrors: ' http://a/ , ftp://x, http://u:p@b, http://a, https://c/// ', watch: 1 } });
    assert.equal(r1.ok, true);
    assert.deepEqual(h.db.settings.market.mirrors, ['http://a', 'https://c']);
    assert.equal(h.db.settings.market.watch, true);
    assert.equal(h.calls.marketWatch, 1);

    const r2 = h.svc.saveSettings({ market: { mirrors: ['https://d/', 'https://d'] } });
    assert.deepEqual(r2.settings.market.mirrors, ['https://d']);
    assert.equal(h.db.settings.market.watch, true);
    assert.equal(h.db.settings.market.url, 'http://m/');
    assert.equal(h.calls.marketWatch, 2);

    h.svc.saveSettings({ market: { watch: 0 } });
    assert.equal(h.db.settings.market.watch, false);
    assert.equal(h.calls.marketWatch, 3);

    h.svc.saveSettings({ theme: 'dark' });
    assert.equal(h.calls.marketWatch, 3);

    h.db.settings.market = { url: 'http://keep', mirrors: ['http://k'], watch: true };
    h.svc.saveSettings({ market: 'bad' });
    assert.deepEqual(h.db.settings.market, { url: 'http://keep', mirrors: ['http://k'], watch: true });
    assert.equal(h.calls.marketWatch, 3);
  } finally { h.cleanup(); }
});

test('saveSettings: ssrf.allowPrivate 布尔化与非对象忽略（N71）', () => {
  const h = mk();
  try {
    h.svc.saveSettings({ ssrf: { allowPrivate: 1 } });
    assert.equal(h.db.settings.ssrf.allowPrivate, true);
    h.svc.saveSettings({ ssrf: { allowPrivate: '' } });
    assert.equal(h.db.settings.ssrf.allowPrivate, false);
    h.svc.saveSettings({ ssrf: 'bad' });
    assert.deepEqual(h.db.settings.ssrf, { allowPrivate: false });
  } finally { h.cleanup(); }
});

test('[N117 R263] saveSettings：observability 布尔化、审计并重挂 OTLP 定时器', () => {
  const h = mk({ settings: { language: 'zh-CN', observability: { otlp: { enabled: false, url: 'http://c:4318', logs: true, metrics: true, traces: true } } } });
  try {
    const r = h.svc.saveSettings({ observability: { otlp: { enabled: true, metrics: 0, traces: 1 } } });
    assert.equal(r.ok, true);
    assert.equal(h.db.settings.observability.otlp.enabled, true);
    assert.equal(h.db.settings.observability.otlp.metrics, false);
    assert.equal(h.db.settings.observability.otlp.traces, true);
    assert.equal(h.calls.otel, 1);
    assert.deepEqual(h.calls.audits.at(-1), ['settings.observability', 'enabled=true']);
    h.svc.saveSettings({ theme: 'light' });
    assert.equal(h.calls.otel, 1);
  } finally { h.cleanup(); }
});
