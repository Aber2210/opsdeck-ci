/** [N44] 导入导出 / WebDAV 同步领域服务单测：scripts/data-sync-service.js */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createDataSyncService } = require('../../scripts/data-sync-service.js');

function mk(overrides = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-datasync-'));
  const db = { settings: {}, services: [], terminals: [], profiles: [], syncQueue: [], history: [], pluginPins: {} };
  let saves = 0, seq = 0;
  const calls = { audit: [], sent: [], base: 0, git: [], svc: 0, saves: [] };
  const svc = createDataSyncService(Object.assign({
    getDb: () => db,
    saveDb: (...a) => { saves++; calls.saves.push(a); },
    uuid: () => `aaaaaaaa-0000-4000-8000-${String(++seq).padStart(12, '0')}`,
    hasCycle: () => false,
    t: (k, p) => (p ? `${k}:${JSON.stringify(p)}` : k),
    auditLog: (...a) => calls.audit.push(a),
    send: (...a) => calls.sent.push(a),
    resolveEnvValue: v => v,
    outboundOk: u => !String(u).includes('blocked'),
    dialog: { showSaveDialog: async () => ({ canceled: true }), showOpenDialog: async () => ({ canceled: true }) },
    getAnyWin: () => ({ win: 1 }),
    getDownloadsDir: () => '/dl',
    snapshotConfigBase: () => { calls.base++; },
    configPushNow: async w => { calls.git.push(w); return { ok: true }; },
    cfgsvcPushNow: async () => { calls.svc++; return { ok: true }; },
    fetchFn: async () => ({ ok: true, status: 200, json: async () => ({}) }),
  }, overrides));
  return {
    svc, db, tmp, calls, saves: () => saves,
    cleanup: () => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {} },
  };
}

test('applyImportedData: 校验、服务/终端/方案合并、id 重生成、凭据保留与环回滚', () => {
  const h = mk();
  try {
    assert.deepEqual(h.svc.applyImportedData(null), { ok: false, error: 'invalid backup' });
    assert.deepEqual(h.svc.applyImportedData({}), { ok: false, error: 'invalid backup' });
    assert.deepEqual(h.svc.applyImportedData({ settings: {} }), { ok: false, error: 'invalid backup' });

    h.db.settings = { language: 'zh-CN', api: { token: 'LOCAL-TOKEN' }, crash: { enabled: true, endpoint: 'https://c' }, custom: 1 };
    h.db.services = [{ id: 'aaaaaaaa-1111-4111-8111-111111111111', name: 'Old', path: '/old', commands: [] }];
    h.db.terminals = [{ id: 'bbbbbbbb-1111-4111-8111-111111111111', name: 'T1', path: 'p1' }];
    h.db.profiles = [];
    const imported = {
      services: [
        { id: 'aaaaaaaa-1111-4111-8111-111111111111', name: 'Updated', path: '/s1' },
        { id: 'not valid!', name: 'NewSvc', path: '/new' },
        { name: 'NoPath' },
      ],
      terminals: [
        { id: 'bad id!', name: 'T2', path: 'p2' },
        { id: 'bbbbbbbb-1111-4111-8111-111111111111', name: 'T1dup', path: 'p1' },
        { id: 'bbbbbbbb-2222-4222-8222-222222222222', name: 'T3', path: 'p3' },
      ],
      profiles: [{ id: 'p2', name: 'P2', serviceIds: [] }, { id: 'p3' }],
      settings: { language: 'en', api: { token: 'REMOTE' }, custom: 2 },
    };
    const r = h.svc.applyImportedData(imported);
    assert.deepEqual(r, { ok: true, added: 1, updated: 1, terminals: 2 });
    assert.equal(h.db.services.length, 2);
    const upd = h.db.services.find(s => s.id === 'aaaaaaaa-1111-4111-8111-111111111111');
    assert.equal(upd.name, 'Updated');
    assert.equal(upd.path, '/s1');
    const added = h.db.services.find(s => s.name === 'NewSvc');
    assert.equal(added.id, 'aaaaaaaa-0000-4000-8000-000000000001');
    assert.equal(h.db.terminals.length, 3);
    assert.equal(h.db.terminals.find(t => t.name === 'T2').id, 'aaaaaaaa-0000-4000-8000-000000000002');
    assert.equal(h.db.profiles.length, 1);
    assert.notEqual(h.db.profiles[0].id, 'p2');   /* 非法短 id 按 normalizeProfile 重生成（内部 crypto uuid，不受注入 uuid 控制） */
    assert.match(h.db.profiles[0].id, /^[0-9a-f-]{36}$/);
    assert.equal(h.db.settings.language, 'en');
    assert.equal(h.db.settings.custom, 2);
    assert.equal(h.db.settings.api.token, 'LOCAL-TOKEN');
    assert.deepEqual(h.db.settings.crash, { enabled: true, endpoint: 'https://c' });
    assert.equal(h.calls.saves.at(-1)[0], true);
    assert.deepEqual(h.calls.audit.at(-1), ['data.import', '+1/~1']);

    /* 环检测：回滚服务列表且不落盘/审计 */
    const hc = mk({ hasCycle: () => true });
    try {
      const orig = [{ id: 'aaaaaaaa-1111-4111-8111-111111111111', name: 'Old', path: '/old' }];
      hc.db.services = orig;
      const rr = hc.svc.applyImportedData({ services: [{ id: 'aaaaaaaa-2222-4222-8222-222222222222', name: 'N', path: '/n' }] });
      assert.deepEqual(rr, { ok: false, error: 'err.cycle' });
      assert.equal(hc.db.services, orig);
      assert.equal(hc.db.services.length, 1);
      assert.equal(hc.saves(), 0);
    } finally { hc.cleanup(); }
  } finally { h.cleanup(); }
});

