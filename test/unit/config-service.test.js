/** [N45] Git 配置变更流 / 配置服务客户端领域服务单测：scripts/config-service.js */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const { createConfigService } = require('../../scripts/config-service.js');
const { Response } = globalThis;
const { setImmediate } = globalThis;

function mk(overrides = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-config-'));
  const db = {
    settings: { configRepo: { url: 'https://github.com/o/r.git', branch: 'main' }, configService: {} },
    services: [], profiles: [], templates: [], configBase: null,
  };
  let seq = 0, saves = 0;
  const calls = { audit: [], git: [], fetch: [], saves: [], runCapture: [] };
  const vault = { key: null, data: { secrets: {} } };
  const fakeSpawn = (cmd, args, opts) => {
    calls.git.push({ cmd, args, cwd: opts && opts.cwd });
    if (overrides.spawnThrow) throw new Error('spawn fail');
    const c = new EventEmitter();
    c.stdout = new EventEmitter(); c.stderr = new EventEmitter();
    const res = (overrides.git && overrides.git(args, opts && opts.cwd)) || { code: 0, out: '', err: '' };
    setImmediate(() => {
      if (res.out) c.stdout.emit('data', Buffer.from(String(res.out)));
      if (res.err) c.stderr.emit('data', Buffer.from(String(res.err)));
      c.emit('close', res.code);
    });
    return c;
  };
  const deps = Object.assign({
    getDb: () => db,
    saveDb: (...a) => { saves++; calls.saves.push(a); },
    uuid: () => `aaaaaaaa-0000-4000-8000-${String(++seq).padStart(12, '0')}`,
    hasCycle: () => false,
    t: (k, p) => (p ? `${k}:${JSON.stringify(p)}` : k),
    auditLog: (...a) => calls.audit.push(a),
    outboundOk: u => !String(u).includes('blocked'),
    resolveEnvValue: v => v,
    maskedDb: () => JSON.parse(JSON.stringify({ services: db.services, terminals: [], profiles: db.profiles, templates: db.templates })),
    gitDir: () => path.join(tmp, 'git-config'),
    rollbackFile: () => path.join(tmp, 'config-rollback.json'),
    runCapture: async (cmd, args, cwd) => {
      calls.runCapture.push({ cmd, args, cwd });
      return overrides.runCaptureOut !== undefined ? overrides.runCaptureOut : '';
    },
    whichSync: exe => (overrides.which ? overrides.which(exe) : null),
    vault,
    spawnFn: fakeSpawn,
    fetchFn: async (url, opts) => {
      calls.fetch.push({ url, opts });
      if (overrides.fetch) return overrides.fetch(url, opts);
      return new Response(JSON.stringify({}), { status: 200, headers: { 'content-type': 'application/json' } });
    },
  }, overrides.deps || {});
  const svc = createConfigService(deps);
  return {
    svc, db, tmp, tmpGit: path.join(tmp, 'git-config'), tmpRollback: path.join(tmp, 'config-rollback.json'),
    vault, calls, saves: () => saves,
    cleanup: () => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {} },
  };
}

const ID_A = 'aaaaaaaa-1111-4111-8111-111111111111';
const ID_B = 'aaaaaaaa-2222-4222-8222-222222222222';
const ID_P = 'bbbbbbbb-1111-4111-8111-111111111111';

