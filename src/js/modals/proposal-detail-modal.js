/* [N125] 配置服务提案详情/评论线程弹窗（自 app-modals.js 按弹窗职责归位） */
import { api, toast, esc, confirmDialog } from '../ui.js';
import { t } from '../i18n.js';
import { impactHtml } from './impact-html.js';
/* [v15][N101] 提案详情：元信息 + 标签 + 评论线程（回复/编辑/删除，own-only 由服务端裁决） */
export async function showProposalDetail(id) {
  const layer = document.getElementById('modalLayer');
  layer.classList.add('open');
  layer.innerHTML = `<div class="modal"><div class="modal-head"><h3>📄 ${esc(t('cfgsv.detail'))} · #${esc(id)}</h3></div>
    <div class="modal-body"><div class="s-sub">…</div></div></div>`;
  const r = await api.cfgsvcProposalDetail(id).catch(err => ({ ok: false, error: String(err && err.message || err) }));
  const close = () => { layer.classList.remove('open'); layer.innerHTML = ''; };
  if (!r.ok) {
    layer.innerHTML = `<div class="modal"><div class="modal-head"><h3>📄 ${esc(t('cfgsv.detail'))} · #${esc(id)}</h3></div>
      <div class="modal-body"><div class="s-sub">✗ ${esc(r.error || '')}</div></div>
      <div class="modal-foot"><button class="btn primary" id="dCmtClose">${t('common.close')}</button></div></div>`;
    layer.onclick = e => { if (e.target === layer || e.target.closest('#dCmtClose')) close(); };
    return;
  }
  const p = r.proposal || {};
  const comments = Array.isArray(p.comments) ? p.comments : [];
  const tags = Array.isArray(p.tags) ? p.tags : [];
  const approvals = Array.isArray(p.approvals) ? p.approvals : [];
  const quorumReq = p.quorum && +p.quorum.required > 1 ? +p.quorum.required : 0;
  const approvalsHtml = (approvals.length || quorumReq) ? `<div class="settings-row"><div>
      <div class="s-title">${esc(t('cfg.approvals'))}${quorumReq ? ` · ${esc(t('cfg.quorum', { n: approvals.length, m: quorumReq }))}` : ''}</div>
      ${approvals.length ? approvals.map(a2 => `<div class="s-sub">${esc(a2.user || '')}${a2.voter && a2.voter !== a2.user ? ` <span class="s-sub">${esc(t('cfgsv.delegated', { u: a2.voter }))}</span>` : ''}${a2.ts ? ' · ' + new Date(a2.ts).toLocaleString() : ''}</div>`).join('') : `<div class="s-sub">${esc(t('al.none'))}</div>`}
    </div></div>` : '';
  let replyTo = null, editIdx = null;
  const commentsHtml = comments.length ? comments.map((c2, i) => `<div class="settings-row"><div>
      <div class="s-title">#${i + 1} ${esc(c2.by || 'anon')}${c2.replyTo != null ? ` <span class="s-sub">↪ #${(+c2.replyTo || 0) + 1}</span>` : ''}${c2.editedAt ? ` <span class="s-sub">${esc(t('cmt.edited'))}</span>` : ''}</div>
      <div class="s-sub">${esc(c2.text || '')} · ${c2.ts ? new Date(c2.ts).toLocaleString() : ''}</div></div>
      <div><button class="btn sm ghost" data-cmt-reply="${i}">${esc(t('cfg.reply'))}</button>
      <button class="btn sm ghost" data-cmt-edit="${i}">${esc(t('cfg.edit'))}</button>
      <button class="btn sm danger-ghost" data-cmt-del="${i}">${esc(t('cfg.del'))}</button></div></div>`).join('')
    : `<div class="settings-row"><div class="s-sub">${esc(t('al.none'))}</div></div>`;
  layer.innerHTML = `<div class="modal"><div class="modal-head"><h3>📄 ${esc(t('cfgsv.detail'))} · #${esc(p.id || id)}</h3></div>
    <div class="modal-body" id="propDetailBody">
      <div class="settings-row"><div><div class="s-title">#${esc(p.id || id)} · ${esc(p.status || '')}</div>
        <div class="s-sub">${esc(p.by || '')} · ${esc(p.summary || '')} · ${p.ts ? new Date(p.ts).toLocaleString() : ''}</div>
        ${tags.length ? `<div class="s-sub">${tags.map(esc).join(' / ')}</div>` : ''}
        ${p.decidedBy ? `<div class="s-sub">${esc(p.decidedBy)} · ${p.decidedAt ? new Date(p.decidedAt).toLocaleString() : ''}</div>` : ''}</div></div>
      ${approvalsHtml}
      ${impactHtml(p.impact)}
      ${commentsHtml}
      <div class="settings-row"><div id="dCmtHint" class="s-sub"></div></div>
      <div class="settings-row"><textarea id="dCmtIn" class="textarea mono" rows="2" placeholder="${esc(t('cfg.commentPh'))}"></textarea></div>
      <div class="settings-row"><div></div><button class="btn primary" id="dCmtSend">${t('common.save')}</button></div>
    </div>
    <div class="modal-foot"><button class="btn" id="dCmtClose">${t('common.close')}</button></div></div>`;
  const input = document.getElementById('dCmtIn');
  const hint = document.getElementById('dCmtHint');
  const syncHint = () => { if (hint) hint.textContent = editIdx != null ? `${t('cfg.edit')} #${editIdx + 1}` : (replyTo != null ? `${t('cfg.reply')} #${replyTo + 1}` : ''); };
  layer.onclick = async e => {
    if (e.target === layer || e.target.closest('#dCmtClose')) return close();
    const rb = e.target.closest('[data-cmt-reply]');
    if (rb) { replyTo = +rb.dataset.cmtReply; editIdx = null; syncHint(); if (input) input.focus(); return; }
    const eb = e.target.closest('[data-cmt-edit]');
    if (eb) {
      editIdx = +eb.dataset.cmtEdit; replyTo = null;
      if (input) { input.value = (comments[editIdx] && comments[editIdx].text) || ''; input.focus(); }
      syncHint(); return;
    }
    const db = e.target.closest('[data-cmt-del]');
    if (db) {
      const idx = +db.dataset.cmtDel;
      const go = await confirmDialog({ title: t('cfg.del'), message: t('cfg.del'), okText: t('cfg.del'), cancelText: t('common.cancel'), danger: true });
      if (!go) return;
      const rd = await api.cfgsvcCommentDelete({ id, idx });
      if (rd && rd.ok) await showProposalDetail(id);
      else toast((rd && rd.error) || '', 'err', 3000);
    }
  };
  const send = document.getElementById('dCmtSend');
  if (send) send.onclick = async () => {
    const text = (input && input.value) || '';
    const rr = editIdx != null
      ? await api.cfgsvcCommentEdit({ id, idx: editIdx, text })
      : await api.cfgsvcComment({ id, text, replyTo });
    if (rr && rr.ok) { if (input) input.value = ''; await showProposalDetail(id); }
    else toast((rr && rr.error) || '', 'err', 3000);
  };
}
