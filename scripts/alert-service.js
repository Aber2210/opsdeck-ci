/** [N33] 告警引擎领域服务（自 main.js 迁出）：阈值/事件求值、冷却与静默、告警历史、
 *  通知联动（webhook/ntfy）、重启动作与联邦告警广播。
 *  主进程状态/回调经 deps 注入：getDb()、saveDb()、auditLog(action,detail)、t(key,params)、
 *  pushLog(id,stream,text)、errClusters、ensureClusters(id)、isRunning(id)、runningIds()、
 *  getMetricsHistory()、getLastMetrics()、sendWebhook(event,svc,message,vars)、sendNtfy(title,message)、
 *  isQuitting()、stopServiceById(id)、launchServiceById(id)、getFedSock()、fedSign(obj)、fedSelfName()。
 *  IPC 注册（slo:get / alerts:*）与其它跨域逻辑仍留 main.js。 */
const { alertCondText, evalNodeMetric, evalNodeEvent, parseAlertExpr, sloSnapshot } = require('./alert-lib.js');
const { redactText, sanitizeDeep } = require('./util-lib.js');

function createAlertService(deps) {
  const { getDb, saveDb, auditLog, t, pushLog, errClusters, ensureClusters,
    isRunning, runningIds, getMetricsHistory, getLastMetrics, healthHistory, running,
    sendWebhook, sendNtfy, isQuitting, stopServiceById, launchServiceById,
    getFedSock, fedSign, fedSelfName } = deps;
  const alertState = new Map();

  function alertTargets(al) {
    if (al.serviceId === '*') return runningIds();
    return isRunning(al.serviceId) ? [al.serviceId] : [];
  }
  function isSilenced(al, now) {
    const db = getDb();
    return now < (+al.silenceUntil || 0) || now < (+((db.settings || {}).alertsMutedUntil) || 0);
  }
  function alertHistoryPush(kind, al, names, cond) {
    const db = getDb();
    const targets = alertTargets(al);
    let hint = null;
    for (const id of targets) {
      const m = errClusters.get(id) || ensureClusters(id);
      const top = [...m.values()].sort((a, b) => b.count - a.count)[0];
      if (top) { hint = top.sample.slice(0, 80); break; }
    }
    db.alertHistory = db.alertHistory || [];
    db.alertHistory.unshift({ ts: Date.now(), id: al.id, name: al.name, kind, services: String(names).slice(0, 120), cond: String(cond).slice(0, 120), hint: hint ? String(hint) : null });
    if (db.alertHistory.length > 500) db.alertHistory.length = 500;
    saveDb();
  }
  function fireAlert(al, targets, names, cond) {
    const now = Date.now();
    if (isSilenced(al, now)) {
      for (const id of targets) pushLog(id, 'system', t('al.suppressed', { name: al.name }));
      return;
    }
    const msg = `${t('al.fired')}：${names} ${cond}`;
    if (al.actions && al.actions.notify) sendWebhook('alert', null, msg, { name: al.name, cond, metric: al.metric || '', value: al.threshold ?? '' });
    if (typeof sendNtfy === 'function') sendNtfy('alert', msg);
    for (const id of targets) pushLog(id, 'system', `🚨 ${msg}`);
    alertHistoryPush('fire', al, names, cond);
    auditLog('alert.fire', `${al.name} · ${names}`);
    if (al.actions && al.actions.restart && !isQuitting()) {
      for (const id of targets) { pushLog(id, 'system', t('al.restartBy')); stopServiceById(id); launchServiceById(id); }
    }
    /* [v15.0.1 修复] 联邦告警广播原为模块顶层游离块（引用 fireAlert 的参数，必然 ReferenceError 被吞），归位于此 */
    /* [O-4] 出站文本过 redactText；discoverable=false 时停发（发现与告警广播同门） */
    try {
      const db = getDb();
      const fedSock = getFedSock && getFedSock();
      if (fedSock && (db.settings.federation || {}).discoverable !== false) {
        const fmsg = fedSign({ app: 'lsm-alert', v: 1, origin: fedSelfName(), ts: Date.now(), text: redactText(`${t('al.fired')}：${names} ${cond}`) });
        fedSock.setBroadcast(true); fedSock.send(fmsg, 0, fmsg.length, 9930, '255.255.255.255', () => {});
      }
    } catch (e) { console.warn('[LSM] fed alert broadcast:', e.message); }
  }

  function evalThresholdAlerts() {
    const db = getDb();
    const alerts = ((db.settings || {}).alerts || []).filter(a => a && a.enabled !== false && a.ast && !a.astHasEvent);
    const now = Date.now();
    const metricsHistory = getMetricsHistory();
    for (const al of alerts) {
      let st = alertState.get(al.id);
      if (!st) { st = { active: false, lastFire: 0 }; alertState.set(al.id, st); }
      const targets = alertTargets(al);
      if (!targets.length) {
        if (st.active) {                                    /* [v7] D4：空 Targets 退激活也发恢复 */
          st.active = false;
          if (al.actions && al.actions.notify) sendWebhook('alert', null, `${t('al.recovered')}：${al.name}（${alertCondText(al)}）`);
          alertHistoryPush('recover', al, '-', alertCondText(al));
        }
        continue;
      }
      const need = Math.max(1, Math.ceil((al.sustain || 30) / 5));
      let breached = false;
      for (const id of targets) if (evalNodeMetric(al.ast, id, need, metricsHistory)) { breached = true; break; }
      const names = targets.map(id => (db.services.find(s => s.id === id) || {}).name).filter(Boolean).join('、') || '-';
      const cond = alertCondText(al);
      if (breached && !st.active) {
        if (now - st.lastFire >= (Number(al.cooldownSec) || 300) * 1000 && !isSilenced(al, now)) {
          st.active = true; st.lastFire = now;
          fireAlert(al, targets, names, cond);
        }
      } else if (!breached && st.active) {
        st.active = false;
        if (al.actions && al.actions.notify) sendWebhook('alert', null, `${t('al.recovered')}：${names} ${cond.split(' for ')[0]}`);
        for (const id of targets) pushLog(id, 'system', `${t('al.recovered')}（${cond}）`);
        alertHistoryPush('recover', al, names, cond);
        auditLog('alert.recover', `${al.name} · ${names}`);
      }
    }
  }
  function evalEventAlerts(metric, svc) {
    const db = getDb();
    const alerts = ((db.settings || {}).alerts || []).filter(a => a && a.enabled !== false && a.ast && a.astHasEvent);
    const now = Date.now();
    const lastMetrics = getLastMetrics();
    for (const al of alerts) {
      if (al.serviceId !== '*' && al.serviceId !== svc.id) continue;
      let st = alertState.get(al.id);
      if (!st) { st = { active: false, lastFire: 0 }; alertState.set(al.id, st); }
      if (now - st.lastFire < (Number(al.cooldownSec) || 300) * 1000) continue;
      if (!evalNodeEvent(al.ast, svc.id, metric, lastMetrics)) continue;
      st.lastFire = now;
      fireAlert(al, [svc.id], svc.name, alertCondText(al));
    }
  }

  function parseAlert(src) {              /* [N57] alerts:parse IPC 迁出 main.js */
    const r = parseAlertExpr(String(src || ''));
    return r.ok ? { ok: true, sustain: r.sustain, hasEvent: r.hasEvent } : { ok: false, error: r.error };
  }
  function muteAlert(p) {                 /* [N57] alerts:mute IPC 迁出 main.js */
    const db = getDb();
    const { id, ms } = sanitizeDeep(p) || {};
    const until = ms > 0 ? Date.now() + ms : 0;
    if (id === '*') { db.settings.alertsMutedUntil = until; saveDb(); return { ok: true, until }; }
    const al = (db.settings.alerts || []).find(a => a.id === id);
    if (!al) return { ok: false, error: t('al.notFound') };
    al.silenceUntil = until; saveDb();
    return { ok: true, until };
  }
  function registerIpc(ipcHandle) {       /* [N57] IPC 注册迁出 main.js */
    ipcHandle('slo:get', () => sloSnapshot(healthHistory, running, Date.now()));
    ipcHandle('alerts:parse', (e, src) => parseAlert(src));
    ipcHandle('alerts:history', () => (getDb().alertHistory || []).slice(0, 200));
    ipcHandle('alerts:historyClear', () => { const db = getDb(); db.alertHistory = []; saveDb(); return { ok: true }; });
    ipcHandle('alerts:mute', (e, p) => muteAlert(p));
  }

  return { alertState, alertTargets, isSilenced, alertHistoryPush, fireAlert, evalThresholdAlerts, evalEventAlerts,
    parseAlert, muteAlert, registerIpc };
}

module.exports = { createAlertService };