test('validateRemoteServices/secretWarnings/detectConflicts/buildPreview: 问题分类、密钥告警、基线冲突、schema 提示与模板差异', () => {
  const h = mk();
  try {
    const remote = [
      { id: ID_A, name: 'RemoteA', path: '/remote', env: [{ key: 'K', value: 'x ${SECRET:S1} ${SECRET:S1}' }] },
      { name: 'NoId', path: '/n' },
      { id: ID_B, name: '', path: '', commands: [{}], health: { port: 'abc' }, dependsOn: 'bad' },
    ];
    const issues = h.svc.validateRemoteServices(remote);
    const fields = issues.map(x => `${x.service}:${x.field}:${x.blocking}`);
    assert.ok(fields.includes('NoId:id:true'));
    assert.ok(fields.includes(`${ID_B}:name:true`));
    assert.ok(fields.includes(`${ID_B}:path:true`));
    assert.ok(fields.includes(`${ID_B}:commands[0]:false`));
    assert.ok(fields.includes(`${ID_B}:health.port:false`));
    assert.ok(fields.includes(`${ID_B}:dependsOn:false`));

    const REM_ID = 'aaaaaaaa-5555-4555-8555-555555555555';
    const NEW_ID = 'aaaaaaaa-6666-4666-8666-666666666666';
    h.db.services = [{ id: ID_A, name: 'LocalA', note: 'Lnote', path: '/local' }, { id: REM_ID, name: 'Gone', path: '/gone' }];
    h.db.profiles = [{ id: ID_P, name: 'LocalP' }];
    h.db.templates = [{ id: 't1', name: 'T1' }];
    h.db.configBase = { services: { [ID_A]: { name: 'BaseA', note: 'Bnote', path: '/base' } } };

    /* vault 锁定：去重告警 locked；解锁缺密钥：missing */
    let pv = h.svc.buildPreview({
      services: [{ id: ID_A, name: 'RemoteA', note: 'Rnote', path: '/remote', env: [{ key: 'K', value: '${SECRET:S1}${SECRET:S1}' }] }, { id: NEW_ID, name: 'New', path: '/new' }],
      profiles: [{ id: ID_P, name: 'LocalP' }, { id: ID_B, name: 'NewP' }],
      templates: [{ id: 't1', name: 'T1' }, { id: 't2', name: 'T2' }],
      schemaVersion: 3,
    }, null);
    assert.equal(pv.ok, true);
    assert.equal(pv.schemaVersion, 3);
    assert.equal(pv.schemaNote, 'cf.schemaNewer:{"v":3}');
    assert.equal(pv.secretWarnings.length, 1);
    assert.equal(pv.secretWarnings[0].msg, 'cf.sLocked');
    const mod = pv.services.find(x => x.op === 'modify');
    assert.ok(mod.fields.some(f => f.path === 'path'));
    assert.ok(mod.fields.some(f => f.path === 'name'));
    assert.deepEqual(mod.conflict.fields.sort(), ['name', 'note']);
    assert.ok(pv.services.some(x => x.op === 'add' && x.id === NEW_ID));
    assert.ok(pv.services.some(x => x.op === 'remove' && x.id === REM_ID));
    assert.deepEqual(pv.profiles, [{ op: 'add', id: ID_B, name: 'NewP' }]);
    assert.deepEqual(pv.templates, [{ op: 'add', id: 't2', name: 'T2' }]);
    assert.equal(pv.remote.services.length, 2);
    assert.equal(pv.remote.profiles.length, 2);
    assert.equal(pv.remote.templates.length, 2);

    h.vault.key = Buffer.alloc(32);
    pv = h.svc.buildPreview({ services: [{ id: ID_A, name: 'RemoteA', path: '/remote', env: [{ key: 'K', value: '${SECRET:S1}' }] }], schemaVersion: 1 }, null);
    assert.equal(pv.secretWarnings.length, 1);
    assert.equal(pv.secretWarnings[0].msg, 'cf.sMissing');
    assert.equal(pv.schemaNote, 'cf.schemaMigrated');
    h.vault.data.secrets.S1 = 'v';
    pv = h.svc.buildPreview({ services: [], schemaVersion: 2 }, null);
    assert.equal(pv.secretWarnings.length, 0);
    assert.equal(pv.schemaNote, null);
    assert.deepEqual(h.svc.detectConflicts({ id: ID_A, name: 'L', note: 'Ln' }, { id: ID_A, name: 'R', note: 'Rn' }, { [ID_A]: { name: 'B', note: 'Bn' } }).fields, ['name', 'note']);
    assert.equal(h.svc.detectConflicts({ id: ID_A, name: 'L' }, { id: ID_A, name: 'L' }, null), null);
  } finally { h.cleanup(); }
});

