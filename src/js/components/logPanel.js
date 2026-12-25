import { api, toast, esc, fmtTime, stripAnsi, debounce, ansiToHtml, escapeRe } from '../ui.js';
import { t } from '../i18n.js';
import { state } from '../store.js';
import { createLogRenderLib } from './log-render-lib.js';
import { openAnalysis, openFtsModal } from './log-modals.js';
export { openAnalysis };
let panelInited = false;
let activeTab = null;
const panes = [{ tab: null, mode: 'log', lastKey: '', replay: null }, { tab: null, mode: 'log', lastKey: '', replay: null }];
let split = false, focusPane = 0, autoScroll = true, expandedH = null;
const terms = new Map();
const shownMap = new Map();          // paneIdx -> 已渲染条目上限（滚动到顶扩容）
const pageHCache = new Map();        // paneIdx|page -> 实测页高
const foldOpen = new WeakMap();
const logFilter = { q: '', regex: false, stream: 'all', from: null, to: null };
let resizeObs = null;
const observedHosts = new Set();
const PAGE = 500;                    // 分页挂载粒度（每页条目数）
const VPAGE = 200;                   // 虚拟子页（挂载单元）
const EST_LINE = 19;                 // 估算行高
const { filterIdxsOffload, filterEntry, pageHtmls, buildItems, itemHtml, pageKeyOf, noFilterNow } = createLogRenderLib({
  stripAnsi, escapeRe, fmtTime, ansiToHtml, esc, t, filter: logFilter, foldOpen, panes,
  getFocusPane: () => focusPane,
});
const XTERM_OK = () => typeof window.Terminal === 'function' && window.FitAddon && window.FitAddon.FitAddon;
export function initLogPanel() {
  const panel = document.getElementById('logpanel');
  panel.innerHTML = `
    <div class="log-resize" id="logResize"></div>
    <div class="log-head">
      <button class="log-toggle" data-lact="toggle">${esc(t('log.title'))}</button>
      <div class="log-tabs" id="logTabs0"></div>
      <button class="icon-btn sm" data-lact="split" title="${esc(t('log.split'))}">⫿</button>
      <div class="log-tabs" id="logTabs1" style="display:none"></div>
      <div class="log-tools">
        <button class="icon-btn sm" data-lact="ana" title="${esc(t('an.title'))}">🧠</button>
        <button class="icon-btn sm" data-lact="fts" title="${esc(t('fts.title'))}">🔎</button>
        <button class="icon-btn sm" data-lact="export" title="${esc(t('log.export'))}">⤓</button>
        <button class="icon-btn sm" data-lact="copy" title="${esc(t('common.copy'))}">⧉</button>
        <button class="icon-btn sm" data-lact="clear" title="${esc(t('common.clear'))}">⌫</button>
      </div>
    </div>
    <div class="log-subbar">
      <div class="log-mode-seg" id="logModeSeg" style="display:none">
        <button class="log-mode-btn" data-lmode="log">${t('log.modeLog')}</button>
        <button class="log-mode-btn" data-lmode="term">${t('log.modeTerm')}</button>
      </div>
      <div class="spacer"></div>
      <div class="tl-inputs">
        <input type="datetime-local" id="logFrom" title="${t('tl.from')}" />
        <span>→</span>
        <input type="datetime-local" id="logTo" title="${t('tl.to')}" />
      </div>
      <div class="chips">
        <button class="chip" data-lquick="1m">1m</button>
        <button class="chip" data-lquick="5m">5m</button>
        <button class="chip" data-lquick="15m">15m</button>
        <button class="chip" data-lquick="all">${t('tl.all')}</button>
      </div>
      <div class="replay-bar" id="replayBar" style="display:none">
        <span>⏪ <b id="replayAt"></b></span>
        <button class="btn sm ghost" data-lact="live">${t('tl.backLive')}</button>
      </div>
      <div class="log-search"><span>🔍</span><input id="logSearch" placeholder="${esc(t('log.searchPh'))}" /></div>
      <label class="log-regex"><input type="checkbox" id="logRegex" /> ${t('log.regex')}</label>
      <select class="select log-stream-sel" id="logStream">
        <option value="all">${esc(t('log.streamAll'))}</option>
        <option value="stdout">${esc(t('log.streamOut'))}</option>
        <option value="stderr">${esc(t('log.streamErr'))}</option>
      </select>
      <span class="log-lines" id="logLines"></span>
    </div>
    <div class="log-hist" id="logHist" title="${esc(t('tl.histHint'))}"></div>
    <div class="log-body-wrap"><div class="log-panes" id="logPanes"><div class="log-pane" data-pane="0"></div></div></div>`;
  panel.addEventListener('click', onPanelClick);
  panel.querySelector('#logSearch').addEventListener('input', e => { logFilter.q = e.target.value; scheduleAll(); });
  panel.querySelector('#logRegex').addEventListener('change', e => { logFilter.regex = e.target.checked; scheduleAll(); });
  panel.querySelector('#logStream').addEventListener('change', e => { logFilter.stream = e.target.value; scheduleAll(); });
  panel.querySelector('#logFrom').addEventListener('change', e => { logFilter.from = e.target.value ? Date.parse(e.target.value) : null; scheduleAll(); });
  panel.querySelector('#logTo').addEventListener('change', e => { logFilter.to = e.target.value ? Date.parse(e.target.value) + 59999 : null; scheduleAll(); });
  initResize();
  resizeObs = new ResizeObserver(() => {
    for (const [id, rec] of terms) {
      if (rec.term.element && rec.term.element.isConnected) {
        try { rec.fit.fit(); api.ptyResize(id, rec.term.cols, rec.term.rows); } catch {}
      }
    }
  });
  panelInited = true;
  refreshLogTabs();
}
function tabBtnHtml(id, paneIdx) {
  const run = !!state.running[id];
  const svc = state.services.find(s => s.id === id) || state.archived.find(s => s.id === id);
  const sel = paneIdx === 0 ? activeTab === id : panes[1].tab === id;
  return `<button class="log-tab ${sel ? 'active' : ''} ${run ? '' : 'stopped'}" data-tab="${id}" data-panerow="${paneIdx}"><i class="dot ${run ? 'on' : 'off'}"></i>${esc(svc ? svc.name : id)}</button>`;
}
export function refreshLogTabs() {
  if (!panelInited) return;
  const runningIds = Object.keys(state.running);
  const tabs0 = document.getElementById('logTabs0');
  const tabs1 = document.getElementById('logTabs1');
  const ids0 = activeTab && !runningIds.includes(activeTab) ? [...runningIds, activeTab] : runningIds;
  tabs0.innerHTML = ids0.length ? ids0.map(id => tabBtnHtml(id, 0)).join('') : `<span class="log-empty">${esc(t('log.none'))}</span>`;
  if (split) {
    tabs1.style.display = '';
    tabs1.innerHTML = runningIds.length ? runningIds.map(id => tabBtnHtml(id, 1)).join('') : `<span class="log-empty">${esc(t('log.splitHint'))}</span>`;
  } else tabs1.style.display = 'none';
  renderPanes();
}
function renderPanes() {
  const host = document.getElementById('logPanes');
  const want = split ? 2 : 1;
  if (host.children.length !== want) {
    host.innerHTML = want === 2
      ? '<div class="log-pane" data-pane="0"></div><div class="pane-sep"></div><div class="log-pane" data-pane="1"></div>'
      : '<div class="log-pane" data-pane="0"></div>';
    panes[1].lastKey = '';
  }
  renderPane(0);
  if (split) renderPane(1);
  updateSubbar();
}
function renderPane(i, force) {
  const pane = panes[i];
  const hostEl = document.querySelector(`.log-pane[data-pane="${i}"]`);
  if (!hostEl) return;
  if (!pane.tab) { hostEl.innerHTML = `<div class="log-empty" style="padding:12px 14px">${esc(t('log.panePick'))}</div>`; pane.lastKey = ''; return; }
  const running = !!state.running[pane.tab];
  const key = `${pane.tab}|${pane.mode}|${running ? 1 : 0}|${pane.replay || 0}`;
  if (!force && key === pane.lastKey) { if (pane.mode === 'term') attachTerm(pane.tab, hostEl.querySelector('.term-host')); return; }
  pane.lastKey = key;
  if (pane.mode === 'term' && XTERM_OK() && (state.raw[pane.tab] != null || (state.running[pane.tab] || {}).pty)) {
    hostEl.innerHTML = (running ? '' : `<div class="term-hint">${esc(t('log.termEnded'))}</div>`) + `<div class="term-host" data-pane="${i}"></div>`;
    attachTerm(pane.tab, hostEl.querySelector('.term-host'));
  } else {
    hostEl.innerHTML = `<div class="log-body pane-body" data-pane="${i}"></div>`;
    renderLogBody(i);
  }
}
function termTheme() {
  const cs = getComputedStyle(document.documentElement);
  const v = n => cs.getPropertyValue(n).trim() || null;
  return { background: v('--bg'), foreground: v('--text-2'), cursor: v('--accent'), cursorAccent: v('--bg') };
}
function attachTerm(id, host) {
  if (!host) return;
  for (const h of [...observedHosts]) if (!h.isConnected) { resizeObs.unobserve(h); observedHosts.delete(h); }
  let rec = terms.get(id);
  if (!rec) {
    const term = new window.Terminal({
      fontSize: 12.5, fontFamily: '"Cascadia Code","JetBrains Mono",Consolas,monospace',
      cursorBlink: true, scrollback: 5000, theme: termTheme(), allowProposedApi: true,
    });
    const fit = new window.FitAddon.FitAddon();
    term.loadAddon(fit);
    term.open(host);
    if (state.raw[id]) term.write(state.raw[id]);
    term.onData(d => api.ptyWrite(id, d));
    rec = { term, fit };
    terms.set(id, rec);
  } else if (rec.term.element && rec.term.element.parentElement !== host) {
    host.appendChild(rec.term.element);
  }
  resizeObs.observe(host);
  observedHosts.add(host);
  setTimeout(() => { try { rec.fit.fit(); api.ptyResize(id, rec.term.cols, rec.term.rows); rec.term.focus(); } catch {} }, 30);
}
function gcTerms() {
  const keep = new Set(panes.filter(p => p.tab).map(p => p.tab));
  for (const [id, rec] of [...terms]) if (!keep.has(id)) { try { rec.term.dispose(); } catch {} terms.delete(id); }
}
function defaultMode(id) {
  const r = state.running[id];
  return (r && r.pty && XTERM_OK()) ? 'term' : 'log';
}
function setPaneTab(i, id) {
  const other = 1 - i;
  if (panes[other].tab === id) panes[other].tab = panes[i].tab || panes[other].tab;
  if (i === 0) activeTab = id;
  panes[i].tab = id;
  panes[i].mode = defaultMode(id);
  panes[i].lastKey = '';
  panes[i].replay = null;
  shownMap.delete(i);
  autoScroll = true;
  if (!state.logs[id]) state.logs[id] = [];
  gcTerms();
  ensureHistory(id);
  refreshLogTabs();
}
export function openLogPanel(serviceId) {
  const panel = document.getElementById('logpanel');
  panel.classList.remove('collapsed');
  if (serviceId) setPaneTab(0, serviceId);
  else refreshLogTabs();
}
async function ensureHistory(id) {
  if (state.historyLoaded[id]) return;
  state.historyLoaded[id] = true;
  if (state.logs[id] && state.logs[id].length) return;
  const arr = await api.loadLogHistory(id).catch(() => []);
  if (arr && arr.length && !(state.logs[id] && state.logs[id].length)) {
    state.logs[id] = arr;
    for (let i = 0; i < 2; i++) if (panes[i].tab === id && panes[i].mode === 'log') renderLogBody(i);
  }
}
function onPanelClick(e) {
  const panel = document.getElementById('logpanel');   /* [eslint no-undef 擒获] 原引用其他函数作用域的 panel，快捷时间过滤点击必抛 ReferenceError */
  const quick = e.target.closest('[data-lquick]')?.dataset.lquick;
  if (quick) {
    if (quick === 'all') { logFilter.from = logFilter.to = null; panel.querySelector('#logFrom').value = ''; panel.querySelector('#logTo').value = ''; }
    else {
      const ms = { '1m': 60000, '5m': 300000, '15m': 900000 }[quick];
      logFilter.from = Date.now() - ms; logFilter.to = null;
      const d = new Date(logFilter.from), p = n => String(n).padStart(2, '0');
      panel.querySelector('#logFrom').value = `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
      panel.querySelector('#logTo').value = '';
    }
    scheduleAll();
    return;
  }
  const foldEl = e.target.closest('.fold-head');
  if (foldEl) {
    const paneIdx = +foldEl.closest('.log-pane').dataset.pane;
    const entries = (state.logs[panes[paneIdx].tab] || []).filter(en => filterEntry(en, paneIdx));
    const items = buildItems(entries, noFilterNow(paneIdx));
    const g = items.find(x => x.fold && x.fold[0].ts === +foldEl.dataset.fold);
    if (g) { foldOpen.set(g.fold[0], !foldOpen.get(g.fold[0])); renderLogBody(paneIdx); }
    return;
  }
  const tabEl = e.target.closest('[data-tab]');
  if (tabEl) { setPaneTab(+tabEl.dataset.panerow || 0, tabEl.dataset.tab); return; }
  const paneEl = e.target.closest('.log-pane');
  if (paneEl) { focusPane = +paneEl.dataset.pane; updateSubbar(); }
  const lmode = e.target.closest('[data-lmode]')?.dataset.lmode;
  if (lmode) { panes[focusPane].mode = lmode; renderPane(focusPane, true); updateSubbar(); return; }
  const act = e.target.closest('[data-lact]')?.dataset.lact;
  if (act === 'toggle') toggleCollapse();
  if (act === 'ana' && panes[focusPane].tab) return openAnalysis(panes[focusPane].tab);
  if (act === 'fts') return openFtsModal(jumpToLog);
  if (act === 'live') {
    panes[focusPane].replay = null;
    document.getElementById('replayBar').style.display = 'none';
    renderPane(focusPane, true);
    return;
  }
  if (act === 'split') {
    split = !split;
    if (split && !panes[1].tab) {
      const others = Object.keys(state.running).filter(x => x !== activeTab);
      if (others.length) { panes[1].tab = others[0]; panes[1].mode = defaultMode(panes[1].tab); panes[1].lastKey = ''; }
    }
    if (!split) { panes[1].tab = null; panes[1].lastKey = ''; }
    gcTerms();
    refreshLogTabs();
  }
  if (act === 'export' && panes[focusPane].tab) doExport();
  if (act === 'copy') navigator.clipboard.writeText(currentLogText()).then(() => toast(t('toast.copied'), 'ok', 1500));
  if (act === 'clear') {
    const id = panes[focusPane].tab;
    if (id) {
      state.logs[id] = []; state.raw[id] = '';
      api.clearLogs(id);
      if (panes[focusPane].mode === 'log') renderLogBody(focusPane);
      renderHist();
      toast(t('log.cleared'), 'ok', 1200);
    }
  }
}
function toggleCollapse() {
  const panel = document.getElementById('logpanel');
  if (panel.classList.contains('collapsed')) {
    panel.classList.remove('collapsed');
    if (expandedH) panel.style.height = expandedH + 'px';
    refreshLogTabs();
  } else {
    expandedH = panel.offsetHeight;
    panel.classList.add('collapsed');
  }
}
function initResize() {
  const handle = document.getElementById('logResize');
  handle.addEventListener('mousedown', e => {
    e.preventDefault();
    const panel = document.getElementById('logpanel');
    if (panel.classList.contains('collapsed')) return;
    let moved = false;
    const move = ev => {
      moved = true;
      const h = Math.max(140, Math.min(window.innerHeight * 0.75, window.innerHeight - ev.clientY));
      panel.style.height = h + 'px';
    };
    const up = async () => {
      document.removeEventListener('mousemove', move);
      if (moved) {
        const h = panel.offsetHeight;
        if (h >= 140) { state.settings.logPanelHeight = h; try { await api.saveSettings({ logPanelHeight: h }); } catch {} }
      }
    };
    document.addEventListener('mousemove', move);
    document.addEventListener('mouseup', up, { once: true });
  });
}
/* ---------- 日志渲染（v6：分页挂载虚拟滚动） ---------- */
const scheduleAll = debounce(() => {                      /* D2：不再强制贴底 */
  if (panes[0].mode === 'log') renderLogBody(0);
  if (split && panes[1].mode === 'log') renderLogBody(1);
  renderHist();
}, 250);
async function renderLogBody(i, keep) {
  const pane = panes[i];
  const body = document.querySelector(`.log-body[data-pane="${i}"]`);
  if (!body || !pane.tab) return;
  const all = (state.logs[pane.tab] || []);
  let entries;
  const idxs = await filterIdxsOffload(all);         /* [v13.1] 过滤下放（命中时 worker 返回 idxs，回退=全量） */
  if (idxs) entries = idxs.map(k => all[k]).filter(en => { const rp = panes[i].replay; return en && !(rp && en.ts > rp); });
  else entries = all.filter(en => filterEntry(en, i));
  const items = buildItems(entries, noFilterNow(i));
  const maxShown = shownMap.get(i) || PAGE;
  const slice = items.slice(-maxShown);
  const prevTop = body.scrollTop;
  const stickBottom = autoScroll;
  body.innerHTML = '<div class="vlist" style="position:relative"></div>';
  const vl = body.firstElementChild;
  const pages = Math.max(1, Math.ceil(slice.length / VPAGE));
  const pfx = pageKeyOf(i, pane.tab, slice);
  const hOf = p => pageHCache.get(pfx + p) || VPAGE * EST_LINE;
  let laying = false;
  const layout = async () => {
    if (laying) return;
    laying = true;
    try {
      if (!vl.isConnected) return;
      const st = body.scrollTop, vh = body.clientHeight;
      let top = 0;
      const mount = [];
      for (let p = 0; p < pages; p++) {
        const h = hOf(p);
        if (top + h > st - 400 && top < st + vh + 400) mount.push({ p, top, h });
        top += h;
      }
      vl.style.height = top + 'px';
      vl.innerHTML = '';
      for (const m of mount) {
        const pageItems = slice.slice(m.p * VPAGE, (m.p + 1) * VPAGE);
        const htmls = await pageHtmls(pageItems);
        if (!vl.isConnected) return;
        const div = document.createElement('div');
        div.className = 'vpage';
        div.style.cssText = `position:absolute;left:0;right:0;top:${m.top}px`;
        div.innerHTML = pageItems.map((it, j) => htmls[j] || itemHtml(it)).join('');
        vl.appendChild(div);
        const real = div.offsetHeight;
        if (Math.abs(real - m.h) > 4) pageHCache.set(pfx + m.p, real);
      }
      document.getElementById('logLines').textContent = t('log.linesN', { n: `${Math.min(slice.length, entries.length)}/${entries.length}` });
      if (stickBottom) body.scrollTop = body.scrollHeight;
      else if (keep) body.scrollTop = body.scrollHeight - keep.prevH + keep.prevTop;
      else body.scrollTop = Math.min(prevTop, Math.max(0, body.scrollHeight - body.clientHeight));
    } finally { laying = false; }
  };
  body.onscroll = () => {
    autoScroll = body.scrollHeight - body.scrollTop - body.clientHeight < 48;
    layout();
    if (body.scrollTop < 40) {
      const cur = shownMap.get(i) || PAGE;
      if (cur < items.length) { shownMap.set(i, cur + PAGE); renderLogBody(i); }
    }
  };
  if (!keep && !stickBottom) body.scrollTop = prevTop;
  layout();
  renderHist();
}


/* ---------- 时间轴直方图 + 重放 ---------- */
function renderHist() {
  const host = document.getElementById('logHist');
  if (!host) return;
  const replayBar = document.getElementById('replayBar');
  const rp = panes[focusPane].replay;
  if (rp) {
    replayBar.style.display = '';
    document.getElementById('replayAt').textContent = fmtTime(rp);
  } else replayBar.style.display = 'none';
  const id = panes[focusPane].tab;
  const entries = (id && state.logs[id]) || [];
  if (!entries.length) { host.innerHTML = ''; return; }
  const N = 64;
  const t0 = entries[0].ts, t1 = entries[entries.length - 1].ts;
  const span = Math.max(1, t1 - t0);
  const counts = new Array(N).fill(0);
  const errs = new Array(N).fill(0);
  for (const en of entries) {
    const b = Math.min(N - 1, Math.floor((en.ts - t0) / span * N));
    counts[b]++;
    if (en.stream === 'stderr') errs[b]++;
  }
  const max = Math.max(1, ...counts);
  host.innerHTML = counts.map((c, b) => {
    const h = Math.max(c ? 8 : 2, Math.round(c / max * 100));
    const bucketEnd = t0 + Math.round(span * (b + 1) / N);
    return `<div class="hist-col ${errs[b] ? 'has-err' : ''}" data-end="${bucketEnd}" style="height:${h}%"></div>`;
  }).join('');
  host.onclick = e => {
    const col = e.target.closest('.hist-col');
    if (!col) return;
    panes[focusPane].replay = +col.dataset.end;
    renderPane(focusPane, true);
    renderHist();
  };
}
function updateSubbar() {
  const pane = panes[focusPane];
  const id = pane.tab;
  const canTerm = !!id && XTERM_OK() && (state.raw[id] != null || (state.running[id] || {}).pty);
  document.getElementById('logModeSeg').style.display = canTerm ? 'flex' : 'none';
  document.querySelectorAll('.log-mode-btn').forEach(b => b.classList.toggle('active', b.dataset.lmode === pane.mode));
  const isLog = pane.mode === 'log';
  for (const sel of ['#logSearch', '#logStream', '#logFrom', '#logTo']) document.querySelector(sel).style.display = isLog ? '' : 'none';
  document.querySelector('.log-regex').style.display = isLog ? '' : 'none';
  document.querySelectorAll('[data-lquick]').forEach(b => b.style.display = isLog ? '' : 'none');
}
/* ---------- [v6] 智能分析弹窗（聚类 + LLM） ---------- */
export function jumpToLog(serviceId, ts) {
  openLogPanel(serviceId);
  panes[0].mode = 'log';
  panes[0].replay = ts;
  renderPane(0, true);
}
/* [N66] 分析 / FTS 弹窗见 ./log-modals.js；jumpToLog 供 FTS 结果注入 */

/* ---------- 数据入口 ---------- */
const LOG_LIMIT = 3000;                                   /* [Q-03] 与主进程 LOG_LIMIT（main.js:405）对齐 */
let histTimer = null;
function scheduleHist() {                                 /* [D-03] 高频日志逐条触发 O(n) 全量分桶 → 250ms 防抖 */
  if (histTimer) return;
  histTimer = setTimeout(() => { histTimer = null; renderHist(); }, 250);
}
export function appendLogEntries(serviceId, entries) {
  if (!Array.isArray(entries) || !entries.length) return;
  if (!state.logs[serviceId]) state.logs[serviceId] = [];
  const arr = state.logs[serviceId];
  let touched = false, needPane = false;
  for (const entry of entries) {
    if (!entry) continue;
    arr.push(entry);
    touched = true;
    for (let i = 0; i < (split ? 2 : 1); i++) {
      const pane = panes[i];
      if (pane.tab !== serviceId || pane.mode !== 'log') continue;
      if (pane.replay && entry.ts > pane.replay) continue;
      needPane = true;
    }
  }
  if (!touched) return;
  if (arr.length > LOG_LIMIT + 500) arr.splice(0, arr.length - LOG_LIMIT);   /* 批量裁剪（上限≈LOG_LIMIT+500）：原每次超限 O(N) 搬移 */
  if (needPane) scheduleAll();                          /* 批量重渲（已尊重滚动位置） */
  scheduleHist();
}
export function appendLogEntry(serviceId, entry) { appendLogEntries(serviceId, [entry]); }

export function appendPtyData(serviceId, data) {
  if (!state.raw[serviceId]) state.raw[serviceId] = '';
  state.raw[serviceId] = (state.raw[serviceId] + data).slice(-400000);
  for (let i = 0; i < (split ? 2 : 1); i++) {
    if (panes[i].tab === serviceId && panes[i].mode === 'term') {
      const rec = terms.get(serviceId);
      if (rec) { try { rec.term.write(data); } catch {} }
    }
  }
}
function currentLogText() {
  const pane = panes[focusPane];
  if (!pane.tab) return '';
  if (pane.mode === 'term') {
    const rec = terms.get(pane.tab);
    return (rec ? rec.term.getSelection() : '') || state.raw[pane.tab] || '';
  }
  return (state.logs[pane.tab] || []).filter(en => filterEntry(en)).map(l => `[${fmtTime(l.ts)}][${l.stream}] ${stripAnsi(l.text)}`).join('\n');
}
async function doExport() {
  const id = panes[focusPane].tab;
  const p = await api.saveLogFile(id, currentLogText());
  if (p) toast(t('log.exported', { p }), 'ok', 4200);
}
export function invalidateLocalLogs(serviceId) {
  state.historyLoaded[serviceId] = false;
  for (let i = 0; i < 2; i++)
    if (panes[i].tab === serviceId && panes[i].mode === 'log') { panes[i].lastKey = ''; renderPane(i, true); }
}
