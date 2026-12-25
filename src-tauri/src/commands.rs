use crate::AppState;
use crate::core::{arr_mut_of, arr_of, MutexExt};
use serde_json::{json, Value};
use std::sync::Mutex;
use tauri::{AppHandle, Emitter, Manager};
use tauri_plugin_opener::OpenerExt;
fn data_dir(app: &AppHandle) -> std::path::PathBuf {
    app.state::<Mutex<std::path::PathBuf>>().lock_rec().clone()
}
pub(crate) fn i18n_path(app: &AppHandle) -> std::path::PathBuf {
    let p = data_dir(app).join("i18n-strings.json");
    if p.exists() { return p; }
    std::path::PathBuf::from("../src/js/i18n-strings.json")     // dev 回退
}
#[tauri::command]
pub fn i18n_get(app: AppHandle) -> Value {
    let dict: Value = std::fs::read_to_string(i18n_path(&app)).ok()
        .and_then(|s| serde_json::from_str(&s).ok()).unwrap_or(json!({}));
    /* 与 Electron 侧 resolvedLang 对齐：显式设置（zh-CN/en）优先；system 时按系统 locale（近似读环境变量），
       无 locale 信息则默认 zh-CN（原行为）。Tauri 无内置 app.getLocale API，不新增依赖 */
    let configured: Option<String> = {
        let st = app.state::<AppState>();
        let db = st.db.lock_rec();
        db.root["settings"]["language"].as_str().map(|s| s.to_string())
    };
    let env_locale = std::env::var("LC_ALL").ok().filter(|s| !s.is_empty())
        .or_else(|| std::env::var("LC_MESSAGES").ok().filter(|s| !s.is_empty()))
        .or_else(|| std::env::var("LANG").ok().filter(|s| !s.is_empty()));
    json!({ "dict": dict, "lang": resolve_lang(configured.as_deref(), env_locale.as_deref()) })
}
pub(crate) fn resolve_lang(configured: Option<&str>, env_locale: Option<&str>) -> &'static str {
    match configured.unwrap_or("system") {
        "system" => {
            let s = env_locale.unwrap_or("").to_ascii_lowercase();
            if s.is_empty() || s.starts_with("zh") { "zh-CN" } else { "en" }
        }
        "en" => "en",
        _ => "zh-CN",
    }
}
#[tauri::command]
pub fn data_get(app: AppHandle) -> Value {
    let st = app.state::<AppState>();
    let (running, health, services, archived, masked_settings, terminals, profiles, workspaces, templates, lan_https) = {
        let db = st.db.lock_rec();
        let mut running = serde_json::Map::new();
        for (id, r) in st.running.lock_rec().iter() {
            running.insert(id.clone(), json!({"mode": r.mode, "startedAt": r.started_at, "pid": r.pid, "terminalId": r.terminal_id, "pty": r.pty}));
        }
        let health: serde_json::Map<String, Value> = st.health.lock_rec().iter().map(|(k, v)| (k.clone(), json!(v))).collect();
        let services: Vec<Value> = arr_of(&db.root, "services").iter().filter(|s| !s["archived"].as_bool().unwrap_or(false)).cloned().collect();
        let archived: Vec<Value> = arr_of(&db.root, "services").iter().filter(|s| s["archived"].as_bool().unwrap_or(false)).cloned().collect();
        /* [N80] 对齐 Electron getDataPayload.maskSettings：非空 SECRET_MASK（原空串掩码），federation.manual 逐项掩码 */
        let masked_settings = crate::util::mask_settings(&db.root["settings"], crate::util::SECRET_MASK);
        /* [N80] templates = 内置 6 项 + 用户模板；lanHttpsFp 按 lan.https 与证书文件实时计算 */
        let mut templates = crate::util::builtin_templates();
        if let Some(extra) = db.root["templates"].as_array() { templates.extend(extra.iter().cloned()); }
        let lan_https = crate::util::as_truthy(&db.root["settings"]["lan"]["https"]);
        (running, health, services, archived, masked_settings, db.root["terminals"].clone(),
         db.root["profiles"].clone(), db.root["workspaces"].clone(), templates, lan_https)
    };
    /* [R3-A-09] vault 状态按真实 st.vault 返回（原硬编码 unlocked:false/names:[]，解锁后 UI 永不可见） */
    let vault_file_initialized = data_dir(&app).join("vault.lsm").exists();
    let (vault_unlocked, vault_names) = {
        let v = st.vault.lock_rec();
        let names = if v.key.is_some() {
            v.data["secrets"].as_object().map(|m| m.keys().map(|k| json!(k)).collect::<Vec<Value>>()).unwrap_or_default()
        } else { Vec::new() };
        (v.key.is_some(), names)
    };
    let urls: serde_json::Map<String, Value> = st.urls.lock_rec().iter()
        .map(|(k, v)| (k.clone(), json!(v))).collect();
    let lan_https_fp = if lan_https { crate::util::lan_https_fp(&app) } else { None };
    json!({ "services": services, "archived": archived, "terminals": terminals, "settings": masked_settings,
        "profiles": profiles, "workspaces": workspaces, "templates": templates,
        "plugins": crate::market::scan_plugins(&app), "platform": crate::util::platform_name(), "userDataPath": data_dir(&app).to_string_lossy(),
        "lanHttpsFp": lan_https_fp,
        "version": env!("CARGO_PKG_VERSION"), "ptyAvailable": true, "urls": urls, "health": health,
        "ftsReady": crate::fts::is_ready(&app), "ftsFatal": crate::fts::is_fatal(&app),
        "vault": {"initialized": vault_file_initialized, "unlocked": vault_unlocked, "names": vault_names},
        "running": running })
}
#[tauri::command]
pub fn service_save(app: AppHandle, svc: Value) -> Value {
    /* [N79] 对齐 Electron saveService：sanitize → 名称/路径必填 → 非法 id 剔除 → 合并/默认值+normalize →
       依赖环检测（命中回滚）→ 审计 service.save/service.create → 返回 {ok, service} */
    let svc = crate::util::sanitize_value(&svc);
    let mut input = match svc.as_object() {
        Some(o) => Value::Object(o.clone()),
        None => return json!({"ok": false, "error": "请填写服务名称"}),
    };
    let name_ok = input["name"].as_str().map(|s| !s.is_empty()).unwrap_or(false);
    let path_ok = input["path"].as_str().map(|s| !s.is_empty()).unwrap_or(false);
    if !name_ok || !path_ok { return json!({"ok": false, "error": "请填写服务名称"}); }
    if let Some(id) = input["id"].as_str() {
        if !id.is_empty() && !is_valid_service_id(id) {
            if let Some(o) = input.as_object_mut() { o.remove("id"); }
        }
    }
    let id = input["id"].as_str().unwrap_or("").to_string();
    let name = input["name"].as_str().unwrap_or("").to_string();
    let now = crate::runtime::now_ms();
    let st = app.state::<AppState>();
    let mut db = st.db.lock_rec();
    let arr = arr_mut_of(&mut db.root, "services");
    if !id.is_empty() {
        if let Some(idx) = arr.iter().position(|s| s["id"].as_str() == Some(id.as_str())) {
            let old = arr[idx].clone();
            let mut merged = old.clone();
            if let Some(o) = input.as_object() {
                for (k, val) in o { merged[k.as_str()] = val.clone(); }
            }
            merged["updatedAt"] = json!(now);
            crate::core::normalize_service(&mut merged);
            arr[idx] = merged.clone();
            if crate::util::services_have_cycle(arr) {
                arr[idx] = old;
                return json!({"ok": false, "error": "依赖关系存在循环，无法保存"});
            }
            st.persist_db(db, &data_dir(&app));
            crate::util::audit(&app, "service.save", &name);
            return json!({"ok": true, "service": merged});
        }
    }
    let new_id = if id.is_empty() { uuid_v4() } else { id.clone() };
    let mut created = json!({
        "id": new_id, "icon": {"type": "letter", "value": ""}, "color": "", "type": "generic",
        "commands": [], "pinned": false, "archived": false, "note": "", "tags": [], "openUrl": "",
        "dependsOn": [], "health": {"type": "none", "port": "", "path": "/", "interval": 5, "timeout": 120, "pluginName": ""},
        "autoRestart": {"enabled": false, "maxRetries": 3, "backoffSec": 5},
        "env": [], "host": "local", "remote": {"sshUser": "", "sshHost": "", "sshPort": 22, "path": ""}, "graph": null,
        "createdAt": now, "updatedAt": now
    });
    if let Some(o) = input.as_object() {
        for (k, val) in o { created[k.as_str()] = val.clone(); }
    }
    created["id"] = json!(new_id);
    crate::core::normalize_service(&mut created);
    arr.push(created.clone());
    if crate::util::services_have_cycle(arr) {
        arr.pop();
        return json!({"ok": false, "error": "依赖关系存在循环，无法保存"});
    }
    st.persist_db(db, &data_dir(&app));
    crate::util::audit(&app, "service.create", &name);
    json!({"ok": true, "service": created})
}
fn uuid_v4() -> String {
    /* 标准 UUID v4（36 位 hex+dash 合法 service id）；原自写 LCG 产生 `u-...` 含非 hex 字符，
       新建服务/终端等 id 无法通过 isValidServiceId，日志与导入路径守卫会拒绝 */
    uuid::Uuid::new_v4().to_string()
}
/* [FC-2] 与 Node normalize-lib isValidServiceId 同语义（hex+dash 8..64）：双运行时共享同一 data.json，
   Tauri 侧日志 sink 与导入 id 必须与服务端同规则，否则 F-01 路径逃逸在 beta 运行时复活。 */
