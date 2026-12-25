/** [N53] Agent 提案 / 动作 / 日志恢复与回滚领域服务单测：scripts/agent-service.js */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createAgentService } = require('../../scripts/agent-service.js');
const { sanitizeDeep } = require('../../scripts/util-lib.js');
const { isValidServiceId } = require('../../scripts/normalize-lib.js');

const tick = (ms = 20) => new Promise(r => setTimeout(r, ms));
const NOW = 1700000000000;
const SID = 'abcdef12';

function mkChild() {
  const c = new EventEmitter();
  c.stdout = new EventEmitter();
  c.stderr = new EventEmitter();
  c.killed = false;
  c.kill = () => { c.killed = true; };
  return c;
}

function mk(overrides = {}) {
  const tmp = overrides.tmp || fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-agent-'));
  const logs = path.join(tmp, 'logs'), analysis = path.join(tmp, 'analysis');
  fs.mkdirSync(logs, { recursive: true }); fs.mkdirSync(analysis, { recursive: true });
  const db = { services: overrides.services || [], settings: Object.assign({ agent: {} }, overrides.settings || {}), agentProposals: [] };
  const calls = { saveDb: 0, audit: [], send: [], push: [], launch: [], stop: [], kill: [], spawn: [], schedule: [], post: [], discarded: [] };
  const running = new Map(overrides.running || []);
  const logBuf = new Map(overrides.logBuf || []);
  const logBatcher = { discard: id => calls.discarded.push(id) };
  const fts = { ready: overrides.ftsReady !== false, worker: overrides.ftsWorker === undefined ? { postMessage: m => calls.post.push(m) } : overrides.ftsWorker };
  let seq = 0;
  const spawnFn = overrides.spawnFn || ((cmd, args, opts) => {
    const c = mkChild();
    calls.spawn.push({ cmd, args, opts, child: c });
    return c;
  });
  const svc = createAgentService({
    getDb: () => db, saveDb: () => { calls.saveDb++; },
    uuid: () => `id-${++seq}`,
    sanitizeDeep, isValidServiceId,
    t: (k, p) => (p ? `${k}:${JSON.stringify(p)}` : k),
    auditLog: (a, d) => calls.audit.push([a, d]),
    send: (ch, payload) => calls.send.push([ch, payload]),
    pushLog: (id, stream, text) => calls.push.push([id, stream, text]),
    running,
    launchServiceById: id => { calls.launch.push(id); return { ok: true }; },
    stopServiceById: id => { calls.stop.push(id); running.delete(id); return { ok: true }; },
    killTree: pid => calls.kill.push(pid),
    logBuf, logBatcher, logLimit: overrides.logLimit || 50, fts,
    analysisDir: () => analysis, logsDir: () => logs,
    spawnFn, platform: overrides.platform || 'win32',
    now: overrides.now || (() => NOW),
    setTimeoutFn: (fn, ms) => { calls.schedule.push({ fn, ms }); },
  });
  return { svc, db, calls, running, logBuf, tmp, logs, analysis };
}

function emitSpawn(handler) {
  return (cmd, args, opts) => {
    const c = mkChild();
    setTimeout(() => { try { handler(c, cmd, args, opts); } catch (e) { c.emit('error', e); } }, 0);
    return c;
  };
}

