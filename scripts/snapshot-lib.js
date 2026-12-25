/** [v13.2] 只读单文件 HTML 快照构建器（纯函数；零外链、数据内联） */
const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
function buildSnapshotHtml(payload) {
  const rows = (payload.services || []).map(s => {
    const run = payload.running && payload.running[s.id];
    const h = (payload.health || {})[s.id];
    const m = run ? ((payload.metrics || {})[s.id] || {}) : null;
    const urls = ((payload.urls || {})[s.id] || []).slice(0, 5);
    return `<div class="c${run ? ' on' : ''}"><div class="n">${esc(s.name)}</div>` +
      `<div class="t">${esc(s.type || '')}${run ? (h === 'ready' ? ' · ready' : ' · running') : ' · stopped'}</div>` +
      (m ? `<div class="m">cpu ${m.cpu ?? '—'}% · mem ${m.mem ?? 0}MB</div>` : '') +
      (s.note ? `<div class="m">${esc(String(s.note).slice(0, 80))}</div>` : '') +
      urls.map(u => `<a href="${esc(u)}" target="_blank" rel="noopener">${esc(u)}</a>`).join('') + '</div>';
  }).join('');
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>LSM Snapshot</title><style>body{font-family:-apple-system,"PingFang SC",sans-serif;background:#0b0d13;color:#e8ebf4;padding:16px}
h1{font-size:16px}.sub{color:#6b7488;font-size:12px;margin-bottom:14px}
.c{background:#151a26;border:1px solid #232a3a;border-radius:12px;padding:12px;margin-bottom:8px}
.c.on{border-color:rgba(52,211,153,.35)}.n{font-weight:650;font-size:14px}.t{font-size:11px;color:#6b7488;margin-top:2px}
.m{font-size:11px;color:#6b7488;margin-top:4px}a{color:#5b8cff;text-decoration:none;font-size:12px;margin:4px 8px 0 0;display:inline-block}</style></head>
<body><h1>⚡ LSM 状态快照</h1><div class="sub">${new Date(payload.ts || Date.now()).toLocaleString()} · ${(payload.services || []).length} 服务 · 只读分享</div>
${rows || '<div class="t">no services</div>'}</body></html>`;
}
module.exports = { buildSnapshotHtml };
