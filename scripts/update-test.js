#!/usr/bin/env node
/** [v11] 更新源完整性：解析 release/latest*.yml → 产物存在 → sha512 与 yml 声明一致 → 版本号合法。
 *  该门禁防“打了 tag 但更新源坏”这类发布事故。 */
const fs = require('fs'), path = require('path'), crypto = require('crypto');
const rel = path.join(__dirname, '..', 'release');
const fail = m => { console.error('[update-test] ✗ ' + m); process.exit(1); };
if (!fs.existsSync(rel)) fail('release/ 不存在（先 npm run dist）');
const ymls = fs.readdirSync(rel).filter(f => /^latest.*\.yml$/.test(f));
if (!ymls.length) fail('未找到 latest*.yml（electron-updater 无法发现更新）');
for (const yml of ymls) {
  const text = fs.readFileSync(path.join(rel, yml), 'utf8');
  const version = (/^version:\s*(\S+)/m.exec(text) || [])[1];
  if (!version) fail(`${yml} 无 version 字段`);
  if (!/^\d+\.\d+\.\d+/.test(version)) fail(`${yml} version 格式非法：${version}`);
  const lines = text.split(/\r?\n/);
  let checked = 0;
  for (let i = 0; i < lines.length; i++) {
    const m = /^\s*-\s+url:\s*(\S+)\s*$/.exec(lines[i]);       /* 【D5】url 与 sha512 异行（builder 实际格式） */
    if (!m) continue;
    let sha = null;
    for (let k = i + 1; k <= i + 2 && k < lines.length; k++) {
      const s = /^\s*sha512:\s*(\S+)\s*$/.exec(lines[k]);
      if (s) { sha = s[1]; break; }
    }
    if (!sha) fail(`${yml} 条目缺 sha512：${m[1]}`);
    const name = path.basename(m[1]);
    const f = path.join(rel, name);
    if (!fs.existsSync(f)) fail(`产物缺失：${name}`);
    const actual = crypto.createHash('sha512').update(fs.readFileSync(f)).digest('base64');
    if (actual !== sha) fail(`sha512 不匹配：${name}`);
    checked++;
    console.log(`[update-test] ✓ ${name} sha512 一致`);
  }
  if (!checked) fail(`${yml} 未解析出任何产物条目（解析器与格式失配，禁止放行）`);
  console.log(`[update-test] ${yml} → v${version}，${checked} 个产物校验通过`);
}

console.log('[update-test] 更新源完整性通过');