test('runCapture/portHolderPid/procInfoOf: 捕获/错误/超时与平台解析', async () => {
  let h = mk({ spawnFn: emitSpawn(c => { c.stdout.emit('data', Buffer.from('abc')); c.stdout.emit('data', 'def'); c.emit('close'); }) });
  assert.equal(await h.svc.runCapture('x', ['1']), 'abcdef');
  h = mk({ spawnFn: emitSpawn(c => c.emit('error', new Error('boom'))) });
  assert.equal(await h.svc.runCapture('x', []), '');
  let killedChild = null;
  h = mk({ spawnFn: () => { killedChild = mkChild(); return killedChild; } });
  assert.equal(await h.svc.runCapture('x', [], 15), '');
  assert.equal(killedChild.killed, true);
  h = mk({ spawnFn: () => { throw new Error('nospawn'); } });
  assert.equal(await h.svc.runCapture('x', []), '');
  /* win32 netstat 输出解析 */
  const w = mk({ platform: 'win32', spawnFn: emitSpawn((c, cmd, args) => {
    if (cmd === 'cmd.exe') c.stdout.emit('data', '  TCP 127.0.0.1:3000 0.0.0.0:0 LISTENING 4321\r\n');
    c.emit('close');
  }) });
  assert.equal(await w.svc.portHolderPid(3000), 4321);
  const wNone = mk({ platform: 'win32', spawnFn: emitSpawn(c => { c.emit('close'); }) });
  assert.equal(await wNone.svc.portHolderPid(3000), null);
  /* linux lsof 输出与异常吞掉 */
  const l = mk({ platform: 'linux', spawnFn: emitSpawn((c, cmd, args) => {
    assert.equal(cmd, 'sh'); assert.equal(args[0], '-c'); assert.ok(args[1].includes('lsof'));
    c.stdout.emit('data', ' 5678\n'); c.emit('close');
  }) });
  assert.equal(await l.svc.portHolderPid(3000), 5678);
  const lerr = mk({ platform: 'linux', spawnFn: () => { throw new Error('spawn fail'); } });
  assert.equal(await lerr.svc.portHolderPid(3000), null);
  /* procInfoOf */
  const pw = mk({ platform: 'win32', spawnFn: emitSpawn((c, cmd) => {
    assert.equal(cmd, 'powershell.exe');
    c.stdout.emit('data', '  node server.js  \n'); c.emit('close');
  }) });
  assert.equal(await pw.svc.procInfoOf(77), 'node server.js');
  const pe = mk({ platform: 'win32', spawnFn: emitSpawn(c => { c.emit('close'); }) });
  assert.equal(await pe.svc.procInfoOf(77), 'pid 77');
  const pl = mk({ platform: 'linux', spawnFn: emitSpawn((c, cmd, args) => {
    assert.equal(cmd, 'ps'); assert.deepEqual(args, ['-p', '88', '-o', 'args=']);
    c.stdout.emit('data', 'python app.py\n'); c.emit('close');
  }) });
  assert.equal(await pl.svc.procInfoOf(88), 'python app.py');
});

test('AGENT_DRY 与限频器：各动作模拟文案与 10 次/分窗口重置', async () => {
  let h = mk({ services: [{ id: SID, name: 'Svc' }] });
  assert.equal(h.svc.AGENT_DRY['restart-service']({ serviceId: SID }), 'ag.dryRestart:{"n":"Svc"}');
  assert.equal(h.svc.AGENT_DRY['docker-restart']({ serviceId: SID }), 'ag.dryDocker:{"n":"Svc"}');
  assert.equal(h.svc.AGENT_DRY['prune-logs']({ serviceId: SID }), 'ag.dryPrune:{"n":"Svc"}');
  assert.equal(h.svc.AGENT_DRY['npm-install']({ serviceId: 'missing' }), 'ag.dryNpm:{"n":"-"}');
  assert.equal(await h.svc.AGENT_DRY['kill-port']({}), 'ag.dryKill:{"p":"?"}');
  const hk = mk({ platform: 'win32', spawnFn: emitSpawn((c, cmd, args) => {
    if (cmd === 'cmd.exe') c.stdout.emit('data', '  TCP 0.0.0.0:3000 0.0.0.0:0 LISTENING 4321\n');
    if (cmd === 'powershell.exe') c.stdout.emit('data', 'node app.js\n');
    c.emit('close');
  }) });
  assert.equal(await hk.svc.AGENT_DRY['kill-port']({ port: 3000 }), 'ag.dryKillWho:{"p":3000,"pid":4321,"cmd":"node app.js"}');
  const hnone = mk({ platform: 'win32', spawnFn: emitSpawn(c => { c.emit('close'); }) });
  assert.equal(await hnone.svc.AGENT_DRY['kill-port']({ port: 4444 }), 'ag.dryKillNone:{"p":4444}');
  /* 限频 10 次/分 */
  let clock = 1000;
  const hl = mk({ now: () => clock });
  for (let i = 0; i < 10; i++) assert.equal(hl.svc.agentLimiter(), true, String(i));
  assert.equal(hl.svc.agentLimiter(), false);
  assert.equal(hl.svc.agentLimiter(), false);
  clock = 61001;
  assert.equal(hl.svc.agentLimiter(), true);
  assert.equal(hl.svc.agentLimiter(), true);
});

