#!/usr/bin/env node
/** [N121 R304] lsmctl 契约页生成器：单一来源 scripts/lsmctl.js 的 COMMANDS。
 *  同步生成 docs/25-lsmctl.md 与 docs-site/guide/lsmctl.md；--check 校验与源码一致（docs:check 同源门禁）。 */
const fs = require('fs');
const path = require('path');
const { COMMANDS } = require('./lsmctl.js');

const ROOT = path.join(__dirname, '..');

function renderContract(commands = COMMANDS) {
  const rows = (commands || []).map(c => `| \`lsmctl ${c.name}${c.args ? ' ' + c.args : ''}\` | ${c.desc} |`);
  return [
    '# lsmctl —— headless CLI 契约',
    '',
    '> 由 `scripts/gen-lsmctl-doc.js` 从 `scripts/lsmctl.js` 的 `COMMANDS` 单一来源生成；请勿手改本页（`docs:check` 做同源校验）。',
    '',
    '## 环境变量',
    '- `LSM_API_URL`（或 `LSM_API`）：默认 `http://127.0.0.1:9929`',
    '- `LSM_API_TOKEN`（或 `LSM_TOKEN`）：REST API 令牌（`Authorization: Bearer`）',
    '- `LSM_OPS_PIN`：`start`/`stop` 写操作 confirm 协议所需 PIN（启用时）',
    '',
    '## 命令契约',
    '| 命令 | 说明 |',
    '|---|---|',
    ...rows,
    '',
    '## 输出稳定性承诺',
    '- `status`/`services`/`profiles`/`federation` 的核心字段名跨 minor 稳定（新增字段为兼容变更）；',
    '  字段移除/改名必须跨 major 并在 `docs/23` 公示。',
    '- `--json` 为机器消费契约；表格输出仅供人读。',
    '',
    '## 安全模型',
    'REST 默认绑定 `127.0.0.1`；若改绑 `0.0.0.0`，任何持令牌者均可启停服务（令牌走环境变量/密钥管理，勿入 shell 历史）。',
    '写操作速率限制 10 次/分钟并全程审计。',
    '',
  ].join('\n');
}

function contractTargets(rootDir = ROOT) {
  return [
    path.join(rootDir, 'docs', '25-lsmctl.md'),
    path.join(rootDir, 'docs-site', 'guide', 'lsmctl.md'),
  ];
}

function checkLsmctlDoc(rootDir = ROOT) {
  const expected = renderContract();
  /* checkout 行尾差异（Windows CI autocrlf → CRLF）不影响同源性判定 */
  const norm = t => String(t).replace(/\r\n/g, '\n');
  const issues = [];
  for (const f of contractTargets(rootDir)) {
    let cur = null;
    try { cur = fs.readFileSync(f, 'utf8'); } catch {}
    if (cur == null) issues.push(path.relative(rootDir, f).replace(/\\/g, '/'));
    else if (norm(cur) !== norm(expected)) issues.push(path.relative(rootDir, f).replace(/\\/g, '/') + '（过期）');
  }
  return { ok: issues.length === 0, issues, expected };
}

if (require.main === module) {
  const check = process.argv.includes('--check');
  if (check) {
    const r = checkLsmctlDoc(ROOT);
    if (!r.ok) { for (const x of r.issues) console.error('[lsmctl-doc] ' + x); process.exit(1); }
    console.log(`[lsmctl-doc] ✓ 契约页与 COMMANDS（${COMMANDS.length} 条）一致`);
    process.exit(0);
  }
  const md = renderContract();
  for (const f of contractTargets(ROOT)) {
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, md);
  }
  console.log(`[lsmctl-doc] 写入 docs/25-lsmctl.md 与 docs-site/guide/lsmctl.md（${COMMANDS.length} 条命令）`);
}

module.exports = { renderContract, checkLsmctlDoc, contractTargets, COMMANDS };
