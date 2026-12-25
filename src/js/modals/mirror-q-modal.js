/* [N125] 设置页镜像隔离源面板刷新（自 app-modals.js 按弹窗职责归位） */
import { api, esc } from '../ui.js';
import { t } from '../i18n.js';
export async function refreshMirrorQBox() {   /* [N63 R293] 设置页隔离源查询/解除 */
  const box = document.getElementById('mirrorQBox');
  if (!box || typeof api.marketQuarantine !== 'function') return;
  try {
    const r = await api.marketQuarantine();
    const list = (r && r.list) || [];
    box.innerHTML = list.length ? list.map(x => `<div class="settings-row"><div class="s-sub mono">${esc(x.url)} · ${new Date(x.until).toLocaleTimeString()}</div><button class="btn sm ghost" data-action="market-qclear" data-url="${esc(x.url)}">${esc(t('mk.qClear'))}</button></div>`).join('') : `<span class="s-sub">—</span>`;
  } catch { /* ignore */ }
}