test('configPreview/gitEnsureRemote/runGit: token 注入、clone/fetch 失败与远端文件预览', async () => {
  const h = mk({ git: () => ({ code: 1, out: '', err: 'clone denied' }) });
  try {
    h.db.settings.configRepo = { url: 'https://github.com/o/r.git', branch: 'dev', token: 'TOK' };
    assert.equal(h.svc.gitRemoteUrl(), 'https://x-access-token:TOK@github.com/o/r.git');
    /* clone 路径：无 .git，传 -c protocol.ext.allow=never；失败截取 stderr */
    const r1 = await h.svc.gitEnsureRemote();
    assert.equal(r1.ok, false);
    assert.equal(r1.error, 'clone denied');
    assert.equal(h.calls.git[0].args[0], '-c');
    assert.equal(h.calls.git[0].args[1], 'protocol.ext.allow=never');
    assert.equal(h.calls.git[0].args[2], 'clone');
    assert.ok(h.calls.git[0].args.includes('https://x-access-token:TOK@github.com/o/r.git'));

    /* fetch 路径 + show/ls-tree 预览 */
    const h2 = mk({
      git: args => {
        if (args[0] === 'show' && args[1] === 'origin/dev:services.json') return { code: 0, out: JSON.stringify({ services: [{ id: ID_A, name: 'RA', path: '/ra' }] }) };
        if (args[0] === 'show' && args[1] === 'origin/dev:profiles.json') return { code: 0, out: JSON.stringify([{ id: ID_P, name: 'RP' }]) };
        if (args[0] === 'show' && args[1] === 'origin/dev:lsm-schema.json') return { code: 0, out: JSON.stringify({ version: 2 }) };
        if (args[0] === 'ls-tree') return { code: 0, out: 'templates/tpl-1.json\nreadme.md\n' };
        if (args[0] === 'show' && args[1] === 'origin/dev:templates/tpl-1.json') return { code: 0, out: JSON.stringify({ id: 'tpl-1', name: 'Tpl' }) };
        return { code: 0, out: '' };
      },
    });
    try {
      fs.mkdirSync(path.join(h2.tmpGit, '.git'), { recursive: true });
      h2.db.settings.configRepo = { url: 'https://github.com/o/r.git', branch: 'dev' };
      const pv = await h2.svc.configPreview();
      assert.equal(pv.ok, true);
      assert.equal(pv.schemaVersion, 2);
      assert.equal(pv.schemaNote, null);
      assert.equal(pv.services[0].op, 'add');
      assert.equal(pv.profiles[0].id, ID_P);
      assert.deepEqual(pv.templates, [{ op: 'add', id: 'tpl-1', name: 'Tpl' }]);
      assert.equal(h2.calls.git[0].args[0], 'fetch');
      assert.equal(h2.calls.git[1].args[0], 'show');
      /* 无 URL / fetch 失败 */
      h2.db.settings.configRepo.url = '';
      assert.deepEqual(await h2.svc.configPreview(), { ok: false, error: 'cf.errUrl' });
      h2.db.settings.configRepo.url = 'https://github.com/o/r.git';
      const h3 = mk({ git: () => ({ code: 1, out: '', err: 'auth failed' }) });
      try {
        fs.mkdirSync(path.join(h3.tmpGit, '.git'), { recursive: true });
        assert.deepEqual(await h3.svc.gitEnsureRemote(), { ok: false, error: 'auth failed' });
      } finally { h3.cleanup(); }
    } finally { h2.cleanup(); }
  } finally { h.cleanup(); }
});

