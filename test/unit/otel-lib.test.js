/** [N117] OTLP 可观测性纯函数单测：scripts/otel-lib.js（R263/R244/R283/R262） */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { normalizeOtlpConfig, otlpLogsBody, otlpMetricsBody, otlpTracesBody, createTracer } = require('../../scripts/otel-lib.js');

test('normalizeOtlpConfig：旧版仅 url 兼容日志；主开关显式关闭；三信号默认与子开关', () => {
  assert.deepEqual(normalizeOtlpConfig({}), { enabled: false, legacy: false, url: '', service: 'lsm', logs: false, metrics: false, traces: false });
  const legacy = normalizeOtlpConfig({ observability: { otlp: { url: 'http://c:4318///', service: 'ops' } } });
  assert.equal(legacy.enabled, true); assert.equal(legacy.legacy, true); assert.equal(legacy.url, 'http://c:4318');
  assert.equal(legacy.logs, true); assert.equal(legacy.metrics, false); assert.equal(legacy.traces, false); assert.equal(legacy.service, 'ops');
  const on = normalizeOtlpConfig({ observability: { otlp: { enabled: true, url: 'http://c:4318', metrics: false } } });
  assert.equal(on.enabled, true); assert.equal(on.legacy, false);
  assert.equal(on.logs, true); assert.equal(on.metrics, false); assert.equal(on.traces, true);
  const off = normalizeOtlpConfig({ observability: { otlp: { enabled: false, url: 'http://c:4318', logs: true, traces: true } } });
  assert.equal(off.enabled, false); assert.equal(off.logs, false); assert.equal(off.traces, false);
  const noUrl = normalizeOtlpConfig({ observability: { otlp: { enabled: true, url: '   ' } } });
  assert.equal(noUrl.enabled, false); assert.equal(noUrl.logs, false);
});

test('OTLP 请求体：logs / metrics / traces 形状与属性', () => {
  const logs = otlpLogsBody('ops', [{ ts: 100, service: 's1', sev: 'ERROR', text: 'boom' }]);
  const lr = logs.resourceLogs[0].scopeLogs[0].logRecords[0];
  assert.equal(lr.timeUnixNano, '100000000'); assert.equal(lr.severityText, 'ERROR'); assert.equal(lr.attributes[0].value.stringValue, 's1');
  assert.equal(logs.resourceLogs[0].resource.attributes[0].value.stringValue, 'ops');

  const mb = otlpMetricsBody('ops', [{ name: 'lsm_service_up', unit: '1', points: [{ value: 1, attrs: { service: 'API' } }] }], 1000);
  const dm = mb.resourceMetrics[0].scopeMetrics[0].metrics[0].gauge.dataPoints[0];
  assert.equal(dm.asDouble, 1); assert.equal(dm.timeUnixNano, '1000000000');
  assert.equal(dm.attributes[0].key, 'service'); assert.equal(dm.attributes[0].value.stringValue, 'API');

  const tb = otlpTracesBody('ops', [{ traceId: 't1', spanId: 's1', name: 'ipc:x', ts: 2000, durMs: 12.5, status: 'error', error: 'bad', attrs: { channel: 'ipc:x', retry: 2, slow: true } }]);
  const sp = tb.resourceSpans[0].scopeSpans[0].spans[0];
  assert.equal(sp.name, 'ipc:x'); assert.equal(sp.status.code, 2);
  assert.equal(sp.startTimeUnixNano, '2000000000'); assert.equal(sp.endTimeUnixNano, String(2000 * 1e6 + 12.5 * 1e6));
  const byKey = Object.fromEntries(sp.attributes.map(a => [a.key, a.value]));
  assert.equal(byKey['lsm.duration_ms'].doubleValue, 12.5);
  assert.equal(byKey['lsm.error'].stringValue, 'bad');
  assert.equal(byKey['lsm.channel'].stringValue, 'ipc:x');
  assert.equal(byKey['lsm.retry'].doubleValue, 2);
  assert.equal(byKey['lsm.slow'].boolValue, true);
});

