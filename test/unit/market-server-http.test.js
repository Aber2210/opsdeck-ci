/** [N74] market-server /publish 子进程集成：保留键名称必须 400 拒绝，合法插件可发布（RI-8） */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const fs = require('fs');
const os = require('os');
const net = require('net');
const crypto = require('crypto');
const cp = require('child_process');

const ROOT = path.join(__dirname, '..', '..');

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.on('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const p = s.address().port;
      s.close(() => resolve(p));
    });
  });
}

function waitListening(child) {
  return new Promise((resolve, reject) => {
    let out = '';
    const timer = setTimeout(() => reject(new Error('market-server 启动超时：' + out.slice(-300))), 8000);
    const onData = d => {
      out += String(d);
      if (out.includes('[market-server] http://localhost:')) { cleanup(); resolve(); }
    };
    const onErr = d => { out += String(d); };
    const onExit = code => { cleanup(); reject(new Error(`market-server 提前退出 code=${code}：${out.slice(-300)}`)); };
    const cleanup = () => { clearTimeout(timer); child.stdout.off('data', onData); child.stderr.off('data', onErr); child.off('exit', onExit); };
    child.stdout.on('data', onData);
    child.stderr.on('data', onErr);
    child.on('exit', onExit);
  });
}

test('market-server /publish: 拒绝保留键属性名并允许合法插件页面查询', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-market-http-'));
  const port = await freePort();
  const token = 'test-token-n74';
  const child = cp.spawn(process.execPath, [path.join(ROOT, 'scripts', 'market-server.js')], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(port), ROOT: tmp, MARKET_TOKEN: token },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const base = `http://127.0.0.1:${port}`;
  const payload = Buffer.from('market-plugin-payload');
  const sha = crypto.createHash('sha256').update(payload).digest('hex');
  const publish = manifest => fetch(base + '/publish', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token, manifest, distBase64: payload.toString('base64') }),
    signal: AbortSignal.timeout(8000),
  });
  try {
    await waitListening(child);
    for (const bad of ['__proto__', 'constructor', 'prototype']) {
      const r = await publish({ name: bad, version: '1.0.0', description: 'x', main: 'index.js', dist: { sha256: sha } });
      assert.equal(r.status, 400, `保留键 ${bad} 应拒绝`);
      assert.equal((await r.json()).ok, false);
    }
    const list0 = await (await fetch(base + '/plugins', { signal: AbortSignal.timeout(8000) })).json();
    assert.deepEqual(Object.keys(list0.plugins), []);
    const ok = await publish({ name: 'good-plugin', version: '1.0.0', description: 'ok', main: 'index.js', dist: { sha256: sha } });
    assert.equal(ok.status, 200);
    const okBody = await ok.json();
    assert.equal(okBody.ok, true);
    assert.match(okBody.manifestUrl, /\/store\/good-plugin\/1\.0\.0\/lsm-plugin\.json$/);
    const list1 = await (await fetch(base + '/plugins', { signal: AbortSignal.timeout(8000) })).json();
    assert.deepEqual(Object.keys(list1.plugins), ['good-plugin']);
    assert.equal(list1.plugins['good-plugin'].versions.length, 1);
    assert.equal(list1.plugins['good-plugin'].title, 'ok');
  } finally {
    child.kill();
    await new Promise(r => { if (child.exitCode !== null) return r(); child.once('exit', r); setTimeout(() => { try { child.kill(); } catch {} r(); }, 1500); });
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