test('proposeAction: 开关/白名单/去重/截断/20 上限/限频与 autoApprove 安全门', async () => {
  let h = mk();
  assert.equal(await h.svc.proposeAction('log', 's1', 'prune-logs', {}, 'r'), null);
  h.db.settings.agent = { enabled: true, whitelist: ['prune-logs', 'kill-port'], autoApprove: false };
  assert.equal(await h.svc.proposeAction('log', 's1', 'restart-service', {}, 'r'), null);
  const pr = await h.svc.proposeAction('log', 's1', 'prune-logs', { k: 1 }, 'why');
  assert.equal(pr.id, 'id-1');
  assert.equal(pr.ts, NOW);
  assert.equal(pr.source, 'log');
  assert.equal(pr.serviceId, 's1');
  assert.equal(pr.action, 'prune-logs');
  assert.deepEqual(pr.args, { k: 1 });
  assert.equal(pr.reason, 'why');
  assert.equal(pr.status, 'pending');
  assert.equal(pr.snapshot, null);
  assert.equal(pr.dryDesc, 'ag.dryPrune:{"n":"-"}');
  assert.equal(h.db.agentProposals.length, 1);
  assert.ok(h.calls.saveDb >= 1);
  assert.deepEqual(h.calls.send.at(-1), ['agent:proposals', h.db.agentProposals]);
  /* 同动作同服务 pending 去重；不同服务允许 */
  const saves = h.calls.saveDb;
  assert.equal(await h.svc.proposeAction('log', 's1', 'prune-logs', {}, 'dup'), null);
  assert.equal(h.calls.saveDb, saves);
  assert.ok(await h.svc.proposeAction('log', 's2', 'prune-logs', {}, 'other'));
  /* 截断与 20 上限 */
  const longSrc = 'x'.repeat(80), longReason = 'y'.repeat(300);
  const pr2 = await h.svc.proposeAction(longSrc, 's3', 'prune-logs', null, longReason);
  assert.equal(pr2.source.length, 40);
  assert.equal(pr2.reason.length, 200);
  assert.deepEqual(pr2.args, {});
  h.db.agentProposals = Array.from({ length: 25 }, (_, i) => ({ id: `old${i}`, status: 'done' }));
  const pr3 = await h.svc.proposeAction('log', 's9', 'prune-logs', {}, '');
  assert.equal(h.db.agentProposals.length, 20);
  assert.equal(h.db.agentProposals[0].id, pr3.id);
  /* 限频：第 11 次被拒并写审计 */
  const hr = mk({ settings: { agent: { enabled: true, whitelist: ['prune-logs'], autoApprove: false } } });
  for (let i = 0; i < 10; i++) assert.ok(await hr.svc.proposeAction('log', `svc-${i}`, 'prune-logs', {}, ''));
  assert.equal(await hr.svc.proposeAction('log', 'svc-x', 'prune-logs', {}, ''), null);
  assert.ok(hr.calls.audit.some(x => x[0] === 'agent.ratelimit' && x[1] === 'prune-logs'));
  /* autoApprove + 安全动作（prune-logs）自动执行并返回决定结果 */
  const hs = mk({ settings: { agent: { enabled: true, whitelist: ['prune-logs'], autoApprove: true } }, services: [{ id: SID, name: 'S', path: '/p' }] });
  const auto = await hs.svc.proposeAction('log', SID, 'prune-logs', {}, 'safe');
  assert.deepEqual(auto, { ok: true, result: 'pruned (backed up)' });
  assert.equal(hs.db.agentProposals[0].status, 'done');
  assert.ok(hs.calls.audit.some(x => x[0] === 'agent.exec'));
  /* autoApprove + 非安全动作：保持 pending 并标记 suppressed */
  const hn = mk({ settings: { agent: { enabled: true, whitelist: ['kill-port'], autoApprove: true } }, platform: 'win32',
    spawnFn: emitSpawn(c => c.emit('close')) });
  const kp = await hn.svc.proposeAction('log', SID, 'kill-port', { port: 59999 }, 'x');
  assert.equal(kp.status, 'pending');
  assert.equal(kp.suppressedAutoApprove, true);
  assert.ok(hn.calls.saveDb >= 2);
  assert.ok(hn.calls.send.filter(x => x[0] === 'agent:proposals').length >= 2);
  /* autoApprove + 非安全但来源 user：允许自动执行 */
  const hu = mk({ settings: { agent: { enabled: true, whitelist: ['kill-port'], autoApprove: true } }, platform: 'win32',
    spawnFn: emitSpawn(c => c.emit('close')) });
  const ur = await hu.svc.proposeAction('user', SID, 'kill-port', { port: 59999 }, 'x');
  assert.deepEqual(ur, { ok: true, result: 'no holder' });
  assert.equal(hu.db.agentProposals[0].status, 'done');
});

