/** [N121 R290] perf-budget 历史回归门禁集成单测：首次记录、容差通过、回归失败与 LSM_PERF_TOL_PCT。 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const SCRIPT = path.join(__dirname, '..', '..', 'scripts', 'perf-budget.js');

function mkDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-perf-budget-'));
  fs.writeFileSync(path.join(dir, 'smoke-report.json'), JSON.stringify({ elapsedMs: 5000, peakRss: 100 * 1048576 }));
  fs.writeFileSync(path.join(dir, 'bench-report.json'), JSON.stringify({ results: [{ name: 'start', ms: 100, budget: 200 }] }));
  fs.writeFileSync(path.join(dir, 'render-last.json'), JSON.stringify({ ms: 10 }));
  return dir;
}
function run(dir, extraEnv = {}) {
  return spawnSync(process.execPath, [SCRIPT], {
    encoding: 'utf8',
    env: Object.assign({}, process.env, { LSM_REPORT_DIR: dir }, extraEnv),
  });
}

test('无历史基线：首次运行通过并写入 perf-history.json', () => {
  const dir = mkDir();
  const r = run(dir);
  assert.equal(r.status, 0, r.stderr);
  const hist = JSON.parse(fs.readFileSync(path.join(dir, 'perf-history.json'), 'utf8'));
  assert.equal(hist.entries.length, 1);
  assert.equal(hist.entries[0].bench.start, 100);
  assert.equal(hist.entries[0].renderMs, 10);
  assert.match(r.stdout, /无 perf-history 基线/);
});

test('历史回归超容差失败；放宽 LSM_PERF_TOL_PCT 可通过', () => {
  const dir = mkDir();
  const history = { entries: [
    { ts: 1, wallMs: 4000, rssMB: 90, bench: { start: 100 }, renderMs: 10 },
    { ts: 2, wallMs: 4100, rssMB: 95, bench: { start: 100 }, renderMs: 10 },
  ] };
  fs.writeFileSync(path.join(dir, 'perf-history.json'), JSON.stringify(history));
  fs.writeFileSync(path.join(dir, 'bench-report.json'), JSON.stringify({ results: [{ name: 'start', ms: 150, budget: 300 }] }));
  const fail = run(dir);
  assert.equal(fail.status, 1);
  assert.match(fail.stderr, /历史回归：bench:start/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'perf-history.json'), 'utf8')).entries.length, 2, '回归失败不追加');
  const pass = run(dir, { LSM_PERF_TOL_PCT: '60' });
  assert.equal(pass.status, 0, pass.stderr);
  assert.match(pass.stdout, /历史基线对比通过/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'perf-history.json'), 'utf8')).entries.length, 3);
});

test('绝对阈值仍生效：bench 超 budget 立即失败', () => {
  const dir = mkDir();
  fs.writeFileSync(path.join(dir, 'bench-report.json'), JSON.stringify({ results: [{ name: 'start', ms: 250, budget: 200 }] }));
  const r = run(dir);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /bench：start 250ms > 200ms/);
});
