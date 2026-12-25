/* [N125] 服务运行历史弹窗（自 app-modals.js 按弹窗职责归位） */
import { api, esc, fmtTime } from '../ui.js';
import { t } from '../i18n.js';
import { state } from '../store.js';
export async function showHistory(id) {
  const svc = state.services.find(s => s.id === id);
  const list = (await api.historyGet(id)) || [];
  const layer = document.getElementById('modalLayer');
  layer.innerHTML = `
  <div class="modal">
    <div class="modal-head"><h3>${esc(t('hi.title'))} · ${esc(svc?.name || '')}</h3></div>
    <div class="modal-body">
      ${list.length ? `<table class="hist-table">
        <tr><th>${t('hi.time')}</th><th>${t('hi.mode')}</th><th>${t('hi.exit')}</th><th>${t('hi.duration')}</th><th>${t('hi.script')}</th></tr>
        ${list.map(h => `<tr>
          <td class="mono">${esc(fmtTime(h.ts))}</td><td>${esc(h.mode || '')}</td>
          <td>${h.exitCode == null ? '—' : `<span class="${h.exitCode === 0 ? 'ok-txt' : 'err-txt'}">${h.exitCode}</span>`}</td>
          <td>${h.durationMs != null ? Math.round(h.durationMs / 1000) + 's' : '—'}</td>
          <td class="mono" title="${esc(h.script)}">${esc(String(h.script || '').slice(0, 60))}</td></tr>`).join('')}</table>` : `<p>${esc(t('hi.empty'))}</p>`}
    </div>
    <div class="modal-foot"><button class="btn primary" data-act="close">${t('common.close')}</button></div>
  </div>`;
  layer.classList.add('open');
  setTimeout(() => { const f = layer.querySelector('button:not(:disabled), input:not(:disabled)'); if (f) f.focus(); }, 0);   /* [P-12] */
  layer.onclick = e => { if (e.target === layer || e.target.closest('[data-act=close]')) { layer.classList.remove('open'); layer.innerHTML = ''; } };
}
