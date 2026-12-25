/** [N66] 日志智能分析 / FTS 检索弹窗（自 logPanel.js 外移，行为等价）；FTS 结果跳转由 logPanel 注入。 */
import { api, toast, esc, fmtTime, escapeRe } from '../ui.js';
import { t } from '../i18n.js';
import { state } from '../store.js';

/* [v7] 分析弹窗：聚类 + LLM 多轮聊天 */
export function openAnalysis(serviceId) {
  const svc = state.services.find(s => s.id === serviceId);
  const layer = document.getElementById('modalLayer');
  layer.innerHTML = `
  <div class="modal">
    <div class="modal-head"><h3>🧠 ${esc(t('an.title'))} · ${esc(svc ? svc.name : '')}</h3></div>
    <div class="modal-body">
      <p class="hint">${esc(t('an.hint'))}</p>
      <div id="anList" class="an-list"></div>
      <div id="anChat" class="an-chat"></div>
      <div class="inline-flex" style="margin-top:8px">
        <input id="anInput" class="input" placeholder="${esc(t('an.askPh'))}" style="flex:1" />
        <button class="btn primary" data-aact="llm">🤖 ${t('an.llm')}</button>
        <button class="btn ghost" data-aact="reset" title="${t('an.reset')}">↺</button>
      </div>
    </div>
    <div class="modal-foot"><button class="btn ghost" data-aact="close">${t('common.close')}</button></div>
  </div>`;
  layer.classList.add('open');
  const listEl = layer.querySelector('#anList');
  const chatEl = layer.querySelector('#anChat');
  const input = layer.querySelector('#anInput');
  api.analysisGet(serviceId).then(r => {
    if (!r.ok || !r.clusters.length) { listEl.innerHTML = `<p class="hint">${esc(t('an.empty'))}</p>`; return; }
    listEl.innerHTML = r.clusters.map((c, i) => `
      <div class="an-row"><span class="an-rank">#${i + 1}</span><span class="an-count">×${c.count}</span>
        <div class="an-main"><pre class="an-sample">${esc(c.sample)}</pre>
        <div class="an-sub mono">${fmtTime(c.first)} → ${fmtTime(c.last)}</div></div></div>`).join('');
  });
  input.addEventListener('keydown', e => { if (e.key === 'Enter') ask(input.value); });
  async function ask(msg) {
    const text = String(msg || '').trim();
    chatEl.insertAdjacentHTML('beforeend', `<div class="an-msg user">${esc(text || t('an.initial'))}</div>`);
    input.value = '';
    const live = document.createElement('div');
    live.className = 'an-msg bot streaming';
    live.textContent = '…';
    chatEl.appendChild(live);
    chatEl.scrollTop = chatEl.scrollHeight;
    let acc = '';
    const off = api.onLlmChunk?.(({ serviceId: sid, delta }) => {
      if (sid !== serviceId) return;
      if (acc === '') live.textContent = '';
      acc += delta;
      live.textContent += delta;
      live.classList.add('streaming');
      chatEl.scrollTop = chatEl.scrollHeight;
    });
    const r = await api.analysisLlm(serviceId, text || undefined);
    off?.();
    live.remove();
    chatEl.insertAdjacentHTML('beforeend', `<div class="an-msg bot">${esc(r.ok ? r.text : `⚠ ${r.error}`)}</div>`);
    chatEl.scrollTop = chatEl.scrollHeight;
  }
  layer.onclick = async e => {
    if (e.target === layer || e.target.closest('[data-aact=close]')) { layer.classList.remove('open'); layer.innerHTML = ''; return; }
    if (e.target.closest('[data-aact=llm]')) return ask(input.value);
    if (e.target.closest('[data-aact=reset]')) {
      await api.analysisLlmReset(serviceId);
      chatEl.innerHTML = '';
      toast(t('an.resetDone'), 'ok', 1400);
    }
  };
}

