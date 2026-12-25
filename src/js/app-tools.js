/* [N68 MNT005] app.js 拆分：市场列表/迁移向导/插件安装/告警导出弹窗（无 app.js 内部回调依赖） */
import { api, toast, confirmDialog, esc } from './ui.js';
import { t } from './i18n.js';
import { reload } from './store.js';
import { alertsCsv, hourlyAlertCounts } from './app-lib.js';

/* [v12→v15] 安装统一入口（主进程 needsConsent 二段式 + 弃用非阻断警告） */
export async function installPluginFlow(url) {
  let r = await api.pluginsInstall(url, false);
  if (r && r.needsConsent) {
    /* [S-02] keyChange：未签名首装后的首次签名升级，须显式信任新公钥 */
    const lines = [];
    if (r.unsigned) lines.push(t('pl.unsignedConsent'));   /* [F-10/F-21] 未签名高危确认 */
    if (r.keyChange) lines.push(t('pl.keyChange'));
    /* [F-08] 权限名含冒号（ctx:env/fs:logs），i18n 键名约定为下划线（pl.p_ctx_env）——原直接拼接必 miss */
    if ((r.permissions || []).length) lines.push(t('pl.permConsent'), ...(r.permissions || []).map(pp => '· ' + (t('pl.p_' + pp.replace(/:/g, '_')) || pp)));
    const go = await confirmDialog({ title: t('pl.perms'), message: lines.join('\n'),
      okText: t('pm.install'), cancelText: t('common.cancel') });
    if (!go) return null;
    r = await api.pluginsInstall(url, true);
  }
  if (r && r.ok && r.deprecated && r.deprecated.message)                 /* [v15 P7] 非阻断弃用警告 */
    toast(t('pl.deprecated', { m: r.deprecated.message, s: r.deprecated.since }), 'warn', 5000);
  return r;
}

/* [N123 R172/R251/R252] 市场浏览展示索引透传的 audit/sbom/provenance 徽标（不改变链） */
function marketMetaBadges(p) {
  const m = (p && p.latest && p.latest.meta) || {};
  const out = [];
  if (m.audit) out.push('🛡 ' + esc(t('pm.metaAudit')));
  if (m.sbom) out.push('SBOM ' + esc(t('pm.metaComponents', { n: Number(m.sbom.componentCount) || 0 })));
  if (m.provenance) out.push('🔏 ' + esc(t('pm.metaProvenance')));
  return out.length ? ' · ' + out.join(' · ') : '';
}

export async function showMarketList() {
  const r = await api.marketList();
  if (!r.ok) return toast(r.error, 'err', 4200);
  const list = Object.entries((r.index && r.index.plugins) || {});
  const layer = document.getElementById('modalLayer');
  layer.innerHTML = `<div class="modal"><div class="modal-head"><h3>🛒 ${esc(t('mk.title'))}</h3></div>
    <div class="modal-body">${list.length ? list.map(([name, p]) => `
      <div class="mk-row"><div><div class="row-name">${esc(p.title || name)}${(r.revoked || []).includes((p.latest || {}).pubkey) ? ' <span class="pl-status tampered">' + esc(t('pm.revoked')) + '</span>' : ''}</div>
      <div class="row-sub mono">v${esc((p.latest || {}).version || '?')} · ${esc(name)} · ⬇${esc(String((p.stats && p.stats.downloads) ?? 0))} · ★${esc(String((p.rating && p.rating.avg) ?? '—'))}${marketMetaBadges(p)}</div></div>
      <button class="btn sm primary" data-mki="${esc((p.latest || {}).manifestUrl || '')}" ${(p.latest || {}).manifestUrl ? '' : 'disabled'}>${t('pm.install')}</button></div>`).join('') : `<p class="hint">${esc(t('mk.empty'))}</p>`}
    </div>
    <div class="modal-foot"><button class="btn ghost" data-mk="close">${t('common.close')}</button></div></div>`;
  layer.classList.add('open');
  setTimeout(() => { const f = layer.querySelector('button:not(:disabled), input:not(:disabled)'); if (f) f.focus(); }, 0);   /* [P-12] */
  layer.onclick = async e => {
    if (e.target === layer || e.target.closest('[data-mk=close]')) { layer.classList.remove('open'); layer.innerHTML = ''; return; }
    const b = e.target.closest('[data-mki]');
    if (b && b.dataset.mki) {
      const rr = await installPluginFlow(b.dataset.mki);
      if (!rr) return;
      if (rr.ok) { await reload(); toast(t('pm.installed', { name: rr.name, s: rr.signed ? t('pm.signed') : t('pm.unsigned') }), rr.signed ? 'ok' : 'info', 3800); }
      else toast(rr.error, 'err', 4200);
    }
  };
}

