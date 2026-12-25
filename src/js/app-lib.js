/* [N68 MNT005] app.js 拆分：DOM 渲染无关的纯函数（统计聚合/导出/模板预览），供渲染层与单元测试共用 */
export function hourlyAlertCounts(list, now = Date.now()) {
  const hours = new Array(24).fill(0);
  for (const x of list || []) if (now - x.ts < 86400000) hours[new Date(x.ts).getHours()]++;
  return hours;
}

export function cfgProposalStats(props) {
  const st = {};
  for (const p2 of props || []) {
    const u2 = p2.by || '?';
    st[u2] = st[u2] || { propose: 0, approve: 0, reject: 0, sumMin: 0, decided: 0 };
    st[u2].propose++;
    if (p2.status === 'approved') st[u2].approve++;
    if (p2.status === 'rejected') st[u2].reject++;
    if ((p2.status === 'approved' || p2.status === 'rejected') && p2.decidedAt && p2.ts) {
      st[u2].sumMin += Math.max(0, (+p2.decidedAt - +p2.ts) / 60000); st[u2].decided++;
    }
  }
  const out = {};
  for (const [u2, s] of Object.entries(st))
    out[u2] = { propose: s.propose, approve: s.approve, reject: s.reject,
      avgDecideMin: s.decided ? Math.round(s.sumMin / s.decided) : null };
  return out;
}

export function alertsCsv(list) {
  return 'ts,kind,name,services,cond\n' + (list || []).map(x =>
    [new Date(x.ts).toISOString(), x.kind, x.name, x.services, x.cond].map(v => '"' + String(v ?? '').replace(/"/g, '""') + '"').join(',')).join('\n');
}

export const os_hostname_placeholder = '\u0000h';
export function renderPreview(tpl) {
  return String(tpl || '').replace(/\{(\w+)\}/g, (m, k) => ({ host: os_hostname_placeholder, service: 'api-server', name: 'api-server', cond: 'cpu > 80 for 30s', metric: 'cpu', value: '92', ts: new Date().toLocaleString(), message: '…' }[k] ?? m)).replaceAll(os_hostname_placeholder, 'my-host');
}
