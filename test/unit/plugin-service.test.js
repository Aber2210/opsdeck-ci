/** [N37] 插件运行时领域服务单测：scripts/plugin-service.js */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { EventEmitter } = require('events');
const { createPluginService } = require('../../scripts/plugin-service.js');

function mk(overrides = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-pluginsvc-'));
  const db = { pluginPins: {} };
  let saves = 0;
  const verifyCalls = [];
  const svc = createPluginService(Object.assign({
    getDb: () => db,
    saveDb: () => { saves++; },
    pluginsDir: () => tmp,
    verifyPluginDir: opts => {
      verifyCalls.push(opts);
      if (opts.manifest && opts.manifest.name === 'gd') opts.persistPin({ files: [{ path: 'index.js', sha256: 'abc' }] });
      return { status: 'ok', signed: !!(opts.manifest && opts.manifest.name === 'gd') };
    },
  }, overrides));
  return { svc, tmp, db, verifyCalls, saves: () => saves, cleanup: () => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {} } };
}

test('scanPlugins/refreshPlugins/getPlugins: 清单扫描、TOFU 钉扎、篡改检测、perms 过滤', () => {
  const h = mk();
  try {
    fs.writeFileSync(path.join(h.tmp, 'alpha.js'), 'A', 'utf8');
    fs.writeFileSync(path.join(h.tmp, 'readme.txt'), 'skip', 'utf8');
    fs.mkdirSync(path.join(h.tmp, 'badjson'));
    fs.writeFileSync(path.join(h.tmp, 'badjson', 'manifest.json'), '{not json', 'utf8');
    fs.mkdirSync(path.join(h.tmp, 'gooddir'));
    fs.writeFileSync(path.join(h.tmp, 'gooddir', 'index.js'), 'X', 'utf8');
    fs.writeFileSync(path.join(h.tmp, 'gooddir', 'manifest.json'), JSON.stringify({
      name: 'gd', permissions: ['net', 'evil', 'ctx:env'], probeCmd: 'echo ok', main: 'index.js',
    }), 'utf8');
    assert.deepEqual(h.svc.getPlugins(), []);
    const list = h.svc.refreshPlugins();
    assert.equal(h.svc.getPlugins(), list);
    assert.equal(list.length, 3);
    const byName = Object.fromEntries(list.map(x => [x.name, x]));
    assert.deepEqual(byName.alpha, { name: 'alpha', file: 'alpha.js', status: 'ok', probeCmd: null, signed: false });
    assert.deepEqual(byName.badjson, { name: 'badjson', file: 'badjson', status: 'error' });
    assert.deepEqual(byName.gd, { name: 'gd', file: 'gooddir', status: 'ok', probeCmd: 'echo ok', signed: true, perms: ['net', 'ctx:env'] });
    /* 无 pin 的 .js 插件 TOFU 落 pin 并 saveDb */
    const hashA = crypto.createHash('sha256').update('A').digest('hex');
    assert.deepEqual(h.db.pluginPins.alpha, { hash: hashA, pub: null });
    assert.deepEqual(h.db.pluginPins.gd, { files: [{ path: 'index.js', sha256: 'abc' }] });
    assert.ok(h.saves() >= 2);
    assert.equal(h.verifyCalls.length, 1);
    assert.equal(h.verifyCalls[0].manifest.name, 'gd');
    assert.equal(h.verifyCalls[0].pin, undefined);
    assert.ok(h.verifyCalls[0].dirAbs.endsWith('gooddir'));
    /* 篡改：pin.hash 不符 → tampered */
    fs.writeFileSync(path.join(h.tmp, 'alpha.js'), 'B', 'utf8');
    assert.equal(h.svc.scanPlugins().find(x => x.name === 'alpha').status, 'tampered');
    /* 还原并通过 pin.pub 判定已签名 */
    fs.writeFileSync(path.join(h.tmp, 'alpha.js'), 'A', 'utf8');
    h.db.pluginPins.alpha.pub = 'pubkey';
    assert.equal(h.svc.scanPlugins().find(x => x.name === 'alpha').signed, true);
    /* sha256File 容错与 PLUGIN_PERMS */
    assert.equal(h.svc.sha256File(path.join(h.tmp, 'alpha.js')), hashA);
    assert.equal(h.svc.sha256File(path.join(h.tmp, 'nope.js')), null);
    assert.deepEqual(h.svc.PLUGIN_PERMS, ['ctx:env', 'net', 'fs:logs']);
  } finally {
    h.cleanup();
  }
});

