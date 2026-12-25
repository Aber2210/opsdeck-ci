#!/usr/bin/env node
/** [更新通道] 发布脚本：打包免安装 zip → gh release create/upload（私有仓库）。
 *  用法：node scripts/gh-release.js [--notes-file <path>]
 *  前置：gh cli 已登录（gh auth status）；产物 release/*.zip + latest.yml。
 *  本机沙箱/无构建工具链时附加绕行（正常 CI 不需要）：
 *    ELECTRON_MIRROR / ELECTRON_BUILDER_BINARIES_MIRROR（镜像）
 *    --config.npmRebuild=false（无 node-gyp/VS 时；内置终端按应用降级路径处理）
 *    --config.electronDist=node_modules/electron/dist（app-builder 直连被拦时用本地 dist） */
const { execSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const root = path.join(__dirname, '..');
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const ver = 'v' + pkg.version;
const tag = ver;
const sh = c => { try { return execSync(c, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }); } catch (e) { console.error(e.stderr || e.message); process.exit(1); } };
const args = process.argv.slice(2);
const notesIdx = args.indexOf('--notes-file');
const notesFile = notesIdx >= 0 ? args[notesIdx + 1] : null;

console.log('[gh-release] 1) 打包免安装 zip …');
sh('npx electron-builder --config.npmRebuild=false --config.electronDist=node_modules/electron/dist --config.win.signAndEditExecutable=false');

const relDir = path.join(root, 'release');
const assets = fs.readdirSync(relDir).filter(f => f.endsWith('.zip') || f === 'latest.yml').map(f => path.join(relDir, f));
if (!assets.some(f => f.endsWith('.zip'))) { console.error('[gh-release] 未找到 zip 产物'); process.exit(1); }
console.log('[gh-release] 产物：', assets.map(a => path.basename(a)).join(', '));

const pub = [].concat(pkg.build.publish || [])[0] || {};
const repo = `${pub.owner}/${pub.repo}`;
console.log(`[gh-release] 2) 创建 release ${tag} → ${repo}`);
const notesArg = notesFile ? `--notes-file "${notesFile}"` : `--notes "OpsDeck ${ver} 免安装版（解压即用）。"`;
const exists = sh(`gh release view ${tag} -R ${repo} --json name -q .name 2>nul || echo __none__`).trim();
if (exists !== '__none__') {
  console.log('[gh-release] release 已存在 → 上传资产覆盖');
  sh(`gh release upload ${tag} ${assets.map(a => '"' + a + '"').join(' ')} -R ${repo} --clobber`);
} else {
  sh(`gh release create ${tag} ${assets.map(a => '"' + a + '"').join(' ')} -R ${repo} --title "OpsDeck ${ver}" ${notesArg}`);
}
console.log(`[gh-release] ✓ 完成：gh release view ${tag} -R ${repo}`);
