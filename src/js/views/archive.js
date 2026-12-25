/** 归档视图 v2（i18n） */
import { state } from '../store.js';
import { esc, iconHtml } from '../ui.js';
import { t } from '../i18n.js';
export function renderArchive(content) {
  if (!state.archived.length) {
    content.innerHTML = `<div class="empty"><div class="empty-ic">🗂️</div><h3>${esc(t('ar.emptyTitle'))}</h3><p>${esc(t('ar.emptyHint'))}</p></div>`;
    return;
  }
  content.innerHTML = `<div class="rows">${state.archived.map(s => `
    <div class="row" data-id="${s.id}">
      ${iconHtml(s, 36)}
      <div class="row-main">
        <div class="row-name">${esc(s.name)}</div>
        <div class="row-sub mono">${esc(s.path)}</div>
      </div>
      <div class="row-actions">
        <button class="btn sm ghost" data-action="restore" data-id="${s.id}">${t('ar.restore')}</button>
        <button class="btn sm danger-ghost" data-action="delete-forever" data-id="${s.id}">${t('ar.deleteForever')}</button>
      </div>
    </div>`).join('')}</div>`;
}
