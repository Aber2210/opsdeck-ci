/** [N52] 进程运行 / 依赖拓扑 / Docker 领域服务单测：scripts/process-service.js */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { createProcessService } = require('../../scripts/process-service.js');

function mkChild(pid) {
  const c = new EventEmitter();
  c.pid = pid;
  c.stdout = new EventEmitter();
  c.stderr = new EventEmitter();
  c.writes = [];
  c.killed = false;
  c.unrefed = false;
  c.resized = null;
  c.write = d => { c.writes.push(d); };
  c.kill = () => { c.killed = true; };
  c.unref = () => { c.unrefed = true; };
  c.resize = (cols, rows) => { c.resized = [cols, rows]; };
  return c;
}

function mk(overrides = {}) {
  const db = {
    services: overrides.services || [],
    terminals: overrides.terminals || [],
    settings: Object.assign({ launchMode: 'embedded', stopEmbeddedOnQuit: false }, overrides.settings || {}),
  };
  const calls = {
    spawned: [], send: [], log: [], recordLaunch: [], recordExit: [], notify: [], alerts: [], healthStart: [], healthStop: [],
    waitReady: [], cancel: [], maybe: [], metricsStart: 0, metricsStop: 0, rotate: [], taskkill: [], exitEvents: [],
  };
  const metricsState = { prev: new Map(), history: new Map() };
  if (overrides.prev) for (const id of overrides.prev) metricsState.prev.set(id, {});
  if (overrides.history) for (const id of overrides.history) metricsState.history.set(id, []);
  let nextPid = 100;
  const spawnFn = (cmd, args, opts) => {
    if (overrides.spawn) {
      const r = overrides.spawn(cmd, args, opts);
      if (r) return r;
    }
    const child = mkChild(nextPid++);
    calls.spawned.push({ cmd, args, opts, child });
    if (cmd === 'taskkill') calls.taskkill.push(args);
    if (overrides.captureExit) overrides.captureExit.push({ cmd, child });
    return child;
  };
  const ptyMod = overrides.ptyMod !== undefined ? overrides.ptyMod : null;
  const vault = { key: null, blob: null, data: { secrets: {} } };
  const resolveEnvValue = v => String(v ?? '').replace(/\$\{SECRET:([^}]+)\}/g, (all, name) =>
    (vault.key && vault.data.secrets[name] != null) ? vault.data.secrets[name] : '');
  const svc = createProcessService({
    getDb: () => db, send: (ch, payload) => calls.send.push([ch, payload]),
    t: (k, p) => (p ? `${k}:${JSON.stringify(p)}` : k),
    pushLog: (id, stream, text) => calls.log.push([id, stream, text]),
    rotateIfNeeded: id => calls.rotate.push(id),
    resolveEnvValue, whichSync: overrides.whichSync || (() => null), asQuote: s => '"' + s + '"',
    ptyMod, vault,
    recordLaunch: (...a) => calls.recordLaunch.push(a),
    recordExit: (...a) => calls.recordExit.push(a),
    notifyEvent: (...a) => calls.notify.push(a),
    evalEventAlerts: (...a) => calls.alerts.push(a),
    startHealth: (...a) => calls.healthStart.push(a),
    stopHealth: (...a) => calls.healthStop.push(a),
    waitReady: async (...a) => { calls.waitReady.push(a); return overrides.readyResult !== undefined ? overrides.readyResult : true; },
    cancelAutoRestart: (...a) => calls.cancel.push(a),
    maybeAutoRestart: (...a) => calls.maybe.push(a),
    startMetrics: () => { calls.metricsStart++; },
    stopMetrics: () => { calls.metricsStop++; },
    getMetricsPrev: () => metricsState.prev,
    getMetricsHistory: () => metricsState.history,
    spawnFn,
    platform: overrides.platform || 'win32',
    existsSync: overrides.existsSync || (() => false),
    homedir: () => '/home/u',
  });
  return { svc, db, calls, vault, spawnFn, metricsState };
}

const baseSvc = (extra = {}) => Object.assign({
  id: 's1', name: 'S1', path: '/p', type: 'node', host: 'local', env: [],
  commands: [{ id: 'c1', name: 'run', cmd: 'echo hi', cmdType: 'npm', enabled: true, exec: 'and' }],
}, extra);

