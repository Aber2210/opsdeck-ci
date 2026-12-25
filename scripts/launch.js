#!/usr/bin/env node
/** 运行时自动选择：有 Rust 工具链且 src-tauri 就绪 → 提示 Tauri；默认 Electron */
const cp = require('child_process');
const fs = require('fs');
const path = require('path');
const has = c => { try { return cp.spawnSync(c, ['--version'], { encoding: 'utf8', windowsHide: true }).status === 0; } catch { return false; } };
const tauriReady = fs.existsSync(path.join(__dirname, '..', 'src-tauri', 'tauri.conf.json'));
const rust = has('cargo') && has('rustc');
if (!fs.existsSync(path.join(__dirname, '..', 'src', 'vendor', 'xterm.js'))) console.warn('[launch] vendor/xterm.js 缺失（先 npm install）');
if (rust && tauriReady) {
  console.log('[launch] 检测到 Rust 工具链 → Tauri 运行时（beta）可用');
  console.log('  npm run tauri:dev / tauri:check / tauri:build');
  if (process.env.LSM_PREFER === 'tauri') { cp.spawn('npm', ['run', 'tauri:dev'], { stdio: 'inherit', shell: true }); return; }
  console.log('[launch] 默认启动 Electron（功能最全）。设 LSM_PREFER=tauri 直接进 Tauri。');
} else {
  console.log(`[launch] Rust 工具链${rust ? '' : '未'}检测到 → Electron`);
}
cp.spawn('npm', ['start'], { stdio: 'inherit', shell: true });