test('decideProposal 与 AGENT_ACTIONS: 拒绝/未知/日志清理/重启/docker/npm/端口/并发与 gate', async () => {
  const h = mk({ services: [{ id: SID, name: 'S', path: '/p' }], now: () => NOW });
  h.db.agentProposals = [{ id: 'p-rej', action: 'prune-logs', serviceId: SID, status: 'pending', args: {} },
    { id: 'p-unk', action: 'mystery', serviceId: SID, status: 'pending', args: {} }];
  assert.deepEqual(await h.svc.decideProposal('nope', true), { ok: false, error: 'not pending' });
  assert.deepEqual(await h.svc.decideProposal('p-rej', false), { ok: true });
  assert.equal(h.db.agentProposals[0].status, 'rejected');
  assert.ok(h.calls.audit.some(x => x[0] === 'agent.reject'));
  assert.deepEqual(h.calls.send.at(-1), ['agent:proposals', h.db.agentProposals]);
  assert.deepEqual(await h.svc.decideProposal('p-unk', true), { ok: false, error: 'unknown action' });
  assert.equal(h.db.agentProposals[1].status, 'failed');
  assert.equal(h.db.agentProposals[1].result, 'unknown action');
  /* prune-logs：备份 + 清内存 + 截断日志文件 */
  const logFile = path.join(h.logs, SID + '.log');
  fs.writeFileSync(logFile, '{"ts":1,"stream":"stdout","text":"a"}\n');
  h.logBuf.set(SID, { toArray: () => [] });
  h.db.agentProposals.push({ id: 'p-prune', action: 'prune-logs', serviceId: SID, status: 'pending', args: {} });
  const rp = await h.svc.decideProposal('p-prune', true);
  assert.deepEqual(rp, { ok: true, result: 'pruned (backed up)' });
  const pPrune = h.db.agentProposals.find(p => p.id === 'p-prune');
  assert.equal(pPrune.status, 'done');
  assert.equal(pPrune.execAt, NOW);
  assert.deepEqual(pPrune.snapshot, { running: false, killed: null });
  assert.equal(h.logBuf.has(SID), false);
  assert.ok(h.calls.discarded.includes(SID));
  const bak = path.join(h.analysis, `${SID}-prune-${NOW}.log`);
  assert.equal(fs.existsSync(bak), true);
  assert.equal(fs.readFileSync(bak, 'utf8'), '{"ts":1,"stream":"stdout","text":"a"}\n');
  await tick();
  assert.equal(fs.readFileSync(logFile, 'utf8'), '');
  assert.ok(h.calls.audit.some(x => x[0] === 'agent.exec' && x[1] === `prune-logs ${SID} → pruned (backed up)`));
  /* restart-service：未运行→直接启动；运行→停止并排程 800ms；无 svc→not running */
  const runAction = (p, id, approve = true) => { h.db.agentProposals.push(p); return h.svc.decideProposal(id, approve); };
  let rr = await runAction({ id: 'p-rs1', action: 'restart-service', serviceId: SID, status: 'pending', args: {} }, 'p-rs1');
  assert.deepEqual(rr, { ok: true, result: 'restarted' });
  assert.deepEqual(h.calls.launch, [SID]);
  assert.equal(h.db.agentProposals.find(p => p.id === 'p-rs1').gateAt, false);
  h.running.set(SID, { pid: 1 });
  h.calls.schedule.length = 0; h.calls.launch.length = 0;
  rr = await runAction({ id: 'p-rs2', action: 'restart-service', serviceId: SID, status: 'pending', args: {} }, 'p-rs2');
  assert.deepEqual(rr, { ok: true, result: 'restarted' });
  assert.deepEqual(h.calls.stop, [SID]);
  assert.equal(h.calls.schedule.length, 1);
  assert.equal(h.calls.schedule[0].ms, 800);
  assert.deepEqual(h.calls.launch, []);
  h.calls.schedule[0].fn();
  assert.deepEqual(h.calls.launch, [SID]);
  assert.equal(h.db.agentProposals.find(p => p.id === 'p-rs2').gateAt, true);
  assert.equal(h.db.agentProposals.find(p => p.id === 'p-rs2').snapshot.running, true);
  rr = await runAction({ id: 'p-rs3', action: 'restart-service', serviceId: 'gone', status: 'pending', args: {} }, 'p-rs3');
  assert.deepEqual(rr, { ok: true, result: 'not running' });
  /* docker-restart 与 npm-install */
  const hd = mk({ services: [{ id: SID, name: 'S', path: '/p' }], platform: 'win32' });
  const dr = await hd.svc.AGENT_ACTIONS['docker-restart'].run({ serviceId: SID });
  assert.equal(dr, 'spawned');
  assert.equal(hd.calls.spawn.at(-1).cmd, 'cmd.exe');
  assert.deepEqual(hd.calls.spawn.at(-1).args, ['/d', '/c', 'docker compose restart']);
  assert.equal(await hd.svc.AGENT_ACTIONS['docker-restart'].run({ serviceId: 'gone' }), 'no service');
  const dl = mk({ services: [{ id: SID, name: 'S', path: '/p' }], platform: 'linux' });
  assert.equal(await dl.svc.AGENT_ACTIONS['docker-restart'].run({ serviceId: SID }), 'spawned');
  assert.equal(dl.calls.spawn.at(-1).cmd, 'bash');
  assert.deepEqual(dl.calls.spawn.at(-1).args, ['-lc', 'docker compose restart']);
  const ni = await hd.svc.AGENT_ACTIONS['npm-install'].run({ serviceId: SID });
  assert.equal(ni, 'spawned');
  const npmChild = hd.calls.spawn.at(-1).child;
  npmChild.stdout.emit('data', 'out1');
  npmChild.stderr.emit('data', 'err1');
  assert.deepEqual(hd.calls.push.slice(-2), [[SID, 'stdout', 'out1'], [SID, 'stderr', 'err1']]);
  assert.equal(await hd.svc.AGENT_ACTIONS['npm-install'].run({ serviceId: 'gone' }), 'no service');
  /* kill-port 有 killed 快照→killTree；无→no holder */
  assert.equal(await hd.svc.AGENT_ACTIONS['kill-port'].run({}, { snapshot: { killed: { pid: 321 } } }), 'killed pid 321');
  assert.deepEqual(hd.calls.kill, [321]);
  assert.equal(await hd.svc.AGENT_ACTIONS['kill-port'].run({}, { snapshot: { killed: null } }), 'no holder');
  assert.equal(await hd.svc.AGENT_ACTIONS['kill-port'].run({}, null), 'no holder');
  /* 并发决定保护：异步取证期间重复决定返回 in progress */
  let held = null;
  const hc = mk({ spawnFn: (cmd, args) => { const c = mkChild(); held = c; return c; } });
  hc.db.agentProposals = [{ id: 'p-kp', action: 'kill-port', serviceId: SID, status: 'pending', args: { port: 3000 } }];
  const p1 = hc.svc.decideProposal('p-kp', true);
  assert.deepEqual(await hc.svc.decideProposal('p-kp', true), { ok: false, error: 'in progress' });
  held.emit('close');
  const r1 = await p1;
  assert.deepEqual(r1, { ok: true, result: 'no holder' });
  assert.deepEqual(hc.db.agentProposals[0].snapshot, { running: false, killed: null });
});

