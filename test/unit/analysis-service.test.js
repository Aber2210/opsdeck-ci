/** [N36] 智能分析/LLM 对话领域服务单测：scripts/analysis-service.js */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createAnalysisService } = require('../../scripts/analysis-service.js');

function mk(overrides = {}) {
  const sent = [], props = [], saves = [];
  const db = {
    services: [{ id: 's1', name: 'svc1', type: 'node', commands: [{ cmd: 'npm start' }, { cmd: 'npm run dev', enabled: false }, { cmd: 'npm test' }] }],
    settings: { llm: { endpoint: 'https://llm.example/v1/chat', apiKey: '${SECRET:key}', stream: false } },
  };
  const clusters = new Map([['s1', new Map([
    ['h1', { count: 5, sample: 'Error secret stack' }],
    ['h2', { count: 9, sample: 'top secret' }],
  ])]]);
  const logBuf = new Map([['s1', { toArray: () => [{ stream: 'stderr', text: 'line secret err' }, { stream: 'stdout', text: 'ignore' }] }]]);
  const svc = createAnalysisService(Object.assign({
    getDb: () => db,
    ensureClusters: id => clusters.get(id) || new Map(),
    logBuf,
    stripAnsi: s => String(s),
    redactText: s => String(s).replace(/secret/g, '***'),
    sanitizeDeep: x => x,
    isValidServiceId: id => id === 's1',
    t: k => k,
    resolveEnvValue: v => String(v ?? '').replace(/\$\{SECRET:key\}/g, 'K'),
    outboundOk: u => !String(u).includes('blocked'),
    extractLsmAction: txt => String(txt).includes('lsm_action') ? { action: 'restart-service', serviceId: 's2', port: 1234 } : null,
    proposeAction: (...a) => { props.push(a); return Promise.resolve({}); },
    send: (...a) => sent.push(a),
    writeJsonAtomic: (file, text) => { saves.push({ file, text }); return Promise.resolve(); },
    analysisDir: () => path.join(os.tmpdir(), 'lsm-analysis-test'),
  }, overrides));
  return { svc, db, clusters, logBuf, sent, props, saves };
}

async function withFetch(t, fn) {
  const orig = globalThis.fetch;
  t.after(() => { globalThis.fetch = orig; });
  return fn();
}

test('buildLlmContext: 脱敏开关、聚类频次排序、命令过滤、stderr 截取', () => {
  const h = mk();
  const ctx = h.svc.buildLlmContext(h.db.services[0]);
  assert.ok(ctx.includes('服务名：svc1'));
  assert.ok(ctx.includes('类型：node'));
  assert.ok(ctx.includes('启动命令：npm start && npm test'));
  assert.ok(!ctx.includes('npm run dev'));
  assert.ok(ctx.indexOf('top ***') > 0 && ctx.indexOf('top ***') < ctx.indexOf('Error *** stack'));
  assert.ok(ctx.includes('line *** err'));
  assert.ok(!ctx.includes('ignore'));
  assert.ok(!ctx.includes('top secret'));
  /* redact=false 不脱敏 */
  h.db.settings.llm.redact = false;
  const raw = h.svc.buildLlmContext(h.db.services[0]);
  assert.ok(raw.includes('top secret'));
  assert.ok(raw.includes('line secret err'));
  /* 空聚类与无日志 */
  h.clusters.clear();
  h.logBuf.clear();
  const empty = h.svc.buildLlmContext(h.db.services[0]);
  assert.ok(empty.includes('（无聚类错误）'));
  assert.ok(empty.includes('（无）'));
});