test('cfgSvc*: 请求出口、鉴权/超时/重定向、body 上限、提案/评论/历史/回放与错误分支', async () => {
  let next = null;
  const calls = [];
  const h = mk({
    fetch: async (url, opts) => {
      calls.push({ url, opts });
      return next(url, opts);
    },
  });
  try {
    h.db.settings.configService = {};
    h.db.services = [{ id: ID_A, name: 'L', path: '/local' }];
    /* 未配置 URL */
    assert.deepEqual(await h.svc.cfgSvcTest(), { ok: false, error: 'cfgsv.errUrl' });
    assert.deepEqual(await h.svc.cfgSvcPreview(), { ok: false, error: 'cfgsv.errUrl' });
    assert.deepEqual(await h.svc.cfgSvcProposals(), { ok: false, error: 'cfgsv.errUrl' });
    assert.deepEqual(await h.svc.cfgSvcHistory(), { ok: false, error: 'cfgsv.errUrl' });
    assert.deepEqual(await h.svc.cfgSvcProposalDetail({ id: 'x' }), { ok: false, error: 'cfgsv.errUrl' });
    assert.deepEqual(await h.svc.cfgSvcComment({ id: 'x', text: 't' }), { ok: false, error: 'cfgsv.errUrl' });
    h.db.settings.configService = { url: ' https://svc.example/// ', token: 'TOK' };

    /* test：鉴权头/超时/禁止重定向 */
    next = async () => new Response(JSON.stringify({ user: 'u1', role: 'admin' }), { status: 200 });
    const tst = await h.svc.cfgSvcTest();
    assert.deepEqual(tst, { ok: true, user: 'u1', role: 'admin' });
    assert.equal(calls.at(-1).url, 'https://svc.example/api/me');
    assert.equal(calls.at(-1).opts.headers.Authorization, 'Bearer TOK');
    assert.equal(calls.at(-1).opts.redirect, 'error');

    /* HTTP 非 2xx 与 body 上限 */
    next = async () => new Response('err', { status: 500 });
    assert.deepEqual(await h.svc.cfgSvcTest(), { ok: false, error: 'HTTP 500' });
    next = async () => ({ status: 200, statusText: 'OK', headers: { get: () => String(3 * 1024 * 1024) }, body: null });
    assert.deepEqual(await h.svc.cfgSvcTest(), { ok: false, error: 'cfgsv.errLarge' });
    h.db.settings.configService.url = 'http://blocked.example';
    next = async () => { throw new Error('should not fetch'); };
    assert.deepEqual(await h.svc.cfgSvcTest(), { ok: false, error: 'cfgsv.errUrl' });
    h.db.settings.configService.url = 'https://svc.example';

    /* preview：/api/config + /api/base 归一化数组并检出冲突 */
    h.db.configBase = { services: {} };
    next = async (url) => {
      if (url.endsWith('/api/config')) return new Response(JSON.stringify({ config: { services: [{ id: ID_A, name: 'R', path: '/remote' }], schemaVersion: 2 } }), { status: 200 });
      if (url.endsWith('/api/base')) return new Response(JSON.stringify({ base: { services: [{ id: ID_A, name: 'Base', path: '/base' }] } }), { status: 200 });
      return new Response('{}', { status: 200 });
    };
    const pv = await h.svc.cfgSvcPreview();
    assert.equal(pv.ok, true);
    assert.equal(pv.source, 'svc');
    const mod = pv.services.find(x => x.op === 'modify');
    assert.ok(mod.fields.some(f => f.path === 'path'));
    assert.ok(mod.conflict.fields.includes('name'));
    /* base 拉取失败仅告警，不阻断 */
    next = async (url) => {
      if (url.endsWith('/api/config')) return new Response(JSON.stringify({ config: { services: [] } }), { status: 200 });
      return new Response('bad', { status: 502 });
    };
    const pv2 = await h.svc.cfgSvcPreview();
    assert.equal(pv2.ok, true);

    /* push：PUT + 掩码体 + 审计 + configBase 快照 */
    next = async () => new Response('{}', { status: 200 });
    const pushes = [];
    h.db.settings.configService = { url: 'https://svc.example', token: 'TOK' };
    const hPush = mk({
      fetch: async (url, opts) => { pushes.push({ url, opts }); return new Response('{}', { status: 200 }); },
      deps: { maskedDb: () => ({ services: [{ id: ID_A, name: 'M', path: '/m' }], terminals: [{ id: 't' }], profiles: [], templates: [] }) },
    });
    try {
      hPush.db.settings.configService = { url: 'https://svc.example', token: 'TOK' };
      hPush.db.services = [{ id: ID_A, name: 'M', path: '/m' }];
      assert.deepEqual(await hPush.svc.cfgsvcPushNow(), { ok: true });
      assert.equal(pushes[0].url, 'https://svc.example/api/config');
      assert.equal(pushes[0].opts.method, 'PUT');
      assert.equal(pushes[0].opts.headers.Authorization, 'Bearer TOK');
      assert.equal(pushes[0].opts.headers['Content-Type'], 'application/json');
      const body = JSON.parse(pushes[0].opts.body);
      assert.equal(body.schemaVersion, 2);
      assert.equal(body.services[0].name, 'M');
      assert.deepEqual(hPush.calls.audit.at(-1), ['cfgsvc.push', 'services=1']);
      assert.ok(hPush.db.configBase && hPush.db.configBase.services[ID_A]);
    } finally { hPush.cleanup(); }

    /* propose/proposals/decide/history 与评论/详情/回放 */
    const reqs = [];
    const h2 = mk({
      fetch: async (url, opts) => {
        reqs.push({ url, opts });
        if (url.endsWith('/api/proposal')) return new Response(JSON.stringify({ id: 7 }), { status: 201 });
        if (url.endsWith('/api/proposals')) return new Response(JSON.stringify({ proposals: [{ id: 1 }] }), { status: 200 });
        if (url.endsWith('/approve')) return new Response('{}', { status: 200 });
        if (url.endsWith('/api/history')) return new Response(JSON.stringify({ history: [{ ts: 1 }] }), { status: 200 });
        if (url.includes('/comment/2/edit')) return new Response(JSON.stringify({ ok: true, edited: true }), { status: 200 });
        if (url.endsWith('/comment/2') && opts && opts.method === 'DELETE') return new Response(JSON.stringify({ ok: true, deleted: true }), { status: 200 });
        if (url.endsWith('/comment')) return new Response(JSON.stringify({ ok: true, id: 3 }), { status: 200 });
        if (url.includes('/api/proposals/9')) return new Response(JSON.stringify({ id: 9, title: 'p' }), { status: 200 });
        if (url.includes('/api/config?at=')) return new Response(JSON.stringify({ config: { services: [{ id: ID_A, name: 'R', path: '/r' }] } }), { status: 200 });
        if (url.endsWith('/api/base')) return new Response(JSON.stringify({ base: { services: [{ id: ID_A, name: 'L', path: '/l' }] } }), { status: 200 });
        return new Response('{}', { status: 200 });
      },
    });
    try {
      h2.db.settings.configService = { url: 'https://svc.example', token: 'T' };
      h2.db.services = [{ id: ID_A, name: 'L', path: '/l' }];
      const pr = await h2.svc.cfgSvcPropose({ tags: ' a, b ,,c ', junk: 1 });
      assert.deepEqual(pr, { ok: true, id: 7 });
      assert.deepEqual(h2.calls.audit.at(-1), ['cfgsvc.propose', '#7']);
      assert.deepEqual(JSON.parse(reqs.at(-1).opts.body).tags, ['a', 'b', 'c']);
      assert.equal(reqs.at(-1).opts.method, 'POST');
      assert.deepEqual(await h2.svc.cfgSvcProposals(), { ok: true, proposals: [{ id: 1 }] });
      assert.deepEqual(await h2.svc.cfgSvcDecide({ id: 7, approve: true }), { ok: true });
      assert.equal(reqs.at(-1).url, 'https://svc.example/api/proposals/7/approve');
      assert.deepEqual(h2.calls.audit.at(-1), ['cfgsvc.decide', '#7 approve']);
      assert.deepEqual(await h2.svc.cfgSvcHistory(), { ok: true, history: [{ ts: 1 }] });
      assert.deepEqual(await h2.svc.cfgSvcProposalDetail({ id: 9 }), { ok: true, proposal: { id: 9, title: 'p' } });
      assert.deepEqual(await h2.svc.cfgSvcProposalDetail({}), { ok: false, error: 'cfgsv.errUrl' });
      assert.deepEqual(await h2.svc.cfgSvcComment({ id: 9, text: 'x'.repeat(600), replyTo: '4' }), { ok: true, id: 3 });
      const cbody = JSON.parse(reqs.at(-1).opts.body);
      assert.equal(cbody.text.length, 500);
      assert.equal(cbody.replyTo, 4);
      assert.equal(reqs.at(-1).opts.headers['Content-Type'], 'application/json');
      assert.equal(reqs.at(-1).opts.headers.Authorization, 'Bearer T');
      assert.deepEqual(await h2.svc.cfgSvcCommentEdit({ id: 9, idx: '2', text: 'e' }), { ok: true, edited: true });
      assert.ok(reqs.at(-1).url.endsWith('/api/proposals/9/comment/2/edit'));
      assert.deepEqual(await h2.svc.cfgSvcCommentDelete({ id: 9, idx: '2' }), { ok: true, deleted: true });
      assert.equal(reqs.at(-1).opts.method, 'DELETE');
      const pull = await h2.svc.cfgSvcPullAt({ ts: '2026-01-01T00:00:00Z' });
      assert.equal(pull.ok, true);
      assert.equal(pull.source, 'svc');
      assert.equal(pull.services.length, 1);
      assert.ok(reqs.some(r => r.url.includes('/api/config?at=2026-01-01T00%3A00%3A00Z')));
      assert.deepEqual(await h2.svc.cfgSvcPullAt({}), { ok: false, error: 'cfgsv.errUrl' });
      /* 异常传播 */
      const h3 = mk({ fetch: async () => { throw new Error('net down'); } });
      try {
        h3.db.settings.configService = { url: 'https://svc.example' };
        assert.deepEqual(await h3.svc.cfgSvcTest(), { ok: false, error: 'net down' });
        assert.deepEqual(await h3.svc.cfgSvcProposals(), { ok: false, error: 'net down' });
        assert.deepEqual(await h3.svc.cfgSvcDecide({ id: 1 }), { ok: false, error: 'net down' });
        assert.deepEqual(await h3.svc.cfgSvcHistory(), { ok: false, error: 'net down' });
        assert.deepEqual(await h3.svc.cfgSvcProposalDetail({ id: 1 }), { ok: false, error: 'net down' });
        assert.deepEqual(await h3.svc.cfgSvcComment({ id: 1 }), { ok: false, error: 'net down' });
        assert.deepEqual(await h3.svc.cfgSvcCommentEdit({ id: 1 }), { ok: false, error: 'net down' });
        assert.deepEqual(await h3.svc.cfgSvcCommentDelete({ id: 1 }), { ok: false, error: 'net down' });
        assert.deepEqual(await h3.svc.cfgSvcPullAt({ ts: 1 }), { ok: false, error: 'net down' });
        assert.deepEqual(await h3.svc.cfgsvcPushNow(), { ok: false, error: 'net down' });
      } finally { h3.cleanup(); }
    } finally { h2.cleanup(); }
  } finally { h.cleanup(); }
});

