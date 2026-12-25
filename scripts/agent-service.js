/** [N53] Agent 提案 / 动作 / 日志恢复与回滚领域服务（自 main.js 迁出）：
 *  异步命令捕获 `runCapture`/`portHolderPid`/`procInfoOf`、`AGENT_DRY`/`AGENT_SAFE_ACTIONS`/`AGENT_ACTIONS`、
 *  提案限频/去重/自动审批 `proposeAction`、决定与执行 `decideProposal`、
 *  日志恢复 `restoreLogs`（agent:restoreLogs）与回滚重启 `rollback`（agent:rollback）。
 *  状态/能力经 deps 注入：getDb/saveDb/uuid/sanitizeDeep/isValidServiceId/t/auditLog/send/pushLog、
 *  running/launchServiceById/stopServiceById/killTree、logBuf/logBatcher/logLimit/fts/analysisDir/logsDir，
 *  可选 spawnFn/platform/now/setTimeoutFn 供单测。IPC 注册仍留 main.js（P3 迁移）。 */
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const { spawn } = require('child_process');
const { RingBuffer } = require('./log-ring.js');

function createAgentService(deps) {
  const {
    getDb, saveDb, uuid, sanitizeDeep, isValidServiceId, t, auditLog, send, pushLog,
    running, launchServiceById, stopServiceById, killTree,
    logBuf, logBatcher, logLimit, fts, analysisDir, logsDir,
    spawnFn = (...a) => spawn(...a),
    platform = process.platform,
    now = () => Date.now(),
    setTimeoutFn = (fn, ms) => setTimeout(fn, ms),
  } = deps;

  const agentBucket = { n: 10, resetAt: 0 };
  function agentLimiter() {
    const ts = now();
    if (ts > agentBucket.resetAt) { agentBucket.n = 10; agentBucket.resetAt = ts + 60000; }
    return agentBucket.n-- > 0;
  }

  /* 异步命令捕获（替代 spawnSync：端口查询/进程命令行取证不再阻塞主进程） */
  function runCapture(cmd, args, timeoutMs = 8000) {
    return new Promise(resolve => {
      let out = '', done = false, timer = null, child;
      const finish = () => { if (done) return; done = true; if (timer) clearTimeout(timer); resolve(out); };
      try { child = spawnFn(cmd, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }); } catch { return resolve(''); }
      timer = setTimeout(() => { try { child.kill(); } catch {} finish(); }, timeoutMs);
      if (child.stdout) child.stdout.on('data', d => { if (out.length < 65536) out += d.toString(); });
      child.on('error', finish);
      child.on('close', finish);
    });
  }
  async function portHolderPid(port) {           /* 端口占用 PID（原两处 spawnSync netstat/lsof 合并） */
    try {
      if (platform === 'win32') {
        const out = await runCapture('cmd.exe', ['/d', '/c', `netstat -ano | findstr :${port} `]);
        const m = /\s(\d+)\s*$/.exec(String(out).split('\n')[0] || '');
        return m ? +m[1] : null;
      }
      const out = await runCapture('sh', ['-c', `lsof -t -i:${port}`]);
      return Number(String(out).trim().split('\n')[0]) || null;
    } catch { return null; }
  }
  async function procInfoOf(pid) {               /* 快照用：尽力取证被杀进程命令行（异步） */
    try {
      if (platform === 'win32') {
        const out = await runCapture('powershell.exe', ['-NoProfile', '-Command', `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").CommandLine`], 4000);
        return out.trim() || `pid ${pid}`;
      }
      const out = await runCapture('ps', ['-p', String(pid), '-o', 'args='], 4000);
      return out.trim() || `pid ${pid}`;
    } catch { return `pid ${pid}`; }
  }
  function svcName(id) { return (getDb().services.find(s => s.id === id) || {}).name || '-'; }

  const AGENT_DRY = {
    'restart-service': a => t('ag.dryRestart', { n: svcName(a.serviceId) }),
    'docker-restart': a => t('ag.dryDocker', { n: svcName(a.serviceId) }),
    'prune-logs': a => t('ag.dryPrune', { n: svcName(a.serviceId) }),
    'npm-install': a => t('ag.dryNpm', { n: svcName(a.serviceId) }),
    'kill-port': async a => {                       /* 真实模拟：找到将杀进程但不杀 */
      const port = Number((a || {}).port);
      if (!port) return t('ag.dryKill', { p: '?' });
      const pid = await portHolderPid(port);
      return pid ? t('ag.dryKillWho', { p: port, pid, cmd: (await procInfoOf(pid)).slice(0, 60) }) : t('ag.dryKillNone', { p: port });
    },
  };
  const AGENT_SAFE_ACTIONS = ['prune-logs'];   /* [S-12] 可自动执行的白名单子集（无损/有备份动作） */
  /* [v15.0.1/N37] 插件 perms 白名单过滤与 scanPlugins 已在 scripts/plugin-service.js。 */
  const AGENT_ACTIONS = {
    'restart-service': { label: '重启服务', run: (a) => { const db = getDb(); const svc = db.services.find(s => s.id === a.serviceId); if (!svc || !running.has(a.serviceId)) { if (svc) { launchServiceById(a.serviceId); return 'restarted'; } return 'not running'; } stopServiceById(a.serviceId); setTimeoutFn(() => launchServiceById(a.serviceId), 800); return 'restarted'; } },
    'docker-restart': { label: 'docker compose restart', run: (a) => { const db = getDb(); const svc = db.services.find(s => s.id === a.serviceId); if (!svc) return 'no service'; const cmd = 'docker compose restart'; spawnFn(platform === 'win32' ? 'cmd.exe' : 'bash', platform === 'win32' ? ['/d', '/c', cmd] : ['-lc', cmd], { cwd: svc.path, windowsHide: true }); return 'spawned'; } },
    'prune-logs': { label: '清理该服务日志', run: (a) => {
        const id = a.serviceId;
        const src = isValidServiceId(id) ? path.join(logsDir(), id + '.log') : null;   /* [O-A2] 纵深防御（照 pushLog :382 模式） */
        const bak = src ? path.join(analysisDir(), `${id}-prune-${now()}.log`) : null;
        try { if (src && fs.existsSync(src)) fs.copyFileSync(src, bak); } catch {}
        logBuf.delete(id);
        logBatcher.discard(id);
        if (src) fsp.writeFile(src, '').catch(() => {});
        return 'pruned (backed up)';
      } },
    'npm-install': { label: 'npm install', run: (a) => { const db = getDb(); const svc = db.services.find(s => s.id === a.serviceId); if (!svc) return 'no service'; const c = spawnFn(platform === 'win32' ? 'cmd.exe' : 'bash', platform === 'win32' ? ['/d', '/c', 'npm install'] : ['-lc', 'npm install'], { cwd: svc.path, windowsHide: true }); c.stdout.on('data', d => pushLog(a.serviceId, 'stdout', d.toString())); c.stderr.on('data', d => pushLog(a.serviceId, 'stderr', d.toString())); return 'spawned'; } },
    'kill-port': { label: '结束占用端口的进程', run: (a, p) => { if (p && p.snapshot && p.snapshot.killed) { killTree(p.snapshot.killed.pid); return `killed pid ${p.snapshot.killed.pid}`; } return 'no holder'; } },
  };

  async function proposeAction(source, serviceId, action, args, reason) {
    const db = getDb();
    const ag = db.settings.agent || {};
    if (!ag.enabled) return null;
    if (!(ag.whitelist || []).includes(action)) return null;
    if (!agentLimiter()) { auditLog('agent.ratelimit', action); return null; }   /* [warning 分诊] 限频器写好未接——LLM/日志风暴可刷爆提案列表（10 次/分） */
    db.agentProposals = db.agentProposals || [];
    if (db.agentProposals.some(p => p.status === 'pending' && p.action === action && p.serviceId === serviceId)) return null;
    const prop = { id: uuid(), ts: now(), source: String(source).slice(0, 40), serviceId: serviceId || null,
      action, args: sanitizeDeep(args) || {}, reason: String(reason || '').slice(0, 200),
      dryDesc: '', snapshot: null, status: 'pending' };
    /* 同步入队保持去重/限频原子性；dryDesc 的端口/命令行取证异步补全后再落盘广播 */
    db.agentProposals.unshift(prop);
    if (db.agentProposals.length > 20) db.agentProposals.length = 20;
    const dryFn = AGENT_DRY[action];
    if (dryFn) {
      try { prop.dryDesc = String(await Promise.resolve(dryFn(Object.assign({ serviceId }, args || {}))) ?? ''); } catch {}
    }
    saveDb();
    send('agent:proposals', db.agentProposals);
    /* [S-12] 自动执行仅限无损动作（prune-logs 有备份）；kill-port/npm-install 等即便 autoApprove
       也强制人工确认——被监控服务的日志内容可诱导模型/聚类提案（提示注入 RCE 链） */
    const safe = AGENT_SAFE_ACTIONS.includes(action);
    if (ag.autoApprove && (safe || prop.source === 'user')) return decideProposal(prop.id, true);
    if (ag.autoApprove && !safe) { prop.suppressedAutoApprove = true; saveDb(); send('agent:proposals', db.agentProposals); }
    return prop;
  }

  const decidingProposals = new Set();   /* 防并发决定同一提案（异步取证期间重复 IPC） */
  async function decideProposal(id, approve) {
    const db = getDb();
    const p = (db.agentProposals || []).find(x => x.id === id);
    if (!p || p.status !== 'pending') return { ok: false, error: 'not pending' };
    if (!approve) { p.status = 'rejected'; saveDb(); auditLog('agent.reject', `${p.action}`); send('agent:proposals', db.agentProposals); return { ok: true }; }
    if (decidingProposals.has(id)) return { ok: false, error: 'in progress' };
    decidingProposals.add(id);
    try {
      const fn = AGENT_ACTIONS[p.action];
      if (!fn) { p.status = 'failed'; p.result = 'unknown action'; saveDb(); return { ok: false, error: 'unknown action' }; }
      p.snapshot = {
        running: p.serviceId ? running.has(p.serviceId) : null,
        killed: null,
      };
      if (p.action === 'kill-port' && p.args && p.args.port) {
        /* 在 run 之前取证（run 之后进程已死）；端口查询/命令行取证异步 */
        const pid = await portHolderPid(Number(p.args.port));
        if (pid) p.snapshot.killed = { pid, cmdline: await procInfoOf(pid) };
      }
      if (p.action === 'restart-service' || p.action === 'docker-restart') {
        /* 与提议时刻相比状态剧变 → 需要再次人工确认（渲染端 dryDesc 仍显示，此处仅执行侧兜底记录） */
        p.gateAt = p.serviceId ? running.has(p.serviceId) : null;
      }
      p.status = 'done';
      p.result = String(await Promise.resolve(fn.run({ serviceId: p.serviceId, port: p.args && p.args.port }, p)) || '');
      p.execAt = now();
      saveDb();
      auditLog('agent.exec', `${p.action} ${p.serviceId || ''} → ${p.result}`);
      send('agent:proposals', db.agentProposals);
      return { ok: true, result: p.result };
    } finally { decidingProposals.delete(id); }
  }

  function decideFromIpc(pRaw) {
    const raw = sanitizeDeep(pRaw) || {};
    return decideProposal(String(raw.id || ''), !!raw.approve);
  }
  function listProposals() { return getDb().agentProposals || []; }

  async function restoreLogs(pRaw) {
    const id = String((sanitizeDeep(pRaw) || {}).serviceId || '');
    if (!id) return { ok: false, error: 'no service' };
    try {
      const baks = fs.readdirSync(analysisDir()).filter(f => f.startsWith(`${id}-prune-`) && f.endsWith('.log')).sort();
      if (!baks.length) return { ok: false, error: t('ag.noBackup') };
      const bak = path.join(analysisDir(), baks[baks.length - 1]);
      const parseLines = async p => (await fsp.readFile(p, 'utf8').catch(() => ''))
        .split('\n').filter(Boolean).map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
      const oldE = await parseLines(bak);
      const logFile = isValidServiceId(id) ? path.join(logsDir(), id + '.log') : null;   /* [F-01] 越界 id 拒绝落盘，仅恢复内存态 */
      const curE = logFile ? await parseLines(logFile) : [];
      /* 合并去重（ts+stream+文本前 80 字符为键）按 ts 升序——prune 后新日志不再被覆盖丢弃 */
      const seen = new Set(); const merged = [];
      for (const en of [...oldE, ...curE]) {
        const k = `${en.ts}|${en.stream}|${String(en.text).slice(0, 80)}`;
        if (seen.has(k)) continue;
        seen.add(k); merged.push(en);
      }
      merged.sort((a, b) => a.ts - b.ts);
      if (logFile) await fsp.writeFile(logFile, merged.map(x => JSON.stringify(x)).join('\n') + '\n', 'utf8');
      logBatcher.discard(id);                              /* 丢弃恢复前未发出的旧批次 */
      send('logs:invalidated', { serviceId: id });          /* 【D1】先清渲染态 */
      const replay = merged.slice(-logLimit);
      logBuf.set(id, RingBuffer.from(replay, logLimit));
      if (replay.length) send('service:logBatch', { serviceId: id, entries: replay });   /* ts 序单次批量重放 */
      if (fts.worker && fts.ready) fts.worker.postMessage({ cmd: 'invalidate', id });
      auditLog('agent.restoreLogs', `${id} rows=${merged.length}`);
      return { ok: true, file: baks[baks.length - 1], rows: merged.length };
    } catch (e2) { return { ok: false, error: e2.message }; }
  }

  function rollback(pRaw) {          /* 回滚=受影响服务重启（破坏性动作不可逆，如实声明） */
    const db = getDb();
    const p = (db.agentProposals || []).find(x => x.id === String((sanitizeDeep(pRaw) || {}).id || ''));
    if (!p || !p.serviceId) return { ok: false, error: 'no target' };
    const svc = db.services.find(s => s.id === p.serviceId);
    if (!svc) return { ok: false, error: 'service gone' };
    if (running.has(p.serviceId)) stopServiceById(p.serviceId);
    setTimeoutFn(() => launchServiceById(p.serviceId), 800);
    auditLog('agent.rollback', p.action);
    return { ok: true };
  }

  function registerIpc(ipcHandle) {     /* [N55] IPC 注册迁出 main.js */
    ipcHandle('agent:decide', (e, pRaw) => decideFromIpc(pRaw));
    ipcHandle('agent:proposals', () => listProposals());
    ipcHandle('agent:restoreLogs', (e, pRaw) => restoreLogs(pRaw));
    ipcHandle('agent:rollback', (e, pRaw) => rollback(pRaw));
  }

  return {
    AGENT_DRY, AGENT_SAFE_ACTIONS, AGENT_ACTIONS,
    runCapture, portHolderPid, procInfoOf, agentLimiter,
    proposeAction, decideProposal, decideFromIpc, listProposals, restoreLogs, rollback, registerIpc,
  };
}

module.exports = { createAgentService };
