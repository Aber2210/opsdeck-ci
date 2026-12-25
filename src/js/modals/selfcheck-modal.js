/* [N125] 环境自检弹窗（自 app-modals.js 按弹窗职责归位） */
import { api, toast, esc } from '../ui.js';
import { t } from '../i18n.js';
export async function showSelfcheck() {
  const r = await api.selfcheck();
  const layer = document.getElementById('modalLayer');
  const row = (k, v) => `<tr><td>${t('sc.' + k)}</td><td class="mono">${v ? '✓ ' + esc(String(v).slice(0, 70)) : '<span style="color:var(--err)">✗ ' + t('sc.miss') + '</span>'}</td></tr>`;
  layer.innerHTML = `
<div class="modal">
  <div class="modal-head"><h3>🩺 ${esc(t('sc.title'))}</h3></div>
  <div class="modal-body">
    <table class="hist-table">
      ${row('node', r.node)}${row('npm', r.npm)}${row('git', r.git)}${row('docker', r.docker)}
      ${r.wsl !== null ? row('wsl', r.wsl) : ''}${row('ssh', r.ssh)}${row('pwsh', r.pwsh)}${row('python', r.python)}
      ${row('curl', r.curl)}${row('terminals', r.terminals)}
      <tr><td>node-pty</td><td>${r.pty ? '✓' : '✗ (' + t('sc.ptyFallback') + ')'}</td></tr>
      <tr><td>FTS</td><td>${r.fts ? '✓' : '… ' + t('sc.ftsLoading')}</td></tr>
    </table>
    <p class="hint mono">${esc(`${r.platform} / ${r.arch} / v${r.version} / ${r.time}`)}</p>
  </div>
  <div class="modal-foot">
    <button class="btn ghost" data-sact="copy">${t('sc.copy')}</button>
    <button class="btn primary" data-sact="close">${t('common.close')}</button>
  </div>
</div>`;
  layer.classList.add('open');
  setTimeout(() => { const f = layer.querySelector('button:not(:disabled), input:not(:disabled)'); if (f) f.focus(); }, 0);   /* [P-12] */
  layer.onclick = e => {
    if (e.target === layer || e.target.closest('[data-sact=close]')) { layer.classList.remove('open'); layer.innerHTML = ''; }
    if (e.target.closest('[data-sact=copy]')) navigator.clipboard.writeText(JSON.stringify(r, null, 2)).then(() => toast(t('toast.copied'), 'ok', 1500));
  };
}
