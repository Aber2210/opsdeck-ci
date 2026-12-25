/** 资源仪表盘 v6：canvas 绘制（dpr 适配） */
import { state } from '../store.js';
import { api, esc, COLORS } from '../ui.js';
import { t } from '../i18n.js';
import { downsampleSeries, MAX_POINTS } from './dashboard-lib.js';
let timer = null, dashSel = [], dashRange = 15;
/* [eslint no-undef 擒获] draw 在此前的坏合并中丢失——仪表盘图表整体失效（refresh 每 5s 抛 ReferenceError）。按 v6 头注释语义补实现 */
function draw(content, hist) {
  const now = Date.now(), win = dashRange * 60000;
  const series = dashSel.map(id => (((hist || {})[id]) || []).filter(p => p && now - p.t <= win));
  const plot = (canvasId, key) => {
    const cv = content.querySelector('#' + canvasId);
    if (!cv) return;
    const dpr = window.devicePixelRatio || 1;
    const w = cv.clientWidth || 300, h = 150;
    cv.style.height = h + 'px';
    cv.width = w * dpr; cv.height = h * dpr;
    const ctx = cv.getContext('2d');
    ctx.scale(dpr, dpr);
    ctx.clearRect(0, 0, w, h);
    ctx.strokeStyle = 'rgba(120,130,150,.15)';
    ctx.beginPath();
    for (let i = 0; i <= 4; i++) { const y = 10 + (h - 30) * i / 4; ctx.moveTo(34, y); ctx.lineTo(w - 6, y); }
    ctx.stroke();
    const valueOf = key === 'mem' ? p => p.mem || 0 : p => p.cpu || 0;
    const series2 = series.map(pts => downsampleSeries(pts, MAX_POINTS, valueOf));
    let maxV = 0;
    for (const pts of series2) for (const p of pts) maxV = Math.max(maxV, valueOf(p));
    const top = key === 'mem' ? Math.max(64, Math.ceil(maxV / 64) * 64) : Math.max(20, Math.ceil(maxV / 20) * 20);
    series2.forEach((pts, si) => {
      if (!pts.length) return;
      ctx.strokeStyle = COLORS[si % COLORS.length];
      ctx.lineWidth = 1.6;
      ctx.beginPath();
      pts.forEach((p, i) => {
        const x = 34 + (w - 40) * (1 - (now - p.t) / win);
        const v = valueOf(p);
        const y = 10 + (h - 30) * (1 - Math.min(v, top) / top);
        if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
      });
      ctx.stroke();
    });
    ctx.fillStyle = 'rgba(140,150,170,.8)';
    ctx.font = '10px monospace';
    ctx.fillText(String(top), 2, 14);
    ctx.fillText('0', 2, h - 18);
  };
  plot('dashCpu', 'cpu');
  plot('dashMem', 'mem');
  const legend = content.querySelector('#dashLegend');
  if (legend) legend.innerHTML = dashSel.length
    ? dashSel.map((id, i) => { const s = state.services.find(x => x.id === id); return `<span class="s-sub" style="margin-right:10px"><span style="color:${COLORS[i % COLORS.length]}">■</span> ${esc(s ? s.name : id)}</span>`; }).join('')
    : `<span class="s-sub">${esc(t('dash.pick'))}</span>`;
}
export async function renderDashboard(content) {
  clearInterval(timer);
  if (!dashSel.length) dashSel = Object.keys(state.running).slice(0, 4);
  content.innerHTML = `
  <div class="dash-head">
    <div class="chips" id="dashChips">
      ${state.services.map(s => `<label class="chip ${dashSel.includes(s.id) ? 'active' : ''}" style="cursor:pointer">
        <input type="checkbox" data-dashsvc="${s.id}" ${dashSel.includes(s.id) ? 'checked' : ''} style="margin-right:5px" />${esc(s.name)}</label>`).join('')}
    </div>
    <div class="spacer"></div>
    <select class="select" id="dashRange">
      <option value="15" ${dashRange === 15 ? 'selected' : ''}>${t('dash.r15')}</option>
      <option value="30" ${dashRange === 30 ? 'selected' : ''}>${t('dash.r30')}</option>
      <option value="60" ${dashRange === 60 ? 'selected' : ''}>${t('dash.r60')}</option>
    </select>
  </div>
  <div class="dash-grid">
    <div class="dash-card"><h4>${esc(t('dash.cpu'))}</h4><canvas id="dashCpu"></canvas></div>
    <div class="dash-card"><h4>${esc(t('dash.mem'))}</h4><canvas id="dashMem"></canvas></div>
  </div>
  <div class="dash-legend" id="dashLegend"><span class="s-sub">${esc(t('dash.pick'))}</span></div>`;
  if (!content.dataset.dashBind) {
    content.dataset.dashBind = '1';
    content.addEventListener('change', e => {
      if (e.target.dataset?.dashsvc) {
        dashSel = [...content.querySelectorAll('input[data-dashsvc]:checked')].map(i => i.dataset.dashsvc);
        refresh();
      }
      if (e.target.id === 'dashRange') { dashRange = +e.target.value; refresh(); }
    });
  }
  async function refresh() {
    if (state.view !== 'dashboard') { clearInterval(timer); return; }
    const hist = await api.metricsHistory().catch(() => ({}));
    draw(content, hist || {});
  }
  refresh();
  timer = setInterval(refresh, 5000);
}    