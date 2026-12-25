#!/usr/bin/env node
/** [v9] 发布前四重门禁：版本一致性 / parity / 冒烟报告 / 标签匹配 */
const fs = require('fs'), path = require('path'), cp = require('child_process');
const root = path.join(__dirname, '..');
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const fail = m => { console.error('[release-check] ✗ ' + m); process.exit(1); };
const ok = m => console.log('[release-check] ✓ ' + m);
/* 1) 版本一致 */
const mainjs = fs.readFileSync(path.join(root, 'main.js'), 'utf8');
const tauri = JSON.parse(fs.readFileSync(path.join(root, 'src-tauri/tauri.conf.json'), 'utf8'));
for (const [name, v] of [['package.json', pkg.version], ['main.js header', /v(\d+\.\d+\.\d+)/.exec(mainjs)?.[1]], ['tauri.conf', tauri.version]])
  if (v !== pkg.version) fail(`${name} 版本 ${v} ≠ ${pkg.version}`);
ok(`版本一致 ${pkg.version}（package/main/tauri）`);
/* [S-21] 更新通道断言：占位符 URL 发布出的产物永远无法自动更新 */
const pub = pkg.build && pkg.build.publish && [].concat(pkg.build.publish)[0];
if (pub && pub.provider === 'github') {
  if (!pub.owner || !pub.repo) fail('build.publish.github 缺 owner/repo');
  else ok(`更新通道 github://${pub.owner}/${pub.repo}（私有仓库，PAT 检查/下载）`);
} else if (pub && /example\.com/i.test(String(pub.url || ''))) fail('build.publish.url 仍是占位符——发布前必须配置真实更新服务器');
else if (pub) ok(`更新通道 ${pub.url}`);
/* 2) parity */
cp.spawnSync(process.execPath, ['scripts/parity-report.js'], { stdio: 'inherit', cwd: root });
if (cp.spawnSync(process.execPath, ['scripts/parity-report.js'], { cwd: root }).status !== 0) fail('parity 未通过');
/* 3) 冒烟报告存在且全绿（CI 先跑 npm run smoke） */
/* [v15.0.1] 与 main.js 冒烟写盘同源：LSM_REPORT_DIR 优先 */
const reportDir = process.env.LSM_REPORT_DIR || (process.env.APPDATA ? path.join(process.env.APPDATA, 'local-service-manager')
  : path.join(process.env.HOME || '', '.config', 'local-service-manager'));
const smokePath = path.join(reportDir, 'smoke-report.json');
if (!fs.existsSync(smokePath)) { console.warn('[release-check] ! 未找到冒烟报告（本地跳过，CI 必须存在）'); }
else {
  const sr = JSON.parse(fs.readFileSync(smokePath, 'utf8'));
  if (sr.summary && sr.summary.failed) fail(`冒烟失败 ${sr.summary.failed} 项`);
  ok(`冒烟 ${sr.summary.total} 项全绿`);
}
/* 4) tag 匹配（仅 CI tag 构建时） */
if (process.env.GITHUB_REF && process.env.GITHUB_REF.startsWith('refs/tags/')) {
  const tag = process.env.GITHUB_REF.replace('refs/tags/', '');
  if (tag.replace(/^v/, '') !== pkg.version) fail(`tag ${tag} ≠ 版本 ${pkg.version}`);
  ok(`tag 匹配 ${tag}`);
}
console.log('[release-check] 通过');