pub fn is_valid_service_id(id: &str) -> bool {
    let b = id.as_bytes();
    (8..=64).contains(&b.len()) && b.iter().all(|c| c.is_ascii_hexdigit() || *c == b'-')
}
/* [FC-4] 导出掩码：与 Node util-lib SECRET_PATHS 同清单（跨运行时同库，备份不带凭据） */
#[allow(dead_code)]
fn mask_root_credentials(root: &mut Value) {
    const PATHS: &[&[&str]] = &[
        &["sync", "password"], &["configRepo", "token"], &["llm", "apiKey"], &["api", "token"],
        &["lan", "token"], &["lan", "pinHash"], &["lan", "pinSalt"], &["federation", "secret"],
        &["notify", "webhook", "url"], &["notify", "ntfy", "token"], &["configService", "token"],
        &["metrics", "token"], &["update", "ghToken"], &["market", "token"],
    ];
    let blank = |v: &mut Value| { if v.is_string() && !v.as_str().unwrap_or("").is_empty() { *v = Value::String(String::new()); } };
    fn get_mut_path<'a>(mut o: &'a mut Value, path: &[&str]) -> Option<&'a mut Value> {
        for k in path { o = o.get_mut(*k)?; }
        Some(o)
    }
    if let Some(st) = root.get_mut("settings") {
        for p in PATHS {
            if let Some(seg) = get_mut_path(st, &p[..p.len() - 1]) {
                if let Some(v) = seg.get_mut(p[p.len() - 1]) { blank(v); }
            }
        }
        if let Some(fe) = st.get_mut("federation") {
            if let Some(arr) = fe.get_mut("manual").and_then(|m| m.as_array_mut()) {
                for m in arr.iter_mut() { if let Some(t) = m.get_mut("token") { blank(t); } }
            }
        }
    }
}
#[tauri::command]
pub fn service_delete(app: AppHandle, id: String) -> Value {
    /* [N80] 对齐 Electron deleteService：非法 id 拒绝 → 运行中先手动停止（杀进程树）→ 移除服务并清理
       dependsOn/profiles.serviceIds/lastRunning/健康/历史/URL/告警状态/FTS/analysis(json+chat)/log → 审计 → {ok: existed} */
    if !is_valid_service_id(&id) { return json!({"ok": false, "error": "invalid id"}); }
    let st = app.state::<AppState>();
    if st.running.lock_rec().contains_key(&id) {
        let _ = crate::runtime::stop_service(&app, &id);
    }
    let (removed, name) = {
        let mut db = st.db.lock_rec();
        let (removed, name) = {
            let arr = arr_mut_of(&mut db.root, "services");
            let name = arr.iter().find(|s| s["id"].as_str() == Some(id.as_str())).and_then(|s| s["name"].as_str().map(String::from));
            let before = arr.len();
            arr.retain(|s| s["id"].as_str() != Some(id.as_str()));
            let removed = arr.len() < before;
            if removed {
                for s in arr.iter_mut() {
                    if let Some(deps) = s.get_mut("dependsOn").and_then(|d| d.as_array_mut()) {
                        deps.retain(|x| x.as_str() != Some(id.as_str()));
                    }
                }
            }
            (removed, name)
        };
        if removed {
            for p in arr_mut_of(&mut db.root, "profiles").iter_mut() {
                if let Some(ids) = p.get_mut("serviceIds").and_then(|d| d.as_array_mut()) {
                    ids.retain(|x| x.as_str() != Some(id.as_str()));
                }
            }
            if let Some(lr) = db.root.get_mut("lastRunning").and_then(|d| d.as_array_mut()) {
                lr.retain(|x| x.as_str() != Some(id.as_str()));
            }
        }
        st.persist_db(db, &data_dir(&app));
        (removed, name)
    };
    if removed {
        let st = app.state::<AppState>();
        st.health.lock_rec().remove(&id);
        st.history.lock_rec().remove(&id);
        st.last_metrics.lock_rec().remove(&id);
        st.health_history.lock_rec().remove(&id);
        st.urls.lock_rec().remove(&id);
        crate::alerts::drop_service_state(&app, &id);
        let adir = crate::util::analysis_dir(&app);
        let _ = std::fs::remove_file(adir.join(format!("{}-chat.json", id)));
        let _ = std::fs::remove_file(adir.join(format!("{}.json", id)));
        if is_valid_service_id(&id) { let _ = std::fs::remove_file(data_dir(&app).join("logs").join(format!("{}.log", id))); }
        crate::fts::drop_service(&app, &id);
        crate::fts::drop_clusters(&app, &id);
        if let Some(n) = name { crate::util::audit(&app, "service.delete", &n); }
    }
    json!({"ok": removed})
}
#[tauri::command]
pub fn service_archive(app: AppHandle, id: String, archived: bool) -> Value {
    /* [N80] 对齐 Electron archiveService：不存在报错、归档运行中服务拒绝、更新 updatedAt、审计 service.archive */
    let st = app.state::<AppState>();
    if archived && st.running.lock_rec().contains_key(&id) { return json!({"ok": false, "error": "服务已在运行"}); }
    let (found, name) = {
        let mut db = st.db.lock_rec();
        let mut found = false;
        let mut name = String::new();
        if let Some(s) = arr_mut_of(&mut db.root, "services").iter_mut().find(|s| s["id"].as_str() == Some(id.as_str())) {
            s["archived"] = json!(archived);
            s["updatedAt"] = json!(crate::runtime::now_ms());
            found = true;
            name = s["name"].as_str().unwrap_or("").to_string();
        }
        if found { st.persist_db(db, &data_dir(&app)); }
        (found, name)
    };
    if !found { return json!({"ok": false, "error": "服务不存在"}); }
    crate::util::audit(&app, "service.archive", &format!("{} → {}", name, archived));
    json!({"ok": true})
}
#[tauri::command]
pub async fn service_launch(app: AppHandle, service_id: String, mode: Option<String>, terminal_id: Option<String>, with_deps: Option<bool>) -> Value {
    /* [N79] 对齐 Electron：启动失败不 reject invoke，返回 {ok:false,error}；withDeps 走完整闭包/拓扑/环检测/就绪等待 */
    if with_deps.unwrap_or(false) {
        return match crate::runtime::launch_with_deps(&app, &service_id).await {
            Ok(v) => v,
            Err(e) => json!({"ok": false, "error": e}),
        };
    }
    match crate::runtime::launch_service(&app, &service_id, mode.as_deref(), terminal_id.as_deref()) {
        Ok(v) => v,
        Err(e) => json!({"ok": false, "error": e}),
    }
}
#[tauri::command]
pub fn service_stop(app: AppHandle, service_id: String) -> Value {
    /* [N79] 未运行等错误返回 {ok:false,error}（原 Err 会以 invoke reject 暴露给前端）；[N80] 手动停止清零自动重启计数 */
    match crate::runtime::stop_service(&app, &service_id) {
        Ok(v) => {
            app.state::<AppState>().auto_restart_counts.lock_rec().remove(&service_id);
            v
        }
        Err(e) => json!({"ok": false, "error": e}),
    }
}
#[tauri::command]
pub fn service_stop_cascade(app: AppHandle, service_id: String) -> Value {
    /* [N79] 对齐 Electron cascadeStop：收集目标 + 传递运行中依赖方，按拓扑逆序停止，返回依赖方数组 */
    let st = app.state::<AppState>();
    let (services, running_ids) = {
        let db = st.db.lock_rec();
        let services = arr_of(&db.root, "services").to_vec();
        let running_ids: Vec<String> = st.running.lock_rec().keys().cloned().collect();
        (services, running_ids)
    };
    let (dependents, stop_order) = crate::util::cascade_stop_plan(&services, &running_ids, &service_id);
    for sid in &stop_order {
        if running_ids.iter().any(|r| r == sid) { let _ = crate::runtime::stop_service(&app, sid); }
    }
    json!({"ok": true, "stopped": dependents})
}
#[tauri::command]
pub fn service_get_logs(app: AppHandle, service_id: String) -> Value {
    json!(crate::fts::tail_logs(&app, &service_id, 3000))
}
#[tauri::command]
pub fn service_clear_logs(app: AppHandle, service_id: String) -> Value {
    if is_valid_service_id(&service_id) {
        let _ = std::fs::write(data_dir(&app).join("logs").join(format!("{}.log", service_id)), "");   /* [FC-2] */
        crate::fts::drop_service(&app, &service_id);
        crate::fts::drop_clusters(&app, &service_id);
        let _ = std::fs::remove_file(crate::util::analysis_dir(&app).join(format!("{}.json", service_id)));
    }
    json!({"ok": true})
}
#[tauri::command]
pub async fn logs_history(app: AppHandle, service_id: String) -> Value {
    if !is_valid_service_id(&service_id) { return json!([]); }   /* [FC-2] */
    let p = data_dir(&app).join("logs").join(format!("{}.log", service_id));
    let text = std::fs::read_to_string(p).unwrap_or_default();
    let all: Vec<&str> = text.lines().collect();
    let tail = &all[all.len().saturating_sub(400)..];
    let rows: Vec<Value> = tail.iter()
        .filter_map(|l| serde_json::from_str(l).ok()).collect();
    json!(rows)
}
#[tauri::command]
pub async fn logs_save_file(app: AppHandle, service_id: String, text: String) -> Value {
    if !is_valid_service_id(&service_id) { return json!({"ok": false, "error": "invalid id"}); }   /* [FC-2] */
    let p = data_dir(&app).join(format!("lsm-logs-{}-{}.log", service_id, crate::runtime::now_ms()));
    let _ = std::fs::write(&p, text);
    json!({"ok": p.exists()})
}
#[tauri::command]
pub fn pty_write(app: AppHandle, service_id: String, data: String) -> Value {
    let st = app.state::<AppState>();
    let mut recs = st.running.lock_rec();
    let ok = recs.get_mut(&service_id).map(|r| {
        r.writer.as_mut().map(|w| w.write_all(data.as_bytes()).is_ok()).unwrap_or(false)
    }).unwrap_or(false);
    json!({"ok": ok})
}
#[tauri::command]
pub fn pty_resize(app: AppHandle, service_id: String, cols: u32, rows: u32) -> Value {
    let cols = cols.clamp(1, u16::MAX as u32) as u16;
    let rows = rows.clamp(1, u16::MAX as u32) as u16;
    let st = app.state::<AppState>();
    let recs = st.running.lock_rec();
    if let Some(r) = recs.get(&service_id) {
        if let Some(m) = &r.pty_master {
            return match m.resize(portable_pty::PtySize { rows, cols, pixel_width: 0, pixel_height: 0 }) {
                Ok(_) => json!({"ok": true}),
                Err(e) => json!({"ok": false, "error": e.to_string()}),
            };
        }
    }
    json!({"ok": true})
}
/* [N80/N93] 热键注册/事件分派（对齐 Electron shell-service rebuildShortcuts：固定 toggleWindow/startAll/stopAll 三动作，
   cfg.enabled 真值且 cfg.accel 非空才注册，未知键忽略；错误列表仅返回加速器串） */
