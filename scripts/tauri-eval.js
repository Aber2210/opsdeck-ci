#!/usr/bin/env node
/** [N105] Tauri 默认轨评估终稿：依 docs/09-parity 实数据 + 显式 CI 证据裁决。
 *  判据 3/4（三平台 cargo test / 双轨 e2e）本脚本不执行，默认视为未知，不得仅凭静态 parity 切换默认轨；
 *  仅当显式环境变量 LSM_TAURI_CARGO_OK=1 且 LSM_TAURI_E2E_OK=1 时才允许裁决为切换。 */
const fs = require('fs'), path = require('path');
const root = path.join(__dirname, '..');

function parseParity(md) {
  const rows = [];
  for (const line of String(md || '').split(/\r?\n/)) {
    const m = /^\|\s*`([^`]+)`\s*\|\s*([^|]+?)\s*\|\s*([^|]+?)\s*\|\s*$/.exec(line);
    if (!m) continue;
    rows.push({ ch: m[1], electron: m[2], tauri: m[3] });
  }
  const total = rows.length;
  const ok = rows.filter(r => r.tauri.startsWith('✅')).length;
  const stub = rows.filter(r => r.tauri.includes('桩')).length;
  const bad = rows.filter(r => r.electron.startsWith('✅') && r.tauri.startsWith('⛔')).length;
  return { total, ok, stub, bad, ratio: total ? ok / total : 0 };
}

function evaluate(parityMd, opts = {}) {
  const st = parseParity(parityMd);
  const c1 = st.total > 0 && st.bad === 0;
  const c2 = st.total > 0 && st.bad === 0 && st.ratio >= 0.9;
  const c3 = opts.cargoTestGreen === true;
  const c4 = opts.e2eGreen === true;
  const switchAllowed = c1 && c2 && c3 && c4;
  const verdict = switchAllowed ? '切换 Tauri 默认轨' : '维持 Electron 默认轨';
  return { stats: st, c1, c2, c3, c4, verdict };
}

function renderReport(res, nowIso) {
  const { stats: st, c1, c2, c3, c4, verdict } = res;
  const mark = b => (b ? '✅' : '⛔');
  const evidence = b => (b ? '✅ 已提供' : '⏳ 未提供');
  const reasons = [];
  if (!c1) reasons.push(`静态判据 1 未过：⛔ ${st.bad}`);
  if (!c2) reasons.push(`静态判据 2 未过：实覆盖 ${(st.ratio * 100).toFixed(0)}%（上限门槛 90%，⛔ ${st.bad}，桩 ${st.stub}）`);
  if (!c3) reasons.push('判据 3 未确认：三平台 cargo test 绿须由 CI 产物/显式证据提供');
  if (!c4) reasons.push('判据 4 未确认：双轨 e2e 绿须由 CI 产物/显式证据提供');
  return [`# Tauri 默认轨评估（终稿 v14.0）`, '',
    `生成：${new Date(nowIso || Date.now()).toISOString()} · 依据 docs/14 判据与 docs/09-parity（${st.total} 通道）`, '',
    `| 判据 | 数值 | 结果 |`, `|---|---|---|`,
    `| 1. Electron 列全绿（⛔=0） | ⛔ ${st.bad} | ${mark(c1)} |`,
    `| 2. Rust 实覆盖 ≥90% 且 ⛔=0 | ✅ ${st.ok}/${st.total}（${(st.ratio * 100).toFixed(0)}%），桩 ${st.stub} | ${mark(c2)} |`,
    `| 3. 三平台 cargo test 绿（需显式 CI 证据） | ${evidence(c3)} | ${c3 ? '✅' : '⏳'} |`,
    `| 4. 双轨 e2e 绿（需显式 CI 证据） | ${evidence(c4)} | ${c4 ? '✅' : '⏳'} |`, '',
    `## 裁决`, '', `**${verdict}**。`, '',
    `理由：${reasons.length ? reasons.join('；') : '四项判据全部满足（显式证据已提供）'}。`, '',
    `> 诚实声明：本报告由 parity 数据与显式证据生成；静态判据 1/2 通过不等于可切换默认轨，默认发布轨保持 Electron。`, ''].join('\n');
}

if (require.main === module) {
  const parity = fs.readFileSync(path.join(root, 'docs/09-parity.md'), 'utf8');
  const res = evaluate(parity, {
    cargoTestGreen: process.env.LSM_TAURI_CARGO_OK === '1',
    e2eGreen: process.env.LSM_TAURI_E2E_OK === '1',
  });
  const out = process.argv.includes('--out') ? process.argv[process.argv.indexOf('--out') + 1] : path.join(root, 'docs/30-tauri-eval-final.md');
  fs.writeFileSync(out, renderReport(res, Date.now()));
  console.log(`[tauri-eval] 裁决：${res.verdict}（✅${res.stats.ok}/⛔${res.stats.bad}/桩${res.stats.stub}/${res.stats.total}；cargo=${res.c3 ? 'ok' : 'unknown'}；e2e=${res.c4 ? 'ok' : 'unknown'}）→ ${path.relative(root, out).replace(/\\/g, '/')}`);
}

module.exports = { parseParity, evaluate, renderReport };
