#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]
mod core;
mod runtime;
mod commands;
mod fed;
#[allow(dead_code)] mod gossip;
#[allow(dead_code)] mod agent_lib;
#[allow(dead_code)] mod ini;
#[allow(dead_code)] mod merge_lib;
#[allow(dead_code)] mod rbac;
mod sse;
mod market;
mod util;
mod qr;
mod alerts;
mod config;
mod extra;
mod fts;
mod lan;
mod p256;
mod otlp;
mod crash;
use std::sync::Mutex;
use tauri::menu::{Menu, MenuItem};
use tauri::tray::TrayIconBuilder;
use tauri::Manager;
pub struct AppState {
    pub db: Mutex<core::Db>,
    pub save: core::SaveQueue,
    pub running: Mutex<runtime::RunningMap>,
    pub health: Mutex<std::collections::HashMap<String, String>>,
    pub last_metrics: Mutex<std::collections::HashMap<String, serde_json::Value>>,
    pub history: Mutex<std::collections::HashMap<String, Vec<serde_json::Value>>>,
    pub vault: Mutex<core::Vault>,
    pub fed: fed::FedState,
    pub health_history: Mutex<std::collections::HashMap<String, Vec<(i64, String)>>>,
    pub market_quarantine: Mutex<std::collections::HashMap<String, i64>>,
    pub fed_results: Mutex<Vec<serde_json::Value>>,
    pub fts: Mutex<fts::FtsState>,
    pub urls: Mutex<std::collections::HashMap<String, Vec<String>>>,
    pub lan_state: Mutex<lan::LanState>,
    pub lan_srv: Mutex<Option<runtime::ServerSlot>>,
    pub api_srv: Mutex<Option<runtime::ServerSlot>>,
    pub metrics_srv: Mutex<Option<runtime::ServerSlot>>,
    /* [N80] 手动停止令牌（对齐 Electron rec.manual：手动停止后非零退出不触发自动重启/崩溃告警） */
    pub manual_tokens: Mutex<std::collections::HashSet<u64>>,
    /* [N80] 告警求值状态：alertId -> (active, lastFire)（对齐 alert-service alertState） */
    pub alert_state: Mutex<std::collections::HashMap<String, (bool, i64)>>,
    /* [N80] 指标采样差分状态（对齐 metrics-service metrics.prev/lastTs） */
    pub metrics_prev: Mutex<std::collections::HashMap<String, f64>>,
    pub metrics_last_ts: Mutex<i64>,
    /* [N80] 自动重启计数（按服务，60s 稳定清零；替代跨服务串扰的全局静态计数） */
    pub auto_restart_counts: Mutex<std::collections::HashMap<String, u32>>,
    /* [N81] 健康探针代次（按服务；停止/重启/退出后旧异步 tick 代次不符即放弃，对齐 Electron healthGen） */
    pub health_gen: Mutex<std::collections::HashMap<String, u64>>,
    /* [N82] 错误聚类缓存（对齐 Electron log-service errClusters/ensureClusters/clusterFeed/persistClusters） */
    pub clusters: Mutex<fts::ClusterState>,
    /* [N83] OTLP 日志导出环形缓冲（对齐 Electron rest-service otlpBuf，最多 200 条） */
    pub otlp_buf: Mutex<Vec<serde_json::Value>>,
    /* [N90] 焦点窗与窗口创建顺序（对齐 Electron shell-service focusWindow / windows Set） */
    pub focus_window: Mutex<Option<String>>,
    pub window_order: Mutex<Vec<String>>,
    /* [N91] 退出中标记（对齐 Electron lifecycle isQuitting：退出阶段关闭窗口不再按 minimizeToTray 拦截隐藏） */
    pub quitting: std::sync::atomic::AtomicBool,
    /* [N92] 最后窗口刚销毁的一次性标记（区分关闭最后窗口保留进程与之后的无窗口系统 Quit） */
    pub last_window_closed: std::sync::atomic::AtomicBool,
    /* [N97] before-quit 两段式退出：落盘已启动/已完成标记（对齐 Electron getQuitting + quitFlushed 防重入） */
    pub exit_started: std::sync::atomic::AtomicBool,
    pub exit_flushed: std::sync::atomic::AtomicBool,
}
impl AppState {
    /* N22：持锁分配写序号并克隆快照 → 释放 st.db 锁 → 锁外按序号串行原子落盘（旧快照不覆盖新数据） */
    pub fn persist_db(&self, db: std::sync::MutexGuard<'_, core::Db>, dir: &std::path::Path) {
        let seq = self.save.next_seq();
        let root = db.root.clone();
        drop(db);
        self.save.persist(seq, dir, &root);
    }
}
/* [N81] 托盘菜单按 settings.language 本地化（对齐 Electron shell-service rebuildTray + settings_save 语言变更重建） */
fn build_tray_menu(app: &tauri::AppHandle) -> tauri::Result<Menu<tauri::Wry>> {
    let show = MenuItem::with_id(app, "show", crate::util::i18n_t(app, "tray.show", &[]), true, None::<&str>)?;
    let start = MenuItem::with_id(app, "start", crate::util::i18n_t(app, "tray.startAll", &[]), true, None::<&str>)?;
    let stop = MenuItem::with_id(app, "stop", crate::util::i18n_t(app, "tray.stopAll", &[]), true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", crate::util::i18n_t(app, "tray.quit", &[]), true, None::<&str>)?;
    /* [N91] 对齐 Electron rebuildTray 模板分隔符：show ─ start/stop ─ quit */
    let sep1 = tauri::menu::PredefinedMenuItem::separator(app)?;
    let sep2 = tauri::menu::PredefinedMenuItem::separator(app)?;
    Menu::with_items(app, &[&show, &sep1, &start, &stop, &sep2, &quit])
}
pub fn rebuild_tray(app: &tauri::AppHandle) {
    let Some(tray) = app.tray_by_id("main") else { return; };
    if let Ok(menu) = build_tray_menu(app) { let _ = tray.set_menu(Some(menu)); }
    let title = crate::util::i18n_t(app, "app.title", &[]);
    let _ = tray.set_tooltip(Some(title));
}
/* [N84/N90/N93] 对齐 Electron shell-service toggleMainWindow：无窗口时 createWindow('')；任一窗口可见且聚焦则全部隐藏，
   否则全部显示并聚焦 getFocusWindow()（失效则回退创建序最后窗口），不再固定聚焦 main/随机 HashMap 顺序；托盘/热键共用 */
pub(crate) fn toggle_main_window(app: &tauri::AppHandle) {
    let wins: Vec<_> = app.webview_windows().into_values().collect();
    if wins.is_empty() {
        if let Err(e) = crate::runtime::create_main_window(app) { eprintln!("[tauri] 重建主窗口失败: {}", e); }
        return;
    }
    let focused_visible = wins.iter().any(|w| w.is_visible().unwrap_or(false) && w.is_focused().unwrap_or(false));
    if focused_visible {
        for w in &wins { let _ = w.hide(); }
    } else {
        for w in &wins { let _ = w.show(); }
        if let Some(w) = crate::runtime::pick_focus_window(app).or_else(|| app.get_webview_window("main")).or_else(|| wins.last().cloned()) {
            let _ = w.set_focus();
        }
    }
}
fn main() {
    let builder = tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _a, _c| {
            /* [N86] 对齐 Electron second-instance：所有隐藏窗口显示、全部窗口聚焦（原仅 main） */
            for w in app.webview_windows().into_values() {
                if !w.is_visible().unwrap_or(false) { let _ = w.show(); }
                let _ = w.set_focus();
            }
        }))
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_global_shortcut::Builder::new()
            .with_handler(|app, shortcut, event| {
                if event.state() == tauri_plugin_global_shortcut::ShortcutState::Pressed {
                    commands::handle_hotkey(app, shortcut);
                }
            }).build())
        .plugin(tauri_plugin_autostart::init(tauri_plugin_autostart::MacosLauncher::LaunchAgent, None))
        .plugin(tauri_plugin_updater::Builder::new().build())
        .setup(|app| {
            let dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
            let _ = std::fs::create_dir_all(&dir);
            /* [N85] 对齐 Electron migrateLegacyUserData + initStorage 首部 5 目录创建（Linux appData 为 appConfig 父目录） */
            let legacy_root = if cfg!(target_os = "linux") {
                app.path().app_config_dir().ok().and_then(|p| p.parent().map(|x| x.to_path_buf()))
            } else {
                dir.parent().map(|p| p.to_path_buf())
            };
            if let Some(root) = legacy_root { core::migrate_legacy_user_data(&dir, &root); }
            for sub in ["icons", "logs", "crash-reports", "plugins", "analysis"] {
                let _ = std::fs::create_dir_all(dir.join(sub));
            }
            let (db, notice) = core::Db::load_with_notice(&dir);
            let vault = core::Vault::load(&dir);
            app.manage(AppState {
                db: Mutex::new(db),
                save: core::SaveQueue::new(),
                running: Mutex::new(runtime::RunningMap::new()),
                health: Mutex::new(Default::default()),
                last_metrics: Mutex::new(Default::default()),
                history: Mutex::new(Default::default()),
                vault: Mutex::new(vault),
                fed: fed::FedState { leases: Mutex::new(Default::default()), peers: Mutex::new(Default::default()), seen_alerts: Mutex::new(Default::default()) },
                health_history: Mutex::new(Default::default()),
                market_quarantine: Mutex::new(Default::default()),
                fed_results: Mutex::new(Default::default()),
                fts: Mutex::new(Default::default()),
                urls: Mutex::new(Default::default()),
                lan_state: Mutex::new(Default::default()),
                lan_srv: Mutex::new(None),
                api_srv: Mutex::new(None),
                metrics_srv: Mutex::new(None),
                manual_tokens: Mutex::new(Default::default()),
                alert_state: Mutex::new(Default::default()),
                metrics_prev: Mutex::new(Default::default()),
                metrics_last_ts: Mutex::new(0),
                auto_restart_counts: Mutex::new(Default::default()),
                health_gen: Mutex::new(Default::default()),
                clusters: Mutex::new(Default::default()),
                otlp_buf: Mutex::new(Vec::new()),
                focus_window: Mutex::new(None),
                window_order: Mutex::new(Vec::new()),
                quitting: std::sync::atomic::AtomicBool::new(false),
                last_window_closed: std::sync::atomic::AtomicBool::new(false),
                exit_started: std::sync::atomic::AtomicBool::new(false),
                exit_flushed: std::sync::atomic::AtomicBool::new(false),
            });
            app.manage(Mutex::new(dir));
            if let Some(n) = notice {
                /* [N88] 对齐 Electron initStorage 版本过高 dialog.showErrorBox：标题/文案/备份文件名一致（异步展示，不阻塞主线程） */
                use tauri_plugin_dialog::{DialogExt, MessageDialogKind};
                app.dialog().message(n.message()).title(n.title()).kind(MessageDialogKind::Error).show(|_| {});
            }
            lan::normalize_bio_creds(app.handle());
            runtime::start_metrics_loop(app.handle().clone());
            runtime::restart_metrics(app.handle());
            lan::restart(app.handle());
            runtime::restart_api(app.handle());
            market::start_market_watch(app.handle().clone());
            fts::start_index(app.handle());
            {
                /* [N82] 对齐 Electron lifecycle-service `setInterval(persistClusters, 10000)` */
                let h = app.handle().clone();
                std::thread::spawn(move || loop {
                    std::thread::sleep(std::time::Duration::from_secs(10));
                    fts::persist_clusters(&h);
                });
            }
            {
                /* [N83] 对齐 Electron lifecycle-service `setInterval(otlpFlush, 15000)` */
                let h = app.handle().clone();
                std::thread::spawn(move || loop {
                    std::thread::sleep(std::time::Duration::from_secs(15));
                    otlp::otlp_flush(&h);
                });
            }
            {
                /* [N83] 对齐 Electron lifecycle-service `uncaughtException` → writeCrash（保留原 hook 输出） */
                let h = app.handle().clone();
                let prev = std::panic::take_hook();
                std::panic::set_hook(Box::new(move |info| {
                    let msg = if let Some(s) = info.payload().downcast_ref::<&str>() { (*s).to_string() }
                        else if let Some(s) = info.payload().downcast_ref::<String>() { s.clone() }
                        else { "panic".to_string() };
                    let stack = info.location().map(|l| format!("{}:{}:{}", l.file(), l.line(), l.column())).unwrap_or_default();
                    let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                        crash::write_crash(&h, "uncaughtException", serde_json::json!({"message": msg, "stack": stack}));
                    }));
                    prev(info);
                }));
            }
            {
                /* [N84] 对齐 Electron lifecycle `setTimeoutFn(() => restoreLastRunning(), 1500)` */
                let h = app.handle().clone();
                std::thread::spawn(move || {
                    std::thread::sleep(std::time::Duration::from_millis(1500));
                    runtime::restore_last_running(&h);
                });
            }
            fed::start_fed(app.handle().clone());
            // 托盘（[N81] 标签随 language 本地化；语言变更由 settings_save 调 rebuild_tray 重建）
            let menu = build_tray_menu(app.handle())?;
            TrayIconBuilder::with_id("main")
                /* [N91] 对齐 Electron makePngIcon(16,[91,140,255]) 托盘图标；非 macOS 仅右键弹菜单（左键 toggleMainWindow） */
                .icon(runtime::tray_icon())
                .show_menu_on_left_click(!cfg!(target_os = "macos"))
                .tooltip(crate::util::i18n_t(app.handle(), "app.title", &[]))
                .menu(&menu)
                .on_menu_event(|app, ev| match ev.id().as_ref() {
                    /* [N86] 对齐 Electron rebuildTray：tray.show 与左键同为 toggleMainWindow（原仅 show main） */
                    "show" => toggle_main_window(app),
                    "start" => { runtime::start_all(app.clone()); }
                    "stop" => { runtime::stop_all(app.clone()); }
                    "quit" => { runtime::mark_quitting(app); app.exit(0); }
                    _ => {}
                })
                .on_tray_icon_event(|tray, event| {
                    use tauri::tray::{MouseButton, MouseButtonState, TrayIconEvent};
                    /* [N84] 对齐 Electron：仅非 darwin 绑定左键单击 toggleMainWindow */
                    if cfg!(target_os = "macos") { return; }
                    if let TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, .. } = event {
                        toggle_main_window(tray.app_handle());
                    }
                })
                .build(app)?;
            /* [N86/N87] 对齐 Electron createWindow：由统一 build_window 创建主窗（主窗不再由 tauri.conf.json 自动创建），
               含关闭到托盘、延迟显示、背景色、图标、应用源导航限制与 window.open 拒绝 */
            runtime::create_main_window(app.handle())?;
            let _ = commands::apply_hotkeys(app.handle());
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::i18n_get, commands::data_get, commands::service_save, commands::service_delete,
            commands::service_archive, commands::service_launch, commands::service_stop, commands::service_stop_cascade,
            commands::service_get_logs, commands::service_clear_logs, commands::logs_history, commands::logs_save_file,
            commands::pty_write, commands::pty_resize, commands::settings_save, commands::terminals_scan,
            commands::terminal_save, commands::terminal_delete, commands::terminal_test, commands::analyze_dir,
            commands::open_path, commands::open_url, commands::open_user_data, commands::open_crashes,
            commands::open_plugins_dir, commands::select_directory, commands::pick_executable, commands::pick_icon,
            commands::export_data, commands::import_data, commands::profile_save, commands::profile_delete,
            commands::profile_apply, commands::workspace_save, commands::workspace_delete, commands::workspace_new_window,
            commands::vault_setup, commands::vault_unlock, commands::vault_lock, commands::vault_set_secret,
            commands::vault_delete_secret, commands::history_get, commands::metrics_history, commands::check_update,
            commands::install_update, commands::config_pull, commands::notify_test, commands::logs_search,
            commands::analysis_llm, commands::analysis_get, commands::alerts_history, commands::audit_get,
            commands::audit_clear, commands::sync_queue_status, commands::lan_set_pin, commands::analysis_llm_stream,
            extra::fed_peers, extra::fed_add, extra::fed_remove, extra::fed_refresh,
            extra::fed_overview, extra::fed_profile_snapshot, extra::fed_apply_profile, extra::fed_delete_profile,
            extra::fed_guard_check, extra::agent_decide, extra::agent_proposals, extra::agent_rollback,
            extra::agent_restore_logs, extra::lan_generate_recovery_codes, extra::lan_bio_creds, extra::update_gh_check,
            extra::update_gh_download, extra::system_save_file, extra::cal_month, extra::quorum_review,
            extra::vault_migrate_credentials, extra::e2e_seed, extra::e2e_seed_proposals, extra::e2e_bench_logs, extra::market_mirror_check,
            extra::market_quarantine, extra::market_owners_save, extra::plugins_install, extra::plugins_install_from_lock,
            extra::market_list, extra::market_check, extra::market_verify_chain, extra::alerts_parse,
            extra::alerts_mute, extra::alerts_history_clear, extra::slo_get, extra::selfcheck,
            extra::examples_create, extra::analysis_llm_reset, extra::api_regen, extra::sync_push,
            extra::sync_pull, extra::sync_retry_now, extra::docker_action, extra::plugins_rescan,
            extra::lan_qr, extra::lan_regen, extra::fts_fed_search, extra::migrate_scan,
            extra::migrate_import, extra::config_preview, extra::config_apply_set, extra::config_rollback,
            extra::config_pr_list, extra::config_push, extra::cfgsvc_test, extra::cfgsvc_preview,
            extra::cfgsvc_push, extra::cfgsvc_propose, extra::cfgsvc_proposals, extra::cfgsvc_decide,
            extra::cfgsvc_history, extra::cfgsvc_pull_at, extra::cfgsvc_proposal_detail, extra::cfgsvc_comment,
            extra::cfgsvc_comment_edit, extra::cfgsvc_comment_delete,
        ]);
    /* [N87] macOS 挂载 webview 进程终止钩子（渲染进程崩溃落盘 + 对话框重载/关闭）；其他平台 Tauri 无该回调，原样返回 */
    let res = runtime::attach_render_crash_hook(builder).build(tauri::generate_context!());
    match res {
        Ok(app) => app.run(|h, ev| match ev {
            /* [N86/N92/N97] 对齐 Electron window-all-closed 与 before-quit 两段式：
               仅 macOS 用户关闭最后窗口时保留进程；真实退出首次阻止退出并在后台完成落盘后请求退出，落盘中重复请求继续阻止，完成后放行 */
            tauri::RunEvent::ExitRequested { code, api, .. } => {
                use std::sync::atomic::Ordering;
                let action = {
                    let st = h.state::<AppState>();
                    let last = st.last_window_closed.swap(false, Ordering::SeqCst);
                    let quitting = st.quitting.load(Ordering::SeqCst);
                    let started = st.exit_started.load(Ordering::SeqCst);
                    let done = st.exit_flushed.load(Ordering::SeqCst);
                    let act = crate::runtime::exit_request_action(
                        std::env::consts::OS, code.is_some(), h.webview_windows().is_empty(),
                        quitting, last, started, done);
                    if act == crate::runtime::ExitAction::BeginFlush { st.exit_started.store(true, Ordering::SeqCst); }
                    act
                };
                match action {
                    crate::runtime::ExitAction::PreventLastWindow | crate::runtime::ExitAction::PreventFlushing => api.prevent_exit(),
                    crate::runtime::ExitAction::BeginFlush => {
                        crate::runtime::mark_quitting(h);
                        api.prevent_exit();
                        let h2 = h.clone();
                        std::thread::spawn(move || crate::runtime::run_exit_flush(&h2));
                    }
                    /* [N91] 非保留进程的退出：标记退出中，窗口关闭不再被 minimizeToTray 拦截隐藏 */
                    crate::runtime::ExitAction::AllowExit => crate::runtime::mark_quitting(h),
                }
            }
            /* [N86] 对齐 Electron macOS app.on('activate')：无窗口时重建主窗口 */
            #[cfg(target_os = "macos")]
            tauri::RunEvent::Reopen { .. } => {
                if h.webview_windows().is_empty() {
                    if let Err(e) = crate::runtime::create_main_window(h) { eprintln!("[tauri] 重建主窗口失败: {}", e); }
                }
            }
            tauri::RunEvent::Exit => {
                crate::runtime::mark_quitting(h);
                /* [N91] 对齐 Electron lifecycle will-quit：退出反注册全部全局热键 */
                {
                    use tauri_plugin_global_shortcut::GlobalShortcutExt;
                    let _ = h.global_shortcut().unregister_all();
                }
                /* [N92/N97] 对齐 Electron lifecycle before-quit 顺序：先持久化错误聚类，再落盘 lastRunning，最后停内嵌服务；
                   两段式退出路径已在 run_exit_flush 完成这些步骤，Exit 不重复写 lastRunning（否则停内嵌后的快照会丢失 embedded id） */
                let flushed = { h.state::<AppState>().exit_flushed.load(std::sync::atomic::Ordering::SeqCst) };
                if !flushed {
                    crate::fts::persist_clusters(h);
                    /* [N84] 对齐 Electron lifecycle before-quit：记录 lastRunning 落盘 + stopEmbeddedOnQuit 终止内嵌 */
                    crate::runtime::on_app_exit(h);
                }
            }
            _ => {}
        }),
        Err(e) => { eprintln!("[tauri] 应用运行失败: {}", e); std::process::exit(1); }
    }
}
