import { api, toast, TYPE_META, esc, debounce, uuid, closeMenu } from './ui.js';
import { t, initI18n } from './i18n.js';
import { state, refresh, reload, isRunning } from './store.js';
import { openEditor, isDrawerOpen, closeDrawer } from './components/editor.js';
import { openLogPanel } from './components/logPanel.js';

/* [N68 MNT005] app.js 拆分：全局 DOM 输入事件（点击分发/拖拽/表单/快捷键/键盘导航） */

/* ---------- 全局文件夹拖拽 ---------- */
let dragDepth = 0;
const hasFiles = e => e.dataTransfer && [...(e.dataTransfer.types || [])].includes('Files');

async function saveHotkeyPatch(mut) {
  const hotkeys = JSON.parse(JSON.stringify(state.settings.hotkeys || {}));
  mut(hotkeys);
  const r = await api.saveSettings({ hotkeys });
  if (r.ok) {
    state.settings = r.settings;
    toast(t('toast.settingsSaved'), 'ok', 1200);
    if (r.shortcutErrors && r.shortcutErrors.length) toast(t('toast.hkFail', { list: r.shortcutErrors.join('、') }), 'err', 4200);
  }
}

async function quickAdd(dirs) {
  const layer = document.getElementById('modalLayer');
  layer.innerHTML = `
    <div class="modal">
      <div class="modal-head"><h3>${esc(t('qa.title', { n: dirs.length }))}</h3></div>
      <div class="modal-body">
        <div class="qa-list">${dirs.map(d => `
          <div class="qa-row" data-path="${esc(d.path)}">
            <input type="checkbox" checked style="width:16px;height:16px" />
            <div class="svc-icon letter" style="width:34px;height:34px;background:${(TYPE_META[d.type] || TYPE_META.generic).color}22;color:${(TYPE_META[d.type] || TYPE_META.generic).color};border:1.5px solid ${(TYPE_META[d.type] || TYPE_META.generic).color}55;font-size:15px;display:grid;place-items:center;border-radius:10px">${esc((d.name || '?').charAt(0).toUpperCase())}</div>
            <div class="qa-main">
              <input class="input sm qa-name" value="${esc(d.name)}" />
              <div class="qa-sub mono">${esc(d.path)}</div>
            </div>
            <span class="type-badge" style="--tc:${(TYPE_META[d.type] || TYPE_META.generic).color}">${esc(t('type.' + (TYPE_META[d.type] ? d.type : 'generic')))}</span>
          </div>`).join('')}</div>
        <p class="hint">${esc(t('qa.hint'))}</p>
      </div>
      <div class="modal-foot">
        <button class="btn ghost" data-act="cancel">${esc(t('common.cancel'))}</button>
        <button class="btn primary" data-act="ok">${esc(t('qa.addAll'))}</button>
      </div>
    </div>`;
  layer.classList.add('open');
  setTimeout(() => { const f = layer.querySelector('button:not(:disabled), input:not(:disabled)'); if (f) f.focus(); }, 0);   /* [P-12] */
  layer.onclick = async e => {
    if (e.target === layer || e.target.closest('[data-act=cancel]')) { layer.classList.remove('open'); layer.innerHTML = ''; return; }
    if (!e.target.closest('[data-act=ok]')) return;
    let n = 0;
    for (const row of layer.querySelectorAll('.qa-row')) {
      if (!row.querySelector('input[type=checkbox]').checked) continue;
      const p = row.dataset.path;
      const info = dirs.find(d => d.path === p);
      const name = row.querySelector('.qa-name').value.trim() || p.split(/[\\/]/).pop();
      const commands = (info?.suggestedCommands || []).slice(0, 3).map(c => ({
        id: uuid(), name: c.name, cmd: c.cmd, cmdType: c.cmdType, terminalId: '', enabled: true, exec: 'and',
      }));
      await api.saveService({ name, path: p, note: '', type: info?.type || 'generic', commands, icon: { type: 'letter', value: '' }, color: '', pinned: false, archived: false, tags: [], openUrl: '' });
      n++;
    }
    layer.classList.remove('open'); layer.innerHTML = '';
    await reload();
    toast(t('qa.addedN', { n }), 'ok');
  };
}


