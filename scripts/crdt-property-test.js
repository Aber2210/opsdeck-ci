/** [v13.2][N112][R289] autoMergeProposal 性质测试（200 随机例，LCG 确定性种子；支持 --seed <n|random>）：
 *  P1 不相交双改：两序应用收敛到同一结果且双方改动都在（无丢失）；
 *  P2 同字段双改：两序都必须报冲突（不得静默丢一侧）。
 *  默认种子 42；`--seed random` 取随机种子并打印，用于每日 CI 扩大覆盖。 */
const { autoMergeProposal } = require('./merge-lib.js');
const FIELDS = ['note', 'openUrl', 'type'];

function normalizeSeed(seedInput) {
  const n = Number(seedInput);
  if (!Number.isFinite(n)) return 42;
  return ((Math.floor(n) % 2147483648) + 2147483648) % 2147483648;
}

function parseSeedArg(argv) {
  const args = Array.isArray(argv) ? argv : [];
  const i = args.findIndex(a => a === '--seed' || String(a).startsWith('--seed='));
  if (i < 0) return { mode: 'fixed', seed: 42 };
  const raw = args[i] === '--seed' ? args[i + 1] : args[i].slice('--seed='.length);
  if (String(raw || '').toLowerCase() === 'random') {
    const seed = (Math.floor(Math.random() * 0x7fffffff) + 1) & 0x7fffffff;
    return { mode: 'random', seed };
  }
  const n = Number(raw);
  if (!Number.isFinite(n)) throw new Error('invalid --seed value: ' + raw);
  return { mode: 'fixed', seed: normalizeSeed(n) };
}

function runPropertyTest(seedInput = 42, iterations = 200) {
  const seed0 = normalizeSeed(seedInput);
  let state = seed0;
  const rnd = () => (state = (Math.imul(state, 1103515245) + 12345) & 0x7fffffff) / 0x80000000;
  const genSvc = () => ({ id: 's0', note: 'v' + rnd().toFixed(3), openUrl: 'u' + rnd().toFixed(3), type: 'generic' });
  let cases = 0;
  for (let iter = 0; iter < iterations; iter++) {
    const base = genSvc();
    const A = JSON.parse(JSON.stringify(base)), B = JSON.parse(JSON.stringify(base));
    const fa = FIELDS[Math.floor(rnd() * FIELDS.length)];
    const fb = FIELDS[Math.floor(rnd() * FIELDS.length)];
    A[fa] = 'A' + rnd().toFixed(3);
    B[fb] = 'B' + rnd().toFixed(3);
    const mA = autoMergeProposal({ s0: A }, { s0: base }, { s0: B });   /* A 先落，收 B 提案 */
    const mB = autoMergeProposal({ s0: B }, { s0: base }, { s0: A });   /* B 先落，收 A 提案 */
    cases++;
    if (fa === fb) {
      if (!mA.conflicts.length || !mB.conflicts.length) throw new Error('同字段冲突漏检 iter ' + iter);
    } else {
      if (JSON.stringify(mA.auto.s0) !== JSON.stringify(mB.auto.s0)) throw new Error('不收敛 iter ' + iter);
      if (mA.auto.s0[fa] !== A[fa] || mA.auto.s0[fb] !== B[fb]) throw new Error('丢失单侧改动 iter ' + iter);
    }
  }
  return { cases, seed: seed0 };
}

const cases = 200;
module.exports = { cases, runPropertyTest, parseSeedArg, normalizeSeed };
if (require.main === module) {
  const parsed = parseSeedArg(process.argv.slice(2));
  const res = runPropertyTest(parsed.seed);
  console.log(`[crdt-prop] ${res.cases} cases ok（收敛/零丢失/冲突完备） seed=${res.seed}${parsed.mode === 'random' ? ' (random)' : ''}`);
}