test('configApplySet: add/modify/remove、本地侧覆盖、id 规整、阻断项、模板与环回滚', async () => {
  const h = mk();
  try {
    fs.mkdirSync(path.join(h.tmpGit, '.git'), { recursive: true });
    h.db.services = [{ id: ID_A, name: 'A', path: '/a' }];
    h.db.profiles = [{ id: ID_P, name: 'P', serviceIds: [] }];
    h.db.templates = [{ id: 't1', name: 'T1' }];
    const newSvcId = 'aaaaaaaa-3333-4333-8333-333333333333';
    const badId = 'bad id!';
    const blockedId = 'aaaaaaaa-4444-4444-8444-444444444444';
    const newProfId = 'bbbbbbbb-2222-4222-8222-222222222222';
    const preview = {
      remote: {
        services: [
          { id: ID_A, name: 'A-remote', path: '/a2' },
          { id: newSvcId, name: 'C', path: '/c' },
          { id: badId, name: 'Bad', path: '/bad' },
          { id: blockedId, path: '/blocked' },
        ],
        profiles: [{ id: ID_P, name: 'P-remote', serviceIds: [] }, { id: newProfId, name: 'P2', serviceIds: [] }],
        templates: [{ id: 'bad-tpl', name: 'T2' }],
      },
      services: [
        { op: 'modify', id: ID_A }, { op: 'add', id: newSvcId }, { op: 'add', id: badId }, { op: 'add', id: blockedId },
      ],
      profiles: [{ op: 'modify', id: ID_P }, { op: 'add', id: newProfId }],
      templates: [{ op: 'add', id: 'bad-tpl' }],
    };
    const r = await h.svc.configApplySet({ source: 'git', preview, resolutions: { [ID_A]: { name: 'local' }, [ID_P]: { name: 'local' } } });
    assert.equal(r.ok, true);
    assert.equal(r.counts.services, 3);
    assert.equal(r.counts.profiles, 2);
    assert.equal(r.counts.templates, 1);
    assert.deepEqual(r.skipped, [blockedId]);
    const a = h.db.services.find(s => s.id === ID_A);
    assert.equal(a.path, '/a2');
    assert.equal(a.name, 'A');
    assert.ok(h.db.services.some(s => s.id === newSvcId && s.name === 'C'));
    assert.ok(h.db.services.some(s => s.name === 'Bad' && /^aaaaaaaa-0000-4000-8000-/.test(s.id)));
    assert.ok(!h.db.services.some(s => s.id === blockedId));
    assert.equal(h.db.profiles.find(p => p.id === ID_P).name, 'P');
    assert.equal(h.db.profiles.find(p => p.id === ID_P).serviceIds.length, 0);
    assert.ok(h.db.profiles.some(p => p.id === newProfId && p.name === 'P2'));
    const tpl = h.db.templates.find(t => t.name === 'T2');
    assert.ok(tpl && /^aaaaaaaa-0000-4000-8000-/.test(tpl.id));
    assert.equal(h.db.settings.configSchemaVersion, 2);
    assert.ok(fs.existsSync(h.tmpRollback));
    const snap = JSON.parse(fs.readFileSync(h.tmpRollback, 'utf8'));
    assert.equal(snap.services.added.length, 2);
    assert.ok(snap.services.modified[ID_A]);
    assert.equal(snap.profiles.added.length, 1);
    assert.deepEqual(snap.templates.added, ['bad-tpl']);
    assert.deepEqual(h.calls.audit.at(-1), ['config.apply', 'svc=3']);
    assert.ok(h.calls.git.some(g => g.args[0] === 'fetch' && g.args[2] === 'main'));
    assert.ok(h.calls.git.some(g => g.args[0] === 'reset' && g.args[2] === 'origin/main'));
    assert.ok(h.db.configBase && h.db.configBase.services[newSvcId]);

    /* selected 过滤：只应用选中的 s:ID_A */
    const hSel = mk();
    try {
      hSel.db.services = [{ id: ID_A, name: 'A', path: '/a' }, { id: ID_B, name: 'B', path: '/b' }];
      const pv = { remote: { services: [{ id: ID_A, name: 'A2', path: '/a' }], profiles: [], templates: [] },
        services: [{ op: 'modify', id: ID_A }, { op: 'remove', id: ID_B }], profiles: [], templates: [] };
      const rs = await hSel.svc.configApplySet({ source: 'svc', preview: pv, selected: ['s:' + ID_A] });
      assert.equal(rs.ok, true);
      assert.equal(hSel.db.services.find(s => s.id === ID_A).name, 'A2');
      assert.ok(hSel.db.services.some(s => s.id === ID_B));
    } finally { hSel.cleanup(); }

    /* 环回滚：服务恢复、不落盘/不写回滚文件 */
    const hCyc = mk({ deps: { hasCycle: () => true } });
    try {
      fs.mkdirSync(path.join(hCyc.tmpGit, '.git'), { recursive: true });
      hCyc.db.services = [{ id: ID_A, name: 'A', path: '/a' }];
      hCyc.db.profiles = [];
      hCyc.db.templates = [];
      const pv = { remote: { services: [{ id: ID_A, name: 'A2', path: '/a2' }, { id: ID_B, name: 'B', path: '/b' }], profiles: [], templates: [] },
        services: [{ op: 'modify', id: ID_A }, { op: 'add', id: ID_B }, { op: 'remove', id: 'no-such' }], profiles: [], templates: [] };
      const rc = await hCyc.svc.configApplySet({ source: 'svc', preview: pv });
      assert.deepEqual(rc, { ok: false, error: 'err.cycle' });
      assert.deepEqual(hCyc.db.services, [{ id: ID_A, name: 'A', path: '/a' }]);
      assert.equal(hCyc.saves(), 0);
      assert.equal(fs.existsSync(hCyc.tmpRollback), false);
    } finally { hCyc.cleanup(); }
  } finally { h.cleanup(); }
});

