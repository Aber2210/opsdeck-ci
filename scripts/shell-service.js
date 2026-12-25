/** [N46] 托盘 / 快捷键 / 图标 / 窗口生命周期领域服务（自 main.js 迁出）：
 *  makePngIcon、toggleMainWindow、buildTray/rebuildTray、rebuildShortcuts、applyLoginItem、
 *  restoreLastRunning、createWindow（含崩溃重载与最小化到托盘关闭拦截）。
 *  主进程状态/能力经 deps 注入：getDb()、t()、app/BrowserWindow/Tray/Menu/nativeImage/globalShortcut/dialog、
 *  appDir、windows Set、getFocusWindow()/setFocusWindow()、writeCrash()、startAllRunning()/stopAllRunning()、
 *  launchServiceById()、sleep()、isQuitting()。托盘本身由服务持有（hasTray/resetTray）。
 *  应用生命周期编排（main()）仍留 main.js（P3 迁移）。 */
const path = require('path');
const zlib = require('zlib');
const { DEFAULT_HOTKEYS } = require('./normalize-lib.js');

function createShellService(deps) {
  const {
    getDb, t, app, BrowserWindow, Tray, Menu, nativeImage, globalShortcut, dialog, appDir,
    windows, getFocusWindow, setFocusWindow, writeCrash,
    startAllRunning, stopAllRunning, launchServiceById, sleep, isQuitting,
  } = deps;
  let tray = null;

  function makePngIcon(size, rgb) {
    const W = size, H = size;
    const raw = Buffer.alloc((W * 3 + 1) * H);
    let o = 0;
    for (let y = 0; y < H; y++) {
      raw[o++] = 0;
      for (let x = 0; x < W; x++) {
        const edge = x < 2 || y < 2 || x >= W - 2 || y >= H - 2;
        const v = edge ? [124, 158, 255] : rgb;
        raw[o++] = v[0]; raw[o++] = v[1]; raw[o++] = v[2];
      }
    }
    const tbl = [];
    for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; tbl[n] = c >>> 0; }
    const crc = buf => { let c = 0xffffffff; for (const b of buf) c = tbl[(c ^ b) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
    const chunk = (type, data) => {
      const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
      const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
      const cb = Buffer.alloc(4); cb.writeUInt32BE(crc(td));
      return Buffer.concat([len, td, cb]);
    };
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(W, 0); ihdr.writeUInt32BE(H, 4); ihdr[8] = 8; ihdr[9] = 2;
    return nativeImage.createFromBuffer(Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0)),
    ]), { width: W, height: H });
  }
  function toggleMainWindow() {
    const list = [...windows];
    if (!list.length) return createWindow('');
    const anyVisibleFocused = list.some(w => w.isVisible() && w.isFocused());
    if (anyVisibleFocused) for (const w of list) w.hide();
    else { for (const w of list) w.show(); (getFocusWindow() || list[list.length - 1]).focus(); }
  }
  function buildTray() {
    if (tray) { tray.destroy(); tray = null; }
    tray = new Tray(makePngIcon(16, [91, 140, 255]));
    tray.setToolTip(t('app.title'));
    rebuildTray();
    if (process.platform !== 'darwin') tray.on('click', toggleMainWindow);
  }
  function rebuildTray() {
    if (!tray) return;
    tray.setContextMenu(Menu.buildFromTemplate([
      { label: t('tray.show'), click: toggleMainWindow },
      { type: 'separator' },
      { label: t('tray.startAll'), click: startAllRunning },
      { label: t('tray.stopAll'), click: stopAllRunning },
      { type: 'separator' },
      { label: t('tray.quit'), click: () => app.quit() },
    ]));
  }
  function rebuildShortcuts() {
    globalShortcut.unregisterAll();
    const errs = [];
    const actions = { toggleWindow: toggleMainWindow, startAll: startAllRunning, stopAll: stopAllRunning };
    const db = getDb();
    const hk = db.settings.hotkeys || DEFAULT_HOTKEYS;
    for (const name of Object.keys(actions)) {
      const cfg = hk[name];
      if (!cfg || !cfg.enabled || !cfg.accel) continue;
      try { globalShortcut.register(cfg.accel, actions[name]); } catch { errs.push(cfg.accel); }
    }
    return errs;
  }
  function applyLoginItem() { try { app.setLoginItemSettings({ openAtLogin: !!getDb().settings.openAtLogin }); } catch {} }
  async function restoreLastRunning() {
    const db = getDb();
    if (!db.settings.restoreOnStart || !Array.isArray(db.lastRunning) || !db.lastRunning.length) return;
    const ids = db.lastRunning.filter(id => db.services.some(s => s.id === id && !s.archived));
    for (const id of ids) { launchServiceById(id); await sleep(500); }
  }
  function createWindow(wsQuery) {
    const db = getDb();
    const win = new BrowserWindow({
      width: 1320, height: 880, minWidth: 1000, minHeight: 640,
      backgroundColor: '#0b0d13', title: t('app.title'), autoHideMenuBar: true, show: false,
      icon: makePngIcon(32, [91, 140, 255]),
      webPreferences: { preload: path.join(appDir, 'preload.js'), contextIsolation: true, nodeIntegration: false, sandbox: true, webSecurity: true, spellcheck: false },
    });
    windows.add(win);
    win.on('focus', () => { setFocusWindow(win); });
    win.on('closed', () => { windows.delete(win); if (getFocusWindow() === win) setFocusWindow([...windows][0] || null); });
    win.loadFile(path.join(appDir, 'src', 'index.html'), wsQuery ? { search: '?ws=' + encodeURIComponent(wsQuery) } : undefined);
    win.once('ready-to-show', () => win.show());
    win.webContents.on('will-navigate', e => e.preventDefault());
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    win.webContents.on('render-process-gone', async (e, details) => {
      await writeCrash('render-process-gone', details);
      const { response } = await dialog.showMessageBox(win, {
        type: 'error', title: 'Renderer Crashed',
        message: t('cr.msg'), buttons: [t('cr.reload'), t('common.close')], defaultId: 0,
      });
      if (response === 0) { try { win.webContents.reload(); } catch { createWindow(wsQuery); } }
    });
    win.on('close', e => {
      if (!isQuitting() && db.settings.minimizeToTray && tray) { e.preventDefault(); win.hide(); }
    });
    return win;
  }

  return {
    makePngIcon, toggleMainWindow, buildTray, rebuildTray, rebuildShortcuts, applyLoginItem,
    restoreLastRunning, createWindow, hasTray: () => !!tray, resetTray: () => { tray = null; },
  };
}

module.exports = { createShellService };