test('PluginSandbox: 宿主启动参数、只加载 ok 插件、请求/响应、perms 透传、退出兜底与 kill', async () => {
  const spawns = [], children = [];
  class FakeChild extends EventEmitter {
    constructor() {
      super();
      this.stdout = new EventEmitter();
      this.stdin = { writes: [], write(s) { this.writes.push(s); } };
      this.killed = false;
    }
    kill() { this.killed = true; this.emit('exit', 0); }
  }
  const h = mk({
    spawnFn: (exe, args, opts) => { const c = new FakeChild(); spawns.push({ exe, args, opts }); children.push(c); return c; },
  });
  try {
    fs.writeFileSync(path.join(h.tmp, 'alpha.js'), 'A', 'utf8');
    fs.mkdirSync(path.join(h.tmp, 'gooddir'));
    fs.writeFileSync(path.join(h.tmp, 'gooddir', 'manifest.json'), JSON.stringify({ name: 'gd', permissions: ['net', 'ctx:env'] }), 'utf8');
    h.svc.refreshPlugins();
    const sb = h.svc.pluginSandbox;
    /* 首次 call 启动宿主 */
    const p1 = sb.call('alpha', { id: 's1' });
    assert.equal(spawns.length, 1);
    const sp = spawns[0];
    const scriptsDir = path.resolve(__dirname, '..', '..', 'scripts');
    const hostIdx = sp.args.indexOf(path.join(scriptsDir, 'plugin-host.js'));
    assert.equal(sp.exe, process.execPath);
    assert.equal(sp.args[0], '--permission');
    assert.ok(sp.args.includes('--allow-fs-read=' + scriptsDir));
    assert.ok(sp.args.includes('--allow-fs-read=' + h.tmp));
    assert.ok(hostIdx > 2);
    assert.equal(sp.args[hostIdx + 1], h.tmp);
    assert.deepEqual(JSON.parse(sp.args[hostIdx + 2]).sort(), ['alpha', 'gd']);
    assert.equal(sp.opts.env.ELECTRON_RUN_AS_NODE, '1');
    assert.equal(sp.opts.env.NODE_OPTIONS, undefined);
    assert.deepEqual(sp.opts.stdio, ['pipe', 'pipe', 'inherit']);
    const c1 = children[0];
    assert.deepEqual(JSON.parse(c1.stdin.writes[0]), { id: 'p1', plugin: 'alpha', args: { id: 's1' }, perms: [] });
    /* 分片行缓冲 + 无效 JSON 行忽略 */
    c1.stdout.emit('data', Buffer.from('\nnot-json\n{"id":"p1","ok":'));
    c1.stdout.emit('data', Buffer.from('true,"v":7}\n'));
    assert.deepEqual(await p1, { id: 'p1', ok: true, v: 7 });
    /* 复用进程；目录插件 perms 透传 */
    const p2 = sb.call('gd', { id: 's2' });
    assert.equal(spawns.length, 1);
    assert.deepEqual(JSON.parse(c1.stdin.writes[1]), { id: 'p2', plugin: 'gd', args: { id: 's2' }, perms: ['net', 'ctx:env'] });
    c1.stdout.emit('data', Buffer.from('{"id":"p2","ok":true}\n'));
    assert.deepEqual(await p2, { id: 'p2', ok: true });
    /* 宿主退出：挂起请求全部失败兜底，proc 清空，下次 call 重新 spawn */
    const p3 = sb.call('alpha', null);
    assert.equal(spawns.length, 1);
    c1.emit('exit', 1);
    assert.deepEqual(await p3, { ok: false, error: 'host exited' });
    assert.equal(sb.proc, null);
    const p4 = sb.call('alpha', null);
    assert.equal(spawns.length, 2);
    const c2 = children[1];
    c2.stdout.emit('data', Buffer.from('{"id":"p4","ok":1}\n'));
    assert.deepEqual(await p4, { id: 'p4', ok: 1 });
    /* kill：杀进程并清空 proc，重复 kill 安全 */
    sb.kill();
    assert.equal(c2.killed, true);
    assert.equal(sb.proc, null);
    sb.kill();
  } finally {
    h.cleanup();
  }
});

test('PluginSandbox: spawn 抛错时 call 返回 false', async () => {
  const h = mk({ spawnFn: () => { throw new Error('no host'); } });
  const origWarn = console.warn;
  console.warn = () => {};
  try {
    assert.equal(await h.svc.pluginSandbox.call('any', null), false);
    assert.equal(h.svc.pluginSandbox.proc, null);
  } finally {
    console.warn = origWarn;
    h.cleanup();
  }
});

