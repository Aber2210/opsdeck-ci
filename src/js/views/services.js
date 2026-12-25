/** 服务视图 v3：就绪徽章 / 依赖链 / 方案控制 */
import { state, isRunning, visibleServices, svcUrls } from '../store.js';
import { esc, iconHtml, TYPE_META, typeLabel } from '../ui.js';
import { t } from '../i18n.js';
const termName = id => { const tm = state.terminals.find(x => x.id === id); return tm ? tm.name : ''; };
export function renderServicesTopbar(topbar, st) {
  const total = st.services.length, run = Object.keys(st.running).length;
  const tags = [...new Set(st.services.flatMap(s => s.tags || []))];
  topbar.innerHTML = `
    <div class="search"><span>🔍</span>
      <input data-bind="query" placeholder="${esc(t('svc.search'))}" value="${esc(st.query)}" /></div>
    <div class="chips">
      <button class="chip ${st.statusFilter === 'all' ? 'active' : ''}" data-filter="all">${t('common.all')} <b id="cAll">${total}</b></button>
      <button class="chip ${st.statusFilter === 'running' ? 'active' : ''}" data-filter="running">${t('common.running')} <b id="cRun">${run}</b></button>
      <button class="chip ${st.statusFilter === 'stopped' ? 'active' : ''}" data-filter="stopped">${t('common.stopped')} <b id="cStop">${total - run}</b></button>
    </div>
    ${tags.length ? `<select class="select" data-bind="tagfilter">
      <option value="">${esc(t('svc.tagAll'))}</option>
      ${tags.map(tg => `<option value="${esc(tg)}" ${st.tagFilter === tg ? 'selected' : ''}>${esc(tg)}</option>`).join('')}
    </select>` : ''}
    <div class="spacer"></div>
    ${st.workspaces.length ? `<select class="select tb-ws" data-bind="ws" title="${t('ws.select')}">
      <option value="">🖥 ${esc(t('ws.defaultView'))}</option>
      ${st.workspaces.map(w => `<option value="${w.id}" ${st.wsSel === w.id ? 'selected' : ''}>${esc(w.name)}</option>`).join('')}
    </select>` : ''}
    <button class="btn ghost" data-action="ws-save" title="${t('ws.save')}">💾</button>
    <button class="btn ghost" data-action="ws-newwindow" title="${t('ws.newWindow')}">⧉</button>
    <div class="v-sep"></div>
    ${st.profiles.length ? `<select class="select tb-profile" data-bind="profile">
      <option value="">${esc(t('pr.select'))}</option>
      ${st.profiles.map(p => `<option value="${esc(p.id)}" ${st.profileSel === p.id ? 'selected' : ''}>${esc(p.name)} (${p.serviceIds.length})</option>`).join('')}
    </select>
    <button class="btn ghost" data-action="profile-apply" ${st.profileSel ? '' : 'disabled'}>${t('pr.apply')}</button>
    <button class="icon-btn" data-action="profile-delete" ${st.profileSel ? '' : 'disabled'} title="${t('pr.delete')}">🗑</button>` : ''}
    <button class="btn ghost" data-action="profile-snapshot">${t('pr.snapshot')}</button>
    <div class="v-sep"></div>
    <select class="select" data-bind="sort">
      <option value="default" ${st.sort === 'default' ? 'selected' : ''}>${t('sort.default')}</option>
      <option value="name" ${st.sort === 'name' ? 'selected' : ''}>${t('sort.name')}</option>
      <option value="running" ${st.sort === 'running' ? 'selected' : ''}>${t('sort.running')}</option>
    </select>
    <div class="seg">
      <button class="seg-btn ${st.layout === 'grid' ? 'active' : ''}" data-layout="grid" title="${t('view.grid')}">▦</button>
      <button class="seg-btn ${st.layout === 'list' ? 'active' : ''}" data-layout="list" title="${t('view.list')}">☰</button>
    </div>
    <div class="v-sep"></div>
    <button class="btn ghost" data-action="stop-all" ${run ? '' : 'disabled'}>■ ${t('common.stopAll')}</button>
    <button class="btn ghost" data-action="start-all" ${(total - run) ? '' : 'disabled'}>▶ ${t('common.startAll')}</button>
    <button class="btn primary" data-action="add-service">${t('svc.addService')}</button>`;
}