fn hotkeys_view(raw: &Value) -> Value {
    if raw.is_object() { crate::util::with_default_hotkeys(raw) } else { crate::util::with_default_hotkeys(&Value::Null) }
}
pub fn hotkey_bindings(raw: &Value) -> Vec<(String, String)> {
    let hotkeys = hotkeys_view(raw);
    let mut out = Vec::new();
    for name in ["toggleWindow", "startAll", "stopAll"] {
        let cfg = &hotkeys[name];
        if !crate::util::as_truthy(&cfg["enabled"]) { continue; }
        let accel = cfg["accel"].as_str().unwrap_or("").trim();
        if accel.is_empty() { continue; }
        out.push((name.to_string(), accel.to_string()));
    }
    out
}
pub fn hotkey_action_for(bindings: &[(String, String)], shortcut: &tauri_plugin_global_shortcut::Shortcut) -> Option<String> {
    for (name, accel) in bindings {
        if let Ok(sc) = accel.parse::<tauri_plugin_global_shortcut::Shortcut>() {
            if sc == *shortcut { return Some(name.clone()); }
        }
    }
    None
}
pub fn apply_hotkeys(app: &AppHandle) -> Vec<String> {
    use tauri_plugin_global_shortcut::GlobalShortcutExt;
    let gs = app.global_shortcut();
    let _ = gs.unregister_all();
    let raw = { let st = app.state::<AppState>(); let db = st.db.lock_rec(); db.root["settings"]["hotkeys"].clone() };
    let mut errs: Vec<String> = Vec::new();
    for (_, accel) in hotkey_bindings(&raw) {
        match accel.parse::<tauri_plugin_global_shortcut::Shortcut>() {
            Ok(sc) => { if gs.register(sc).is_err() { errs.push(accel); } }
            Err(_) => errs.push(accel),
        }
    }
    errs
}
pub fn handle_hotkey(app: &AppHandle, shortcut: &tauri_plugin_global_shortcut::Shortcut) {
    let raw = { let st = app.state::<AppState>(); let db = st.db.lock_rec(); db.root["settings"]["hotkeys"].clone() };
    let action = hotkey_action_for(&hotkey_bindings(&raw), shortcut);
    match action.as_deref() {
        Some("toggleWindow") => crate::toggle_main_window(app),
        Some("startAll") => crate::runtime::start_all(app.clone()),
        Some("stopAll") => crate::runtime::stop_all(app.clone()),
        _ => {}
    }
}
#[tauri::command]
pub fn settings_save(app: AppHandle, patch: Value) -> Value {
    /* [N80] 对齐 Electron settings:save：sanitize → 联邦手动节点/市场/SSRF/告警归一 → 掩码凭据守卫 →
       mergeShallow 一层深合并 → tplAlert/热键默认/端口钳制/card/市场后置归一 → 持久化 → 条件副作用(api/lan/metrics/openAtLogin/hotkeys)+审计 */
    let mut patch = crate::util::sanitize_value(&patch);
    let st = app.state::<AppState>();
    let (settings, restart_api_needed, restart_lan_needed, restart_metrics_needed, api_enabled, open_at_login, need_shortcuts, lang_changed) = {
        let mut db = st.db.lock_rec();
        let prev_lang = db.root["settings"]["language"].as_str().unwrap_or("").to_string();
        if patch.is_object() {
            {
                let o = patch.as_object_mut().unwrap();
                if let Some(fe) = o.get_mut("federation").and_then(|v| v.as_object_mut()) {
                    if fe.contains_key("manual") {
                        let manual = crate::util::normalize_fed_manual(&fe["manual"]);
                        fe.insert("manual".into(), manual);
                    }
                }
                if let Some(m) = o.get("market") {
                    if !m.is_object() { o.remove("market"); }
                    else {
                        let mut mm = m.clone();
                        if mm.get("mirrors").is_some() {
                            mm["mirrors"] = json!(crate::util::normalize_market_mirrors(&mm["mirrors"]));
                        }
                        if mm.get("watch").is_some() { mm["watch"] = json!(crate::util::as_truthy(&mm["watch"])); }
                        o.insert("market".into(), mm);
                    }
                }
                if let Some(s) = o.get("ssrf") {
                    if !s.is_object() { o.remove("ssrf"); }
                    else {
                        let mut ss = s.clone();
                        ss["allowPrivate"] = json!(crate::util::as_truthy(&ss["allowPrivate"]));
                        o.insert("ssrf".into(), ss);
                    }
                }
                if let Some(arr) = o.get("alerts").and_then(|v| v.as_array()) {
                    let norm: Vec<Value> = arr.iter().map(crate::alerts::normalize_alert).collect();
                    o.insert("alerts".into(), json!(norm));
                }
            }
            let prev = db.root["settings"].clone();
            crate::util::scrub_secret_mask(&mut patch, &prev);
            db.root["settings"] = crate::util::merge_shallow(&db.root["settings"], &patch);
        }
        /* tplAlert → notify.templates.alert */
        if let Some(tpl) = patch.pointer("/notify/webhook/tplAlert").and_then(|v| v.as_str()).map(String::from) {
            if !db.root["settings"]["notify"].is_object() { db.root["settings"]["notify"] = json!({}); }
            if !db.root["settings"]["notify"]["templates"].is_object() { db.root["settings"]["notify"]["templates"] = json!({}); }
            db.root["settings"]["notify"]["templates"]["alert"] = json!(tpl);
        }
        if patch.get("hotkeys").is_some() {
            db.root["settings"]["hotkeys"] = crate::util::with_default_hotkeys(&patch["hotkeys"]);
        }
        if patch.get("metrics").is_some() {
            if !db.root["settings"]["metrics"].is_object() { db.root["settings"]["metrics"] = json!({}); }
            let p = crate::util::coerce_port(&db.root["settings"]["metrics"]["port"], Some(9927)).unwrap_or(9927);
            db.root["settings"]["metrics"]["port"] = json!(p);
        }
        if patch.get("lan").is_some() {
            if !db.root["settings"]["lan"].is_object() { db.root["settings"]["lan"] = json!({}); }
            let p = crate::util::coerce_port(&db.root["settings"]["lan"]["port"], Some(9928)).unwrap_or(9928);
            db.root["settings"]["lan"]["port"] = json!(p);
        }
        if patch.get("api").is_some() {
            if !db.root["settings"]["api"].is_object() { db.root["settings"]["api"] = json!({}); }
            let p = crate::util::coerce_port(&db.root["settings"]["api"]["port"], Some(9929)).unwrap_or(9929);
            db.root["settings"]["api"]["port"] = json!(p);
        }
        if patch.get("card").is_some() && patch["card"].is_object() {
            db.root["settings"]["card"] = crate::util::normalize_card(&db.root["settings"]["card"]);
        }
        if patch.get("market").is_some() && db.root["settings"]["market"].is_object() {
            let mut m2 = db.root["settings"]["market"].as_object().cloned().unwrap();
            let mirrors = crate::util::normalize_market_mirrors(m2.get("mirrors").unwrap_or(&Value::Null));
            m2.insert("mirrors".into(), json!(mirrors));
            let watch = m2.get("watch").map(crate::util::as_truthy).unwrap_or(false);
            m2.insert("watch".into(), json!(watch));
            db.root["settings"]["market"] = Value::Object(m2);
        }
        let api_audit = if patch.get("api").is_some() { Some(crate::util::as_truthy(&db.root["settings"]["api"]["enabled"])) } else { None };
        let open_at_login = if patch.get("openAtLogin").is_some() { Some(crate::util::as_truthy(&db.root["settings"]["openAtLogin"])) } else { None };
        let settings_out = db.root["settings"].clone();
        let lang_changed = prev_lang != db.root["settings"]["language"].as_str().unwrap_or("");
        let need_shortcuts = patch.get("hotkeys").is_some() || lang_changed;
        st.persist_db(db, &data_dir(&app));
        (settings_out, patch.get("api").is_some(), patch.get("lan").is_some(), patch.get("metrics").is_some(), api_audit, open_at_login, need_shortcuts, lang_changed)
    };
    if let Some(on) = open_at_login {
        use tauri_plugin_autostart::ManagerExt;
        if on { let _ = app.autolaunch().enable(); } else { let _ = app.autolaunch().disable(); }
    }
    if restart_lan_needed { crate::lan::restart(&app); }
    if restart_metrics_needed { crate::runtime::restart_metrics(&app); }
    if restart_api_needed {
        crate::runtime::restart_api(&app);
        crate::util::audit(&app, "settings.api", &format!("enabled={}", api_enabled.unwrap_or(false)));
    }
    let shortcut_errors = if need_shortcuts { apply_hotkeys(&app) } else { Vec::new() };
    if lang_changed { crate::rebuild_tray(&app); }   /* [N81] 对齐 Electron settings_save → rebuildTray() */
    json!({"ok": true, "settings": settings, "shortcutErrors": shortcut_errors})
}
#[tauri::command]
pub fn terminals_scan(app: AppHandle) -> Value {
    /* [N80] 对齐 Electron terminals:scan：预设（含双路径/which/Windows Terminal）+ 路径大小写不敏感去重 +
       默认终端回填；返回 {added:[terminal...], total}（原 added:number 与前端 r.added.length 不匹配） */
    let st = app.state::<AppState>();
    let mut db = st.db.lock_rec();
    let presets: Vec<(&str, &str, Vec<String>)> = if cfg!(windows) {
        let local = std::env::var("LOCALAPPDATA").unwrap_or_else(|_| "C:\\Users\\Public".into());
        let mut bash = vec!["C:\\Program Files\\Git\\bin\\bash.exe".to_string(), "C:\\Program Files (x86)\\Git\\bin\\bash.exe".to_string()];
        if let Some(w) = crate::util::which("bash") { bash.push(w); }
        let mut wt = vec![format!("{}\\Microsoft\\WindowsApps\\wt.exe", local)];
        if let Some(w) = crate::util::which("wt") { wt.push(w); }
        vec![
            ("Git Bash", "bash", bash),
            ("PowerShell (Windows)", "powershell", vec!["C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe".into()]),
            ("PowerShell 7 (pwsh)", "pwsh", vec!["C:\\Program Files\\PowerShell\\7\\pwsh.exe".into()]),
            ("CMD", "cmd", vec!["C:\\Windows\\System32\\cmd.exe".into()]),
            ("Windows Terminal", "wt", wt),
        ]
    } else {
        vec![
            ("Git Bash", "bash", vec!["/bin/bash".into(), "/usr/bin/bash".into(), "/bin/zsh".into(), "/usr/bin/zsh".into()]),
            ("PowerShell 7 (pwsh)", "pwsh", vec!["/usr/bin/pwsh".into(), "/usr/local/bin/pwsh".into(), "/opt/homebrew/bin/pwsh".into()]),
        ]
    };
    let mut seen: std::collections::HashSet<String> = arr_of(&db.root, "terminals").iter()
        .filter_map(|x| x["path"].as_str().map(|p| p.to_lowercase())).collect();
    let mut added: Vec<Value> = Vec::new();
    for (name, ty, candidates) in presets {
        for c in candidates {
            if !c.is_empty() && std::path::Path::new(&c).exists() {
                if seen.insert(c.to_lowercase()) {
                    added.push(json!({"id": uuid_v4(), "name": name, "type": ty, "path": c, "isDefault": false}));
                }
                break;
            }
        }
    }
    {
        let arr = arr_mut_of(&mut db.root, "terminals");
        for t in &added { arr.push(t.clone()); }
        if !arr.is_empty() && !arr.iter().any(|x| x["isDefault"].as_bool().unwrap_or(false)) { arr[0]["isDefault"] = json!(true); }
    }
    let total = arr_of(&db.root, "terminals").len();
    st.persist_db(db, &data_dir(&app));
    json!({"added": added, "total": total})
}
#[tauri::command]
pub fn terminal_save(app: AppHandle, terminal: Value) -> Value {
    /* [N80] 对齐 Electron terminal:save：名称/路径必填、已存在合并、isDefault 互斥、默认回填 */
    let tm = crate::util::sanitize_value(&terminal);
    let name_ok = tm["name"].as_str().map(|s| !s.is_empty()).unwrap_or(false);
    let path_ok = tm["path"].as_str().map(|s| !s.is_empty()).unwrap_or(false);
    if !name_ok || !path_ok { return json!({"ok": false, "error": "请填写终端名称"}); }
    let st = app.state::<AppState>();
    let mut db = st.db.lock_rec();
    let id = tm["id"].as_str().unwrap_or("").to_string();
    let to_default = tm["isDefault"].as_bool().unwrap_or(false);
    let arr = arr_mut_of(&mut db.root, "terminals");
    let found = if !id.is_empty() { arr.iter().position(|x| x["id"].as_str() == Some(id.as_str())) } else { None };
    match found {
        Some(idx) => {
            let old_id = arr[idx]["id"].clone();
            let mut merged = arr[idx].clone();
            if let Some(o) = tm.as_object() { for (k, v) in o { merged[k.as_str()] = v.clone(); } }
            merged["id"] = old_id;
            arr[idx] = merged;
            if to_default {
                let was_default = arr[idx]["isDefault"].as_bool().unwrap_or(false);
                if was_default { for (i, x) in arr.iter_mut().enumerate() { if i != idx { x["isDefault"] = json!(false); } } }
            }
        }
        None => {
            let mut created = json!({"id": uuid_v4(), "type": "other", "isDefault": false});
            if let Some(o) = tm.as_object() { for (k, v) in o { created[k.as_str()] = v.clone(); } }
            if created["id"].as_str().map(|s| s.is_empty()).unwrap_or(true) { created["id"] = json!(uuid_v4()); }
            if to_default { for x in arr.iter_mut() { x["isDefault"] = json!(false); } }
            arr.push(created);
        }
    }
    if !arr.is_empty() && !arr.iter().any(|x| x["isDefault"].as_bool().unwrap_or(false)) { arr[0]["isDefault"] = json!(true); }
    st.persist_db(db, &data_dir(&app));
    json!({"ok": true})
}
#[tauri::command]
pub fn terminal_delete(app: AppHandle, id: String) -> Value {
    /* [N80] 对齐 Electron terminal:delete：移除并清空服务 commands[].terminalId 引用、默认回填 */
    let st = app.state::<AppState>();
    let mut db = st.db.lock_rec();
    let before = arr_of(&db.root, "terminals").len();
    arr_mut_of(&mut db.root, "terminals").retain(|x| x["id"].as_str() != Some(id.as_str()));
    let removed = arr_of(&db.root, "terminals").len() < before;
    if removed {
        for s in arr_mut_of(&mut db.root, "services").iter_mut() {
            if let Some(cmds) = s.get_mut("commands").and_then(|c| c.as_array_mut()) {
                for c in cmds.iter_mut() {
                    if c["terminalId"].as_str() == Some(id.as_str()) { c["terminalId"] = json!(""); }
                }
            }
        }
        let arr = arr_mut_of(&mut db.root, "terminals");
        if !arr.is_empty() && !arr.iter().any(|x| x["isDefault"].as_bool().unwrap_or(false)) { arr[0]["isDefault"] = json!(true); }
    }
    st.persist_db(db, &data_dir(&app));
    json!({"ok": removed})
}
#[tauri::command]
pub fn terminal_test(app: AppHandle, id: String) -> Value {
    /* [N80] 对齐 Electron terminal:test：按平台与类型组织参数（bash -l -c / cmd /k / wt / PowerShell -NoExit / macOS osascript） */
    let st = app.state::<AppState>();
    let tm = { let db = st.db.lock_rec(); arr_of(&db.root, "terminals").iter().find(|x| x["id"].as_str() == Some(id.as_str())).cloned() };
    let tm = match tm { Some(t) => t, None => return json!({"ok": false, "error": "终端不存在"}) };
    let msg = "echo [Local-Service-Manager] terminal OK";
    let path = tm["path"].as_str().unwrap_or("");
    let ty = tm["type"].as_str().unwrap_or("");
    let res: Result<std::process::Child, std::io::Error> = if cfg!(windows) {
        let mut c = std::process::Command::new(path);
        match ty {
            "bash" => { c.args(["-l", "-c", &format!("{}; exec bash", msg)]); }
            "cmd" => { c.args(["/k", msg]); }
            "wt" => {
                let home = std::env::var("USERPROFILE").or_else(|_| std::env::var("HOME")).unwrap_or_default();
                c.args(["-d", &home, "cmd", "/k", msg]);
            }
            _ => { c.args(["-NoExit", "-Command", msg]); }
        }
        c.spawn()
    } else if cfg!(target_os = "macos") {
        let escaped = msg.replace('\\', "\\\\").replace('"', "\\\"");
        std::process::Command::new("osascript").args(["-e", &format!("tell application \"Terminal\" to do script \"{}\"", escaped)]).spawn()
    } else {
        std::process::Command::new("bash").args(["-lc", &format!("{}; exec bash", msg)]).spawn()
    };
    match res { Ok(_) => json!({"ok": true}), Err(e) => json!({"ok": false, "error": e.to_string()}) }
}
#[tauri::command]
pub fn analyze_dir(_app: AppHandle, dir_path: String) -> Value {
    /* [N80] 对齐 scripts/analyze-service.js analyzeProject：类型识别/node/python/go/java/dotnet/docker 建议命令，
       message 与 an.* 文案一致（原简化版缺 java/dotnet 与多条建议） */
    let mut r = json!({"ok": false, "path": dir_path, "name": "", "type": "generic", "suggestedCommands": [], "scripts": [], "hasGit": false, "nodeModules": false, "message": ""});
    if dir_path.is_empty() { r["message"] = json!("路径为空"); return r; }
    let meta = match std::fs::metadata(&dir_path) { Ok(m) => m, Err(_) => { r["message"] = json!("路径不存在或不可访问"); return r; } };
    if !meta.is_dir() { r["message"] = json!("该路径不是文件夹"); return r; }
    r["ok"] = json!(true);
    let p = std::path::Path::new(&dir_path);
    let name = p.file_name().map(|n| n.to_string_lossy().to_string()).filter(|s| !s.is_empty()).unwrap_or_else(|| dir_path.clone());
    r["name"] = json!(name);
    let files: Vec<String> = std::fs::read_dir(p).map(|rd| rd.flatten().map(|e| e.file_name().to_string_lossy().to_string()).collect()).unwrap_or_default();
    let has = |f: &str| files.iter().any(|x| x == f);
    let has_ext = |ext: &str| files.iter().any(|x| x.to_ascii_lowercase().ends_with(ext));
    r["hasGit"] = json!(has(".git"));
    r["nodeModules"] = json!(has("node_modules"));
    let mut suggested: Vec<Value> = Vec::new();
    fn push_cmd(arr: &mut Vec<Value>, cmd: &str, ty: &str) { arr.push(json!({"name": cmd, "cmd": cmd, "cmdType": ty})); }
    if has("package.json") {
        r["type"] = json!("node");
        match std::fs::read_to_string(p.join("package.json")).ok().and_then(|s| serde_json::from_str::<Value>(&s).ok()) {
            Some(pkg) => {
                let scripts: Vec<String> = pkg["scripts"].as_object().map(|m| m.keys().cloned().collect()).unwrap_or_default();
                r["scripts"] = json!(scripts);
                r["pkgName"] = json!(pkg["name"].as_str().unwrap_or(""));
                if !has("node_modules") { push_cmd(&mut suggested, "npm install", "npm"); }
                for k in ["dev", "start", "serve", "debug"] {
                    if scripts.iter().any(|s| s == k) { push_cmd(&mut suggested, &format!("npm run {}", k), "npm"); }
                }
                if suggested.is_empty() && !scripts.is_empty() { push_cmd(&mut suggested, &format!("npm run {}", scripts[0]), "npm"); }
            }
            None => r["message"] = json!("package.json 解析失败"),
        }
    } else if has("requirements.txt") || has("pyproject.toml") || has("main.py") || has("app.py") || has("manage.py") || has_ext(".py") {
        r["type"] = json!("python");
        if has("requirements.txt") { push_cmd(&mut suggested, "pip install -r requirements.txt", "python"); }
        if has("manage.py") { push_cmd(&mut suggested, "python manage.py runserver", "python"); }
        else if has("app.py") { push_cmd(&mut suggested, "python app.py", "python"); }
        else if has("main.py") { push_cmd(&mut suggested, "python main.py", "python"); }
    } else if has("go.mod") {
        r["type"] = json!("go");
        push_cmd(&mut suggested, "go run .", "generic");
    } else if has("pom.xml") || has("build.gradle") || has("build.gradle.kts") {
        r["type"] = json!("java");
        push_cmd(&mut suggested, if has("pom.xml") { "mvn exec:java" } else { "./gradlew run" }, "generic");
    } else if has_ext(".csproj") || has_ext(".sln") {
        r["type"] = json!("dotnet");
        push_cmd(&mut suggested, "dotnet run", "generic");
    } else if has("Dockerfile") || has("docker-compose.yml") || has("docker-compose.yaml") || has("compose.yaml") {
        r["type"] = json!("docker");
        push_cmd(&mut suggested, "docker compose up", "docker");
    }
    r["suggestedCommands"] = json!(suggested);
    r
}
#[tauri::command]
pub fn open_path(app: AppHandle, p: String) -> Value {
    /* [R3-A-07] 白名单收口（与 Electron system:openPath [S-04] 同语义）：仅 userData/服务目录树可打开，
       拒可执行扩展名；渲染层被注入时防 explorer 拉起任意路径/可执行体 */
    if p.len() >= 4096 { return json!({"ok": false, "error": "bad path"}); }
    let abs = std::path::absolute(&p).unwrap_or_else(|_| std::path::PathBuf::from(&p));
    let st = app.state::<AppState>();
    let mut roots = vec![data_dir(&app)];
    {
        let db = st.db.lock_rec();
        if let Some(arr) = db.root["services"].as_array() {
            for s in arr {
                if let Some(sp) = s["path"].as_str() {
                    if sp.len() > 2 { if let Ok(r) = std::path::absolute(sp) { roots.push(r); } }
                }
            }
        }
    }
    let within = roots.iter().any(|r| abs == *r || abs.starts_with(r));
    let rejected = matches!(abs.extension().and_then(|e| e.to_str()), Some(ext) if matches!(ext.to_lowercase().as_str(),
        "exe" | "bat" | "cmd" | "com" | "ps1" | "sh" | "scr" | "msi" | "vbs" | "js" | "jar"));
    if !within || rejected { return json!({"ok": false, "error": "not allowed"}); }
    let _ = crate::core::open_dir_or(&p);
    json!({"ok": true})
}
#[tauri::command]
pub fn open_url(app: AppHandle, u: String) -> Value {
    /* [S-16] scheme 白名单（与 Electron 侧 system:openUrl 对齐），防 ms-msdt:/search-ms: 等协议处理器滥用 */
    let lower = u.to_lowercase();
    if lower.starts_with("http://") || lower.starts_with("https://") {
        let _ = app.opener().open_url(u, None::<&str>);
    }
    json!({"ok": true})
}
#[tauri::command]
pub fn open_user_data(app: AppHandle) -> Value { let p = data_dir(&app).to_string_lossy().to_string(); open_path(app, p) }
#[tauri::command]
pub fn open_crashes(app: AppHandle) -> Value { let p = data_dir(&app).join("crash-reports").to_string_lossy().to_string(); open_path(app, p) }
#[tauri::command]
pub fn open_plugins_dir(app: AppHandle) -> Value { let p = data_dir(&app).join("plugins").to_string_lossy().to_string(); open_path(app, p) }
#[tauri::command]
pub fn select_directory(app: AppHandle) -> Option<String> {
    use tauri_plugin_dialog::DialogExt;
    let (tx, rx) = std::sync::mpsc::channel();
    app.dialog().file().blocking_pick_folder().map(|f| f.into_path().ok().map(|p| {
        let _ = tx.send(()); p.to_string_lossy().to_string()
    })).flatten()
}
#[tauri::command]
pub fn pick_executable(app: AppHandle) -> Option<String> {
    use tauri_plugin_dialog::DialogExt;
    app.dialog().file().add_filter("exe", &["exe", "cmd", "bat", "sh"]).blocking_pick_file().map(|f| f.into_path().ok().map(|p| p.to_string_lossy().to_string())).flatten()
}
#[tauri::command]
pub fn pick_icon(app: AppHandle) -> Option<String> {
    use tauri_plugin_dialog::DialogExt;
    let picked = app.dialog().file().add_filter("img", &["png", "jpg", "jpeg", "svg", "webp", "ico", "gif", "bmp"]).blocking_pick_file();
    let src = picked.and_then(|f| f.into_path().ok())?.to_string_lossy().to_string();
    let dest = data_dir(&app).join("icons");
    let _ = std::fs::create_dir_all(&dest);
    let name = format!("{}{}", uuid_v4(), std::path::Path::new(&src).extension().map(|e| format!(".{}", e.to_string_lossy())).unwrap_or(".png".into()));
    std::fs::copy(&src, dest.join(&name)).ok().map(|_| dest.join(name).to_string_lossy().to_string())
}
#[tauri::command]
pub fn export_data(app: AppHandle) -> Value {
    /* [N80] 对齐 Electron exportData：保存对话框 → maskedDb（settings 空串掩码 + crash 清空 + history=[] + pluginPins={}）
       → 审计 data.export → 返回路径字符串；取消返回 null（原返回对象致前端 toast 显示 [object Object]） */
    use tauri_plugin_dialog::DialogExt;
    let stamp: String = crate::util::iso_now().chars().take(10).collect();
    let picked = app.dialog().file().set_file_name(&format!("lsm-backup-{}.json", stamp)).blocking_save_file();
    let path = match picked.and_then(|f| f.into_path().ok()) { Some(p) => p, None => return Value::Null };
    let masked = crate::util::masked_root(&app);
    let body = serde_json::to_string_pretty(&masked).unwrap_or_default();
    if let Err(e) = std::fs::write(&path, body) { return json!({"ok": false, "error": e.to_string()}); }
    let pstr = path.to_string_lossy().to_string();
    crate::util::audit(&app, "data.export", &pstr);
    json!(pstr)
}
#[tauri::command]
pub fn import_data(app: AppHandle) -> Value {
    /* [N80] 对齐 Electron importData：文件对话框选 JSON → 解析失败报错 → applyImportedData（与 WebDAV 拉取共用完整实现） */
    use tauri_plugin_dialog::DialogExt;
    let picked = app.dialog().file().blocking_pick_file();
    let src = match picked.and_then(|f| f.into_path().ok()) { Some(p) => p, None => return Value::Null };
    let text = match std::fs::read_to_string(&src) { Ok(t) => t, Err(e) => return json!({"ok": false, "error": e.to_string()}) };
    let v: Value = match serde_json::from_str(&text) { Ok(v) => v, Err(e) => return json!({"ok": false, "error": e.to_string()}) };
    crate::extra::apply_imported_data(&app, &v)
}
#[tauri::command]
pub fn profile_save(app: AppHandle, profile: Value) -> Value {
    /* [N79] 对齐 Electron saveProfile：名称必填（trim）→ normalizeProfile（非法 id 重生成）→
       已存在 id 合并/否则新增 → 审计 profile.save → 返回 {ok, profile} */
    let p = crate::util::sanitize_value(&profile);
    let name_trim = p["name"].as_str().unwrap_or("").trim().to_string();
    if name_trim.is_empty() { return json!({"ok": false, "error": "请输入方案名称"}); }
    let np = crate::util::normalize_profile(&p);
    let st = app.state::<AppState>();
    let mut db = st.db.lock_rec();
    let arr = arr_mut_of(&mut db.root, "profiles");
    let pid = np["id"].as_str().unwrap_or("").to_string();
    if let Some(v) = arr.iter_mut().find(|x| x["id"].as_str() == Some(pid.as_str())) {
        let mut merged = v.clone();
        if let Some(o) = np.as_object() { for (k, val) in o { merged[k.as_str()] = val.clone(); } }
        *v = merged;
    } else {
        arr.push(np.clone());
    }
    let saved = arr.iter().find(|x| x["id"].as_str() == Some(pid.as_str())).cloned().unwrap_or(np);
    st.persist_db(db, &data_dir(&app));
    crate::util::audit(&app, "profile.save", saved["name"].as_str().unwrap_or(""));
    json!({"ok": true, "profile": saved})
}
#[tauri::command]
pub fn profile_delete(app: AppHandle, id: String) -> Value {
    /* [N80] 对齐 Electron deleteProfile：移除并返回 {ok: 实际移除}，审计 profile.delete */
    let st = app.state::<AppState>();
    let mut db = st.db.lock_rec();
    let before = arr_of(&db.root, "profiles").len();
    arr_mut_of(&mut db.root, "profiles").retain(|x| x["id"].as_str() != Some(id.as_str()));
    let removed = arr_of(&db.root, "profiles").len() < before;
    st.persist_db(db, &data_dir(&app));
    crate::util::audit(&app, "profile.delete", "");
    json!({"ok": removed})
}
#[tauri::command]
pub fn profile_apply(app: AppHandle, id: String, stop_others: Option<bool>) -> Value {
    /* [N77] 对齐 Electron applyProfileById：方案不存在/依赖环报错；按拓扑序启动；默认停方案外运行服务（stopOthers=false 时不停） */
    let st = app.state::<AppState>();
    let (profile, all_services, running_ids) = {
        let db = st.db.lock_rec();
        let profile = arr_of(&db.root, "profiles").iter().find(|p| p["id"].as_str() == Some(id.as_str())).cloned();
        (profile, arr_of(&db.root, "services").to_vec(), st.running.lock_rec().keys().cloned().collect::<Vec<String>>())
    };
    let profile = match profile { Some(p) => p, None => return json!({"ok": false, "error": "方案不存在"}) };
    let want: Vec<String> = profile["serviceIds"].as_array()
        .map(|a| a.iter().filter_map(|s| s.as_str().map(String::from)).collect::<Vec<String>>())
        .unwrap_or_default().into_iter()
        .filter(|sid| all_services.iter().any(|s| s["id"].as_str() == Some(sid.as_str()) && !s["archived"].as_bool().unwrap_or(false)))
        .collect();
    let members: Vec<Value> = want.iter().filter_map(|sid| all_services.iter().find(|s| s["id"].as_str() == Some(sid.as_str())).cloned()).collect();
    let (order, cycle) = crate::util::topo_sort(&members);
    if cycle { return json!({"ok": false, "error": "依赖关系存在循环，无法保存"}); }
    let mut stopped: Vec<String> = Vec::new();
    if stop_others != Some(false) {
        for rid in &running_ids {
            if !want.iter().any(|w| w == rid) && crate::runtime::stop_service(&app, rid).is_ok() { stopped.push(rid.clone()); }
        }
    }
    let mut started: Vec<String> = Vec::new();
    for sid in &order {
        if st.running.lock_rec().contains_key(sid) { continue; }
        if crate::runtime::launch_service(&app, sid, None, None).is_ok() { started.push(sid.clone()); }
    }
    crate::util::audit(&app, "profile.apply", &format!("{} (+{}/-{})", profile["name"].as_str().unwrap_or(""), started.len(), stopped.len()));
    json!({"ok": true, "started": started, "stopped": stopped})
}
#[tauri::command]
pub fn workspace_save(app: AppHandle, workspace: Value) -> Value {
    /* [N79] 对齐 Electron saveWorkspace：名称必填（trim）→ normalizeWorkspace → 已存在合并/否则新增 → 审计 → 返回 {ok, workspace} */
    let w = crate::util::sanitize_value(&workspace);
    let name_trim = w["name"].as_str().unwrap_or("").trim().to_string();
    if name_trim.is_empty() { return json!({"ok": false, "error": "请输入工作区名称"}); }
    let nw = crate::util::normalize_workspace(&w);
    let st = app.state::<AppState>();
    let mut db = st.db.lock_rec();
    let arr = arr_mut_of(&mut db.root, "workspaces");
    let wid = nw["id"].as_str().unwrap_or("").to_string();
    if let Some(v) = arr.iter_mut().find(|x| x["id"].as_str() == Some(wid.as_str())) {
        let mut merged = v.clone();
        if let Some(o) = nw.as_object() { for (k, val) in o { merged[k.as_str()] = val.clone(); } }
        *v = merged;
    } else {
        arr.push(nw.clone());
    }
    let saved = arr.iter().find(|x| x["id"].as_str() == Some(wid.as_str())).cloned().unwrap_or(nw);
    st.persist_db(db, &data_dir(&app));
    crate::util::audit(&app, "workspace.save", saved["name"].as_str().unwrap_or(""));
    json!({"ok": true, "workspace": saved})
}
#[tauri::command]
pub fn workspace_delete(app: AppHandle, id: String) -> Value {
    /* [N80] 对齐 Electron deleteWorkspace：返回 {ok: 实际移除}，审计 workspace.delete */
    let st = app.state::<AppState>();
    let mut db = st.db.lock_rec();
    let before = arr_of(&db.root, "workspaces").len();
    arr_mut_of(&mut db.root, "workspaces").retain(|x| x["id"].as_str() != Some(id.as_str()));
    let removed = arr_of(&db.root, "workspaces").len() < before;
    st.persist_db(db, &data_dir(&app));
    crate::util::audit(&app, "workspace.delete", "");
    json!({"ok": removed})
}
#[tauri::command]
pub async fn workspace_new_window(app: AppHandle, ws_id: Option<String>) -> Value {
    /* [N86/N87] 对齐 Electron createWindow(wsQuery)：统一走 runtime::create_workspace_window（URL 编码/标题/尺寸/背景/图标/
       页面加载后显示/仅应用源导航/拒绝 window.open/关闭到托盘）；async 避免 Windows WebView2 同步建窗死锁 */
    match crate::runtime::create_workspace_window(&app, ws_id.as_deref()) {
        Ok(_) => json!({"ok": true}),
        Err(_) => json!({"ok": false}),
    }
}
#[tauri::command]
pub fn vault_setup(app: AppHandle, password: String) -> Value {
    /* [N79] 对齐 Electron vault-service.setup：密码必填、已有 blob 且锁定时拒绝（va.locked）、成功审计 vault.setup */
    if password.is_empty() { return json!({"ok": false, "error": "password required"}); }
    let dir = data_dir(&app);
    let st = app.state::<AppState>();
    {
        let v = st.vault.lock_rec();
        if dir.join("vault.lsm").exists() && v.key.is_none() {
            return json!({"ok": false, "error": "已锁定"});
        }
    }
    let r = { let mut v = st.vault.lock_rec(); v.setup(&password, &dir) };
    if let Err(e) = r { return json!({"ok": false, "error": e}); }
    crate::util::audit(&app, "vault.setup", "");
    json!({"ok": true})
}
/* ---- vault 全量（同字节格式：blob={salt,iv,tag,ct} base64，scrypt N=16384） ---- */
#[tauri::command]
pub fn vault_unlock(app: AppHandle, password: String) -> Value {
    /* [N79] 对齐 Electron vault-service.unlock：未初始化/主密码错误返回 {ok:false,error: va.init/va.pwWrong}，不 reject */
    use base64::Engine;
    let st = app.state::<AppState>();
    let dir = data_dir(&app);
    let blob: Value = match std::fs::read_to_string(dir.join("vault.lsm")).ok()
        .and_then(|s| serde_json::from_str(&s).ok()) {
        Some(b) => b,
        None => return json!({"ok": false, "error": "未初始化"}),
    };
    let attempt = (|| -> Result<([u8; 32], Value), String> {
        let salt = base64::engine::general_purpose::STANDARD.decode(blob["salt"].as_str().unwrap_or("")).map_err(|e| e.to_string())?;
        let key = crate::core::derive_key(&password, &salt)?;
        let iv = base64::engine::general_purpose::STANDARD.decode(blob["iv"].as_str().unwrap_or("")).map_err(|e| e.to_string())?;
        let tag = base64::engine::general_purpose::STANDARD.decode(blob["tag"].as_str().unwrap_or("")).map_err(|e| e.to_string())?;
        let ct = base64::engine::general_purpose::STANDARD.decode(blob["ct"].as_str().unwrap_or("")).map_err(|e| e.to_string())?;
        use aes_gcm::{aead::{Aead, KeyInit}, Aes256Gcm, Nonce};
        let cipher = Aes256Gcm::new_from_slice(&key).map_err(|e| e.to_string())?;
        let mut msg = ct.clone();
        msg.extend_from_slice(&tag);
        let pt = cipher.decrypt(Nonce::from_slice(&iv), msg.as_slice()).map_err(|_| "主密码错误".to_string())?;
        let data: Value = serde_json::from_slice(&pt).map_err(|e| e.to_string())?;
        Ok((key, data))
    })();
    let (key, data) = match attempt {
        Ok(v) => v,
        Err(_) => return json!({"ok": false, "error": "主密码错误"}),
    };
    {
        let mut v = st.vault.lock_rec();
        v.key = Some(key);
        v.data = data;
        v.blob = Some(blob);
    }
    crate::util::audit(&app, "vault.unlock", "");
    json!({"ok": true})
}
#[tauri::command]
pub fn vault_lock(app: AppHandle) -> Value {
    let st = app.state::<AppState>();
    {
        let mut v = st.vault.lock_rec();
        v.key = None;
        v.data = serde_json::json!({"secrets": {}});
        v.blob = None;
    }
    crate::util::audit(&app, "vault.lock", "");
    json!({"ok": true})
}
#[tauri::command]
pub fn vault_set_secret(app: AppHandle, name: String, value: String) -> Value {
    /* [N79] 对齐 Electron setSecret：锁定→va.locked、名称必填→va.errName、落盘失败返回错误、成功审计 vault.setSecret */
    let st = app.state::<AppState>();
    let mut v = st.vault.lock_rec();
    if v.key.is_none() { return json!({"ok": false, "error": "已锁定"}); }
    if name.is_empty() { return json!({"ok": false, "error": "请输入密钥名称"}); }
    v.data["secrets"][name.as_str()] = json!(value);
    let per = persist_vault(&app, &v);
    drop(v);
    if let Err(e) = per { return json!({"ok": false, "error": e}); }
    crate::util::audit(&app, "vault.setSecret", &name);
    json!({"ok": true})
}
#[tauri::command]
pub fn vault_delete_secret(app: AppHandle, name: String) -> Value {
    /* [N79] 对齐 Electron deleteSecret：锁定→va.locked、落盘失败返回错误、成功审计 vault.delSecret */
    let st = app.state::<AppState>();
    let mut v = st.vault.lock_rec();
    if v.key.is_none() { return json!({"ok": false, "error": "已锁定"}); }
    if let Some(m) = v.data["secrets"].as_object_mut() { m.remove(&name); }
    let per = persist_vault(&app, &v);
    drop(v);
    if let Err(e) = per { return json!({"ok": false, "error": e}); }
    crate::util::audit(&app, "vault.delSecret", &name);
    json!({"ok": true})
}
#[tauri::command]
pub fn history_get(app: AppHandle, service_id: Option<String>) -> Value {
    /* [N80] 对齐 Electron history:get：(history||[]).filter(...).slice(-100).reverse() */
    let st = app.state::<AppState>();
    let db = st.db.lock_rec();
    let list: Vec<Value> = arr_of(&db.root, "history").iter()
        .filter(|h| service_id.as_deref().map(|s| h["serviceId"].as_str() == Some(s)).unwrap_or(true))
        .cloned().collect();
    let from = list.len().saturating_sub(100);
    let mut out: Vec<Value> = list[from..].to_vec();
    out.reverse();
    json!(out)
}
#[tauri::command]
pub fn metrics_history(app: AppHandle) -> Value {
    let st = app.state::<AppState>();
    let m: serde_json::Map<String, Value> = st.history.lock_rec().iter().map(|(k, v)| (k.clone(), json!(v))).collect();
    Value::Object(m)
}
#[tauri::command]
pub async fn check_update(app: AppHandle) -> Value {
    let _ = app;
    json!({"ok": false, "devOnly": true})
}
#[tauri::command]
pub fn install_update(_app: AppHandle) -> Value { json!({"ok": false}) }
/* ---- Git / 同步（走本机 git CLI，与 Node 端同策略） ---- */
fn run_git(args: &[&str], cwd: &str) -> (i32, String) {
    match std::process::Command::new("git").args(args).current_dir(cwd).output() {
        Ok(o) => (o.status.code().unwrap_or(-1), String::from_utf8_lossy(&o.stdout).to_string()),
        Err(e) => (-1, e.to_string()),
    }
}
#[tauri::command]
pub fn config_pull(app: AppHandle) -> Value {
    let st = app.state::<AppState>();
    let dir = data_dir(&app).join("git-config");
    let url = st.db.lock_rec().root["settings"]["configRepo"]["url"].as_str().unwrap_or("").to_string();
    if url.is_empty() { return json!({"ok": false, "error": "请先填写仓库 URL"}); }
    if !dir.join(".git").exists() {
        let home = std::env::var("HOME").unwrap_or_else(|_| ".".into());
        /* [S-14] 同上：clone 禁用 ext 传输协议 */
        let (c, o) = run_git(&["-c", "protocol.ext.allow=never", "clone", "--depth", "1", "-b", "main", &url, &dir.to_string_lossy()], &home);
        if c != 0 { return json!({"ok": false, "error": o}); }
    }
    let (c, o) = run_git(&["-c", "protocol.ext.allow=never", "pull"], &dir.to_string_lossy());
    let mut db = st.db.lock_rec();
    if let Ok(text) = std::fs::read_to_string(dir.join("services.json")) {
        if let Ok(v) = serde_json::from_str::<Value>(&text) {
            if let Some(arr) = v.as_array() {
                for s in arr { if !s["id"].is_null() { arr_mut_of(&mut db.root, "services").push(s.clone()); } }
            }
        }
    }
    st.persist_db(db, &data_dir(&app));
    json!({"ok": c == 0, "error": o, "added": 0, "updated": 0, "templates": 0})
}
#[tauri::command]
pub fn notify_test(app: AppHandle) -> Value {
    /* [N80] 对齐 Electron notifyTest：webhook.url 存在发 test webhook，ntfy.topic 存在发 test ntfy；二者均无报 nt.errUrl */
    let (has_webhook, has_ntfy) = {
        let st = app.state::<AppState>();
        let db = st.db.lock_rec();
        let n = &db.root["settings"]["notify"];
        (n["webhook"]["url"].as_str().map(|s| !s.is_empty()).unwrap_or(false),
         n["ntfy"]["topic"].as_str().map(|s| !s.is_empty()).unwrap_or(false))
    };
    if !has_webhook && !has_ntfy { return json!({"ok": false, "error": "请先填写 Webhook URL"}); }
    if has_webhook { crate::util::send_webhook(&app, "test", "", "notification test"); }
    if has_ntfy { crate::alerts::send_ntfy(&app, "test", "notification test"); }
    json!({"ok": true})
}
/* [N77] logs_search：委托 Rust FTS 索引（启动建索引发射 fts:status；过滤/摘要/排序对齐 fts-worker） */
#[tauri::command]
pub async fn logs_search(app: AppHandle, p: Value) -> Value {
    crate::fts::search(&app, &p)
}
pub(crate) fn persist_vault(app: &AppHandle, v: &crate::core::Vault) -> Result<(), String> {
    use base64::Engine;
    use aes_gcm::{aead::{Aead, KeyInit}, Aes256Gcm, Nonce};
    let key = v.key.as_ref().ok_or("locked")?;
    let nonce_bytes = crate::core::rand16();
    let mut iv = [0u8; 12];
    iv.copy_from_slice(&nonce_bytes[..12]);
    let cipher = Aes256Gcm::new_from_slice(key).map_err(|e| e.to_string())?;
    let pt = serde_json::to_vec(&v.data).map_err(|e| e.to_string())?;
    let ct_full = cipher.encrypt(Nonce::from_slice(&iv), pt.as_slice()).map_err(|e| e.to_string())?;
    // AES-GCM output = ciphertext || tag (last 16 bytes = tag)
    let (enc_ct, tag) = ct_full.split_at(ct_full.len() - 16);
    let blob = json!({
        "salt": v.blob.as_ref().and_then(|b| b["salt"].as_str()).unwrap_or(""),
        "iv": base64::engine::general_purpose::STANDARD.encode(iv),
        "tag": base64::engine::general_purpose::STANDARD.encode(tag),
        "ct": base64::engine::general_purpose::STANDARD.encode(enc_ct),
    });
    let body = serde_json::to_string(&blob).map_err(|e| e.to_string())?;
    let tmp = data_dir(app).join(format!("vault.lsm.tmp-{}", crate::runtime::now_ms()));
    let dest = data_dir(app).join("vault.lsm");
    std::fs::write(&tmp, body).map_err(|e| e.to_string())?;
    std::fs::rename(&tmp, &dest).map_err(|e| { let _ = std::fs::remove_file(&tmp); e.to_string() })
}
fn rand16_iv() -> [u8; 16] { crate::core::rand16() }
/* ---- llm：走系统 curl（https 由 curl 承担） ---- */
/* [N80] 对齐 analysis-service.buildLlmContext：服务信息 + 错误聚类（top 8）+ 最近 30 条 stderr（llm.redact 默认脱敏） */
fn build_llm_context(app: &AppHandle, svc: &Value) -> String {
    let redact = {
        let st = app.state::<AppState>();
        let db = st.db.lock_rec();
        db.root["settings"]["llm"]["redact"] != json!(false)
    };
    let id = svc["id"].as_str().unwrap_or("");
    let r = |s: &str| if redact { crate::util::redact_text(s) } else { s.to_string() };
    let mut clusters: Vec<Value> = if is_valid_service_id(id) {
        crate::fts::cluster_values(app, id)
    } else { Vec::new() };
    clusters.sort_by(|a, b| b["count"].as_i64().unwrap_or(0).cmp(&a["count"].as_i64().unwrap_or(0)));
    clusters.truncate(8);
    let mut stderr_lines: Vec<String> = Vec::new();
    if is_valid_service_id(id) {
        let text = std::fs::read_to_string(data_dir(app).join("logs").join(format!("{}.log", id))).unwrap_or_default();
        for line in text.lines().rev() {
            if let Ok(v) = serde_json::from_str::<Value>(line) {
                if v["stream"].as_str() == Some("stderr") {
                    stderr_lines.push(crate::fts::strip_ansi(v["text"].as_str().unwrap_or("")));
                    if stderr_lines.len() >= 30 { break; }
                }
            }
        }
        stderr_lines.reverse();
    }
    let recent_err = stderr_lines.join("\n");
    let cmd_str = svc["commands"].as_array().map(|a| a.iter()
        .filter(|c| c["enabled"] != json!(false))
        .filter_map(|c| c["cmd"].as_str()).collect::<Vec<_>>().join(" && ")).unwrap_or_default();
    let clusters_text = if clusters.is_empty() { "（无聚类错误）".to_string() } else {
        clusters.iter().enumerate().map(|(i, c)| format!("{}. [x{}] {}", i + 1, c["count"],
            r(&crate::util::truncate_chars(c["sample"].as_str().unwrap_or(""), 160)))).collect::<Vec<_>>().join("\n")
    };
    let recent_text = if recent_err.is_empty() { "（无）".to_string() } else { r(&crate::util::truncate_chars(&recent_err, 4000)) };
    format!("你是本地开发服务的运维诊断助手。请根据以下信息回答：先给最可能根因（1-3 条+置信度），再给排查步骤与修复建议。用简体中文，简洁分点，不要编造日志中不存在的信息。\n服务名：{}\n类型：{}\n启动命令：{}\n错误聚类（按频次降序）：\n{}\n最近 stderr：\n{}\n如需修复动作，请在回答末尾单独输出一行 JSON（可选）：{{\"lsm_action\":\"restart-service|docker-restart|npm-install|kill-port\",\"serviceId\":\"...\",\"port\":1234}}",
        svc["name"].as_str().unwrap_or(""), svc["type"].as_str().unwrap_or(""), r(&cmd_str), clusters_text, recent_text)
}
/* [N81] LLM 回答末尾 lsm_action JSON 提案（对齐 Electron analysis-service extractLsmAction → proposeAction('llm',...)） */
fn after_llm_text(app: &AppHandle, service_id: &str, text: &str) {
    let Some(sug) = crate::util::extract_lsm_action(text) else { return; };
    let action = sug["action"].as_str().unwrap_or("");
    let sid = sug["serviceId"].as_str().filter(|s| !s.is_empty()).unwrap_or(service_id);
    crate::extra::propose_action(app, "llm", sid, action, json!({"port": sug["port"]}), "LLM 诊断建议");
}
fn llm_endpoint_guard(app: &AppHandle, svc: &Value, endpoint: &str, key: &str) -> Option<Value> {
    if svc.is_null() { return Some(json!({"ok": false, "error": "服务不存在"})); }
    if endpoint.is_empty() { return Some(json!({"ok": false, "error": "请先在设置中填写 LLM 端点"})); }
    let is_local = endpoint.contains("localhost") || endpoint.contains("127.0.0.1");
    if key.is_empty() && !is_local { return Some(json!({"ok": false, "error": "API Key 缺失（或保险库未解锁）"})); }
    if !crate::util::outbound_ok(app, endpoint) { return Some(json!({"ok": false, "error": "LLM endpoint URL 不允许（协议须 http/https 且不含凭据）"})); }
    None
}
#[tauri::command]
pub fn analysis_llm(app: AppHandle, service_id: String, message: Option<String>) -> Value {
    use std::io::{BufRead, BufReader, Read};
    let st = app.state::<AppState>();
    let (endpoint, model, api_key_raw, want_stream, svc) = {
        let db = st.db.lock_rec();
        let cfg = &db.root["settings"]["llm"];
        let svc = db.root["services"].as_array().and_then(|a| a.iter().find(|s| s["id"].as_str() == Some(service_id.as_str()))).cloned().unwrap_or(Value::Null);
        (cfg["endpoint"].as_str().unwrap_or("").to_string(),
         cfg["model"].as_str().unwrap_or("gpt-4o-mini").to_string(),
         cfg["apiKey"].as_str().unwrap_or("").to_string(),
         cfg["stream"].as_bool().unwrap_or(true), svc)
    };
    let key = crate::util::resolve_secret(&app, &api_key_raw);
    if let Some(err) = llm_endpoint_guard(&app, &svc, &endpoint, &key) { return err; }
    let llm_pin = crate::util::outbound_pin(&app, &endpoint).ok().flatten();
    let valid_id = is_valid_service_id(&service_id);
    let chat_path = crate::util::analysis_dir(&app).join(format!("{}-chat.json", service_id));
    let mut hist: Vec<Value> = if valid_id {
        std::fs::read_to_string(&chat_path).ok().and_then(|s| serde_json::from_str::<Vec<Value>>(&s).ok()).unwrap_or_default()
    } else { Vec::new() };
    hist.retain(|m| m["role"].is_string() && m["content"].is_string());
    while hist.len() >= 12 { hist.remove(0); }
    if let Some(msg) = message.as_deref().filter(|s| !s.is_empty()) {
        hist.push(json!({"role": "user", "content": crate::util::truncate_chars(msg, 4000)}));
        loop {
            let total: usize = hist.iter().map(|m| m["content"].as_str().unwrap_or("").chars().count()).sum();
            if hist.len() <= 1 || total <= 8000 { break; }
            hist.remove(0);
        }
    }
    let mut messages: Vec<Value> = vec![json!({"role": "user", "content": build_llm_context(&app, &svc)})];
    messages.extend(hist.iter().cloned());
    let body = json!({"model": model, "temperature": 0.2, "messages": messages, "stream": want_stream}).to_string();
    let mut c = std::process::Command::new("curl");
    c.args(["-sS", "-N", "-m", "120", "--proto", "=http,https", "-H", "Content-Type: application/json"]);
    if !key.is_empty() { c.args(["-H", &format!("Authorization: Bearer {}", key)]); }
    c.args(["--data-binary", &body, &endpoint]);
    crate::util::append_curl_pin(&mut c, llm_pin.as_ref());
    c.stdout(std::process::Stdio::piped()).stderr(std::process::Stdio::piped()).stdin(std::process::Stdio::null());
    let mut child = match c.spawn() { Ok(ch) => ch, Err(e) => return json!({"ok": false, "error": e.to_string()}) };
    let mut raw = String::new();
    let mut full = String::new();
    let mut streamed = false;
    if let Some(out) = child.stdout.take() {
        for line in BufReader::new(out).lines().map_while(Result::ok) {
            if full.is_empty() && !streamed { raw.push_str(&line); raw.push('\n'); }
            if !want_stream { continue; }
            let trimmed = line.trim();
            let data = match trimmed.strip_prefix("data:") { Some(d) => d.trim(), None => continue };
            if data.is_empty() || data == "[DONE]" { continue; }
            if let Ok(v) = serde_json::from_str::<Value>(data) {
                if let Some(delta) = v["choices"][0]["delta"]["content"].as_str().filter(|s| !s.is_empty()) {
                    full.push_str(delta);
                    streamed = true;
                    crate::util::emit_value(&app, "llm:chunk", json!({"serviceId": service_id, "delta": delta}));
                }
            }
        }
    }
    let mut err_buf = String::new();
    if let Some(mut e) = child.stderr.take() { let _ = e.read_to_string(&mut err_buf); }
    match child.wait() {
        Ok(status) if status.success() => {
            if full.is_empty() {
                if let Ok(v) = serde_json::from_str::<Value>(raw.trim()) {
                    if let Some(t) = v["choices"][0]["message"]["content"].as_str().filter(|s| !s.is_empty()) {
                        full = t.to_string();
                    }
                }
            }
            if full.is_empty() {
                json!({"ok": false, "error": if want_stream { "无有效流帧" } else { "响应格式不正确" }})
            } else {
                hist.push(json!({"role": "assistant", "content": full}));
                if hist.len() > 12 { hist.drain(0..hist.len() - 12); }
                if valid_id {
                    let _ = std::fs::create_dir_all(crate::util::analysis_dir(&app));
                    let _ = crate::util::write_json_atomic(&chat_path, &Value::Array(hist));
                }
                after_llm_text(&app, &service_id, &full);
                json!({"ok": true, "text": full, "streamed": streamed})
            }
        }
        Ok(_) => json!({"ok": false, "error": err_buf.trim().chars().take(200).collect::<String>()}),
        Err(e) => json!({"ok": false, "error": e.to_string()}),
    }
}
/* main.rs：mod fed; + AppState { fed: fed::FedState{...} } + fed::start_fed(app.handle().clone()) + invoke_handler 追加
   commands::analysis_get, commands::analysis_llm, commands::fts_fed_search */
