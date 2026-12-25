#!/usr/bin/env node
/** [N119 R311] 15.0 scope 生成器与议程：聚合 docs/01 剩余项、deprecations（弃用执行）、
 *  fedLeaseStats（quorum 证据判据，quorum-review 纯函数）与 docs/09-parity（Tauri 复评数据，tauri-eval）。
 *  只读生成，不切换默认轨、不改代码。 */
const fs = require('fs');
const path = require('path');
const { parseMatrix } = require('./check-capability-matrix.js');
const { quorumReviewCore, LABEL } = require('./quorum-review.js');
const { evaluate } = require('./tauri-eval.js');

function summarizeMatrix(matrixText) {
  const rows = parseMatrix(matrixText);
  const ok = rows.filter(r => r.status.startsWith('✅')).length;
  const warn = rows.filter(r => r.status.startsWith('⚠')).length;
  const no = rows.filter(r => r.status.startsWith('❌')).length;
  const remaining = rows.filter(r => r.status.startsWith('❌') || r.status.startsWith('⚠'))
    .map(r => ({ id: r.id, title: r.title, status: r.status[0] }));
  return { total: rows.length, ok, warn, no, remaining };
}

function validateDeprecations(deprecations) {
  if (!deprecations || deprecations.entries === undefined) return [];
  if (!Array.isArray(deprecations.entries)) return ['entries 必须为数组'];
  const issues = [];
  const seen = new Set();
  deprecations.entries.forEach((e, i) => {
    if (!e || typeof e !== 'object') { issues.push(`entries[${i}] 非对象`); return; }
    for (const k of ['target', 'field', 'since', 'remove']) if (!e[k]) issues.push(`entries[${i}] 缺少 ${k}`);
    const key = `${e.target}|${e.field}`;
    if (seen.has(key)) issues.push(`entries[${i}] 重复条目 ${key}`);
    seen.add(key);
  });
  return issues;
}

function buildScope({ matrixText = '', deprecations = {}, quorum = { stats: null, days: 0 }, tauri = {}, version = '15.0', now = Date.now() } = {}) {
  const m = summarizeMatrix(matrixText);
  const depIssues = validateDeprecations(deprecations);
  if (depIssues.length) throw new Error('deprecations 校验失败：' + depIssues.join('；'));
  const entries = Array.isArray(deprecations.entries) ? deprecations.entries : [];
  const dep = entries.map(e => ({
    target: e.target || '', field: e.field || '', since: e.since || '', remove: e.remove || '',
    removed: e.removed || '', status: e.removed ? 'removed' : 'pending', message: e.message || '',
  }));
  const qv = quorumReviewCore(quorum.stats, quorum.days);
  const te = evaluate(tauri.parityMd || '', { cargoTestGreen: !!tauri.cargoTestGreen, e2eGreen: !!tauri.e2eGreen });
  const lines = [
    `# ${version} Scope 与议程（自动生成）`,
    '',
    `> 由 \`scripts/15.0-scope.js\` 生成（${new Date(now).toISOString()}）。来源：docs/01 矩阵、\`deprecations.json\`、\`fedLeaseStats\`（quorum-review）、docs/09-parity（tauri-eval）。`,
    '',
    '## 议程一：弃用执行（deprecations）',
    ...(dep.length
      ? dep.map(d => `- [${d.status === 'removed' ? 'x' : ' '}] ${d.target} ${d.field}（since ${d.since || '—'}；remove ${d.remove || '—'}；removed ${d.removed || '—'}）${d.message ? ` — ${d.message}` : ''}`)
      : ['- （deprecations.json 无条目）']),
    '',
    '## 议程二：quorum 证据判据（fedLeaseStats）',
    `- 结论：**${qv}** —— ${LABEL[qv] || qv}`,
    `- 采集天数：${Number(quorum.days) || 0}（需 ≥90 天）；stats：${quorum.stats ? JSON.stringify(quorum.stats) : '无数据（≠0）'}`,
    '- 判据：<90 天 = insufficient（维持暂缓，不视为零冲突）；conflicts>10 = review（进入 15.0 实装评审）；否则 hold。',
    '',
    '## 议程三：Tauri 默认轨复评数据（docs/09-parity）',
    `- 静态判据：Electron ⛔ ${te.stats.bad}；Rust 实覆盖 ${te.stats.ok}/${te.stats.total}（${(te.stats.ratio * 100).toFixed(0)}%）；桩 ${te.stats.stub}`,
    `- 判据 3（三平台 cargo test）：${te.c3 ? '✅ 已提供' : '⏳ 未提供'}；判据 4（双轨 e2e）：${te.c4 ? '✅ 已提供' : '⏳ 未提供'}`,
    `- 当前裁决：**${te.verdict}**（静态判据通过不等于可切默认轨；四项判据全绿且显式证据前默认发布轨保持 Electron）`,
    '',
    '## 附：需求矩阵剩余项',
    `- 总行 ${m.total}；✅ ${m.ok}；⚠ ${m.warn}；❌ ${m.no}；剩余 ${m.remaining.length} 项（明细随矩阵更新，分组节奏见 docs/37）`,
  ];
  for (const r of m.remaining) lines.push(`- ${r.id} ${r.status} ${r.title}`);
  lines.push('');
  return {
    matrix: m,
    deprecations: dep,
    quorum: { verdict: qv, label: LABEL[qv] || qv, days: Number(quorum.days) || 0 },
    tauri: { verdict: te.verdict, stats: te.stats, c3: te.c3, c4: te.c4 },
    markdown: lines.join('\n'),
  };
}