/* ---------- FTS 检索弹窗 ---------- */
export async function openFtsModal(onJump) {
  const layer = document.getElementById('modalLayer');
  layer.innerHTML = `
  <div class="modal">
    <div class="modal-head"><h3>${esc(t('fts.title'))}</h3></div>
    <div class="modal-body">
      <div class="inline-flex">
        <input id="ftsQ" class="input" placeholder="${esc(t('fts.ph'))}" style="flex:1" />
        <select id="ftsSvc" class="select" style="width:160px">
          <option value="">${esc(t('fts.all'))}</option>
          ${state.services.map(s => `<option value="${s.id}">${esc(s.name)}</option>`).join('')}
        </select>
        <select id="ftsStream" class="select" style="width:120px">
          <option value="all">${esc(t('log.streamAll'))}</option>
          <option value="stdout">${esc(t('log.streamOut'))}</option>
          <option value="stderr">${esc(t('log.streamErr'))}</option>
        </select>
        ${/* [R3-C-02] ftsFed 移出 select：HTML "in select" 解析模式丢弃非 option 元素，原位置 #ftsFed 恒不存在 */''}
        ${state.fedPeers?.length || (state.settings.federation || {}).manual?.length ? `
          <label class="log-regex"><input type="checkbox" id="ftsFed" /> ${t('fts.fed')}</label>` : ''}
        <button class="btn primary" data-fact="go">${t('fts.search')}</button>
      </div>
      <p class="hint">${esc(t('fts.jump'))}</p>
      <div id="ftsResults" class="fts-results"></div>
    </div>
    <div class="modal-foot"><button class="btn ghost" data-fact="close">${t('common.close')}</button></div>
  </div>`;
  layer.classList.add('open');
  const q = layer.querySelector('#ftsQ');
  setTimeout(() => q.focus(), 50);
  q.addEventListener('keydown', e => { if (e.key === 'Enter') doSearch(); });
  layer.onclick = async e => {
    if (e.target === layer || e.target.closest('[data-fact=close]')) { layer.classList.remove('open'); layer.innerHTML = ''; return; }
    if (e.target.closest('[data-fact=go]')) return doSearch();
    const row = e.target.closest('[data-ftsres]');
    if (row) {
      const svc = row.dataset.ftssvc, ts = +row.dataset.ftsts;
      layer.classList.remove('open'); layer.innerHTML = '';
      onJump(svc, ts);
    }
  };
  async function doSearch() {
    const fed = layer.querySelector('#ftsFed')?.checked;
    const params = { q: q.value, serviceId: layer.querySelector('#ftsSvc').value,
      stream: layer.querySelector('#ftsStream').value, limit: 500 };
    const r = fed ? await api.ftsFedSearch(params).catch(() => ({ ok: false, error: 'fed fail' }))
                  : await api.logsSearch(params);
    const box = layer.querySelector('#ftsResults');
    if (!r.ok) return toast(r.error || t('fts.notReady'), 'err');
    if (!r.results.length) { box.innerHTML = `<p class="hint">${esc(t('fts.empty'))}</p>`; return; }
    if (r.nodes) box.insertAdjacentHTML('beforebegin', `<p class="hint">${esc(t('fts.fedNodes', { n: r.nodes.filter(x => x.ok).length, t: r.nodes.length }))}</p>`);
    box.innerHTML = `<p class="hint">${esc(t('fts.count', { n: r.results.length }))}</p>` + r.results.map(res => {
      const svc = state.services.find(s => s.id === res.service);
      let snip = esc(String(res.snip ?? ''));
      if (snip.includes('⟦')) snip = snip.replace(/⟦/g, '<mark>').replace(/⟧/g, '</mark>');
      else if (q.value) { try { snip = snip.replace(new RegExp(escapeRe(esc(q.value)), 'gi'), mm => `<mark>${mm}</mark>`); } catch {} }
      return `<div class="fts-row" data-ftsres="1" data-ftssvc="${esc(res.service)}" data-ftsts="${res.ts}">
        <span class="log-ts">${fmtTime(res.ts)}</span>
        <span class="fts-svc">${esc(res.origin ? '[' + res.origin + '] ' : '')}${esc(svc ? svc.name : res.service)}</span>
        <span class="fts-badge ${res.stream === 'stderr' ? 'err' : ''}">${esc(res.stream)}</span>
        <pre class="fts-snip">${snip}</pre></div>`;
    }).join('');
  }
}