/* ---- v6 新特性：向导/自检/告警/分析/变更流 = 明确桩（列下一步方向） ---- */
#[tauri::command]
pub fn analysis_get(app: AppHandle, service_id: String) -> Value {
    /* [R3-A-02] id 守卫（与 Electron [F-01]/[FC-2] 同规则）：analysis/<id>.json 裸拼路径，非法 id 可 ..\ 逃逸读 */
    if !is_valid_service_id(&service_id) { return json!({"ok": true, "clusters": []}); }
    /* [N82] 读内存聚类实时视图（对齐 Electron getClusters → ensureClusters），持久化由 10s/退出落盘 */
    let mut clusters = crate::fts::cluster_values(&app, &service_id);
    clusters.sort_by(|a, b| b["count"].as_i64().unwrap_or(0).cmp(&a["count"].as_i64().unwrap_or(0)));
    clusters.truncate(20);
    json!({"ok": true, "clusters": clusters})
}
#[tauri::command]
pub fn alerts_history(app: AppHandle) -> Value {
    /* [N80] 对齐 Electron alerts:history：(alertHistory||[]).slice(0, 200) */
    let st = app.state::<AppState>();
    let db = st.db.lock_rec();
    let arr = db.root["alertHistory"].as_array().cloned().unwrap_or_default();
    json!(arr.into_iter().take(200).collect::<Vec<Value>>())
}
#[tauri::command]
pub fn audit_get(app: AppHandle) -> Value {
    /* [N80] 对齐 Electron getAudit：(audit||[]).slice(0, 300) */
    let st = app.state::<AppState>();
    let db = st.db.lock_rec();
    let arr = db.root["audit"].as_array().cloned().unwrap_or_default();
    json!(arr.into_iter().take(300).collect::<Vec<Value>>())
}
#[tauri::command]
pub fn audit_clear(app: AppHandle) -> Value {
    let st = app.state::<AppState>();
    { let mut db = st.db.lock_rec(); db.root["audit"] = json!([]); st.persist_db(db, &data_dir(&app)); }
    json!({"ok": true})
}
/* ---- v8 新特性桩（注册进 invoke_handler） ---- */
#[tauri::command]
pub fn sync_queue_status(app: AppHandle) -> Value {
    let st = app.state::<AppState>();
    let db = st.db.lock_rec();
    json!(db.root["syncQueue"].as_array().cloned().unwrap_or_default())
}
/* main.rs invoke_handler 追加上述 8 项 */
/* commands.rs 追加（main.rs invoke_handler 注册）： */
#[tauri::command]
pub fn lan_set_pin(app: AppHandle, pin: String) -> Value {
    /* [N80] 对齐 Electron lan:SetPin：PIN 须 ^\d{4,8}$；设置成功审计 lan.setPin（清除不审计） */
    if !pin.is_empty() && !((4..=8).contains(&pin.len()) && pin.chars().all(|c| c.is_ascii_digit())) {
        return json!({"ok": false, "error": "PIN 须为 4-8 位数字"});
    }
    let st = app.state::<AppState>();
    let mut db = st.db.lock_rec();
    let dir = data_dir(&app);
    let salt: String = { let r = rand16_iv(); r.iter().map(|b| format!("{:02x}", b)).collect::<String>() };
    if pin.is_empty() { db.root["settings"]["lan"]["pinHash"] = json!(null); db.root["settings"]["lan"]["pinSalt"] = json!(null); }
    else {
        use scrypt::scrypt;
        let params = match scrypt::Params::new(14, 8, 1, 32) {
            Ok(p) => p,
            Err(e) => { drop(db); return json!({"ok": false, "error": format!("{:?}", e)}); }
        };
        let mut out = [0u8; 32];
        if let Err(e) = scrypt(pin.as_bytes(), salt.as_bytes(), &params, &mut out) {
            drop(db); return json!({"ok": false, "error": format!("{:?}", e)});
        }
        use base64::Engine;
        db.root["settings"]["lan"]["pinHash"] = json!(base64::engine::general_purpose::STANDARD.encode(out));
        db.root["settings"]["lan"]["pinSalt"] = json!(salt);
    }
    st.persist_db(db, &dir);
    if !pin.is_empty() { crate::util::audit(&app, "lan.setPin", ""); }
    json!({"ok": true, "cleared": pin.is_empty()})
}
/* gossip v2 的 Rust 侧并入 B1 批次增量（delta 单播），列 docs/14 B1.1 */
/* [N80] 真流式：spawn curl -N 逐行读 SSE 并实时 emit llm:chunk（补 outbound/key/service 校验与上下文；原整段 output 非流式） */
#[tauri::command]
pub fn analysis_llm_stream(app: AppHandle, service_id: String) -> Value {
    use std::io::{BufRead, BufReader, Read};
    let st = app.state::<AppState>();
    let (endpoint, model, api_key_raw, svc) = {
        let db = st.db.lock_rec();
        let cfg = &db.root["settings"]["llm"];
        let svc = db.root["services"].as_array().and_then(|a| a.iter().find(|s| s["id"].as_str() == Some(service_id.as_str()))).cloned().unwrap_or(Value::Null);
        (cfg["endpoint"].as_str().unwrap_or("").to_string(),
         cfg["model"].as_str().unwrap_or("gpt-4o-mini").to_string(),
         cfg["apiKey"].as_str().unwrap_or("").to_string(), svc)
    };
    let key = crate::util::resolve_secret(&app, &api_key_raw);
    if let Some(err) = llm_endpoint_guard(&app, &svc, &endpoint, &key) { return err; }
    let llm_pin = crate::util::outbound_pin(&app, &endpoint).ok().flatten();
    let valid_id = is_valid_service_id(&service_id);
    let chat_path = crate::util::analysis_dir(&app).join(format!("{}-chat.json", service_id));
    /* [N81] 流式同样加载/裁剪/保存会话历史（对齐 Electron llmChat：12 条 / 8000 字上限） */
    let mut hist: Vec<Value> = if valid_id {
        std::fs::read_to_string(&chat_path).ok().and_then(|s| serde_json::from_str::<Vec<Value>>(&s).ok()).unwrap_or_default()
    } else { Vec::new() };
    hist.retain(|m| m["role"].is_string() && m["content"].is_string());
    while hist.len() >= 12 { hist.remove(0); }
    while !hist.is_empty() {
        let total: usize = hist.iter().map(|m| m["content"].as_str().unwrap_or("").chars().count()).sum();
        if total <= 8000 { break; }
        hist.remove(0);
    }
    let prompt = build_llm_context(&app, &svc);
    let mut messages: Vec<Value> = vec![json!({"role": "user", "content": prompt})];
    messages.extend(hist.iter().cloned());
    let body = json!({"model": model, "temperature": 0.2, "messages": messages, "stream": true}).to_string();
    let mut c = std::process::Command::new("curl");
    c.args(["-sS", "-N", "-m", "120", "--proto", "=http,https", "-H", "Content-Type: application/json"]);
    if !key.is_empty() { c.args(["-H", &format!("Authorization: Bearer {}", key)]); }
    c.args(["--data-binary", &body, &endpoint]);
    crate::util::append_curl_pin(&mut c, llm_pin.as_ref());
    c.stdout(std::process::Stdio::piped()).stderr(std::process::Stdio::piped()).stdin(std::process::Stdio::null());
    let mut child = match c.spawn() { Ok(ch) => ch, Err(e) => return json!({"ok": false, "error": e.to_string()}) };
    let mut joined = String::new();
    let mut count = 0usize;
    if let Some(out) = child.stdout.take() {
        for line in BufReader::new(out).lines().map_while(Result::ok) {
            let trimmed = line.trim();
            let data = match trimmed.strip_prefix("data:") { Some(d) => d.trim(), None => continue };
            if data.is_empty() || data == "[DONE]" { continue; }
            if let Ok(v) = serde_json::from_str::<Value>(data) {
                if let Some(delta) = v["choices"][0]["delta"]["content"].as_str().filter(|s| !s.is_empty()) {
                    joined.push_str(delta);
                    count += 1;
                    crate::util::emit_value(&app, "llm:chunk", json!({"serviceId": service_id, "delta": delta}));
                }
            }
        }
    }
    let mut err_buf = String::new();
    if let Some(mut e) = child.stderr.take() { let _ = e.read_to_string(&mut err_buf); }
    match child.wait() {
        Ok(s) if s.success() => {
            if count == 0 { json!({"ok": false, "error": "无有效流帧"}) }
            else {
                hist.push(json!({"role": "assistant", "content": joined}));
                if hist.len() > 12 { hist.drain(0..hist.len() - 12); }
                if valid_id {
                    let _ = std::fs::create_dir_all(crate::util::analysis_dir(&app));
                    let _ = crate::util::write_json_atomic(&chat_path, &Value::Array(hist));
                }
                after_llm_text(&app, &service_id, &joined);
                json!({"ok": true, "text": joined, "chunks": count, "streamed": true})
            }
        }
        Ok(_) => json!({"ok": false, "error": err_buf.trim().chars().take(200).collect::<String>()}),
        Err(e) => json!({"ok": false, "error": e.to_string()}),
    }
}