test('maskedDb: 导出掩码清空凭据/crash/history/pluginPins 且不修改原库', () => {
  const h = mk();
  try {
    h.db.settings = {
      api: { token: 'SECRET-API' },
      notify: { webhook: { url: 'https://hook' }, ntfy: { token: 'SECRET-NTFY' } },
      federation: { secret: 'SECRET-FED', manual: [{ url: 'u', token: 'SECRET-MAN' }] },
      crash: { endpoint: 'https://crash', enabled: true },
      language: 'zh-CN',
    };
    h.db.history = [{ id: 1 }];
    h.db.pluginPins = { p: { files: [] } };
    h.db.services = [{ id: 's', name: 'S' }];
    const m = h.svc.maskedDb();
    assert.equal(m.settings.api.token, '');
    assert.equal(m.settings.notify.webhook.url, '');
    assert.equal(m.settings.notify.ntfy.token, '');
    assert.equal(m.settings.federation.secret, '');
    assert.equal(m.settings.federation.manual[0].token, '');
    assert.deepEqual(m.settings.crash, { endpoint: '', enabled: false });
    assert.equal(m.settings.language, 'zh-CN');
    assert.deepEqual(m.history, []);
    assert.deepEqual(m.pluginPins, {});
    assert.deepEqual(m.services, [{ id: 's', name: 'S' }]);
    /* 原库未动 */
    assert.equal(h.db.settings.api.token, 'SECRET-API');
    assert.deepEqual(h.db.settings.crash, { endpoint: 'https://crash', enabled: true });
    assert.equal(h.db.history.length, 1);
    assert.equal(h.db.pluginPins.p.files.length, 0);
  } finally { h.cleanup(); }
});

