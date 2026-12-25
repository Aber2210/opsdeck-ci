#!/usr/bin/env node
/**
 * Tauri v2 迁移辅助脚本（配合 docs/06-tauri-migration.md）
 * 用法：node scripts/tauri-migrate.js <你的-tauri项目目录> [--data <data.json路径>]
 * 做三件事：① 检测 rustc/cargo/git；② 迁移 data.json + icons；③ 生成迁移报告与检查清单。
 */
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const argv = process.argv.slice(2);
const target = argv[0];
const dataArgIdx = argv.indexOf('--data');
const dataPath = dataArgIdx >= 0 ? argv[dataArgIdx + 1] : null;
function has(cmd) { try { return spawnSync(cmd, ['--version'], { encoding: 'utf8', windowsHide: true }).status === 0; } catch { return false; } }
function info(msg) { console.log('\x1b[36m[i]\x1b[0m ' + msg); }
function ok(msg) { console.log('\x1b[32m[✓]\x1b[0m ' + msg); }
function warn(msg) { console.log('\x1b[33m[!]\x1b[0m ' + msg); }
function fail(msg) { console.error('\x1b[31m[✗]\x1b[0m ' + msg); process.exit(1); }
if (!target) fail('用法：node scripts/tauri-migrate.js <tauri-project-dir> [--data <data.json>]');
if (!fs.existsSync(target)) fail('目标目录不存在：' + target);
info('环境检测');
ok('node ' + process.version);
for (const c of ['rustc', 'cargo', 'git']) has(c) ? ok(c + ' 已安装') : warn(c + ' 未检测到（Tauri 编译必需 rustc/cargo）');
const srcData = dataPath
  || (process.env.APPDATA ? path.join(process.env.APPDATA, 'local-service-manager', 'data.json') : null)
  || path.join(process.env.HOME || '', '.config', 'local-service-manager', 'data.json');
const srcIcons = path.dirname(srcData) ? path.join(path.dirname(srcData), 'icons') : null;
const destDataDir = path.join(target, 'app-data');
fs.mkdirSync(destDataDir, { recursive: true });
if (fs.existsSync(srcData)) {
  const db = JSON.parse(fs.readFileSync(srcData, 'utf8'));
  fs.copyFileSync(srcData, path.join(destDataDir, 'data.json'));
  ok(`data.json 已迁移（服务 ${db.services?.length || 0}、终端 ${db.terminals?.length || 0}、方案 ${db.profiles?.length || 0}、工作区 ${db.workspaces?.length || 0}）`);
  if (srcIcons && fs.existsSync(srcIcons)) {
    const destIcons = path.join(destDataDir, 'icons');
    fs.mkdirSync(destIcons, { recursive: true });
    let n = 0;
    for (const f of fs.readdirSync(srcIcons)) { fs.copyFileSync(path.join(srcIcons, f), path.join(destIcons, f)); n++; }
    ok(`图标已迁移 ${n} 个 → app-data/icons`);
  } else warn('未找到 icons 目录（自定义图片图标将回退为字母图标）');
} else warn('未找到 data.json（用 --data 指定或先运行 Electron 版产生数据）');
const report = path.join(destDataDir, 'MIGRATION-REPORT.md');
fs.writeFileSync(report, `# Tauri 迁移报告
生成时间：${new Date().toISOString()}
## 已迁移
- data.json（数据结构无需转换，Rust 端按同构 JSON 读写）
- icons/（服务自定义图标）
## 检查清单（对照 docs/06-tauri-migration.md）
- [ ] src-tauri 添加 portable-pty（替代 node-pty）
- [ ] 进程树终止：taskkill /T /F（Win）与 killpg（Unix）在 Rust 端重写
- [ ] IPC：ipcRenderer.invoke → #[tauri::command]
- [ ] 托盘/全局快捷键/自启动：tray-icon / global-shortcut / autostart 插件
- [ ] 自动更新：tauri-plugin-updater（对应 electron-updater）
- [ ] git/WebDAV/探针：Rust reqwest + 自定义 command
- [ ] 渲染层：src/ 前端可原样复用（xterm.js 不变）
- [ ] 密钥库：Rust 端 AES-256-GCM（aes-gcm crate）+ 相同 vault.lsm 格式
`);
ok('报告已生成：' + report);
info('完成。按报告清单推进 Rust 侧实现；数据无需再迁移。');
