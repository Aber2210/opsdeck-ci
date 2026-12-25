/** [N126 R214] 审计 SIEM 转发单测：scripts/siem-lib.js（RFC5424/UDP + OTLP/HTTP JSON + 脱敏/队列/默认关闭） */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
  normalizeSiemConfig, actionSeverity, redactSiemDetail, formatRfc5424,
  toOtlpAuditBody, createUdpSender, createSiemForwarder, SEVERITIES,
} = require('../../scripts/siem-lib.js');

test('normalizeSiemConfig：默认关闭/syslog/514/info/facility 13，非法值归一', () => {
  assert.deepEqual(normalizeSiemConfig(undefined), {
    enabled: false, mode: 'syslog', host: '', port: 514, url: '', minSeverity: 'info', service: 'lsm', facility: 13,
  });
  const n = normalizeSiemConfig({ observability: { siem: {
    enabled: 1, mode: 'weird', host: ' 10.0.0.5 ', port: '99999', url: ' http://x:4318/v1/logs ', minSeverity: 'trace', service: '', facility: 99,
  } } });
  assert.equal(n.enabled, true);
  assert.equal(n.mode, 'syslog');
  assert.equal(n.host, '10.0.0.5');
  assert.equal(n.port, 514);
  assert.equal(n.url, 'http://x:4318/v1/logs');
  assert.equal(n.minSeverity, 'info');
  assert.equal(n.service, 'lsm');
  assert.equal(n.facility, 13);
  const ok = normalizeSiemConfig({ observability: { siem: { enabled: true, mode: 'otlp', port: '4318', minSeverity: 'warning', facility: 4 } } });
  assert.equal(ok.mode, 'otlp');
  assert.equal(ok.port, 4318);
  assert.equal(ok.minSeverity, 'warning');
  assert.equal(ok.facility, 4);
});

test('脱敏/severity/RFC5424：敏感字段与 Bearer 脱敏、截断、PRI 与字段转义', () => {
  assert.equal(actionSeverity('service.delete'), 'warning');
  assert.equal(actionSeverity('vault.unlock'), 'notice');
  assert.equal(actionSeverity('crash.report'), 'crit');
  assert.equal(actionSeverity('service.save'), 'info');
  const red = redactSiemDetail('token=abc123 password: p@ss "quoted" Bearer xyz.abc-1\nnext\tline');
  assert.ok(!red.includes('abc123') && !red.includes('p@ss') && !red.includes('xyz.abc-1'));
  assert.ok(red.includes('token=***') && red.includes('Bearer ***'));
  assert.ok(!/[\r\n\t]/.test(red));
  const trunc = redactSiemDetail('x'.repeat(250), 200);
  assert.equal(trunc.length, 200);
  assert.ok(trunc.endsWith('…'));

  const line = formatRfc5424(
    { ts: 1700000000000, actor: 'local', action: 'service.delete', detail: 'token=secret "q"\nline' },
    { facility: 13, hostname: 'host-1', appName: 'lsm', now: 1700000000000 });
  const m = line.match(/^<(\d+)>1 (\S+) (\S+) (\S+) (\S+) (\S+) (\S+) (.*)$/);
  assert.ok(m, `RFC5424 形状不符: ${line}`);
  assert.equal(+m[1], 13 * 8 + SEVERITIES.warning);
  assert.equal(m[2], '2023-11-14T22:13:20.000Z');
  assert.equal(m[3], 'host-1');
  assert.equal(m[4], 'lsm');
  assert.equal(m[5], '-'); assert.equal(m[6], '-'); assert.equal(m[7], '-');
  assert.ok(m[8].includes('action="service.delete"'));
  assert.ok(m[8].includes('detail="token=*** \\"q\\" line"'));
  assert.ok(!line.includes('secret'));
  assert.equal(formatRfc5424({ action: 'service.save' }, { facility: 0 }).startsWith(`<${SEVERITIES.info}>1 `), true);
});

test('toOtlpAuditBody：resource/scope/logRecords 字段与 severity 映射', () => {
  const body = toOtlpAuditBody('lsm', [
    { ts: 1700000000000, actor: 'local', action: 'service.delete', detail: 'token=abc' },
    { ts: 1700000001000, actor: 'alice', action: 'service.save', detail: 'ok' },
  ]);
  const rl = body.resourceLogs[0];
  assert.equal(rl.resource.attributes[0].value.stringValue, 'lsm');
  assert.equal(rl.scopeLogs[0].scope.name, 'lsm.audit');
  const recs = rl.scopeLogs[0].logRecords;
  assert.equal(recs.length, 2);
  assert.equal(recs[0].severityText, 'WARN');
  assert.equal(recs[0].severityNumber, 13);
  assert.equal(recs[0].timeUnixNano, '1700000000000000000');
  assert.ok(!recs[0].body.stringValue.includes('abc'));
  assert.equal(recs[0].attributes[0].value.stringValue, 'service.delete');
  assert.equal(recs[1].severityText, 'INFO');
  assert.equal(recs[1].severityNumber, 9);
});