#[cfg(test)]
mod fc_tests {
    use super::*;

    /* [FC-2] is_valid_service_id 与 Node isValidServiceId 同语义回归锁 */
    #[test]
    fn is_valid_service_id_matches_node() {
        assert!(is_valid_service_id("0123abcd-4567-89ef"));
        assert!(is_valid_service_id("b1234567"));               /* 8 位下界 */
        assert!(!is_valid_service_id("..\\..\\pwn"));
        assert!(!is_valid_service_id("../../pwn"));
        assert!(!is_valid_service_id("u-abc-123"));             /* 非 hex 字符（含旧 uuid_v4 形态） */
        assert!(!is_valid_service_id("abc"));                   /* 过短 */
        assert!(!is_valid_service_id(&"a".repeat(65)));         /* 过长 */
        assert!(!is_valid_service_id(""));
    }

    /* [FC-4] 导出掩码与 Node SECRET_PATHS 同清单：凭据置空、非凭据保留 */
    #[test]
    fn mask_root_credentials_blanks_and_preserves() {
        let mut root = json!({
            "settings": {
                "sync": { "password": "REALPW", "url": "https://dav" },
                "update": { "ghToken": "github_pat_REALPAT" },
                "market": { "token": "MARKETTOK", "url": "https://market" },
                "federation": { "secret": "PSK", "manual": [{ "url": "https://p", "token": "PEERTOK" }] },
                "api": { "token": "APITOK" }
            },
            "services": [{ "id": "svc-1", "name": "n" }]
        });
        mask_root_credentials(&mut root);
        let st = &root["settings"];
        assert_eq!(st["sync"]["password"], json!(""));
        assert_eq!(st["sync"]["url"], json!("https://dav"));
        assert_eq!(st["update"]["ghToken"], json!(""));
        assert_eq!(st["market"]["token"], json!(""));
        assert_eq!(st["market"]["url"], json!("https://market"));
        assert_eq!(st["federation"]["secret"], json!(""));
        assert_eq!(st["federation"]["manual"][0]["token"], json!(""));
        assert_eq!(st["federation"]["manual"][0]["url"], json!("https://p"));
        assert_eq!(st["api"]["token"], json!(""));
        assert_eq!(root["services"][0]["id"], json!("svc-1"));   /* 非凭据面不动 */
    }

