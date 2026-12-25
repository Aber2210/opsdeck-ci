/* [N125] 内容区无障碍标注（自 app.js doRender 归位：变化原因=a11y aria-label/弹窗 dialog 角色维护） */
export function ensureA11yLabels() {
  const content = document.getElementById('content');
  if (!content || content.dataset.a11yBound) return;
  content.dataset.a11yBound = '1';
  const labelCards = () => {
    document.querySelectorAll('#content .card[data-id], #content .row[data-id]').forEach(el => {
      const name = el.querySelector('.card-name, .row-name')?.textContent?.trim() || '';
      const pill = el.querySelector('.status-pill')?.textContent?.trim() || '';
      if (name) el.setAttribute('aria-label', `${name}，${pill}`);
    });
    document.querySelectorAll('#modalLayer .modal').forEach(m => { m.setAttribute('role', 'dialog'); m.setAttribute('aria-modal', 'true'); });
  };
  new MutationObserver(records => {
    /* 指标增量 patch 只改 .run-info 文本：不触发全量 aria-label 重扫，避免每 5s 全卡片查询 */
    if (records.every(r => r.target.nodeType === 1 && r.target.closest && r.target.closest('.run-info'))) return;
    requestAnimationFrame(labelCards);
  }).observe(content, { childList: true, subtree: true });
  labelCards();
}
