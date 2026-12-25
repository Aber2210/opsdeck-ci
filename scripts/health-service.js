/** [N32] 健康探针/自愈领域服务（自 main.js 迁出）：health transition/broadcast、探活（http/tcp/plugin）、
 *  定时探测代次守卫、waitReady、自动重启退避与稳定计数复位。
 *  主进程状态/回调经 deps 注入：send、getService(id)、getPlugins()、pluginCall(name,svc)、isRunning(id)、
 *  isQuitting()、t、ensureClusters(id)、pushLog(id,stream,text)、notifyEvent(...)、evalEventAlerts(...)、
 *  proposeAction(...)、stopServiceById(id)、launchServiceById(id)。
 *  IPC 注册与告警引擎等跨域逻辑仍留 main.js。 */
const net = require('net');
const { spawn } = require('child_process');
const { coercePort } = require('./util-lib.js');

function createHealthService(deps) {
  const { send, getService, getPlugins, pluginCall, isRunning, isQuitting, t,
    ensureClusters, pushLog, notifyEvent, evalEventAlerts, proposeAction, stopServiceById, launchServiceById } = deps;
  const healthState = new Map();
  const healthHistory = new Map();    /* id -> [{t,state}]，状态迁移才记 */
  function healthTransition(id, state) {
    const arr = healthHistory.get(id) || [];
    if (arr.length && arr[arr.length - 1].state === state) return;
    arr.push({ t: Date.now(), state });
    if (arr.length > 500) arr.splice(0, arr.length - 500);
    healthHistory.set(id, arr);
  }
  const healthTimers = new Map();
  const healthGen = new Map();       /* 每次 start/stop 递增：异步 tick 返回后代次不符即放弃，防停止/重启后复活 */
  const healthTimeouts = new Map();  /* 首次 1.5s 探测 setTimeout 句柄（原未跟踪，stop 后仍可触发） */
  function broadcastHealth() { send('service:health', Object.fromEntries(healthState)); }
  function runProbeCmd(cmd, timeoutMs = 8000) {   /* 插件 probeCmd 异步执行：原 spawnSync 可阻塞主进程事件循环最长 8s */
    return new Promise(resolve => {
      const file = process.platform === 'win32' ? 'cmd.exe' : 'sh';
      const args = process.platform === 'win32' ? ['/d', '/c', cmd] : ['-c', cmd];
      let done = false, timer = null;
      const fin = ok => { if (done) return; done = true; if (timer) clearTimeout(timer); resolve(ok); };
      let child;
      try { child = spawn(file, args, { windowsHide: true, stdio: 'ignore' }); }
      catch { return resolve(false); }
      timer = setTimeout(() => { try { child.kill(); } catch {} fin(false); }, timeoutMs);
      child.on('error', () => fin(false));
      child.on('exit', code => fin(code === 0));
    });
  }
  function probeOnce(svc) {
    return new Promise(resolve => {
      const h = svc.health || {};
      const port = coercePort(h.port, 0);   /* [F-15] 再钳一道：非法/越界探活端口→0=不做探活（原 Number||80 漂移至 80/无效端口） */
      if (!port) { resolve(false); return; }
      const p = (h.path || '/').startsWith('/') ? (h.path || '/') : '/' + (h.path || '/');
      if (h.type === 'http') {
        const ctrl = new AbortController();
        const to = setTimeout(() => ctrl.abort(), 3000);
        fetch(`http://localhost:${port}${p}`, { signal: ctrl.signal, redirect: 'manual' })
          .then(() => { clearTimeout(to); resolve(true); })
          .catch(() => { clearTimeout(to); resolve(false); });
      } else if (h.type === 'tcp') {
        const s = net.connect({ host: 'localhost', port, timeout: 3000 });
        s.on('connect', () => { s.destroy(); resolve(true); });
        s.on('error', () => resolve(false));
        s.on('timeout', () => { s.destroy(); resolve(false); });
      } else if (h.type === 'plugin') {
        const st = (getPlugins() || []).find(x => x.name === h.pluginName);
        if (!st || st.status !== 'ok') return resolve(false);
        if (st.probeCmd) {
          runProbeCmd(st.probeCmd, 8000).then(ok => resolve(!!ok));
          return;
        }
        Promise.resolve(pluginCall(h.pluginName, svc)).then(v => resolve(!!v));
      } else resolve(true);
    });
  }
  function startHealth(id) {
    const svc = getService(id);
    if (!svc || !svc.health || svc.health.type === 'none') return;
    const intervalMs = Math.max(2, Math.min(60, Number(svc.health.interval) || 5)) * 1000;
    const timeoutMs = Math.max(10, Math.min(3600, Number(svc.health.timeout) || 120)) * 1000;
    stopHealth(id, true);
    const gen = (healthGen.get(id) || 0) + 1;
    healthGen.set(id, gen);
    healthState.set(id, 'probing'); healthTransition(id, 'probing'); broadcastHealth();
    ensureClusters(id);
    const started = Date.now();
    const tick = async () => {
      if (gen !== healthGen.get(id) || !isRunning(id)) { stopHealth(id); return; }
      const ok = await probeOnce(svc);
      if (gen !== healthGen.get(id) || !isRunning(id)) return;
      if (ok) {
        healthState.set(id, 'ready'); healthTransition(id, 'ready'); broadcastHealth();
        pushLog(id, 'system', t('log.healthOk'));
        notifyEvent('ready', svc, t('hs.ready'));
        stopHealth(id);
      } else if (Date.now() - started > timeoutMs) {
        healthState.set(id, 'timeout'); healthTransition(id, 'timeout'); broadcastHealth();
        pushLog(id, 'system', t('log.healthTimeout'));
        notifyEvent('healthTimeout', svc, t('hs.timeout'));
        stopHealth(id);
        evalEventAlerts('healthTimeout', svc);
        if (svc.type === 'docker') proposeAction('healthTimeout', id, 'docker-restart', {}, `健康超时：${svc.name}`).catch(() => {});
        const ar = svc.autoRestart;
        if (ar && ar.enabled && !isQuitting()) { stopServiceById(id); maybeAutoRestart(id, t('hs.timeout')); }
      }
    };
    healthTimers.set(id, setInterval(tick, intervalMs));
    healthTimeouts.set(id, setTimeout(tick, 1500));
  }
  function stopHealth(id, silent) {
    healthGen.set(id, (healthGen.get(id) || 0) + 1);
    clearInterval(healthTimers.get(id));
    healthTimers.delete(id);
    clearTimeout(healthTimeouts.get(id));
    healthTimeouts.delete(id);
    if (!silent) { healthTransition(id, 'off'); healthState.delete(id); broadcastHealth(); }
  }
  function waitReady(id, timeoutMs) {
    return new Promise(resolve => {
      const t0 = Date.now();
      const timer = setInterval(() => {
        if (healthState.get(id) === 'ready') { clearInterval(timer); resolve(true); }
        else if (!isRunning(id) || Date.now() - t0 > timeoutMs) { clearInterval(timer); resolve(false); }
      }, 500);
    });
  }
  /* ==================== 自愈 ==================== */
  const autoRestart = new Map();
  function cancelAutoRestart(id) {
    const st = autoRestart.get(id);
    if (st) { clearTimeout(st.timer); clearTimeout(st.stabilityTimer); autoRestart.delete(id); }
  }
  function maybeAutoRestart(id, reason) {
    if (isQuitting()) return;
    const svc = getService(id);
    if (!svc || !svc.autoRestart || !svc.autoRestart.enabled || svc.archived) return;
    const cfg = svc.autoRestart;
    const max = Math.max(1, Math.min(10, Number(cfg.maxRetries) || 3));
    const base = Math.max(1, Math.min(600, Number(cfg.backoffSec) || 5));
    let st = autoRestart.get(id);
    if (!st) { st = { retries: 0, timer: null, stabilityTimer: null }; autoRestart.set(id, st); }
    if (st.retries >= max) {
      pushLog(id, 'system', t('log.arExhausted', { n: max }));
      notifyEvent('autoRestart', svc, t('log.arExhausted', { n: max }));
      return;
    }
    const delay = base * Math.pow(2, st.retries);
    st.retries++;
    pushLog(id, 'system', t('log.arScheduled', { reason, n: st.retries, sec: delay }));
    notifyEvent('autoRestart', svc, t('log.arScheduledShort', { n: st.retries, sec: delay }));
    st.timer = setTimeout(async () => {
      /* [R3-C-01] 重启成功不清计数（原 delete→armStability 以 get||{retries:0} 重建，2^n 退避与上限不可达）；
         仅启动失败才终止自愈链，60s 稳定清零仍由 armStability 承担 */
      const r = launchServiceById(id);
      if (r.ok) armStability(id); else autoRestart.delete(id);
    }, delay * 1000);
  }
  function armStability(id) {
    const st = autoRestart.get(id) || { retries: 0, timer: null, stabilityTimer: null };
    autoRestart.set(id, st);
    clearTimeout(st.stabilityTimer);
    st.stabilityTimer = setTimeout(() => {
      if (isRunning(id) && autoRestart.has(id)) { autoRestart.get(id).retries = 0; pushLog(id, 'system', t('log.arReset')); }
    }, 60000);
  }
  return { healthState, healthHistory, healthTimers, healthGen, healthTimeouts, autoRestart,
    healthTransition, broadcastHealth, runProbeCmd, probeOnce, startHealth, stopHealth, waitReady,
    cancelAutoRestart, maybeAutoRestart, armStability };
}

module.exports = { createHealthService };