test('configRollback: 按快照恢复服务/方案/模板并删除快照，缺失返回错误', async () => {
  const h = mk();
  try {
    assert.deepEqual(await h.svc.configRollback(), { ok: false, error: 'cf.noRollback' });
    const snap = {
      services: { added: ['add1'], modified: { [ID_A]: { id: ID_A, name: 'Orig', path: '/orig' } }, removed: [{ id: 'rem1', name: 'Rem' }] },
      profiles: { added: ['padd'], modified: { [ID_P]: { id: ID_P, name: 'POrig' } }, removed: [{ id: 'prem', name: 'PRem' }] },
      templates: { added: ['tadd'] },
    };
    fs.writeFileSync(h.tmpRollback, JSON.stringify(snap));
    h.db.services = [{ id: ID_A, name: 'New', path: '/new' }, { id: 'add1', name: 'Add' }];
    h.db.profiles = [{ id: ID_P, name: 'PNew' }, { id: 'padd', name: 'PAdd' }];
    h.db.templates = [{ id: 'tadd' }, { id: 'tkeep' }];
    const r = await h.svc.configRollback();
    assert.deepEqual(r, { ok: true });
    assert.deepEqual(h.db.services.find(s => s.id === ID_A), { id: ID_A, name: 'Orig', path: '/orig' });
    assert.ok(!h.db.services.some(s => s.id === 'add1'));
    assert.ok(h.db.services.some(s => s.id === 'rem1'));
    assert.equal(h.db.profiles.find(p => p.id === ID_P).name, 'POrig');
    assert.ok(!h.db.profiles.some(p => p.id === 'padd'));
    assert.ok(h.db.profiles.some(p => p.id === 'prem'));
    assert.deepEqual(h.db.templates, [{ id: 'tkeep' }]);
    assert.equal(fs.existsSync(h.tmpRollback), false);
    assert.deepEqual(h.calls.saves.at(-1), [true]);
    assert.deepEqual(h.calls.audit.at(-1), ['config.rollback', '']);
  } finally { h.cleanup(); }
});

