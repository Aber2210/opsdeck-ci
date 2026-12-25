/* [N125] Git 配置变更预览/应用弹窗（自 app-modals.js 按弹窗职责归位） */
import { api, toast, esc } from '../ui.js';
import { t } from '../i18n.js';
import { reload } from '../store.js';
import { impactHtml } from './impact-html.js';
/* ---------- [v5] Git 变更预览 / LAN 二维码 弹窗 ---------- */
export async function showConfigPreview(source) {
  const r = source === 'svc' ? await api.cfgsvcPreview() : await api.configPreview();
  if (!r.ok) return toast(r.error, 'err', 4600);
  const total = r.services.length + r.profiles.length + r.templates.length;
  if (!total) return toast(t('cf.noChanges'), 'ok', 2600);
  const layer = document.getElementById('modalLayer');
  const item = (kind, ch) => {
    const conflict = ch.conflict ? `<span class="diff-op modify">${t('cf.conflict')}</span>` : '';
    const resRadios = (ch.conflict?.fields || []).map(f => `
      <div class="cf-field"><span class="mono">${esc(f)}</span>
        <label><input type="radio" name="res|${esc(ch.id)}|${esc(f)}" value="remote" checked /> ${t('cf.useRemote')}</label>
        <label><input type="radio" name="res|${esc(ch.id)}|${esc(f)}" value="local" /> ${t('cf.useLocal')}</label>
      </div>`).join('');
    return `
    <label class="diff-item" style="cursor:pointer">
      <input type="checkbox" checked data-diff="${kind}:${esc(ch.id)}" style="margin-right:8px" />
      <span class="diff-op ${ch.op}">${t('cf.' + ch.op)}</span> <b>${esc(ch.name)}</b> ${conflict}
      ${ch.fields?.length ? `<div class="diff-fields">${ch.fields.map(f =>
        `<div>${esc(f.path)}: <span class="diff-from">${esc(f.from)}</span> → <span class="diff-to">${esc(f.to)}</span></div>`).join('')}</div>` : ''}
      ${resRadios ? `<div class="cf-fields">${resRadios}</div>` : ''}
    </label>`;
  };
  const issuesHtml = (r.issues && r.issues.length) || (r.secretWarnings && r.secretWarnings.length) ? `
    ${r.issues?.length ? `<p class="hint" style="color:var(--warn)">⚠ ${esc(t('cf.issues'))}：${r.issues.map(x => `${esc(x.service)}.${esc(x.field)}（${x.blocking ? t('cf.blocking') : t('cf.warnOnly')}）`).join('；')}</p>` : ''}
    ${r.secretWarnings?.length ? `<p class="hint" style="color:var(--warn)">🔑 ${esc(t('cf.secrets'))}：${r.secretWarnings.map(w => `${esc(w.service)} → ${esc(w.name)}（${esc(w.msg)}）`).join('；')}</p>` : ''}` : '';
  const impactBlock = impactHtml(r.impact);
  layer.innerHTML = `
    <div class="modal">
      <div class="modal-head"><h3>${esc(t('cf.preview'))}</h3></div>
      <div class="modal-body">
        <p class="hint">${esc(t('cf.diffHint'))}</p>
        ${r.schemaNote ? `<p class="hint" style="color:var(--warn)">⚠ ${esc(r.schemaNote)}</p>` : ''}
        ${impactBlock}
        <div style="max-height:48vh;overflow-y:auto">
          ${r.services.map(ch => item('s', ch)).join('')}
          ${r.profiles.map(ch => item('p', ch)).join('')}
          ${r.templates.map(ch => item('t', ch)).join('')}
          ${issuesHtml}
        </div>
      </div>
      <div class="modal-foot">
        <button class="btn ghost" data-cact="cancel">${t('common.cancel')}</button>
        <button class="btn primary" data-cact="apply">${t('cf.applySel')}</button>
      </div>
    </div>`;
  layer.classList.add('open');
  setTimeout(() => { const f = layer.querySelector('button:not(:disabled), input:not(:disabled)'); if (f) f.focus(); }, 0);   /* [P-12] */
  layer.onclick = async e => {
    if (e.target === layer || e.target.closest('[data-cact=cancel]')) { layer.classList.remove('open'); layer.innerHTML = ''; return; }
    if (![...layer.querySelectorAll('input[data-diff]')].some(i => i.checked)) return;   // 空选择不应用
    if (!e.target.closest('[data-cact=apply]')) return;
    const selected = [...layer.querySelectorAll('input[data-diff]:checked')].map(i => i.dataset.diff);
    const resolutions = {};
    layer.querySelectorAll('.cf-field').forEach(div => {
      const radio = div.querySelector('input[type=radio]');
      if (!radio) return;
      const parts = radio.name.split('|');                /* res|<id>|<field> */
      if (parts.length !== 3) return;
      const svcId = parts[1], field = parts[2];
      const side = div.querySelector('input:checked')?.value || 'remote';
      resolutions[svcId] = resolutions[svcId] || {};
      resolutions[svcId][field] = side;
    });
    const rr = await api.configApplySet({ selected, preview: { services: r.services, profiles: r.profiles, templates: r.templates, remote: r.remote }, resolutions, source: source || 'git' });
    layer.classList.remove('open'); layer.innerHTML = '';
    if (!rr.ok) return toast(rr.error, 'err', 4200);
    await reload();
    toast(t('cf.applied', { s: rr.counts?.services ?? 0, p: rr.counts?.profiles ?? 0, tp: rr.counts?.templates ?? 0 }), 'ok', 3800);
    if (rr.skipped && rr.skipped.length) toast(t('cf.skipped', { n: rr.skipped.length }), 'info', 3600);
  };
}
