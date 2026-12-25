/** Tauri 运行时桥接：window.__TAURI__ 存在时接管 window.api，渲染层 src/ 零改动复用。
 *  [N76] 与 preload.js 120 个 API 方法 / 15 个事件一一对应（全部 invoke 真实 Rust 命令、listen 真实事件）。 */
(() => {
  if (!window.__TAURI__) return;
  const { invoke } = window.__TAURI__.core;
  const { listen } = window.__TAURI__.event;
  /* Electron 的事件卸载函数是同步返回的；Tauri listen 为 Promise，这里保持同步句柄语义（卸载前完成则立即注销） */
  const ev = (name) => (cb) => {
    let unlisten = null;
    let disposed = false;
    listen(name, (e) => cb(e.payload)).then((u) => {
      if (disposed) { try { u(); } catch {} } else { unlisten = u; }
    }).catch(() => {});
    return () => {
      disposed = true;
      if (unlisten) { try { unlisten(); } catch {} unlisten = null; }
    };
  };
  const nz = (v, d = null) => (v === undefined || v === null ? d : v);
  const pathOfFile = new WeakMap();      // [N78] Tauri 原生拖拽文件对象 → 绝对路径
  window.api = {
    getPathForFile: (file) => (file && pathOfFile.get(file)) || null,
    getI18n: () => invoke('i18n_get'),
    getData: () => invoke('data_get'),
    saveService: (svc) => invoke('service_save', { svc }),
    deleteService: (id) => invoke('service_delete', { id }),
    setArchived: (id, archived) => invoke('service_archive', { id, archived }),
    saveSettings: (patch) => invoke('settings_save', { patch }),
    saveTerminal: (tm) => invoke('terminal_save', { terminal: tm }),
    deleteTerminal: (id) => invoke('terminal_delete', { id }),
    testTerminal: (id) => invoke('terminal_test', { id }),
    scanTerminals: () => invoke('terminals_scan'),
    launchService: (serviceId, mode, terminalId, withDeps) => invoke('service_launch', {
      serviceId, mode: nz(mode), terminalId: nz(terminalId), withDeps: nz(withDeps) }),
    stopService: (serviceId) => invoke('service_stop', { serviceId }),
    stopCascade: (serviceId) => invoke('service_stop_cascade', { serviceId }),
    getLogs: (serviceId) => invoke('service_get_logs', { serviceId }),
    clearLogs: (serviceId) => invoke('service_clear_logs', { serviceId }),
    loadLogHistory: (serviceId) => invoke('logs_history', { serviceId }),
    saveLogFile: (serviceId, text) => invoke('logs_save_file', { serviceId, text }),
    logsSearch: (p) => invoke('logs_search', { p }),
    ptyWrite: (serviceId, data) => invoke('pty_write', { serviceId, data }),
    ptyResize: (serviceId, cols, rows) => invoke('pty_resize', { serviceId, cols, rows }),
    dockerAction: (serviceId, action) => invoke('docker_action', { serviceId, action }),
    historyGet: (serviceId) => invoke('history_get', { serviceId }),
    metricsHistory: () => invoke('metrics_history'),
    saveProfile: (p) => invoke('profile_save', { profile: p }),
    deleteProfile: (id) => invoke('profile_delete', { id }),
    applyProfile: (id, stopOthers) => invoke('profile_apply', { id, stopOthers: nz(stopOthers) }),
    saveWorkspace: (w) => invoke('workspace_save', { workspace: w }),
    deleteWorkspace: (id) => invoke('workspace_delete', { id }),
    newWindow: (wsId) => invoke('workspace_new_window', { wsId: nz(wsId) }),
    vaultSetup: (password) => invoke('vault_setup', { password }),
    vaultUnlock: (password) => invoke('vault_unlock', { password }),
    vaultLock: () => invoke('vault_lock'),
    vaultSetSecret: (name, value) => invoke('vault_set_secret', { name, value }),
    vaultDeleteSecret: (name) => invoke('vault_delete_secret', { name }),
    vaultMigrateCredentials: () => invoke('vault_migrate_credentials'),
    syncPush: () => invoke('sync_push'),
    syncPull: () => invoke('sync_pull'),
    configPreview: () => invoke('config_preview'),
    configApplySet: (p) => invoke('config_apply_set', { p }),
    configRollback: () => invoke('config_rollback'),
    configPush: (pr) => invoke('config_push', { pr: !!pr }),
    configPrList: () => invoke('config_pr_list'),
    pluginsRescan: () => invoke('plugins_rescan'),
    openPluginsDir: () => invoke('open_plugins_dir'),
    notifyTest: () => invoke('notify_test'),
    selectDirectory: () => invoke('select_directory'),
    pickExecutable: () => invoke('pick_executable'),
    pickIcon: () => invoke('pick_icon'),
    analyzeDir: (p) => invoke('analyze_dir', { dirPath: p }),
    openPath: (p) => invoke('open_path', { p }),
    openUrl: (u) => invoke('open_url', { u }),
    openUserData: () => invoke('open_user_data'),
    openCrashes: () => invoke('open_crashes'),
    exportData: () => invoke('export_data'),
    importData: () => invoke('import_data'),
    analysisGet: (serviceId) => invoke('analysis_get', { serviceId }),
    analysisLlm: (serviceId, message) => invoke('analysis_llm', { serviceId, message: nz(message) }),
    analysisLlmReset: (serviceId) => invoke('analysis_llm_reset', { serviceId }),
    selfcheck: () => invoke('selfcheck'),
    examplesCreate: (dir) => invoke('examples_create', { p: dir }),
    alertsHistory: () => invoke('alerts_history'),
    alertsHistoryClear: () => invoke('alerts_history_clear'),
    alertsMute: (id, ms) => invoke('alerts_mute', { p: { id, ms } }),
    auditGet: () => invoke('audit_get'),
    auditClear: () => invoke('audit_clear'),
    apiRegen: () => invoke('api_regen'),
    pluginsInstall: (url, consent) => invoke('plugins_install', { url, consent: !!consent }),
    pluginsInstallFromLock: (p) => invoke('plugins_install_from_lock', { p }),
    lanQr: () => invoke('lan_qr'),
    lanRegen: () => invoke('lan_regen'),
    lanGenerateRecoveryCodes: () => invoke('lan_generate_recovery_codes'),
    lanBioCreds: (p) => invoke('lan_bio_creds', { p }),
    lanSetPin: (pin) => invoke('lan_set_pin', { pin: nz(pin, '') }),
    checkUpdate: () => invoke('check_update'),
    ghCheckUpdate: () => invoke('update_gh_check'),
    ghDownloadUpdate: () => invoke('update_gh_download'),
    installUpdate: () => invoke('install_update'),
    alertsParse: (src) => invoke('alerts_parse', { src }),
    sloGet: () => invoke('slo_get'),
    cfgsvcTest: () => invoke('cfgsvc_test'),
    cfgsvcPreview: () => invoke('cfgsvc_preview'),
    cfgsvcPush: () => invoke('cfgsvc_push'),
    cfgsvcPropose: (p) => invoke('cfgsvc_propose', { p }),
    cfgsvcProposals: () => invoke('cfgsvc_proposals'),
    cfgsvcDecide: (p) => invoke('cfgsvc_decide', { p }),
    cfgsvcHistory: () => invoke('cfgsvc_history'),
    cfgsvcPullAt: (ts) => invoke('cfgsvc_pull_at', { ts: nz(ts) }),
    cfgsvcProposalDetail: (id) => invoke('cfgsvc_proposal_detail', { p: { id } }),
    cfgsvcComment: (p) => invoke('cfgsvc_comment', { p }),
    cfgsvcCommentEdit: (p) => invoke('cfgsvc_comment_edit', { p }),
    cfgsvcCommentDelete: (p) => invoke('cfgsvc_comment_delete', { p }),
    fedPeers: () => invoke('fed_peers'),
    fedAdd: (p) => invoke('fed_add', { p }),
    fedRemove: (url) => invoke('fed_remove', { url }),
    fedRefresh: () => invoke('fed_refresh'),
    fedOverview: () => invoke('fed_overview'),
    fedProfileSnapshot: () => invoke('fed_profile_snapshot'),
    fedApplyProfile: (p) => invoke('fed_apply_profile', { p }),
    fedDeleteProfile: (id) => invoke('fed_delete_profile', { id }),
    fedGuardCheck: (name) => invoke('fed_guard_check', { name }),
    ftsFedSearch: (p) => invoke('fts_fed_search', { p }),
    marketList: () => invoke('market_list'),
    marketCheck: () => invoke('market_check'),
    marketMirrorCheck: () => invoke('market_mirror_check'),
    marketQuarantine: (p) => invoke('market_quarantine', { p }),
    marketVerifyChain: () => invoke('market_verify_chain'),
    marketOwnersSave: (p) => invoke('market_owners_save', { p }),
    marketSetWitness: () => Promise.resolve(null),   // 见证 URL 走 settings.market.witness（settings:save 通用路径）
    systemSaveFile: (p) => invoke('system_save_file', { p }),
    agentDecide: (p) => invoke('agent_decide', { p }),
    agentProposals: () => invoke('agent_proposals'),
    agentRollback: (p) => invoke('agent_rollback', { p }),
    agentRestoreLogs: (serviceId) => invoke('agent_restore_logs', { p: { serviceId } }),
    syncRetryNow: () => invoke('sync_retry_now'),
    syncQueueStatus: () => invoke('sync_queue_status'),
    migrateScan: (p) => invoke('migrate_scan', { p }),
    migrateImport: (p) => invoke('migrate_import', { p }),
    e2eSeed: (p) => invoke('e2e_seed', { p }),
    e2eSeedProposals: (p) => invoke('e2e_seed_proposals', { p }),
    e2eBenchLogs: (p) => invoke('e2e_bench_logs', { p }),
    calMonth: (p) => invoke('cal_month', { p }),
    quorumReview: () => invoke('quorum_review'),
    /* ---- 事件订阅（15 个 preload 事件，全部真实 listen） ---- */
    onCredEvents: ev('cred:events'),
    onLogsInvalidated: ev('logs:invalidated'),
    onLogBatch: ev('service:logBatch'),
    onStatus: ev('service:status'),
    onUrl: ev('service:url'),
    onHealth: ev('service:health'),
    onMetrics: ev('service:metrics'),
    onPtyData: ev('pty:data'),
    onUpdate: ev('update:status'),
    onFtsStatus: ev('fts:status'),
    onLlmChunk: ev('llm:chunk'),
    onFedPeers: ev('fed:peers'),
    onFedResult: ev('fed:result'),
    onSyncQueue: ev('sync:queue'),
    onAgentProposals: ev('agent:proposals'),
    /* 兼容旧 Tauri 桥接额外暴露（preload 无此方法，用于原始日志流） */
    onLog: ev('service:log'),
  };
  /* [v6] 资产协议 + 新命令 */
  try { window.__lsmFileUrl = (p) => window.__TAURI__.core.convertFileSrc(p); } catch {}
  /* [N78] Tauri 原生拖拽桥接（dragDropEnabled 默认 true 时 DOM drop 不触发）：把 tauri://drag-*
     转为 DOM dragenter/dragover/drop/dragleave，注入含 Files 的伪 DataTransfer；文件对象经
     WeakMap 映射真实绝对路径，既有 UI 零改动复用，getPathForFile 不再恒 null。无新增依赖。 */
  try {
    const webview = window.__TAURI__.webview;
    const wv = webview && typeof webview.getCurrentWebview === 'function' ? webview.getCurrentWebview() : null;
    if (wv && typeof wv.onDragDropEvent === 'function') {
      const baseName = (p) => {
        const s = String(p == null ? '' : p);
        const parts = s.split(/[\\/]/).filter(Boolean);
        return parts.length ? parts[parts.length - 1] : s;
      };
      const mkFiles = (paths) => (Array.isArray(paths) ? paths : []).map((p) => {
        const name = baseName(p);
        let f;
        try { f = new File([], name); } catch (_) { f = { name: name, size: 0, type: '' }; }
        pathOfFile.set(f, String(p));
        return f;
      });
      const mkTransfer = (files) => ({
        types: ['Files'],
        files: files,
        items: files.map((f) => ({ kind: 'file', type: f.type || '', getAsFile: () => f })),
        getData: () => '',
        setData: () => {},
        effectAllowed: 'all',
        dropEffect: 'copy',
      });
      const point = (pos) => {
        const doc = window.document || null;
        const dpr = window.devicePixelRatio || 1;
        const x = pos && typeof pos.x === 'number' ? pos.x / dpr : 0;
        const y = pos && typeof pos.y === 'number' ? pos.y / dpr : 0;
        let el = null;
        try { if (doc && typeof doc.elementFromPoint === 'function') el = doc.elementFromPoint(x, y); } catch (_) {}
        return el || (doc && (doc.body || doc.documentElement)) || null;
      };
      const fire = (type, pos, files) => {
        const el = point(pos);
        if (!el || typeof el.dispatchEvent !== 'function') return null;
        let ev;
        try { ev = new Event(type, { bubbles: true, cancelable: true }); }
        catch (_) { ev = { type: type, bubbles: true, cancelable: true, defaultPrevented: false }; }
        try {
          Object.defineProperty(ev, 'dataTransfer', { value: mkTransfer(files), configurable: true });
          const dpr = window.devicePixelRatio || 1;
          const x = pos && typeof pos.x === 'number' ? pos.x / dpr : 0;
          const y = pos && typeof pos.y === 'number' ? pos.y / dpr : 0;
          Object.defineProperty(ev, 'clientX', { value: x, configurable: true });
          Object.defineProperty(ev, 'clientY', { value: y, configurable: true });
        } catch (_) {}
        el.dispatchEvent(ev);
        return el;
      };
      let active = [];
      let lastEl = null;
      Promise.resolve(wv.onDragDropEvent((event) => {
        const p = event && event.payload ? event.payload : event;
        if (!p || !p.type) return;
        const pos = p.position || null;
        if (p.type === 'enter') {
          active = mkFiles(p.paths);
          lastEl = fire('dragenter', pos, active) || lastEl;
        } else if (p.type === 'over') {
          if (!active.length) active = mkFiles(p.paths);
          lastEl = fire('dragover', pos, active) || lastEl;
        } else if (p.type === 'drop') {
          const files = mkFiles(p.paths);
          fire('drop', pos, files);
          if (lastEl) fire('dragleave', pos, files);
          lastEl = null;
          active = [];
        } else if (p.type === 'leave') {
          fire('dragleave', pos, active);
          lastEl = null;
          active = [];
        }
      })).catch(() => {});
    }
  } catch (_) {}
})();
