/** [N112][R289] CRDT 性质测试参数解析/随机种子与 CLI 行为单测 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const cp = require('node:child_process');
const path = require('node:path');
const { cases, runPropertyTest, parseSeedArg, normalizeSeed } = require('../../scripts/crdt-property-test.js');

const SCRIPT = path.join(__dirname, '..', '..', 'scripts', 'crdt-property-test.js');

test('runPropertyTest: 多种子 200 例通过且返回计数/种子', () => {
  assert.equal(cases, 200);
  for (const seed of [42, 1, 7, 12345, 0]) {
    const r = runPropertyTest(seed);
    assert.equal(r.cases, 200);
    assert.equal(r.seed, normalizeSeed(seed));
  }
  assert.equal(normalizeSeed('abc'), 42);
  assert.equal(normalizeSeed(-1), 2147483647);
});

test('parseSeedArg: 默认 42、固定种子、random 模式与非法值', () => {
  assert.deepEqual(parseSeedArg([]), { mode: 'fixed', seed: 42 });
  assert.deepEqual(parseSeedArg(['--seed', '7']), { mode: 'fixed', seed: 7 });
  assert.deepEqual(parseSeedArg(['--seed=0']), { mode: 'fixed', seed: 0 });
  const rnd = parseSeedArg(['--seed', 'random']);
  assert.equal(rnd.mode, 'random');
  assert.ok(Number.isInteger(rnd.seed) && rnd.seed > 0 && rnd.seed < 0x80000000);
  assert.throws(() => parseSeedArg(['--seed', 'abc']), /invalid --seed/);
});

test('CLI: --seed 7 与 --seed random 输出并退出 0', () => {
  const r1 = cp.spawnSync(process.execPath, [SCRIPT, '--seed', '7'], { encoding: 'utf8', timeout: 10000 });
  assert.equal(r1.status, 0, r1.stderr);
  assert.match(r1.stdout, /\[crdt-prop\] 200 cases ok（收敛\/零丢失\/冲突完备） seed=7/);
  const r2 = cp.spawnSync(process.execPath, [SCRIPT, '--seed', 'random'], { encoding: 'utf8', timeout: 10000 });
  assert.equal(r2.status, 0, r2.stderr);
  assert.match(r2.stdout, /\[crdt-prop\] 200 cases ok（收敛\/零丢失\/冲突完备） seed=\d+ \(random\)/);
});
