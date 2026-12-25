/** 终端管理视图 v2（i18n） */
import { api, esc, toast } from '../ui.js';
import { state, reload } from '../store.js';
import { t } from '../i18n.js';
const TERM_KEYS = ['bash', 'powershell', 'pwsh', 'cmd', 'wt', 'other'];
const termLabel = k => t('tt.' + (TERM_KEYS.includes(k) ? k : 'other'));
export function renderTerminals(content) {
  if (!state.terminals.length) {
    content.innerHTML = `
      <div class="empty"><div class="empty-ic">⌨️</div><h3>${esc(t('tm.emptyTitle'))}</h3>
      <p>${esc(t('tm.emptyHint'))}</p>
      <button class="btn primary" data-action="scan-terminals">${esc(t('tm.scan'))}</button></div>`;
    return;
  }
  content.innerHTML = `<div class="term-list">${state.terminals.map(tm => `
    <div class="term-card" data-tid="${tm.id}">
      <div class="term-head">
        <div class="term-icon">⌨️</div>
        <div class="term-title">
          <div class="t-name">${esc(tm.name)} ${tm.isDefault ? `<span class="default-badge">${t('tm.defaultBadge')}</span>` : ''}</div>
          <div class="t-type">${esc(termLabel(tm.type))}</div>
        </div>
        <div class="term-actions">
          <button class="btn sm ghost" data-action="term-test" data-tid="${tm.id}">${t('tm.test')}</button>
          <button class="btn sm ghost" data-action="term-edit" data-tid="${tm.id}">${t('common.edit')}</button>
          <button class="btn sm danger-ghost" data-action="term-delete" data-tid="${tm.id}">${t('common.delete')}</button>
        </div>
      </div>
      <div class="term-path mono" title="${esc(tm.path)}">${esc(tm.path)}</div>
      <div class="term-foot">
        <label class="switch sm"><input type="checkbox" data-term-default="${tm.id}" ${tm.isDefault ? 'checked' : ''} /><span></span></label>
        <span>${esc(t('tm.setDefault'))}</span>
      </div>
    </div>`).join('')}</div>`;
}
export function openTerminalEditor(tm) {
  const layer = document.getElementById('modalLayer');
  const isNew = !tm;
  layer.innerHTML = `
    <div class="modal small">
      <div class="modal-head"><h3>${esc(isNew ? t('tm.add') : t('common.edit'))}</h3></div>
      <div class="modal-body">
        <div class="form-row"><label class="form-label">${esc(t('tm.name'))}</label>
          <input id="tName" class="input" value="${esc(tm?.name || '')}" placeholder="Git Bash" /></div>
        <div class="form-row"><label class="form-label">${esc(t('tm.typeName'))}</label>
          <select id="tType" class="select">
            ${TERM_KEYS.map(v => `<option value="${v}" ${tm?.type === v ? 'selected' : ''}>${esc(t('tt.' + v))}</option>`).join('')}
          </select></div>
        <div class="form-row"><label class="form-label">${esc(t('tm.path'))}</label>
          <div class="inline-flex">
            <input id="tPath" class="input mono" value="${esc(tm?.path || '')}" placeholder="C:\\Program Files\\Git\\bin\\bash.exe" />
            <button class="btn ghost" data-mact="browse">${esc(t('tm.browse'))}</button>
          </div>
          <p class="hint">${esc(t('tm.pathHint'))}</p></div>
        <div class="form-row"><label class="form-label">${esc(t('tm.setDefaultLabel'))}</label>
          <label class="switch"><input type="checkbox" id="tDefault" ${tm?.isDefault ? 'checked' : ''} /><span></span></label></div>
      </div>
      <div class="modal-foot">
        <button class="btn ghost" data-mact="cancel">${esc(t('common.cancel'))}</button>
        <button class="btn primary" data-mact="save">${esc(isNew ? t('common.add') : t('common.save'))}</button>
      </div>
    </div>`;
  layer.classList.add('open');
  const closeModal = () => { layer.classList.remove('open'); layer.innerHTML = ''; };
  layer.onclick = async e => {
    if (e.target === layer) return closeModal();
    const act = e.target.closest('[data-mact]')?.dataset.mact;
    if (act === 'cancel') closeModal();
    if (act === 'browse') {
      const p = await api.pickExecutable();
      if (p) layer.querySelector('#tPath').value = p;
    }
    if (act === 'save') {
      const name = layer.querySelector('#tName').value.trim();
      const p = layer.querySelector('#tPath').value.trim();
      if (!name) return toast(t('tm.errName'), 'err');
      if (!p) return toast(t('tm.errPath'), 'err');
      const r = await api.saveTerminal({
        id: tm?.id || '', name, path: p,
        type: layer.querySelector('#tType').value,
        isDefault: layer.querySelector('#tDefault').checked,
      });
      closeModal();
      if (!r.ok) return toast(r.error || t('toast.saveFail'), 'err');
      await reload(); toast(isNew ? t('toast.terminalAdded') : t('toast.terminalSaved'), 'ok');
    }
  };
}
