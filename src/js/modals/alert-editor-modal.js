/* [N125] 告警规则编辑器弹窗（自 app-modals.js 按弹窗职责归位；渲染刷新由 ctx 按需注入） */
import { api, toast, esc, debounce, uuid } from '../ui.js';
import { t } from '../i18n.js';
import { state } from '../store.js';
/* 告警规则编辑器 */
export function alertEditor(al, ctx = {}) {
  const isNew = !al;
  const layer = document.getElementById('modalLayer');
  const svcOpts = [['*', t('al.allSvc')], ...state.services.map(s => [s.id, s.name])];
  layer.innerHTML = `
<div class="modal small">
  <div class="modal-head"><h3>${esc(isNew ? t('al.add') : t('al.edit'))}</h3></div>
  <div class="modal-body">
    <div class="form-row"><label class="form-label">${esc(t('al.name'))}</label>
      <input id="alName" class="input" value="${esc(al?.name || '')}" placeholder="${t('al.namePh')}" /></div>
    <div class="form-row"><label class="form-label">${esc(t('al.svc'))}</label>
      <select id="alSvc" class="select">${svcOpts.map(x => `<option value="${esc(x[0])}" ${al?.serviceId === x[0] ? 'selected' : ''}>${esc(x[1])}</option>`).join('')}</select></div>
    <div class="form-row"><label class="form-label">${esc(t('al.builder'))}</label>
      <div class="al-builder">
        <select id="abMetric" class="select" style="width:90px">
          <option value="cpu">cpu</option><option value="mem">mem</option><option value="procs">procs</option>
        </select>
        <select id="abOp" class="select" style="width:70px"><option>&gt;</option><option>&gt;=</option><option>&lt;</option><option>&lt;=</option><option>=</option></select>
        <input id="abVal" class="input sm" style="width:80px" placeholder="80" />
        <input id="abSus" class="input sm" style="width:80px" placeholder="${t('al.sustain')} 30" />
        <button class="btn sm ghost" data-ab="and">+ and</button>
        <button class="btn sm ghost" data-ab="or">+ or</button>
        <button class="btn sm ghost" data-ab="ev1">event(crash)</button>
        <button class="btn sm ghost" data-ab="ev2">event(healthTimeout)</button>
      </div></div>
    <div class="form-row"><label class="form-label">${esc(t('al.expr'))}</label>
      <textarea id="alExpr" class="textarea mono" rows="2" placeholder="cpu > 80 for 30s">${esc(al?.expr || 'cpu > 80 for 30s')}</textarea>
      <p class="hint" id="alParse">${esc(t('al.exprHint'))}</p></div>
    <div class="form-row"><label class="form-label">${esc(t('al.cooldown'))}</label>
      <input id="alCd" class="input" value="${esc(al?.cooldownSec ?? 300)}" /></div>
    <div class="form-row"><label class="form-label">${esc(t('al.actions'))}</label>
      <div class="chips">
        <label class="chip"><input type="checkbox" id="alNotify" ${al?.actions?.notify !== false ? 'checked' : ''} style="margin-right:5px" />${t('al.aNotify')}</label>
        <label class="chip"><input type="checkbox" id="alRestart" ${al?.actions?.restart ? 'checked' : ''} style="margin-right:5px" />${t('al.aRestart')}</label>
      </div></div>
    <div class="form-row"><label class="form-label">${esc(t('al.enabled'))}</label>
      <label class="switch"><input type="checkbox" id="alEnabled" ${al?.enabled !== false ? 'checked' : ''} /><span></span></label></div>
  </div>
  <div class="modal-foot">
    <button class="btn ghost" data-alact="cancel">${t('common.cancel')}</button>
    <button class="btn primary" data-alact="save">${t('common.save')}</button>
  </div>
</div>`;
  layer.classList.add('open');
  setTimeout(() => { const f = layer.querySelector('button:not(:disabled), input:not(:disabled)'); if (f) f.focus(); }, 0);   /* [P-12] */
  const ta = layer.querySelector('#alExpr');
  const parseHint = layer.querySelector('#alParse');
  const validate = debounce(async () => {
    const r = await api.alertsParse(ta.value.trim());
    parseHint.textContent = r.ok ? `✓ ${t('al.parseOk')}（${t('al.sustain')} ${r.sustain}s${r.hasEvent ? ' · event' : ''}）` : `✗ ${t('al.parseErr')}（${r.error}）`;
    parseHint.style.color = r.ok ? 'var(--ok)' : 'var(--err)';
  }, 300);
  ta.addEventListener('input', validate);
  validate();
  const ap = (frag) => { ta.value = (ta.value.trim() + ' ' + frag).trim(); validate(); };
  layer.querySelectorAll('[data-ab]').forEach(b => b.onclick = () => {
    const k = b.dataset.ab;
    if (k === 'and' || k === 'or') {
      const m = layer.querySelector('#abMetric').value, o = layer.querySelector('#abOp').value.replace('<', '&lt;'), v = layer.querySelector('#abVal').value || '80';
      if (!ta.value.trim()) ap(`${m} ${o} ${v}`);                     /* 空域：首原子不带连接符 */
      else ap(`${k} ${m} ${o} ${v}`);
    } else if (k === 'ev1') ap(ta.value.trim() ? 'event(crash)' : 'event(crash)');
    else if (k === 'ev2') ap('event(healthTimeout)');
  });
  layer.onclick = async e => {
    if (e.target === layer || e.target.closest('[data-alact=cancel]')) { layer.classList.remove('open'); layer.innerHTML = ''; return; }
    if (!e.target.closest('[data-alact=save]')) return;
    const alerts = JSON.parse(JSON.stringify(state.settings.alerts || []));
    const entry = {
      id: al?.id || uuid(),
      name: layer.querySelector('#alName').value.trim(),
      serviceId: layer.querySelector('#alSvc').value,
      expr: ta.value.trim(),
      cooldownSec: +layer.querySelector('#alCd').value || 300,
      actions: { notify: layer.querySelector('#alNotify').checked, restart: layer.querySelector('#alRestart').checked },
      enabled: layer.querySelector('#alEnabled').checked,
      silenceUntil: al?.silenceUntil || 0,               /* 【D2】编辑保留静默窗口 */
    };
    if (!entry.name) return toast(t('al.namePh'), 'err');
    if (!entry.expr) return toast(t('al.exprHint'), 'err');
    const idx = alerts.findIndex(x => x.id === entry.id);
    if (idx >= 0) alerts[idx] = entry; else alerts.push(entry);
    const r = await api.saveSettings({ alerts });
    layer.classList.remove('open'); layer.innerHTML = '';
    if (r.ok) {
      state.settings = r.settings;
      ctx.renderContent();
      toast(r.settings.alerts.find(a => a.id === entry.id)?.parseError ? t('al.parseErr') : t('toast.settingsSaved'), 'ok');
    } else toast(r.error, 'err');
  };
}