test('broadcastStatus/childEnv/killTree: 状态快照、密钥解析与 taskkill/signal', () => {
  const h = mk({ platform: 'win32' });
  h.vault.key = Buffer.from('k'); h.vault.data.secrets = { tok: 'SEC' };
  const env = h.svc.childEnv({ env: [{ key: 'A', value: 'x${SECRET:tok}y' }, { key: '', value: 'z' }, { key: 'B', value: '${SECRET:none}' }] });
  assert.equal(env.PYTHONIOENCODING, 'utf-8');
  assert.equal(env.FORCE_COLOR, '1');
  assert.equal(env.A, 'xSECy');
  assert.equal(env.B, '');
  assert.equal(env.z, undefined);
  h.svc.running.set('s1', { mode: 'embedded', startedAt: 5, pid: 7, terminalId: null, pty: true, token: 1 });
  h.svc.broadcastStatus();
  assert.deepEqual(h.calls.send.at(-1), ['service:status', { s1: { mode: 'embedded', startedAt: 5, pid: 7, terminalId: null, pty: true } }]);
  h.svc.killTree(null);
  assert.equal(h.calls.spawned.length, 0);
  h.svc.killTree(4321);
  assert.equal(h.calls.spawned[0].cmd, 'taskkill');
  assert.deepEqual(h.calls.spawned[0].args, ['/pid', '4321', '/T', '/F']);
  assert.equal(h.calls.spawned[0].child.unrefed, true);
  /* 非 win 分支不真正发信号：PID 0 组内进程 kill 失败被吞 */
  const lx = mk({ platform: 'linux', spawn: () => null });
  assert.doesNotThrow(() => lx.svc.killTree(0));
});

test('launchServiceById/stopServiceById/onProcExit: 校验、启动停止、退出记账与自愈联动', () => {
  const h = mk();
  h.db.services = [baseSvc(), baseSvc({ id: 's2', archived: true }), baseSvc({ id: 's3', commands: [] }),
    baseSvc({ id: 's4', host: 'wsl' }), baseSvc({ id: 's5', host: 'ssh', remote: {} })];
  assert.deepEqual(h.svc.launchServiceById('nope'), { ok: false, error: 'err.svcNotFound' });
  assert.deepEqual(h.svc.launchServiceById('s2'), { ok: false, error: 'err.archived' });
  assert.deepEqual(h.svc.launchServiceById('s3'), { ok: false, error: 'err.noCmds' });
  const lp = mk({ platform: 'linux', services: [baseSvc({ id: 'w', host: 'wsl' }), baseSvc({ id: 'ssh', host: 'ssh', remote: {} })] });
  assert.deepEqual(lp.svc.launchServiceById('w'), { ok: false, error: 'err.wslWin' });
  assert.deepEqual(lp.svc.launchServiceById('ssh'), { ok: false, error: 'err.sshHost' });
  const r = h.svc.launchServiceById('s1');
  assert.equal(r.ok, true);
  assert.equal(r.mode, 'embedded');
  assert.equal(r.pty, false);
  assert.equal(h.svc.running.size, 1);
  const rec = h.svc.running.get('s1');
  assert.equal(rec.pid, 100);
  assert.deepEqual(h.calls.recordLaunch[0].slice(0, 1), ['s1']);
  assert.equal(h.calls.recordLaunch[0][2], 'embedded');
  assert.equal(h.calls.metricsStart, 1);
  assert.deepEqual(h.calls.healthStart[0], ['s1']);
  assert.deepEqual(h.calls.rotate, ['s1']);
  assert.ok(h.calls.send.some(x => x[0] === 'service:url' && x[1].serviceId === 's1' && x[1].urls.length === 0));
  assert.deepEqual(h.svc.launchServiceById('s1'), { ok: false, error: 'err.running' });
  const child = h.calls.spawned.at(-1).child;
  /* 非手动退出码 3：崩溃通知 + 告警 + 自愈 */
  h.metricsState.prev.set('s1', {}); h.metricsState.history.set('s1', []);
  child.emit('exit', 3);
  assert.equal(h.svc.running.has('s1'), false);
  assert.deepEqual(h.calls.recordExit.at(-1), ['s1', 3]);
  assert.ok(h.calls.log.some(x => x[2].startsWith('log.exited')));
  assert.equal(h.calls.notify.at(-1)[0], 'crash');
  assert.equal(h.calls.alerts.at(-1)[0], 'crash');
  assert.deepEqual(h.calls.healthStop.at(-1), ['s1']);
  assert.equal(h.metricsState.prev.has('s1'), false);
  assert.equal(h.metricsState.history.has('s1'), false);
  assert.equal(h.calls.metricsStop, 1);
  assert.deepEqual(h.calls.maybe.at(-1), ['s1', 'exit 3']);
  /* 手动停止：killTree + exiting 兜底补 recordExit */
  const r2 = h.svc.launchServiceById('s1');
  assert.equal(r2.ok, true);
  const child2 = h.calls.spawned.at(-1).child;
  const stopped = h.svc.stopServiceById('s1');
  assert.deepEqual(stopped, { ok: true });
  assert.equal(h.svc.running.has('s1'), false);
  assert.equal(h.svc.exiting.has('s1'), true);
  assert.equal(child2.killed, true);
  assert.ok(h.calls.taskkill.length >= 1);
  assert.ok(h.calls.cancel.length >= 1);
  assert.ok(h.calls.log.some(x => x[2] === 'log.stopping'));
  const exitsBefore = h.calls.recordExit.length;
  child2.emit('exit', 0);
  assert.equal(h.svc.exiting.has('s1'), false);
  assert.equal(h.calls.recordExit.length, exitsBefore + 1);
  assert.deepEqual(h.calls.recordExit.at(-1), ['s1', 0]);
  assert.deepEqual(h.svc.stopServiceById('s1'), { ok: false, error: 'err.notRunning' });
  /* 手动停止（rec.manual=true）退出不触发自愈/崩溃通知 */
  const r3 = h.svc.launchServiceById('s1');
  assert.equal(r3.ok, true);
  const child3 = h.calls.spawned.at(-1).child;
  const maybeBefore = h.calls.maybe.length, notifyBefore = h.calls.notify.length;
  h.svc.running.get('s1').manual = true;
  child3.emit('exit', 9);
  assert.equal(h.calls.maybe.length, maybeBefore);
  assert.equal(h.calls.notify.length, notifyBefore);
});