export function bindDomEvents(ctx) {
  document.addEventListener('click', async e => {
    const fedUrl = e.target.closest('[data-fedurl]');
    if (fedUrl) { api.openUrl(fedUrl.dataset.fedurl); return; }
    const jump = e.target.closest('[data-jump]');
    if (jump) { const s = state.services.find(x => x.id === jump.dataset.jump); if (s) openEditor(s); return; }
    const tagChip = e.target.closest('.tag-chip[data-tag]');
    if (tagChip) { state.tagFilter = tagChip.dataset.tag; ctx.doRender(); return; }
    const nav = e.target.closest('.nav-item');
    if (nav) { ctx.switchView(nav.dataset.view); return; }
    const chip = e.target.closest('.chip[data-filter]');
    if (chip) { state.statusFilter = chip.dataset.filter; ctx.doRender(); return; }
    const seg = e.target.closest('.seg-btn[data-layout]');
    if (seg) { state.layout = seg.dataset.layout; ctx.doRender(); return; }
    const btn = e.target.closest('[data-action]');
    if (btn && (document.getElementById('content').contains(btn) || document.getElementById('topbar').contains(btn))) {
      await ctx.handleAction(btn); return;
    }
    const card = e.target.closest('.card[data-id], .row[data-id]');
    if (card && isRunning(card.dataset.id) && !e.target.closest('button,input,select,a,label')) openLogPanel(card.dataset.id);
  });
  document.addEventListener('lsm:edit-service', e => {
    const s = state.services.find(x => x.id === e.detail);
    if (s) openEditor(s);
  });
  /* ---------- 全局输入 / 设置 / 快捷键 ---------- */
  const debouncedContent = debounce(() => ctx.renderContent(), 200);
  document.addEventListener('input', e => {
    if (e.target.dataset?.bind === 'query') { state.query = e.target.value; debouncedContent(); }
  });
  document.addEventListener('change', async e => {
    const bind = e.target.dataset?.bind;
    if (bind === 'sort') { state.sort = e.target.value; ctx.renderContent(); return; }
    if (bind === 'tagfilter') { state.tagFilter = e.target.value; ctx.renderContent(); return; }
    if (bind === 'profile') { state.profileSel = e.target.value; return; }
    if (bind === 'ws') {
      state.wsSel = e.target.value;
      const w = state.workspaces.find(x => x.id === state.wsSel);
      if (w) { state.query = w.query || ''; state.tagFilter = w.tagFilter || ''; state.statusFilter = w.statusFilter || 'all'; state.layout = w.layout || state.layout; }
      else { state.query = ''; state.tagFilter = ''; state.statusFilter = 'all'; }
      ctx.doRender();
      return;
    }
    const sy = e.target.dataset?.sync;
    if (sy) {
      const vals = {};
      document.querySelectorAll('[data-sync]').forEach(i => vals[i.dataset.sync] = i.value);
      const r = await api.saveSettings({ sync: vals });
      if (r.ok) { state.settings = r.settings; toast(t('toast.settingsSaved'), 'ok', 1200); }
      return;
    }
    const cf = e.target.dataset?.cfg;
    const cs = e.target.dataset?.cfgsvc;
    if (cs) {
      const o = {};
      document.querySelectorAll('[data-cfgsvc]').forEach(i => o[i.dataset.cfgsvc] = i.value);
      const r = await api.saveSettings({ configService: o });
      if (r.ok) { state.settings = r.settings; toast(t('toast.settingsSaved'), 'ok', 1200); }
      return;
    }
    if (cf) {
      const o = {};
      document.querySelectorAll('[data-cfg]').forEach(i => o[i.dataset.cfg] = i.value);
      const r = await api.saveSettings({ configRepo: o });
      if (r.ok) { state.settings = r.settings; toast(t('toast.settingsSaved'), 'ok', 1200); }
      return;
    }
    const nw = e.target.dataset?.notifyWebhook ?? e.target.dataset?.notifyEvent;
    if (nw) {
      const webhook = {};
      document.querySelectorAll('[data-notify-webhook]').forEach(i => webhook[i.dataset.notifyWebhook] = i.value);
      const events = {};
      document.querySelectorAll('[data-notify-event]').forEach(i => events[i.dataset.notifyEvent] = i.checked);
      const r = await api.saveSettings({ notify: { webhook, events } });
      if (r.ok) { state.settings = r.settings; toast(t('toast.settingsSaved'), 'ok', 1200); }
      return;
    }
    const sk = e.target.dataset?.settings;
    if (sk) {
      const val = e.target.type === 'checkbox' ? e.target.checked : e.target.value;
      let patchObj;
      if (sk.includes('.')) {
        const parts = sk.split('.');
        patchObj = {};
        let cur = patchObj;
        parts.forEach((p, i) => { if (i === parts.length - 1) cur[p] = val; else { cur[p] = {}; cur = cur[p]; } });
      } else patchObj = { [sk]: val };
      const r = await api.saveSettings(patchObj);
      if (r.ok) {
        state.settings = r.settings;
        if (sk.startsWith('card.')) ctx.renderContent();
        if (sk === 'theme') ctx.applyTheme();
        if (sk === 'density') ctx.applyDensity();
        if (sk === 'language') { const i = await api.getI18n(); initI18n(i.dict, i.lang); refresh(); }
        if (sk === 'market.watch') toast(t((r.settings.market || {}).watch ? 'mk.watchOn' : 'mk.watchOff'), 'ok', 2200);
        if (sk === 'market.mirrors') e.target.value = ((r.settings.market || {}).mirrors || []).join(', ');
        toast(t('toast.settingsSaved'), 'ok', 1200);
      }
      return;
    }
    /* app.js change 处理器追加（agent 白名单收集）： */
    const wl = e.target.dataset?.agentwl;
    if (wl) {
      const list = [...document.querySelectorAll('[data-agentwl]:checked')].map(i => i.dataset.agentwl);
      const r = await api.saveSettings({ agent: { whitelist: list } });
      if (r.ok) { state.settings = r.settings; toast(t('toast.settingsSaved'), 'ok', 1200); }
      return;
    }
    const hk = e.target.dataset?.hk;
    if (hk) return saveHotkeyPatch(h => { h[hk] = Object.assign({}, h[hk], { enabled: e.target.checked }); });
    const hka = e.target.dataset?.hkaccel;
    if (hka) return saveHotkeyPatch(h => { h[hka] = Object.assign({}, h[hka], { accel: e.target.value.trim() }); });
    const td = e.target.dataset?.termDefault;
    if (td) {
      const tm = state.terminals.find(x => x.id === td);
      if (tm) { await api.saveTerminal({ ...tm, isDefault: e.target.checked }); await reload(); }
    }
  });
  document.addEventListener('dragenter', e => { if (!hasFiles(e)) return; dragDepth++; document.getElementById('dropOverlay').classList.add('show'); });
  document.addEventListener('dragleave', e => { if (!hasFiles(e)) return; dragDepth = Math.max(0, dragDepth - 1); if (!dragDepth) document.getElementById('dropOverlay').classList.remove('show'); });
  document.addEventListener('dragover', e => { if (hasFiles(e)) e.preventDefault(); });
  document.addEventListener('drop', async e => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    dragDepth = 0;
    document.getElementById('dropOverlay').classList.remove('show');
    const paths = [...e.dataTransfer.files].map(f => { try { return api.getPathForFile(f); } catch { return null; } }).filter(Boolean);
    if (!paths.length) return;
    const dirs = [];
    for (const p of paths) { const info = await api.analyzeDir(p); if (info && info.ok) dirs.push(info); }
    if (!dirs.length) { toast(t('qa.invalid'), 'err'); return; }
    quickAdd(dirs);
  });
  document.getElementById('content').addEventListener('keydown', e => {
    if (['INPUT', 'TEXTAREA', 'SELECT'].includes(e.target.tagName)) return;
    if (state.view !== 'services') return;
    const cards = [...document.querySelectorAll('#content .card[data-id], #content .row[data-id]')];
    if (!cards.length) return;
    const idx = cards.indexOf(document.activeElement);
    const grid = document.querySelector('#content .grid');
    let cols = 1;
    if (grid && cards.length) { const top = cards[0].offsetTop; cols = cards.filter(c2 => c2.offsetTop === top).length || 1; }
    let next = -1;
    if (e.key === 'ArrowRight') next = idx + 1;
    if (e.key === 'ArrowLeft') next = idx - 1;
    if (e.key === 'ArrowDown') next = idx + cols;
    if (e.key === 'ArrowUp') next = idx - cols;
    if (next >= 0 && next < cards.length && idx >= 0) { e.preventDefault(); cards[next].focus(); return; }
    if (idx < 0 && (e.key === 'ArrowDown' || e.key === 'ArrowRight')) { e.preventDefault(); cards[0].focus(); return; }
    if (idx >= 0 && e.key === 'Enter') {
      e.preventDefault();
      const id = cards[idx].dataset.id;
      isRunning(id) ? openLogPanel(id) : ctx.launch(id);
    }
    if (idx >= 0 && (e.key === 'e' || e.key === 'E')) { e.preventDefault(); openEditor(state.services.find(s => s.id === cards[idx].dataset.id)); }
  });
  document.addEventListener('keydown', e => {
    /* [P-12] 模态：Esc 关闭 + Tab 焦点圈禁 */
    const modalLayer = document.getElementById('modalLayer');
    if (modalLayer && modalLayer.classList.contains('open')) {
      if (e.key === 'Escape') { modalLayer.classList.remove('open'); modalLayer.innerHTML = ''; return; }
      if (e.key === 'Tab') {
        const f = [...modalLayer.querySelectorAll('button, input, select, textarea, [href], [tabindex]')].filter(el => !el.disabled && el.offsetParent !== null);
        if (f.length) {
          const first = f[0], last = f[f.length - 1];
          if (e.shiftKey && (document.activeElement === first || !modalLayer.contains(document.activeElement))) { last.focus(); e.preventDefault(); }
          else if (!e.shiftKey && (document.activeElement === last || !modalLayer.contains(document.activeElement))) { first.focus(); e.preventDefault(); }
        }
        return;
      }
    }
    if (e.key === 'Escape') {
      if (document.querySelector('.popover-menu')) closeMenu();
      else if (isDrawerOpen()) closeDrawer();
    }
  });
}