export function renderServicesContent(content, st) {
  const noTermHint = !st.terminals.length ? `
    <div class="banner"><span>⌨️ ${esc(t('svc.noTerminals'))}</span>
      <button class="btn sm ghost" data-action="goto-terminals">${esc(t('svc.gotoTerminals'))}</button></div>` : '';
  if (!st.services.length) {
    content.innerHTML = noTermHint + `
      <div class="empty">
        <div class="empty-ic">🧰</div>
        <h3>${esc(t('svc.emptyTitle'))}</h3>
        <p>${esc(t('svc.emptyHint'))}</p>
        <button class="btn primary" data-action="add-service">${esc(t('svc.addService'))}</button>
      </div>`;
    return;
  }
  const list = visibleServices();
  if (!list.length) {
    content.innerHTML = noTermHint + `
      <div class="empty"><div class="empty-ic">🔍</div><h3>${esc(t('svc.nomatchTitle'))}</h3><p>${esc(t('svc.nomatchHint'))}</p></div>`;
    return;
  }
  const CHUNK = 60;                                            /* [v12] 万级服务：首屏 60 + IO 增量挂载 */
  const hostHtml = st.layout === 'grid'
    ? `<div class="grid card-${(st.settings.card || {}).size || 'm'}" id="svcHost"></div>`
    : `<div class="rows" id="svcHost"></div>`;
  content.innerHTML = noTermHint + hostHtml;
  const hostEl = content.querySelector('#svcHost');
  let svcIdx = 0;
  const renderItem = st.layout === 'grid' ? cardHtml : rowHtml;
  const sentinel = document.createElement('div');
  sentinel.className = 'svc-sentinel';
  const renderChunk = () => {
    const slice = list.slice(svcIdx, svcIdx + CHUNK);
    if (!slice.length) { io.disconnect(); sentinel.remove(); return; }
    hostEl.insertAdjacentHTML('beforeend', slice.map(renderItem).join(''));
    svcIdx += slice.length;
    if (svcIdx >= list.length) { io.disconnect(); sentinel.remove(); }
  };
  const io = new IntersectionObserver(es => { if (es.some(x => x.isIntersecting)) renderChunk(); }, { rootMargin: '600px' });
  renderChunk();
}
function launchBtns(s, run) {
  const hasCmds = (s.commands || []).some(c => c.enabled !== false && c.cmd);
  if (run) return `<button class="btn sm danger-ghost" data-action="stop" data-id="${s.id}">■ ${t('common.stop')}</button>`;
  return `<div class="btn-split">
    <button class="btn sm primary" data-action="launch" data-id="${s.id}" ${hasCmds ? '' : 'disabled'}>▶ ${t('common.start')}</button>
    <button class="btn sm primary caret" data-action="launch-menu" data-id="${s.id}" ${hasCmds ? '' : 'disabled'}>▾</button>
  </div>`;
}
function urlBtn(s) {
  const urls = svcUrls(s);
  if (!urls.length) return '';
  return `<button class="icon-btn" title="${t('svc.openUrl')}：${esc(urls[0])}" data-action="open-url" data-id="${s.id}">🌐</button>`;
}
function tagRow(s) {
  if (!(s.tags || []).length) return '';
  return `<div class="card-tags">${s.tags.map(tg => `<button class="tag-chip" data-tag="${esc(tg)}" title="${esc(tg)}">${esc(tg)}</button>`).join('')}</div>`;
}
function depRow(s, st) {
  const deps = (s.dependsOn || []).map(d => st.services.find(x => x.id === d)).filter(Boolean);
  if (!deps.length) return '';
  return `<div class="card-tags">${deps.map(d => `<button class="tag-chip dep-chip" data-jump="${d.id}" title="${esc(d.path)}">🔗 ${esc(d.name)}</button>`).join('')}</div>`;
}
function pillHtml(s, run) {
  const hs = state.health[s.id];
  if (!run) return `<span class="status-pill"><i></i>${t('common.stopped')}</span>`;
  if (hs === 'ready') return `<span class="status-pill on"><i></i>${t('hs.ready')}</span>`;
  return `<span class="status-pill on"><i></i>${t('common.running')}</span>`;
}
export function runInfoHtml(s, run) {   /* [D-01] 导出供 onMetrics 增量 patch 复用 */
  if (!run) return '';
  const r = state.running[s.id], m = state.metrics[s.id];
  const base = r?.mode === 'external' ? t('svc.runInfoExt', { term: s.host === 'local' ? termName(r?.terminalId) : (s.host === 'wsl' ? 'WSL' : 'SSH') }) : t('svc.runInfoEmb');
  const met = m ? ` · CPU ${m.cpu ?? '—'}% · ${m.mem ?? 0}MB${m.procs > 1 ? ` (${m.procs}p)` : ''}` : '';
  const hs = state.health[s.id];
  const hsTxt = hs === 'probing' ? ` · 🩺${t('hs.probing')}` : hs === 'timeout' ? ` · 🩺${t('hs.timeout')}` : '';
  return base + met + hsTxt;
}
function cardHtml(s) {
  const c = state.settings.card || {};
  const run = isRunning(s.id);
  const meta = TYPE_META[s.type] || TYPE_META.generic;
  const cmds = (s.commands || []).filter(x => x.enabled !== false);
  const chips = cmds.slice(0, 3).map(x => `<span class="cmd-chip" title="${esc(x.cmd)}">${esc(x.name || x.cmd)}</span>`).join('');
  const extra = cmds.length > 3 ? `<span class="cmd-chip more">+${cmds.length - 3}</span>`
    : (!cmds.length && c.showCmds ? `<span class="cmd-chip none">${esc(t('svc.noCmds'))}</span>` : '');
  return `
  <div class="card ${run ? 'running' : ''}" data-id="${s.id}" tabindex="0">
    <div class="card-top">
      ${iconHtml(s)}
      <div class="card-title">
        <div class="card-name" title="${esc(s.name)}">${s.pinned ? '<span class="pin">📌</span>' : ''}${esc(s.name)}</div>
        <span class="type-badge" style="--tc:${meta.color}">${esc(typeLabel(s.type))}${s.host === 'wsl' ? ' · WSL' : s.host === 'ssh' ? ' · SSH' : ''}</span>
      </div>
      ${pillHtml(s, run)}
    </div>
    ${c.showPath ? `<div class="card-path mono" title="${esc(s.path)}">${esc(s.path)}</div>` : ''}
    ${c.showNote && s.note ? `<div class="card-note" title="${esc(s.note)}">${esc(s.note)}</div>` : ''}
    ${c.showTags && (s.tags || []).length ? tagRow(s) : ''}
    ${depRow(s, state)}
    ${c.showCmds ? `<div class="card-cmds">${chips}${extra}</div>` : ''}
    <div class="card-foot">
      <div class="run-info">${c.showMetrics ? esc(runInfoHtml(s, run)) : ''}</div>
      <div class="card-actions">
        ${launchBtns(s, run)}
        ${urlBtn(s)}
        <button class="icon-btn" title="${t('common.edit')}" data-action="edit" data-id="${s.id}">✎</button>
        <button class="icon-btn" title="${t('common.openDir')}" data-action="open-dir" data-id="${s.id}">🗂</button>
        <button class="icon-btn" title="${t('common.more')}" data-action="more" data-id="${s.id}">⋯</button>
      </div>
    </div>
  </div>`;
}

