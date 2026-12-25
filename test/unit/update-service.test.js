/** [N47] 自动更新领域服务单测：scripts/update-service.js */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createUpdateService } = require('../../scripts/update-service.js');
const { Response } = globalThis;

function mk(overrides = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-update-'));
  const dlDir = path.join(tmp, 'dl');
  fs.mkdirSync(dlDir, { recursive: true });
  const pkgPath = path.join(tmp, 'package.json');
  fs.writeFileSync(pkgPath, JSON.stringify(overrides.pkg || { build: { publish: [{ provider: 'github', owner: 'o', repo: 'r' }] } }));
  const db = { settings: { update: { ghToken: 'TOK' } } };
  const calls = { fetches: [], audits: [], quit: 0, check: 0, loginItems: null };
  const app = { getVersion: () => overrides.version || '1.2.3' };
  const autoUpdater = overrides.autoUpdater === undefined
    ? { checkForUpdates: async () => ({ updateInfo: { version: '2.0.0' } }), quitAndInstall: () => { calls.quit++; } }
    : overrides.autoUpdater;
  const svc = createUpdateService({
    getDb: () => db, t: (k, p) => (p ? `${k}:${JSON.stringify(p)}` : k), app, autoUpdater,
    auditLog: (...a) => calls.audits.push(a),
    resolveEnvValue: v => v,
    packageJsonPath: pkgPath,
    downloadsDir: () => dlDir,
    fetchFn: async (url, opts) => {
      calls.fetches.push({ url, opts });
      if (overrides.fetch) return overrides.fetch(url, opts);
      throw new Error('no fetch stub');
    },
  });
  return {
    svc, db, tmp, dlDir, calls,
    cleanup: () => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {} },
  };
}

test('publishTarget/ghHeaders: package.json 发布配置解析与请求头', () => {
  const h = mk();
  try {
    assert.deepEqual(h.svc.publishTarget(), { provider: 'github', owner: 'o', repo: 'r' });
    assert.deepEqual(h.svc.ghHeaders('T'), { 'User-Agent': 'OpsDeck', Accept: 'application/vnd.github+json', Authorization: 'Bearer T' });
    assert.deepEqual(h.svc.ghHeaders(''), { 'User-Agent': 'OpsDeck', Accept: 'application/vnd.github+json' });
    const hEmpty = mk({ pkg: { name: 'x' } });
    try {
      assert.deepEqual(hEmpty.svc.publishTarget(), { provider: '', owner: '', repo: '' });
    } finally { hEmpty.cleanup(); }
  } finally { h.cleanup(); }
});

test('updateGhCheck: 版本比较、404/401/403/500 与无配置/异常分支', async () => {
  let next;
  const h = mk({ fetch: async () => next() });
  try {
    next = () => new Response(JSON.stringify({ tag_name: 'v1.2.4', html_url: 'https://gh/rel', body: 'n'.repeat(800) }), { status: 200 });
    let r = await h.svc.updateGhCheck();
    assert.deepEqual(r, { ok: true, latest: '1.2.4', current: '1.2.3', newer: true, url: 'https://gh/rel', notes: 'n'.repeat(600) });
    assert.equal(h.calls.fetches[0].url, 'https://api.github.com/repos/o/r/releases/latest');
    assert.equal(h.calls.fetches[0].opts.headers.Authorization, 'Bearer TOK');
    assert.equal(h.calls.fetches[0].opts.headers.Accept, 'application/vnd.github+json');

    next = () => new Response(JSON.stringify({ tag_name: 'v1.3.0' }), { status: 200 });
    assert.equal((await h.svc.updateGhCheck()).newer, true);
    next = () => new Response(JSON.stringify({ tag_name: 'v1.2.3' }), { status: 200 });
    assert.equal((await h.svc.updateGhCheck()).newer, false);
    next = () => new Response(JSON.stringify({ tag_name: 'v1.2.2' }), { status: 200 });
    assert.equal((await h.svc.updateGhCheck()).newer, false);

    next = () => new Response('{}', { status: 404 });
    assert.deepEqual(await h.svc.updateGhCheck(), { ok: true, latest: null, current: '1.2.3', newer: false, none: true });
    next = () => new Response('{}', { status: 401 });
    assert.deepEqual(await h.svc.updateGhCheck(), { ok: false, error: 'HTTP 401（检查 PAT 权限/有效期）' });
    next = () => new Response('{}', { status: 403 });
    assert.deepEqual(await h.svc.updateGhCheck(), { ok: false, error: 'HTTP 403（检查 PAT 权限/有效期）' });
    next = () => new Response('{}', { status: 500 });
    assert.deepEqual(await h.svc.updateGhCheck(), { ok: false, error: 'HTTP 500' });
    next = () => { throw new Error('down'); };
    assert.deepEqual(await h.svc.updateGhCheck(), { ok: false, error: 'down' });

    /* 无 token 不带 Authorization；无 publish 配置直接报错不请求 */
    h.db.settings.update = {};
    next = () => new Response(JSON.stringify({ tag_name: 'v9.0.0' }), { status: 200 });
    await h.svc.updateGhCheck();
    assert.equal('Authorization' in h.calls.fetches.at(-1).opts.headers, false);
    const hNoCfg = mk({ pkg: {} });
    try {
      let called = false;
      assert.deepEqual(await hNoCfg.svc.updateGhCheck(), { ok: false, error: 'st.upErrNoCfg' });
      assert.equal(called, false);
    } finally { hNoCfg.cleanup(); }
  } finally { h.cleanup(); }
});

