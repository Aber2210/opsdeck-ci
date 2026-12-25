/** [E-07] 数据归一层单源（自 main.js 抽出）：DEFAULT_HOTKEYS / DEFAULT_SETTINGS / normalize* 全家。
 *  node --test 直接可测；修改字段语义须同步 src-tauri/src/core.rs（Rust 侧信任本层 normalize）。
 *  uuid 用 crypto.randomUUID（与 main.js uuid() 同源）。 */
const crypto = require('crypto');
const uuid = () => crypto.randomUUID();
const isValidServiceId = (id) => /^[0-9a-fA-F-]{8,64}$/.test(String(id));
const clampNum = (v, min, max, def) => { const n = Number(v); return Number.isFinite(n) ? Math.max(min, Math.min(max, n)) : def; };
const coercePort = (v, def) => { const n = parseInt(v, 10); return Number.isFinite(n) && n >= 1024 && n <= 65535 ? n : def; };

const DEFAULT_HOTKEYS = {
  toggleWindow: { enabled: true, accel: 'Ctrl+Alt+M' },
  startAll:     { enabled: true, accel: 'Ctrl+Alt+A' },
  stopAll:      { enabled: false, accel: 'Ctrl+Alt+S' },
};
const DEFAULT_SETTINGS = {
  theme: 'dark', launchMode: 'embedded', stopEmbeddedOnQuit: true, language: 'zh-CN',
  restoreOnStart: false, openAtLogin: false, minimizeToTray: false, hotkeys: DEFAULT_HOTKEYS,
  logPanelHeight: 260, density: 'comfortable', wizardDone: false, alertsMutedUntil: 0,
  sync: { url: '', username: '', password: '' },
  notify: { webhook: { url: '', provider: 'generic' }, events: { crash: true, ready: false, healthTimeout: true, autoRestart: true }, ntfy: { url: 'https://ntfy.sh', topic: '', token: '' }, templates: {} },
  observability: { otlp: { enabled: false, url: '', service: 'lsm', logs: true, metrics: true, traces: true }, siem: { enabled: false, mode: 'syslog', host: '', port: 514, url: '', minSeverity: 'info', service: 'lsm', facility: 13 } },   /* [N117 R263] 主开关+三信号（旧库无 enabled 时按 url 兼容）；[N126 R214] SIEM 默认关闭 */
  crash: { endpoint: '', enabled: false },
  configRepo: { url: '', branch: 'main', token: '' },
  metrics: { enabled: false, port: 9927, bind: '127.0.0.1' },
  lan: { enabled: false, port: 9928, token: '' },
  api: { enabled: false, port: 9929, token: '', bind: '127.0.0.1' },
  configService: { url: '', token: '' },
  federation: { id: '', name: '', manual: [], guard: true, discoverable: true },   /* [O-4] discoverable=false 关闭本机发现/告警广播（默认开=保持自动发现承诺） */
  market: { url: '', mirrors: [], watch: false },
  ssrf: { allowPrivate: false },   /* [N71] 默认拒绝内网/回环出站；自托管局域网可显式开启 */
  llm: { endpoint: '', model: '', apiKey: '', redact: true, stream: true },
  card: { showNote: true, showTags: true, showCmds: true, showMetrics: true, showPath: true, size: 'm' },
  alerts: [],
};
function normalizeService(s) {
  s.tags = Array.isArray(s.tags) ? s.tags.filter(x => typeof x === 'string' && x.trim()) : [];
  s.openUrl = typeof s.openUrl === 'string' ? s.openUrl.trim() : '';
  s.dependsOn = Array.isArray(s.dependsOn) ? [...new Set(s.dependsOn)].filter(x => typeof x === 'string' && x !== s.id) : [];
  s.health = Object.assign({ type: 'none', port: '', path: '/', interval: 5, timeout: 120, pluginName: '' }, s.health || {});
  if (!['none', 'http', 'tcp', 'plugin'].includes(s.health.type)) s.health.type = 'none';
  s.health.port = coercePort(s.health.port, '');   /* [F-15] 钳制：非法/越界探活端口归 ''（不漂移至 80/无效端口） */
  s.autoRestart = Object.assign({ enabled: false, maxRetries: 3, backoffSec: 5 }, s.autoRestart || {});
  s.env = Array.isArray(s.env) ? s.env.filter(x => x && x.key).map(x => ({ key: String(x.key), value: String(x.value ?? '') })) : [];
  s.host = ['local', 'wsl', 'ssh'].includes(s.host) ? s.host : 'local';
  s.remote = (s.remote && typeof s.remote === 'object')
    ? { sshUser: String(s.remote.sshUser || ''), sshHost: String(s.remote.sshHost || ''), sshPort: coercePort(s.remote.sshPort, 22), path: String(s.remote.path || '') }   /* [F-15] */
    : { sshUser: '', sshHost: '', sshPort: 22, path: '' };
  s.graph = (s.graph && Number.isFinite(+s.graph.x) && Number.isFinite(+s.graph.y)) ? { x: +s.graph.x, y: +s.graph.y } : null;
  s.commands = (Array.isArray(s.commands) ? s.commands : []).map(c =>
    Object.assign({ id: uuid(), name: '', cmd: '', cmdType: 'generic', terminalId: '', enabled: true, exec: 'and' }, c, { exec: c && c.exec ? c.exec : 'and' }));
  return s;
}
const isSafeId = (id) => /^[0-9a-fA-F-]{8,64}$/.test(String(id));   /* [R3-A-05] 与 isValidServiceId 同形：id 会进 HTML 属性/路径键 */
function normalizeProfile(p) {
  return { id: (p && typeof p.id === 'string' && isSafeId(p.id)) ? p.id : uuid(),   /* [R3-A-05] 恶意 id（引号/..\等）一律重生成，防属性逃逸入库 */
    name: String((p || {}).name || '').trim(), serviceIds: Array.isArray((p || {}).serviceIds) ? p.serviceIds.filter(x => typeof x === 'string') : [] };
}
function normalizeWorkspace(w) {
  return { id: (w && typeof w.id === 'string' && isSafeId(w.id)) ? w.id : uuid(),   /* [R3-A-05] 同上 */
    name: String((w || {}).name || '').trim(), query: String((w || {}).query || ''), tagFilter: String((w || {}).tagFilter || ''),
    statusFilter: ['all', 'running', 'stopped'].includes((w || {}).statusFilter) ? w.statusFilter : 'all', layout: (w || {}).layout === 'list' ? 'list' : 'grid' };
}
function normalizeFedProfile(p) {
  return { id: p.id || uuid(), name: String(p.name || '').trim(),
    placement: (Array.isArray(p.placement) ? p.placement : [])
      .filter(x => x && x.serviceId && typeof x.node === 'string')
      .map(x => ({ serviceId: String(x.serviceId), node: String(x.node) })) };
}
function normalizeCard(c) {
  c = c || {};
  return { showNote: c.showNote !== false, showTags: c.showTags !== false, showCmds: c.showCmds !== false,
    showMetrics: c.showMetrics !== false, showPath: c.showPath !== false, size: ['s', 'm', 'l'].includes(c.size) ? c.size : 'm' };
}
module.exports = { DEFAULT_HOTKEYS, DEFAULT_SETTINGS, normalizeService, normalizeProfile, normalizeWorkspace, normalizeFedProfile, normalizeCard, isValidServiceId, uuid, clampNum, coercePort };