function rowHtml(s) {
  const c = state.settings.card || {};
  const run = isRunning(s.id);
  const meta = TYPE_META[s.type] || TYPE_META.generic;
  return `
  <div class="row ${run ? 'running' : ''}" data-id="${s.id}" tabindex="0">
    ${iconHtml(s, 34)}
    <div class="row-main">
      <div class="row-name">${s.pinned ? '📌 ' : ''}${esc(s.name)}
        <span class="type-badge" style="--tc:${meta.color}">${esc(typeLabel(s.type))}</span>
        ${c.showTags ? (s.tags || []).map(tg => `<button class="tag-chip" data-tag="${esc(tg)}">${esc(tg)}</button>`).join('') : ''}
        ${(s.dependsOn || []).map(d => { const ds = state.services.find(x => x.id === d); return ds ? `<button class="tag-chip dep-chip" data-jump="${d}">🔗 ${esc(ds.name)}</button>` : ''; }).join('')}
      </div>
      ${c.showPath ? `<div class="row-sub mono">${esc(s.path)}</div>` : ''}
    </div>
    ${pillHtml(s, run)}
    <div class="row-actions">
      ${launchBtns(s, run)}
      ${urlBtn(s)}
      <button class="icon-btn" title="${t('common.edit')}" data-action="edit" data-id="${s.id}">✎</button>
      <button class="icon-btn" title="${t('common.openDir')}" data-action="open-dir" data-id="${s.id}">🗂</button>
      <button class="icon-btn" title="${t('common.more')}" data-action="more" data-id="${s.id}">⋯</button>
    </div>
  </div>`;
}