test('configPushNow/configPrList: 落盘摘要与模板、提交/推送/PR、upToDate 与错误分支', async () => {
  const h = mk({
    which: exe => (exe === 'gh' ? 'gh' : null),
    runCaptureOut: 'https://github.com/o/r/pull/9\n',
    git: args => {
      if (args[0] === 'commit') return { code: 0, out: '[main abc] sync', err: '' };
      return { code: 0, out: '', err: '' };
    },
  });
  try {
    fs.mkdirSync(path.join(h.tmpGit, '.git'), { recursive: true });
    fs.mkdirSync(path.join(h.tmpGit, 'templates'), { recursive: true });
    fs.writeFileSync(path.join(h.tmpGit, 'templates', 'old.json'), '{}');
    fs.writeFileSync(path.join(h.tmpGit, 'services.json'), JSON.stringify({ services: [{ id: 'old1', name: 'Old' }] }));
    h.db.services = [{ id: ID_A, name: 'S1', path: '/s1' }];
    h.db.profiles = [{ id: ID_P, name: 'P' }];
    h.db.templates = [{ id: 'bad id!', name: 'T' }];
    const r = await h.svc.configPushNow(true);
    assert.equal(r.ok, true);
    assert.equal(r.prUrl, 'https://github.com/o/r/pull/9');
    assert.match(r.branch, /^lsm-sync-\d{12}$/);
    const services = JSON.parse(fs.readFileSync(path.join(h.tmpGit, 'services.json'), 'utf8'));
    assert.equal(services.services[0].name, 'S1');
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(h.tmpGit, 'profiles.json'), 'utf8')), [{ id: ID_P, name: 'P' }]);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(h.tmpGit, 'lsm-schema.json'), 'utf8')), { version: 2 });
    const sum = fs.readFileSync(path.join(h.tmpGit, 'lsm-change-summary.md'), 'utf8');
    assert.ok(sum.includes('| 新增 | 1：S1 |'));
    assert.ok(sum.includes('| 删除 | 1：Old |'));
    assert.ok(sum.includes('| 方案 | 1 |'));
    assert.ok(sum.includes('| 模板 | 1 |'));
    assert.equal(fs.existsSync(path.join(h.tmpGit, 'templates', 'old.json')), false);
    const tplFiles = fs.readdirSync(path.join(h.tmpGit, 'templates'));
    assert.equal(tplFiles.length, 1);
    assert.match(tplFiles[0], /^tpl-aaaaaaaa-0000-4000-8000-\d{12}\.json$/);
    assert.equal(h.calls.git.some(g => g.args[0] === 'push' && g.args[2] === 'HEAD:' + r.branch), true);
    assert.equal(h.calls.runCapture.length, 1);
    assert.ok(h.calls.runCapture[0].args.includes('pr'));
    assert.deepEqual(h.calls.audit.at(-1), ['config.push', `${r.branch} +PR`]);
    assert.ok(h.db.configBase && h.db.configBase.services[ID_A]);

    /* 无 gh：PR 比较链接回退 */
    const h2 = mk({
      which: () => null,
      git: args => (args[0] === 'commit' ? { code: 0, out: '', err: '' } : { code: 0, out: '', err: '' }),
    });
    try {
      fs.mkdirSync(path.join(h2.tmpGit, '.git'), { recursive: true });
      h2.db.services = [];
      const r2 = await h2.svc.configPushNow(true);
      assert.equal(r2.ok, true);
      assert.match(r2.prUrl, /^https:\/\/github\.com\/o\/r\/compare\/main\.\.\.lsm-sync-\d{12}$/);
    } finally { h2.cleanup(); }

    /* upToDate 与失败分支 */
    const h3 = mk({ git: args => (args[0] === 'commit' ? { code: 1, out: '', err: 'nothing to commit, working tree clean' } : (args[0] === 'add' ? { code: 1, out: '', err: 'add boom' } : { code: 0, out: '', err: '' })) });
    try {
      fs.mkdirSync(path.join(h3.tmpGit, '.git'), { recursive: true });
      assert.deepEqual(await h3.svc.configPushNow(false), { ok: false, error: 'sy.err:{"msg":"add boom"}' });
      const h4 = mk({ git: args => (args[0] === 'commit' ? { code: 1, out: '', err: 'nothing to commit' } : { code: 0, out: '', err: '' }) });
      try {
        fs.mkdirSync(path.join(h4.tmpGit, '.git'), { recursive: true });
        assert.deepEqual(await h4.svc.configPushNow(false), { ok: true, upToDate: true });
        const h5 = mk({ git: args => (args[0] === 'push' ? { code: 1, out: '', err: 'push boom' } : { code: 0, out: '', err: '' }) });
        try {
          fs.mkdirSync(path.join(h5.tmpGit, '.git'), { recursive: true });
          assert.deepEqual(await h5.svc.configPushNow(false), { ok: false, error: 'sy.err:{"msg":"push boom"}' });
          h5.db.settings.configRepo.url = '';
          assert.deepEqual(await h5.svc.configPushNow(false), { ok: false, error: 'cf.errUrl' });
        } finally { h5.cleanup(); }
      } finally { h4.cleanup(); }
      const hNoGit = mk();
      try {
        assert.deepEqual(await hNoGit.svc.configPushNow(false), { ok: false, error: 'cf.needClone' });
        assert.deepEqual(await hNoGit.svc.configPrList(), { ok: false, error: 'cf.needClone' });
        hNoGit.db.settings.configRepo.url = '';
        assert.deepEqual(await hNoGit.svc.configPushNow(false), { ok: false, error: 'cf.errUrl' });
      } finally { hNoGit.cleanup(); }
    } finally { h3.cleanup(); }

    /* prlist：无 gh / 成功 / 解析失败 */
    const hPr = mk({ which: () => 'gh', runCaptureOut: JSON.stringify([{ number: 9, url: 'https://github.com/o/r/pull/9' }]) });
    try {
      fs.mkdirSync(path.join(hPr.tmpGit, '.git'), { recursive: true });
      assert.deepEqual(await hPr.svc.configPrList(), { ok: true, prs: [{ number: 9, url: 'https://github.com/o/r/pull/9' }] });
    } finally { hPr.cleanup(); }
    const hBad = mk({ which: () => 'gh', runCaptureOut: 'not json' });
    try {
      fs.mkdirSync(path.join(hBad.tmpGit, '.git'), { recursive: true });
      assert.deepEqual(await hBad.svc.configPrList(), { ok: false, error: 'gh parse' });
      hBad.calls.runCapture.length = 0;
      const hNoGh = mk({ which: () => null });
      try {
        fs.mkdirSync(path.join(hNoGh.tmpGit, '.git'), { recursive: true });
        assert.deepEqual(await hNoGh.svc.configPrList(), { ok: false, gh: false });
      } finally { hNoGh.cleanup(); }
    } finally { hBad.cleanup(); }
  } finally { h.cleanup(); }
});
