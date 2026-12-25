/* [N124] app-actions 按变化原因拆域：保险库/同步/配置仓库与配置服务/插件/通知/LAN/自检向导 动作处理器（按需依赖：renderContent/doRender/modals） */
import { api, toast, confirmDialog, promptDialog, esc } from './ui.js';
import { t } from './i18n.js';
import { reload } from './store.js';
import { renderPreview } from './app-lib.js';
import { installPluginFlow } from './app-tools.js';

export function createConfigActions(ctx = {}) {
  const handlers = {};
  handlers['vault-migrate'] = async () => {
 {
        const r = await api.vaultMigrateCredentials();
        if (r.ok) { toast(t('va.migrated', { n: r.moved }), 'ok', 5000); ctx.doRender(); } else toast(r.error, 'err', 4200);
        return; }
  };
  handlers['vault-setup'] = async () => {
 {
        const pw1 = await promptDialog({ title: t('va.pwTitle'), type: 'password', okText: t('common.confirm'), cancelText: t('common.cancel') });
        if (pw1 == null) return;
        const pw2 = await promptDialog({ title: t('va.pwConfirm'), type: 'password', okText: t('common.confirm'), cancelText: t('common.cancel') });
        if (pw2 == null) return;
        if (pw1 !== pw2) return toast(t('va.pwMismatch'), 'err');
        const r = await api.vaultSetup(pw1);
        if (r.ok) { await reload(); toast(t('va.setupDone'), 'ok'); } else toast(r.error, 'err');
        return; }
  };
  handlers['vault-unlock'] = async () => {
 {
        const pw = await promptDialog({ title: t('va.pwUnlock'), type: 'password', okText: t('common.confirm'), cancelText: t('common.cancel') });
        if (pw == null) return;
        const r = await api.vaultUnlock(pw);
        if (r.ok) { await reload(); toast(t('va.unlockedOk'), 'ok'); } else toast(r.error, 'err');
        return; }
  };
  handlers['vault-lock'] = async () => { await api.vaultLock(); await reload(); toast(t('va.locked'), 'ok', 1600); return; };
  handlers['vault-add-secret'] = async () => {
 {
        const name = await promptDialog({ title: t('va.nameTitle'), placeholder: t('va.namePh'), okText: t('common.confirm'), cancelText: t('common.cancel') });
        if (!name || !name.trim()) return;
        const value = await promptDialog({ title: t('va.valueTitle'), type: 'password', okText: t('common.confirm'), cancelText: t('common.cancel') });
        if (value == null) return;
        const r = await api.vaultSetSecret(name.trim(), value);
        if (r.ok) { await reload(); toast(t('va.secretAdded'), 'ok'); } else toast(r.error, 'err');
        return; }
  };
  handlers['vault-del-secret'] = async ({ btn }) => {
 {
        const r = await api.vaultDeleteSecret(btn.dataset.name);
        if (r.ok) { await reload(); toast(t('va.secretDeleted'), 'ok'); } else toast(r.error, 'err');
        return; }
  };
  handlers['sync-push'] = async () => { { const r = await api.syncPush(); r.ok ? toast(t('sy.pushed'), 'ok') : toast(r.error, 'err'); return; } };
  handlers['sync-pull'] = async ({ a }) => {
 {
        const r = await api.syncPull();
        if (r && r.ok) { await reload(); toast(t('sy.pulled', { a: r.added, u: r.updated }), 'ok', 3600); }
        else if (r) toast(r.error, 'err');
        return; }
  };
  handlers['config-preview'] = async () => { await ctx.modals.showConfigPreview(); return; };
  handlers['config-rollback'] = async () => {
 {
        if (await confirmDialog({ title: t('cf.rollback'), message: t('cf.rollbackMsg'), okText: t('cf.rollback'), cancelText: t('common.cancel') })) {
          const r = await api.configRollback();
          if (r.ok) { await reload(); toast(t('cf.rolled'), 'ok'); } else toast(r.error, 'err');
        }
        return; }
  };
  handlers['config-push'] = async () => {
 {
        const r = await api.configPush();
        if (r.ok) toast(r.upToDate ? t('cf.upToDate') : t('cf.pushed'), 'ok', 3600);
        else toast(r.error, 'err', 4600);
        return; }
  };
  handlers['plugins-rescan'] = async () => {
 {
        const r = await api.pluginsRescan(); await reload();
        toast(t('pl.scanned', { n: (r.list || []).length }), 'ok', 2400);
        return; }
  };
  handlers['open-plugins'] = async () => { api.openPluginsDir(); return; };
  handlers['notify-test'] = async () => {
 {
        const r = await api.notifyTest();
        r.ok ? toast(t('nt.testSent'), 'ok') : toast(r.error, 'err');
        return; }
  };
  handlers['lan-qr'] = async () => { await ctx.modals.showLanQr(); return; };
  handlers['lan-regen'] = async () => { { await api.lanRegen(); toast(t('lan.regened'), 'ok', 1800); return; } };
  handlers['selfcheck'] = async () => { await ctx.modals.showSelfcheck(); return; };
  handlers['wizard'] = async () => { await ctx.modals.runWizard(); return; };
  handlers['config-push-pr'] = async () => {
 {
        const r = await api.configPush(true);
        if (r.ok) {
          toast(r.upToDate ? t('cf.upToDate') : t('cf.pushed'), 'ok', 3600);
          if (r.prUrl) { await api.openUrl(r.prUrl); toast(t('cf.prOpened'), 'ok', 4200); }
        } else toast(r.error, 'err', 4600);
        return; }
  };
  handlers['api-regen'] = async () => { { await api.apiRegen(); toast(t('lan.regened'), 'ok', 1600); return; } };
  handlers['plugin-install'] = async () => {
 {
        const url = document.getElementById('pmUrl')?.value?.trim();
        if (!url) return toast(t('pm.errUrl'), 'err');
        const r = await installPluginFlow(url);            /* [v12] 统一安装入口（consent 二段式 + 弃用警告） */
        if (!r) return;
        if (r.ok) { await reload(); toast(t('pm.installed', { name: r.name, s: r.signed ? t('pm.signed') : t('pm.unsigned') }), r.signed ? 'ok' : 'info', 4200); }
        else toast(r.error, 'err', 4600);
        return; }
  };
  handlers['config-prs'] = async ({ btn, a }) => {
 {
        const r = await api.configPrList();
        if (!r.ok && r.gh === false) return toast(t('pm.noGh'), 'info', 3200);
        if (!r.ok) return toast(r.error, 'err');
        if (!r.prs?.length) return toast(t('cf.noPrs'), 'info', 2400);
        const layer = document.getElementById('modalLayer');
        layer.innerHTML = `<div class="modal small"><div class="modal-head"><h3>${t('cf.prs')}</h3></div>
          <div class="modal-body">${r.prs.map(p => `<a class="pr-link" href="${esc(p.url)}" target="_blank">#${p.number} ${esc(p.title)}</a>`).join('')}</div>
          <div class="modal-foot"><button class="btn primary" data-pact="close">${t('common.close')}</button></div></div>`;
        layer.classList.add('open');
        setTimeout(() => { const f = layer.querySelector('button:not(:disabled), input:not(:disabled)'); if (f) f.focus(); }, 0);   /* [P-12] */
        layer.onclick = e => { if (e.target === layer || e.target.closest('[data-pact=close]')) { layer.classList.remove('open'); layer.innerHTML = ''; } };
        return; }
  };
  handlers['sync-retry'] = async () => { { const r = await api.syncRetryNow(); toast((r.results || []).map(x => `${x.target}:${x.ok ? '✓' : '✗'}`).join(' ') || t('fed.none'), 'ok', 2600); return; } };
  handlers['tpl-preview'] = async () => {
 {
        const tpl = document.getElementById('ntTplAlert')?.value || '';
        toast(renderPreview(tpl), 'info', 3600); return; }
      /* settings 渲染后的 cfgPropsBox 填充保持 v12（角色禁用已由 D4 对齐） */
  };
  handlers['plugin-install-lock'] = async ({ btn }) => {
 {
        const r = await api.pluginsInstallFromLock({ name: btn.dataset.plugin });
        r.ok ? (await reload(), toast(t('mk.offlineOk', { n: r.entries }), 'ok', 2400)) : toast(r.error, 'err', 3600);
        return; }
  };
  handlers['lan-setpin'] = async () => {
 {
        const p1 = await promptDialog({ title: t('pin.set'), placeholder: t('pin.ph'), type: 'password', okText: t('common.confirm'), cancelText: t('common.cancel') });
        if (p1 === null) return;
        const r = await api.lanSetPin(String(p1 || ''));
        if (!r.ok) toast(r.error, 'err');
        else toast(r.cleared ? t('pin.cleared') : t('pin.setOk'), 'ok', 1800);
        return; }
  };
  handlers['llm-ollama'] = async () => { { await api.saveSettings({ llm: { endpoint: 'http://localhost:11434/v1/chat/completions', model: 'llama3.2', stream: true } }); toast(t('llm.ollamaSet'), 'ok', 2400); return; } };
  return handlers;
}