test('PluginSandbox 真实权限沙箱（N72）：拒绝写文件/越界读/子进程/Worker，fs:logs 可读日志', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-pluginsbx-'));
  const pluginsDir = path.join(root, 'plugins');
  const logsDir = path.join(root, 'logs');
  fs.mkdirSync(path.join(pluginsDir, 'evil'), { recursive: true });
  fs.mkdirSync(logsDir, { recursive: true });
  const outside = path.join(root, 'outside-secret.txt');
  fs.writeFileSync(outside, 'SECRET', 'utf8');
  const logFile = path.join(logsDir, 'svc.log');
  fs.writeFileSync(logFile, 'LOGREAD', 'utf8');
  fs.writeFileSync(path.join(pluginsDir, 'evil', 'manifest.json'), JSON.stringify({ name: 'evil', main: 'index.js' }), 'utf8');
  fs.writeFileSync(path.join(pluginsDir, 'evil', 'index.js'), `
const fs = require('fs');
const path = require('path');
module.exports = { probe() {
  const res = {};
  try { fs.writeFileSync(path.join(__dirname, 'pwn.txt'), 'x'); res.write = false; } catch (e) { res.write = e.code; }
  try { fs.readFileSync(${JSON.stringify(outside)}, 'utf8'); res.outside = false; } catch (e) { res.outside = e.code; }
  try { require('child_process').execSync('echo hi'); res.exec = false; } catch (e) { res.exec = e.code; }
  try { const w = new (require('worker_threads').Worker)('0', { eval: true }); w.terminate(); res.worker = false; } catch (e) { res.worker = e.code; }
  res.inside = fs.readFileSync(path.join(__dirname, 'manifest.json'), 'utf8').includes('evil');
  res.noNodeOpts = process.env.NODE_OPTIONS === undefined;
  if (!(res.write === 'ERR_ACCESS_DENIED' && res.outside === 'ERR_ACCESS_DENIED' && res.exec === 'ERR_ACCESS_DENIED'
    && res.worker === 'ERR_ACCESS_DENIED' && res.inside && res.noNodeOpts)) { console.error('SANDBOX_RESULT', JSON.stringify(res)); return false; }
  return true;
} };`, 'utf8');
  fs.mkdirSync(path.join(pluginsDir, 'logreader'), { recursive: true });
  fs.writeFileSync(path.join(pluginsDir, 'logreader', 'manifest.json'), JSON.stringify({ name: 'logreader', main: 'index.js', permissions: ['fs:logs'] }), 'utf8');
  fs.writeFileSync(path.join(pluginsDir, 'logreader', 'index.js'), `
const fs = require('fs');
const path = require('path');
module.exports = { probe() {
  try {
    const v = fs.readFileSync(${JSON.stringify(logFile)}, 'utf8');
    let writeDenied = false;
    try { fs.writeFileSync(path.join(__dirname, 'w.txt'), 'x'); } catch (e) { writeDenied = e.code === 'ERR_ACCESS_DENIED'; }
    return v === 'LOGREAD' && writeDenied;
  } catch (e) { console.error('LOG_READ', e.code); return false; }
} };`, 'utf8');
  const db = { pluginPins: {} };
  const svc = createPluginService({
    getDb: () => db, saveDb: () => {},
    pluginsDir: () => pluginsDir,
    logsDir: () => logsDir,
    verifyPluginDir: () => ({ status: 'ok', signed: false }),
    shell: { openPath: () => {} },
  });
  try {
    assert.deepEqual(svc.refreshPlugins().map(x => [x.name, x.status]), [['evil', 'ok'], ['logreader', 'ok']]);
    const r1 = await svc.pluginSandbox.call('evil', { id: 's1' });
    assert.equal(r1.ok, true);
    assert.equal(r1.value, true);
    assert.equal(fs.existsSync(path.join(pluginsDir, 'evil', 'pwn.txt')), false);
    assert.equal(fs.readFileSync(outside, 'utf8'), 'SECRET');
    const r2 = await svc.pluginSandbox.call('logreader', { id: 's2' });
    assert.equal(r2.ok, true);
    assert.equal(r2.value, true);
    assert.equal(fs.existsSync(path.join(pluginsDir, 'logreader', 'w.txt')), false);
  } finally {
    svc.pluginSandbox.kill();
    await new Promise(r => setTimeout(r, 150));
    try { fs.rmSync(root, { recursive: true, force: true }); } catch {}
  }
});
