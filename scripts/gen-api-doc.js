#!/usr/bin/env node
/** [N106] 文档站与 parity 同源 API 参考生成：修正 args/channel 取值，兼容 E2E 条件 invoke，导出纯函数供单测。 */
const fs = require('fs'), path = require('path');
const root = path.join(__dirname, '..');
const INVOKE_RE = /^\s{2}([A-Za-z]\w*):\s*\(([^)]*)\)\s*=>\s*(?:[A-Z_][A-Z0-9_]*\s*\?\s*)?ipcRenderer\.invoke\('([^']+)'/gm;
const EVENT_RE = /^\s{2}(on[A-Z]\w*):\s*\(cb\)\s*=>[^\n]*ipcRenderer\.on\('([^']+)'/gm;

function parsePreload(src) {
  const rows = [...String(src || '').matchAll(INVOKE_RE)].map(m => ({ fn: m[1], args: m[2], ch: m[3] }));
  const evs = [...String(src || '').matchAll(EVENT_RE)].map(m => ({ fn: m[1], ch: m[2] }));
  return { rows, evs };
}

function channelStatus(paritySrc, ch) {
  return new RegExp(`\\| \`${String(ch).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\` \\| ✅`).test(String(paritySrc || '')) ? '✅' : '⛔';
}

function buildApiDoc(preloadSrc, paritySrc) {
  const { rows, evs } = parsePreload(preloadSrc);
  const status = ch => channelStatus(paritySrc, ch);
  const md = ['# API 参考（渲染层 `window.api`）', '',
    '> 由 `scripts/gen-api-doc.js` 自动生成（源：preload.js + docs/09-parity.md），请勿手改。', '',
    '## invoke 命令', '', '| 方法 | 参数 | 通道 | Electron |', '|---|---|---|---|',
    ...rows.map(r => `| \`api.${r.fn}(${r.args})\` | ${r.args || '—'} | \`${r.ch}\` | ${status(r.ch)} |`),
    '', '## 事件订阅', '', '| 方法 | 通道 |', '|---|---|',
    ...evs.map(e => `| \`api.${e.fn}(cb)\` | \`${e.ch}\` |`), ''].join('\n');
  return { md, invoke: rows.length, events: evs.length };
}

if (require.main === module) {
  const preload = fs.readFileSync(path.join(root, 'preload.js'), 'utf8');
  const parity = fs.readFileSync(path.join(root, 'docs', '09-parity.md'), 'utf8');
  const { md, invoke, events } = buildApiDoc(preload, parity);
  fs.mkdirSync(path.join(root, 'docs-site', 'api'), { recursive: true });
  fs.writeFileSync(path.join(root, 'docs-site', 'api', 'index.md'), md);
  console.log(`[gen-api-doc] ${invoke} invoke / ${events} events → docs-site/api/index.md`);
}

module.exports = { parsePreload, buildApiDoc, channelStatus, INVOKE_RE, EVENT_RE };