test('exportData/importData: 对话框取消/保存/读取与错误处理', async () => {
  let saveResult = { canceled: true }, openResult = { canceled: true };
  const seen = [];
  const h = mk({
    dialog: {
      showSaveDialog: async (win, opts) => { seen.push({ fn: 'save', win, opts }); return saveResult; },
      showOpenDialog: async (win, opts) => { seen.push({ fn: 'open', win, opts }); return openResult; },
    },
  });
  try {
    h.db.settings = { api: { token: 'T' }, language: 'zh-CN' };
    h.db.services = [];
    assert.equal(await h.svc.exportData(), null);
    assert.equal(seen[0].fn, 'save');
    assert.deepEqual(seen[0].win, { win: 1 });
    assert.match(seen[0].opts.defaultPath, /^[\\/]dl[\\/]lsm-backup-\d{4}-\d{2}-\d{2}\.json$/);
    assert.equal(seen[0].opts.title, 'st.export');
    assert.deepEqual(seen[0].opts.filters, [{ name: 'JSON', extensions: ['json'] }]);

    const file = path.join(h.tmp, 'backup.json');
    saveResult = { canceled: false, filePath: file };
    assert.equal(await h.svc.exportData(), file);
    const written = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(written.settings.api.token, '');
    assert.equal(written.settings.language, 'zh-CN');
    assert.deepEqual(h.calls.audit.at(-1), ['data.export', file]);

    /* 导入取消 / 非法 JSON / 成功 */
    openResult = { canceled: true };
    assert.equal(await h.svc.importData(), null);
    assert.equal(seen.at(-1).fn, 'open');
    openResult = { canceled: false, filePaths: [path.join(h.tmp, 'missing.json')] };
    let r = await h.svc.importData();
    assert.equal(r.ok, false);
    assert.ok(r.error);
    const bad = path.join(h.tmp, 'bad.json');
    fs.writeFileSync(bad, '{not json');
    openResult = { canceled: false, filePaths: [bad] };
    r = await h.svc.importData();
    assert.equal(r.ok, false);
    assert.ok(r.error);
    const good = path.join(h.tmp, 'good.json');
    fs.writeFileSync(good, JSON.stringify({ services: [{ id: 'aaaaaaaa-1111-4111-8111-111111111111', name: 'Imported', path: '/i' }], terminals: [] }));
    openResult = { canceled: false, filePaths: [good] };
    r = await h.svc.importData();
    assert.deepEqual(r, { ok: true, added: 1, updated: 0, terminals: 0 });
    assert.equal(h.db.services[0].name, 'Imported');
  } finally { h.cleanup(); }
});

test('syncAuthHeader/syncUrl/enqueueSync/webdavPushNow: 头与 URL、队列去重裁剪、推送结果', async () => {
  let fetchCall = null, fetchRes = { ok: true, status: 200 }, fetchErr = null;
  const h = mk({ fetchFn: async (url, opts) => { fetchCall = { url, opts }; if (fetchErr) throw fetchErr; return fetchRes; } });
  try {
    assert.deepEqual(h.svc.syncAuthHeader(), {});
    h.db.settings.sync = { url: ' https://dav.example/root/// ', username: 'u', password: 'pw' };
    assert.equal(h.svc.syncUrl(), 'https://dav.example/root/data.json');
    assert.deepEqual(h.svc.syncAuthHeader(), { Authorization: 'Basic ' + Buffer.from('u:pw').toString('base64') });
    h.db.settings.sync = {};
    assert.equal(h.svc.syncUrl(), '');

    /* 入队：同 target 覆盖、上限 4、send/saveDb */
    h.svc.enqueueSync('git', 'e1');
    assert.equal(h.db.syncQueue.length, 1);
    assert.equal(h.db.syncQueue[0].target, 'git');
    assert.equal(h.db.syncQueue[0].error, 'e1');
    const t1 = h.db.syncQueue[0].ts;
    await new Promise(r => setTimeout(r, 2));
    h.svc.enqueueSync('git', 'x'.repeat(300));
    assert.equal(h.db.syncQueue.length, 1);
    assert.equal(h.db.syncQueue[0].error.length, 200);
    assert.ok(h.db.syncQueue[0].ts >= t1);
    for (const tgt of ['a', 'b', 'c', 'd', 'e']) h.svc.enqueueSync(tgt, '');
    assert.deepEqual(h.db.syncQueue.map(x => x.target), ['b', 'c', 'd', 'e']);
    assert.equal(h.calls.sent.at(-1)[0], 'sync:queue');
    assert.equal(h.calls.sent.at(-1)[1].length, 4);

    /* 无 URL / 出站拒绝 */
    let r = await h.svc.webdavPushNow();
    assert.deepEqual(r, { ok: false, error: 'sy.err:{"msg":"URL"}' });
    h.db.settings.sync = { url: 'http://blocked.example', username: 'u' };
    r = await h.svc.webdavPushNow();
    assert.equal(r.ok, false);
    assert.match(r.error, /URL 不允许/);

    /* 成功推送：PUT + 鉴权 + 掩码体 */
    h.db.settings = { sync: { url: 'https://dav.example', username: 'u', password: 'pw' }, api: { token: 'SECRET' } };
    h.db.services = [];
    r = await h.svc.webdavPushNow();
    assert.deepEqual(r, { ok: true });
    assert.equal(fetchCall.url, 'https://dav.example/data.json');
    assert.equal(fetchCall.opts.method, 'PUT');
    assert.equal(fetchCall.opts.headers['Content-Type'], 'application/json');
    assert.equal(fetchCall.opts.headers.Authorization, 'Basic ' + Buffer.from('u:pw').toString('base64'));
    assert.equal(JSON.parse(fetchCall.opts.body).settings.api.token, '');
    assert.deepEqual(h.calls.audit.at(-1), ['sync.push', '']);

    /* HTTP 非 2xx / 网络异常 */
    fetchRes = { ok: false, status: 412 };
    r = await h.svc.webdavPushNow();
    assert.deepEqual(r, { ok: false, error: 'sy.err:{"msg":"HTTP 412"}' });
    fetchErr = new Error('down');
    r = await h.svc.webdavPushNow();
    assert.deepEqual(r, { ok: false, error: 'sy.err:{"msg":"down"}' });
  } finally { h.cleanup(); }
});

