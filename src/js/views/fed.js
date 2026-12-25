/** [v9] 联邦视图：节点列表 + 拓扑 + 聚合服务（只读） */
import { state } from '../store.js';
import { api, esc } from '../ui.js';   /* [warning 分诊] toast/promptDialog 从未使用 */
import { t } from '../i18n.js';
let lastResults = [], overview = null;
export function renderFed(content) {
  const peers = state.fedPeers || [];
  const profs = state.fedProfiles || [];
  const profHtml = profs.length ? `
    <h4 class="fed-sec">${esc(t('fed.profiles'))}</h4>
    <div class="rows">${profs.map(p => `
      <div class="row">
        <div class="row-main"><div class="row-name">${esc(p.name)}</div>
          <div class="row-sub mono">${t('fed.placeN', { l: p.placement.filter(x => !x.node).length, r: p.placement.filter(x => x.node).length })}</div></div>
        <div class="row-actions">
          <button class="btn sm ghost" data-action="fed-profile-apply" data-profile="${esc(p.id)}" data-op="start">▶</button>
          <button class="btn sm danger-ghost" data-action="fed-profile-apply" data-profile="${esc(p.id)}" data-op="stop">■</button>
          <button class="btn sm danger-ghost" data-action="fed-profile-del" data-profile="${esc(p.id)}">🗑</button>
        </div>
      </div>`).join('')}</div>` : '';
  content.innerHTML = `
  <div class="dash-head">
    <span class="tb-sub">${esc(t('fed.sub'))}</span>
    <div class="spacer"></div>
    <button class="btn ghost" data-action="fed-add">＋ ${t('fed.add')}</button>
    <button class="btn ghost" data-action="fed-profile-snapshot">📸 ${t('fed.profSnap')}</button>
    <button class="btn primary" data-action="fed-refresh">⟳ ${t('fed.refresh')}</button>
  </div>

    ${profHtml}
    <div class="fed-topo" id="fedTopo"></div>
    <div class="rows" id="fedList"></div>
    <h4 class="fed-sec">${esc(t('fed.svcTitle'))}</h4>
    <div class="grid" id="fedSvc"></div>`;
  renderPeers(content, peers, lastResults);
  renderSvc(content, lastResults);
  if (overview) renderTopo(content, overview);
  if (Date.now() - (state._fedAt || 0) > 10000) {
    state._fedAt = Date.now();
    api.fedRefresh().catch(() => {});
  }
}
function renderTopo(content, ov) {
  const host = content.querySelector('#fedTopo');
  if (!host) return;
  const nodes = ov.nodes || [];
  const R = 120, cx = 150, cy = 150;
  let out = `<circle cx="${cx}" cy="${cy}" r="34" class="dg-ico"/>`;
  nodes.forEach((n, i) => {
    if (n.self) return;
    const a = (i / Math.max(1, nodes.length - 1)) * Math.PI * 2;
    const x = cx + R * Math.cos(a), y = cy + R * Math.sin(a);
    out += `<line x1="${cx}" y1="${cy}" x2="${x}" y2="${y}" class="dg-edge"/>`;
    out += `<text x="${(cx + x) / 2}" y="${(cy + y) / 2 - 4}" class="dg-type">${n.latency ?? '—'}ms</text>`;
  });
  nodes.forEach((n, i) => {
    const a = (i / Math.max(1, nodes.length - 1)) * Math.PI * 2;
    const x = n.self ? cx : cx + R * Math.cos(a), y = n.self ? cy : cy + R * Math.sin(a);
    out += `<text x="${x}" y="${y + 4}" class="dg-name" text-anchor="middle">${esc(String(n.name).slice(0, 14))}</text>`;
    if (!n.self) out += `<text x="${x}" y="${y + 18}" class="dg-type" text-anchor="middle">${(n.counts && n.counts.running) ?? 0}/${(n.counts && n.counts.services) ?? '?'}</text>`;
  });
  host.innerHTML = `<svg viewBox="0 0 300 300">${out}</svg>`;
}
function renderPeers(content, peers, results) {
  const box = content.querySelector('#fedList');
  if (!box) return;
  if (!peers.length) {
    box.innerHTML = `<div class="empty" style="padding:30px"><div class="empty-ic">🌐</div><h3>${esc(t('fed.none'))}</h3><p>${esc(t('fed.noneHint'))}</p></div>`;
    return;
  }
  box.innerHTML = peers.map(p => {
    const r = results.find(x => x.peer && x.peer.id === p.id);
    const ok = r && r.ok;
    const sub = p.manual ? esc(p.host) : esc(`${p.host}:${p.apiPort || '—'} · v${p.version || '?'}`);
    /* 【D6】未启用 REST 为中性样式；PSK 信任标注 */
    const tail = ok ? ` · ${r.latency}ms · ${esc(t('fed.svcCount', { n: (r.status?.counts?.services) ?? '—', r: (r.status?.counts?.running) ?? 0 }))}`
      : (r && r.error === t('fed.noApi')) ? ` · <span style="color:var(--text-3)">${esc(t('fed.noApi'))}</span>`
      : (r ? ` · ⚠ ${esc(r.error)}` : '');
    const trust = !p.manual && p.discovered ? (p.trust === 'psk' ? ' 🔐' : ' ' + t('fed.open')) : '';
    return `<div class="row">
      <div class="term-icon">${p.manual ? '🔗' : '📡'}</div>
      <div class="row-main">
        <div class="row-name">${esc(p.name || p.host)} ${p.manual ? '<span class="type-badge" style="--tc:#7c869c">manual</span>' : ''}${trust}</div>
        <div class="row-sub mono">${sub}${tail}</div>
      </div>
      ${ok ? `<span class="status-pill on"><i></i>${t('fed.online')}</span>` : `<span class="status-pill"><i></i>${t('fed.offline')}</span>`}
      <div class="row-actions">
        ${p.manual ? `<button class="btn sm danger-ghost" data-action="fed-remove" data-url="${esc(p.host)}">${t('common.delete')}</button>` : ''}
      </div>
    </div>`;
  }).join('');
}
function renderSvc(content, results) {
  const box = content.querySelector('#fedSvc');
  if (!box) return;
  const cards = [];
  for (const r of results) if (r.ok) for (const s of (r.services || []).slice(0, 50)) {
    cards.push(`<div class="card ${s.running ? 'running' : ''}">
      <div class="card-top">
        <div class="svc-icon letter" style="width:40px;height:40px;background:#5b8cff22;color:#5b8cff;border:1.5px solid #5b8cff55;font-size:17px;display:grid;place-items:center;border-radius:10px">${esc((s.name || '?').charAt(0).toUpperCase())}</div>
        <div class="card-title"><div class="card-name">${esc(s.name)}</div>
          <span class="type-badge" style="--tc:#7c869c">${esc(r.peer.name || r.peer.host)}</span></div>
        <span class="status-pill ${s.running ? 'on' : ''}"><i></i>${s.running ? (s.health === 'ready' ? t('hs.ready') : t('common.running')) : t('common.stopped')}</span>
      </div>
      ${(s.urls || []).length ? `<div class="card-cmds">${s.urls.map(u => `<button class="cmd-chip" data-fedurl="${esc(u)}">🌐 ${esc(String(u).replace(/^https?:\/\//, ''))}</button>`).join('')}</div>` : ''}
      ${s.metrics ? `<div class="run-info">CPU ${s.metrics.cpu ?? '—'}% · ${s.metrics.mem ?? 0}MB</div>` : ''}
    </div>`);
  }
  box.innerHTML = cards.join('') || `<div class="empty" style="padding:26px"><p>${esc(t('fed.noSvc'))}</p></div>`;
}
export function setFedPeers(peers) { state.fedPeers = peers || []; }
export function setFedResults(results) { lastResults = results || []; api.fedOverview().then(ov => { if (ov.ok) overview = ov; }).catch(() => {}); }
