/** [N46] 托盘/快捷键/图标/窗口生命周期领域服务单测：scripts/shell-service.js */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const { EventEmitter } = require('events');
const { createShellService } = require('../../scripts/shell-service.js');
const { setImmediate } = globalThis;

function mk(overrides = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-shell-'));
  const db = {
    settings: { openAtLogin: true, restoreOnStart: true, minimizeToTray: false, language: 'zh-CN' },
    services: [], lastRunning: [], hotkeys: undefined,
  };
  const calls = { windowsCreated: [], trays: [], shortcutRegs: [], shortcutUnreg: 0, crashes: [], dialogs: [], launches: [], sleeps: [], startAll: 0, stopAll: 0, quit: 0, login: null, focus: null };
  const state = { focus: null, quitting: false };
  const nativeImage = {
    createFromBuffer(buf, opts) {
      calls.icon = { buf, opts };
      return { buf, opts };
    },
  };
  class FakeTray {
    constructor(icon) {
      this.icon = icon; this.tooltip = ''; this.menu = null; this.handlers = {}; this.destroyed = false;
      calls.trays.push(this);
    }
    setToolTip(v) { this.tooltip = v; }
    setContextMenu(m) { this.menu = m; }
    on(ev, fn) { this.handlers[ev] = fn; }
    destroy() { this.destroyed = true; }
  }
  const Menu = { buildFromTemplate: tpl => ({ template: tpl }) };
  const globalShortcut = {
    unregisterAll() { calls.shortcutUnreg++; },
    register(accel, fn) {
      if (overrides.shortcutThrow && overrides.shortcutThrow.includes(accel)) throw new Error('in use');
      calls.shortcutRegs.push({ accel, fn });
    },
  };
  class FakeBrowserWindow extends EventEmitter {
    constructor(opts) {
      super();
      this.opts = opts;
      this.webContents = new EventEmitter();
      this.webContents.setWindowOpenHandler = fn => { this.openHandler = fn; };
      this.webContents.reload = () => { if (overrides.reloadThrow) throw new Error('reload fail'); calls.reloads = (calls.reloads || 0) + 1; };
      this.visible = false; this.focused = false; this.loaded = null; this.shown = 0; this.hidden = 0;
      calls.windowsCreated.push(this);
    }
    loadFile(file, opts) { this.loaded = { file, opts }; }
    isVisible() { return this.visible; }
    isFocused() { return this.focused; }
    show() { this.visible = true; this.shown++; }
    hide() { this.visible = false; this.hidden++; }
    focus() { calls.focus = this; }
  }
  const dialog = {
    async showMessageBox(win, opts) {
      calls.dialogs.push({ win, opts });
      return overrides.messageBox ? overrides.messageBox() : { response: 1 };
    },
  };
  const app = {
    quit() { calls.quit++; },
    setLoginItemSettings(o) { if (overrides.loginThrow) throw new Error('login fail'); calls.login = o; },
  };
  const windows = new Set();
  const deps = Object.assign({
    getDb: () => db,
    t: k => k,
    app, BrowserWindow: FakeBrowserWindow, Tray: FakeTray, Menu, nativeImage, globalShortcut, dialog,
    appDir: tmp,
    windows,
    getFocusWindow: () => state.focus,
    setFocusWindow: w => { state.focus = w; },
    writeCrash: async (kind, details) => { calls.crashes.push({ kind, details }); },
    startAllRunning: () => { calls.startAll++; },
    stopAllRunning: () => { calls.stopAll++; },
    launchServiceById: id => { calls.launches.push(id); },
    sleep: async ms => { calls.sleeps.push(ms); },
    isQuitting: () => state.quitting,
  }, overrides.deps || {});
  const svc = createShellService(deps);
  return {
    svc, db, tmp, calls, state, windows,
    cleanup: () => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {} },
  };
}

function parsePngChunks(buf) {
  const chunks = [];
  let off = 8;
  while (off < buf.length) {
    const len = buf.readUInt32BE(off);
    const type = buf.toString('ascii', off + 4, off + 8);
    chunks.push({ type, data: buf.subarray(off + 8, off + 8 + len) });
    off += 12 + len;
  }
  return chunks;
}

