import { api, toast, confirmDialog, contextMenu, esc } from './ui.js';
import { t, initI18n } from './i18n.js';
import { state, setRender, refresh, reload, isRunning } from './store.js';
import { renderServicesTopbar, renderServicesContent } from './views/services.js';
import { renderArchive } from './views/archive.js';
import { renderTerminals } from './views/terminals.js';
import { renderSettings } from './views/settings.js';
import { hydrateSettingsPanels } from './views/settings-panels.js';
import { renderDepgraph } from './views/depgraph.js';
import { renderFed } from './views/fed.js';
import { renderDashboard } from './views/dashboard.js';
import { initEditor } from './components/editor.js';
import { initLogPanel, refreshLogTabs, openLogPanel, openAnalysis } from './components/logPanel.js';
import { initPalette } from './components/palette.js';
import { createModals } from './app-modals.js';
import { createActions } from './app-actions.js';
import { bindDomEvents } from './app-events.js';
import { subscribeEvents } from './app-subscriptions.js';
import { ensureA11yLabels } from './a11y.js';
const VIEWS = [
  { id: 'services',  icon: '▦',   key: 'nav.services' },
  { id: 'dashboard', icon: '📈',  key: 'nav.dashboard' },
  { id: 'fed', icon: '🌐', key: 'nav.fed' },
  { id: 'depgraph',  icon: '🕸',  key: 'nav.depgraph' },
  { id: 'archive',   icon: '🗂️', key: 'nav.archive' },
  { id: 'terminals', icon: '⌨️',  key: 'nav.terminals' },
  { id: 'settings',  icon: '⚙️',  key: 'nav.settings' },
];
function renderNav() {
  const run = Object.keys(state.running).length;
  document.getElementById('nav').innerHTML = VIEWS.map(v => `
    <button class="nav-item ${state.view === v.id ? 'active' : ''}" data-view="${v.id}">
      <span class="ni">${v.icon}</span><span>${t(v.key)}</span>
      ${v.id === 'archive' && state.archived.length ? `<span class="nav-badge">${state.archived.length}</span>` : ''}
      ${v.id === 'services' && run ? `<span class="nav-badge run">${run}</span>` : ''}
    </button>`).join('');
}
function applyTheme() {
  const th = state.settings.theme || 'dark';
  document.documentElement.dataset.theme = th === 'system' ? (matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark') : th;
}
function applyDensity() { document.documentElement.dataset.density = state.settings.density || 'comfortable'; }
function switchView(v) { if (state.view !== v) { state.view = v; refresh(); } }
function buildTopbar() {
  const topbar = document.getElementById('topbar');
  topbar.dataset.view = state.view;
  if (state.view === 'services') return renderServicesTopbar(topbar, state);
  if (state.view === 'dashboard') topbar.innerHTML = `<h2 class="tb-title">${t('dash.title')}</h2><p class="tb-sub">${t('dash.sub')}</p>`;
  else if (state.view === 'fed') topbar.innerHTML = `<h2 class="tb-title">${t('fed.title')}</h2><p class="tb-sub">${t('fed.sub')}</p>`;
  else if (state.view === 'depgraph') topbar.innerHTML = `<h2 class="tb-title">${t('dg.title')}</h2><p class="tb-sub">${t('dg.sub')}</p>`;
  else if (state.view === 'archive') {
    topbar.innerHTML = `<h2 class="tb-title">${t('ar.title')} <span class="tb-count">${state.archived.length}</span></h2>
      <div class="spacer"></div>
      ${state.archived.length ? `<button class="btn danger-ghost" data-action="clear-archive">${t('ar.clear')}</button>` : ''}`;
  } else if (state.view === 'terminals') {
    topbar.innerHTML = `<h2 class="tb-title">${t('tm.title')}</h2><p class="tb-sub">${t('tm.sub')}</p>
      <div class="spacer"></div>
      <button class="btn ghost" data-action="scan-terminals">${t('tm.scan')}</button>
      <button class="btn primary" data-action="add-terminal">${t('tm.add')}</button>`;
  } else topbar.innerHTML = `<h2 class="tb-title">${t('nav.settings')}</h2>`;
}
function renderContent() {
  const content = document.getElementById('content');
  /* [v15.0.1] 单视图渲染异常兜底：不拖死全局导航 */
  try {
    ({ services: renderServicesContent, dashboard: renderDashboard, depgraph: renderDepgraph, fed: renderFed, archive: renderArchive, terminals: renderTerminals, settings: renderSettings })[state.view](content, state);
  } catch (err) {
    console.error('[LSM-UI] render failed:', state.view, err);
    content.innerHTML = `<div class="settings-page"><section class="settings-section"><h4>⚠️ ${esc(state.view)}</h4>
      <div class="settings-row"><div class="s-sub mono">${esc(String(err && err.message || err))}</div></div></section></div>`;
  }
}
function updateCounts() {
  const run = Object.keys(state.running).length, total = state.services.length;
  const set = (id, v) => { const e = document.getElementById(id); if (e) e.textContent = v; };
  set('cAll', total); set('cRun', run); set('cStop', total - run);
  document.querySelectorAll('.chip[data-filter]').forEach(c => c.classList.toggle('active', c.dataset.filter === state.statusFilter));
  document.querySelectorAll('.seg-btn[data-layout]').forEach(b => b.classList.toggle('active', b.dataset.layout === state.layout));
  document.getElementById('sidebarStat').innerHTML = run
    ? `<span class="dot on"></span>${t('sidebar.runningN', { n: run })}`
    : (total ? t('sidebar.totalN', { n: total }) : t('sidebar.none'));
  renderNav();
}
function doRender() {
  const topbar = document.getElementById('topbar');
  if (topbar.dataset.view !== state.view) buildTopbar();
  renderContent();
  if (state.view === 'settings') hydrateSettingsPanels({ refreshMirrorQBox: () => modals.refreshMirrorQBox() });
  ensureA11yLabels();

  updateCounts();
}
/* ---------- 运行控制 ---------- */
async function launch(id, mode, terminalId, withDeps) {
  /* [P-03] 防双跑守卫接线（原 main/preload/设置开关/文案俱全但零调用，开关形同虚设）：
     开启联邦守卫时启动前检查其他节点运行状态与租约，冲突则确认 */
  const svc0 = state.services.find(s => s.id === id);
  if (svc0) {
    try {
      const g = await api.fedGuardCheck(svc0.name);
      if (g && Array.isArray(g.conflicts) && g.conflicts.length) {
        const nodes = [...new Set(g.conflicts.map(c => c.node + (c.lease ? '（租约）' : '')))].join('、');
        const go = await confirmDialog({ title: t('fed.guardTitle'), message: t('fed.guardMsg', { name: svc0.name, nodes }),
          okText: t('common.confirm'), cancelText: t('common.cancel') });
        if (!go) return;
      }
    } catch {}
  }
  const r = await api.launchService(id, mode, terminalId, withDeps);
  if (!r.ok) toast(r.error, 'err'); else { openLogPanel(id); toast(t('toast.launchSent'), 'ok', 1400); }
}
async function stop(id) {
  const svc = state.services.find(s => s.id === id);
  const dependents = state.services.filter(s => (s.dependsOn || []).includes(id) && isRunning(s.id));
  if (dependents.length) {
    const go = await confirmDialog({
      title: t('svc.stopDepTitle'),
      message: t('svc.stopDepMsg', { name: svc?.name || '', n: dependents.length }) + dependents.map(s => s.name).join('、') + '。' + t('svc.stillStop') + t('svc.cascadeHint'),
      danger: true, okText: t('common.stop'), cancelText: t('common.cancel'),
    });
    if (!go) return;
  }
  const r = await api.stopService(id);
  if (!r.ok) toast(r.error, 'err');
}
async function startAll() {
  const targets = state.services.filter(s => !isRunning(s.id) && (s.commands || []).some(c => c.enabled !== false && c.cmd));
  if (!targets.length) return toast(t('toast.noStartable'), 'info');
  toast(t('toast.startingN', { n: targets.length }), 'ok');
  for (const s of targets) { const r = await api.launchService(s.id); if (!r.ok) toast(`${s.name}：${r.error}`, 'err', 4000); }
}
async function stopAll() {
  const ids = Object.keys(state.running);
  if (!ids.length) return;
  for (const id of ids) await api.stopService(id);
  toast(t('toast.stoppedAll'), 'ok');
}
function launchMenu(id, anchor) {
  const svc = state.services.find(s => s.id === id);
  const r = anchor.getBoundingClientRect();
  const items = [];
  if (svc && (svc.dependsOn || []).length)
    items.push({ icon: '🧩', label: t('svc.launchWithDeps'), onClick: () => launch(id, undefined, undefined, true) });
  items.push({ icon: '🖥️', label: t('svc.launchEmbedded'), onClick: () => launch(id, 'embedded') });
  if (state.terminals.length) {
    items.push({ header: t('svc.launchExternal') });
    for (const tm of state.terminals) items.push({ icon: '⌨️', label: tm.name, onClick: () => launch(id, 'external', tm.id) });
  } else items.push({ header: t('svc.launchNoTerm') });
  contextMenu(r.left, r.bottom + 4, items);
}
function serviceMenu(id, anchor) {
  const svc = state.services.find(s => s.id === id);
  if (!svc) return;
  const r = anchor.getBoundingClientRect();
  const items = [];
  if (svc.type === 'docker') {
    items.push({ header: 'Docker Compose' });
    items.push({ icon: '🐳', label: t('dk.up'), onClick: () => api.dockerAction(id, 'up') });
    items.push({ icon: '🐳', label: t('dk.down'), onClick: () => api.dockerAction(id, 'down') });
    items.push({ icon: '🐳', label: t('dk.restart'), onClick: () => api.dockerAction(id, 'restart') });
    items.push({ icon: '📄', label: t('dk.logs'), onClick: () => { api.dockerAction(id, 'logs'); openLogPanel(id); } });
    items.push('-');
  }
  items.push({ icon: '🕘', label: t('hi.title'), onClick: () => modals.showHistory(id) });
  items.push({ icon: '🧠', label: t('an.title'), onClick: () => openAnalysis(id) });
  if (isRunning(id)) {
    const dependents = state.services.filter(s => (s.dependsOn || []).includes(svc.id) && isRunning(s.id));
    if (dependents.length)
      items.push({ icon: '⛔', label: t('svc.cascadeStop'), onClick: async () => {
        const rr = await api.stopCascade(id);
        toast(t('toast.stoppedN', { n: rr.stopped.length + 1 }), 'ok');
      } });
  }
  items.push(
    { icon: svc.pinned ? '📌' : '📍', label: svc.pinned ? t('menu.unpin') : t('menu.pin'),
      onClick: async () => { await api.saveService({ ...svc, pinned: !svc.pinned }); await reload(); } },
    { icon: '🗂️', label: t('menu.archive'), onClick: async () => {
      const rr = await api.setArchived(id, true);
      if (!rr.ok) toast(rr.error, 'err'); else { await reload(); toast(t('toast.archived'), 'ok'); } } },
    '-',
    { icon: '🗑', label: t('menu.delete'), danger: true, onClick: async () => {
      if (await confirmDialog({ title: t('svc.confirmDelTitle'), message: t('svc.confirmDelMsg', { name: svc.name }), danger: true, okText: t('common.delete'), cancelText: t('common.cancel') })) {
        const rr = await api.deleteService(id);
        if (rr.ok) { await reload(); toast(t('toast.deleted'), 'ok'); } else toast(t('toast.delFail'), 'err');
      } } },
  );
  contextMenu(r.left, r.bottom + 4, items);
}

const modals = createModals({ renderContent, applyTheme, applyDensity });
const actions = createActions({ launch, stop, startAll, stopAll, launchMenu, serviceMenu, switchView, doRender, renderContent, modals });
bindDomEvents({ doRender, renderContent, applyTheme, applyDensity, switchView, launch, handleAction: actions.handleAction });

async function init() {
  const i18 = await api.getI18n();
  initI18n(i18.dict, i18.lang);
  document.title = t('app.title');
  initLogPanel();
  initEditor();
  initPalette();
  setRender(doRender);
  subscribeEvents({ doRender, renderContent, applyTheme });
  await reload();
  state.fedPeers = (await api.fedPeers().catch(() => null)) || [];
  applyTheme();
  applyDensity();
  const wsParam = new URLSearchParams(location.search).get('ws');
  if (wsParam) {
    state.wsSel = wsParam;
    const w = state.workspaces.find(x => x.id === wsParam);
    if (w) {
      state.query = w.query || ''; state.tagFilter = w.tagFilter || '';
      state.statusFilter = w.statusFilter || 'all'; state.layout = w.layout || state.layout;
      document.title = `${t('app.title')} · ${w.name}`;
    }
  }
  const ph = Number(state.settings.logPanelHeight);
  if (ph >= 140) document.getElementById('logpanel').style.height = ph + 'px';
  refreshLogTabs();
  if (!state.terminals.length) {
    const r = await api.scanTerminals();
    if (r && r.added && r.added.length) {
      await reload(); refreshLogTabs();
      toast(t('toast.scanFoundN', { n: r.added.length, list: r.added.map(x => x.name).join('、') }), 'ok', 4500);
    }
  }
  if (!state.settings.wizardDone && !state.services.length) modals.runWizard();
}
init();

/* [E-06] 渲染预算校准钩子（同源测试专用，非 IPC 面） */
window.__lsmRender = () => renderContent();
/* E2E 注入（e2e:seed）绕过了 UI 的保存路径，补一个与正常添加服务等价的刷新入口 */
window.__lsmReload = () => reload();
