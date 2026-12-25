/* [N125] LAN 访问二维码弹窗（自 app-modals.js 按弹窗职责归位） */
import { api, toast, esc } from '../ui.js';
import { t } from '../i18n.js';
export async function showLanQr() {
  const r = await api.lanQr();
  if (!r.ok) return toast(r.error, 'err');
  const layer = document.getElementById('modalLayer');
  layer.innerHTML = `
    <div class="modal small"><div class="modal-head"><h3>${esc(t('lan.title'))}</h3></div>
      <div class="modal-body lan-modal">
        <img src="${r.dataUrl}" alt="QR" />
        <div class="lan-url">${esc(r.url)}</div>
        ${r.fingerprint ? `<div class="s-sub mono">${esc(t('lan.fingerprint'))}: ${esc(r.fingerprint.slice(0, 32))}…</div>` : ''}
      </div>
      <div class="modal-foot">
        <button class="btn ghost" data-lq="copy">${t('lan.copy')}</button>
        <button class="btn primary" data-lq="close">${t('common.close')}</button>
      </div></div>`;
  layer.classList.add('open');
  setTimeout(() => { const f = layer.querySelector('button:not(:disabled), input:not(:disabled)'); if (f) f.focus(); }, 0);   /* [P-12] */
  layer.onclick = e => {
    if (e.target === layer || e.target.closest('[data-lq=close]')) { layer.classList.remove('open'); layer.innerHTML = ''; }
    if (e.target.closest('[data-lq=copy]')) navigator.clipboard.writeText(r.url).then(() => toast(t('toast.copied'), 'ok', 1500));
  };
}
