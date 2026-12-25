/** [E-02] 告警 DSL 单测（node --test，无需 Electron）：scripts/alert-lib.js 语义锁 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { parseAlertExpr, normalizeAlert, alertCondText, clampNum, evalNodeMetric, evalNodeEvent, sloSnapshot } = require('../../scripts/alert-lib.js');

test('parseAlertExpr: 阈值 / sustain 钳制', () => {
  const a = parseAlertExpr('cpu > 80 for 30s');
  assert.equal(a.ok, true);
  assert.equal(a.sustain, 30);
  assert.equal(a.hasEvent, false);
  const b = parseAlertExpr('mem>512 and cpu>90 for 60s');
  assert.equal(b.ok, true);
  assert.equal(b.sustain, 60);
  assert.equal(b.ast.kind, 'and');
});

test('parseAlertExpr: 事件与混型', () => {
  const e = parseAlertExpr('event(crash) or event(healthTimeout)');
  assert.equal(e.ok, true);
  assert.equal(e.hasEvent, true);
  const m = parseAlertExpr('cpu > 80 or event(crash)');
  assert.equal(m.hasEvent, true);       /* 混型不得被误当纯指标 */
});

test('parseAlertExpr: 非法输入拒绝', () => {
  assert.equal(parseAlertExpr('foo > 1').ok, false);       /* 未知指标 */
  assert.equal(parseAlertExpr('cpu > 80 and').ok, false);  /* 悬挂 and */
  assert.equal(parseAlertExpr('cpu > 80 for 30s extra').ok, false); /* trailing */
  assert.equal(parseAlertExpr('event(unknown)').ok, false);
  assert.equal(parseAlertExpr('').ok, false);
});

test('normalizeAlert: astHasEvent 接线（X-13 回归锁）', () => {
  const e = normalizeAlert({ expr: 'event(crash)' });
  assert.equal(e.astHasEvent, true);
  const t = normalizeAlert({ metric: 'cpu', threshold: 90, sustainSec: 45 });
  assert.equal(t.expr, 'cpu > 90 for 45s');
  assert.equal(t.astHasEvent, false);
  const bad = normalizeAlert({ expr: 'bad (' });
  assert.equal(bad.enabled, false);
  assert.equal(bad.astHasEvent, false);
});

test('normalizeAlert: cooldown 钳制与 actions 归一', () => {
  const a = normalizeAlert({ metric: 'cpu', cooldownSec: 1, actions: { notify: 1, restart: 'yes' } });
  assert.equal(a.cooldownSec, 30);            /* 下限 30 */
  assert.deepEqual(a.actions, { notify: true, restart: true });
});

test('alertCondText: expr/事件/阈值三种来源', () => {
  assert.equal(alertCondText({ expr: 'cpu > 70 for 10s' }), 'cpu > 70 for 10s');
  assert.equal(alertCondText({ metric: 'crash' }), 'event(crash)');
  assert.equal(alertCondText({ metric: 'mem', threshold: 512 }), 'mem > 512');
  assert.equal(alertCondText(null), '-');
});

test('clampNum', () => {
  assert.equal(clampNum('x', 1, 10, 5), 5);
  assert.equal(clampNum(8080, 1, 99999, 1), 8080);
  assert.equal(clampNum(80, 1024, 65535, 9927), 1024);
});

/* [N30] 告警求值与 SLO 快照（自 main.js 迁出后语义锁） */
test('evalNodeMetric: and/or 与窗口长度', () => {
  const ast = parseAlertExpr('cpu > 80 and mem > 100 for 20s').ast;
  const hist = new Map([['s1', [{ cpu: 90, mem: 200 }, { cpu: 85, mem: 150 }]]]);
  assert.equal(evalNodeMetric(ast, 's1', 2, hist), true);
  assert.equal(evalNodeMetric(ast, 's1', 3, hist), false);
  const hist2 = new Map([['s1', [{ cpu: 90, mem: 200 }, { cpu: 70, mem: 150 }]]]);
  assert.equal(evalNodeMetric(ast, 's1', 2, hist2), false);
  assert.equal(evalNodeMetric(parseAlertExpr('event(crash)').ast, 's1', 1, hist), false);
  assert.equal(evalNodeMetric(parseAlertExpr('cpu > 80 or mem > 100').ast, 's1', 1, hist), true);
});

test('evalNodeEvent: 指标当前值与事件匹配', () => {
  const last = new Map([['s1', { cpu: 95, mem: 50, procs: 3 }]]);
  assert.equal(evalNodeEvent(parseAlertExpr('cpu > 80').ast, 's1', null, last), true);
  assert.equal(evalNodeEvent(parseAlertExpr('mem > 80').ast, 's1', null, last), false);
  const ev = parseAlertExpr('event(crash) or cpu > 100').ast;
  assert.equal(evalNodeEvent(ev, 's1', 'crash', last), true);
  assert.equal(evalNodeEvent(ev, 's1', 'healthTimeout', last), false);
  assert.equal(evalNodeEvent(parseAlertExpr('cpu > 0').ast, 'missing', null, last), false);
});

test('sloSnapshot: 1h 窗口与 ready 占比', () => {
  const now = 3600000 + 100000;
  const hh = new Map([['s1', [{ t: now - 60000, state: 'ready' }, { t: now - 30000, state: 'timeout' }]]]);
  const snap = sloSnapshot(hh, new Map([['s1', {}]]), now);
  assert.equal(snap.s1.pct, 50);
  assert.deepEqual(sloSnapshot(new Map([['s1', [{ t: now, state: 'ready' }]]]), new Map(), now), {});
  assert.deepEqual(sloSnapshot(new Map([['s1', [{ t: now - 3600001, state: 'ready' }, { t: now, state: 'ready' }]]]), new Map(), now), {});
});