test('makePngIcon: PNG 签名/IHDR/IDAT 像素（边缘色与中心色）/IEND', () => {
  const h = mk();
  try {
    const icon = h.svc.makePngIcon(8, [1, 2, 3]);
    assert.deepEqual(icon, { buf: h.calls.icon.buf, opts: h.calls.icon.opts });
    assert.deepEqual(h.calls.icon.opts, { width: 8, height: 8 });
    const buf = h.calls.icon.buf;
    assert.deepEqual([...buf.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const chunks = parsePngChunks(buf);
    assert.deepEqual(chunks.map(c => c.type), ['IHDR', 'IDAT', 'IEND']);
    const ihdr = chunks[0].data;
    assert.equal(ihdr.readUInt32BE(0), 8);
    assert.equal(ihdr.readUInt32BE(4), 8);
    assert.equal(ihdr[8], 8);
    assert.equal(ihdr[9], 2);
    const raw = zlib.inflateSync(chunks[1].data);
    assert.equal(raw.length, (8 * 3 + 1) * 8);
    const px = (x, y) => { const o = y * 25 + 1 + x * 3; return [raw[o], raw[o + 1], raw[o + 2]]; };
    assert.deepEqual(px(0, 0), [124, 158, 255]);
    assert.deepEqual(px(2, 2), [1, 2, 3]);
    assert.deepEqual(px(4, 4), [1, 2, 3]);
    assert.deepEqual(px(7, 7), [124, 158, 255]);
    /* 小尺寸全边缘 */
    h.svc.makePngIcon(2, [9, 9, 9]);
    const chunks2 = parsePngChunks(h.calls.icon.buf);
    const raw2 = zlib.inflateSync(chunks2[1].data);
    assert.deepEqual([raw2[1], raw2[2], raw2[3]], [124, 158, 255]);
  } finally { h.cleanup(); }
});

test('buildTray/rebuildTray: 托盘创建/重建、菜单项点击回调与 quit', () => {
  const h = mk();
  try {
    h.svc.rebuildTray();   /* 无托盘安全返回 */
    assert.equal(h.calls.trays.length, 0);
    h.svc.buildTray();
    assert.equal(h.calls.trays.length, 1);
    const tray = h.calls.trays[0];
    assert.equal(tray.tooltip, 'app.title');
    assert.equal(tray.icon.opts.width, 16);
    const tpl = tray.menu.template;
    assert.deepEqual(tpl.map(x => x.label || x.type), ['tray.show', 'separator', 'tray.startAll', 'tray.stopAll', 'separator', 'tray.quit']);
    tpl[2].click(); tpl[3].click(); tpl[5].click();
    assert.equal(h.calls.startAll, 1);
    assert.equal(h.calls.stopAll, 1);
    assert.equal(h.calls.quit, 1);
    if (process.platform !== 'darwin') {
      assert.equal(typeof tray.handlers.click, 'function');
      tray.handlers.click();
      assert.equal(h.windows.size, 1);   /* 无窗口 → createWindow('') */
    }
    /* 重建：销毁旧托盘，新托盘生效 */
    h.svc.buildTray();
    assert.equal(tray.destroyed, true);
    assert.equal(h.calls.trays.length, 2);
    assert.equal(h.svc.hasTray(), true);
    h.svc.resetTray();
    assert.equal(h.svc.hasTray(), false);
  } finally { h.cleanup(); }
});

test('rebuildShortcuts/applyLoginItem/restoreLastRunning/toggleMainWindow: 热键注册与错误收集、登录项、恢复运行与显示切换', async () => {
  const h = mk({ shortcutThrow: ['Ctrl+Alt+Bad'] });
  try {
    /* 默认热键：toggleWindow/startAll 启用，stopAll 禁用 */
    let errs = h.svc.rebuildShortcuts();
    assert.deepEqual(errs, []);
    assert.equal(h.calls.shortcutUnreg, 1);
    assert.deepEqual(h.calls.shortcutRegs.map(x => x.accel), ['Ctrl+Alt+M', 'Ctrl+Alt+A']);
    h.calls.shortcutRegs[1].fn();
    assert.equal(h.calls.startAll, 1);

    /* 自定义热键与注册失败 */
    h.calls.shortcutRegs.length = 0;
    h.db.settings.hotkeys = {
      toggleWindow: { enabled: true, accel: 'A1' },
      startAll: { enabled: false, accel: 'A2' },
      stopAll: { enabled: true, accel: 'Ctrl+Alt+Bad' },
    };
    errs = h.svc.rebuildShortcuts();
    assert.deepEqual(errs, ['Ctrl+Alt+Bad']);
    assert.deepEqual(h.calls.shortcutRegs.map(x => x.accel), ['A1']);
    assert.equal(h.calls.shortcutUnreg, 2);

    applyLoginTests(h);

    /* restoreLastRunning：只启动存在且未归档、未归档过滤；restoreOnStart 门控 */
    h.db.services = [{ id: 's1' }, { id: 's2', archived: true }, { id: 's3' }];
    h.db.lastRunning = ['s1', 's2', 's3', 'missing'];
    await h.svc.restoreLastRunning();
    assert.deepEqual(h.calls.launches, ['s1', 's3']);
    assert.deepEqual(h.calls.sleeps, [500, 500]);
    h.calls.launches.length = 0;
    h.db.settings.restoreOnStart = false;
    await h.svc.restoreLastRunning();
    assert.deepEqual(h.calls.launches, []);
    h.db.settings.restoreOnStart = true;
    h.db.lastRunning = [];
    await h.svc.restoreLastRunning();
    assert.deepEqual(h.calls.launches, []);

    /* toggleMainWindow：无窗口创建；有可见+聚焦窗口则隐藏；否则显示并聚焦 */
    assert.equal(h.windows.size, 0);
    h.svc.toggleMainWindow();
    assert.equal(h.windows.size, 1);
    const win = [...h.windows][0];
    win.visible = true; win.focused = true;
    h.svc.toggleMainWindow();
    assert.equal(win.hidden, 1);
    assert.equal(win.visible, false);
    win.focused = true;   /* 聚焦但不可见 → 走显示分支 */
    h.state.focus = win;
    h.svc.toggleMainWindow();
    assert.equal(win.shown, 1);
    assert.equal(h.calls.focus, win);
  } finally { h.cleanup(); }
});

function applyLoginTests(h) {
  h.svc.applyLoginItem();
  assert.deepEqual(h.calls.login, { openAtLogin: true });
  h.db.settings.openAtLogin = false;
  h.svc.applyLoginItem();
  assert.deepEqual(h.calls.login, { openAtLogin: false });
  const h2 = mk({ loginThrow: true });
  try {
    h2.svc.applyLoginItem();   /* 异常吞掉 */
    assert.equal(h2.calls.login, null);
  } finally { h2.cleanup(); }
}

test('createWindow: 选项/加载/焦点跟踪/导航封禁/关闭拦截/崩溃重载', async () => {
  const h = mk();
  try {
    const win = h.svc.createWindow('ws1');
    assert.equal(h.calls.windowsCreated.length, 1);
    assert.equal(win.opts.width, 1320);
    assert.equal(win.opts.height, 880);
    assert.equal(win.opts.show, false);
    assert.equal(win.opts.title, 'app.title');
    assert.equal(win.opts.icon.opts.width, 32);
    assert.equal(win.opts.webPreferences.preload, path.join(h.tmp, 'preload.js'));
    assert.equal(win.opts.webPreferences.contextIsolation, true);
    assert.equal(win.opts.webPreferences.nodeIntegration, false);
    assert.equal(win.opts.webPreferences.sandbox, true);
    assert.equal(win.opts.webPreferences.webSecurity, true);
    assert.deepEqual(win.loaded, { file: path.join(h.tmp, 'src', 'index.html'), opts: { search: '?ws=ws1' } });
    assert.ok(h.windows.has(win));
    win.emit('focus');
    assert.equal(h.state.focus, win);
    win.emit('ready-to-show');
    assert.equal(win.shown, 1);

    let prevented = false;
    win.webContents.emit('will-navigate', { preventDefault: () => { prevented = true; } });
    assert.equal(prevented, true);
    assert.deepEqual(win.openHandler(), { action: 'deny' });

    /* close：未开启最小化且无托盘 → 不拦截 */
    let ev = { preventDefault() { this.prev = true; } };
    win.emit('close', ev);
    assert.equal(ev.prev, undefined);
    h.db.settings.minimizeToTray = true;
    h.svc.buildTray();
    ev = { preventDefault() { this.prev = true; } };
    win.emit('close', ev);
    assert.equal(ev.prev, true);
    assert.equal(win.hidden, 1);
    h.state.quitting = true;
    ev = { preventDefault() { this.prev = true; } };
    win.emit('close', ev);
    assert.equal(ev.prev, undefined);
    h.state.quitting = false;

    /* 崩溃：落 crash + 弹窗；response 0 重载 */
    h.calls.crashes.length = 0; h.calls.reloads = 0;
    win.webContents.emit('render-process-gone', {}, { reason: 'crashed' });
    await new Promise(r => setImmediate(r));
    await new Promise(r => setImmediate(r));
    assert.deepEqual(h.calls.crashes, [{ kind: 'render-process-gone', details: { reason: 'crashed' } }]);
    assert.equal(h.calls.dialogs.length, 1);
    assert.equal(h.calls.dialogs[0].opts.title, 'Renderer Crashed');
    assert.deepEqual(h.calls.dialogs[0].opts.buttons, ['cr.reload', 'common.close']);
    assert.equal(h.calls.reloads, 0);   /* 默认 response=1 不重载 */

    /* response 0 → 重载；重载失败 → 重建窗口 */
    const h2 = mk({ messageBox: () => ({ response: 0 }) });
    try {
      const w2 = h2.svc.createWindow('');
      w2.webContents.emit('render-process-gone', {}, { reason: 'oom' });
      await new Promise(r => setImmediate(r));
      await new Promise(r => setImmediate(r));
      assert.equal(h2.calls.reloads, 1);
      assert.equal(h2.calls.windowsCreated.length, 1);
      /* closed 后从集合移除并回落焦点 */
      h2.state.focus = w2;
      w2.emit('closed');
      assert.equal(h2.windows.size, 0);
      assert.equal(h2.state.focus, null);
    } finally { h2.cleanup(); }
    const h3 = mk({ messageBox: () => ({ response: 0 }), reloadThrow: true });
    try {
      const w3 = h3.svc.createWindow('');
      w3.webContents.emit('render-process-gone', {}, { reason: 'oom' });
      await new Promise(r => setImmediate(r));
      await new Promise(r => setImmediate(r));
      await new Promise(r => setImmediate(r));
      assert.equal(h3.calls.windowsCreated.length, 2);
    } finally { h3.cleanup(); }
    win.emit('closed');
    assert.equal(h.windows.size, 0);
    assert.equal(h.state.focus, null);
  } finally { h.cleanup(); }
});