test('createSiemForwarder：默认关闭不入队；syslog 队列上限丢弃计数 + minSeverity 过滤 + flush 发送', async () => {
  let scheduled = [];
  let settings = { observability: { siem: { enabled: false, host: '10.0.0.1', port: 514 } } };
  const sentLines = [];
  const fwd = createSiemForwarder({
    getConfig: () => settings,
    sendUdp: async (line, host, port) => { sentLines.push([line, host, port]); return true; },
    schedule: fn => { scheduled.push(fn); return {}; },
    maxQueue: 2,
    now: () => 1700000000000,
    hostname: 'h',
  });
  assert.equal(fwd.forward({ action: 'service.save', detail: 'x' }), false);
  assert.deepEqual(fwd.stats(), { queued: 0, sent: 0, dropped: 0, maxQueue: 2 });

  settings = { observability: { siem: { enabled: true, mode: 'syslog', host: '10.0.0.1', port: 1514, minSeverity: 'notice' } } };
  assert.equal(fwd.forward({ action: 'service.save', detail: 'a' }), false);       /* info(6) > notice(5) → 被 minSeverity 过滤 */
  assert.equal(fwd.forward({ action: 'vault.unlock', detail: 'b' }), true);       /* notice(5) 通过 */
  assert.equal(fwd.forward({ action: 'service.delete', detail: 'c' }), true);     /* warning(4) 通过 */
  assert.equal(fwd.forward({ action: 'service.delete', detail: 'd' }), false);    /* 队列满 → dropped */
  assert.equal(fwd.stats().queued, 2);
  assert.equal(fwd.stats().dropped, 1);
  assert.equal(scheduled.length, 1, '多次入队只调度一次 flush');
  await fwd.flush();
  assert.equal(sentLines.length, 2);
  assert.equal(sentLines[0][1], '10.0.0.1');
  assert.equal(sentLines[0][2], 1514);
  assert.ok(sentLines[0][0].includes('action="vault.unlock"'));
  assert.deepEqual(fwd.stats(), { queued: 0, sent: 2, dropped: 1, maxQueue: 2 });
});

test('createSiemForwarder：syslog info 默认阈值放行、UDP 失败计 dropped；OTLP 批量 POST 与失败计数', async () => {
  let ok = true;
  const fwd = createSiemForwarder({
    getConfig: () => ({ observability: { siem: { enabled: true, mode: 'syslog', host: 'h1' } } }),
    sendUdp: async () => ok,
    schedule: () => null,
  });
  assert.equal(fwd.forward('service.save', 'info detail'), true);
  await fwd.flush();
  assert.equal(fwd.stats().sent, 1);
  ok = false;
  assert.equal(fwd.forward('service.save', 'fail detail'), true);
  await fwd.flush();
  assert.equal(fwd.stats().sent, 1);
  assert.equal(fwd.stats().dropped, 1);

  const posts = [];
  let fetchOk = true;
  const otlp = createSiemForwarder({
    getConfig: () => ({ observability: { siem: { enabled: true, mode: 'otlp', url: 'http://collector:4318/v1/logs', service: 'svc-a', minSeverity: 'info' } } }),
    fetchFn: async (url, opts) => { posts.push([url, opts]); return { ok: fetchOk }; },
    schedule: () => null,
    maxBatch: 2,
  });
  assert.equal(otlp.forward({ action: 'service.save', detail: '1' }), true);
  assert.equal(otlp.forward({ action: 'service.delete', detail: '2' }), true);
  assert.equal(otlp.forward({ action: 'service.save', detail: '3' }), true);
  await otlp.flush();
  assert.equal(posts.length, 1, 'OTLP 按 maxBatch 批量发送');
  assert.equal(posts[0][0], 'http://collector:4318/v1/logs');
  assert.equal(posts[0][1].method, 'POST');
  const body = JSON.parse(posts[0][1].body);
  assert.equal(body.resourceLogs[0].scopeLogs[0].logRecords.length, 2);
  assert.equal(body.resourceLogs[0].resource.attributes[0].value.stringValue, 'svc-a');
  assert.equal(otlp.stats().sent, 2);
  assert.equal(otlp.stats().queued, 1);
  fetchOk = false;
  await otlp.flush();
  assert.equal(otlp.stats().sent, 2);
  assert.equal(otlp.stats().dropped, 1);

  const noUrl = createSiemForwarder({ getConfig: () => ({ observability: { siem: { enabled: true, mode: 'otlp', url: '' } } }), fetchFn: async () => ({ ok: true }) });
  assert.equal(noUrl.forward({ action: 'service.save', detail: 'x' }), false);
  const noHost = createSiemForwarder({ getConfig: () => ({ observability: { siem: { enabled: true, mode: 'syslog', host: '' } } }) });
  assert.equal(noHost.forward({ action: 'service.save', detail: 'x' }), false);
});

test('createUdpSender：成功/失败均 resolve 布尔并关闭 socket', async () => {
  const closed = [];
  const okMod = { createSocket: () => ({ send(buf, off, len, port, host, cb) { cb(null); }, close() { closed.push('ok'); } }) };
  const send = createUdpSender(okMod);
  assert.equal(await send('<110>1 test', '127.0.0.1', 514), true);
  assert.deepEqual(closed, ['ok']);

  const errMod = { createSocket: () => ({ send(buf, off, len, port, host, cb) { cb(new Error('send fail')); }, close() { closed.push('err'); } }) };
  assert.equal(await createUdpSender(errMod)('<110>1 test', '127.0.0.1', 514), false);
  assert.equal(await createUdpSender({ createSocket() { throw new Error('no dgram'); } })('<110>1 test', '127.0.0.1', 514), false);
  assert.ok(closed.includes('err'));
});
