#!/usr/bin/env node
/** [N119 R316] 性能年报生成：读取历史样本（render-last*.json / bench-report.json / smoke-report.json），
 *  按月份分桶计算 p50/p90，输出 Markdown 年报（默认 docs/35-perf-annual.md）。纯函数 + CLI。 */
const fs = require('fs');
const path = require('path');

const pad = n => String(n).padStart(2, '0');
function monthKey(ts) {
  const d = new Date(Number(ts));
  return Number.isNaN(d.getTime()) ? 'unknown' : `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}`;
}
/** nearest-rank 分位数：排序后取 ceil(p*n)-1（n>0） */
function quantile(values, p) {
  const a = (values || []).map(Number).filter(Number.isFinite).sort((x, y) => x - y);
  if (!a.length) return null;
  const idx = Math.min(a.length - 1, Math.max(0, Math.ceil(p * a.length) - 1));
  return a[idx];
}
function summarizeSamples(samples) {
  const map = new Map();
  for (const s of samples || []) {
    const kind = String(s.kind || 'unknown');
    const month = monthKey(s.ts);
    const key = month + '|' + kind;
    let g = map.get(key);
    if (!g) { g = { month, kind, values: [] }; map.set(key, g); }
    const ms = Number(s.ms);
    if (Number.isFinite(ms)) g.values.push(ms);
  }
  return [...map.values()].map(g => ({
    month: g.month, kind: g.kind, count: g.values.length,
    p50: quantile(g.values, 0.5), p90: quantile(g.values, 0.9),
    max: g.values.length ? Math.max(...g.values) : null,
  })).sort((a, b) => (a.month === b.month ? a.kind.localeCompare(b.kind) : a.month.localeCompare(b.month)));
}
function collectSamplesFromDir(dir) {
  const samples = [];
  if (!dir || !fs.existsSync(dir)) return samples;
  for (const f of fs.readdirSync(dir)) {
    const p = path.join(dir, f);
    if (/^render-last.*\.json$/.test(f)) {
      try {
        const j = JSON.parse(fs.readFileSync(p, 'utf8'));
        if (Number.isFinite(Number(j.ms))) samples.push({ ts: j.ts || Date.now(), kind: 'render', name: 'render', ms: Number(j.ms) });
      } catch {}
    }
  }
  const br = path.join(dir, 'bench-report.json');
  if (fs.existsSync(br)) {
    try {
      const j = JSON.parse(fs.readFileSync(br, 'utf8'));
      const ts = j.ts || j.endTs || Date.now();
      for (const r of (j.results || [])) if (Number.isFinite(Number(r.ms))) samples.push({ ts, kind: 'bench', name: r.name || 'bench', ms: Number(r.ms) });
    } catch {}
  }
  const sr = path.join(dir, 'smoke-report.json');
  if (fs.existsSync(sr)) {
    try {
      const j = JSON.parse(fs.readFileSync(sr, 'utf8'));
      const ts = j.endTs || j.ts || Date.now();
      const wall = Number.isFinite(Number(j.elapsedMs)) ? Number(j.elapsedMs) : (j.endTs && j.startTs ? j.endTs - j.startTs : null);
      if (Number.isFinite(Number(wall))) samples.push({ ts, kind: 'smoke', name: 'wall', ms: Number(wall) });
      if (Number.isFinite(Number(j.peakRss))) samples.push({ ts, kind: 'smoke', name: 'peakRssMB', ms: Math.round(Number(j.peakRss) / 1048576) });
    } catch {}
  }
  return samples;
}
function renderReport(samples, { now = Date.now(), source = '—' } = {}) {
  const rows = summarizeSamples(samples);
  const fmt = v => (v == null ? '—' : String(Math.round(v * 1000) / 1000));
  const lines = [
    '# 性能年报（月度聚合）',
    '',
    `> 由 \`scripts/gen-perf-report.js\` 生成（${new Date(now).toISOString()}，来源：${source}）。p50/p90 采用 nearest-rank（排序后 ceil(p*n)-1），耗时单位 ms（peakRssMB 为 MB）。`,
    '',
    '| 月份 | 类别 | 样本数 | p50 | p90 | 最大 |',
    '|---|---|---|---|---|---|',
  ];
  if (!rows.length) {
    lines.push('| — | — | 0 | — | — | — |', '', '- 暂无样本：先运行 E2E（产出 `render-last*.json`）/ `npm run bench` / `npm run smoke`。');
  } else {
    for (const r of rows) lines.push(`| ${r.month} | ${r.kind} | ${r.count} | ${fmt(r.p50)} | ${fmt(r.p90)} | ${fmt(r.max)} |`);
  }
  lines.push(
    '',
    '## 口径',
    '- render：E2E `render-last*.json` 的渲染均值；阈值见 `test/e2e/render-budget.json`（校准样本 ≥3 才更新）。',
    '- bench：`bench-report.json` 各项耗时；smoke：`smoke-report.json` wall / peakRssMB。',
    '- 历史回归：`scripts/perf-budget.js` 将 bench 与 render 对 `perf-history.json` 基线按容差比较（默认 20%，`LSM_PERF_TOL_PCT` 可调）。',
    ''
  );
  return { months: rows, markdown: lines.join('\n') };
}

function argVal(args, name) { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : null; }
if (require.main === module) {
  const args = process.argv.slice(2);
  const root = path.join(__dirname, '..');
  const dir = argVal(args, '--dir') || process.env.LSM_REPORT_DIR || (process.env.APPDATA ? path.join(process.env.APPDATA, 'local-service-manager')
    : path.join(process.env.HOME || '', '.config', 'local-service-manager'));
  const samples = collectSamplesFromDir(dir);
  const nowArg = argVal(args, '--now');
  const rep = renderReport(samples, { now: nowArg ? Number(nowArg) : Date.now(), source: path.basename(dir) || dir });
  if (args.includes('--json')) { process.stdout.write(JSON.stringify(rep.months, null, 2) + '\n'); process.exit(0); }
  const out = argVal(args, '--out') || path.join(root, 'docs', '35-perf-annual.md');
  fs.writeFileSync(out, rep.markdown);
  console.log(`[gen-perf-report] 写入 ${path.relative(root, out).replace(/\\/g, '/')}：月份×类别 ${rep.months.length} 行，样本 ${samples.length} 条`);
}

module.exports = { monthKey, quantile, summarizeSamples, collectSamplesFromDir, renderReport };