    #[test]
    fn resolve_lang_matches_electron_semantics() {
        assert_eq!(resolve_lang(Some("en"), Some("zh-CN")), "en");
        assert_eq!(resolve_lang(Some("zh-CN"), Some("en-US")), "zh-CN");
        assert_eq!(resolve_lang(Some("zh"), None), "zh-CN");
        assert_eq!(resolve_lang(Some("system"), Some("zh-TW")), "zh-CN");
        assert_eq!(resolve_lang(Some("system"), Some("en-US")), "en");
        assert_eq!(resolve_lang(None, Some("en_GB.UTF-8")), "en");
        assert_eq!(resolve_lang(None, None), "zh-CN");      /* 无 locale 信息：保持原默认 */
    }

    /* [N79] normalize_workspace 与 Node normalize-lib.normalizeWorkspace 同语义回归锁 */
    #[test]
    fn normalize_workspace_matches_node() {
        let w = crate::util::normalize_workspace(&json!({
            "id": "not a safe id!", "name": "  工作区  ", "query": "node", "tagFilter": "api",
            "statusFilter": "stopped", "layout": "list"
        }));
        assert_ne!(w["id"], json!("not a safe id!"));
        assert!(is_valid_service_id(w["id"].as_str().unwrap()));
        assert_eq!(w["name"], json!("工作区"));
        assert_eq!(w["statusFilter"], json!("stopped"));
        assert_eq!(w["layout"], json!("list"));
        let keep = crate::util::normalize_workspace(&json!({
            "id": "0123abcd-4567-89ef", "name": "ws", "statusFilter": "bogus", "layout": "weird"
        }));
        assert_eq!(keep["id"], json!("0123abcd-4567-89ef"));
        assert_eq!(keep["statusFilter"], json!("all"));
        assert_eq!(keep["layout"], json!("grid"));
        let bare = crate::util::normalize_workspace(&json!({}));
        assert_eq!(bare["name"], json!(""));
        assert_eq!(bare["query"], json!(""));
        assert_eq!(bare["tagFilter"], json!(""));
        assert_eq!(bare["statusFilter"], json!("all"));
        assert_eq!(bare["layout"], json!("grid"));
        assert!(is_valid_service_id(bare["id"].as_str().unwrap()));
    }

