/** [N34] 通知领域服务（自 main.js 迁出）：webhook（模板/供应商体/脱敏/出站校验/超时）、
 *  事件开关分发与 ntfy 推送。
 *  主进程状态/回调经 deps 注入：getDb()、resolveEnvValue(v)、outboundOk(url)、redactText(s)、
 *  pushLog(id,stream,text)、t(key,params)。
 *  IPC 注册（notify:test）仍留 main.js。 */
const os = require('os');

function createNotifyService(deps) {
  const { getDb, resolveEnvValue, outboundOk, redactText, pushLog, t, fetchFn = (...a) => fetch(...a) } = deps;

  function sendWebhook(event, svc, message, vars) {
    const db = getDb();
    const n = (db.settings || {}).notify || {};
    const url = resolveEnvValue(n.webhook && n.webhook.url);   /* [S-11 深化] 支持 ${SECRET:name} */
    if (!url || !outboundOk(url)) return;
    const origin = ((db.settings || {}).federation && db.settings.federation.name) || os.hostname();
    const tpl = (n.templates || {}).alert;
    let text;
    if (tpl && typeof tpl === 'string' && tpl.trim()) {
      const v = Object.assign({ host: origin, service: svc ? svc.name : '', event, message, ts: new Date().toISOString() }, vars || {});
      text = String(tpl).replace(/\{(\w+)\}/g, (m0, k) => (k in v && v[k] != null) ? String(v[k]) : m0);
    } else {
      text = `[LSM@${origin}]${svc ? ' ' + svc.name : ''} ${message}`;
    }
    text = redactText(text);
    const p = (n.webhook && n.webhook.provider) || 'generic';
    const body = p === 'slack' ? { text }
      : (p === 'dingtalk' || p === 'wecom') ? { msgtype: 'text', text: { content: text } }
      : { event, service: svc ? svc.name : '', message: text, ts: Date.now() };
    const ctrl = new AbortController();
    const to = setTimeout(() => ctrl.abort(), 5000);
    fetchFn(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: ctrl.signal })
      .then(() => { clearTimeout(to); if (svc) pushLog(svc.id, 'system', t('nt.sent')); })
      .catch(() => { clearTimeout(to); if (svc) pushLog(svc.id, 'system', t('nt.fail')); });
  }
  function notifyEvent(event, svc, message) {
    const db = getDb();
    const n = (db.settings || {}).notify;
    if (!n || !n.events || !n.events[event]) return;
    sendWebhook(event, svc, message);
  }
  /* DEFAULT_SETTINGS.notify 含 ntfy: { url: 'https://ntfy.sh', topic: '', token: '' }, templates: {} */
  function sendNtfy(title, message) {
    const db = getDb();
    const n = ((db.settings || {}).notify || {}).ntfy;
    if (!n || !n.topic) return;
    const headers = { Title: 'LSM ' + title, Tags: 'rotating_light' };
    if (n.token) headers.Authorization = 'Basic ' + Buffer.from(':' + resolveEnvValue(n.token)).toString('base64');   /* [S-11 深化] */
    const u = String(resolveEnvValue(n.url) || 'https://ntfy.sh').replace(/\/+$/, '') + '/' + encodeURIComponent(n.topic);
    if (!outboundOk(u)) return;   /* [R309] */
    fetchFn(u, { method: 'POST', headers, body: redactText(String(message)), signal: AbortSignal.timeout(6000) }).catch(() => {});
  }

  return { sendWebhook, notifyEvent, sendNtfy };
}

module.exports = { createNotifyService };
