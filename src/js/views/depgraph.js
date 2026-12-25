/** 依赖图 v6：SVG DAG（分层布局/拖拽(起点显式记录)/连线/点边删/缩放/拖拽实时重绘边） */
import { state, isRunning, reload } from '../store.js';
import { api, esc, toast, confirmDialog, TYPE_META, typeLabel } from '../ui.js';
import { t } from '../i18n.js';
import { openLogPanel } from '../components/logPanel.js';
let linkMode = false, linkFrom = null, scale = 1;
const NW = 200, NH = 64, GX = 240, GY = 108, M = 60;
export function renderDepgraph(content, st) {
  if (!st.services.length) {
    content.innerHTML = `<div class="empty"><div class="empty-ic">🕸</div><h3>${esc(t('dg.emptyTitle'))}</h3><p>${esc(t('dg.emptyHint'))}</p></div>`;
    return;
  }
  const nodes = layout(st.services);
  const byId = new Map(nodes.map(n => [n.svc.id, n]));
  const W = Math.max(...nodes.map(n => n.x)) + NW + M, H = Math.max(...nodes.map(n => n.y)) + NH + M;
  let edges = '', nodesSvg = '';
  const edgeD = (a, b) => {
    const x1 = a.x + NW, y1 = a.y + NH / 2, x2 = b.x, y2 = b.y + NH / 2;
    return `M ${x1} ${y1} C ${x1 + 60} ${y1} ${x2 - 60} ${y2} ${x2} ${y2}`;
  };
  for (const n of nodes) {
    for (const depId of (n.svc.dependsOn || [])) {
      const a = byId.get(depId), b = n;
      if (!a) continue;
      edges += `<path class="dg-edge" data-from="${depId}" data-to="${b.svc.id}" d="${edgeD(a, b)}"><title>${esc(t('dg.edgeDelHint'))}</title></path>`;
    }
  }
  for (const n of nodes) {
    const run = isRunning(n.svc.id);
    const hs = st.health[n.svc.id];
    const meta = TYPE_META[n.svc.type] || TYPE_META.generic;
    nodesSvg += `
    <g class="dg-node ${run ? 'run' : ''} ${linkFrom === n.svc.id ? 'link-from' : ''}" data-id="${n.svc.id}" transform="translate(${n.x},${n.y})">
      <rect width="${NW}" height="${NH}" rx="13" />
      <circle class="dg-ico" cx="30" cy="26" r="15" style="fill:${meta.color}22;stroke:${meta.color}88" />
      <text class="dg-letter" x="30" y="31" style="fill:${meta.color}">${esc((n.svc.name || '?').charAt(0).toUpperCase())}</text>
      <text class="dg-name" x="54" y="26">${esc(n.svc.name)}</text>
      <text class="dg-type" x="54" y="45">${esc(typeLabel(n.svc.type))}${run ? (hs === 'ready' ? ' · ' + t('hs.ready') : ' · ' + t('common.running')) : ''}</text>
      <circle class="dg-dot ${run ? 'on' : ''}" cx="${NW - 14}" cy="14" r="5" />
    </g>`;
  }
  content.innerHTML = `
    <div class="dg-toolbar">
      <span class="tb-sub">${esc(t('dg.hint'))}</span>
      <div class="spacer"></div>
      <button class="btn sm ghost" id="dgZoomOut">−</button>
      <span class="dg-zoom">${Math.round(scale * 100)}%</span>
      <button class="btn sm ghost" id="dgZoomIn">＋</button>
      <button class="btn sm ${linkMode ? 'primary' : 'ghost'}" id="dgLink">${linkMode ? (linkFrom ? t('dg.linkTo') : t('dg.linkFrom')) : '🔗 ' + t('dg.link')}</button>
      <button class="btn sm ghost" id="dgAuto">${t('dg.auto')}</button>
    </div>
    <div class="dg-wrap"><svg id="dgSvg" width="${Math.round(W * scale)}" height="${Math.round(H * scale)}">
      <g id="dgRoot" transform="scale(${scale})">${edges}${nodesSvg}</g>
    </svg></div>`;
  const svg = content.querySelector('#dgSvg');
  const setScale = s => { scale = Math.max(0.4, Math.min(1.8, s)); renderDepgraph(content, state); };
  content.querySelector('#dgZoomIn').onclick = () => setScale(scale + 0.15);
  content.querySelector('#dgZoomOut').onclick = () => setScale(scale - 0.15);
  content.querySelector('#dgAuto').onclick = async () => {
    for (const s of state.services) if (s.graph) await api.saveService({ ...s, graph: null });
    await reload(); toast(t('dg.autoDone'), 'ok', 1400);
  };
  content.querySelector('#dgLink').onclick = () => {
    if (linkMode) { linkMode = false; linkFrom = null; }
    else { linkMode = true; linkFrom = null; toast(t('dg.linkHint'), 'info', 2600); }
    renderDepgraph(content, state);
  };
  svg.addEventListener('click', async e => {
    const edge = e.target.closest('.dg-edge');
    if (edge) {
      const from = edge.dataset.from, to = edge.dataset.to;
      const a = state.services.find(s => s.id === from), b = state.services.find(s => s.id === to);
      if (await confirmDialog({ title: t('dg.edgeDelTitle'), message: t('dg.edgeDelMsg', { a: a?.name || '', b: b?.name || '' }), danger: true, okText: t('common.delete'), cancelText: t('common.cancel') })) {
        const r = await api.saveService({ ...b, dependsOn: (b.dependsOn || []).filter(x => x !== from) });
        if (r.ok) { await reload(); toast(t('dg.edgeDeleted'), 'ok', 1400); } else toast(r.error, 'err');
      }
      return;
    }
    const node = e.target.closest('.dg-node');
    if (!node) { if (linkMode && linkFrom) { linkFrom = null; renderDepgraph(content, state); } return; }
    const id = node.dataset.id;
    if (linkMode) {
      if (!linkFrom) { linkFrom = id; renderDepgraph(content, state); return; }
      if (linkFrom === id) { linkFrom = null; renderDepgraph(content, state); return; }
      const b = state.services.find(s => s.id === id);
      if ((b.dependsOn || []).includes(linkFrom)) { toast(t('dg.edgeDup'), 'info'); linkFrom = null; renderDepgraph(content, state); return; }
      const r = await api.saveService({ ...b, dependsOn: [...(b.dependsOn || []), linkFrom] });
      if (r.ok) { await reload(); toast(t('dg.edgeAdded'), 'ok', 1400); } else toast(r.error, 'err', 3600);
      linkFrom = null; linkMode = false;
      renderDepgraph(content, state);
      return;
    }
    if (isRunning(id)) openLogPanel(id);
  });
  svg.addEventListener('dblclick', e => {
    const node = e.target.closest('.dg-node');
    if (node && !linkMode) {
      const ev = new CustomEvent('lsm:edit-service', { detail: node.dataset.id, bubbles: true });
      content.dispatchEvent(ev);
    }
  });
  /* 节点拖拽：v6 显式记录起点；mousemove 同步节点 transform 并实时重绘邻接边 */
  let drag = null;
  svg.addEventListener('mousedown', e => {
    if (linkMode) return;
    const g = e.target.closest('.dg-node');
    if (!g) return;
    const n = nodes.find(x => x.svc.id === g.dataset.id);
    drag = { g, n, sx: e.clientX, sy: e.clientY, ox: n.x, oy: n.y, moved: false };
    e.preventDefault();
  });
  svg.addEventListener('mousemove', e => {
    if (!drag) return;
    const dx = (e.clientX - drag.sx) / scale, dy = (e.clientY - drag.sy) / scale;
    if (Math.abs(dx) + Math.abs(dy) > 4) drag.moved = true;
    if (!drag.moved) return;
    const nx = drag.ox + dx, ny = drag.oy + dy;
    drag.n.x = nx; drag.n.y = ny;                       // 更新布局内存（不落盘）
    drag.g.setAttribute('transform', `translate(${nx},${ny})`);
    /* 实时重绘与该节点相连的边（消除 v4/v5 遗留"拖拽连线不同步"） */
    for (const edge of svg.querySelectorAll('.dg-edge')) {
      const f = edge.dataset.from, to = edge.dataset.to;
      if (f === drag.n.svc.id || to === drag.n.svc.id) {
        edge.setAttribute('d', edgeD(byId.get(f), byId.get(to)));
      }
    }
  });
  svg.addEventListener('mouseup', async () => {
    if (!drag) return;
    const { n, moved } = drag;
    drag = null;
    if (!moved) return;
    await api.saveService({ ...n.svc, graph: { x: Math.max(10, Math.round(n.x)), y: Math.max(10, Math.round(n.y)) } });
    await reload();
  });
}
function layout(services) {
  const { order } = (function topo(svcList) {
    const map = new Map(svcList.map(s => [s.id, s]));
    const st = new Map(), ord = [];
    const visit = id => {
      if (st.get(id) === 2) return;
      st.set(id, 1);
      const s = map.get(id);
      for (const d of (s && s.dependsOn) || []) if (map.has(d)) visit(d);
      st.set(id, 2); ord.push(id);
    };
    for (const s of svcList) visit(s.id);
    return { order: ord };
  })(services);
  const level = new Map();
  for (const id of order) {
    const s = services.find(x => x.id === id);
    let lv = 0;
    for (const d of (s.dependsOn || [])) if (level.has(d)) lv = Math.max(lv, level.get(d) + 1);
    level.set(id, lv);
  }
  const perLevel = new Map();
  for (const id of order) {
    const lv = level.get(id);
    if (!perLevel.has(lv)) perLevel.set(lv, []);
    perLevel.get(lv).push(id);
  }
  const nodes = [];
  for (const [lv, ids] of [...perLevel.entries()].sort((a, b) => a[0] - b[0])) {
    ids.forEach((id, i) => {
      const svc = services.find(s => s.id === id);
      nodes.push({ svc, x: svc.graph ? svc.graph.x : M + lv * GX, y: svc.graph ? svc.graph.y : M + i * GY });
    });
  }
  return nodes;
}