test('createTracer：同步/异步正确计时、错误记录后抛出、嵌套只记根、并发不丢、环上限与回灌', async () => {
  let clock = 10;
  const tr = createTracer({ now: () => clock, max: 3, idFn: (n) => 'a'.repeat(n) });
  clock = 10;
  const sync = tr.traceSpan('sync', () => { clock = 16.25; return 42; }, { op: 's' });
  assert.equal(sync, 42);
  let recs = tr.drain();
  assert.equal(recs.length, 1);
  assert.equal(recs[0].name, 'sync'); assert.equal(recs[0].durMs, 6.25); assert.equal(recs[0].status, 'ok');

  clock = 100;
  let resolveP; const p = new Promise(r => { resolveP = r; });
  const pending = tr.traceSpan('async-ok', () => p);
  clock = 145;
  resolveP('done');
  assert.equal(await pending, 'done');
  recs = tr.drain();
  assert.equal(recs.length, 1); assert.equal(recs[0].durMs, 45); assert.equal(recs[0].status, 'ok');

  clock = 200;
  let rejectP; const rp = new Promise((_, rej) => { rejectP = rej; });
  const failing = tr.traceSpan('async-err', () => rp);
  clock = 230;
  rejectP(new Error('boom'));
  await assert.rejects(failing, /boom/);
  recs = tr.drain();
  assert.equal(recs.length, 1); assert.equal(recs[0].status, 'error'); assert.equal(recs[0].error, 'boom'); assert.equal(recs[0].durMs, 30);

  /* 同步异常：记录 error 并继续抛出 */
  clock = 300;
  assert.throws(() => tr.traceSpan('sync-err', () => { clock = 305; throw new Error('sync-boom'); }), /sync-boom/);
  recs = tr.drain();
  assert.equal(recs.length, 1); assert.equal(recs[0].status, 'error'); assert.equal(recs[0].error, 'sync-boom');

  /* 嵌套：只记根 span */
  clock = 400;
  const n = tr.traceSpan('root', () => {
    const inner = tr.traceSpan('child', () => { clock = 410; return 1; });
    clock = 420;
    return inner + 1;
  });
  assert.equal(n, 2);
  recs = tr.drain();
  assert.deepEqual(recs.map(r => r.name), ['root']);
  assert.equal(recs[0].durMs, 20);

  /* 并发异步根 span 不互相吞掉 */
  clock = 500;
  let r1, r2; const p1 = new Promise(r => { r1 = r; }); const p2 = new Promise(r => { r2 = r; });
  const a1 = tr.traceSpan('c1', () => p1);
  const a2 = tr.traceSpan('c2', () => p2);
  clock = 510; r1(); await a1;
  clock = 520; r2(); await a2;
  recs = tr.drain();
  assert.deepEqual(recs.map(r => r.name), ['c1', 'c2']);
  assert.equal(recs[0].durMs, 10); assert.equal(recs[1].durMs, 20);

  /* 环上限 max=3：保留最新；requeue 回灌截断 */
  for (let i = 0; i < 5; i++) tr.traceSpan('r' + i, () => i);
  recs = tr.drain();
  assert.deepEqual(recs.map(r => r.name), ['r2', 'r3', 'r4']);
  tr.requeue(recs.slice(0, 2));
  assert.equal(tr.size, 2);
  assert.deepEqual(tr.drain().map(r => r.name), ['r2', 'r3']);
});

test('createTracer：默认时钟与 id 生成（无注入）', () => {
  const tr = createTracer();
  assert.equal(tr.traceSpan('x', () => 1), 1);
  const drained = tr.drain();
  assert.equal(drained.length, 1);
  assert.match(drained[0].traceId, /^[0-9a-f]{32}$/);
  assert.match(drained[0].spanId, /^[0-9a-f]{16}$/);
  assert.ok(drained[0].durMs >= 0);
});