test('restoreLogs/rollback/decideFromIpc/listProposals', async () => {
  const h = mk({ logLimit: 2 });
  assert.deepEqual(await h.svc.restoreLogs(null), { ok: false, error: 'no service' });
  assert.deepEqual(await h.svc.restoreLogs({ serviceId: SID }), { ok: false, error: 'ag.noBackup' });
  const bakName = `${SID}-prune-100.log`;
  const bakFile = path.join(h.analysis, bakName);
  const oldEntries = [{ ts: 2, stream: 'stdout', text: 'b' }, { ts: 1, stream: 'stdout', text: 'a' }];
  fs.writeFileSync(bakFile, oldEntries.map(x => JSON.stringify(x)).join('\n') + '\n');
  const logFile = path.join(h.logs, SID + '.log');
  const curEntries = [{ ts: 1, stream: 'stdout', text: 'a' }, { ts: 3, stream: 'stdout', text: 'c' }];
  fs.writeFileSync(logFile, curEntries.map(x => JSON.stringify(x)).join('\n') + '\n');
  const rr = await h.svc.restoreLogs({ serviceId: SID });
  assert.deepEqual(rr, { ok: true, file: bakName, rows: 3 });
  const lines = fs.readFileSync(logFile, 'utf8').trim().split('\n').map(JSON.parse);
  assert.deepEqual(lines.map(x => x.ts), [1, 2, 3]);
  assert.deepEqual(h.calls.discarded, [SID]);
  assert.deepEqual(h.calls.send[0], ['logs:invalidated', { serviceId: SID }]);
  assert.equal(h.calls.send[1][0], 'service:logBatch');
  assert.deepEqual(h.calls.send[1][1].entries.map(x => x.ts), [2, 3]);
  const ring = h.logBuf.get(SID);
  assert.deepEqual(ring.toArray().map(x => x.ts), [2, 3]);
  assert.deepEqual(h.calls.post, [{ cmd: 'invalidate', id: SID }]);
  assert.deepEqual(h.calls.audit.at(-1), ['agent.restoreLogs', `${SID} rows=3`]);
  /* 无 fts worker 时不 post */
  const h2 = mk({ ftsReady: false, ftsWorker: null });
  fs.writeFileSync(path.join(h2.analysis, bakName), JSON.stringify({ ts: 1, stream: 'stdout', text: 'x' }) + '\n');
  fs.writeFileSync(path.join(h2.logs, SID + '.log'), '');
  const r2 = await h2.svc.restoreLogs({ serviceId: SID });
  assert.equal(r2.ok, true);
  assert.equal(r2.rows, 1);
  assert.deepEqual(h2.calls.post, []);
  /* rollback */
  const hr = mk({ services: [{ id: SID, name: 'S', path: '/p' }], running: [[SID, { pid: 1 }]] });
  assert.deepEqual(hr.svc.rollback({ id: 'none' }), { ok: false, error: 'no target' });
  hr.db.agentProposals = [{ id: 'p1', action: 'restart-service', serviceId: 'gone', status: 'done' }];
  assert.deepEqual(hr.svc.rollback({ id: 'p1' }), { ok: false, error: 'service gone' });
  hr.db.agentProposals = [{ id: 'p2', action: 'restart-service', serviceId: SID, status: 'done' }];
  assert.deepEqual(hr.svc.rollback({ id: 'p2' }), { ok: true });
  assert.deepEqual(hr.calls.stop, [SID]);
  assert.equal(hr.calls.schedule.length, 1);
  assert.equal(hr.calls.schedule[0].ms, 800);
  hr.calls.schedule[0].fn();
  assert.deepEqual(hr.calls.launch, [SID]);
  assert.deepEqual(hr.calls.audit.at(-1), ['agent.rollback', 'restart-service']);
  const hr2 = mk({ services: [{ id: SID, name: 'S', path: '/p' }] });
  hr2.db.agentProposals = [{ id: 'p3', action: 'prune-logs', serviceId: SID, status: 'done' }];
  assert.deepEqual(hr2.svc.rollback({ id: 'p3' }), { ok: true });
  assert.deepEqual(hr2.calls.stop, []);
  /* decideFromIpc / listProposals */
  const hi = mk();
  assert.deepEqual(hi.svc.listProposals(), []);
  assert.deepEqual(await hi.svc.decideFromIpc(null), { ok: false, error: 'not pending' });
  hi.db.agentProposals = [{ id: 'p-ipc', action: 'prune-logs', serviceId: SID, status: 'pending', args: {} }];
  assert.equal(hi.svc.listProposals().length, 1);
  assert.deepEqual(await hi.svc.decideFromIpc({ id: 'p-ipc', approve: false }), { ok: true });
  assert.equal(hi.db.agentProposals[0].status, 'rejected');
});
