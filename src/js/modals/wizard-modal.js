/* [N125] 首启向导弹窗（自 app-modals.js 按弹窗职责归位；主题/密度由 ctx 按需注入） */
import { api, toast, esc } from '../ui.js';
import { t, initI18n } from '../i18n.js';
import { refresh, reload } from '../store.js';
export async function runWizard(ctx = {}) {
  const layer = document.getElementById('modalLayer');
  const themes = [['dark', t('st.themeD')], ['light', t('st.themeL')], ['system', t('st.themeS')]];
  layer.innerHTML = `
<div class="modal">
  <div class="modal-head"><h3>👋 ${esc(t('wz.title'))}</h3></div>
  <div class="modal-body">
    <p>${esc(t('wz.intro'))}</p>
    <div class="settings-row" style="border-top:none;padding:10px 0">
      <div class="s-title">${esc(t('wz.lang'))}</div>
      <select class="select" id="wzLang" style="width:150px">
        <option value="zh-CN" selected>简体中文</option><option value="en">English</option>
      </select>
    </div>
    <div class="settings-row" style="padding:10px 0">
      <div class="s-title">${esc(t('wz.theme'))}</div>
      <select class="select" id="wzTheme" style="width:150px">
        ${themes.map(x => `<option value="${x[0]}">${x[1]}</option>`).join('')}
      </select>
    </div>
    <div class="settings-row" style="padding:10px 0">
      <div><div class="s-title">${esc(t('wz.terminals'))}</div><div class="s-sub">${esc(t('wz.terminalsHint'))}</div></div>
      <button class="btn ghost" data-wact="scan">${t('tm.scan')}</button>
    </div>
    <div class="settings-row" style="padding:10px 0">
      <div><div class="s-title">${esc(t('wz.examples'))}</div><div class="s-sub">${esc(t('wz.examplesHint'))}</div><div class="s-sub mono" id="wzDir"></div></div>
      <div class="btn-group">
        <button class="btn ghost" data-wact="pick">${t('wz.pickDir')}</button>
        <button class="btn ghost" data-wact="examples">${t('wz.create')}</button>
      </div>
    </div>
    <p class="hint">${esc(t('wz.selfcheckHint'))}</p>
  </div>
  <div class="modal-foot">
    <button class="btn ghost" data-wact="skip">${t('wz.skip')}</button>
    <button class="btn primary" data-wact="done">${t('wz.done')}</button>
  </div>
</div>`;
  layer.classList.add('open');
  setTimeout(() => { const f = layer.querySelector('button:not(:disabled), input:not(:disabled)'); if (f) f.focus(); }, 0);   /* [P-12] */
  let exDir = '';
  layer.onclick = async e => {
    const act = e.target.closest('[data-wact]')?.dataset.wact;
    if (act === 'scan') {
      const r = await api.scanTerminals(); await reload();
      toast(t('toast.scanFoundN', { n: r.added.length, list: r.added.map(x => x.name).join('、') }) || t('toast.scanNone'), r.added.length ? 'ok' : 'info', 3200);
    }
    if (act === 'pick') { const p = await api.selectDirectory(); if (p) { exDir = p; layer.querySelector('#wzDir').textContent = p; } }
    if (act === 'examples') {
      if (!exDir) { const p = await api.selectDirectory(); if (!p) return; exDir = p; layer.querySelector('#wzDir').textContent = p; }
      const r = await api.examplesCreate(exDir);
      if (r.ok) { await reload(); toast(t('wz.created', { n: r.created.length, list: r.created.join('、') || '-' }), 'ok', 3600); }
      else toast(r.error, 'err');
    }
    if (act === 'skip' || act === 'done') {
      if (act === 'done') {
        await api.saveSettings({
          language: layer.querySelector('#wzLang').value,
          theme: layer.querySelector('#wzTheme').value,
          wizardDone: true,
        });
      } else await api.saveSettings({ wizardDone: true });
      layer.classList.remove('open'); layer.innerHTML = '';
      await reload();
      ctx.applyTheme(); ctx.applyDensity();
      const i18 = await api.getI18n(); initI18n(i18.dict, i18.lang);
      refresh();
    }
  };
}
