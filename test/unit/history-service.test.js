/** [N39] 启动历史与崩溃记录领域服务单测：scripts/history-service.js */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createHistoryService } = require('../../scripts/history-service.js');

let seq = 0;
function mk(overrides = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-historysvc-'));
  const db = { history: [], settings: {} };
  let saves = 0;
  const svc = createHistoryService(Object.assign({
    getDb: () => db,
    saveDb: () => { saves++; },
    uuid: () => `u-${++seq}`,
    crashDir: () => tmp,
    getAppVersion: () => '15.0.2',
    outboundOk: () => true,
    redactText: s => s.replace(/secret-\w+/g, '***'),
  }, overrides));
  return {
    svc, tmp, db,
    saves: () => saves,
    cleanup: () => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {} },
  };
}

async function withFetch(t, fn) {
  const orig = globalThis.fetch;
  t.after(() => { globalThis.fetch = orig; });
  return fn();
}

test('recordLaunch: 新条目字段、500 条上限裁剪、history 非数组容错与落盘', () => {
  const h = mk();
  try {
    h.db.history = 'bad';
    h.svc.recordLaunch('svc-1', 'index.js', 'embedded');
    assert.equal(h.db.history.length, 1);
    const e = h.db.history[0];
    assert.match(e.id, /^u-\d+$/);
    assert.equal(typeof e.ts, 'number');
    assert.equal(e.serviceId, 'svc-1');
    assert.equal(e.script, 'index.js');
    assert.equal(e.mode, 'embedded');
    assert.equal(e.exitCode, null);
    assert.equal(e.durationMs, null);
    assert.equal(h.saves(), 1);

    h.svc.recordLaunch('svc-2', null, undefined);
    assert.equal(h.db.history[1].script, '');
    assert.equal(h.db.history[1].mode, '');
    assert.equal(h.saves(), 2);

    for (let i = 0; i < 505; i++) h.svc.recordLaunch(`batch-${i}`, 'a.js', 'external');
    assert.equal(h.db.history.length, 500);
    assert.equal(h.db.history[0].serviceId, 'batch-5');
    assert.equal(h.db.history[499].serviceId, 'batch-504');
    assert.equal(h.saves(), 2 + 505);
  } finally { h.cleanup(); }
});

test('recordExit: 匹配最近未退出项并写 exitCode/durationMs；无匹配不落盘', () => {
  const h = mk();
  try {
    h.svc.recordExit('none', 1);
    assert.equal(h.saves(), 0);
    h.svc.recordLaunch('svc-1', 'a.js', 'embedded');
    h.svc.recordLaunch('svc-1', 'b.js', 'external');
    h.svc.recordLaunch('svc-2', 'c.js', 'embedded');
    h.db.history[1].ts = Date.now() - 50;
    const before = h.saves();
    h.svc.recordExit('svc-1', 7);
    assert.equal(h.db.history[1].exitCode, 7);
    assert.ok(h.db.history[1].durationMs >= 40);
    assert.equal(h.db.history[0].exitCode, null);
    assert.equal(h.saves(), before + 1);
    /* 再退出一次命中更早的同服务未退出项 */
    h.svc.recordExit('svc-1', 0);
    assert.equal(h.db.history[0].exitCode, 0);
    assert.equal(h.saves(), before + 2);
    /* 全部已退出后不落盘 */
    h.svc.recordExit('svc-1', 9);
    assert.equal(h.saves(), before + 2);
  } finally { h.cleanup(); }
});

test('writeCrash: 落盘 crash-*.json；启用+允许出站时脱敏 POST 上报', async (t) => {
  await withFetch(t, async () => {
    const h = mk();
    try {
      h.db.settings = { crash: { enabled: true, endpoint: 'https://crash.example/report' } };
      const calls = [];
      globalThis.fetch = async (url, opts) => { calls.push({ url, opts }); return { ok: true }; };
      await h.svc.writeCrash('uncaughtException', { message: 'secret-token leaked', stack: 'at secret-s' });
      const files = fs.readdirSync(h.tmp).filter(f => /^crash-\d+\.json$/.test(f));
      assert.equal(files.length, 1);
      const saved = JSON.parse(fs.readFileSync(path.join(h.tmp, files[0]), 'utf8'));
      assert.equal(saved.kind, 'uncaughtException');
      assert.equal(saved.detail.message, 'secret-token leaked');
      assert.ok(saved.time);
      assert.equal(calls.length, 1);
      assert.equal(calls[0].url, 'https://crash.example/report');
      assert.equal(calls[0].opts.method, 'POST');
      assert.deepEqual(calls[0].opts.headers, { 'Content-Type': 'application/json' });
      const body = JSON.parse(calls[0].opts.body);
      assert.equal(body.kind, 'uncaughtException');
      assert.equal(body.detail.message, '*** leaked');
      assert.equal(body.version, '15.0.2');
      assert.equal(body.platform, process.platform);
      assert.equal(body.arch, process.arch);
    } finally { h.cleanup(); }
  });
});

test('writeCrash: 禁用/无配置/出站拒绝不上报；落盘失败与上报失败均吞掉', async (t) => {
  await withFetch(t, async () => {
    const h = mk();
    try {
      const calls = [];
      globalThis.fetch = async (url, opts) => { calls.push({ url, opts }); return { ok: true }; };
      await h.svc.writeCrash('render-process-gone', { reason: 'x' });
      assert.equal(calls.length, 0);
      h.db.settings = { crash: { enabled: false, endpoint: 'https://crash.example/r' } };
      await h.svc.writeCrash('a', { x: 1 });
      assert.equal(calls.length, 0);

      const h2 = mk({ outboundOk: () => false });
      try {
        h2.db.settings = { crash: { enabled: true, endpoint: 'https://blocked.example/r' } };
        await h2.svc.writeCrash('b', { y: 2 });
        assert.equal(calls.length, 0);
      } finally { h2.cleanup(); }

      /* 落盘失败（crashDir 指向文件下）不抛错 */
      const blocker = path.join(h.tmp, 'not-a-dir');
      fs.writeFileSync(blocker, 'x');
      const h3 = mk({ crashDir: () => path.join(blocker, 'sub') });
      try {
        h3.db.settings = { crash: { enabled: true, endpoint: 'https://crash.example/r' } };
        await h3.svc.writeCrash('c', { z: 3 });
        assert.equal(calls.length, 1);
      } finally { h3.cleanup(); }

      /* fetch 拒绝被吞掉，writeCrash 正常完成 */
      globalThis.fetch = () => Promise.reject(new Error('down'));
      h.db.settings = { crash: { enabled: true, endpoint: 'https://crash.example/fail' } };
      await h.svc.writeCrash('d', { z: 4 });
      await new Promise(r => setTimeout(r, 10));
    } finally { h.cleanup(); }
  });
});
