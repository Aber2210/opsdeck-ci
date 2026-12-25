/** [N123 R318] LTS 13.x ↔ 15.0 数据形状双向校验（纯函数，fixture 单测）。
 *  upgradeFrom13：按 15.0 启动归一规则补齐默认字段并归一服务/方案/工作区/联邦方案；
 *  projectTo13：验证 15.0 形状并剥离 15.0 扩展字段，用于双向形状兼容检查（非运行时降级写盘）。 */
const { DEFAULT_SETTINGS, DEFAULT_HOTKEYS, normalizeService, normalizeProfile, normalizeWorkspace, normalizeFedProfile, normalizeCard } = require('./normalize-lib.js');

const V15_ONLY_TOP = ['alertHistory', 'audit', 'fedProfiles', 'syncQueue', 'agentProposals'];
const V15_ONLY_SETTINGS = ['observability'];
const ARRAY_KEYS = ['services', 'terminals', 'profiles', 'workspaces', 'templates', 'history', 'lastRunning', 'alertHistory', 'audit', 'fedProfiles', 'syncQueue', 'agentProposals'];

function checkCore(raw) {
  const issues = [];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, issues: ['db 必须是对象'] };
  for (const k of ['services', 'terminals']) if (!Array.isArray(raw[k])) issues.push(`${k} 必须为数组`);
  for (const k of ARRAY_KEYS) if (raw[k] != null && !Array.isArray(raw[k])) issues.push(`${k} 必须为数组`);
  if (raw.settings != null && (typeof raw.settings !== 'object' || Array.isArray(raw.settings))) issues.push('settings 必须为对象');
  if (raw.pluginPins != null && (typeof raw.pluginPins !== 'object' || Array.isArray(raw.pluginPins))) issues.push('pluginPins 必须为对象');
  return { ok: issues.length === 0, issues };
}

function upgradeFrom13(raw) {
  const chk = checkCore(raw);
  if (!chk.ok) return { ok: false, direction: '13->15', issues: chk.issues };
  const base = raw.settings || {};
  const settings = Object.assign({}, DEFAULT_SETTINGS, base, {
    hotkeys: Object.assign({}, DEFAULT_HOTKEYS, base.hotkeys || {}),
    sync: Object.assign({}, DEFAULT_SETTINGS.sync, base.sync || {}),
    notify: Object.assign({}, DEFAULT_SETTINGS.notify, base.notify || {}, {
      webhook: Object.assign({}, DEFAULT_SETTINGS.notify.webhook, (base.notify || {}).webhook || {}),
      events: Object.assign({}, DEFAULT_SETTINGS.notify.events, (base.notify || {}).events || {}),
    }),
    crash: Object.assign({}, DEFAULT_SETTINGS.crash, base.crash || {}),
    configRepo: Object.assign({}, DEFAULT_SETTINGS.configRepo, base.configRepo || {}),
    metrics: Object.assign({}, DEFAULT_SETTINGS.metrics, base.metrics || {}),
    lan: Object.assign({}, DEFAULT_SETTINGS.lan, base.lan || {}),
    api: Object.assign({}, DEFAULT_SETTINGS.api, base.api || {}),
    configService: Object.assign({}, DEFAULT_SETTINGS.configService, base.configService || {}),
    market: Object.assign({}, DEFAULT_SETTINGS.market, base.market || {}),
    federation: Object.assign({}, DEFAULT_SETTINGS.federation, base.federation || {}),
    ssrf: Object.assign({}, DEFAULT_SETTINGS.ssrf, base.ssrf || {}),
    llm: Object.assign({}, DEFAULT_SETTINGS.llm, base.llm || {}),
    card: normalizeCard(base.card),
    alerts: Array.isArray(base.alerts) ? base.alerts : [],
  });
  const pluginPins = {};
  for (const [k, v] of Object.entries(raw.pluginPins || {})) pluginPins[k] = typeof v === 'string' ? { hash: v, pub: null } : v;
  const data = {
    version: 9,
    services: (raw.services || []).filter(x => x && typeof x === 'object').map(s => normalizeService(Object.assign({}, s))),
    terminals: Array.isArray(raw.terminals) ? raw.terminals : [],
    settings,
    lastRunning: Array.isArray(raw.lastRunning) ? raw.lastRunning : [],
    profiles: (Array.isArray(raw.profiles) ? raw.profiles : []).map(normalizeProfile),
    workspaces: (Array.isArray(raw.workspaces) ? raw.workspaces : []).map(normalizeWorkspace),
    templates: Array.isArray(raw.templates) ? raw.templates.filter(x => x && x.name) : [],
    history: Array.isArray(raw.history) ? raw.history.slice(-500) : [],
    pluginPins,
    alertHistory: Array.isArray(raw.alertHistory) ? raw.alertHistory.slice(0, 500) : [],
    audit: Array.isArray(raw.audit) ? raw.audit.slice(0, 1000) : [],
    fedProfiles: (Array.isArray(raw.fedProfiles) ? raw.fedProfiles : []).map(normalizeFedProfile),
    syncQueue: Array.isArray(raw.syncQueue) ? raw.syncQueue.slice(0, 4) : [],
    agentProposals: Array.isArray(raw.agentProposals) ? raw.agentProposals.slice(0, 20) : [],
  };
  const issues = [];
  for (const k of V15_ONLY_TOP) if (!(k in data)) issues.push(`升级结果缺 ${k}`);
  if (data.version !== 9) issues.push('version 未对齐 9');
  return { ok: issues.length === 0, direction: '13->15', issues, data };
}

function projectTo13(db) {
  const chk = checkCore(db);
  if (!chk.ok) return { ok: false, direction: '15->13', issues: chk.issues };
  const out = {};
  for (const [k, v] of Object.entries(db)) if (!V15_ONLY_TOP.includes(k)) out[k] = v;
  if (out.settings && typeof out.settings === 'object') {
    out.settings = Object.assign({}, out.settings);
    for (const k of V15_ONLY_SETTINGS) delete out.settings[k];
  }
  const issues = [];
  for (const k of ['services', 'terminals', 'settings', 'pluginPins']) if (!(k in out)) issues.push(`13 形状缺 ${k}`);
  for (const k of V15_ONLY_TOP) if (k in out) issues.push(`15 扩展字段未剥离：${k}`);
  return { ok: issues.length === 0, direction: '15->13', issues, data: out };
}

module.exports = { V15_ONLY_TOP, V15_ONLY_SETTINGS, checkCore, upgradeFrom13, projectTo13 };
