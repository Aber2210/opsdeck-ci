#!/usr/bin/env node
/** [v10] 性能预算：冒烟耗时 / 峰值 RSS / asar 尺寸（产物存在时）+ [N121 R290] bench/render 历史回归检测 */
const fs = require('fs'), path = require('path');
const { compareHistory, appendHistory } = require('./perf-history-lib.js');
const root = path.join(__dirname, '..');
/* [v15.0.1] 与 main.js 冒烟写盘同源：LSM_REPORT_DIR 优先（冒烟在临时 userData 下运行，不能按固定 userData 找报告） */
const reportDir = process.env.LSM_REPORT_DIR || (process.env.APPDATA ? path.join(process.env.APPDATA, 'local-service-manager')
  : path.join(process.env.HOME || '', '.config', 'local-service-manager'));
const smokePath = path.join(reportDir, 'smoke-report.json');
const fail = m => { console.error('[perf] ✗ ' + m); process.exit(1); };
let sr = null;
try { sr = JSON.parse(fs.readFileSync(smokePath, 'utf8')); } catch {}
if (!sr) { console.warn('[perf] ! 无冒烟报告（本地跳过；CI 先跑 npm run smoke）'); process.exit(0); }
/* 1) 冒烟总耗时（含 Electron 启动，宽松预算 30s 适配 CI 抖动） */
const wall = sr.elapsedMs || (sr.endTs && sr.startTs ? sr.endTs - sr.startTs : null);
if (wall == null) console.warn('[perf] ! 报告无耗时字段');
else { if (wall > 30000) fail(`冒烟耗时 ${wall}ms > 30s`); console.log(`[perf] ✓ 冒烟耗时 ${wall}ms ≤ 30s`); }
/* 2) 峰值 RSS */
const rss = (sr.peakRss || 0) / 1048576;
if (rss > 600) fail(`峰值 RSS ${rss.toFixed(0)}MB > 600MB`);
console.log(`[perf] ✓ 峰值 RSS ${rss.toFixed(0)}MB ≤ 600MB`);
/* 3) asar 尺寸（仅产物存在时） */
const rel = path.join(root, 'release');
if (fs.existsSync(rel)) {
  const asar = fs.readdirSync(rel).find(f => f.endsWith('.asar'));
  if (asar) {
    const mb = fs.statSync(path.join(rel, asar)).size / 1048576;
    if (mb > 120) fail(`asar ${mb.toFixed(0)}MB > 120MB`);
    console.log(`[perf] ✓ asar ${mb.toFixed(0)}MB ≤ 120MB`);
  }
} else console.log('[perf] - 无 release/ 产物，跳过尺寸预算');
/* 4) bench 报告进门禁（发布口径非 ×2） */
const benchPath = path.join(path.dirname(smokePath || ''), 'bench-report.json');
const cur = { ts: Date.now(), wallMs: wall, rssMB: Math.round(rss * 10) / 10, bench: {}, renderMs: null };
if (fs.existsSync(benchPath)) {
  const br = JSON.parse(fs.readFileSync(benchPath, 'utf8'));
  for (const r of (br.results || [])) {
    if (r.ms > r.budget) fail(`bench：${r.name} ${r.ms}ms > ${r.budget}ms`);
    cur.bench[r.name] = r.ms;
    console.log(`[perf] ✓ bench ${r.name} ${r.ms}ms ≤ ${r.budget}ms`);
  }
} else console.log('[perf] - 无 bench-report（CI 先跑 npm run bench）');
/* 5) [N121 R290] 历史回归检测：bench 各项与 render p50 对比 perf-history.json 中位数（容差默认 20%，wall/RSS 仅存档） */
try {
  for (const f of fs.readdirSync(path.dirname(smokePath || '')).filter(f => /^render-last.*\.json$/.test(f))) {
    const j = JSON.parse(fs.readFileSync(path.join(path.dirname(smokePath), f), 'utf8'));
    if (Number.isFinite(Number(j.ms))) { cur.renderMs = Number(j.ms); break; }
  }
} catch {}
const histPath = path.join(path.dirname(smokePath || ''), 'perf-history.json');
let history = { entries: [] };
try { history = JSON.parse(fs.readFileSync(histPath, 'utf8')); } catch {}
const tolPct = Number(process.env.LSM_PERF_TOL_PCT) || 20;
const cmp = compareHistory(cur, history, { tolPct });
if (cmp.regressions.length) {
  fail('历史回归：' + cmp.regressions.map(r => `${r.metric} ${r.cur} > 基线 ${r.base}（+${r.pct}% > ${tolPct}%）`).join('；'));
}
if (cmp.baseline) console.log(`[perf] ✓ 历史基线对比通过（${cmp.compared} 项，容差 ${tolPct}%）`);
else console.log('[perf] - 无 perf-history 基线（首次运行仅记录）');
try { fs.writeFileSync(histPath, JSON.stringify(appendHistory(history, cur), null, 2)); } catch (e) { console.warn('[perf] ! 历史基线落盘失败：' + e.message); }
/* release-drill.js 自动门禁清单追加一步（electronBin 同冒烟方式）： */
// [v15 fix] bench step handled by release-drill.js    /* npx electron . --bench → 退出码即断言 */
