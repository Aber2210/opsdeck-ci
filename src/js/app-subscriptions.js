import { api, toast, esc } from './ui.js';
import { t } from './i18n.js';
import { state } from './store.js';
import { refreshLogTabs, appendLogEntry, appendLogEntries, appendPtyData, invalidateLocalLogs } from './components/logPanel.js';
import { setFedResults } from './views/fed.js';
import { runInfoHtml } from './views/services.js';

/* [N124] app-events 按变化原因拆出：主进程 IPC 事件订阅 → 状态同步/局部刷新 */

export function subscribeEvents(ctx) {
  api.onStatus(info => {
    state.running = info || {};
    for (const id of Object.keys(state.metrics)) if (!state.running[id]) delete state.metrics[id];
    for (const id of Object.keys(state.health)) if (!state.running[id]) delete state.health[id];
    refreshLogTabs();
    ctx.doRender();
  });
  api.onLogBatch?.(({ serviceId, entries }) => appendLogEntries(serviceId, entries || []));
  api.onLog?.(({ serviceId, entry }) => appendLogEntry(serviceId, entry));   /* Tauri/兼容回退 */
  api.onUrl(({ serviceId, urls }) => { state.urls[serviceId] = urls || []; ctx.doRender(); });
  api.onHealth(h => { state.health = h || {}; if (['services', 'depgraph'].includes(state.view)) ctx.renderContent(); });
  api.onMetrics(info => {
    state.metrics = info || {};
    if (state.view !== 'services') return;
    /* [D-01] 增量 patch：只更新各卡片 .run-info 文本（原每 5s 全量重建 DOM——丢焦点/丢选择/万级服务卡顿） */
    const cards = document.querySelectorAll('#content .card[data-id]');
    if (!cards.length) { ctx.renderContent(); return; }
    const byId = new Map((state.services || []).map(s => [s.id, s]));   /* 原卡片循环内 find → O(N²) */
    const showM = (state.settings.card || {}).showMetrics !== false;
    let mismatch = false;
    for (const card of cards) {
      const s = byId.get(card.dataset.id);
      const el = card.querySelector('.run-info');
      if (!s || !el) { mismatch = true; break; }
      const html = showM ? esc(runInfoHtml(s, state.running[s.id])) : '';
      if (el.innerHTML !== html) el.innerHTML = html;
    }
    if (mismatch) ctx.renderContent();   /* 卡片集与状态不一致（增删/过滤刚变）→ 兜底全量 */
  });
  api.onPtyData(({ serviceId, data }) => appendPtyData(serviceId, data));
  api.onFtsStatus?.(d => { state.ftsReady = !!(d && d.ready); });
  api.onFedPeers?.(list => { state.fedPeers = list || []; if (state.view === 'fed') ctx.renderContent(); });
  api.onFedResult?.(rs => { setFedResults(rs); if (state.view === 'fed') ctx.renderContent(); });
  api.onLogsInvalidated?.(({ serviceId }) => invalidateLocalLogs(serviceId));
  api.onAgentProposals?.(list => { state.agentProposals = list || []; if (state.view === 'settings') ctx.renderContent(); });
  api.onSyncQueue?.(q => { state.syncQueue = q || []; });
  api.onUpdate(d => {
    if (d.event === 'downloaded') toast(t('st.upDownloaded'), 'ok', 5000);
    if (d.event === 'error') toast(t('st.upErr', { msg: d.message }), 'err', 4200);
  });
  matchMedia('(prefers-color-scheme: light)').addEventListener('change',
    () => { if ((state.settings.theme || 'dark') === 'system') ctx.applyTheme(); });
}
