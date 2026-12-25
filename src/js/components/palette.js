/** [v7] 命令面板：Ctrl+K；命令/服务/方案/工作区/日志全局检索 */
import { api, esc, toast } from '../ui.js';
import { t } from '../i18n.js';
import { state, isRunning } from '../store.js';
import { openEditor } from './editor.js';
import { openLogPanel, jumpToLog } from './logPanel.js';
let open = false, items = [], filtered = [], sel = 0;
function score(q, s) {
  q = q.toLowerCase(); s = s.toLowerCase();
  let qi = 0, sc = 0, streak = 0;
  for (let i = 0; i < s.length && qi < q.length; i++) {
    if (s[i] === q[qi]) { qi++; streak++; sc += 1 + streak; } else streak = 0;
  }
  return qi === q.length ? sc : -1;
}
function click(sel, action) { const el = document.querySelector(sel); if (el) { el.click(); return true; } if (action) action(); return false; }
function buildItems() {
  const items = [];
  const view = id => ({ label: t('nav.' + id), section: t('pl.view'), icon: '▦', run: () => click(`.nav-item[data-view="${id}"]`) });
  items.push(
    { label: t('svc.addService'), section: t('pl.command'), icon: '＋', run: () => { click('.nav-item[data-view="services"]'); setTimeout(() => click('[data-action="add-service"]'), 60); } },
    { label: t('common.startAll'), section: t('pl.command'), icon: '▶', run: () => { click('.nav-item[data-view="services"]'); setTimeout(() => click('[data-action="start-all"]'), 60); } },
    { label: t('common.stopAll'), section: t('pl.command'), icon: '■', run: () => { click('.nav-item[data-view="services"]'); setTimeout(() => click('[data-action="stop-all"]'), 60); } },
    { label: t('tm.scan'), section: t('pl.command'), icon: '🔍', run: () => { click('.nav-item[data-view="terminals"]'); setTimeout(() => click('[data-action="scan-terminals"]'), 60); } },
    { label: t('sc.run'), section: t('pl.command'), icon: '🩺', run: () => click('[data-action="selfcheck"]') || toast(t('wz.selfcheckHint'), 'info') },
    { label: t('wz.rerun'), section: t('pl.command'), icon: '👋', run: () => click('[data-action="wizard"]') },
    { label: t('st.export'), section: t('pl.command'), icon: '⤓', run: () => click('[data-action="export-data"]') },
    view('services'), view('dashboard'), view('depgraph'), view('archive'), view('terminals'), view('settings'),
  );
  for (const s of state.services) {
    const run = isRunning(s.id);
    items.push({ label: `${run ? '■' : '▶'} ${s.name}`, hint: run ? t('common.stop') : t('common.start'), section: t('pl.service'), icon: '⚡',
      run: () => { run ? api.stopService(s.id) : api.launchService(s.id).then(r => { if (!r.ok) toast(r.error, 'err'); }); } });
    items.push({ label: `✎ ${s.name}`, hint: t('common.edit'), section: t('pl.service'), icon: '✎', run: () => openEditor(s) });
    items.push({ label: `📄 ${s.name}`, hint: t('log.title'), section: t('pl.service'), icon: '📄', run: () => openLogPanel(s.id) });
    items.push({ label: `🗂 ${s.name}`, hint: t('common.openDir'), section: t('pl.service'), icon: '🗂', run: () => api.openPath(s.path) });
  }
  for (const p of state.profiles) items.push({ label: `▶ ${p.name}`, hint: t('pr.apply'), section: t('pl.profile'), icon: '🧩',
    run: async () => { const r = await api.applyProfile(p.id, true); r.ok ? toast(t('pr.applied', { x: r.started.length, y: r.stopped.length }), 'ok', 3000) : toast(r.error, 'err'); } });
  for (const w of state.workspaces) items.push({ label: `🖥 ${w.name}`, hint: t('ws.select'), section: t('pl.workspace'), icon: '🖥',
    run: () => { const sel = document.querySelector('[data-bind="ws"]'); if (sel) { sel.value = w.id; sel.dispatchEvent(new Event('change', { bubbles: true })); } } });
  return items;
}
export function initPalette() {
  document.addEventListener('keydown', e => {
    if ((e.ctrlKey || e.metaKey) && (e.key === 'k' || e.key === 'K')) { e.preventDefault(); toggle(); }
  });
}
function toggle() { open ? hide() : show(); }
function hide() { open = false; const el = document.getElementById('palette'); if (el) el.remove(); }
function show() {
  open = true;
  items = buildItems();
  sel = 0;
  const el = document.createElement('div');
  el.id = 'palette';
  el.innerHTML = `
    <div class="pal-mask"></div>
    <div class="pal-box">
      <input class="pal-input" placeholder="${esc(t('pl.ph'))}" />
      <div class="pal-list"></div>
      <div class="pal-foot">↑↓ ${esc(t('pl.nav'))} · Enter ${esc(t('pl.run'))} · Esc</div>
    </div>`;
  document.body.appendChild(el);
  const input = el.querySelector('.pal-input');
  input.focus();
  input.addEventListener('input', () => { refresh(input.value); });
  input.addEventListener('keydown', e => {
    if (e.key === 'ArrowDown') { e.preventDefault(); sel = Math.min(sel + 1, filtered.length - 1); render(); }
    if (e.key === 'ArrowUp') { e.preventDefault(); sel = Math.max(sel - 1, 0); render(); }
    if (e.key === 'Enter') { e.preventDefault(); const it = filtered[sel]; if (it) { hide(); it.run(); } }
    if (e.key === 'Escape') hide();
  });
  el.querySelector('.pal-mask').addEventListener('click', hide);
  refresh('');
  async function refresh(q) {
    q = q.trim();
    filtered = q ? items.map(it => ({ it, s: score(q, it.label + ' ' + (it.hint || '')) })).filter(x => x.s >= 0)
      .sort((a, b) => b.s - a.s).map(x => x.it) : items.slice(0, 40);
    sel = 0;
    render();
    if (q.length >= 3 && state.ftsReady) {
      const r = await api.logsSearch({ q, limit: 5 }).catch(() => null);
      if (r && r.ok && r.results?.length && open) {
        filtered = [...filtered, ...r.results.map(res => {
          const svc = state.services.find(s => s.id === res.service);
          return { label: `🔎 ${String(res.snip ?? '').slice(0, 60)}`, hint: (svc ? svc.name : '') + ' · ' + new Date(res.ts).toLocaleTimeString(), section: t('pl.log'), icon: '🔎',
            run: () => jumpToLog(res.service, res.ts) };
        })];
        render();
      }
    }
  }
  function render() {
    const list = el.querySelector('.pal-list');
    list.innerHTML = filtered.slice(0, 60).map((it, i) => `
      <div class="pal-item ${i === sel ? 'sel' : ''}" data-i="${i}">
        <span class="pal-ic">${it.icon || '·'}</span>
        <span class="pal-lb">${esc(it.label)}</span>
        ${it.hint ? `<span class="pal-hint">${esc(it.hint)}</span>` : ''}
        <span class="pal-sec">${esc(it.section)}</span>
      </div>`).join('') || `<div class="pal-empty">${esc(t('pl.empty'))}</div>`;
    list.querySelectorAll('.pal-item').forEach(n => {
      n.addEventListener('click', () => { const it = filtered[+n.dataset.i]; if (it) { hide(); it.run(); } });
      n.addEventListener('mousemove', () => { if (sel !== +n.dataset.i) { sel = +n.dataset.i; render(); } });
    });
    const selEl = list.querySelector('.pal-item.sel');
    if (selEl) selEl.scrollIntoView({ block: 'nearest' });
  }
}
