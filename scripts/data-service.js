/** [N51] 数据 / 服务管理 / 方案工作区 / 自检示例领域服务（自 main.js 迁出）：
 *  getDataPayload、service:save/archive/delete/getLogs/clearLogs、releaseServiceResources、
 *  profile:save/delete/apply（applyProfileById）、workspace:save/delete、system:selfcheck、examples:create
 *  （含 writeExampleProject/saveServiceDirect）。状态/主进程能力经 deps 注入；可选 fetchFn/platform/arch 供单测。
 *  IPC 注册由 registerIpc 承接（main.js P3 迁出；N60 补 audit/i18n/workspace:newWindow/migrate/e2e）。 */
const fs = require('fs');
const fsp = require('fs/promises');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { sanitizeDeep, maskSettings } = require('./util-lib.js');
const { normalizeService, normalizeProfile, normalizeWorkspace, isValidServiceId, uuid } = require('./normalize-lib.js');
const { topoSortServices } = require('./dep-lib.js');
const { RingBuffer } = require('./log-ring.js');

function createDataService(deps) {
  const {
    getDb, saveDb, hasCycle, t, auditLog,
    app, getPlugins, BUILTIN_TEMPLATES, lanHttpsFingerprint,
    healthState, fts, vault, running, urlState, ptyMod,
    logBuf, logWriteQ, logWriteDepth, logBatcher, errClusters, clusterDirty,
    llmSessions, healthTimers, healthTimeouts, healthGen, healthHistory,
    cancelAutoRestart, alertState, urlTail, lastMetrics, metricsHistory, metrics,
    exiting, stopServiceById, launchServiceById, killTree, broadcastStatus,
    whichSync, analysisDir, logsDir,
    loadI18n, resolvedLang, openNewWindow, e2e = false,
    fetchFn = (...a) => fetch(...a),
    platform = process.platform, arch = process.arch,
  } = deps;

  function getDataPayload() {
    const db = getDb();
    const urls = {};
    for (const [id, s] of urlState) urls[id] = [...s];
    return {
      services: db.services.filter(s => !s.archived),
      archived: db.services.filter(s => s.archived),
      terminals: db.terminals, settings: maskSettings(db.settings), profiles: db.profiles,
      workspaces: db.workspaces,
      templates: [...BUILTIN_TEMPLATES, ...(db.templates || [])],
      plugins: getPlugins() || [],
      platform, userDataPath: app.getPath('userData'),
      lanHttpsFp: (db.settings.lan || {}).https ? lanHttpsFingerprint() : null,   /* [LAN HTTPS] */
      version: app.getVersion(), ptyAvailable: !!ptyMod, urls,
      health: Object.fromEntries(healthState),
      ftsReady: fts.ready, ftsFatal: fts.fatal,
      vault: { initialized: !!vault.blob, unlocked: !!vault.key, names: vault.key ? Object.keys(vault.data.secrets) : [] },
      running: Object.fromEntries([...running.entries()].map(([id, r]) =>
        [id, { mode: r.mode, startedAt: r.startedAt, pid: r.pid, terminalId: r.terminalId, pty: !!r.pty }])),
    };
  }

  function saveService(svcRaw) {
    const db = getDb();
    const svc = sanitizeDeep(svcRaw);
    if (!svc || typeof svc !== 'object') return { ok: false, error: t('ed.errName') };
    if (svc.id && !isValidServiceId(svc.id)) delete svc.id;
    if (!svc.name || !svc.path) return { ok: false, error: t('ed.errName') };
    const now = Date.now();
    if (svc.id && db.services.some(s => s.id === svc.id)) {
      const idx = db.services.findIndex(s => s.id === svc.id);
      const old = db.services[idx];
      db.services[idx] = normalizeService(Object.assign({}, old, svc, { updatedAt: now }));
      if (hasCycle()) { db.services[idx] = old; return { ok: false, error: t('err.cycle') }; }
      saveDb(); auditLog('service.save', svc.name);
      return { ok: true, service: db.services[idx] };
    }
    const created = normalizeService(Object.assign({
      id: uuid(), icon: { type: 'letter', value: '' }, color: '', type: 'generic',
      commands: [], pinned: false, archived: false, note: '', tags: [], openUrl: '',
      dependsOn: [], health: { type: 'none', port: '', path: '/', interval: 5, timeout: 120, pluginName: '' },
      autoRestart: { enabled: false, maxRetries: 3, backoffSec: 5 },
      env: [], host: 'local', remote: { sshUser: '', sshHost: '', sshPort: 22, path: '' }, graph: null,
      createdAt: now, updatedAt: now,
    }, svc, { id: svc.id || uuid() }));
    db.services.push(created);
    if (hasCycle()) { db.services.pop(); return { ok: false, error: t('err.cycle') }; }
    saveDb(); auditLog('service.create', svc.name);
    return { ok: true, service: created };
  }

  function archiveService(p) {
    const db = getDb();
    const { id, archived } = p || {};
    const svc = db.services.find(s => s.id === id);
    if (!svc) return { ok: false, error: t('err.svcNotFound') };
    if (archived && running.has(id)) return { ok: false, error: t('err.running') };
    svc.archived = !!archived; svc.updatedAt = Date.now(); saveDb();
    auditLog('service.archive', `${svc.name} → ${archived}`);
    return { ok: true };
  }

  /* [Q-12] 服务级资源统一回收（原 service:delete 清理了 7 个 Map，漏掉 healthState/healthHistory/
     healthTimers/autoRestart/alertState/urlTail/lastMetrics/metrics.prev，反复增删服务缓慢累积泄漏） */
  function releaseServiceResources(id) {
    cancelAutoRestart(id);
    const ht = healthTimers.get(id);
    if (ht) { try { clearInterval(ht); } catch {} healthTimers.delete(id); }
    const hto = healthTimeouts.get(id);
    if (hto) { try { clearTimeout(hto); } catch {} healthTimeouts.delete(id); }
    healthGen.delete(id);
    healthTimeouts.delete(id);
    for (const m of [logBuf, logWriteQ, logWriteDepth, exiting, errClusters, clusterDirty, llmSessions, healthState, healthHistory, alertState, urlState, urlTail, lastMetrics, metricsHistory]) m.delete(id);
    logBatcher.discard(id);
    metrics.prev.delete(id);
  }

  function deleteService(p) {
    const db = getDb();
    const { id } = p || {};
    if (!isValidServiceId(id)) return { ok: false, error: 'invalid id' };
    const rec = running.get(id);
    if (rec) { rec.manual = true; cancelAutoRestart(id); killTree(rec.pid); running.delete(id); broadcastStatus(); }
    const before = db.services.length;
    const svc = db.services.find(s => s.id === id);
    db.services = db.services.filter(s => s.id !== id);
    for (const s of db.services) s.dependsOn = (s.dependsOn || []).filter(x => x !== id);
    for (const p2 of db.profiles) p2.serviceIds = p2.serviceIds.filter(x => x !== id);
    db.lastRunning = (db.lastRunning || []).filter(x => x !== id);
    releaseServiceResources(id);
    fsp.unlink(path.join(analysisDir(), id + '-chat.json')).catch(() => {});
    const logFile = isValidServiceId(id) ? path.join(logsDir(), id + '.log') : null;   /* [O-A2] 纵深防御（入口 :2886 已守卫，null 跳过照 :382 模式） */
    if (logFile) fsp.unlink(logFile).catch(() => {});
    fsp.unlink(path.join(analysisDir(), id + '.json')).catch(() => {});
    saveDb();
    if (svc) auditLog('service.delete', svc.name);
    return { ok: db.services.length < before };
  }

  function getServiceLogs(serviceId) {
    const r = logBuf.get(serviceId);
    return r ? r.toArray() : [];
  }

  function clearServiceLogs(serviceId) {
    logBuf.delete(serviceId);
    logBatcher.discard(serviceId);
    errClusters.delete(serviceId); clusterDirty.delete(serviceId);
    /* [R3-A-02] id 守卫（与下一行 .log sink 同规则）：analysis/<id>.json unlink 可 ..\ 逃逸删 */
    if (isValidServiceId(serviceId)) fsp.unlink(path.join(analysisDir(), String(serviceId) + '.json')).catch(() => {});
    fsp.writeFile((isValidServiceId(serviceId) ? path.join(logsDir(), String(serviceId) + '.log') : null), '').catch(() => {});
    return { ok: true };
  }

  /* ==================== 方案 / 工作区 ==================== */
  function saveProfile(pRaw) {
    const db = getDb();
    const p = sanitizeDeep(pRaw);
    if (!p || !p.name || !String(p.name).trim()) return { ok: false, error: t('pr.errName') };
    const np = normalizeProfile(p);
    if (p.id && db.profiles.some(x => x.id === p.id)) {
      const idx = db.profiles.findIndex(x => x.id === p.id);
      db.profiles[idx] = Object.assign({}, db.profiles[idx], np);
    } else db.profiles.push(np);
    saveDb(); auditLog('profile.save', np.name);
    return { ok: true, profile: np };
  }

  function deleteProfile(p) {
    const db = getDb();
    const { id } = p || {};
    const before = db.profiles.length;
    db.profiles = db.profiles.filter(x => x.id !== id);
    saveDb(); auditLog('profile.delete', '');
    return { ok: db.profiles.length < before };
  }

  /* [X-11] 抽出共享逻辑：IPC 与 REST /api/v1/profiles/apply 共用 */
  function applyProfileById(id, stopOthers) {
    const db = getDb();
    const p = db.profiles.find(x => x.id === id);
    if (!p) return { ok: false, error: t('err.profileNotFound') };
    const want = new Set(p.serviceIds.filter(sid => db.services.some(s => s.id === sid && !s.archived)));
    const stopped = [], started = [];
    /* [R3-B-03] 先检环后停服（原序：先停方案外再检环——环存在时停光不启动，失败放大成半破坏态） */
    const members = [...want].map(sid => db.services.find(s => s.id === sid));
    const { order, cycle } = topoSortServices(members);
    if (cycle) return { ok: false, error: t('err.cycle') };
    if (stopOthers !== false) for (const rid of [...running.keys()]) if (!want.has(rid)) { stopServiceById(rid); stopped.push(rid); }
    for (const sid of order) { if (running.has(sid)) continue; const r = launchServiceById(sid); if (r.ok) started.push(sid); }
    auditLog('profile.apply', `${p.name} (+${started.length}/-${stopped.length})`);
    return { ok: true, started, stopped };
  }

  function saveWorkspace(wRaw) {
    const db = getDb();
    const w = sanitizeDeep(wRaw);
    if (!w || !w.name || !String(w.name).trim()) return { ok: false, error: t('ws.errName') };
    const nw = normalizeWorkspace(w);
    const idx = db.workspaces.findIndex(x => x.id === nw.id);
    if (idx >= 0) db.workspaces[idx] = Object.assign({}, db.workspaces[idx], nw);
    else db.workspaces.push(nw);
    saveDb(); auditLog('workspace.save', nw.name);
    return { ok: true, workspace: nw };
  }

  function deleteWorkspace(p) {
    const db = getDb();
    const { id } = p || {};
    const before = db.workspaces.length;
    db.workspaces = db.workspaces.filter(x => x.id !== id);
    saveDb(); auditLog('workspace.delete', '');
    return { ok: db.workspaces.length < before };
  }

  /* ==================== 自检 / 示例（v7 D1 实修）/ 向导 ==================== */
  async function selfCheck() {
    const db = getDb();
    return {
      time: new Date().toISOString(), platform, arch, version: app.getVersion(),
      node: whichSync('node'), npm: whichSync('npm'), git: whichSync('git'), docker: whichSync('docker'),
      wsl: platform === 'win32' ? whichSync('wsl') : null,
      ssh: whichSync('ssh'), gh: whichSync('gh'),
      pwsh: whichSync('pwsh') || (fs.existsSync('C:\\Program Files\\PowerShell\\7\\pwsh.exe') ? 'C:\\Program Files\\PowerShell\\7\\pwsh.exe' : null),
      python: whichSync('python') || whichSync('python3'),
      pty: !!ptyMod, fts: fts.ready, terminals: db.terminals.length, curl: whichSync('curl'),
      ollama: await (async () => {
        try { const c = new AbortController(); const tt = setTimeout(() => c.abort(), 800);
          const r = await fetchFn('http://localhost:11434/api/tags', { signal: c.signal });
          clearTimeout(tt); return r.ok ? 'http://localhost:11434/v1' : null;
        } catch { return null; }
      })(),
    };
  }

  async function writeExampleProject(dir, files) {
    await fsp.mkdir(dir, { recursive: true });
    for (const [name, content] of Object.entries(files)) await fsp.writeFile(path.join(dir, name), content, 'utf8');
  }

  function saveServiceDirect(svc) {                    /* [v7] D1：直接保存（向导/示例复用 service:save 语义） */
    const db = getDb();
    const now = Date.now();
    const created = normalizeService(Object.assign({
      id: uuid(), icon: { type: 'letter', value: '' }, color: '', type: 'generic',
      commands: [], pinned: false, archived: false, note: '', tags: [], openUrl: '',
      dependsOn: [], health: { type: 'none', port: '', path: '/', interval: 5, timeout: 120, pluginName: '' },
      autoRestart: { enabled: false, maxRetries: 3, backoffSec: 5 },
      env: [], host: 'local', remote: { sshUser: '', sshHost: '', sshPort: 22, path: '' }, graph: null,
      createdAt: now, updatedAt: now,
    }, svc, { id: svc.id || uuid() }));
    db.services.push(created);
    if (hasCycle()) { db.services.pop(); return { ok: false, error: t('err.cycle') }; }
    saveDb();
    return { ok: true, service: created };
  }

  async function createExamples(parentDir) {
    if (!parentDir || typeof parentDir !== 'string') return { ok: false, error: t('ex.errDir') };
    let stat; try { stat = await fsp.stat(parentDir); } catch { return { ok: false, error: t('an.noAccess') }; }
    if (!stat.isDirectory()) return { ok: false, error: t('an.notDir') };
    const created = [];
    if (whichSync('node')) {
      const dir = path.join(parentDir, 'hello-node');
      await writeExampleProject(dir, {
        'package.json': JSON.stringify({ name: 'hello-node', version: '1.0.0', scripts: { start: 'node index.js' } }, null, 2),
        'index.js': `const http = require('http');\nhttp.createServer((q, s) => { s.end('LSM example: hello from node\\n'); }).listen(3100, () => console.log('listening on http://localhost:3100'));\n`,
      });
      const r = saveServiceDirect({ name: 'LSM 示例 · hello-node', path: dir, type: 'node',
        commands: [{ id: uuid(), name: '启动', cmd: 'node index.js', cmdType: 'npm', terminalId: '', enabled: true, exec: 'and' }],
        health: { type: 'http', port: 3100, path: '/' }, note: 'v6 首启向导创建的示例服务' });
      if (r.ok) created.push('hello-node');
    }
    const py = whichSync('python') || whichSync('python3');
    if (py) {
      const dir = path.join(parentDir, 'hello-python');
      await writeExampleProject(dir, {
        'app.py': `from http.server import BaseHTTPRequestHandler, HTTPServer\n\nclass H(BaseHTTPRequestHandler):\n    def do_GET(self):\n        self.send_response(200); self.end_headers(); self.wfile.write(b'LSM example: hello from python\\n')\n\nHTTPServer(('127.0.0.1', 3200), H).serve_forever()\n`,
      });
      const cmd = whichSync('python') ? 'python app.py' : 'python3 app.py';
      const r = saveServiceDirect({ name: 'LSM 示例 · hello-python', path: dir, type: 'python',
        commands: [{ id: uuid(), name: '启动', cmd, cmdType: 'python', terminalId: '', enabled: true, exec: 'and' }],
        health: { type: 'http', port: 3200, path: '/' }, note: 'v6 首启向导创建的示例服务' });
      if (r.ok) created.push('hello-python');
    }
    auditLog('examples.create', created.join(','));
    return { ok: true, created, dir: parentDir };
  }

  /* [N60] 主进程核心 IPC 迁入：审计、i18n、新窗口、migrate、e2e 钩子 */
  function getAudit() { const db = getDb(); return (db.audit || []).slice(0, 300); }
  function clearAudit() { const db = getDb(); db.audit = []; saveDb(); return { ok: true }; }
  function getI18n() { return { dict: loadI18n(), lang: resolvedLang() }; }
  function newWindow(wsId) { return openNewWindow(wsId || ''); }
  function migrateScan(pRaw) {
    const p = sanitizeDeep(pRaw) || {};
    const kind = String(p.kind || '');
    const arg = String(p.path || '');
    const defaults = {
      'pm2-dump': path.join(os.homedir(), '.pm2', 'dump.pm2'),
      'systemd': process.platform === 'linux' ? '/etc/systemd/system' : null,
    };
    const target = arg || defaults[kind] || '';
    if (!kind || (['pm2-ecosystem', 'compose', 'supervisor'].includes(kind) && !target)) return { ok: false, error: t('mg.errPath') };
    return new Promise(resolve => {
      const c = spawn(process.execPath, [path.join(__dirname, 'migrate-parse.js'), kind, target],
        { env: Object.assign({}, process.env, { ELECTRON_RUN_AS_NODE: '1' }), windowsHide: true });
      let out = '', err = '';
      c.stdout.on('data', d => { out += d; });
      c.stderr.on('data', d => { err += d; });
      c.on('error', e2 => resolve({ ok: false, error: e2.message }));
      c.on('close', () => {
        try { resolve(JSON.parse(out)); } catch { resolve({ ok: false, error: (err || out).slice(0, 300) }); }
      });
    });
  }
  function migrateImport(pRaw) {
    const items = (sanitizeDeep(pRaw) || {}).items || [];
    let n = 0;
    for (const it of items) {
      if (!it || !it.name || !it.cwd || !it.cmd) continue;
      const r = saveServiceDirect({ name: String(it.name).slice(0, 60), path: it.cwd, type: it.type || 'generic',
        commands: [{ id: uuid(), name: '启动', cmd: it.cmd, cmdType: 'generic', terminalId: '', enabled: true, exec: 'and' }],
        note: `导入自 ${it.source}`, health: it.port ? { type: 'tcp', port: it.port, path: '/' } : { type: 'none' } });
      if (r.ok) n++;
    }
    auditLog('migrate.import', `${n}/${items.length}`);
    return { ok: true, n };
  }
  function seedE2E(p) {
    return saveServiceDirect(Object.assign({ name: 'e2e-service', path: os.tmpdir(), commands: [{ id: uuid(), cmd: 'echo hi', cmdType: 'generic', enabled: true, exec: 'and' }] }, sanitizeDeep(p) || {}));
  }
  function seedE2EProposals(pRaw) {
    const db = getDb();
    const p = sanitizeDeep(pRaw) || {};
    const sid = (db.services.filter(s => !s.archived)[0] || {}).id || 'x';
    const action = p.action === 'prune-logs' ? 'prune-logs' : 'restart';   /* [N127 R272/R276] 可指定安全动作（prune-logs）供 PWA 批量审批 E2E，默认保持 restart */
    db.agentProposals = db.agentProposals || [];
    for (let i = 0; i < Math.min(10, +p.n || 2); i++)
      db.agentProposals.unshift({ id: `e2ep${i}-${Date.now()}`, action, serviceId: sid,
        reason: 'e2e batch', dryDesc: `e2e proposal ${i}`, status: 'pending', ts: Date.now() });
    saveDb(true);
    return { ok: true, n: Math.min(10, +p.n || 2) };
  }

  function seedE2EBenchLogs(pRaw) {     /* [N118 R296] E2E 双钩子：填充日志环（不落盘/不广播）供日志面板渲染与离线场景断言 */
    const p = sanitizeDeep(pRaw) || {};
    const n = Math.min(5000, Math.max(1, Number(p.n) || 100));
    const serviceId = String(p.serviceId || '').slice(0, 64) || ('e2e-bench-' + uuid().slice(0, 8));
    let ring = logBuf.get(serviceId);
    if (!ring) { ring = new RingBuffer(3000); logBuf.set(serviceId, ring); }
    const now = Date.now();
    for (let i = 0; i < n; i++) {
      const color = i % 3 === 0 ? '\x1b[32m' : i % 3 === 1 ? '\x1b[33m' : '';
      ring.push({ ts: now, stream: i % 5 === 0 ? 'stderr' : 'stdout', text: `${color}[bench] line ${i} ok\x1b[0m` });
    }
    return { ok: true, serviceId, n };
  }

  function registerIpc(ipcHandle) {     /* [N56] IPC 注册迁出 main.js（[N60] 主进程核心 IPC 收口） */
    ipcHandle('system:selfcheck', () => selfCheck());
    ipcHandle('examples:create', (e, parentDir) => createExamples(parentDir));
    ipcHandle('data:get', () => getDataPayload());
    ipcHandle('service:save', (e, svcRaw) => saveService(svcRaw));
    ipcHandle('service:archive', (e, p) => archiveService(p));
    ipcHandle('service:delete', (e, p) => deleteService(p));
    ipcHandle('service:getLogs', (e, serviceId) => getServiceLogs(serviceId));
    ipcHandle('service:clearLogs', (e, serviceId) => clearServiceLogs(serviceId));
    ipcHandle('profile:save', (e, pRaw) => saveProfile(pRaw));
    ipcHandle('profile:delete', (e, p) => deleteProfile(p));
    ipcHandle('profile:apply', (e, p) => applyProfileById((p || {}).id, (p || {}).stopOthers));
    ipcHandle('workspace:save', (e, wRaw) => saveWorkspace(wRaw));
    ipcHandle('workspace:delete', (e, p) => deleteWorkspace(p));
    ipcHandle('audit:get', () => getAudit());
    ipcHandle('audit:clear', () => clearAudit());
    ipcHandle('i18n:get', () => getI18n());
    ipcHandle('workspace:newWindow', (e, wsId) => newWindow(wsId));
    ipcHandle('migrate:scan', (e, pRaw) => migrateScan(pRaw));
    ipcHandle('migrate:import', (e, pRaw) => migrateImport(pRaw));
    if (e2e) {
      ipcHandle('e2e:seed', (e, p) => seedE2E(p));
      ipcHandle('e2e:seedProposals', (e, pRaw) => seedE2EProposals(pRaw));
      ipcHandle('e2e:benchLogs', (e, pRaw) => seedE2EBenchLogs(pRaw));
    }
  }

  return {
    getDataPayload, saveService, archiveService, deleteService, getServiceLogs, clearServiceLogs,
    releaseServiceResources, saveProfile, deleteProfile, applyProfileById, saveWorkspace, deleteWorkspace,
    selfCheck, saveServiceDirect, createExamples, getAudit, clearAudit, getI18n, newWindow,
    migrateScan, migrateImport, seedE2E, seedE2EProposals, seedE2EBenchLogs, registerIpc,
  };
}

module.exports = { createDataService };
