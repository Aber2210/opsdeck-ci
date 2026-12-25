/** [N35] 资源监控采样领域服务（自 main.js 迁出）：进程树快照（Win/Linux/mac）、CPU/内存采样与历史、
 *  自适应采样间隔、自调度定时器与代次守卫。
 *  主进程状态/回调经 deps 注入：getDb()、running(Map)、hasWindow()、SMOKE、send(ch,payload)、
 *  evalThresholdAlerts()；可选 now() 时钟注入（单测用，默认 Date.now）与 snapshotProcesses() 覆盖。
 *  Prometheus HTTP 服务（startMetricsServer，[N123] 自 main.js 归位）与 IPC 注册（metrics:history）。
 *  HTTP 服务依赖经 deps 注入：closeHttpServer/listenHttp（默认 scripts/http-lifecycle-lib.js）、
 *  coercePort/eqToken（默认 scripts/util-lib.js）、appVersion()（默认 ''）、healthState(Map，默认空表）。 */
const { spawn } = require('child_process');
const http = require('http');
const fs = require('fs');
const { closeHttpServer: defaultCloseHttp, listenHttp: defaultListenHttp } = require('./http-lifecycle-lib.js');
const { coercePort: defaultCoercePort, eqToken: defaultEqToken } = require('./util-lib.js');