test('updateGhDownload: 资产选择、流式落盘、审计与错误分支', async () => {
  let responses;
  const h = mk({ fetch: async (url, opts) => responses(url, opts) });
  try {
    responses = url => {
      if (url.includes('/releases/latest')) return new Response(JSON.stringify({ assets: [{ name: 'OpsDeck-Setup.exe', url: 'https://x/exe' }, { name: 'OpsDeck-1.0.0-win.zip', url: 'https://dl/zip', size: 7 }] }), { status: 200 });
      if (url === 'https://dl/zip') return new Response('ZIPDATA', { status: 200 });
      return new Response('no', { status: 404 });
    };
    const r = await h.svc.updateGhDownload();
    assert.deepEqual(r, { ok: true, path: path.join(h.dlDir, 'OpsDeck-1.0.0-win.zip'), name: 'OpsDeck-1.0.0-win.zip', size: 7 });
    assert.equal(fs.readFileSync(path.join(h.dlDir, 'OpsDeck-1.0.0-win.zip'), 'utf8'), 'ZIPDATA');
    assert.deepEqual(h.calls.audits.at(-1), ['update.download', 'OpsDeck-1.0.0-win.zip']);
    const dlCall = h.calls.fetches.at(-1);
    assert.equal(dlCall.opts.headers.Authorization, 'Bearer TOK');
    assert.equal(dlCall.opts.headers.Accept, 'application/octet-stream');

    /* portable 命名匹配 */
    responses = url => {
      if (url.includes('/releases/latest')) return new Response(JSON.stringify({ assets: [{ name: 'OpsDeck-portable.zip', url: 'https://dl/p' }] }), { status: 200 });
      return new Response('P', { status: 200 });
    };
    assert.equal((await h.svc.updateGhDownload()).name, 'OpsDeck-portable.zip');

    responses = () => new Response(JSON.stringify({ assets: [{ name: 'a.exe' }] }), { status: 200 });
    assert.deepEqual(await h.svc.updateGhDownload(), { ok: false, error: 'st.upErrNoAsset' });

    responses = () => new Response('{}', { status: 404 });
    assert.deepEqual(await h.svc.updateGhDownload(), { ok: false, error: 'HTTP 404' });

    responses = url => {
      if (url.includes('/releases/latest')) return new Response(JSON.stringify({ assets: [{ name: 'a-win.zip', url: 'https://dl/a' }] }), { status: 200 });
      return new Response('no', { status: 502 });
    };
    assert.deepEqual(await h.svc.updateGhDownload(), { ok: false, error: 'HTTP 502' });

    responses = () => { throw new Error('net'); };
    assert.deepEqual(await h.svc.updateGhDownload(), { ok: false, error: 'net' });
  } finally { h.cleanup(); }
});

test('updateCheck/updateInstall: electron-updater 可用与 devOnly', async () => {
  const h = mk();
  try {
    assert.deepEqual(await h.svc.updateCheck(), { ok: true, current: '1.2.3', version: '2.0.0', hasUpdate: true });
    assert.deepEqual(h.svc.updateInstall(), { ok: true });
    assert.equal(h.calls.quit, 1);
  } finally { h.cleanup(); }
  const same = mk({ autoUpdater: { checkForUpdates: async () => ({ updateInfo: { version: '1.2.3' } }), quitAndInstall: () => {} } });
  try {
    assert.deepEqual(await same.svc.updateCheck(), { ok: true, current: '1.2.3', version: '1.2.3', hasUpdate: false });
  } finally { same.cleanup(); }
  const fail = mk({ autoUpdater: { checkForUpdates: async () => { throw new Error('boom'); }, quitAndInstall: () => {} } });
  try {
    assert.deepEqual(await fail.svc.updateCheck(), { ok: false, error: 'boom' });
  } finally { fail.cleanup(); }
  const none = mk({ autoUpdater: null });
  try {
    assert.deepEqual(await none.svc.updateCheck(), { ok: false, devOnly: true });
    assert.deepEqual(none.svc.updateInstall(), { ok: false });
  } finally { none.cleanup(); }
});
