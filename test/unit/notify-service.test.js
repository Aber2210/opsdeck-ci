/** [N34] 通知领域服务单测：scripts/notify-service.js */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createNotifyService } = require('../../scripts/notify-service.js');

function mk(overrides = {}) {
  const logs = [];
  const db = { settings: { notify: {}, federation: { name: 'myhost' } } };
  const calls = [];
  let respond = () => Promise.resolve({ ok: true });
  const svc = createNotifyService(Object.assign({
    getDb: () => db,
    resolveEnvValue: v => String(v ?? '').replace(/\$\{SECRET:([^}]+)\}/g, (_, n) => (n === 'tok' ? 'realtok' : '')),
    outboundOk: u => !String(u).includes('blocked'),
    redactText: s => String(s).replace(/secret\s+\w+/g, '***'),
    pushLog: (...a) => logs.push(a),
    t: k => k,
  }, overrides));
  return { svc, db, logs, calls, setRespond: fn => { respond = fn; }, fetchStub: (url, opts) => { calls.push({ url, opts }); return respond(url, opts); } };
}

async function withFetch(t, fn) {
  const orig = globalThis.fetch;
  t.after(() => { globalThis.fetch = orig; });
  return fn();
}

const flush = () => new Promise(r => setTimeout(r, 0));

test('sendWebhook: 模板渲染/脱敏/通用体/密钥解析/成功与失败日志', async (t) => {
  await withFetch(t, async () => {
    const h = mk();
    globalThis.fetch = h.fetchStub;
    h.db.settings.notify = {
      webhook: { url: '${SECRET:tok}', provider: 'generic' },
      templates: { alert: 'H={host} S={service} E={event} M={message} K={custom} U={missing}' },
    };
    h.svc.sendWebhook('crash', { id: 's1', name: 'svc' }, 'secret boom', { custom: 'CV' });
    assert.equal(h.calls.length, 1);
    assert.equal(h.calls[0].url, 'realtok');
    assert.equal(h.calls[0].opts.method, 'POST');
    const body = JSON.parse(h.calls[0].opts.body);
    assert.equal(body.event, 'crash');
    assert.equal(body.service, 'svc');
    assert.equal(body.message, 'H=myhost S=svc E=crash M=*** K=CV U={missing}');
    assert.equal(typeof body.ts, 'number');
    await flush();
    assert.deepEqual(h.logs, [['s1', 'system', 'nt.sent']]);
    /* 失败分支写 nt.fail */
    h.setRespond(() => Promise.reject(new Error('nope')));
    h.svc.sendWebhook('crash', { id: 's1', name: 'svc' }, 'secret boom');
    await flush();
    assert.equal(h.logs.length, 2);
    assert.deepEqual(h.logs[1], ['s1', 'system', 'nt.fail']);
  });
});

test('sendWebhook: 供应商体（slack/dingtalk/wecom）与默认文本；空 URL/出站拒绝不发送', async (t) => {
  await withFetch(t, async () => {
    const h = mk();
    globalThis.fetch = h.fetchStub;
    const setProvider = p => { h.db.settings.notify = { webhook: { url: 'https://hooks.example/x', provider: p } }; };
    setProvider('slack');
    h.svc.sendWebhook('ready', null, 'hello');
    assert.deepEqual(JSON.parse(h.calls[0].opts.body).text, '[LSM@myhost] hello');
    setProvider('dingtalk');
    h.svc.sendWebhook('ready', null, 'hello');
    assert.deepEqual(JSON.parse(h.calls[1].opts.body), { msgtype: 'text', text: { content: '[LSM@myhost] hello' } });
    setProvider('wecom');
    h.svc.sendWebhook('ready', null, 'hello');
    assert.deepEqual(JSON.parse(h.calls[2].opts.body), { msgtype: 'text', text: { content: '[LSM@myhost] hello' } });
    /* 无 svc：不写日志 */
    await flush();
    assert.equal(h.logs.length, 0);
    /* 空 URL / 出站校验拒绝：不调用 fetch */
    h.db.settings.notify = { webhook: { url: '' } };
    h.svc.sendWebhook('x', null, 'm');
    h.db.settings.notify = { webhook: { url: 'http://blocked.local' } };
    h.svc.sendWebhook('x', null, 'm');
    assert.equal(h.calls.length, 3);
  });
});

test('notifyEvent: 仅 events[event] 为真时经 webhook 分发', async (t) => {
  await withFetch(t, async () => {
    const h = mk();
    globalThis.fetch = h.fetchStub;
    h.db.settings.notify = { webhook: { url: 'https://hooks.example/y' }, events: { crash: true } };
    h.svc.notifyEvent('crash', { id: 's1', name: 'svc' }, 'exited');
    h.svc.notifyEvent('ready', { id: 's1', name: 'svc' }, 'up');
    h.db.settings.notify = {};
    h.svc.notifyEvent('crash', { id: 's1', name: 'svc' }, 'exited');
    assert.equal(h.calls.length, 1);
    const body = JSON.parse(h.calls[0].opts.body);
    assert.equal(body.event, 'crash');
    assert.equal(body.message, '[LSM@myhost] svc exited');
  });
});

test('sendNtfy: topic/默认 URL/token Basic 认证/脱敏/出站拒绝/失败吞掉', async (t) => {
  await withFetch(t, async () => {
    const h = mk();
    globalThis.fetch = h.fetchStub;
    /* 无 topic 不发送 */
    h.db.settings.notify = { ntfy: { url: 'https://ntfy.sh', topic: '' } };
    h.svc.sendNtfy('alert', 'x');
    assert.equal(h.calls.length, 0);
    /* 默认 URL + token + 脱敏 */
    h.db.settings.notify = { ntfy: { url: 'https://ntfy.sh/', topic: 'my topic', token: '${SECRET:tok}' } };
    h.svc.sendNtfy('alert', 'secret leaked');
    assert.equal(h.calls.length, 1);
    assert.equal(h.calls[0].url, 'https://ntfy.sh/my%20topic');
    assert.equal(h.calls[0].opts.method, 'POST');
    assert.equal(h.calls[0].opts.headers.Title, 'LSM alert');
    assert.equal(h.calls[0].opts.headers.Tags, 'rotating_light');
    assert.equal(h.calls[0].opts.headers.Authorization, 'Basic ' + Buffer.from(':realtok').toString('base64'));
    assert.equal(h.calls[0].opts.body, '***');
    /* n.url 为空走默认 ntfy.sh；无 token 不带头 */
    h.db.settings.notify = { ntfy: { topic: 't1' } };
    h.svc.sendNtfy('test', 'msg');
    assert.equal(h.calls[1].url, 'https://ntfy.sh/t1');
    assert.equal(h.calls[1].opts.headers.Authorization, undefined);
    assert.equal(h.calls[1].opts.body, 'msg');
    /* 出站拒绝不发送 */
    h.db.settings.notify = { ntfy: { url: 'http://blocked.local', topic: 't1' } };
    h.svc.sendNtfy('alert', 'x');
    assert.equal(h.calls.length, 2);
    /* fetch 失败不抛出 */
    h.db.settings.notify = { ntfy: { topic: 't1' } };
    h.setRespond(() => Promise.reject(new Error('down')));
    h.svc.sendNtfy('alert', 'x');
    await flush();
    assert.equal(h.calls.length, 3);
  });
});