    /* [N79] 依赖闭包与级联停止计划对齐 Electron depClosure/cascadeStop */
    #[test]
    fn dep_closure_and_cascade_plan_match_electron() {
        let services = vec![
            json!({"id": "a0000001", "name": "a", "dependsOn": ["b0000002"]}),
            json!({"id": "b0000002", "name": "b", "dependsOn": ["c0000003", "d0000004"]}),
            json!({"id": "c0000003", "name": "c", "dependsOn": []}),
            json!({"id": "d0000004", "name": "d", "dependsOn": [], "archived": true}),
            json!({"id": "e0000005", "name": "e", "dependsOn": ["a0000001"]}),
            json!({"id": "f0000006", "name": "f", "dependsOn": ["e0000005"]}),
        ];
        let ids = |list: Vec<Value>| list.iter().map(|s| s["id"].as_str().unwrap().to_string()).collect::<Vec<_>>();
        let closure = ids(crate::util::dep_closure(&services, "a0000001"));
        assert!(closure.contains(&"a0000001".to_string()));
        assert!(closure.contains(&"b0000002".to_string()));
        assert!(closure.contains(&"c0000003".to_string()));
        assert!(!closure.contains(&"d0000004".to_string()));   /* 已归档依赖跳过 */
        assert!(!closure.contains(&"e0000005".to_string()));   /* 仅依赖方向 */
        assert!(!closure.contains(&"f0000006".to_string()));
        let (order, cycle) = crate::util::topo_sort(&crate::util::dep_closure(&services, "a0000001"));
        assert!(!cycle);
        let pos = |id: &str| order.iter().position(|x| x == id).unwrap();
        assert!(pos("c0000003") < pos("b0000002"));
        assert!(pos("b0000002") < pos("a0000001"));

        let running: Vec<String> = ["a0000001", "b0000002", "e0000005", "f0000006"].iter().map(|s| s.to_string()).collect();
        let (dependents, stop_order) = crate::util::cascade_stop_plan(&services, &running, "a0000001");
        assert_eq!(dependents.len(), 2);
        assert!(dependents.contains(&"e0000005".to_string()));
        assert!(dependents.contains(&"f0000006".to_string()));   /* 传递依赖方（e→f） */
        assert!(!dependents.contains(&"b0000002".to_string()));  /* 依赖方方向相反 */
        let spos = |id: &str| stop_order.iter().position(|x| x == id).unwrap();
        assert!(spos("f0000006") < spos("e0000005"));
        assert!(spos("e0000005") < spos("a0000001"));
        assert_eq!(stop_order.len(), 3);
        /* 未运行的依赖方不计入也不进入停止序列 */
        let running2: Vec<String> = ["a0000001", "e0000005"].iter().map(|s| s.to_string()).collect();
        let (deps2, plan2) = crate::util::cascade_stop_plan(&services, &running2, "a0000001");
        assert_eq!(deps2, vec!["e0000005".to_string()]);
        assert_eq!(plan2, vec!["e0000005".to_string(), "a0000001".to_string()]);
        /* 环检测：相互依赖 */
        let cyclic = vec![
            json!({"id": "a0000001", "dependsOn": ["b0000002"]}),
            json!({"id": "b0000002", "dependsOn": ["a0000001"]}),
        ];
        assert!(crate::util::topo_sort(&crate::util::dep_closure(&cyclic, "a0000001")).1);
    }

