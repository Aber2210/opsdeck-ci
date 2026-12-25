const test = require('node:test');
const assert = require('node:assert');
const { parseParity, evaluate, renderReport } = require('../../scripts/tauri-eval.js');

const TABLE = [
  '| channel | Electron | Tauri |', '|---|---|---|',
  '| `a:b` | ✅ | ✅ |',
  '| `c:d` | ✅ | ✅ |',
  '| `e:f` | ✅ | ⚠ 桩 |',
  '| `g:h` | ✅ | ⛔ |',
].join('\n');

test('解析 parity 表统计 ok/stub/bad', () => {
  const s = parseParity(TABLE);
  assert.strictEqual(s.total, 4);
  assert.strictEqual(s.ok, 2);
  assert.strictEqual(s.stub, 1);
  assert.strictEqual(s.bad, 1);
});

test('静态判据不足或缺少显式 CI 证据时不得切换默认轨', () => {
  const green = '| channel | Electron | Tauri |\n|---|---|---|\n| `a:b` | ✅ | ✅ |\n';
  const staticOnly = evaluate(green);
  assert.strictEqual(staticOnly.c1, true);
  assert.strictEqual(staticOnly.c2, true);
  assert.strictEqual(staticOnly.c3, false);
  assert.strictEqual(staticOnly.c4, false);
  assert.strictEqual(staticOnly.verdict, '维持 Electron 默认轨');
  const md = renderReport(staticOnly, 1700000000000);
  assert.match(md, /⏳ 未提供/);
  assert.match(md, /三种平台|三平台 cargo test/);
  assert.ok(!/切换 Tauri 默认轨/.test(md.replace(/不得|不等于[^\n]*/g, '')));
});

test('四项判据与显式证据齐备才允许切换', () => {
  const green = '| channel | Electron | Tauri |\n|---|---|---|\n| `a:b` | ✅ | ✅ |\n';
  const r = evaluate(green, { cargoTestGreen: true, e2eGreen: true });
  assert.strictEqual(r.verdict, '切换 Tauri 默认轨');
  const badTable = evaluate(TABLE, { cargoTestGreen: true, e2eGreen: true });
  assert.strictEqual(badTable.verdict, '维持 Electron 默认轨');
  assert.match(renderReport(badTable, 0), /静态判据 1 未过|静态判据 2 未过/);
});
