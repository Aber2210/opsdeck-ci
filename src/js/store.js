import { api } from './ui.js';
export const state = {
  view: 'services',
  services: [], archived: [], terminals: [], settings: {}, profiles: [],
  workspaces: [], templates: [], plugins: [],
  fedPeers: [], agentProposals: [], syncQueue: [], fedProfiles: [],   /* [Q-11] 原重复声明两行，后者覆盖前者 */
  cfgRole: '',
  running: {}, logs: {}, raw: {}, historyLoaded: {},
  urls: {}, metrics: {}, health: {},
  vault: { initialized: false, unlocked: false, names: [] },
  platform: 'win32', userDataPath: '', version: '', ptyAvailable: false, ftsReady: false,
  query: '', statusFilter: 'all', sort: 'default', layout: 'grid', tagFilter: '',
  profileSel: '', wsSel: '',
};
let renderFn = () => {};
export function setRender(fn) { renderFn = fn; }
export function refresh() { renderFn(); }
export function isRunning(id) { return !!state.running[id]; }
export async function reload() {
  const d = await api.getData();
  state.services = d.services || [];
  state.archived = d.archived || [];
  state.terminals = d.terminals || [];
  state.settings = d.settings || {};
  state.profiles = d.profiles || [];
  state.workspaces = d.workspaces || [];
  state.templates = d.templates || [];
  state.plugins = d.plugins || [];
  state.fedProfiles = d.fedProfiles || [];
  state.vault = d.vault || { initialized: false, unlocked: false, names: [] };
  state.running = d.running || {};
  state.urls = d.urls || {};
  state.health = d.health || {};
  state.metrics = {};
  state.platform = d.platform;
  state.userDataPath = d.userDataPath || '';
  state.version = d.version || '';
  state.ptyAvailable = !!d.ptyAvailable;
  state.ftsReady = !!d.ftsReady;
  if (state.profileSel && !state.profiles.some(p => p.id === state.profileSel)) state.profileSel = '';
  if (state.wsSel && !state.workspaces.some(w => w.id === state.wsSel)) state.wsSel = '';
  refresh();
}
export function svcUrls(s) {
  const auto = state.urls[s.id] || [];
  return s.openUrl ? [s.openUrl, ...auto.filter(u => u !== s.openUrl)] : auto.slice();
}
export function visibleServices() {
  let list = state.services.slice();
  const q = state.query.trim().toLowerCase();
  if (q) list = list.filter(s =>
    (s.name || '').toLowerCase().includes(q) ||
    (s.path || '').toLowerCase().includes(q) ||
    (s.note || '').toLowerCase().includes(q) ||
    (s.tags || []).some(x => String(x).toLowerCase().includes(q)) ||
    (s.commands || []).some(c => (c.cmd || '').toLowerCase().includes(q)));
  if (state.statusFilter === 'running') list = list.filter(s => isRunning(s.id));
  if (state.statusFilter === 'stopped') list = list.filter(s => !isRunning(s.id));
  if (state.tagFilter) list = list.filter(s => (s.tags || []).includes(state.tagFilter));
  switch (state.sort) {
    case 'name': list.sort((a, b) => (a.name || '').localeCompare(b.name || '', 'zh')); break;
    case 'running': list.sort((a, b) => (isRunning(b.id) ? 1 : 0) - (isRunning(a.id) ? 1 : 0)); break;
    default: list.sort((a, b) => (b.pinned ? 1 : 0) - (a.pinned ? 1 : 0) || (b.createdAt || 0) - (a.createdAt || 0));
  }
  return list;
}