function createMetricsService(deps) {
  const { getDb, running, hasWindow, SMOKE, send, evalThresholdAlerts } = deps;
  const nowMs = typeof deps.now === 'function' ? deps.now : Date.now;
  const closeHttpServer = typeof deps.closeHttpServer === 'function' ? deps.closeHttpServer : defaultCloseHttp;
  const listenHttp = typeof deps.listenHttp === 'function' ? deps.listenHttp : defaultListenHttp;
  const coercePort = typeof deps.coercePort === 'function' ? deps.coercePort : defaultCoercePort;
  const eqToken = typeof deps.eqToken === 'function' ? deps.eqToken : defaultEqToken;
  const appVersion = typeof deps.appVersion === 'function' ? deps.appVersion : () => '';
  const healthState = deps.healthState || new Map();

  const metrics = { timer: null, prev: new Map(), lastTs: 0, gen: 0 };
  const lastMetrics = new Map();
  const metricsHistory = new Map();

  function capture(file, args, timeoutMs = 8000) {
    return new Promise(resolve => {
      let out = '', done = false, timer = null, child;
      const fin = () => { if (done) return; done = true; if (timer) clearTimeout(timer); resolve(out); };
      try { child = spawn(file, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }); } catch { return resolve(''); }
      timer = setTimeout(() => { try { child.kill(); } catch {} fin(); }, timeoutMs);
      if (child.stdout) child.stdout.on('data', d => { if (out.length < 65536) out += d.toString(); });
      child.on('error', fin);
      child.on('close', fin);
    });
  }

  function metricsInterval() {          /* [D-02] 采样频率与规模解耦（PowerShell 采样有进程冷启动成本） */
    const n = running.size;
    return n >= 20 ? 15000 : n >= 5 ? 10000 : 5000;
  }
  function parsePsJson(s) { if (!s) return []; try { const j = JSON.parse(s); return Array.isArray(j) ? j : [j]; } catch { return []; } }
  async function snapshotWin() {
    /* [D-02] 合并为单条 CIM 查询（原每 5s 拉起 2 个 PowerShell 进程）：UserMode+KernelTime（100ns）直接折算 CPU 秒，
       语义与 Get-Process CPU 等价且免去第二次完整进程枚举 */
    const cim = await capture('powershell.exe', ['-NoProfile', '-Command',
      'Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,WorkingSetSize,UserModeTime,KernelModeTime | ConvertTo-Json -Compress']);
    if (!cim) return null;
    const map = new Map();
    for (const p of parsePsJson(cim)) {
      const pid = Number(p.ProcessId); if (!pid) continue;
      const cpuSecs = (Number(p.UserModeTime) || 0) / 1e7 + (Number(p.KernelModeTime) || 0) / 1e7;
      map.set(pid, { ppid: Number(p.ParentProcessId) || 0, mem: Number(p.WorkingSetSize) || 0, cpuSecs });
    }
    return map.size ? map : null;
  }
  function snapshotLinux() {
    const map = new Map();
    let dirs; try { dirs = fs.readdirSync('/proc'); } catch { return map; }
    for (const d of dirs) {
      if (!/^\d+$/.test(d)) continue;
      let st; try { st = fs.readFileSync(`/proc/${d}/stat`, 'utf8'); } catch { continue; }
      const close = st.lastIndexOf(')');
      if (close < 0) continue;
      const rest = st.slice(close + 2).split(' ');
      map.set(Number(d), { ppid: Number(rest[1]) || 0, cpuSecs: ((Number(rest[11]) || 0) + (Number(rest[12]) || 0)) / 100, mem: (Number(rest[21]) || 0) * 4096 });
    }
    return map;
  }
  async function snapshotMac() {
    const out = await capture('ps', ['-axo', 'pid=,ppid=,pcpu=,rss=']);
    if (!out) return null;
    const map = new Map();
    for (const line of String(out).split('\n')) {
      const m = line.trim().split(/\s+/);
      if (m.length < 4 || !Number(m[0])) continue;
      map.set(Number(m[0]), { ppid: Number(m[1]) || 0, cpuPct: Number(m[2]) || 0, mem: (Number(m[3]) || 0) * 1024 });
    }
    return map;
  }
  const snapshotProcesses = typeof deps.snapshotProcesses === 'function' ? deps.snapshotProcesses : async function snapshotProcesses() {
    if (process.platform === 'win32') return snapshotWin();
    if (process.platform === 'darwin') return snapshotMac();
    return snapshotLinux();
  };
  async function sampleMetrics() {
    try {
      if (!running.size || (!hasWindow() && !SMOKE)) return;
      const db = getDb();
      const targets = [];
      for (const [id, rec] of running) {
        if (!rec.pid) continue;
        const svc = db.services.find(s => s.id === id);
        if (svc && svc.host && svc.host !== 'local') continue;
        targets.push({ id, pid: rec.pid });
      }
      if (!targets.length) return;
      const snap = await snapshotProcesses();
      if (!snap || !snap.size) return;
      const now = nowMs();
      const dt = metrics.lastTs ? Math.max(0.5, (now - metrics.lastTs) / 1000) : 0;
      const children = new Map();
      for (const [pid, info] of snap) { if (!children.has(info.ppid)) children.set(info.ppid, []); children.get(info.ppid).push(pid); }
      const out = {};
      for (const tg of targets) {
        const stack = [tg.pid], seen = new Set(), pids = [];
        while (stack.length) {
          const p = stack.pop();
          if (seen.has(p) || !snap.has(p)) continue;
          seen.add(p); pids.push(p);
          const kids = children.get(p);
          if (kids) for (const k of kids) stack.push(k);
        }
        let mem = 0, cpuSecs = 0, cpuPct = null;
        for (const p of pids) {
          const i = snap.get(p);
          mem += i.mem || 0;
          if (i.cpuSecs != null) cpuSecs += i.cpuSecs;
          else if (i.cpuPct != null) cpuPct = (cpuPct || 0) + i.cpuPct;
        }
        let cpu = null;
        if (cpuPct != null) cpu = cpuPct;
        else if (dt > 0 && metrics.prev.has(tg.id)) cpu = ((cpuSecs - metrics.prev.get(tg.id)) / dt) * 100;
        metrics.prev.set(tg.id, cpuSecs);
        out[tg.id] = { cpu: cpu == null ? null : Math.max(0, Math.round(cpu * 10) / 10), mem: Math.round(mem / 1048576), procs: pids.length };
        lastMetrics.set(tg.id, out[tg.id]);
        const arr = metricsHistory.get(tg.id) || [];
        arr.push({ t: now, cpu: out[tg.id].cpu, mem: out[tg.id].mem });
        if (arr.length > 720) arr.splice(0, arr.length - 720);
        metricsHistory.set(tg.id, arr);
      }
      metrics.lastTs = now;
      send('service:metrics', out);
      evalThresholdAlerts();
    } catch {}
  }
  function startMetrics() {
    if (metrics.timer) return;
    const gen = ++metrics.gen;
    const tick = async () => {
      if (gen !== metrics.gen) return;
      try { await sampleMetrics(); } catch (e) { console.warn('[LSM] metrics:', e.message); }
      if (gen !== metrics.gen) return;   /* stop 后采样返回：不再续调度 */
      metrics.timer = setTimeout(tick, metricsInterval());   /* 自调度：interval 随规模自适应 */
    };
    metrics.timer = setTimeout(tick, metricsInterval());
  }
  function stopMetrics() { metrics.gen++; clearTimeout(metrics.timer); metrics.timer = null; metrics.lastTs = 0; }

  function registerIpc(ipcHandle) {     /* [N56] IPC 注册迁出 main.js */
    ipcHandle('metrics:history', () => Object.fromEntries(metricsHistory));
  }

  /* [N123] Prometheus /metrics HTTP 服务（自 main.js 归位）：串行重启链 + Bearer 鉴权 + 指标文本生成 */
  let metricsSrv = null;
  let metricsSrvChain = Promise.resolve();
  function startMetricsServer() {
    metricsSrvChain = metricsSrvChain.then(startMetricsServerNow, startMetricsServerNow)
      .catch(e => console.warn('[LSM] metrics 重启失败:', e.message));
    return metricsSrvChain;
  }
  async function startMetricsServerNow() {
    if (metricsSrv) { const old = metricsSrv; metricsSrv = null; await closeHttpServer(old); }
    const db = getDb();
    const cfg = (db && db.settings && db.settings.metrics) || {};
    if (!cfg.enabled) return;
    const host = cfg.bind === '0.0.0.0' ? '0.0.0.0' : '127.0.0.1';
    const port = coercePort(cfg.port, 9927);
    if (host === '0.0.0.0' && !cfg.token) console.warn('[LSM] /metrics 绑定 0.0.0.0 且未设 metrics.token——服务清单/健康对所有网段可见（docs/07）');
    const srv = http.createServer((req, res) => {
      if (req.url.split('?')[0] !== '/metrics') { res.writeHead(404); return res.end(); }
      /* [S-08] 可选 Bearer 鉴权：配置 settings.metrics.token 后启用（Prometheus scrape_config 原生支持 bearer_token） */
      if (cfg.token) {
        const got = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
        if (!eqToken(got, cfg.token)) {   /* [O-6] 摘要化常时比较（原长度前置泄漏令牌长度） */
          res.writeHead(403); return res.end('forbidden');
        }
      }
      const escL = s => String(s).replace(/([\\"]|\n)/g, c => c === '\n' ? '\\n' : '\\' + c);
      const L = ['# HELP lsm_info OpsDeck build info', '# TYPE lsm_info gauge',
        `lsm_info{version="${appVersion()}",platform="${process.platform}"} 1`];
      for (const [id] of running) {
        const svc = db.services.find(s => s.id === id);
        if (!svc) continue;
        const n = escL(svc.name), m = lastMetrics.get(id) || {}, hs = healthState.get(id);
        L.push(`lsm_service_up{name="${n}"} 1`,
          `lsm_service_health_ready{name="${n}"} ${hs === 'ready' ? 1 : 0}`,
          `lsm_service_health_state{name="${n}",state="${hs || 'off'}"} 1`,
          `lsm_service_cpu_percent{name="${n}"} ${m.cpu ?? 'NaN'}`,
          `lsm_service_mem_bytes{name="${n}"} ${m.mem ?? 0}`,
          `lsm_service_processes{name="${n}"} ${m.procs ?? 0}`);
      }
      res.writeHead(200, { 'Content-Type': 'text/plain; version=0.0.4; charset=utf-8' });
      res.end(L.join('\n') + '\n');
    });
    srv.on('error', e => console.warn('[LSM] metrics:', e.message));
    metricsSrv = srv;
    await listenHttp(srv, port, host);
  }

  return { metrics, lastMetrics, metricsHistory, metricsInterval, parsePsJson, snapshotProcesses, sampleMetrics, startMetrics, stopMetrics, registerIpc, startMetricsServer };
}

module.exports = { createMetricsService };