    /* [N93] 热键绑定与 Electron rebuildShortcuts 同语义：固定三动作顺序、enabled/accel JS 真值、未知键忽略 */
    #[test]
    fn hotkey_bindings_match_electron_rebuild_shortcuts() {
        let def = hotkey_bindings(&Value::Null);
        assert_eq!(def, vec![
            ("toggleWindow".to_string(), "Ctrl+Alt+M".to_string()),
            ("startAll".to_string(), "Ctrl+Alt+A".to_string()),
        ]);
        let raw = json!({
            "toggleWindow": {"enabled": true, "accel": "A1"},
            "startAll": {"enabled": false, "accel": "A2"},
            "stopAll": {"enabled": true, "accel": "Ctrl+Alt+Bad"},
            "extra": {"enabled": true, "accel": "Ctrl+Alt+E"}
        });
        assert_eq!(hotkey_bindings(&raw), vec![
            ("toggleWindow".to_string(), "A1".to_string()),
            ("stopAll".to_string(), "Ctrl+Alt+Bad".to_string()),
        ], "固定动作顺序且忽略未知键");
        let raw2 = json!({
            "toggleWindow": {"enabled": "yes", "accel": "  "},
            "startAll": {"enabled": 0, "accel": "Ctrl+Alt+A"},
            "stopAll": {"accel": "Ctrl+Alt+S"}
        });
        assert!(hotkey_bindings(&raw2).is_empty(), "enabled/accel 按 JS 真值且省略 enabled 视为禁用（Electron !cfg.enabled）");
    }
    /* [N93] 分派与注册一致：仅启用且匹配的动作派发；禁用动作不派发 */
    #[test]
    fn hotkey_action_for_matches_rebuild_shortcuts_dispatch() {
        let b = hotkey_bindings(&json!({
            "toggleWindow": {"enabled": true, "accel": "Ctrl+Alt+M"},
            "startAll": {"enabled": true, "accel": "Ctrl+Alt+A"},
            "stopAll": {"enabled": true, "accel": "Ctrl+Alt+S"}
        }));
        let sc = |s: &str| s.parse::<tauri_plugin_global_shortcut::Shortcut>().unwrap();
        assert_eq!(hotkey_action_for(&b, &sc("Ctrl+Alt+M")).as_deref(), Some("toggleWindow"));
        assert_eq!(hotkey_action_for(&b, &sc("Ctrl+Alt+A")).as_deref(), Some("startAll"));
        assert_eq!(hotkey_action_for(&b, &sc("Ctrl+Alt+S")).as_deref(), Some("stopAll"));
        assert_eq!(hotkey_action_for(&b, &sc("Ctrl+Alt+X")), None);
        let off = hotkey_bindings(&json!({"startAll": {"enabled": false, "accel": "Ctrl+Alt+A"}}));
        assert_eq!(hotkey_action_for(&off, &sc("Ctrl+Alt+A")), None, "禁用动作不派发");
    }
}