function argVal(args, name) {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : null;
}

if (require.main === module) {
  const args = process.argv.slice(2);
  const root = path.join(__dirname, '..');
  const matrixFile = argVal(args, '--matrix') || path.join(root, 'docs', '01-需求文档.md');
  let matrixText = '';
  try { matrixText = fs.readFileSync(matrixFile, 'utf8'); } catch { console.error('[15.0-scope] 无法读取矩阵：' + matrixFile); process.exit(1); }
  let deprecations = { entries: [] };
  const depFile = argVal(args, '--deprecations') || path.join(root, 'deprecations.json');
  try { deprecations = JSON.parse(fs.readFileSync(depFile, 'utf8')); }
  catch (e) { console.error('[15.0-scope] 无法读取 deprecations：' + depFile + '（' + e.message + '）'); process.exit(1); }
  const depIssues = validateDeprecations(deprecations);
  if (depIssues.length) { for (const x of depIssues) console.error('[15.0-scope] deprecations: ' + x); process.exit(1); }
  let quorum = { stats: null, days: 0 };
  const dataPath = argVal(args, '--data') || path.join(process.env.HOME || process.env.USERPROFILE || '.', '.local-service-manager', 'data.json');
  try {
    const db = JSON.parse(fs.readFileSync(dataPath, 'utf8'));
    const st = db.fedLeaseStats || null;
    const firstAt = (st || {}).firstAt || (st || {}).lastAt;
    quorum = { stats: st, days: firstAt ? Math.floor((Date.now() - firstAt) / 86400000) : 0 };
  } catch {}
  let parityMd = '';
  try { parityMd = fs.readFileSync(argVal(args, '--parity') || path.join(root, 'docs', '09-parity.md'), 'utf8'); } catch {}
  const nowArg = argVal(args, '--now');
  const scope = buildScope({
    matrixText, deprecations, quorum,
    tauri: { parityMd, cargoTestGreen: process.env.LSM_TAURI_CARGO_OK === '1', e2eGreen: process.env.LSM_TAURI_E2E_OK === '1' },
    now: nowArg ? Number(nowArg) : Date.now(),
  });
  if (args.includes('--print')) { process.stdout.write(scope.markdown); process.exit(0); }
  const out = argVal(args, '--out') || path.join(root, 'docs', '34-15.0-scope.md');
  const norm = t => String(t || '').replace(/（\d{4}-\d{2}-\d{2}T[^）]*）/g, '（TS）');
  if (args.includes('--check')) {
    let cur = '';
    try { cur = fs.readFileSync(out, 'utf8'); } catch {}
    if (!cur) { console.error('[15.0-scope] --check：缺少 ' + path.relative(root, out).replace(/\\/g, '/')); process.exit(1); }
    if (norm(cur) !== norm(scope.markdown)) { console.error('[15.0-scope] --check：生成物过期，请重跑 node scripts/15.0-scope.js'); process.exit(1); }
    console.log('[15.0-scope] --check ✓ 与当前矩阵/deprecations/quorum/parity 一致');
    process.exit(0);
  }
  fs.writeFileSync(out, scope.markdown);
  console.log(`[15.0-scope] 写入 ${path.relative(root, out).replace(/\\/g, '/')}：剩余 ${scope.matrix.remaining.length} 项；弃用 ${scope.deprecations.length}；quorum=${scope.quorum.verdict}；tauri=${scope.tauri.verdict}`);
}

module.exports = { summarizeMatrix, validateDeprecations, buildScope };
