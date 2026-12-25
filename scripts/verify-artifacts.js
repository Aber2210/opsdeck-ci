/** 产物验证：签名状态 / dmg 完整性 / SHA256SUMS；CI 在 dist 后执行，失败退出码 1 */
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const crypto = require('crypto');
const REL = path.join(__dirname, '..', 'release');
const run = (cmd, args) => { const r = spawnSync(cmd, args, { encoding: 'utf8' }); return { code: r.status, out: String(r.stdout || '') + String(r.stderr || '') }; };
const ok = m => console.log('\x1b[32m[✓]\x1b[0m ' + m);
const warn = m => console.log('\x1b[33m[!]\x1b[0m ' + m);
const fail = m => { console.error('\x1b[31m[✗]\x1b[0m ' + m); process.exitCode = 1; };
if (!fs.existsSync(REL)) { fail('release/ 不存在'); process.exit(1); }
const sums = [];
for (const f of fs.readdirSync(REL)) {
  const p = path.join(REL, f);
  if (!fs.statSync(p).isFile()) continue;
  if (/\.(exe|dmg|AppImage|zip|blockmap)$/.test(f)) {
    const h = crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
    sums.push(`${h}  ${f}`);
    ok(`${f}  sha256=${h.slice(0, 16)}…`);
  }
}
if (sums.length) { fs.writeFileSync(path.join(REL, 'SHA256SUMS'), sums.join('\n') + '\n'); ok(`SHA256SUMS 已写入（${sums.length} 个文件）`); }
else warn('没有发现可校验的安装包');
if (process.platform === 'win32' && process.env.CSC_LINK) {
  for (const f of fs.readdirSync(REL).filter(x => x.endsWith('.exe'))) {
    const r = run('powershell.exe', ['-NoProfile', '-Command', `(Get-AuthenticodeSignature "${path.join(REL, f)}").Status`]);
    if (r.code === 0 && r.out.trim() === 'Valid') ok(`${f} 签名有效`);
    else fail(`${f} 签名状态：${r.out.trim() || 'unknown'}`);
  }
} else if (process.platform === 'win32') warn('未设置 CSC_LINK，跳过 Windows 签名校验');
if (process.platform === 'darwin') {
  for (const f of fs.readdirSync(REL).filter(x => x.endsWith('.dmg'))) {
    const r = run('hdiutil', ['verify', path.join(REL, f)]);
    if (r.code === 0) ok(`${f} dmg 校验通过`); else fail(`${f} dmg 校验失败`);
  }
  for (const dir of ['mac', 'mac-arm64', 'mac-universal']) {
    const d = path.join(REL, dir);
    if (!fs.existsSync(d)) continue;
    for (const sub of fs.readdirSync(d)) {
      const app = path.join(d, sub);
      if (sub.endsWith('.app')) {
        const r = run('codesign', ['--verify', '--deep', '--strict', app]);
        if (r.code === 0) ok(`${sub} codesign 通过`); else fail(`${sub} codesign 失败：${r.out.slice(0, 120)}`);
      }
    }
  }
}
console.log(process.exitCode ? '\n验证未全部通过' : '\n验证完成');
