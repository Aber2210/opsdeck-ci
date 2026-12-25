/** [N31] 日志领域服务单测：scripts/log-service.js（环形缓冲/批量/落盘/聚类/FTS 队列） */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createLogService } = require('../../scripts/log-service.js');

function mkSvc(overrides = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-logsvc-'));
  const logs = path.join(tmp, 'logs');
  const analysis = path.join(tmp, 'analysis');
  fs.mkdirSync(logs, { recursive: true });
  fs.mkdirSync(analysis, { recursive: true });
  const sent = [];
  const proposals = [];
  const svc = createLogService(Object.assign({
    send: (ch, payload) => sent.push({ ch, payload }),
    logsDir: () => logs,
    analysisDir: () => analysis,
    isValidServiceId: id => /^[a-f0-9]{8}$/.test(String(id)),
    t: k => k,
    proposeAction: async (...a) => { proposals.push(a); return {}; },
    onOtlp: (id, e) => sent.push({ ch: 'otlp', id, e }),
    isQuitting: () => true,
  }, overrides));
  return { svc, tmp, logs, analysis, sent, proposals };
}

test('pushLog: 环形缓冲 + 批量 flush + 文件落盘 + FTS 入队', async () => {
  const { svc, tmp, logs, sent } = mkSvc();
  try {
    svc.pushLog('abcdef12', 'stdout', 'hello');
    svc.pushLog('abcdef12', 'stderr', 'Error boom');
    assert.equal(svc.logBuf.get('abcdef12').toArray().length, 2);
    svc.logBatcher.flush();
    const batch = sent.find(x => x.ch === 'service:logBatch');
    assert.ok(batch && batch.payload.serviceId === 'abcdef12' && batch.payload.entries.length === 2);
    assert.ok(sent.some(x => x.ch === 'otlp'));
    await svc.logWriteQ.get('abcdef12');
    const lines = fs.readFileSync(path.join(logs, 'abcdef12.log'), 'utf8').trim().split('\n');
    assert.equal(lines.length, 2);
    assert.equal(JSON.parse(lines[0]).text, 'hello');
    assert.equal(svc.fts.queue.length, 2);
    const r = await svc.ftsSearch({ q: 'x' });
    assert.equal(r.ok, false);
    assert.equal(r.error, 'fts.notReady');
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('pushLog: 非法 id 跳过文件写但保留内存与 FTS', async () => {
  const { svc, tmp, sent } = mkSvc();
  try {
    svc.pushLog('../evil', 'stdout', 'x');
    assert.ok(sent.some(x => x.ch === 'otlp' && x.id === '../evil'));
    assert.ok(svc.logBuf.get('../evil'));
    assert.equal(svc.logWriteQ.has('../evil'), false);
    assert.equal(svc.fts.queue.length, 1);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('clusterFeed: 归一化聚类、提案触发与 persistClusters 落盘', async () => {
  const { svc, tmp, analysis, proposals } = mkSvc();
  try {
    svc.clusterFeed('abcdef12', { ts: 1, stream: 'stderr', text: 'Error: ECONNREFUSED 127.0.0.1:3000' });
    svc.clusterFeed('abcdef12', { ts: 2, stream: 'stderr', text: 'Error: ECONNREFUSED 127.0.0.1:4000' });
    const m = svc.errClusters.get('abcdef12');
    assert.equal(m.size, 1);
    assert.equal([...m.values()][0].count, 2);
    assert.ok(svc.clusterDirty.has('abcdef12'));
    svc.clusterFeed('abcdef12', { ts: 3, stream: 'stderr', text: 'listen EADDRINUSE: address already in use :::3000' });
    await new Promise(r => setTimeout(r, 0));
    assert.ok(proposals.some(a => a[2] === 'kill-port' && a[3].port === 3000));
    svc.persistClusters();
    let saved = null;
    for (let i = 0; i < 20 && !saved; i++) {
      await new Promise(r => setTimeout(r, 25));
      try { saved = JSON.parse(fs.readFileSync(path.join(analysis, 'abcdef12.json'), 'utf8')); } catch {}
    }
    assert.ok(saved && Object.keys(saved.clusters).length >= 2);
    assert.equal(svc.clusterDirty.size, 0);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});