test('external/pty/remote 启动：终端选择、外部 spawn、pty 数据与失败回退', () => {
  /* 本地外部终端（win32 powershell） */
  const h = mk({ terminals: [{ id: 't1', name: 'PowerShell', type: 'powershell', path: 'ps.exe' }] });
  h.db.services = [baseSvc()];
  const re = h.svc.launchServiceById('s1', 'external');
  assert.equal(re.ok, true);
  assert.equal(re.mode, 'external');
  const sp = h.calls.spawned.at(-1);
  assert.equal(sp.cmd, 'ps.exe');
  assert.equal(sp.args[0], '-NoExit');
  assert.equal(h.svc.running.get('s1').terminalId, 't1');
  assert.equal(h.calls.recordLaunch.at(-1)[2], 'external:PowerShell');
  sp.child.emit('exit', 0);
  assert.equal(h.svc.running.has('s1'), false);
  /* 无终端 */
  const nt = mk();
  nt.db.services = [baseSvc()];
  assert.deepEqual(nt.svc.launchServiceById('s1', 'external'), { ok: false, error: 'err.noTerminal' });
  /* linux 外部终端选择 xterm */
  const lx = mk({ platform: 'linux', whichSync: exe => (exe === 'xterm' ? '/usr/bin/xterm' : null) });
  lx.db.services = [baseSvc()];
  lx.db.terminals = [{ id: 't1', name: 'Xterm', type: 'bash', path: 'xterm' }];
  const lxr = lx.svc.launchServiceById('s1', 'external');
  assert.equal(lxr.ok, true);
  assert.equal(lx.calls.spawned.at(-1).cmd, 'xterm');
  assert.equal(lx.calls.spawned.at(-1).child.unrefed, true);
  /* darwin 外部终端 */
  const mac = mk({ platform: 'darwin' });
  mac.db.services = [baseSvc()];
  mac.db.terminals = [{ id: 't1', name: 'Term', type: 'bash', path: '/bin/bash' }];
  assert.equal(mac.svc.launchServiceById('s1', 'external').ok, true);
  assert.equal(mac.calls.spawned.at(-1).cmd, 'osascript');
  /* pty 分支：数据/URL 探测/写入/尺寸 */
  const ptyCalls = [];
  const ptyMod = { spawn: (file, args, opts) => {
    const proc = mkChild(777); proc.onDataCb = null; proc.onExitCb = null;
    proc.onData = cb => { proc.onDataCb = cb; }; proc.onExit = cb => { proc.onExitCb = cb; };
    ptyCalls.push({ file, args, opts, proc });
    return proc;
  } };
  const hp = mk({ ptyMod });
  hp.db.services = [baseSvc()];
  const rp = hp.svc.launchServiceById('s1');
  assert.equal(rp.ok, true);
  assert.equal(rp.pty, true);
  assert.equal(ptyCalls[0].file, 'cmd.exe');
  assert.ok(ptyCalls[0].proc.writes[0].includes('chcp 65001>nul'));
  const proc = ptyCalls[0].proc;
  proc.onDataCb('listening on http://localhost:3100 and on port 3200');
  assert.ok(hp.calls.send.some(x => x[0] === 'service:url' && x[1].urls.includes('http://localhost:3100') && x[1].urls.includes('http://localhost:3200')));
  assert.ok(hp.calls.log.some(x => x[1] === 'stdout' && x[2].includes('localhost:3100')));
  assert.ok(hp.calls.send.some(x => x[0] === 'pty:data' && x[1].serviceId === 's1'));
  const urlSends = hp.calls.send.filter(x => x[0] === 'service:url').length;
  proc.onDataCb('still http://localhost:3100');
  assert.equal(hp.calls.send.filter(x => x[0] === 'service:url').length, urlSends);
  proc.writes.length = 0;
  assert.deepEqual(hp.svc.ptyWrite({ serviceId: 's1', data: 'ls\n' }), { ok: true });
  assert.deepEqual(proc.writes, ['ls\n']);
  assert.deepEqual(hp.svc.ptyWrite({ serviceId: 'nope', data: 'x' }), { ok: false });
  assert.deepEqual(hp.svc.ptyResize({ serviceId: 's1', cols: 80, rows: 24 }), { ok: true });
  assert.deepEqual(proc.resized, [80, 24]);
  assert.deepEqual(hp.svc.ptyResize({ serviceId: 'nope' }), { ok: false });
  proc.onExitCb({ exitCode: 0 });
  assert.equal(hp.svc.running.has('s1'), false);
  /* pty 启动抛错 → 回退 legacy */
  const ptyFail = { spawn: () => { throw new Error('pty boom'); } };
  const hf = mk({ ptyMod: ptyFail });
  hf.db.services = [baseSvc()];
  const rf = hf.svc.launchServiceById('s1');
  assert.equal(rf.ok, true);
  assert.equal(rf.pty, false);
  assert.ok(hf.calls.log.some(x => x[2].includes('log.ptyFail')));
  assert.equal(hf.calls.spawned.at(-1).cmd, 'cmd.exe');
  /* 远程 wsl/ssh */
  const rw = mk({ platform: 'win32' });
  rw.db.services = [baseSvc({ id: 'w', host: 'wsl', remote: { path: '/mnt/p' } }), baseSvc({ id: 'ss', host: 'ssh', remote: { sshUser: 'u', sshHost: 'h', sshPort: 2222, path: '/srv' } })];
  const wr = rw.svc.launchServiceById('w', 'external');
  assert.equal(wr.ok, true);
  assert.equal(rw.calls.spawned.at(-1).cmd, 'wsl.exe');
  const rr = rw.svc.launchServiceById('ss', 'external');
  assert.equal(rr.ok, true);
  assert.equal(rw.calls.spawned.at(-1).cmd, 'ssh');
  assert.deepEqual(rw.calls.spawned.at(-1).args.slice(0, 4), ['-t', '-p', '2222', 'u@h']);
  /* pty 远程 wsl（embedded） */
  const rwp = mk({ platform: 'win32', ptyMod });
  rwp.db.services = [baseSvc({ id: 'w', host: 'wsl', remote: { path: '/mnt/p' } })];
  ptyCalls.length = 0;
  const wpr = rwp.svc.launchServiceById('w', 'embedded');
  assert.equal(wpr.ok, true);
  assert.equal(ptyCalls[0].file, 'wsl.exe');
  /* ssh pty */
  ptyCalls.length = 0;
  const rsp = mk({ platform: 'win32', ptyMod });
  rsp.db.services = [baseSvc({ id: 'ss', host: 'ssh', remote: { sshUser: 'u', sshHost: 'h', path: '/srv' } })];
  assert.equal(rsp.svc.launchServiceById('ss', 'embedded').ok, true);
  assert.equal(ptyCalls[0].file, 'ssh');
  assert.deepEqual(ptyCalls[0].args.slice(0, 4), ['-t', '-p', '22', 'u@h']);
});

