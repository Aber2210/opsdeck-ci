/* [N127 R272/R276] E2E 专用最小 Electron 壳：加载 LAN PWA 页（复用 Electron 自带 Chromium，
   不要求 CI 额外安装 Playwright Chromium 浏览器；仅测试使用，不进入应用代码） */
const { app, BrowserWindow } = require('electron');
const fs = require('fs');
const base = String(process.env.LSM_E2E_PWA_URL || '');
const dataDir = String(process.env.LSM_E2E_PWA_DATA || '');
if (dataDir) {
  try { fs.mkdirSync(dataDir, { recursive: true }); app.setPath('userData', dataDir); } catch (e) { console.warn('[LSM-E2E-PWA] userData:', e.message); }
}
app.whenReady().then(() => {
  const win = new BrowserWindow({ width: 480, height: 800 });
  win.loadURL(base);
});
app.on('window-all-closed', () => app.quit());
