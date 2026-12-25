import { roleAllows } from '../ui.js';
import { state } from '../store.js';
import { esc } from '../ui.js';
import { t } from '../i18n.js';
export function renderSettings(content, st) {
  const s = st.settings;
  const hk = s.hotkeys || {};
  const n = s.notify || {};
  const cf = s.configRepo || {};
  const cr = s.crash || {};
  const me = s.metrics || {};
  const la = s.lan || {};
  const ot = (s.observability || {}).otlp || {};
  const si = (s.observability || {}).siem || {};
  const otOn = ot.enabled === undefined ? !!ot.url : !!ot.enabled;
  const hkRow = (key, titleKey) => `
    <div class="settings-row">
      <div><div class="s-title">${esc(t(titleKey))}</div></div>
      <div class="hk-row">
        <label class="switch"><input type="checkbox" data-hk="${key}" ${hk[key] && hk[key].enabled !== false ? 'checked' : ''} /><span></span></label>
        <input class="input sm mono" data-hkaccel="${key}" value="${esc(hk[key]?.accel || '')}" placeholder="Ctrl+Alt+M" />
      </div>
    </div>`;
  const v = st.vault || {};
  const plStatus = (p) => `<span class="pl-status ${esc(p.status || 'error')}">${t('pl.' + (p.status || 'error'))}</span>`;
  /* [N123 R172/R251/R252] 插件供应链元数据展示（audit 外链脱敏/安全属性 + SBOM 摘要 + provenance） */
  const pluginMeta = (p) => {
    const m = p && p.meta;
    if (!m || typeof m !== 'object') return '';
    const parts = [];
    if (m.audit && m.audit.url) parts.push(`<a class="pl-status ok" href="${esc(m.audit.url)}" target="_blank" rel="noopener noreferrer">🛡 ${esc(t('pm.metaAudit'))}</a>`);
    if (m.sbom) {
      const n = Number(m.sbom.componentCount) || 0;
      const lic = Array.isArray(m.sbom.licenses) && m.sbom.licenses.length ? ` · ${esc(t('pm.metaLicenses', { s: m.sbom.licenses.slice(0, 6).join(', ') }))}` : '';
      parts.push(`<span class="pl-status">${esc(t('pm.metaSbom'))} · ${esc(t('pm.metaComponents', { n }))}${lic}</span>`);
    }
    if (m.provenance) {
      const bits = [m.provenance.builder, m.provenance.commit].filter(Boolean).map(x => esc(String(x)));
      parts.push(`<span class="pl-status">🔏 ${esc(t('pm.metaProvenance'))}${bits.length ? ' · ' + bits.join(' · ') : ''}</span>`);
    }
    return parts.length ? `<div class="s-sub">${parts.join(' ')}</div>` : '';
  };
  content.innerHTML = `
  <div class="settings-page">
    <section class="settings-section"><h4>${esc(t('st.appearance'))}</h4>
      <div class="settings-row"><div><div class="s-title">${esc(t('st.theme'))}</div></div>
        <select class="select" data-settings="theme">
          <option value="dark" ${s.theme === 'dark' ? 'selected' : ''}>${t('st.themeD')}</option>
          <option value="light" ${s.theme === 'light' ? 'selected' : ''}>${t('st.themeL')}</option>
          <option value="system" ${s.theme === 'system' ? 'selected' : ''}>${t('st.themeS')}</option>
        </select></div>
      <div class="settings-row"><div><div class="s-title">${esc(t('st.language'))}</div><div class="s-sub">${esc(t('st.languageSub'))}</div></div>
        <select class="select" data-settings="language">
          <option value="zh-CN" ${(s.language || 'zh-CN') === 'zh-CN' ? 'selected' : ''}>${t('st.langZh')}</option>
          <option value="en" ${s.language === 'en' ? 'selected' : ''}>${t('st.langEn')}</option>
          <option value="system" ${s.language === 'system' ? 'selected' : ''}>${t('st.langSys')}</option>
        </select></div>
      <div class="settings-row"><div><div class="s-title">${esc(t('st.density'))}</div><div class="s-sub">${esc(t('st.densitySub'))}</div></div>
        <select class="select" data-settings="density">
          <option value="comfortable" ${(s.density || 'comfortable') !== 'compact' ? 'selected' : ''}>${t('st.densityN')}</option>
          <option value="compact" ${s.density === 'compact' ? 'selected' : ''}>${t('st.densityC')}</option>
        </select></div>
    </section>
    <section class="settings-section"><h4>${esc(t('st.behavior'))}</h4>
      <div class="settings-row"><div><div class="s-title">${esc(t('st.launch'))}</div><div class="s-sub">${esc(t('st.launchSub'))}</div></div>
        <select class="select" data-settings="launchMode">
          <option value="embedded" ${s.launchMode !== 'external' ? 'selected' : ''}>${t('st.launchEmb')}</option>
          <option value="external" ${s.launchMode === 'external' ? 'selected' : ''}>${t('st.launchExt')}</option>
        </select></div>
      <div class="settings-row"><div><div class="s-title">${esc(t('st.quit'))}</div><div class="s-sub">${esc(t('st.quitSub'))}</div></div>
        <label class="switch"><input type="checkbox" data-settings="stopEmbeddedOnQuit" ${s.stopEmbeddedOnQuit !== false ? 'checked' : ''} /><span></span></label></div>
    </section>
    <section class="settings-section"><h4>${esc(t('st.startup'))}</h4>
      <div class="settings-row"><div><div class="s-title">${esc(t('st.restore'))}</div><div class="s-sub">${esc(t('st.restoreSub'))}</div></div>
        <label class="switch"><input type="checkbox" data-settings="restoreOnStart" ${s.restoreOnStart ? 'checked' : ''} /><span></span></label></div>
      <div class="settings-row"><div><div class="s-title">${esc(t('st.login'))}</div><div class="s-sub">${esc(t('st.loginSub'))}</div></div>
        <label class="switch"><input type="checkbox" data-settings="openAtLogin" ${s.openAtLogin ? 'checked' : ''} /><span></span></label></div>
      <div class="settings-row"><div><div class="s-title">${esc(t('st.tray'))}</div><div class="s-sub">${esc(t('st.traySub'))}</div></div>
        <label class="switch"><input type="checkbox" data-settings="minimizeToTray" ${s.minimizeToTray ? 'checked' : ''} /><span></span></label></div>
    </section>
    <section class="settings-section"><h4>${esc(t('st.hotkeys'))}</h4>
      ${hkRow('toggleWindow', 'st.hkToggle')}${hkRow('startAll', 'st.hkStart')}${hkRow('stopAll', 'st.hkStop')}
      <div class="settings-row"><div class="s-sub">${esc(t('st.hotkeyHint'))}</div></div>
    </section>
        <section class="settings-section"><h4>${esc(t('al.title'))}</h4>
      <div class="settings-row"><div><div class="s-sub">${esc(t('al.sub'))}</div>
        <div class="s-sub">${(s.alertsMutedUntil || 0) > Date.now() ? '🔇 ' + esc(t('al.globalMuted')) : ''}</div></div>
        <div class="btn-group">
          ${(s.alertsMutedUntil || 0) > Date.now()
            ? `<button class="btn ghost" data-action="alerts-global-unmute">${t('al.unmute')}</button>`
            : `<button class="btn ghost" data-action="alerts-global-mute">🔇 ${t('al.mute1h')}</button>`}
        </div></div>
      ${(s.alerts || []).map(a => `
        <div class="settings-row">
          <div><div class="s-title">${a.enabled ? '' : '⏸ '}${esc(a.name)}${a.parseError ? ' <span class="pl-status tampered">' + esc(t('al.parseErr')) + '</span>' : ''}</div>
            <div class="s-sub mono">${esc(a.expr)} · ${esc(a.serviceId === '*' ? t('al.allSvc') : (state.services.find(x => x.id === a.serviceId)?.name || a.serviceId))} · ${t('al.cooldown')} ${a.cooldownSec}s${a.actions.restart ? ' · 🔁' : ''}${a.actions.notify ? ' · 🔔' : ''}${(a.silenceUntil || 0) > Date.now() ? ' · 🔇' : ''}</div></div>
          <div class="btn-group">
            ${(a.silenceUntil || 0) > Date.now()
              ? `<button class="btn ghost" data-action="alert-unmute" data-alert="${a.id}">${t('al.unmute')}</button>`
              : `<button class="btn ghost" data-action="alert-mute" data-alert="${a.id}">🔇 1h</button>`}
            <button class="btn ghost" data-action="alert-edit" data-alert="${a.id}">${t('common.edit')}</button>
            <button class="btn danger-ghost" data-action="alert-del" data-alert="${a.id}">${t('common.delete')}</button>
          </div>
        </div>`).join('') || `<div class="settings-row"><div class="s-sub">${esc(t('al.none'))}</div></div>`}
      <div class="settings-row"><div><div class="s-sub">${esc(t('al.hint'))}</div></div>
        <button class="btn ghost" data-action="alert-add">${t('al.add')}</button></div>
    </section>
        <section class="settings-section"><h4>${esc(t('al.histTitle'))}</h4>
      <div class="settings-row"><div></div>
        <div class="btn-group">
          <button class="btn ghost" data-action="alert-csv">CSV</button>
          <button class="btn ghost" data-action="alert-png">PNG</button>
          <button class="btn danger-ghost" data-action="alerts-history-clear">${t('common.clear')}</button>
        </div></div>
      <div id="alertHistBox" class="settings-row"><div class="s-sub">${esc(t('al.none'))}</div></div>
    </section>
    <section class="settings-section"><h4>${esc(t('ag.title'))}</h4>
      <div class="settings-row"><div><div class="s-sub">${esc(t('ag.sub'))}</div></div>
        <label class="switch"><input type="checkbox" data-settings="agent.enabled" ${(s.agent || {}).enabled ? 'checked' : ''} /><span></span></label></div>
      <div class="settings-row"><div><div class="s-sub">${esc(t('ag.autoSub'))}</div></div>
        <label class="switch"><input type="checkbox" data-settings="agent.autoApprove" ${(s.agent || {}).autoApprove ? 'checked' : ''} /><span></span></label></div>

          <button class="btn ghost" data-action="market-verify">🔗 ${t('mk.verify')}</button>
      <div class="settings-row"><div><div class="s-sub">${esc(t('ag.hint'))}</div></div></div>
      <div class="settings-row"><div class="s-title">${esc(t('ag.wl'))}</div></div>
      <div class="settings-row"><div class="chips">
        ${['restart-service', 'docker-restart', 'prune-logs', 'npm-install', 'kill-port'].map(a => `
          <label class="chip"><input type="checkbox" data-agentwl="${a}" ${((s.agent || {}).whitelist || []).includes(a) ? 'checked' : ''} style="margin-right:5px" />${t('ag.a_' + a)}</label>`).join('')}
      </div></div>
      ${(state.agentProposals || []).map(p => `
        <div class="settings-row">
          <div><div class="s-title">${esc(t('ag.a_' + p.action) || p.action)} · ${esc((state.services.find(x => x.id === p.serviceId) || {}).name || '-')}</div>
          <div class="s-sub">${esc(p.reason)} · ${esc(p.source)}${p.result ? ' → ' + esc(p.result) : ''}</div></div>
          <div class="btn-group">
            ${p.status === 'pending' ? `
              <button class="btn ghost" data-action="agent-approve" data-agent="${p.id}">✔</button>
              <button class="btn danger-ghost" data-action="agent-reject" data-agent="${p.id}">✕</button>` : ''}
            ${p.status === 'done' && p.serviceId ? `<button class="btn ghost" data-action="agent-rollback" data-agent="${p.id}">↩</button>` : ''}
          </div>
        </div>`).join('') || `<div class="settings-row"><div class="s-sub">${esc(t('ag.none'))}</div></div>`}
    </section>
<section class="settings-section"><h4>${esc(t('llm.title'))}</h4>
      <div class="settings-row"><div class="s-sub">${esc(t('llm.sub'))}</div></div>
      <div class="settings-row"><div class="s-title">${esc(t('llm.endpoint'))}</div>
        <input class="input mono" data-settings="llm.endpoint" value="${esc((s.llm || {}).endpoint || '')}" placeholder="https://api.openai.com/v1/chat/completions" style="width:320px" /></div>
      <div class="settings-row"><div class="s-title">${esc(t('llm.model'))}</div>
        <input class="input mono" data-settings="llm.model" value="${esc((s.llm || {}).model || '')}" placeholder="gpt-4o-mini" style="width:180px" /></div>
      <div class="settings-row"><div class="s-title">${esc(t('llm.apiKey'))}</div>
        <input class="input mono" type="password" data-settings="llm.apiKey" value="${esc((s.llm || {}).apiKey || '')}" placeholder="\${SECRET:OPENAI_API_KEY}" style="width:260px" /></div>
      <div class="settings-row"><div><div class="s-title">${esc(t('llm.stream'))}</div><div class="s-sub">${esc(t('llm.streamSub'))}</div></div>
        <label class="switch"><input type="checkbox" data-settings="llm.stream" ${(s.llm || {}).stream !== false ? 'checked' : ''} /><span></span></label></div>
      <div class="settings-row"><div><div class="s-sub">${esc(t('llm.ollamaSub'))}</div></div>
        <button class="btn ghost" data-action="llm-ollama">🦙 ${t('llm.ollama')}</button></div>
      <div class="settings-row"><div><div class="s-sub">${esc(t('llm.hint'))}</div></div>
        <button class="btn ghost" data-action="vault-setup" style="display:none"></button>
      </div>
    </section>
    <section class="settings-section"><h4>${esc(t('wz.title2'))}</h4>
      <div class="settings-row">
        <div><div class="s-title">${esc(t('wz.rerun'))}</div><div class="s-sub">${esc(t('wz.rerunSub'))}</div></div>
        <button class="btn ghost" data-action="wizard">${t('wz.rerun')}</button>
      </div>
      <div class="settings-row">
        <div><div class="s-title">${esc(t('sc.title'))}</div><div class="s-sub">${esc(t('sc.sub'))}</div></div>
        <button class="btn ghost" data-action="selfcheck">${t('sc.run')}</button>
      </div>
    </section>
    <section class="settings-section"><h4>${esc(t('me.title'))}</h4>
      <div class="settings-row"><div><div class="s-sub">${esc(t('me.sub'))}</div></div>
        <label class="switch"><input type="checkbox" data-settings="metrics.enabled" ${me.enabled ? 'checked' : ''} /><span></span></label></div>
      <div class="settings-row"><div><div class="s-title">${esc(t('me.port'))}</div></div>
        <input class="input mono" data-settings="metrics.port" value="${esc(me.port ?? 9927)}" style="width:120px" /></div>
      <div class="settings-row"><div><div class="s-title">${esc(t('me.bind'))}</div><div class="s-sub">${esc(t('me.hint'))}</div></div>
        <select class="select" data-settings="metrics.bind">
          <option value="127.0.0.1" ${me.bind !== '0.0.0.0' ? 'selected' : ''}>${t('me.local')}</option>
          <option value="0.0.0.0" ${me.bind === '0.0.0.0' ? 'selected' : ''}>${t('me.all')}</option>
        </select></div>
      <div class="settings-row"><div><div class="s-title">${esc(t('me.scrape'))}</div><div class="s-sub mono">http://127.0.0.1:${esc(me.port ?? 9927)}/metrics</div></div></div>
      <div class="settings-row"><div><div class="s-sub">${esc(t('dash.sub'))}</div></div>
        <div class="s-sub">📈 ${esc(t('nav.dashboard'))}</div></div>
    </section>
    <section class="settings-section"><h4>${esc(t('lan.title'))}</h4>
      <div class="settings-row"><div><div class="s-sub">${esc(t('lan.sub'))}</div></div>
        <label class="switch"><input type="checkbox" data-settings="lan.enabled" ${la.enabled ? 'checked' : ''} /><span></span></label></div>
      <div class="settings-row"><div><div class="s-title">${esc(t('lan.port'))}</div></div>
        <input class="input mono" data-settings="lan.port" value="${esc(la.port ?? 9928)}" style="width:120px" /></div>
      <div class="settings-row"><div><div class="s-title">${esc(t('lan.https'))}</div><div class="s-sub">${esc(t('lan.httpsHint'))}</div></div>
        <label class="switch"><input type="checkbox" data-settings="lan.https" ${(la || {}).https ? 'checked' : ''} /><span></span></label></div>
      <div class="settings-row"><div><div class="s-title">${esc(t('lan.fingerprint'))}</div><div class="s-sub mono">${esc((la || {}).https ? (window.__lanFp || '') : '')}</div></div></div>
      <div class="settings-row"><div><div class="s-sub">${esc(t('lan.hint'))}</div></div>
        <div class="btn-group">
          <button class="btn ghost" data-action="lan-regen">${t('lan.regen')}</button>
          <button class="btn ghost" data-action="lan-qr">${t('lan.qr')}</button>
        </div></div>
      <div class="settings-row"><div><div class="s-sub">${esc(t('pin.sub'))}</div></div>
        <button class="btn ghost" data-action="lan-setpin">🔢 ${t('pin.set')}</button></div>
    </section>
    <section class="settings-section"><h4>${esc(t('nt.title'))}</h4>
      <div class="settings-row"><div class="s-sub">${esc(t('nt.sub'))}</div></div>
      <div class="settings-row"><div class="s-title">${esc(t('nt.provider'))}</div>
        <select class="select" data-notify-webhook="provider">
          <option value="generic" ${(n.webhook || {}).provider !== 'dingtalk' && (n.webhook || {}).provider !== 'wecom' && (n.webhook || {}).provider !== 'slack' ? 'selected' : ''}>Generic (JSON)</option>
          <option value="dingtalk" ${(n.webhook || {}).provider === 'dingtalk' ? 'selected' : ''}>钉钉</option>
          <option value="wecom" ${(n.webhook || {}).provider === 'wecom' ? 'selected' : ''}>企业微信</option>
          <option value="slack" ${(n.webhook || {}).provider === 'slack' ? 'selected' : ''}>Slack</option>
        </select></div>
      <div class="settings-row"><div class="s-title">Webhook URL</div>
        <input class="input mono" data-notify-webhook="url" value="${esc((n.webhook || {}).url || '')}" placeholder="https://oapi.dingtalk.com/robot/send?access_token=..." style="width:340px" /></div>
      <div class="settings-row"><div class="s-title">${esc(t('nt.events'))}</div>
        <div class="chips">
          ${['crash', 'ready', 'healthTimeout', 'autoRestart'].map(ev => `
            <label class="chip" style="cursor:pointer"><input type="checkbox" data-notify-event="${ev}" ${((n.events || {})[ev]) ? 'checked' : ''} style="margin-right:6px" />${t('nt.ev_' + ev)}</label>`).join('')}
        </div></div>
      <div class="settings-row"><div><div class="s-sub">${esc(t('nt.hint'))}</div></div>
        <button class="btn ghost" data-action="notify-test">${t('nt.test')}</button></div>
    </section>
    <section class="settings-section"><h4>${esc(t('pl.title'))}</h4>
      <div class="settings-row"><div class="s-sub">${esc(t('pl.sandboxHint'))}</div></div>
      ${st.plugins.length ? st.plugins.map(p => `
        <div class="settings-row">
          <div><div class="s-title">${esc(p.name)} ${plStatus(p)}</div><div class="s-sub mono">${esc(p.file)}</div>${pluginMeta(p)}</div>
        </div>`).join('') : `<div class="settings-row"><div class="s-sub">${esc(t('pl.none'))}</div></div>`}
      <div class="settings-row"><div><div class="s-sub">${esc(t('pl.hint'))}</div></div>
        <div class="btn-group">
          <button class="btn ghost" data-action="plugins-rescan">${t('pl.rescan')}</button>
          <button class="btn ghost" data-action="open-plugins">${t('pl.openDir')}</button>
        </div></div>
    </section>
    <section class="settings-section"><h4>${esc(t('cf.title'))}</h4>
      <div class="settings-row"><div class="s-sub">${esc(t('cf.sub'))}</div></div>
      <div class="settings-row"><div class="s-title">${esc(t('cf.url'))}</div>
        <input class="input mono" data-cfg="url" value="${esc(cf.url || '')}" placeholder="https://github.com/team/lsm-config.git" style="width:340px" /></div>
      <div class="settings-row"><div class="s-title">${esc(t('cf.branch'))}</div>
        <input class="input mono" data-cfg="branch" value="${esc(cf.branch || 'main')}" style="width:140px" /></div>
      <div class="settings-row"><div class="s-title">${esc(t('cf.token'))}</div>
        <input class="input mono" type="password" data-cfg="token" value="${esc(cf.token || '')}" placeholder="ghp_xxx（HTTPS 时可选）" style="width:260px" /></div>
      <div class="settings-row"><div><div class="s-sub">${esc(t('cf.hint'))}</div></div>
        <div class="btn-group">
          <button class="btn ghost" data-action="config-preview">${t('cf.preview')}</button>
          <button class="btn ghost" data-action="config-push">${t('cf.push')}</button>
          <button class="btn ghost" data-action="config-rollback">${t('cf.rollback')}</button>
        </div></div>
    </section>
    <section class="settings-section"><h4>${esc(t('ws.mgmtTitle'))}</h4>
      ${st.workspaces.length ? st.workspaces.map(w => `
        <div class="settings-row">
          <div><div class="s-title">${esc(w.name)}</div><div class="s-sub">${esc(w.query || '')} · ${esc(w.tagFilter || '-')} · ${esc(w.statusFilter)}</div></div>
          <button class="btn danger-ghost" data-action="ws-delete" data-ws="${w.id}">${t('common.delete')}</button>
        </div>`).join('') : `<div class="settings-row"><div class="s-sub">${esc(t('ws.none'))}</div></div>`}
    </section>
    <section class="settings-section"><h4>${esc(t('va.title'))}</h4>
      <div class="settings-row">
        <div><div class="s-title">${esc(t('va.title'))}</div><div class="s-sub">${esc(t('va.sub'))} · ${v.initialized ? (v.unlocked ? t('va.unlocked') : t('va.locked')) : t('va.init')}</div></div>
        <div class="btn-group">
          ${!v.initialized ? `<button class="btn ghost" data-action="vault-setup">${t('va.setup')}</button>` : ''}
          ${v.initialized && !v.unlocked ? `<button class="btn ghost" data-action="vault-unlock">${t('va.unlock')}</button>` : ''}
          ${v.unlocked ? `<button class="btn ghost" data-action="vault-lock">${t('va.lock')}</button>
            <button class="btn ghost" data-action="vault-add-secret">${t('va.addSecret')}</button>` : ''}
        </div></div>
      ${v.unlocked && v.names?.length ? `<div class="settings-row">
        <div class="tag-chips-edit">${v.names.map(nn => `<span class="tag-chip-edit">${esc(nn)}<button data-action="vault-del-secret" data-name="${esc(nn)}" title="✕">✕</button></span>`).join('')}</div>
      </div>` : (v.unlocked ? `<div class="settings-row"><div class="s-sub">${esc(t('va.noSecrets'))}</div></div>` : '')}
      <div class="settings-row"><div class="s-sub">${esc(t('va.migrateHint'))}</div></div>
      <div class="settings-row"><button class="btn ghost" data-action="vault-migrate">🔐 ${esc(t('va.migrate'))}</button></div>
      <div class="settings-row"><div class="s-sub">${esc(t('va.hint'))}</div></div>
    </section>
    <section class="settings-section"><h4>${esc(t('sy.title'))}</h4>
      <div class="settings-row"><div class="s-sub">${esc(t('sy.sub'))}</div></div>
      <div class="settings-row"><div class="s-title">${esc(t('sy.url'))}</div>
        <input class="input mono" data-sync="url" value="${esc((s.sync || {}).url || '')}" placeholder="https://dav.example.com/lsm" style="width:320px" /></div>
      <div class="settings-row"><div class="s-title">${esc(t('sy.username'))}</div>
        <input class="input" data-sync="username" value="${esc((s.sync || {}).username || '')}" style="width:200px" /></div>
      <div class="settings-row"><div class="s-title">${esc(t('sy.password'))}</div>
        <input class="input" type="password" data-sync="password" value="${esc((s.sync || {}).password || '')}" style="width:200px" /></div>
      <div class="settings-row"><div><div class="s-sub">${esc(t('sy.hint'))}</div></div>
        <div class="btn-group">
          <button class="btn ghost" data-action="sync-push">${t('sy.push')}</button>
          <button class="btn ghost" data-action="sync-pull">${t('sy.pull')}</button>
        </div></div>
    </section>
    <section class="settings-section"><h4>${esc(t('au.title'))}</h4>
      <div id="auditBox" class="settings-row"><div class="s-sub">${esc(t('al.none'))}</div></div>
      <div class="settings-row"><div><div class="s-sub">${esc(t('au.sub'))}</div></div>
        <button class="btn danger-ghost" data-action="audit-clear">${t('common.clear')}</button></div>
    </section>
    <section class="settings-section"><h4>${esc(t('card.title'))}</h4>
      <div class="settings-row"><div><div class="s-title">${esc(t('card.fields'))}</div></div>
        <div class="chips">
          ${[['showNote', t('ed.note')], ['showTags', t('ed.tags')], ['showCmds', t('ed.cmds')], ['showMetrics', t('card.metrics')], ['showPath', t('ed.path')]].map(([k, lb]) => `
            <label class="chip"><input type="checkbox" data-settings="card.${k}" ${((s.card || {})[k]) !== false ? 'checked' : ''} style="margin-right:5px" />${lb}</label>`).join('')}
        </div></div>
      <div class="settings-row"><div><div class="s-title">${esc(t('card.size'))}</div></div>
        <select class="select" data-settings="card.size">
          <option value="s" ${s.card?.size === 's' ? 'selected' : ''}>S</option>
          <option value="m" ${(s.card?.size || 'm') === 'm' ? 'selected' : ''}>M</option>
          <option value="l" ${s.card?.size === 'l' ? 'selected' : ''}>L</option>
        </select></div>
    </section>
    <section class="settings-section"><h4>${esc(t('rest.title'))}</h4>
      <div class="settings-row"><div><div class="s-sub">${esc(t('rest.sub'))}</div></div>
        <label class="switch"><input type="checkbox" data-settings="api.enabled" ${s.api?.enabled ? 'checked' : ''} /><span></span></label></div>
      <div class="settings-row"><div><div class="s-title">${esc(t('rest.port'))}</div><div class="s-sub mono">http://127.0.0.1:${esc(s.api?.port ?? 9929)}/api/v1/status</div></div>
        <input class="input mono" data-settings="api.port" value="${esc(s.api?.port ?? 9929)}" style="width:110px" /></div>
      <div class="settings-row"><div><div class="s-title">${esc(t('rest.bind'))}</div></div>
        <select class="select" data-settings="api.bind">
          <option value="127.0.0.1" ${(s.api?.bind || '127.0.0.1') !== '0.0.0.0' ? 'selected' : ''}>${t('me.local')}</option>
          <option value="0.0.0.0" ${s.api?.bind === '0.0.0.0' ? 'selected' : ''}>${t('me.all')}</option>
        </select></div>
      <div class="settings-row"><div><div class="s-sub">${esc(t('rest.auth'))}</div></div>
        <button class="btn ghost" data-action="api-regen">${t('lan.regen')}</button></div>
    </section>
    <section class="settings-section"><h4>${esc(t('pm.title'))}</h4>
      <div class="settings-row"><div><div class="s-sub">${esc(t('pm.sub'))}</div></div></div>
      <div class="settings-row"><div class="s-title">${esc(t('pm.url'))}</div>
        <input id="pmUrl" class="input mono" placeholder="https://plugins.example.com/my-probe/lsm-plugin.json" style="width:330px" /></div>
      <div class="settings-row"><div class="s-title">${esc(t('mk.url'))}</div>
        <input class="input mono" data-settings="market.url" value="${esc((s.market || {}).url || '')}" placeholder="http://market-host:9311" style="width:280px" /></div>
      <div class="settings-row"><div><div class="s-title">${esc(t('mk.mirrors'))}</div></div>
        <input class="input mono" data-settings="market.mirrors" value="${esc(((s.market || {}).mirrors || []).join(', '))}" placeholder="http://mirror1:9311, http://mirror2:9311" style="width:340px" /></div>
      <div class="settings-row"><div><div class="s-title">${esc(t('mk.watch'))}</div><div class="s-sub">${esc(t('mk.quarantine'))}</div></div>
        <label class="switch"><input type="checkbox" data-settings="market.watch" ${(s.market || {}).watch ? 'checked' : ''} /><span></span></label></div>
      <div class="settings-row"><div><div class="s-title">${esc(t('ssrf.allowPrivate'))}</div><div class="s-sub">${esc(t('ssrf.sub'))}</div></div>
        <label class="switch"><input type="checkbox" data-settings="ssrf.allowPrivate" ${(s.ssrf || {}).allowPrivate ? 'checked' : ''} /><span></span></label></div>
      <div class="settings-row"><div><div class="s-sub">${esc(t('mk.sub2'))}</div></div>
        <div class="btn-group">
          <button class="btn ghost" data-action="market-list">🛒 ${t('mk.browse')}</button>
          <button class="btn ghost" data-action="market-check">${t('mk.check')}</button>
          <button class="btn ghost" data-action="market-mirror-check">${t('mk.mirrorCheck')}</button>
          <button class="btn ghost" data-action="market-quarantine-refresh">${t('mk.quarantine')}</button>
        </div></div>
      <div class="settings-row"><div id="mirrorQBox" class="s-sub mono" style="width:100%"></div></div>
        ${(s.market || {}).token ? `
        <div class="settings-row"><div class="s-title">${esc(t('mk.owners'))}</div></div>
        <div class="settings-row"><div class="s-sub">${esc(t('mk.ownerNs'))}</div>
          <input id="ownNs" class="input mono" placeholder="team/lib" style="width:160px" /></div>
        <div class="settings-row"><div class="s-sub">${esc(t('mk.ownerAdd'))}</div>
          <input id="ownAdd" class="input mono" style="width:160px" /></div>
        <div class="settings-row"><div class="s-sub">${esc(t('mk.ownerDel'))}</div>
          <input id="ownDel" class="input mono" style="width:160px" /></div>
        <div class="settings-row"><div class="s-sub">${esc(t('mk.ownerQp'))} / MB</div>
          <input id="ownQp" class="input" type="number" min="1" style="width:70px" />
          <input id="ownQm" class="input" type="number" min="1" style="width:70px" />
          <button class="btn ghost" data-action="owners-save">💾 ${esc(t('common.save'))}</button>
        </div>` : ''}
      <div class="settings-row"><div><div class="s-sub">${esc(t('pm.hint'))}</div></div>
        <button class="btn primary" data-action="plugin-install">${t('pm.install')}</button></div>
      ${st.plugins.length ? st.plugins.map(p => `
        <div class="settings-row">
          <div><div class="s-title">${esc(p.name)} ${p.signed ? '<span class="pl-status ok">✔ ' + esc(t('pm.signed')) + '</span>' : (p.status === 'tampered' ? `<span class="pl-status tampered">${t('pm.tampered')}</span>` : `<span class="pl-status error">${t('pm.unsigned')}</span>`)}</div>
          <div class="s-sub mono">${esc(p.file)}</div>
          ${(p.perms || []).length ? `<div class="s-sub"><span class="perm-chip">${p.perms.map(x => esc(x)).join(' ')}</span></div>` : ''}${pluginMeta(p)}</div>
        </div>`).join('') : `<div class="settings-row"><div class="s-sub">${esc(t('pl.none'))}</div></div>`}
      <div class="settings-row"><div><div class="s-sub">${esc(t('pl.hint'))}</div></div>
        <div class="btn-group">
          <button class="btn ghost" data-action="plugins-rescan">${t('pl.rescan')}</button>
          <button class="btn ghost" data-action="open-plugins">${t('pl.openDir')}</button>
        </div></div>
    </section>
    <section class="settings-section"><h4>${esc(t('cf.prs'))}</h4>
      <div class="settings-row"><div><div class="s-sub">${esc(t('cf.prsSub'))}</div></div>
        <button class="btn ghost" data-action="config-prs">${t('cf.prsView')}</button></div>
    </section>
    <section class="settings-section"><h4>${esc(t('cfgsv.title'))}</h4>
      <div class="settings-row"><div class="s-sub">${esc(t('cfgsv.sub'))}</div></div>
      <div class="settings-row"><div class="s-title">${esc(t('cfgsv.url'))}</div>
        <input class="input mono" data-cfgsvc="url" value="${esc((s.configService || {}).url || '')}" placeholder="http://config-host:9310" style="width:300px" /></div>
      <div class="settings-row"><div class="s-title">${esc(t('rest.auth'))}</div>
        <input class="input mono" type="password" data-cfgsvc="token" value="${esc((s.configService || {}).token || '')}" style="width:260px" /></div>
      <div class="settings-row"><div><div class="s-sub">${esc(t('cfgsv.hint'))}</div></div></div>
      <div class="settings-row"><div><div class="s-sub">${esc(t('cfgsv.v2Hint'))}</div></div></div>
      <div class="settings-row"><div id="cfgPropsBox" class="s-sub">…</div></div>
      <div class="settings-row"><div id="cfgHistBox" class="s-sub"></div></div>
      <div class="settings-row"><div class="s-title">${esc(t('cfg.tag'))}</div>
        <input id="propTags" class="input" placeholder="${esc(t('cfg.tag'))}（a, b, c）" maxlength="120" style="width:200px" />
        <button class="btn primary" data-action="cfgsvc-propose" ${roleAllows(state.cfgRole, 'propose') ? '' : 'disabled'}>${t('cfgsv.propose')}</button></div>
    </section>
    <section class="settings-section"><h4>${esc(t('nt.tpl'))}</h4>
      <div class="settings-row"><div class="s-sub">${esc(t('nt.tplSub'))}</div></div>
      <div class="settings-row"><div class="s-title">${esc(t('nt.tpl'))}</div>
        <textarea id="ntTplAlert" class="textarea mono" rows="2" data-notify-webhook="tplAlert">${esc(((n.webhook || {}).tplAlert) || '')}</textarea></div>
      <div class="settings-row"><div></div>
        <button class="btn ghost" data-action="tpl-preview">${t('nt.tplTest')}</button></div>
      <div class="settings-row"><div><div class="s-title">${esc(t('ntfy.title'))}</div><div class="s-sub">${esc(t('ntfy.sub'))}</div></div></div>
      <div class="settings-row"><div class="s-title">${esc(t('ntfy.url'))}</div>
        <input class="input mono" data-settings="notify.ntfy.url" value="${esc(((n.ntfy || {}).url) || 'https://ntfy.sh')}" style="width:220px" /></div>
      <div class="settings-row"><div class="s-title">${esc(t('ntfy.topic'))}</div>
        <input class="input mono" data-settings="notify.ntfy.topic" value="${esc(((n.ntfy || {}).topic) || '')}" style="width:180px" /></div>
      <div class="settings-row"><div class="s-title">${esc(t('ntfy.token'))}</div>
        <input class="input mono" type="password" data-settings="notify.ntfy.token" value="${esc(((n.ntfy || {}).token) || '')}" style="width:180px" /></div>
    </section>
    <section class="settings-section"><h4>${esc(t('obs.otlp'))}</h4>
      <div class="settings-row"><div class="s-sub">${esc(t('obs.otlpSub'))}</div></div>
      <div class="settings-row"><div><div class="s-title">${esc(t('obs.enabled'))}</div><div class="s-sub">${esc(t('obs.enabledSub'))}</div></div>
        <label class="switch"><input type="checkbox" data-settings="observability.otlp.enabled" ${otOn ? 'checked' : ''} /><span></span></label></div>
      <div class="settings-row"><div class="s-title">${esc(t('obs.otlp'))}</div>
        <input class="input mono" data-settings="observability.otlp.url" value="${esc(ot.url || '')}" placeholder="http://collector:4318" style="width:240px" /></div>
      <div class="settings-row"><div class="s-title">${esc(t('obs.svcName'))}</div>
        <input class="input mono" data-settings="observability.otlp.service" value="${esc(ot.service || 'lsm')}" style="width:140px" /></div>
      <div class="settings-row"><div class="s-title">${esc(t('obs.logs'))}</div>
        <label class="switch"><input type="checkbox" data-settings="observability.otlp.logs" ${ot.logs !== false ? 'checked' : ''} /><span></span></label></div>
      <div class="settings-row"><div class="s-title">${esc(t('obs.metrics'))}</div>
        <label class="switch"><input type="checkbox" data-settings="observability.otlp.metrics" ${ot.metrics !== false ? 'checked' : ''} /><span></span></label></div>
      <div class="settings-row"><div class="s-title">${esc(t('obs.traces'))}</div>
        <label class="switch"><input type="checkbox" data-settings="observability.otlp.traces" ${ot.traces !== false ? 'checked' : ''} /><span></span></label></div>
    </section>
    <section class="settings-section"><h4>${esc(t('obs.siem'))}</h4>
      <div class="settings-row"><div class="s-sub">${esc(t('obs.siemSub'))}</div></div>
      <div class="settings-row"><div class="s-title">${esc(t('obs.enabled'))}</div>
        <label class="switch"><input type="checkbox" data-settings="observability.siem.enabled" ${si.enabled ? 'checked' : ''} /><span></span></label></div>
      <div class="settings-row"><div class="s-title">${esc(t('obs.siemMode'))}</div>
        <select class="select" data-settings="observability.siem.mode">
          <option value="syslog" ${si.mode !== 'otlp' ? 'selected' : ''}>syslog/UDP</option>
          <option value="otlp" ${si.mode === 'otlp' ? 'selected' : ''}>OTLP/HTTP JSON</option>
        </select></div>
      <div class="settings-row"><div class="s-title">${esc(t('obs.siemHost'))}</div>
        <input class="input mono" data-settings="observability.siem.host" value="${esc(si.host || '')}" placeholder="127.0.0.1" style="width:200px" /></div>
      <div class="settings-row"><div class="s-title">${esc(t('obs.siemPort'))}</div>
        <input class="input mono" data-settings="observability.siem.port" value="${esc(si.port ?? 514)}" style="width:110px" /></div>
      <div class="settings-row"><div class="s-title">${esc(t('obs.siemUrl'))}</div>
        <input class="input mono" data-settings="observability.siem.url" value="${esc(si.url || '')}" placeholder="http://collector:4318/v1/logs" style="width:260px" /></div>
      <div class="settings-row"><div class="s-title">${esc(t('obs.siemMin'))}</div>
        <select class="select" data-settings="observability.siem.minSeverity">
          ${['debug', 'info', 'notice', 'warning', 'err', 'crit'].map(x => `<option value="${x}" ${(si.minSeverity || 'info') === x ? 'selected' : ''}>${x}</option>`).join('')}
        </select></div>
      <div class="settings-row"><div class="s-title">${esc(t('obs.svcName'))}</div>
        <input class="input mono" data-settings="observability.siem.service" value="${esc(si.service || 'lsm')}" style="width:140px" /></div>
    </section>
    <section class="settings-section"><h4>${esc(t('fed.title'))}</h4>
      <div class="settings-row"><div class="s-sub">${esc(t('fed.sub'))}</div></div>
      <div class="settings-row"><div class="s-title">${esc(t('fed.name'))}</div>
        <input class="input" data-settings="federation.name" value="${esc((s.federation || {}).name || '')}" style="width:180px" /></div>
      <div class="settings-row"><div class="s-title">${esc(t('fed.secret'))}</div><div class="s-sub">${esc(t('fed.secretSub'))}</div>
        <input class="input mono" type="password" data-settings="federation.secret" value="${esc((s.federation || {}).secret || '')}" style="width:200px" /></div>
      <div class="settings-row"><div class="s-title">${esc(t('fed.domainSub'))}</div>
        <input class="input mono" data-settings="federation.domain" value="${esc((s.federation || {}).domain || '')}" placeholder="default" style="width:180px" /></div>
      <div class="settings-row"><div><div class="s-title">${esc(t('fed.hub'))}</div><div class="s-sub">${esc(t('fed.hubSub'))}</div></div>
        <label class="switch"><input type="checkbox" data-settings="federation.hub" ${(s.federation || {}).hub ? 'checked' : ''} /><span></span></label></div>
      <div class="settings-row"><div><div class="s-title">${esc(t('fed.guard'))}</div><div class="s-sub">${esc(t('fed.guardSub'))}</div></div></div>
      <div class="settings-row"><div><div class="s-sub">${esc(t('fed.opsSub'))}</div></div>
        <label class="switch"><input type="checkbox" data-settings="lan.ops" ${(s.lan || {}).ops ? 'checked' : ''} /><span></span></label></div>
      ${((s.federation || {}).manual || []).map(m => `
        <div class="settings-row"><div><div class="s-title">${esc(m.name || m.url)}</div><div class="s-sub mono">${esc(m.url)}</div></div>
          <button class="btn danger-ghost" data-action="fed-remove" data-url="${esc(m.url)}">${t('common.delete')}</button></div>`).join('') || `<div class="settings-row"><div class="s-sub">${esc(t('fed.noneHint'))}</div></div>`}
      <div class="settings-row"><div><div class="s-sub">${esc(t('fed.discoverHint'))}</div></div>
        <button class="btn ghost" data-action="fed-add">＋ ${t('fed.add')}</button></div>
    </section>
    <section class="settings-section"><h4>${esc(t('mg.title'))}</h4>
      <div class="settings-row"><div><div class="s-sub">${esc(t('mg.sub'))}</div></div>
        <button class="btn ghost" data-action="mg-scan">📦 ${t('mg.open')}</button></div>
    </section>
    ${(state.syncQueue || []).length ? `<section class="settings-section"><h4>${esc(t('sq.title'))}</h4>
      ${state.syncQueue.map(q => `<div class="settings-row"><div class="s-sub mono">${esc(q.target)} · ${new Date(q.ts).toLocaleString()} · ${esc(q.error)}</div></div>`).join('')}
      <div class="settings-row"><div></div><button class="btn ghost" data-action="sync-retry">⟳ ${t('sq.retry')}</button></div>
    </section>` : ''}
    <section class="settings-section"><h4>${esc(t('st.data'))}</h4>
      <div class="settings-row"><div><div class="s-title">${esc(t('st.backup'))}</div><div class="s-sub">${esc(t('st.backupSub'))}</div></div>
        <div class="btn-group">
          <button class="btn ghost" data-action="export-data">${t('st.export')}</button>
          <button class="btn ghost" data-action="import-data">${t('st.import')}</button>
        </div></div>
      <div class="settings-row"><div><div class="s-title">${esc(t('st.dataDir'))}</div><div class="s-sub mono">${esc(st.userDataPath || '')}</div></div>
        <button class="btn ghost" data-action="open-userdata">${t('st.openDir')}</button></div>
    </section>
    <section class="settings-section"><h4>${esc(t('cr.title'))}</h4>
      <div class="settings-row"><div><div class="s-title">${esc(t('cr.title'))}</div><div class="s-sub">${esc(t('cr.sub'))}</div></div>
        <button class="btn ghost" data-action="open-crashes">${t('cr.open')}</button></div>
      <div class="settings-row"><div class="s-title">${esc(t('cr.upload'))}</div>
        <input class="input mono" data-settings="crash.endpoint" value="${esc(cr.endpoint || '')}" placeholder="http://your-host:9090/crash" style="width:300px" /></div>
      <div class="settings-row"><div><div class="s-sub">${esc(t('cr.hint'))}</div></div>
        <label class="switch"><input type="checkbox" data-settings="crash.enabled" ${cr.enabled ? 'checked' : ''} /><span></span></label></div>
    </section>
    <section class="settings-section"><h4>${esc(t('st.update'))}</h4>
      <div class="settings-row"><div><div class="s-title">${esc(t('st.checkUpdate'))}</div><div class="s-sub">${esc(t('st.version'))} v${esc(st.version || '')}</div></div>
        <button class="btn ghost" data-action="check-update">${t('st.checkUpdate')}</button></div>
      <div class="settings-row"><div><div class="s-title">${esc(t('st.upBtn'))}</div><div class="s-sub">${esc(t('st.ghToken'))}</div></div></div>
      <div class="settings-row">
        <input class="input mono" type="password" data-settings="update.ghToken" value="${esc(((s.update || {}).ghToken) || '')}" placeholder="ghp_xxx / github_pat_xxx" style="width:260px" />
        <button class="btn ghost" data-action="gh-check">${t('st.upBtn')}</button>
        <button class="btn ghost" data-action="gh-download" disabled>${t('st.upGet')}</button></div>
      <div class="settings-row"><div id="ghUpdateBox" class="s-sub"></div></div>
    </section>
    <section class="settings-section"><h4>${esc(t('st.about'))}</h4>
      <div class="settings-row"><div><div class="s-title">OpsDeck v${esc(st.version || '')}</div>
      <div class="s-sub">${esc(t('st.aboutSub'))}</div></div></div>
    </section>
  </div>`;
}
