/** [N126 R214] 审计 SIEM 旁路转发纯函数/转发器（默认关闭）：
 *  - RFC5424 syslog（Node 内置 dgram/UDP，无新依赖）与 OTLP/HTTP JSON（审计日志体）
 *  - 脱敏截断、severity 映射与 minSeverity 过滤、有界队列与丢弃/失败计数
 *  - 所有 I/O（sendUdp/fetchFn/schedule）经 deps 注入，便于单测与默认关闭 */
const SEVERITIES = { emerg: 0, alert: 1, crit: 2, err: 3, warning: 4, notice: 5, info: 6, debug: 7 };
const OTLP_SEV_TEXT = { emerg: 'FATAL', alert: 'FATAL', crit: 'ERROR', err: 'ERROR', warning: 'WARN', notice: 'INFO', info: 'INFO', debug: 'DEBUG' };
const OTLP_SEV_NUM = { FATAL: 21, ERROR: 17, WARN: 13, INFO: 9, DEBUG: 5 };

/** 归一 observability.siem 设置（缺省关闭；syslog 默认 UDP 514；OTLP 需显式 url） */
function normalizeSiemConfig(settings) {
  const raw = (((settings || {}).observability || {}).siem) || {};
  const portNum = Number(raw.port);
  const facilityNum = Number(raw.facility);
  const mode = raw.mode === 'otlp' ? 'otlp' : 'syslog';
  return {
    enabled: !!raw.enabled,
    mode,
    host: String(raw.host || '').trim().slice(0, 255),
    port: Number.isFinite(portNum) && portNum > 0 && portNum <= 65535 ? Math.floor(portNum) : 514,
    url: String(raw.url || '').trim().slice(0, 2048),
    minSeverity: Object.prototype.hasOwnProperty.call(SEVERITIES, raw.minSeverity) ? raw.minSeverity : 'info',
    service: String(raw.service || 'lsm').trim().slice(0, 64) || 'lsm',
    facility: Number.isInteger(facilityNum) && facilityNum >= 0 && facilityNum <= 23 ? facilityNum : 13,
  };
}

/** 审计 action → syslog severity 名称（保守映射：删除/拒绝/失败记 warning，认证/审批类记 notice） */
function actionSeverity(action) {
  const a = String(action || '').toLowerCase();
  if (/(fatal|crash)/.test(a)) return 'crit';
  if (/(fail|error|reject|deny|blocked|missing|delete|remove|rollback)/.test(a)) return 'warning';
  if (/(auth|login|logout|vault|approve|token|secret|unlock)/.test(a)) return 'notice';
  return 'info';
}

/** 脱敏 + 控制字符归一 + 截断（默认 200 字符，末尾 … 表示截断） */
function redactSiemDetail(detail, maxLen = 200) {
  let s = String(detail ?? '').replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ');
  s = s.replace(/((?:token|password|passwd|secret|authorization|api[_-]?key|passphrase|pin)\s*[:=]\s*)[^\s,;]+/gi, '$1***');
  s = s.replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, '$1***');
  const lim = Math.max(1, Number(maxLen) || 200);
  return s.length > lim ? s.slice(0, lim - 1) + '…' : s;
}

