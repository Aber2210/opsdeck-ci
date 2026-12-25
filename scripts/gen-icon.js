#!/usr/bin/env node
/** [品牌] SVG logo → PNG 图标：Electron 离屏页 + canvas 绘制（确定性尺寸，无外部转换工具依赖）。
 *  产物：build/icon.png（1024，electron-builder 自动派生 ico/icns）。用法：npx electron scripts/gen-icon.js */
const { app, BrowserWindow } = require('electron');
const fs = require('fs');
const path = require('path');

app.whenReady().then(async () => {
  const svg = fs.readFileSync(path.join(__dirname, 'brand', 'opsdeck.svg'), 'utf8');
  const svgUrl = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
  const win = new BrowserWindow({ show: false, width: 1200, height: 1200 });
  await win.loadURL('data:text/html,<body></body>');
  const b64 = await win.webContents.executeJavaScript(`(async () => {
    const img = new Image();
    img.src = ${JSON.stringify(svgUrl)};
    await img.decode();
    const c = document.createElement('canvas');
    c.width = 1024; c.height = 1024;
    c.getContext('2d').drawImage(img, 0, 0, 1024, 1024);
    return c.toDataURL('image/png').split(',')[1];
  })()`);
  const out = path.join(__dirname, '..', 'build', 'icon.png');
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, Buffer.from(b64, 'base64'));
  const b = fs.readFileSync(out);
  console.log('[gen-icon] 写出', out, b.readUInt32BE(16) + 'x' + b.readUInt32BE(20));
  app.exit(0);
}).catch(e => { console.error('[gen-icon] 失败：', e.message); app.exit(1); });
