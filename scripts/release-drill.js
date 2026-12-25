#!/usr/bin/env node
/** [v11] 发布演练自动化：跑可自动门禁 → 生成演练报告（自动项填结果，人工项留 checkbox）。
 *  用法：node scripts/release-drill.js [--with-dist]  产物 docs/release-drill-<ver>.md */
const fs = require('fs'), path = require('path'), cp = require('child_process');
const root = path.join(__dirname, '..');
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const electronBin = require('electron');        /* node 上下文 → Electron 二进制路径（devDependency） */
const runElectron = args => cp.spawnSync(electronBin, args, { cwd: root, encoding: 'utf8', timeout: 120000 });
const steps = [];
const run = (name, cmd, opts = {}) => {
  const t0 = Date.now();
  const r = cp.spawnSync(process.execPath, cmd, { cwd: root, stdio: 'pipe', encoding: 'utf8', shell: opts.shell || false });
  const ok = r.status === 0;
  steps.push({ name, auto: true, ok, ms: Date.now() - t0, out: String(r.stdout || r.stderr || '').split('\n').slice(-3).join('\n').slice(0, 300) });
  console.log(`${ok ? '✓' : '✗'} ${name} (${Date.now() - t0}ms)`);
  return ok;
};
let failed = 0;
{
  const t0 = Date.now();
  const r = runElectron(['.', '--smoke']);
  const ok = r.status === 0;
  steps.push({ name: '冒烟（Electron 二进制）', auto: true, ok, ms: Date.now() - t0,
    out: String(r.stdout || r.stderr || '').split('\n').slice(-3).join('\n').slice(0, 300) });
  console.log(`${ok ? '✓' : '✗'} 冒烟 (${Date.now() - t0}ms)`);
  if (!ok) failed++;
}
{
  const t0 = Date.now();
  const r = cp.spawnSync(process.execPath, ['scripts/parity-report.js'], { cwd: root, encoding: 'utf8' });
  const ok = r.status === 0;
  steps.push({ name: 'parity 门禁', auto: true, ok, ms: Date.now() - t0, out: String(r.stdout || '').split('\n').slice(-2).join('\n') });
  console.log(`${ok ? '✓' : '✗'} parity (${Date.now() - t0}ms)`);
  if (!ok) failed++;
}
if (!run('i18n 门禁', ['scripts/i18n-check.js'])) failed++;
const rel = path.join(root, 'release');
const hasArtifacts = fs.existsSync(rel) && fs.readdirSync(rel).some(f => /\.(exe|dmg|AppImage|zip)$/.test(f));
if (fs.existsSync(path.join(root, 'docs', '09-parity.md'))) steps.push({ name: 'parity 报告', auto: true, ok: true, note: 'docs/09-parity.md 已生成' });
if (hasArtifacts) { if (!run('更新源完整性', ['scripts/update-test.js'])) failed++; }
else console.log('- 无 release/ 产物，跳过更新源校验');
const manual = ['干净机安装（Win/mac/Linux 各一，docs/11 §安装验收）', '自动更新升级路径（上一版本→本版本，三平台各一次）',
  '签名验证（docs/10 命令矩阵）', '降级预案（数据目录拷回旧版可读）', '发布公告评审（docs/12 模板）'];
const md = [`# 发布演练报告 · v${pkg.version}`, '', `生成：${new Date().toISOString()}`, '',
  '## 自动门禁', '', '| 步骤 | 结果 | 耗时 |', '|---|---|---|',
  ...steps.map(s => `| ${s.name} | ${s.ok ? '✅' : '⛔'} | ${s.ms || '-'}ms |`),
  '', failed ? `## ⛔ 自动门禁失败 ${failed} 项，禁止发布` : '## ✅ 自动门禁全部通过', '',
  '## 人工验收（逐项勾选）', '', ...manual.map(m => `- [ ] ${m}`), '',
  '> 全部勾选后方可打正式 tag（详见 docs/11）。', ''].join('\n');
const outFile = path.join(root, 'docs', `release-drill-${pkg.version}.md`);
fs.writeFileSync(outFile, md);
console.log(`[release-drill] 报告 → ${outFile}`);
if (failed) process.exit(1);
