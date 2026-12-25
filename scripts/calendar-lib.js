/** [v15] 审批日历月度聚合（主进程冒烟 + cal:month IPC + 渲染端消费，单源 CJS） */
function buildCalendarMonth(props, now) {
  const y = now.getFullYear(), mo = now.getMonth();
  const dim = new Date(y, mo + 1, 0).getDate();
  const days = Array.from({ length: dim }, () => ({ p: 0, a: 0, r: 0 }));
  for (const pr of props || []) {
    const d = new Date(pr.ts || 0);
    if (d.getFullYear() !== y || d.getMonth() !== mo) continue;
    const k = { pending: 'p', approved: 'a', rejected: 'r' }[pr.status] || null;
    if (k) days[d.getDate() - 1][k]++;
  }
  return { month: `${y}-${String(mo + 1).padStart(2, '0')}`, days };
}
module.exports = { buildCalendarMonth };