test('llmLoad/llmSave/llmReset: 磁盘过滤最近 12 条、原子写、守卫删除', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-analysis-'));
  try {
    const h = mk({
      analysisDir: () => tmp,
      writeJsonAtomic: (f, text) => { fs.writeFileSync(f, text, 'utf8'); h.saves.push({ file: f, text }); return Promise.resolve(); },
    });
    const file = path.join(tmp, 's1-chat.json');
    const valid = Array.from({ length: 15 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', content: 'm' + i }));
    fs.writeFileSync(file, JSON.stringify([{ bad: 1 }, null, ...valid]), 'utf8');
    const hist = h.svc.llmLoad('s1');
    assert.equal(hist.length, 12);
    assert.equal(hist[0].content, 'm3');
    assert.equal(hist[11].content, 'm14');
    assert.ok(hist.every(m => m.role && typeof m.content === 'string'));
    assert.equal(h.svc.llmLoad('s1'), hist);   /* 第二次命中缓存 */
    /* 保存只落最近 12 条 */
    h.svc.llmSessions.set('s1', Array.from({ length: 13 }, (_, i) => ({ role: 'user', content: 'x' + i })));
    h.svc.llmSave('s1');
    await new Promise(r => setTimeout(r, 0));
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(saved.length, 12);
    assert.equal(saved[0].content, 'x1');
    /* reset：清缓存并删文件；非法 id 不落盘删除也不抛错 */
    const r = h.svc.llmReset('s1');
    assert.deepEqual(r, { ok: true });
    for (let i = 0; i < 50 && fs.existsSync(file); i++) await new Promise(r => setTimeout(r, 10));
    assert.equal(h.svc.llmSessions.has('s1'), false);
    assert.equal(fs.existsSync(file), false);
    assert.deepEqual(h.svc.llmReset('..bad'), { ok: true });
    assert.equal(h.svc.llmSessions.has('..bad'), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('llmChat: 参数校验（含出站拒绝）与非流式成功/裁剪/提案/错误分支', async (t) => {
  await withFetch(t, async () => {
    const h = mk();
    const calls = [];
    globalThis.fetch = async (url, opts) => { calls.push({ url, opts }); return h.resp; };
    /* 校验分支 */
    assert.deepEqual(await h.svc.llmChat({ serviceId: 'nope' }), { ok: false, error: 'err.svcNotFound' });
    h.db.settings.llm = {};
    assert.deepEqual(await h.svc.llmChat({ serviceId: 's1' }), { ok: false, error: 'llm.errEndpoint' });
    h.db.settings.llm = { endpoint: 'https://llm.example/api', apiKey: '', stream: false };
    assert.deepEqual(await h.svc.llmChat({ serviceId: 's1' }), { ok: false, error: 'llm.errKey' });
    h.db.settings.llm = { endpoint: 'https://blocked.example/api', apiKey: '${SECRET:key}', stream: false };
    assert.deepEqual(await h.svc.llmChat({ serviceId: 's1' }), { ok: false, error: 'err.llmUrlDenied' });
    assert.equal(calls.length, 0);
    /* 非流式成功：历史裁剪 + 请求体 + 持久化 + 提案 */
    h.db.settings.llm = { endpoint: 'https://llm.example/api', apiKey: '${SECRET:key}', stream: false };
    h.svc.llmSessions.set('s1', [{ role: 'user', content: 'x'.repeat(5000) }, { role: 'assistant', content: 'y'.repeat(5000) }]);
    h.resp = { ok: true, headers: { get: () => 'application/json' },
      json: async () => ({ choices: [{ message: { content: '诊断完成 lsm_action' } }] }) };
    const r = await h.svc.llmChat({ serviceId: 's1', message: 'hi' });
    assert.deepEqual(r, { ok: true, text: '诊断完成 lsm_action', streamed: false });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, 'https://llm.example/api');
    assert.equal(calls[0].opts.method, 'POST');
    assert.equal(calls[0].opts.headers.Authorization, 'Bearer K');
    const body = JSON.parse(calls[0].opts.body);
    assert.equal(body.model, 'gpt-4o-mini');
    assert.equal(body.temperature, 0.2);
    assert.equal(body.stream, false);
    assert.equal(body.messages.length, 3);
    assert.ok(body.messages[0].content.includes('服务名：svc1'));
    assert.equal(body.messages[1].content, 'y'.repeat(5000));
    assert.equal(body.messages[2].content, 'hi');
    assert.equal(h.svc.llmSessions.get('s1').slice(-1)[0].content, '诊断完成 lsm_action');
    assert.equal(h.saves.length, 1);
    assert.equal(JSON.parse(h.saves[0].text).slice(-1)[0].content, '诊断完成 lsm_action');
    assert.equal(h.props.length, 1);
    assert.equal(h.props[0][0], 'llm');
    assert.equal(h.props[0][1], 's2');
    assert.equal(h.props[0][2], 'restart-service');
    assert.deepEqual(h.props[0][3], { port: 1234 });
    /* 本地 endpoint 无 key 允许：不发 Authorization */
    h.db.settings.llm = { endpoint: 'http://127.0.0.1:11434/v1/chat', apiKey: '', stream: false };
    h.resp = { ok: true, headers: { get: () => 'application/json' },
      json: async () => ({ choices: [{ message: { content: '本地回答' } }] }) };
    const r2 = await h.svc.llmChat({ serviceId: 's1' });
    assert.equal(r2.ok, true);
    assert.equal(calls.length, 2);
    assert.equal(calls[1].opts.headers.Authorization, undefined);
    /* 错误分支：HTTP 非 200 / 空文本 / AbortError / 其他异常 */
    h.db.settings.llm = { endpoint: 'https://llm.example/api', apiKey: '${SECRET:key}', stream: false };
    h.resp = { ok: false, status: 500, headers: { get: () => '' } };
    assert.deepEqual(await h.svc.llmChat({ serviceId: 's1' }), { ok: false, error: 'HTTP 500' });
    h.resp = { ok: true, headers: { get: () => 'application/json' }, json: async () => ({ choices: [] }) };
    assert.deepEqual(await h.svc.llmChat({ serviceId: 's1' }), { ok: false, error: 'llm.errResp' });
    globalThis.fetch = async () => { const e = new Error('aborted'); e.name = 'AbortError'; throw e; };
    assert.deepEqual(await h.svc.llmChat({ serviceId: 's1' }), { ok: false, error: 'llm.errTimeout' });
    globalThis.fetch = async () => { throw new Error('net down'); };
    assert.deepEqual(await h.svc.llmChat({ serviceId: 's1' }), { ok: false, error: 'net down' });
  });
});

test('llmChat: SSE 流式增量、跨块缓冲、无效行忽略、空流报错', async (t) => {
  await withFetch(t, async () => {
    const h = mk();
    h.db.settings.llm = { endpoint: 'https://llm.example/api', apiKey: '${SECRET:key}' };   /* stream 默认 true */
    const enc = new TextEncoder();
    const sse = 'data: {"choices":[{"delta":{"content":"你好"}}]}\n: ping\ndata: notjson\n' +
      'data: {"choices":[{"delta":{"content":" lsm_action"}}]}\ndata: [DONE]\n';
    const cut = sse.indexOf('"你好"') + 2;
    const chunks = [sse.slice(0, cut), sse.slice(cut, cut + 40), sse.slice(cut + 40)].map(s => enc.encode(s));
    let i = 0;
    h.resp = {
      ok: true,
      headers: { get: () => 'text/event-stream; charset=utf-8' },
      body: { getReader: () => ({ read: async () => i < chunks.length ? { done: false, value: chunks[i++] } : { done: true } }) },
    };
    globalThis.fetch = async () => h.resp;
    const r = await h.svc.llmChat({ serviceId: 's1', message: 'q' });
    assert.deepEqual(r, { ok: true, text: '你好 lsm_action', streamed: true });
    assert.deepEqual(h.sent.map(x => x[0]), ['llm:chunk', 'llm:chunk']);
    assert.deepEqual(h.sent.map(x => x[1].delta), ['你好', ' lsm_action']);
    assert.ok(h.sent.every(x => x[1].serviceId === 's1'));
    assert.equal(h.svc.llmSessions.get('s1').slice(-1)[0].content, '你好 lsm_action');
    assert.equal(h.saves.length, 1);
    assert.equal(h.props.length, 1);
    /* 空流：返回 llm.errResp 且不追加 assistant */
    const histBefore = h.svc.llmSessions.get('s1').length;
    const empty = enc.encode('data: [DONE]\n');
    let done = false;
    h.resp = {
      ok: true,
      headers: { get: () => 'text/event-stream' },
      body: { getReader: () => ({ read: async () => { if (done) return { done: true }; done = true; return { done: false, value: empty }; } }) },
    };
    const r2 = await h.svc.llmChat({ serviceId: 's1' });
    assert.deepEqual(r2, { ok: false, error: 'llm.errResp' });
    assert.equal(h.svc.llmSessions.get('s1').length, histBefore);
  });
});