test('launchWithDeps/cascade/startAll/stopAll/stopAllEmbedded/dockerAction', async () => {
  const h = mk();
  h.db.services = [
    baseSvc({ id: 'a', name: 'A', commands: [{ id: 'c', cmd: 'echo a', enabled: true, exec: 'and' }] }),
    baseSvc({ id: 'b', name: 'B', dependsOn: ['a'], health: { type: 'tcp', timeout: 9 }, commands: [{ id: 'c', cmd: 'echo b', enabled: true, exec: 'and' }] }),
    baseSvc({ id: 'c', name: 'C', dependsOn: ['b'], commands: [{ id: 'c', cmd: 'echo c', enabled: true, exec: 'and' }] }),
  ];
  assert.deepEqual(await h.svc.launchWithDeps('nope'), { ok: false, error: 'err.svcNotFound' });
  const r = await h.svc.launchWithDeps('c');
  assert.equal(r.ok, true);
  assert.deepEqual(h.calls.recordLaunch.map(x => x[0]), ['a', 'b', 'c']);
  assert.deepEqual(h.calls.waitReady, [['b', 10000]]);
  assert.ok(h.svc.running.has('c'));
  /* 依赖已运行跳过 */
  const skip = await h.svc.launchWithDeps('b');
  assert.equal(skip.ok, false);
  assert.ok(h.calls.log.some(x => x[2].startsWith('log.depSkip')));
  /* 依赖失败与 ready 超时（新实例） */
  const h2 = mk({ readyResult: false });
  h2.db.services = [
    baseSvc({ id: 'bad', name: 'Bad', commands: [] }),
    baseSvc({ id: 'dep', name: 'Dep', health: { type: 'http', timeout: 3 }, commands: [{ id: 'c', cmd: 'x', enabled: true, exec: 'and' }] }),
    baseSvc({ id: 'target', name: 'T', dependsOn: ['bad', 'dep'], commands: [{ id: 'c', cmd: 'y', enabled: true, exec: 'and' }] }),
  ];
  const r2 = await h2.svc.launchWithDeps('target');
  assert.equal(r2.ok, true);
  assert.ok(h2.calls.log.some(x => x[2].startsWith('log.depFail')));
  assert.ok(h2.calls.log.some(x => x[2].startsWith('log.depReadyTimeout')));
  /* 环检测 */
  const hc = mk();
  hc.db.services = [baseSvc({ id: 'x', dependsOn: ['y'] }), baseSvc({ id: 'y', dependsOn: ['x'] })];
  assert.deepEqual(await hc.svc.launchWithDeps('x'), { ok: false, error: 'err.cycle' });
  /* cascadeStop：从属闭包与逆拓扑停止 */
  const h3 = mk();
  h3.db.services = [
    baseSvc({ id: 'a', name: 'A' }), baseSvc({ id: 'b', dependsOn: ['a'] }), baseSvc({ id: 'c', dependsOn: ['b'] }), baseSvc({ id: 'd' }),
  ];
  const stopped = [];
  for (const id of ['a', 'b', 'c']) h3.svc.running.set(id, { procs: [{ kill: () => stopped.push(id) }], pid: 1, mode: 'embedded', pty: false, token: 1, manual: false });
  const dep = h3.svc.cascadeStop('a');
  assert.deepEqual(dep.sort(), ['b', 'c']);
  assert.deepEqual(stopped, ['c', 'b', 'a']);
  assert.equal(h3.svc.running.has('d'), false);
  /* startAllRunning 跳过归档与无可运行命令；stopAllRunning 逆拓扑停止 */
  const h4 = mk();
  h4.db.services = [
    baseSvc({ id: 'a', name: 'A' }),
    baseSvc({ id: 'b', dependsOn: ['a'] }),
    baseSvc({ id: 'arch', archived: true }),
    baseSvc({ id: 'dis', commands: [{ id: 'c', cmd: 'x', enabled: false }] }),
  ];
  h4.svc.startAllRunning();
  assert.deepEqual([...h4.svc.running.keys()], ['a', 'b']);
  const stopped4 = [];
  for (const [id, rec] of h4.svc.running) rec.procs[0].kill = () => stopped4.push(id);
  h4.svc.stopAllRunning();
  assert.deepEqual(stopped4, ['b', 'a']);
  assert.equal(h4.svc.running.size, 0);
  /* stopAllEmbedded 开关与过滤 */
  const h5 = mk({ settings: { stopEmbeddedOnQuit: true } });
  h5.db.settings.stopEmbeddedOnQuit = true;
  h5.svc.running.set('e1', { mode: 'embedded', pid: 11, procs: [{ kill() {} }, { kill() {} }], token: 1 });
  h5.svc.running.set('e2', { mode: 'external', pid: 12, procs: [{ kill() {} }], token: 2 });
  h5.svc.running.set('e3', { mode: 'embedded', pid: null, procs: [{ kill() {} }], token: 3 });
  h5.svc.stopAllEmbedded();
  assert.deepEqual([...h5.svc.running.keys()].sort(), ['e2', 'e3']);
  assert.equal(h5.calls.taskkill.length, 1);
  const h5b = mk();
  h5b.svc.running.set('e1', { mode: 'embedded', pid: 11, procs: [{ kill() {} }], token: 1 });
  h5b.svc.stopAllEmbedded();
  assert.equal(h5b.svc.running.size, 1);
  /* dockerAction */
  const h6 = mk();
  h6.db.services = [baseSvc()];
  assert.deepEqual(h6.svc.dockerAction({ serviceId: 'nope', action: 'up' }), { ok: false, error: 'err.svcNotFound' });
  assert.deepEqual(h6.svc.dockerAction({ serviceId: 's1', action: 'bad' }), { ok: false, error: 'unknown action' });
  assert.deepEqual(h6.svc.dockerAction({ serviceId: 's1', action: 'up' }), { ok: true });
  const dsp = h6.calls.spawned.at(-1);
  assert.equal(dsp.cmd, 'cmd.exe');
  assert.ok(dsp.args[2].includes('docker compose up -d'));
  assert.ok(h6.calls.log.some(x => x[2].startsWith('log.docker')));
  dsp.child.stdout.emit('data', Buffer.from('out'));
  dsp.child.stderr.emit('data', Buffer.from('err'));
  dsp.child.emit('error', new Error('spawn fail'));
  assert.ok(h6.calls.log.some(x => x[1] === 'stdout' && x[2] === 'out'));
  assert.ok(h6.calls.log.some(x => x[1] === 'stderr' && x[2] === 'err'));
  assert.ok(h6.calls.log.some(x => x[2].startsWith('log.procError')));
  const h6l = mk({ platform: 'linux' });
  h6l.db.services = [baseSvc()];
  assert.equal(h6l.svc.dockerAction({ serviceId: 's1', action: 'down' }).ok, true);
  assert.equal(h6l.calls.spawned.at(-1).cmd, 'bash');
  assert.ok(h6l.calls.spawned.at(-1).args[1].includes('docker compose down'));
});

test('密钥缺失日志与遗留边界', () => {
  const h = mk();
  h.db.services = [baseSvc({ env: [{ key: 'K', value: '${SECRET:missing}' }] })];
  const r = h.svc.launchServiceById('s1');
  assert.equal(r.ok, true);
  assert.ok(h.calls.log.some(x => x[2].startsWith('log.secretMissing') && x[2].includes('missing')));
  /* exiting token 不匹配时旧退出事件忽略 */
  const h2 = mk();
  h2.db.services = [baseSvc()];
  const r2 = h2.svc.launchServiceById('s1');
  assert.equal(r2.ok, true);
  const child = h2.calls.spawned.at(-1).child;
  h2.svc.exiting.set('s1', { token: 999 });
  h2.svc.running.delete('s1');
  const exits = h2.calls.recordExit.length;
  child.emit('exit', 1);
  assert.equal(h2.calls.recordExit.length, exits);
  assert.equal(h2.svc.exiting.has('s1'), true);
});
