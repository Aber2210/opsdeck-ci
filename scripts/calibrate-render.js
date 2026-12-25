#!/usr/bin/env node
/** [v15][N121 R316] e2e 渲染预算校准：样本（render-last*.json，含 ms 字段）→ p50×1.5 对齐 50ms，clamp [200,2000] → test/e2e/render-budget.json。
 *  诚实：样本不足（默认 ≥3）保留现预算并退出非零；不做缺省编造；阈值可 --min/--max/--out 覆写。 */
const fs = require('fs'), path = require('path');

const DEFAULTS = { minSamples: 3, min: 200, max: 2000, step: 50 };

function calibrateRender(msList, opts = {}) {
  const o = Object.assign({}, DEFAULTS, opts);
  const ms = (msList || []).map(Number).filter(x => Number.isFinite(x) && x > 0).sort((a, b) => a - b);
  if (ms.length < o.minSamples) {
    return { ok: false, reason: `有效样本不足（${ms.length} < ${o.minSamples}）`, samples: ms.length };
  }
  const p50 = ms[Math.floor(ms.length / 2)];
  const raw = Math.ceil(p50 * 1.5 / o.step) * o.step;
  const budget = Math.min(o.max, Math.max(o.min, raw));
  return { ok: true, budget, samples: ms.length, p50 };
}

if (require.main === module) {
  const args = process.argv.slice(2);
  const val = (name, def) => { const i = args.indexOf(name); return i >= 0 && args[i + 1] ? Number(args[i + 1]) : def; };
  const outArg = args.indexOf('--out');
  const outFile = outArg >= 0 && args[outArg + 1] ? args[outArg + 1]
    : path.join(__dirname, '..', 'test', 'e2e', 'render-budget.json');
  const files = args.filter((a, i) => a !== '--min' && a !== '--max' && a !== '--out'
    && !(i > 0 && (args[i - 1] === '--min' || args[i - 1] === '--max' || args[i - 1] === '--out')) && fs.existsSync(a));
  if (!files.length) { console.error('[calibrate] 无样本文件——保留现预算，不校准'); process.exit(1); }
  const ms = [];
  for (const f of files) {
    try {
      const j = JSON.parse(fs.readFileSync(f, 'utf8'));
      if (Number.isFinite(Number(j.ms)) && Number(j.ms) > 0) ms.push(Number(j.ms));
    } catch { console.warn('[calibrate] ! 跳过无法解析样本：' + f); }
  }
  const res = calibrateRender(ms, { min: val('--min', DEFAULTS.min), max: val('--max', DEFAULTS.max) });
  if (!res.ok) { console.error(`[calibrate] ${res.reason}——保留现预算，不校准`); process.exit(1); }
  const out = { budget: res.budget, samples: res.samples, p50: res.p50, ts: Date.now(), source: 'CI calibration' };
  fs.writeFileSync(outFile, JSON.stringify(out, null, 2));
  console.log(`[calibrate] budget=${res.budget}ms（p50=${res.p50}ms，n=${res.samples}）→ ${path.relative(path.join(__dirname, '..'), outFile).replace(/\\/g, '/')}`);
}

module.exports = { calibrateRender, DEFAULTS };