test('retrySyncNow/queueStatus/syncPull: 队列重试分流、成功清除与拉取导入/失败入队', async () => {
  let fetchRes = { ok: true, status: 200, json: async () => ({ services: [{ id: 'aaaaaaaa-2222-4222-8222-222222222222', name: 'Remote', path: '/r' }], terminals: [] }) };
  let fetchErr = null;
  const h = mk({
    configPushNow: async want => { h.calls.git.push(want); return { ok: false }; },
    cfgsvcPushNow: async () => { h.calls.svc++; return { ok: true }; },
    fetchFn: async (url, opts) => {
      h.calls.fetch = (h.calls.fetch || []).concat([{ url, opts }]);
      if (fetchErr) throw fetchErr;
      return fetchRes;
    },
  });
  try {
    assert.deepEqual(h.svc.queueStatus(), []);
    h.db.syncQueue = [{ target: 'git' }, { target: 'svc' }, { target: 'webdav' }];
    h.db.settings = { sync: { url: 'https://dav.example' }, api: { token: 'TOKEN' } };
    let r = await h.svc.retrySyncNow();
    assert.deepEqual(r, { ok: true, results: [{ target: 'git', ok: false }, { target: 'svc', ok: true }, { target: 'webdav', ok: true }] });
    assert.deepEqual(h.calls.git, [false]);
    assert.equal(h.calls.svc, 1);
    assert.deepEqual(h.db.syncQueue, [{ target: 'git' }]);
    assert.equal(h.calls.sent.at(-1)[1].length, 1);
    assert.equal(h.svc.queueStatus(), h.db.syncQueue);

    /* syncPull：无 URL / 出站拒绝 / HTTP 失败 */
    h.db.settings.sync = {};
    assert.deepEqual(await h.svc.syncPull(), { ok: false, error: 'sy.err:{"msg":"URL"}' });
    h.db.settings.sync = { url: 'http://blocked.example' };
    assert.equal((await h.svc.syncPull()).ok, false);
    h.db.settings.sync = { url: 'https://dav.example' };
    fetchRes = { ok: false, status: 502 };
    assert.deepEqual(await h.svc.syncPull(), { ok: false, error: 'sy.err:{"msg":"HTTP 502"}' });
    assert.equal(h.calls.base, 0);

    /* 成功：先 snapshotConfigBase，再导入 */
    fetchRes = { ok: true, status: 200, json: async () => ({ services: [{ id: 'aaaaaaaa-2222-4222-8222-222222222222', name: 'Remote', path: '/r' }], terminals: [] }) };
    h.db.settings = { sync: { url: 'https://dav.example' }, api: { token: 'TOKEN' } };
    r = await h.svc.syncPull();
    assert.deepEqual(r, { ok: true, added: 1, updated: 0, terminals: 0 });
    assert.equal(h.calls.base, 1);
    assert.deepEqual(h.calls.audit.at(-1), ['data.import', '+1/~0']);
    const lastFetch = h.calls.fetch.at(-1);
    assert.equal(lastFetch.url, 'https://dav.example/data.json');
    assert.deepEqual(lastFetch.opts.headers, {});

    /* 网络异常 → 入队 webdav 并返回 sy.err */
    fetchErr = new Error('timeout');
    r = await h.svc.syncPull();
    assert.deepEqual(r, { ok: false, error: 'sy.err:{"msg":"timeout"}' });
    assert.equal(h.db.syncQueue.some(q => q.target === 'webdav' && q.error === 'timeout'), true);
    assert.equal(h.calls.base, 1);
  } finally { h.cleanup(); }
});