/** RFC5424 syslog 行：<PRI>1 TIMESTAMP HOSTNAME APP-NAME PROCID MSGID SD MSG */
function formatRfc5424(entry, opts = {}) {
  const sevName = Object.prototype.hasOwnProperty.call(SEVERITIES, entry && entry.severity) ? entry.severity : actionSeverity(entry && entry.action);
  const facility = Number.isInteger(opts.facility) && opts.facility >= 0 && opts.facility <= 23 ? opts.facility : 13;
  const pri = facility * 8 + SEVERITIES[sevName];
  const ts = new Date((entry && entry.ts) || opts.now || Date.now()).toISOString();
  const host = String(opts.hostname || 'localhost').replace(/[^\x21-\x7e]/g, '_').slice(0, 255) || 'localhost';
  const app = String(opts.appName || 'lsm').replace(/[^\x21-\x7e]/g, '_').slice(0, 48) || 'lsm';
  const action = String((entry && entry.action) || '').replace(/[^\x21-\x7e]/g, '_').slice(0, 64);
  const actor = String((entry && entry.actor) || 'local').replace(/[^\x21-\x7e]/g, '_').slice(0, 64);
  const detail = redactSiemDetail(entry && entry.detail, 200).replace(/[\\"]/g, '\\$&');
  return `<${pri}>1 ${ts} ${host} ${app} - - - action="${action}" actor="${actor}" detail="${detail}"`;
}

/** OTLP/HTTP JSON 审计日志体（POST /v1/logs 兼容结构） */
function toOtlpAuditBody(service, entries) {
  return {
    resourceLogs: [{
      resource: { attributes: [{ key: 'service.name', value: { stringValue: String(service || 'lsm') } }] },
      scopeLogs: [{
        scope: { name: 'lsm.audit' },
        logRecords: (entries || []).map(e => {
          const sev = actionSeverity(e && e.action);
          const text = OTLP_SEV_TEXT[sev] || 'INFO';
          return {
            timeUnixNano: String(((e && e.ts) || Date.now()) * 1e6),
            severityNumber: OTLP_SEV_NUM[text] || 9,
            severityText: text,
            body: { stringValue: `action=${(e && e.action) || ''} actor=${(e && e.actor) || 'local'} detail=${redactSiemDetail(e && e.detail, 200)}` },
            attributes: [
              { key: 'audit.action', value: { stringValue: String((e && e.action) || '') } },
              { key: 'audit.actor', value: { stringValue: String((e && e.actor) || 'local') } },
            ],
          };
        }),
      }],
    }],
  };
}

/** 默认 UDP 发送器（dgram 注入便于测试；每次单包短连接，失败返回 false） */
function createUdpSender(dgramMod) {
  return (text, host, port) => new Promise(resolve => {
    let sock = null;
    try {
      sock = dgramMod.createSocket('udp4');
      const buf = Buffer.from(String(text), 'utf8');
      sock.send(buf, 0, buf.length, port, host, err => { try { sock.close(); } catch {} resolve(!err); });
    } catch { try { if (sock) sock.close(); } catch {} resolve(false); }
  });
}

/** 审计 SIEM 转发器：enabled/mode/target 未配置时不入队；队列满或发送失败计 dropped */
function createSiemForwarder(deps = {}) {
  const getConfig = deps.getConfig || (() => ({}));
  const sendUdp = deps.sendUdp || (async () => false);
  const fetchFn = deps.fetchFn || null;
  const schedule = deps.schedule || (fn => setTimeout(fn, 0));
  const logger = deps.logger || console;
  const hostname = deps.hostname || 'localhost';
  const appName = deps.appName || 'lsm';
  const maxQueue = Number.isInteger(deps.maxQueue) && deps.maxQueue > 0 ? deps.maxQueue : 500;
  const maxBatch = Number.isInteger(deps.maxBatch) && deps.maxBatch > 0 ? deps.maxBatch : 50;
  const now = deps.now || (() => Date.now());
  const queue = [];
  let sent = 0, dropped = 0, timer = null;

  function config() { return normalizeSiemConfig(getConfig()); }

  function flush() {
    timer = null;
    const cfg = config();
    if (!queue.length) return Promise.resolve();
    if (cfg.mode === 'syslog') {
      if (!cfg.host) { dropped += queue.length; queue.length = 0; return Promise.resolve(); }
      const batch = queue.splice(0, queue.length);
      const opts = { facility: cfg.facility, hostname, appName, now: now() };
      return Promise.all(batch.map(entry => Promise.resolve()
        .then(() => sendUdp(formatRfc5424(entry, opts), cfg.host, cfg.port))
        .then(ok => { if (ok) sent++; else dropped++; })
        .catch(() => { dropped++; })));
    }
    if (!cfg.url || !fetchFn) { dropped += queue.length; queue.length = 0; return Promise.resolve(); }
    const batch = queue.splice(0, maxBatch);
    return Promise.resolve()
      .then(() => fetchFn(cfg.url, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify(toOtlpAuditBody(cfg.service, batch)),
      }))
      .then(res => { if (res && res.ok) sent += batch.length; else { dropped += batch.length; logger.warn('[LSM-SIEM] OTLP 转发失败'); } })
      .catch(e => { dropped += batch.length; logger.warn('[LSM-SIEM] OTLP 转发异常：', e && e.message); });
  }

  function scheduleFlush() {
    if (timer || typeof schedule !== 'function') return;
    timer = schedule(() => { flush(); });
    if (timer && typeof timer.unref === 'function') timer.unref();
  }

  function forward(input, detail, actor) {
    try {
      const cfg = config();
      if (!cfg.enabled) return false;
      const entry = (input && typeof input === 'object')
        ? { ts: input.ts || now(), actor: input.actor || 'local', action: input.action || '', detail: input.detail ?? '' }
        : { ts: now(), actor: actor || 'local', action: String(input || ''), detail: detail ?? '' };
      const sev = actionSeverity(entry.action);
      if (SEVERITIES[sev] > SEVERITIES[cfg.minSeverity]) return false;
      if (cfg.mode === 'otlp' ? (!cfg.url || !fetchFn) : !cfg.host) return false;
      if (queue.length >= maxQueue) { dropped++; return false; }
      queue.push(entry);
      scheduleFlush();
      return true;
    } catch { dropped++; return false; }
  }

  return {
    forward,
    flush,
    stats: () => ({ queued: queue.length, sent, dropped, maxQueue }),
    config,
  };
}

module.exports = {
  normalizeSiemConfig, actionSeverity, redactSiemDetail, formatRfc5424,
  toOtlpAuditBody, createUdpSender, createSiemForwarder,
  SEVERITIES, OTLP_SEV_TEXT,
};