export async function showMigrateWizard() {
  const layer = document.getElementById('modalLayer');
  const kinds = [['pm2-jlist', 'PM2 运行中'], ['pm2-dump', 'PM2 dump'], ['pm2-ecosystem', 'PM2 ecosystem 文件'],
    ['compose', 'docker-compose 文件'], ['k8s', 'Kubernetes manifests（目录/文件）'], ['launchd', 'launchd plist（目录/文件）'],
    ['win-service', 'Windows 服务（空格分隔名）'], ['nomad-json', 'Nomad job (JSON)'], ['systemd', 'systemd 目录'], ['supervisor', 'supervisor conf']];
  layer.innerHTML = `
  <div class="modal">
    <div class="modal-head"><h3>📦 ${esc(t('mg.title'))}</h3></div>
    <div class="modal-body">
      <div class="inline-flex">
        <select id="mgKind" class="select">${kinds.map(k => `<option value="${k[0]}">${k[1]}</option>`).join('')}</select>
        <input id="mgPath" class="input mono" placeholder="${esc(t('mg.pathPh'))}" style="flex:1" />
        <button class="btn primary" data-mgact="scan">${t('mg.scan')}</button>
      </div>
      <p class="hint">${esc(t('mg.hint'))}</p>
      <div id="mgItems" class="qa-list"></div>
    </div>
    <div class="modal-foot">
      <button class="btn ghost" data-mgact="close">${t('common.close')}</button>
      <button class="btn primary" data-mgact="import">${t('mg.import')}</button>
    </div>
  </div>`;
  layer.classList.add('open');
  setTimeout(() => { const f = layer.querySelector('button:not(:disabled), input:not(:disabled)'); if (f) f.focus(); }, 0);   /* [P-12] */
  let items = [];
  layer.onclick = async e => {
    if (e.target === layer || e.target.closest('[data-mgact=close]')) { layer.classList.remove('open'); layer.innerHTML = ''; return; }
    if (e.target.closest('[data-mgact=scan]')) {
      const r = await api.migrateScan({ kind: layer.querySelector('#mgKind').value, path: layer.querySelector('#mgPath').value.trim() });
      if (!r.ok) return toast(r.error, 'err', 4200);
      items = r.items || [];
      layer.querySelector('#mgItems').innerHTML = items.length ? items.map((it, i) => `
        <label class="qa-row"><input type="checkbox" checked data-mgi="${i}" />
          <div class="qa-main"><div class="row-name">${esc(it.name)}</div>
          <div class="qa-sub mono">${esc(it.cwd)} · ${esc(it.cmd)}${it.source ? ' · ' + esc(it.source) : ''}</div></div></label>`).join('')
        : `<p class="hint">${esc(t('mg.empty'))}</p>`;
      return;
    }
    if (e.target.closest('[data-mgact=import]')) {
      const sel = [...layer.querySelectorAll('[data-mgi]:checked')].map(i => items[+i.dataset.mgi]);
      const r = await api.migrateImport({ items: sel });
      layer.classList.remove('open'); layer.innerHTML = '';
      if (r.ok) { await reload(); toast(t('mg.imported', { n: r.n }), 'ok', 2600); }
      else toast(r.error, 'err');
    }
  };
}

export async function exportAlertsCsv() {
  const h = (await api.alertsHistory()) || [];
  if (!h.length) return toast(t('al.none'), 'info');
  const csv = alertsCsv(h);
  const p = await api.systemSaveFile({ name: `lsm-alerts-${new Date().toISOString().slice(0, 10)}.csv`, ext: 'csv', text: '\ufeff' + csv });
  if (p) toast(t('log.exported', { p }), 'ok', 3600);
}

export async function exportAlertsPng() {
  const h = (await api.alertsHistory()) || [];
  if (!h.length) return toast(t('al.none'), 'info');
  const hours = hourlyAlertCounts(h);
  const cv = document.createElement('canvas');
  cv.width = 720; cv.height = 240;
  const ctx = cv.getContext('2d');
  ctx.fillStyle = '#0b0d13'; ctx.fillRect(0, 0, 720, 240);
  const max = Math.max(1, ...hours);
  hours.forEach((c, i) => {
    const hgt = Math.round(c / max * 180);
    ctx.fillStyle = '#5b8cff'; ctx.fillRect(20 + i * 29, 210 - hgt, 22, hgt);
    ctx.fillStyle = '#6b7488'; ctx.font = '10px sans-serif';
    if (i % 3 === 0) ctx.fillText(String(i), 22 + i * 29, 226);
  });
  ctx.fillStyle = '#e8ebf4'; ctx.font = '13px sans-serif';
  ctx.fillText(t('al.histTitle') + ' · ' + new Date().toLocaleString(), 20, 24);
  const p = await api.systemSaveFile({ name: `lsm-alerts-${new Date().toISOString().slice(0, 10)}.png`, ext: 'png', base64: cv.toDataURL('image/png').split(',')[1] });
  if (p) toast(t('log.exported', { p }), 'ok', 3600);
}
