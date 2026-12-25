/* N76：Tauri 剩余命令（自检/示例/迁移/同步/联邦/Agent/LAN/更新/保存/日历/quorum 等）。
   与 Electron 领域服务脚本同语义，仅用既有依赖。 */
use crate::core::{arr_mut_of, arr_of, MutexExt};
use crate::util::{self, as_truthy};
use crate::{runtime, AppState};
use serde_json::{json, Map, Value};
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Mutex, OnceLock};
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager};

/* ================= 通用 ================= */
pub fn data_dir(app: &AppHandle) -> PathBuf { util::data_dir(app) }

fn home_dir() -> PathBuf {
    std::env::var_os("USERPROFILE").or_else(|| std::env::var_os("HOME"))
        .map(PathBuf::from).unwrap_or_else(|| PathBuf::from("."))
}
fn downloads_dir() -> PathBuf {
    let cand = home_dir().join("Downloads");
    if cand.is_dir() { cand } else { home_dir() }
}
pub(crate) fn scripts_dir() -> Option<PathBuf> {
    let p = Path::new(env!("CARGO_MANIFEST_DIR")).parent().map(|x| x.join("scripts"));
    if let Some(p) = &p { if p.is_dir() { return Some(p.clone()); } }
    let cwd = std::env::current_dir().ok()?.join("scripts");
    if cwd.is_dir() { Some(cwd) } else { None }
}
fn e2e_enabled() -> bool {
    matches!(std::env::var("LSM_E2E"), Ok(v) if !v.is_empty() && v != "0")
}

fn read_log_stream<R: std::io::Read + Send + 'static>(app: AppHandle, service_id: String, stream: &'static str, pipe: R) {
    std::thread::spawn(move || {
        let r = BufReader::new(pipe);
        for line in r.lines().map_while(Result::ok) {
            crate::fts::log_append(&app, &service_id, stream, &line);
        }
    });
}
fn spawn_stream_logs(app: AppHandle, program: &str, args: Vec<String>, cwd: Option<String>, service_id: String) -> Result<(), String> {
    let mut c = util::command(program);
    c.args(&args);
    if let Some(dir) = cwd.as_deref() {
        let p = Path::new(dir);
        if p.is_dir() { c.current_dir(p); }
    }
    c.stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped());
    let mut child = c.spawn().map_err(|e| e.to_string())?;
    if let Some(p) = child.stdout.take() { read_log_stream(app.clone(), service_id.clone(), "stdout", p); }
    if let Some(p) = child.stderr.take() { read_log_stream(app.clone(), service_id.clone(), "stderr", p); }
    Ok(())
}

/* ================= 自检 / 示例 / 迁移 / E2E 种子 ================= */
pub fn selfcheck_inner(app: &AppHandle) -> Value {
    let db = { let st = app.state::<AppState>(); let r = st.db.lock_rec().root.clone(); r };
    let pwsh = util::which("pwsh").or_else(|| {
        if cfg!(windows) && Path::new("C:\\Program Files\\PowerShell\\7\\pwsh.exe").exists() {
            Some("C:\\Program Files\\PowerShell\\7\\pwsh.exe".into())
        } else { None }
    });
    let python = util::which("python").or_else(|| util::which("python3"));
    let ollama_ok = util::curl_http("GET", "http://localhost:11434/api/tags", &[], None, 1, 65536, false)
        .map(|(s, _)| (200..300).contains(&s)).unwrap_or(false);
    let wsl = if cfg!(windows) { json!(util::which("wsl")) } else { Value::Null };
    json!({
        "time": util::iso_now(), "platform": util::platform_name(), "arch": util::arch_name(),
        "version": env!("CARGO_PKG_VERSION"), "node": util::which("node"), "npm": util::which("npm"),
        "git": util::which("git"), "docker": util::which("docker"), "wsl": wsl,
        "ssh": util::which("ssh"), "gh": util::which("gh"), "pwsh": pwsh, "python": python,
        "pty": true, "fts": crate::fts::is_ready(app), "terminals": arr_of(&db, "terminals").len(), "curl": util::which("curl"),
        "ollama": if ollama_ok { json!("http://localhost:11434/v1") } else { Value::Null }
    })
}

fn save_service_direct(app: &AppHandle, svc: &Value) -> Value {
    let st = app.state::<AppState>();
    let mut db = st.db.lock_rec();
    let now = util::now_ms();
    let mut base = json!({
        "id": util::uuid(), "icon": {"type": "letter", "value": ""}, "color": "", "type": "generic",
        "commands": [], "pinned": false, "archived": false, "note": "", "tags": [], "openUrl": "",
        "dependsOn": [], "health": {"type": "none", "port": "", "path": "/", "interval": 5, "timeout": 120, "pluginName": ""},
        "autoRestart": {"enabled": false, "maxRetries": 3, "backoffSec": 5}, "env": [], "host": "local",
        "remote": {"sshUser": "", "sshHost": "", "sshPort": 22, "path": ""}, "graph": null,
        "createdAt": now, "updatedAt": now
    });
    if let Some(o) = svc.as_object() { for (k, v) in o { base[k.as_str()] = v.clone(); } }
    let id = svc["id"].as_str().filter(|s| !s.is_empty()).map(String::from).unwrap_or_else(util::uuid);
    base["id"] = json!(id);
    crate::core::normalize_service(&mut base);
    let mut arr = arr_of(&db.root, "services").to_vec();
    arr.push(base.clone());
    if util::services_have_cycle(&arr) {
        return json!({"ok": false, "error": "依赖关系存在循环，无法保存"});
    }
    db.root["services"] = json!(arr);
    let dir = util::data_dir(app);
    st.persist_db(db, &dir);
    json!({"ok": true, "service": base})
}

fn write_example_project(dir: &Path, files: &[(&str, &str)]) -> Result<(), String> {
    std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    for (name, content) in files {
        std::fs::write(dir.join(name), content).map_err(|e| e.to_string())?;
    }
    Ok(())
}

pub fn examples_create_inner(app: &AppHandle, p_raw: Value) -> Value {
    let parent = match p_raw.as_str().filter(|s| !s.is_empty()) {
        Some(p) => p.to_string(),
        None => return json!({"ok": false, "error": "请提供有效的目录路径"}),
    };
    match std::fs::metadata(&parent) {
        Err(_) => return json!({"ok": false, "error": "无法访问该目录（权限不足或不存在）"}),
        Ok(m) if !m.is_dir() => return json!({"ok": false, "error": "路径不是文件夹"}),
        _ => {}
    }
    let parent_path = Path::new(&parent);
    let mut created: Vec<String> = Vec::new();
    if util::which("node").is_some() {
        let dir = parent_path.join("hello-node");
        let pkg = serde_json::to_string_pretty(&json!({"name": "hello-node", "version": "1.0.0", "scripts": {"start": "node index.js"}})).unwrap_or_default();
        let index = "const http = require('http');\nhttp.createServer((q, s) => { s.end('LSM example: hello from node\\n'); }).listen(3100, () => console.log('listening on http://localhost:3100'));\n";
        if write_example_project(&dir, &[("package.json", &pkg), ("index.js", index)]).is_ok() {
            let r = save_service_direct(app, &json!({
                "name": "LSM 示例 · hello-node", "path": dir.to_string_lossy(), "type": "node",
                "commands": [{"id": util::uuid(), "name": "启动", "cmd": "node index.js", "cmdType": "npm", "terminalId": "", "enabled": true, "exec": "and"}],
                "health": {"type": "http", "port": 3100, "path": "/"}, "note": "v6 首启向导创建的示例服务"
            }));
            if r["ok"] == json!(true) { created.push("hello-node".into()); }
        }
    }
    let py = util::which("python").or_else(|| util::which("python3"));
    if py.is_some() {
        let dir = parent_path.join("hello-python");
        let app_py = "from http.server import BaseHTTPRequestHandler, HTTPServer\n\nclass H(BaseHTTPRequestHandler):\n    def do_GET(self):\n        self.send_response(200); self.end_headers(); self.wfile.write(b'LSM example: hello from python\\n')\n\nHTTPServer(('127.0.0.1', 3200), H).serve_forever()\n";
        if write_example_project(&dir, &[("app.py", app_py)]).is_ok() {
            let cmd = if util::which("python").is_some() { "python app.py" } else { "python3 app.py" };
            let r = save_service_direct(app, &json!({
                "name": "LSM 示例 · hello-python", "path": dir.to_string_lossy(), "type": "python",
                "commands": [{"id": util::uuid(), "name": "启动", "cmd": cmd, "cmdType": "python", "terminalId": "", "enabled": true, "exec": "and"}],
                "health": {"type": "http", "port": 3200, "path": "/"}, "note": "v6 首启向导创建的示例服务"
            }));
            if r["ok"] == json!(true) { created.push("hello-python".into()); }
        }
    }
    util::audit(app, "examples.create", &created.join(","));
    json!({"ok": true, "created": created, "dir": parent})
}

pub fn migrate_scan_inner(p_raw: Value) -> Value {
    let p = util::sanitize_value(&p_raw);
    let kind = p["kind"].as_str().unwrap_or("");
    let arg = p["path"].as_str().unwrap_or("");
    if kind.is_empty() { return json!({"ok": false, "error": "请提供路径"}); }
    let target = if !arg.is_empty() { arg.to_string() } else {
        match kind {
            "pm2-dump" => home_dir().join(".pm2").join("dump.pm2").to_string_lossy().to_string(),
            "systemd" if cfg!(target_os = "linux") => "/etc/systemd/system".to_string(),
            _ => String::new(),
        }
    };
    if matches!(kind, "pm2-ecosystem" | "compose" | "supervisor") && target.is_empty() {
        return json!({"ok": false, "error": "请提供路径"});
    }
    let script = match scripts_dir() { Some(s) => s.join("migrate-parse.js"), None => return json!({"ok": false, "error": "找不到迁移解析脚本"}) };
    let node = match util::which("node").or_else(|| util::which("node.exe")) { Some(n) => n, None => return json!({"ok": false, "error": "未找到 node，无法解析迁移配置"}) };
    let out = util::command(&node).arg(&script).arg(kind).arg(&target).stdin(Stdio::null()).output();
    match out {
        Ok(o) => match serde_json::from_slice::<Value>(&o.stdout) {
            Ok(v) => v,
            Err(_) => json!({"ok": false, "error": String::from_utf8_lossy(&o.stderr).trim().chars().take(300).collect::<String>()}),
        },
        Err(e) => json!({"ok": false, "error": e.to_string()}),
    }
}

pub fn migrate_import_inner(app: &AppHandle, p_raw: Value) -> Value {
    let p = util::sanitize_value(&p_raw);
    let items = p["items"].as_array().cloned().unwrap_or_default();
    let mut n = 0;
    for it in &items {
        let name = match it["name"].as_str() { Some(s) if !s.is_empty() => util::truncate_chars(s, 60), _ => continue };
        let cwd = match it["cwd"].as_str() { Some(s) if !s.is_empty() => s.to_string(), _ => continue };
        let cmd = match it["cmd"].as_str() { Some(s) if !s.is_empty() => s.to_string(), _ => continue };
        let ty = it["type"].as_str().unwrap_or("generic");
        let health = match it["port"].as_u64() {
            Some(port) => json!({"type": "tcp", "port": port, "path": "/"}),
            None => json!({"type": "none"}),
        };
        let r = save_service_direct(app, &json!({
            "name": name, "path": cwd, "type": ty,
            "commands": [{"id": util::uuid(), "name": "启动", "cmd": cmd, "cmdType": "generic", "terminalId": "", "enabled": true, "exec": "and"}],
            "note": format!("导入自 {}", it["source"].as_str().unwrap_or("")), "health": health
        }));
        if r["ok"] == json!(true) { n += 1; }
    }
    util::audit(app, "migrate.import", &format!("{}/{}", n, items.len()));
    json!({"ok": true, "n": n})
}

pub fn e2e_seed_inner(app: &AppHandle, p: Value) -> Value {
    if !e2e_enabled() { return Value::Null; }
    let ps = util::sanitize_value(&p);
    let mut svc = json!({"name": "e2e-service", "path": std::env::temp_dir().to_string_lossy(),
        "commands": [{"id": util::uuid(), "cmd": "echo hi", "cmdType": "generic", "enabled": true, "exec": "and"}]});
    if let Some(o) = ps.as_object() {
        if !o.is_empty() {
            for (k, v) in o { svc[k.as_str()] = v.clone(); }
        }
    }
    save_service_direct(app, &svc)
}
pub fn e2e_seed_proposals_inner(app: &AppHandle, p_raw: Value) -> Value {
    if !e2e_enabled() { return Value::Null; }
    let p = util::sanitize_value(&p_raw);
    let n = p["n"].as_i64().unwrap_or(2).clamp(0, 10);
    let st = app.state::<AppState>();
    let mut db = st.db.lock_rec();
    let sid = arr_of(&db.root, "services").iter().find(|s| !s["archived"].as_bool().unwrap_or(false))
        .and_then(|s| s["id"].as_str()).unwrap_or("x").to_string();
    let now = util::now_ms();
    let arr = arr_mut_of(&mut db.root, "agentProposals");
    for i in 0..n {
        arr.insert(0, json!({"id": format!("e2ep{}-{}", i, now), "action": "restart", "serviceId": sid,
            "reason": "e2e batch", "dryDesc": format!("e2e proposal {}", i), "status": "pending", "ts": now}));
    }
    let dir = util::data_dir(app);
    st.persist_db(db, &dir);
    json!({"ok": true, "n": n})
}

pub fn e2e_bench_logs_inner(app: &AppHandle, p_raw: Value) -> Value {
    if !e2e_enabled() { return Value::Null; }
    let ps = util::sanitize_value(&p_raw);
    let n = ps["n"].as_i64().unwrap_or(100).clamp(1, 5000);
    let sid = ps["serviceId"].as_str().map(|s| s.chars().take(64).collect::<String>())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| format!("e2e-bench-{}", util::uuid().chars().take(8).collect::<String>()));
    for i in 0..n {
        let stream = if i % 5 == 0 { "stderr" } else { "stdout" };
        crate::fts::log_append(app, &sid, stream, &format!("[bench] line {} ok", i));
    }
    json!({"ok": true, "serviceId": sid, "n": n})
}

/* ================= 分析 / API ================= */
pub fn analysis_llm_reset_inner(app: &AppHandle, service_id: &str) -> Value {
    if crate::commands::is_valid_service_id(service_id) {
        let _ = std::fs::remove_file(util::analysis_dir(app).join(format!("{}-chat.json", service_id)));
    }
    json!({"ok": true})
}
pub fn api_regen_inner(app: &AppHandle) -> Value {
    let st = app.state::<AppState>();
    let mut db = st.db.lock_rec();
    db.root["settings"]["api"]["token"] = json!(util::hex_of(&util::random_bytes(16)));
    let dir = util::data_dir(app);
    st.persist_db(db, &dir);
    crate::runtime::restart_api(app);
    json!({"ok": true})
}

/* ================= 保险库：迁移凭据 ================= */
fn secret_paths_migratable() -> Vec<&'static [&'static str]> {
    util::SECRET_PATHS.iter().copied().filter(|p| !matches!(p[0], "api" | "lan" | "federation")).collect()
}
fn get_path_mut<'a>(mut v: &'a mut Value, path: &[&str]) -> Option<&'a mut Value> {
    for k in path { v = v.get_mut(*k)?; }
    Some(v)
}
pub fn vault_migrate_credentials_inner(app: &AppHandle) -> Value {
    let st = app.state::<AppState>();
    let st_vault = st.vault.lock_rec();
    if st_vault.key.is_none() { return json!({"ok": false, "error": "已锁定"}); }   /* [N79] 对齐 va.locked */
    drop(st_vault);
    let mut moved = 0;
    let settings_snapshot = { let db = st.db.lock_rec(); db.root["settings"].clone() };
    let mut new_settings = settings_snapshot.clone();
    let mut secrets: Vec<(String, String)> = Vec::new();
    for path in secret_paths_migratable() {
        let last = *path.last().unwrap_or(&"");
        let cur = get_path_mut(&mut new_settings, path).map(|v| v.clone());
        if let Some(v) = cur {
            let old = match v { Value::String(s) => s, _ => continue };
            if old.is_empty() || old.starts_with("${SECRET:") { continue; }
            let name = path.join(".");
            secrets.push((name.clone(), old));
            if let Some(target) = get_path_mut(&mut new_settings, path) { *target = json!(format!("${{SECRET:{}}}", name)); }
            moved += 1;
        }
    }
    if moved == 0 { return json!({"ok": true, "moved": 0}); }
    {
        let mut v = st.vault.lock_rec();
        if let Some(o) = v.data.get_mut("secrets").and_then(|s| s.as_object_mut()) {
            for (name, val) in &secrets { o.insert(name.clone(), json!(val)); }
        } else {
            let mut m = Map::new();
            for (name, val) in &secrets { m.insert(name.clone(), json!(val)); }
            v.data["secrets"] = Value::Object(m);
        }
        if let Err(e) = crate::commands::persist_vault(app, &v) {
            return json!({"ok": false, "error": e});
        }
    }
    {
        let mut db = st.db.lock_rec();
        db.root["settings"] = new_settings;
        util::audit_root(&mut db.root, "vault.migrate", &moved.to_string());
        let dir = util::data_dir(app);
        st.persist_db(db, &dir);
    }
    json!({"ok": true, "moved": moved})
}

/* ================= WebDAV 同步 ================= */
fn sync_auth_header(app: &AppHandle) -> Option<(String, String)> {
    let (username, password_raw) = {
        let st = app.state::<AppState>();
        let db = st.db.lock_rec();
        let s = &db.root["settings"]["sync"];
        (s["username"].as_str().unwrap_or("").to_string(), s["password"].as_str().unwrap_or("").to_string())
    };
    if username.is_empty() { return None; }
    let password = util::resolve_secret(app, &password_raw);
    use base64::Engine;
    let token = base64::engine::general_purpose::STANDARD.encode(format!("{}:{}", username, password));
    Some(("Authorization".into(), format!("Basic {}", token)))
}
fn sync_url(app: &AppHandle) -> String {
    let raw = { let st = app.state::<AppState>(); let db = st.db.lock_rec(); db.root["settings"]["sync"]["url"].as_str().unwrap_or("").trim().to_string() };
    let base = raw.trim_end_matches('/').to_string();
    if base.is_empty() { String::new() } else { format!("{}/data.json", base) }
}
fn enqueue_sync(app: &AppHandle, target: &str, error: &str) {
    let st = app.state::<AppState>();
    let queue = {
        let mut db = st.db.lock_rec();
        let arr = arr_mut_of(&mut db.root, "syncQueue");
        arr.retain(|q| q["target"].as_str() != Some(target));
        arr.push(json!({"target": target, "ts": util::now_ms(), "error": util::truncate_chars(error, 200)}));
        if arr.len() > 4 { let drop_n = arr.len() - 4; arr.drain(0..drop_n); }
        let q = arr.clone();
        let dir = util::data_dir(app);
        st.persist_db(db, &dir);
        q
    };
    util::emit_value(app, "sync:queue", queue);
}
pub fn sync_push_inner(app: &AppHandle) -> Value {
    let url = sync_url(app);
    if url.is_empty() { return json!({"ok": false, "error": "同步失败：未配置 URL"}); }
    if !util::outbound_ok(app, &url) { return json!({"ok": false, "error": "同步失败：URL 不允许（协议须 http/https 且不含凭据）"}); }
    let body = serde_json::to_string_pretty(&util::masked_root(app)).unwrap_or_default();
    let mut headers = vec![("Content-Type".to_string(), "application/json".to_string())];
    if let Some(h) = sync_auth_header(app) { headers.push(h); }
    match util::curl_http_safe(app, "PUT", &url, &headers, Some(&body), 30, 16 * 1024 * 1024, false) {
        Ok((s, _)) if (200..300).contains(&s) => { util::audit(app, "sync.push", ""); json!({"ok": true}) }
        Ok((s, _)) => json!({"ok": false, "error": format!("同步失败：HTTP {}", s)}),
        Err(e) => json!({"ok": false, "error": format!("同步失败：{}", e)}),
    }
}
pub fn apply_imported_data(app: &AppHandle, imported_raw: &Value) -> Value {
    if !imported_raw.is_object() { return json!({"ok": false, "error": "invalid backup"}); }
    let imported = util::sanitize_value(imported_raw);
    if !imported["services"].is_array() && !imported["terminals"].is_array() {
        return json!({"ok": false, "error": "invalid backup"});
    }
    let st = app.state::<AppState>();
    let mut db = st.db.lock_rec();
    let mut add_s = 0usize;
    let mut upd_s = 0usize;
    let mut add_t = 0usize;
    let backup_services = arr_of(&db.root, "services").to_vec();
    let mut services = backup_services.clone();
    for s in imported["services"].as_array().cloned().unwrap_or_default() {
        if !s.is_object() || s["path"].as_str().map(|p| p.is_empty()).unwrap_or(true) { continue; }
        let mut sv = s.clone();
        let id_ok = sv["id"].as_str().map(crate::commands::is_valid_service_id).unwrap_or(false);
        if !id_ok { sv["id"] = json!(util::uuid()); }
        crate::core::normalize_service(&mut sv);
        if let Some(i) = services.iter().position(|x| x["id"] == sv["id"]) {
            let mut merged = services[i].clone();
            if let Some(o) = sv.as_object() {
                for (k, v) in o { merged[k.as_str()] = v.clone(); }
            }
            services[i] = merged;
            upd_s += 1;
        } else {
            services.push(sv);
            add_s += 1;
        }
    }
    if util::services_have_cycle(&services) {
        drop(backup_services);
        return json!({"ok": false, "error": "依赖关系存在循环，无法保存"});
    }
    db.root["services"] = json!(services);
    let mut terminals = arr_of(&db.root, "terminals").to_vec();
    for tm in imported["terminals"].as_array().cloned().unwrap_or_default() {
        if !tm.is_object() || tm["path"].as_str().map(|p| p.is_empty()).unwrap_or(true) { continue; }
        let mut tmv = tm.clone();
        let id_ok = tmv["id"].as_str().map(crate::commands::is_valid_service_id).unwrap_or(false);
        if !id_ok { tmv["id"] = json!(util::uuid()); }
        let exists = terminals.iter().any(|x| x["id"] == tmv["id"] || (x["path"].as_str().is_some() && x["path"] == tmv["path"]));
        if !exists { terminals.push(tmv); add_t += 1; }
    }
    db.root["terminals"] = json!(terminals);
    let mut profiles = arr_of(&db.root, "profiles").to_vec();
    for p in imported["profiles"].as_array().cloned().unwrap_or_default() {
        let ok = p.is_object() && p["id"].as_str().map(|s| !s.is_empty()).unwrap_or(false) && p["name"].as_str().map(|s| !s.is_empty()).unwrap_or(false);
        if !ok { continue; }
        if !profiles.iter().any(|x| x["id"] == p["id"]) { profiles.push(util::normalize_profile(&p)); }
    }
    db.root["profiles"] = json!(profiles);
    if imported["settings"].is_object() {
        let cur = db.root["settings"].clone();
        let snap = util::snapshot_secrets(&cur);
        let mut merged = util::merge_shallow(&cur, &imported["settings"]);
        util::restore_secrets(&mut merged, &snap);
        db.root["settings"] = merged;
    }
    util::audit_root(&mut db.root, "data.import", &format!("+{}/~{}", add_s, upd_s));
    let dir = util::data_dir(app);
    st.persist_db(db, &dir);
    json!({"ok": true, "added": add_s, "updated": upd_s, "terminals": add_t})
}
pub fn sync_pull_inner(app: &AppHandle) -> Value {
    let url = sync_url(app);
    if url.is_empty() { return json!({"ok": false, "error": "同步失败：未配置 URL"}); }
    if !util::outbound_ok(app, &url) { return json!({"ok": false, "error": "同步失败：URL 不允许（协议须 http/https 且不含凭据）"}); }
    let mut headers = Vec::new();
    if let Some(h) = sync_auth_header(app) { headers.push(h); }
    match util::curl_http_safe(app, "GET", &url, &headers, None, 30, 16 * 1024 * 1024, false) {
        Ok((s, body)) if (200..300).contains(&s) => {
            let imported: Value = match serde_json::from_slice(&body) { Ok(v) => v, Err(e) => return json!({"ok": false, "error": e.to_string()}) };
            let r = apply_imported_data(app, &imported);
            if r["ok"] == json!(true) {
                let st = app.state::<AppState>();
                let mut db = st.db.lock_rec();
                crate::config::snapshot_config_base(&mut db.root);
                let dir = util::data_dir(app);
                st.persist_db(db, &dir);
                util::audit(app, "sync.pull", "");
            }
            r
        }
        Ok((s, _)) => json!({"ok": false, "error": format!("同步失败：HTTP {}", s)}),
        Err(e) => {
            enqueue_sync(app, "webdav", &e);
            json!({"ok": false, "error": format!("同步失败：{}", e)})
        }
    }
}
pub fn sync_retry_now_inner(app: &AppHandle) -> Value {
    let queue: Vec<Value> = { let st = app.state::<AppState>(); let db = st.db.lock_rec(); arr_of(&db.root, "syncQueue").to_vec() };
    let mut results = Vec::new();
    for q in &queue {
        let target = q["target"].as_str().unwrap_or("");
        let r = match target {
            "git" => crate::config::config_push(app, false),
            "svc" => crate::config::cfgsvc_push(app),
            _ => sync_push_inner(app),
        };
        results.push(json!({"target": target, "ok": r["ok"] == json!(true)}));
    }
    let ok_targets: Vec<String> = results.iter().filter(|r| r["ok"] == json!(true))
        .filter_map(|r| r["target"].as_str().map(String::from)).collect();
    let st = app.state::<AppState>();
    let new_queue = {
        let mut db = st.db.lock_rec();
        let arr = arr_mut_of(&mut db.root, "syncQueue");
        arr.retain(|q| !q["target"].as_str().map(|t| ok_targets.iter().any(|x| x == t)).unwrap_or(false));
        let q = arr.clone();
        let dir = util::data_dir(app);
        st.persist_db(db, &dir);
        q
    };
    util::emit_value(app, "sync:queue", new_queue);
    json!({"ok": true, "results": results})
}

/* ================= Docker 动作 ================= */
pub fn docker_action_inner(app: &AppHandle, service_id: &str, action: &str) -> Value {
    let svc = {
        let st = app.state::<AppState>();
        let db = st.db.lock_rec();
        arr_of(&db.root, "services").iter().find(|s| s["id"].as_str() == Some(service_id)).cloned()
    };
    let svc = match svc { Some(s) => s, None => return json!({"ok": false, "error": "服务不存在"}) };
    let cmd = match action {
        "up" => "docker compose up -d",
        "down" => "docker compose down",
        "restart" => "docker compose restart",
        "logs" => "docker compose logs -f --tail=200",
        _ => return json!({"ok": false, "error": "unknown action"}),
    };
    let _ = crate::fts::log_append(app, service_id, "system", &format!("$ {}", cmd));
    let cwd = svc["path"].as_str().map(String::from);
    let res = if cfg!(windows) {
        spawn_stream_logs(app.clone(), "cmd.exe", vec!["/d".into(), "/c".into(), format!("chcp 65001>nul & {}", cmd)], cwd, service_id.to_string())
    } else {
        spawn_stream_logs(app.clone(), "bash", vec!["-lc".into(), cmd.to_string()], cwd, service_id.to_string())
    };
    match res { Ok(_) => json!({"ok": true}), Err(e) => json!({"ok": false, "error": e}) }
}

/* ================= 联邦 ================= */
pub fn fed_self_name(app: &AppHandle) -> String { crate::fed::self_name(app) }
fn fed_domain(app: &AppHandle) -> String {
    let st = app.state::<AppState>(); let db = st.db.lock_rec();
    db.root["settings"]["federation"]["domain"].as_str().unwrap_or("").trim().to_string()
}
fn fed_secret_has(app: &AppHandle) -> bool {
    let raw = { let st = app.state::<AppState>(); let db = st.db.lock_rec(); db.root["settings"]["federation"]["secret"].as_str().unwrap_or("").to_string() };
    !util::resolve_secret(app, &raw).is_empty()
}
pub fn fed_list(app: &AppHandle) -> Vec<Value> {
    let _ = crate::fed::ensure_identity(app);
    let (manual, peers, secret_known) = {
        let st = app.state::<AppState>();
        let db = st.db.lock_rec();
        let manual = db.root["settings"]["federation"]["manual"].as_array().cloned().unwrap_or_default();
        drop(db);
        let peers: Vec<(String, String, String, String, Option<u64>, i64)> = st.fed.peers.lock_rec().iter()
            .map(|(id, (name, host, version, api_port, last_seen))| (id.clone(), name.clone(), host.clone(), version.clone(), *api_port, *last_seen)).collect();
        (manual, peers, fed_secret_has(app))
    };
    let manual_hosts: Vec<String> = manual.iter().filter_map(|m| m["url"].as_str()).filter_map(|u| util::split_url(u).map(|(_, h, _, _, _)| h)).collect();
    let trust = if secret_known { "psk" } else { "open" };
    let mut out = Vec::new();
    for (id, name, host, version, api_port, last_seen) in peers {
        if manual_hosts.iter().any(|h| h == &host) { continue; }
        out.push(json!({"discovered": true, "trust": trust, "id": id, "name": name, "host": host,
            "version": version, "apiPort": api_port, "lastSeen": last_seen}));
    }
    for m in manual {
        let url = m["url"].as_str().unwrap_or("");
        if url.is_empty() { continue; }
        let name = m["name"].as_str().filter(|s| !s.is_empty()).map(String::from).unwrap_or_else(|| url.to_string());
        out.push(json!({"discovered": false, "id": format!("m:{}", url), "name": name, "host": url, "manual": true}));
    }
    out
}
fn peer_base(peer: &Value) -> Option<String> {
    if peer["manual"].as_bool().unwrap_or(false) {
        return peer["host"].as_str().filter(|s| !s.is_empty()).map(|s| s.trim_end_matches('/').to_string());
    }
    let host = peer["host"].as_str().filter(|s| !s.is_empty())?;
    let port = peer["apiPort"].as_u64().or_else(|| peer["apiPort"].as_str().and_then(|s| s.parse().ok()))?;
    Some(format!("http://{}:{}", host, port))
}
fn fed_auth_header(app: &AppHandle, peer: &Value) -> Option<(String, String)> {
    if peer["manual"].as_bool().unwrap_or(false) {
        let url = peer["host"].as_str().unwrap_or("").to_string();
        let tok = { let st = app.state::<AppState>(); let db = st.db.lock_rec();
            db.root["settings"]["federation"]["manual"].as_array().and_then(|a| a.iter().find(|m| m["url"].as_str() == Some(url.as_str()))).and_then(|m| m["token"].as_str()).unwrap_or("").to_string() };
        let tok = util::resolve_secret(app, &tok);
        if !tok.is_empty() { return Some(("Authorization".into(), format!("Bearer {}", tok))); }
    }
    let raw = { let st = app.state::<AppState>(); let db = st.db.lock_rec(); db.root["settings"]["federation"]["secret"].as_str().unwrap_or("").to_string() };
    let secret = util::resolve_secret(app, &raw);
    if secret.is_empty() { None } else { Some(("Authorization".into(), format!("Bearer {}", secret))) }
}
pub(crate) fn fed_hub_once(app: &AppHandle) {
    /* [N80] 对齐 Electron fedHubLoop：hub 开启时每 30s 拉取各 peer /api/v1/alerts，转发 5 分钟内新告警（去重+静默窗口+去重键） */
    let hub = {
        let st = app.state::<AppState>();
        let db = st.db.lock_rec();
        util::as_truthy(&db.root["settings"]["federation"]["hub"])
    };
    if !hub { return; }
    let muted = {
        let st = app.state::<AppState>();
        let db = st.db.lock_rec();
        db.root["settings"]["alertsMutedUntil"].as_i64().unwrap_or(0)
    };
    for peer in fed_list(app) {
        let base = match peer_base(&peer) { Some(b) if util::outbound_ok(app, &b) => b, _ => continue };
        let mut headers = Vec::new();
        if let Some((k, v)) = fed_auth_header(app, &peer) { headers.push((k, v)); }
        let (status, body) = match util::curl_http_safe(app, "GET", &format!("{}/api/v1/alerts", base), &headers, None, 3, 256 * 1024, false) {
            Ok((s, b)) => (s, b), Err(_) => continue,
        };
        if !(200..300).contains(&status) { continue; }
        let j: Value = match serde_json::from_slice(&body) { Ok(v) => v, Err(_) => continue };
        let origin = j["origin"].as_str().unwrap_or(peer["name"].as_str().unwrap_or("")).to_string();
        let pid = peer["id"].as_str().unwrap_or("").to_string();
        let alerts: Vec<Value> = j["alerts"].as_array().cloned().unwrap_or_default();
        for a in alerts.into_iter().take(30) {
            let ts = a["ts"].as_i64().unwrap_or(0);
            let name = a["name"].as_str().unwrap_or("");
            let kind = a["kind"].as_str().unwrap_or("");
            let key = format!("hub|{}|{}|{}|{}", pid, ts, name, kind);
            /* [N81] 逐条判定静默窗口（对齐 Electron fedHubLoop；原为整轮提前跳过） */
            if muted > util::now_ms() { continue; }
            let fresh = {
                let st = app.state::<AppState>();
                let mut seen = st.fed.seen_alerts.lock_rec();
                if seen.iter().any(|k| k == &key) { false } else {
                    seen.push(key);
                    if seen.len() > 500 { let n = seen.len() - 300; seen.drain(0..n); }
                    true
                }
            };
            if !fresh { continue; }
            if util::now_ms() - ts > 300_000 { continue; }
            let text = format!("[LSM@{}] {} {} {} {}", origin, if kind == "fire" { "🚨" } else { "✅" }, name,
                a["services"].as_str().unwrap_or(""), a["cond"].as_str().unwrap_or(""));
            util::send_webhook(app, "fed-alert", "", &text);
        }
    }
}
pub fn fed_add_inner(app: &AppHandle, p_raw: Value) -> Value {
    let p = util::sanitize_value(&p_raw);
    let url = p["url"].as_str().unwrap_or("").trim_end_matches('/').to_string();
    if !(url.starts_with("http://") || url.starts_with("https://")) { return json!({"ok": false, "error": "联邦节点 URL 无效"}); }
    {
        let st = app.state::<AppState>();
        let mut db = st.db.lock_rec();
        let arr = arr_mut_of(&mut db.root["settings"]["federation"], "manual");
        if !arr.iter().any(|m| m["url"].as_str() == Some(url.as_str())) {
            arr.push(json!({"url": url, "token": p["token"].as_str().unwrap_or(""), "name": p["name"].as_str().unwrap_or("")}));
        }
        let dir = util::data_dir(app);
        st.persist_db(db, &dir);
    }
    util::emit_value(app, "fed:peers", fed_list(app));
    json!({"ok": true})
}
pub fn fed_remove_inner(app: &AppHandle, url: &str) -> Value {
    {
        let st = app.state::<AppState>();
        let mut db = st.db.lock_rec();
        arr_mut_of(&mut db.root["settings"]["federation"], "manual").retain(|m| m["url"].as_str() != Some(url));
        let dir = util::data_dir(app);
        st.persist_db(db, &dir);
    }
    util::emit_value(app, "fed:peers", fed_list(app));
    json!({"ok": true})
}
fn fed_refresh_peer(app: &AppHandle, peer: &Value) -> Value {
    let base = peer_base(peer);
    let base = match base {
        Some(b) if util::outbound_ok(app, &b) => b,
        _ => return json!({"peer": peer, "ok": false, "error": "联邦节点 API 不可达"}),
    };
    let h = fed_auth_header(app, peer);
    let t0 = util::now_ms();
    let mut headers = Vec::new();
    if let Some((k, v)) = h { headers.push((k, v)); }
    match util::curl_http_safe(app, "GET", &format!("{}/api/v1/status", base), &headers, None, 3, 1024 * 1024, false) {
        Ok((s, body)) if (200..300).contains(&s) => {
            let status: Value = serde_json::from_slice(&body).unwrap_or(Value::Null);
            let mut services: Vec<Value> = Vec::new();
            if let Ok((s2, b2)) = util::curl_http_safe(app, "GET", &format!("{}/api/v1/services", base), &headers, None, 3, 1024 * 1024, false) {
                if (200..300).contains(&s2) {
                    if let Ok(j2) = serde_json::from_slice::<Value>(&b2) { services = j2["services"].as_array().cloned().unwrap_or_default(); }
                }
            }
            json!({"peer": peer, "ok": true, "latency": util::now_ms() - t0, "status": status, "services": services})
        }
        Ok((s, _)) => json!({"peer": peer, "ok": false, "latency": util::now_ms() - t0, "error": format!("HTTP {}", s)}),
        Err(e) => json!({"peer": peer, "ok": false, "latency": util::now_ms() - t0, "error": e}),
    }
}
/* [N81] 对齐 Electron fedRefresh：Peers 并发探测（原串行），结果按原 peers 顺序汇总 */
pub fn fed_refresh_inner(app: &AppHandle) -> Value {
    let peers = fed_list(app);
    let mut indexed: Vec<(usize, Value)> = std::thread::scope(|scope| {
        let handles: Vec<_> = peers.iter().enumerate().map(|(i, peer)| {
            let app2 = app.clone();
            let peer2 = peer.clone();
            scope.spawn(move || (i, fed_refresh_peer(&app2, &peer2)))
        }).collect();
        handles.into_iter().filter_map(|h| h.join().ok()).collect()
    });
    indexed.sort_by_key(|(i, _)| *i);
    let results: Vec<Value> = indexed.into_iter().map(|(_, v)| v).collect();
    {
        let st = app.state::<AppState>();
        *st.fed_results.lock_rec() = results.clone();
    }
    util::emit_value(app, "fed:result", &results);
    util::emit_value(app, "fed:peers", fed_list(app));
    json!({"ok": true, "results": results})
}
pub fn fed_overview_inner(app: &AppHandle) -> Value {
    let (db_root, running_ids, lm, results) = {
        let st = app.state::<AppState>();
        let root = { let db = st.db.lock_rec(); db.root.clone() };
        let running: Vec<String> = { let g = st.running.lock_rec(); g.keys().cloned().collect() };
        let lm: std::collections::HashMap<String, Value> = { let g = st.last_metrics.lock_rec(); g.clone() };
        let results = { let g = st.fed_results.lock_rec(); g.clone() };
        (root, running, lm, results)
    };
    let services = arr_of(&db_root, "services");
    let active: Vec<&Value> = services.iter().filter(|s| !s["archived"].as_bool().unwrap_or(false)).collect();
    let own_running: Vec<&Value> = active.iter().filter(|s| s["id"].as_str().map(|id| running_ids.iter().any(|r| r == id)).unwrap_or(false)).cloned().collect();
    let local_svcs: Vec<Value> = own_running.iter().take(12).map(|s| {
        let id = s["id"].as_str().unwrap_or("");
        let m = lm.get(id);
        json!({"name": s["name"], "cpu": m.and_then(|x| x.get("cpu")).cloned().unwrap_or(Value::Null),
            "mem": m.and_then(|x| x.get("mem")).cloned().unwrap_or(Value::Null)})
    }).collect();
    let mut nodes = vec![json!({"self": true, "name": fed_self_name(app),
        "counts": {"services": active.len(), "running": running_ids.len()}, "services": local_svcs})];
    for r in &results {
        if r["ok"] != json!(true) { continue; }
        let peer = &r["peer"];
        let name = peer["name"].as_str().filter(|s| !s.is_empty()).or_else(|| peer["host"].as_str()).unwrap_or("");
        let svcs: Vec<Value> = r["services"].as_array().cloned().unwrap_or_default().into_iter()
            .filter(|s| s["running"].as_bool().unwrap_or(false)).take(12)
            .map(|s| json!({"name": s["name"], "cpu": s["metrics"]["cpu"].clone(), "mem": s["metrics"]["mem"].clone()})).collect();
        nodes.push(json!({"name": name, "latency": r["latency"], "counts": r["status"]["counts"].clone(), "services": svcs}));
    }
    json!({"ok": true, "nodes": nodes})
}
pub fn fed_profile_snapshot_inner(app: &AppHandle) -> Value {
    let (self_name, local_running, results, root) = {
        let st = app.state::<AppState>();
        let db = st.db.lock_rec();
        let root = db.root.clone();
        drop(db);
        let running: Vec<String> = st.running.lock_rec().keys().cloned().collect();
        let results = st.fed_results.lock_rec().clone();
        (fed_self_name(app), running, results, root)
    };
    let mut placement: Vec<Value> = Vec::new();
    for s in arr_of(&root, "services") {
        if s["archived"].as_bool().unwrap_or(false) { continue; }
        if let Some(id) = s["id"].as_str() {
            if local_running.iter().any(|r| r == id) { placement.push(json!({"serviceId": id, "node": ""})); }
        }
    }
    for r in &results {
        if r["ok"] != json!(true) { continue; }
        let node = r["peer"]["name"].as_str().filter(|s| !s.is_empty()).or_else(|| r["peer"]["host"].as_str()).unwrap_or("");
        for s in r["services"].as_array().cloned().unwrap_or_default().into_iter().take(50) {
            if s["running"].as_bool().unwrap_or(false) {
                if let Some(id) = s["id"].as_str() { placement.push(json!({"serviceId": id, "node": node})); }
            }
        }
    }
    if placement.is_empty() { return json!({"ok": false, "error": "没有可快照的运行服务"}); }
    let profile = util::normalize_fed_profile(&json!({"name": format!("{} · {}", self_name, util::iso_now()), "placement": placement}));
    let st = app.state::<AppState>();
    let mut db = st.db.lock_rec();
    let arr = arr_mut_of(&mut db.root, "fedProfiles");
    arr.insert(0, profile.clone());
    arr.truncate(10);
    util::audit_root(&mut db.root, "fed.profileSnapshot", &placement.len().to_string());
    let dir = util::data_dir(app);
    st.persist_db(db, &dir);
    json!({"ok": true, "profile": profile})
}
fn fed_claim_local(app: &AppHandle, sid: &str) -> bool {
    /* [N80] 租约键统一 fed::lease_key（domain|sid）；持久化 fed-leases.json；认领后广播 lsm-claim */
    let st = app.state::<AppState>();
    let self_name = fed_self_name(app);
    let key = crate::fed::lease_key(app, sid);
    let now = util::now_ms();
    let ok = {
        let mut leases = st.fed.leases.lock_rec();
        match leases.get(&key) {
            Some((h, exp)) if *h != self_name && *exp > now => false,
            _ => { leases.insert(key, (self_name, now + 60000)); true }
        }
    };
    if ok {
        crate::fed::save_leases(app);
        crate::fed::broadcast_claim(app, sid);
    }
    ok
}
pub fn fed_apply_profile_inner(app: &AppHandle, p_raw: Value) -> Value {
    let p = util::sanitize_value(&p_raw);
    let id = p["id"].as_str().unwrap_or("");
    let (profile, root) = {
        let st = app.state::<AppState>();
        let db = st.db.lock_rec();
        let prof = arr_of(&db.root, "fedProfiles").iter().find(|x| x["id"].as_str() == Some(id)).cloned();
        (prof, db.root.clone())
    };
    let profile = match profile { Some(x) => x, None => return json!({"ok": false, "error": "方案不存在"}) };
    let op = if p["op"].as_str() == Some("stop") { "stop" } else { "start" };
    let self_name = fed_self_name(app);
    let placement = profile["placement"].as_array().cloned().unwrap_or_default();
    let mut results: Vec<Value> = Vec::new();
    let local_ids: Vec<String> = placement.iter().filter(|x| {
        let node = x["node"].as_str().unwrap_or("");
        node.is_empty() || node == self_name
    }).filter_map(|x| x["serviceId"].as_str().map(String::from)).collect();
    let local_svcs: Vec<Value> = local_ids.iter().filter_map(|sid| arr_of(&root, "services").iter().find(|s| s["id"].as_str() == Some(sid.as_str())).cloned()).collect();
    let (order, _) = util::topo_sort(&local_svcs);
    let running_ids: Vec<String> = { let st = app.state::<AppState>(); let g = st.running.lock_rec(); g.keys().cloned().collect() };
    for sid in &order {
        let is_running = running_ids.iter().any(|r| r == sid);
        if op == "start" {
            if is_running { results.push(json!({"node": "local", "serviceId": sid, "ok": true, "skipped": "running"})); continue; }
            if !fed_claim_local(app, sid) { results.push(json!({"node": "local", "serviceId": sid, "ok": false, "error": "服务租约被其他节点持有"})); continue; }
            let r = runtime::launch_service(app, sid, None, None);
            results.push(match r {
                Ok(_) => json!({"node": "local", "serviceId": sid, "ok": true}),
                Err(e) => json!({"node": "local", "serviceId": sid, "ok": false, "error": e}),
            });
        } else if !is_running {
            results.push(json!({"node": "local", "serviceId": sid, "ok": true, "skipped": "not running"}));
        } else {
            let ok = runtime::stop_service(app, sid).is_ok();
            results.push(json!({"node": "local", "serviceId": sid, "ok": ok}));
        }
    }
    for rp in placement.iter().filter(|x| {
        let node = x["node"].as_str().unwrap_or("");
        !node.is_empty() && node != self_name
    }) {
        let node_name = rp["node"].as_str().unwrap_or("");
        let sid = rp["serviceId"].as_str().unwrap_or("");
        let manual = arr_of(&root, "settings").is_empty(); // keep unused warning out
        let _ = manual;
        let node = root["settings"]["federation"]["manual"].as_array().and_then(|a| a.iter().find(|m| {
            m["name"].as_str() == Some(node_name) || m["url"].as_str() == Some(node_name)
        })).cloned();
        let node = match node { Some(n) => n, None => { results.push(json!({"node": node_name, "serviceId": sid, "ok": false, "error": "未找到手动节点"})); continue; } };
        let base = node["url"].as_str().unwrap_or("").trim_end_matches('/').to_string();
        if base.is_empty() || !util::outbound_ok(app, &base) {
            results.push(json!({"node": node_name, "serviceId": sid, "ok": false, "error": "URL 不允许"}));
            continue;
        }
        let token = util::resolve_secret(app, node["token"].as_str().unwrap_or(""));
        let auth = ("Authorization".to_string(), format!("Bearer {}", token));
        if op == "stop" {
            let url = format!("{}/api/v1/services/{}", base, util::url_encode(sid));
            if let Ok((st, body)) = util::curl_http_safe(app, "GET", &url, std::slice::from_ref(&auth), None, 4, 256 * 1024, false) {
                if st == 404 { results.push(json!({"node": node_name, "serviceId": sid, "ok": true, "skipped": "not found"})); continue; }
                if (200..300).contains(&st) {
                    if let Ok(j) = serde_json::from_slice::<Value>(&body) {
                        if !j["running"].as_bool().unwrap_or(false) {
                            results.push(json!({"node": node_name, "serviceId": sid, "ok": true, "skipped": "not running"}));
                            continue;
                        }
                    }
                }
            }
        }
        let headers = vec![("Content-Type".to_string(), "application/json".to_string()), auth.clone()];
        let body = json!({"serviceId": sid, "op": op, "confirm": true}).to_string();
        match util::curl_http_safe(app, "POST", &format!("{}/api/v1/ops", base), &headers, Some(&body), 8, 256 * 1024, false) {
            Ok((st, _)) if (200..300).contains(&st) => {
                if op == "start" {
                    let mut ready = false;
                    for _ in 0..15 {
                        let url = format!("{}/api/v1/services/{}", base, util::url_encode(sid));
                        if let Ok((s1, b1)) = util::curl_http_safe(app, "GET", &url, std::slice::from_ref(&auth), None, 3, 256 * 1024, false) {
                            if (200..300).contains(&s1) {
                                if let Ok(j1) = serde_json::from_slice::<Value>(&b1) {
                                    if j1["health"].as_str() == Some("ready") { ready = true; break; }
                                    if !j1["running"].as_bool().unwrap_or(false) { break; }
                                }
                            }
                        }
                        std::thread::sleep(Duration::from_millis(2000));
                    }
                    results.push(json!({"node": node_name, "serviceId": sid, "ok": true, "ready": ready}));
                } else {
                    results.push(json!({"node": node_name, "serviceId": sid, "ok": true}));
                }
            }
            Ok((st, _)) => results.push(json!({"node": node_name, "serviceId": sid, "ok": false, "error": format!("HTTP {}", st)})),
            Err(e) => results.push(json!({"node": node_name, "serviceId": sid, "ok": false, "error": e})),
        }
    }
    util::audit(app, "fed.applyProfile", &format!("{} {}", profile["name"].as_str().unwrap_or(""), op));
    json!({"ok": true, "results": results})
}
pub fn fed_delete_profile_inner(app: &AppHandle, id: &str) -> Value {
    let st = app.state::<AppState>();
    let mut db = st.db.lock_rec();
    arr_mut_of(&mut db.root, "fedProfiles").retain(|x| x["id"].as_str() != Some(id));
    let dir = util::data_dir(app);
    st.persist_db(db, &dir);
    json!({"ok": true})
}
pub fn fed_guard_check_inner(app: &AppHandle, name: &str) -> Value {
    let (guard, domain, self_name, results, leases) = {
        let st = app.state::<AppState>();
        let guard = { let db = st.db.lock_rec(); as_truthy(&db.root["settings"]["federation"]["guard"]) };
        let domain = fed_domain(app);
        let results_c = { let g = st.fed_results.lock_rec(); g.clone() };
        let leases_c = { let g = st.fed.leases.lock_rec(); g.clone() };
        (guard, domain, fed_self_name(app), results_c, leases_c)
    };
    if name.is_empty() || !guard { return json!({"ok": true, "conflicts": []}); }
    let now = util::now_ms();
    let mut conflicts: Vec<Value> = Vec::new();
    let mut lease_conflict = false;
    for r in &results {
        if r["ok"] != json!(true) { continue; }
        let node = r["peer"]["name"].as_str().filter(|s| !s.is_empty()).or_else(|| r["peer"]["host"].as_str()).unwrap_or("");
        for s in r["services"].as_array().cloned().unwrap_or_default() {
            if s["running"].as_bool().unwrap_or(false) && s["name"].as_str() == Some(name) {
                conflicts.push(json!({"node": node}));
            }
        }
    }
    for (key, (holder, exp)) in &leases {
        if *holder == self_name || *exp <= now { continue; }
        let ldomain = key.split('|').next().unwrap_or("");
        if !ldomain.is_empty() && ldomain != "(default)" && !domain.is_empty() && ldomain != domain { continue; }
        conflicts.push(json!({"node": holder, "lease": true}));
        lease_conflict = true;
    }
    if lease_conflict {
        let st = app.state::<AppState>();
        let mut db = st.db.lock_rec();
        if !db.root["fedLeaseStats"].is_object() { db.root["fedLeaseStats"] = json!({"conflicts": 0, "lastAt": 0, "byDomain": {}}); }
        let dom = if domain.is_empty() { "(none)".to_string() } else { domain.clone() };
        let conflicts_n = db.root["fedLeaseStats"]["conflicts"].as_i64().unwrap_or(0) + 1;
        if db.root["fedLeaseStats"]["firstAt"].is_null() { db.root["fedLeaseStats"]["firstAt"] = json!(now); }
        db.root["fedLeaseStats"]["conflicts"] = json!(conflicts_n);
        db.root["fedLeaseStats"]["lastAt"] = json!(now);
        let prev = db.root["fedLeaseStats"]["byDomain"][dom.as_str()].as_i64().unwrap_or(0);
        db.root["fedLeaseStats"]["byDomain"][dom.as_str()] = json!(prev + 1);
        let dir = util::data_dir(app);
        st.persist_db(db, &dir);
    }
    let mut seen: Vec<String> = Vec::new();
    let mut out: Vec<Value> = Vec::new();
    for c in conflicts {
        let node = c["node"].as_str().unwrap_or("").to_string();
        if seen.iter().any(|x| x == &node) { continue; }
        seen.push(node);
        out.push(c);
    }
    json!({"ok": true, "conflicts": out})
}
pub fn fts_fed_search_inner(app: &AppHandle, p_raw: Value) -> Value {
    let p = util::sanitize_value(&p_raw);
    let self_name = fed_self_name(app);
    let mut lp = p.clone();
    lp["limit"] = json!(50);
    let local = crate::fts::search_results(app, &lp).unwrap_or_default();
    let local_results: Vec<Value> = local.into_iter().map(|mut r| { r["origin"] = json!(self_name); r }).collect();
    let mut out_results = local_results;
    let mut nodes = vec![json!({"name": self_name, "ok": true})];
    for peer in fed_list(app) {
        let base = match peer_base(&peer) { Some(b) if util::outbound_ok(app, &b) => b, _ => continue };
        let h = fed_auth_header(app, &peer);
        let mut headers = Vec::new();
        if let Some((k, v)) = h { headers.push((k, v)); }
        let q = util::url_encode(p["q"].as_str().unwrap_or(""));
        let name = peer["name"].as_str().filter(|s| !s.is_empty()).or_else(|| peer["host"].as_str()).unwrap_or("");
        match util::curl_http_safe(app, "GET", &format!("{}/api/v1/search?q={}&limit=50", base, q), &headers, None, 3, 1024 * 1024, false) {
            Ok((s, b)) if (200..300).contains(&s) => {
                if let Ok(j) = serde_json::from_slice::<Value>(&b) {
                    nodes.push(json!({"name": name, "ok": true}));
                    for mut res in j["results"].as_array().cloned().unwrap_or_default() {
                        res["origin"] = json!(name);
                        out_results.push(res);
                    }
                } else { nodes.push(json!({"name": name, "ok": false})); }
            }
            _ => nodes.push(json!({"name": name, "ok": false})),
        }
    }
    out_results.sort_by(|a, b| b["ts"].as_i64().unwrap_or(0).cmp(&a["ts"].as_i64().unwrap_or(0)));
    let limit = p["limit"].as_i64().unwrap_or(200).max(50) as usize;
    out_results.truncate(limit);
    json!({"ok": true, "results": out_results, "nodes": nodes})
}
/* ================= Agent ================= */
fn agent_limiter() -> bool {
    static BUCKET: OnceLock<Mutex<(i64, i64)>> = OnceLock::new();
    let now = util::now_ms();
    let mut b = BUCKET.get_or_init(|| Mutex::new((10, 0))).lock().unwrap_or_else(|e| e.into_inner());
    if now > b.1 { *b = (10, now + 60000); }
    if b.0 <= 0 { return false; }
    b.0 -= 1;
    true
}
fn arg_port(args: &Value) -> u64 {
    /* [N82] 对齐 Electron Number(p.args.port)：兼容 extractLsmAction 透传的字符串端口 */
    match &args["port"] {
        Value::Number(n) => n.as_u64().or_else(|| n.as_f64().filter(|f| f.is_finite() && *f > 0.0).map(|f| f as u64)).unwrap_or(0),
        Value::String(s) => s.trim().parse::<u64>().unwrap_or(0),
        _ => 0,
    }
}
/* [N81] 对齐 Electron agent-service.proposeAction：白名单 + 限频 10/min + pending 去重 + dryDesc 取证 + 安全动作自动审批 */
pub(crate) fn propose_action(app: &AppHandle, source: &str, service_id: &str, action: &str, args: Value, reason: &str) -> Option<Value> {
    if !matches!(action, "restart-service" | "docker-restart" | "prune-logs" | "npm-install" | "kill-port") { return None; }
    let args = util::sanitize_value(&args);
    let (enabled, whitelist, auto_approve) = {
        let st = app.state::<AppState>();
        let db = st.db.lock_rec();
        let ag = &db.root["settings"]["agent"];
        let wl: Vec<String> = ag["whitelist"].as_array().map(|a| a.iter().filter_map(|x| x.as_str().map(String::from)).collect()).unwrap_or_default();
        (util::as_truthy(&ag["enabled"]), wl, util::as_truthy(&ag["autoApprove"]))
    };
    if !enabled || !whitelist.iter().any(|w| w == action) { return None; }
    if !agent_limiter() { util::audit(app, "agent.ratelimit", action); return None; }
    let sid_opt: Option<&str> = if service_id.is_empty() { None } else { Some(service_id) };
    let dup = {
        let st = app.state::<AppState>();
        let db = st.db.lock_rec();
        arr_of(&db.root, "agentProposals").iter().any(|p|
            p["status"].as_str() == Some("pending") && p["action"].as_str() == Some(action)
                && p["serviceId"].as_str() == sid_opt)
    };
    if dup { return None; }
    let svc_name = {
        let st = app.state::<AppState>();
        let db = st.db.lock_rec();
        arr_of(&db.root, "services").iter().find(|s| s["id"].as_str() == sid_opt)
            .and_then(|s| s["name"].as_str()).unwrap_or("-").to_string()
    };
    let dry_desc = match action {
        "restart-service" => util::i18n_t(app, "ag.dryRestart", &[("n", &svc_name)]),
        "docker-restart" => util::i18n_t(app, "ag.dryDocker", &[("n", &svc_name)]),
        "prune-logs" => util::i18n_t(app, "ag.dryPrune", &[("n", &svc_name)]),
        "npm-install" => util::i18n_t(app, "ag.dryNpm", &[("n", &svc_name)]),
        "kill-port" => {
            let port = arg_port(&args);
            if port == 0 { util::i18n_t(app, "ag.dryKill", &[("p", "?")]) }
            else {
                match port_holder_pid(port) {
                    Some(pid) => {
                        let cmd = util::truncate_chars(&proc_cmdline(pid), 60);
                        util::i18n_t(app, "ag.dryKillWho", &[("p", &port.to_string()), ("pid", &pid.to_string()), ("cmd", &cmd)])
                    }
                    None => util::i18n_t(app, "ag.dryKillNone", &[("p", &port.to_string())]),
                }
            }
        }
        _ => String::new(),
    };
    let prop_id = util::uuid();
    let prop = json!({
        "id": prop_id.clone(), "ts": util::now_ms(), "source": util::truncate_chars(source, 40),
        "serviceId": if service_id.is_empty() { Value::Null } else { json!(service_id) },
        "action": action, "args": args, "reason": util::truncate_chars(reason, 200),
        "dryDesc": dry_desc, "snapshot": Value::Null, "status": "pending",
    });
    let list = {
        let st = app.state::<AppState>();
        let mut db = st.db.lock_rec();
        {
            let arr = arr_mut_of(&mut db.root, "agentProposals");
            arr.insert(0, prop.clone());
            if arr.len() > 20 { arr.truncate(20); }
        }
        let dir = util::data_dir(app);
        st.persist_db(db, &dir);
        let st2 = app.state::<AppState>();
        let db2 = st2.db.lock_rec();
        arr_of(&db2.root, "agentProposals").to_vec()
    };
    util::emit_value(app, "agent:proposals", list);
    let safe = action == "prune-logs";
    if auto_approve && (safe || source == "user") {
        return Some(agent_decide_inner(app, json!({"id": prop_id, "approve": true})));
    }
    if auto_approve && !safe {
        let list = {
            let st = app.state::<AppState>();
            let mut db = st.db.lock_rec();
            if let Some(pv) = arr_mut_of(&mut db.root, "agentProposals").iter_mut().find(|x| x["id"].as_str() == Some(prop_id.as_str())) {
                pv["suppressedAutoApprove"] = json!(true);
            }
            let dir = util::data_dir(app);
            st.persist_db(db, &dir);
            let st2 = app.state::<AppState>();
            let db2 = st2.db.lock_rec();
            arr_of(&db2.root, "agentProposals").to_vec()
        };
        util::emit_value(app, "agent:proposals", list);
    }
    Some(prop)
}
fn deciding_set() -> &'static Mutex<std::collections::HashSet<String>> {
    static SET: OnceLock<Mutex<std::collections::HashSet<String>>> = OnceLock::new();
    SET.get_or_init(|| Mutex::new(std::collections::HashSet::new()))
}
fn port_holder_pid(port: u64) -> Option<u32> {
    let out = if cfg!(windows) {
        util::command("cmd.exe").args(["/d", "/c", &format!("netstat -ano | findstr :{}", port)]).output().ok()
    } else {
        util::command("sh").args(["-c", &format!("lsof -t -i:{}", port)]).output().ok()
    }?;
    let text = String::from_utf8_lossy(&out.stdout);
    crate::agent_lib::parse_port_holder(&text, port, cfg!(windows))
}
fn proc_cmdline(pid: u32) -> String {
    let out = if cfg!(windows) {
        util::command("powershell.exe").args(["-NoProfile", "-Command", &format!("(Get-CimInstance Win32_Process -Filter \"ProcessId={}\").CommandLine", pid)]).output().ok()
    } else {
        util::command("ps").args(["-p", &pid.to_string(), "-o", "args="]).output().ok()
    };
    out.map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string()).filter(|s| !s.is_empty()).unwrap_or_else(|| format!("pid {}", pid))
}
fn run_agent_action(app: &AppHandle, action: &str, service_id: &str, args: &Value) -> (String, Value) {
    let now = util::now_ms();
    match action {
        "restart-service" => {
            let (exists, running) = {
                let st = app.state::<AppState>();
                let db = st.db.lock_rec();
                let exists = arr_of(&db.root, "services").iter().any(|s| s["id"].as_str() == Some(service_id));
                let running = st.running.lock_rec().contains_key(service_id);
                (exists, running)
            };
            if !exists { return ("not running".into(), json!({"running": Value::Null})); }
            if running {
                let _ = runtime::stop_service(app, service_id);
                let app2 = app.clone(); let sid = service_id.to_string();
                std::thread::spawn(move || { std::thread::sleep(Duration::from_millis(800)); let _ = runtime::launch_service(&app2, &sid, None, None); });
            } else {
                let _ = runtime::launch_service(app, service_id, None, None);
            }
            ("restarted".into(), json!({"running": running, "killed": Value::Null}))
        }
        "docker-restart" => {
            let svc = { let st = app.state::<AppState>(); let db = st.db.lock_rec(); arr_of(&db.root, "services").iter().find(|s| s["id"].as_str() == Some(service_id)).cloned() };
            let svc = match svc { Some(s) => s, None => return ("no service".into(), json!({"running": Value::Null})) };
            let cwd = svc["path"].as_str().map(String::from);
            let res = if cfg!(windows) { spawn_stream_logs(app.clone(), "cmd.exe", vec!["/d".into(), "/c".into(), "docker compose restart".into()], cwd, service_id.to_string()) }
                else { spawn_stream_logs(app.clone(), "bash", vec!["-lc".into(), "docker compose restart".into()], cwd, service_id.to_string()) };
            (if res.is_ok() { "spawned".into() } else { "spawn failed".to_string() }, json!({"running": Value::Null, "killed": Value::Null}))
        }
        "prune-logs" => {
            let valid = crate::commands::is_valid_service_id(service_id);
            if valid {
                let src = util::logs_dir(app).join(format!("{}.log", service_id));
                if src.exists() {
                    let bak = util::analysis_dir(app).join(format!("{}-prune-{}.log", service_id, now));
                    let _ = std::fs::create_dir_all(util::analysis_dir(app));
                    let _ = std::fs::copy(&src, &bak);
                }
                let _ = std::fs::write(&src, "");
            }
            ("pruned (backed up)".into(), json!({"running": Value::Null, "killed": Value::Null}))
        }
        "npm-install" => {
            let svc = { let st = app.state::<AppState>(); let db = st.db.lock_rec(); arr_of(&db.root, "services").iter().find(|s| s["id"].as_str() == Some(service_id)).cloned() };
            let svc = match svc { Some(s) => s, None => return ("no service".into(), json!({"running": Value::Null})) };
            let cwd = svc["path"].as_str().map(String::from);
            let res = if cfg!(windows) { spawn_stream_logs(app.clone(), "cmd.exe", vec!["/d".into(), "/c".into(), "npm install".into()], cwd, service_id.to_string()) }
                else { spawn_stream_logs(app.clone(), "bash", vec!["-lc".into(), "npm install".into()], cwd, service_id.to_string()) };
            (if res.is_ok() { "spawned".into() } else { "spawn failed".to_string() }, json!({"running": Value::Null, "killed": Value::Null}))
        }
        "kill-port" => {
            let port = arg_port(&args);
            match port_holder_pid(port) {
                Some(pid) => {
                    let cmdline = proc_cmdline(pid);
                    crate::core::kill_tree(pid);
                    (format!("killed pid {}", pid), json!({"running": Value::Null, "killed": {"pid": pid, "cmdline": cmdline}}))
                }
                None => ("no holder".into(), json!({"running": Value::Null, "killed": Value::Null})),
            }
        }
        _ => ("unknown action".into(), Value::Null),
    }
}
pub fn agent_decide_inner(app: &AppHandle, p_raw: Value) -> Value {
    let p = util::sanitize_value(&p_raw);
    let id = p["id"].as_str().unwrap_or("").to_string();
    let approve = p["approve"].as_bool().unwrap_or(false);
    let prop = {
        let st = app.state::<AppState>();
        let db = st.db.lock_rec();
        arr_of(&db.root, "agentProposals").iter().find(|x| x["id"].as_str() == Some(id.as_str())).cloned()
    };
    let prop = match prop { Some(x) if x["status"].as_str() == Some("pending") => x, _ => return json!({"ok": false, "error": "not pending"}) };
    if !approve {
        let action_s = prop["action"].as_str().unwrap_or("");
        let status = crate::agent_lib::next_status("pending", "reject", action_s).unwrap_or("rejected");
        let st = app.state::<AppState>();
        let mut db = st.db.lock_rec();
        if let Some(pv) = arr_mut_of(&mut db.root, "agentProposals").iter_mut().find(|x| x["id"].as_str() == Some(id.as_str())) {
            pv["status"] = json!(status);
        }
        util::audit_root(&mut db.root, "agent.reject", prop["action"].as_str().unwrap_or(""));
        let dir = util::data_dir(app);
        st.persist_db(db, &dir);
        let list = { let st = app.state::<AppState>(); let db = st.db.lock_rec(); arr_of(&db.root, "agentProposals").to_vec() };
        util::emit_value(app, "agent:proposals", list);
        return json!({"ok": true});
    }
    let inserted = { let mut set = deciding_set().lock().unwrap_or_else(|e| e.into_inner()); if set.contains(&id) { false } else { set.insert(id.clone()); true } };
    if !inserted { return json!({"ok": false, "error": "in progress"}); }
    let action = prop["action"].as_str().unwrap_or("").to_string();
    let sid = prop["serviceId"].as_str().unwrap_or("").to_string();
    let args = prop["args"].clone();
    let out = if !crate::agent_lib::is_allowed_action(&action) {
        let st = app.state::<AppState>();
        let mut db = st.db.lock_rec();
        if let Some(pv) = arr_mut_of(&mut db.root, "agentProposals").iter_mut().find(|x| x["id"].as_str() == Some(id.as_str())) {
            let status = crate::agent_lib::next_status("pending", "approve", &action).unwrap_or("failed");
            pv["status"] = json!(status); pv["result"] = json!("unknown action");
        }
        let dir = util::data_dir(app);
        st.persist_db(db, &dir);
        json!({"ok": false, "error": "unknown action"})
    } else {
        let (result, snapshot) = run_agent_action(app, &action, &sid, &args);
        let st = app.state::<AppState>();
        let mut db = st.db.lock_rec();
        if let Some(pv) = arr_mut_of(&mut db.root, "agentProposals").iter_mut().find(|x| x["id"].as_str() == Some(id.as_str())) {
            let status = crate::agent_lib::next_status("pending", "approve", &action).unwrap_or("failed");
            pv["status"] = json!(status);
            pv["result"] = json!(result);
            pv["snapshot"] = snapshot;
            pv["execAt"] = json!(util::now_ms());
        }
        util::audit_root(&mut db.root, "agent.exec", &format!("{} {} → {}", action, sid, result));
        let dir = util::data_dir(app);
        st.persist_db(db, &dir);
        let list = { let st = app.state::<AppState>(); let db = st.db.lock_rec(); arr_of(&db.root, "agentProposals").to_vec() };
        util::emit_value(app, "agent:proposals", list);
        json!({"ok": true, "result": result})
    };
    { let mut set = deciding_set().lock().unwrap_or_else(|e| e.into_inner()); set.remove(&id); }
    out
}
pub fn agent_proposals_inner(app: &AppHandle) -> Value {
    let st = app.state::<AppState>();
    let db = st.db.lock_rec();
    json!(arr_of(&db.root, "agentProposals"))
}
pub fn agent_rollback_inner(app: &AppHandle, p_raw: Value) -> Value {
    let p = util::sanitize_value(&p_raw);
    let id = p["id"].as_str().unwrap_or("");
    let (sid, action) = {
        let st = app.state::<AppState>();
        let db = st.db.lock_rec();
        match arr_of(&db.root, "agentProposals").iter().find(|x| x["id"].as_str() == Some(id)) {
            Some(prop) => match prop["serviceId"].as_str().filter(|s| !s.is_empty()) { Some(s) => (s.to_string(), prop["action"].as_str().unwrap_or("").to_string()), None => return json!({"ok": false, "error": "no target"}) },
            None => return json!({"ok": false, "error": "no target"}),
        }
    };
    let exists = { let st = app.state::<AppState>(); let db = st.db.lock_rec(); arr_of(&db.root, "services").iter().any(|s| s["id"].as_str() == Some(sid.as_str())) };
    if !exists { return json!({"ok": false, "error": "service gone"}); }
    let running = { let st = app.state::<AppState>(); let g = st.running.lock_rec(); g.contains_key(&sid) };
    if running { let _ = runtime::stop_service(app, &sid); }
    let app2 = app.clone(); let sid2 = sid.clone();
    std::thread::spawn(move || { std::thread::sleep(Duration::from_millis(800)); let _ = runtime::launch_service(&app2, &sid2, None, None); });
    util::audit(app, "agent.rollback", &action);
    json!({"ok": true})
}
fn parse_log_file(path: &Path) -> Vec<Value> {
    let text = match std::fs::read_to_string(path) { Ok(t) => t, Err(_) => return Vec::new() };
    text.lines().filter_map(|l| serde_json::from_str::<Value>(l).ok()).collect()
}
pub fn agent_restore_logs_inner(app: &AppHandle, p_raw: Value) -> Value {
    let p = util::sanitize_value(&p_raw);
    let id = p["serviceId"].as_str().unwrap_or("").to_string();
    if id.is_empty() { return json!({"ok": false, "error": "no service"}); }
    let dir = util::analysis_dir(app);
    let mut baks: Vec<String> = std::fs::read_dir(&dir).ok().into_iter().flatten().flatten()
        .filter_map(|e| e.file_name().into_string().ok())
        .filter(|f| f.starts_with(&format!("{}-prune-", id)) && f.ends_with(".log"))
        .collect();
    baks.sort();
    let last = match baks.last() { Some(x) => x.clone(), None => return json!({"ok": false, "error": "没有可恢复的日志备份"}) };
    let old_entries = parse_log_file(&dir.join(&last));
    let valid = crate::commands::is_valid_service_id(&id);
    let log_file = if valid { Some(util::logs_dir(app).join(format!("{}.log", id))) } else { None };
    let cur_entries = log_file.as_ref().map(|f| parse_log_file(f)).unwrap_or_default();
    let mut seen = std::collections::HashSet::new();
    let mut merged: Vec<Value> = Vec::new();
    for en in old_entries.into_iter().chain(cur_entries.into_iter()) {
        let ts = en["ts"].as_i64().unwrap_or(0);
        let stream = en["stream"].as_str().unwrap_or("");
        let text: String = en["text"].as_str().unwrap_or("").chars().take(80).collect();
        let key = format!("{}|{}|{}", ts, stream, text);
        if seen.insert(key) { merged.push(en); }
    }
    merged.sort_by(|a, b| a["ts"].as_i64().unwrap_or(0).cmp(&b["ts"].as_i64().unwrap_or(0)));
    if let Some(f) = &log_file {
        let body: String = merged.iter().filter_map(|x| serde_json::to_string(x).ok()).collect::<Vec<_>>().join("\n") + "\n";
        let _ = std::fs::create_dir_all(util::logs_dir(app));
        let _ = std::fs::write(f, body);
    }
    util::emit_value(app, "logs:invalidated", json!({"serviceId": id}));
    crate::fts::reindex_service(app, &id);
    let start = merged.len().saturating_sub(2000);
    let replay: Vec<Value> = merged[start..].to_vec();
    if !replay.is_empty() {
        util::emit_value(app, "service:logBatch", json!({"serviceId": id, "entries": replay}));
    }
    util::audit(app, "agent.restoreLogs", &format!("{} rows={}", id, merged.len()));
    json!({"ok": true, "file": last, "rows": merged.len()})
}

/* ================= LAN ================= */
pub(crate) fn lan_ip() -> String {
    if let Ok(sock) = std::net::UdpSocket::bind("0.0.0.0:0") {
        if sock.connect("8.8.8.8:80").is_ok() {
            if let Ok(addr) = sock.local_addr() {
                if let std::net::IpAddr::V4(v4) = addr.ip() {
                    if !v4.is_loopback() { return v4.to_string(); }
                }
            }
        }
    }
    "127.0.0.1".into()
}
pub fn lan_qr_inner(app: &AppHandle) -> Value {
    let cfg = { let st = app.state::<AppState>(); let db = st.db.lock_rec(); db.root["settings"]["lan"].clone() };
    if !as_truthy(&cfg["enabled"]) { return json!({"ok": false, "error": "LAN 服务未启用"}); }
    let https = as_truthy(&cfg["https"]);
    let scheme = if https { "https" } else { "http" };
    let port = util::coerce_port(&cfg["port"], Some(9928)).unwrap_or(9928);
    let token = cfg["token"].as_str().unwrap_or("");
    let url = format!("{}://{}:{}/t/{}/", scheme, lan_ip(), port, token);
    match crate::qr::qr_svg_data_url(&url) {
        Some(data_url) => {
            let fingerprint = if https { cfg["httpsFingerprint"].as_str().filter(|s| !s.is_empty()).map(|s| json!(s)).unwrap_or(Value::Null) } else { Value::Null };
            json!({"ok": true, "url": url, "dataUrl": data_url, "https": https, "fingerprint": fingerprint})
        }
        None => json!({"ok": false, "error": "QR 编码失败"}),
    }
}
pub fn lan_regen_inner(app: &AppHandle) -> Value {
    let st = app.state::<AppState>();
    let mut db = st.db.lock_rec();
    if !db.root["settings"]["lan"].is_object() { db.root["settings"]["lan"] = json!({}); }
    db.root["settings"]["lan"]["token"] = json!(util::hex_of(&util::random_bytes(16)));
    let dir = util::data_dir(app);
    st.persist_db(db, &dir);
    json!({"ok": true})
}
pub fn lan_recovery_codes_inner(app: &AppHandle) -> Value {
    use base64::Engine;
    let params = match scrypt::Params::new(14, 8, 1, 32) { Ok(p) => p, Err(e) => return json!({"ok": false, "error": format!("{:?}", e)}) };
    let mut codes: Vec<String> = Vec::new();
    let mut entries: Vec<Value> = Vec::new();
    for _ in 0..5 {
        let code = format!("{}-{}", util::hex_of(&util::random_bytes(5)), util::hex_of(&util::random_bytes(5)));
        let salt = util::hex_of(&util::random_bytes(16));
        let mut out = [0u8; 32];
        if let Err(e) = scrypt::scrypt(code.as_bytes(), salt.as_bytes(), &params, &mut out) {
            return json!({"ok": false, "error": format!("{:?}", e)});
        }
        codes.push(code);
        entries.push(json!({"salt": salt, "hash": base64::engine::general_purpose::STANDARD.encode(out), "used": false}));
    }
    let st = app.state::<AppState>();
    let mut db = st.db.lock_rec();
    if !db.root["settings"]["lan"].is_object() { db.root["settings"]["lan"] = json!({}); }
    db.root["settings"]["lan"]["recovery"] = json!(entries);
    util::audit_root(&mut db.root, "lan.recoveryGen", "5");
    let dir = util::data_dir(app);
    st.persist_db(db, &dir);
    json!({"ok": true, "codes": codes})
}
pub fn lan_bio_creds_inner(app: &AppHandle, p_raw: Value) -> Value {
    let p = util::sanitize_value(&p_raw);
    let st = app.state::<AppState>();
    let mut db = st.db.lock_rec();
    if !db.root["settings"]["lan"].is_object() { db.root["settings"]["lan"] = json!({}); }
    let mut changed = false;
    if let Some(del) = p["del"].as_str().filter(|s| !s.is_empty()) {
        if let Some(arr) = db.root["settings"]["lan"]["bioCreds"].as_array_mut() {
            let before = arr.len();
            arr.retain(|c| c["credentialId"].as_str() != Some(del));
            if arr.len() != before { changed = true; }
        }
        util::audit_root(&mut db.root, "lan.bioDel", &util::truncate_chars(del, 12));
    }
    if let Some(rename) = p["rename"].as_str().filter(|s| !s.is_empty()) {
        let new_name = p["name"].as_str().map(|s| util::truncate_chars(s, 30)).unwrap_or_default();
        if let Some(arr) = db.root["settings"]["lan"]["bioCreds"].as_array_mut() {
            if let Some(c) = arr.iter_mut().find(|c| c["credentialId"].as_str() == Some(rename)) {
                let fallback = c["name"].as_str().unwrap_or("").to_string();
                c["name"] = json!(if new_name.is_empty() { fallback } else { new_name });
                changed = true;
            }
        }
    }
    let out_creds: Vec<Value> = db.root["settings"]["lan"]["bioCreds"].as_array().cloned().unwrap_or_default().into_iter().map(|c| {
        json!({"credentialId": c["credentialId"], "name": c["name"], "signCount": c["signCount"].as_i64().unwrap_or(0),
            "lastUsed": if c["lastUsed"].is_null() { Value::Null } else { c["lastUsed"].clone() }})
    }).collect();
    if changed { let dir = util::data_dir(app); st.persist_db(db, &dir); }
    json!({"ok": true, "creds": out_creds})
}

/* ================= 更新（GitHub 发布通道） ================= */
fn publish_target() -> (String, String) {
    let mut candidates: Vec<PathBuf> = vec![PathBuf::from("package.json")];
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            candidates.push(dir.join("package.json"));
            if let Some(p) = dir.parent() { candidates.push(p.join("package.json")); if let Some(p2) = p.parent() { candidates.push(p2.join("package.json")); } }
        }
    }
    if let Some(p) = Path::new(env!("CARGO_MANIFEST_DIR")).parent() { candidates.push(p.join("package.json")); }
    for c in candidates {
        let txt = match std::fs::read_to_string(&c) { Ok(t) => t, Err(_) => continue };
        let v: Value = match serde_json::from_str(&txt) { Ok(v) => v, Err(_) => continue };
        let pubv = &v["build"]["publish"];
        let first = if pubv.is_array() { pubv.as_array().and_then(|a| a.first()).cloned().unwrap_or(Value::Null) } else { pubv.clone() };
        let owner = first["owner"].as_str().unwrap_or("").to_string();
        let repo = first["repo"].as_str().unwrap_or("").to_string();
        if !owner.is_empty() && !repo.is_empty() { return (owner, repo); }
    }
    (String::new(), String::new())
}
fn gh_token(app: &AppHandle) -> String {
    let raw = { let st = app.state::<AppState>(); let db = st.db.lock_rec(); db.root["settings"]["update"]["ghToken"].as_str().unwrap_or("").to_string() };
    util::resolve_secret(app, &raw)
}
fn gh_headers(token: &str, accept: &str) -> Vec<(String, String)> {
    let mut h = vec![("User-Agent".into(), "OpsDeck".into()), ("Accept".into(), accept.into())];
    if !token.is_empty() { h.push(("Authorization".into(), format!("Bearer {}", token))); }
    h
}
pub fn update_gh_check_inner(app: &AppHandle) -> Value {
    let (owner, repo) = publish_target();
    if owner.is_empty() || repo.is_empty() { return json!({"ok": false, "error": "未配置更新发布仓库"}); }
    let token = gh_token(app);
    let url = format!("https://api.github.com/repos/{}/{}/releases/latest", owner, repo);
    let headers = gh_headers(&token, "application/vnd.github+json");
    match util::curl_http_safe(app, "GET", &url, &headers, None, 12, 1024 * 1024, true) {
        Ok((404, _)) => json!({"ok": true, "latest": Value::Null, "current": env!("CARGO_PKG_VERSION"), "newer": false, "none": true}),
        Ok((s, _)) if !(200..300).contains(&s) => {
            let hint = if s == 401 || s == 403 { "（检查 PAT 权限/有效期）" } else { "" };
            json!({"ok": false, "error": format!("HTTP {}{}", s, hint)})
        }
        Ok((_, body)) => {
            let j: Value = serde_json::from_slice(&body).unwrap_or(Value::Null);
            let latest = j["tag_name"].as_str().unwrap_or("").trim_start_matches('v').to_string();
            let current = env!("CARGO_PKG_VERSION");
            let newer = util::parse_ver(&latest).is_some() && util::cmp_vers(&latest, current) == std::cmp::Ordering::Greater;
            json!({"ok": true, "latest": latest, "current": current, "newer": newer,
                "url": j["html_url"], "notes": util::truncate_chars(j["body"].as_str().unwrap_or(""), 600)})
        }
        Err(e) => json!({"ok": false, "error": e}),
    }
}
pub fn update_gh_download_inner(app: &AppHandle) -> Value {
    let fail = |msg: String| -> Value {
        util::emit_value(app, "update:status", json!({"event": "error", "message": msg}));
        json!({"ok": false, "error": msg})
    };
    let (owner, repo) = publish_target();
    if owner.is_empty() || repo.is_empty() { return fail("未配置更新发布仓库".into()); }
    let token = gh_token(app);
    let meta_url = format!("https://api.github.com/repos/{}/{}/releases/latest", owner, repo);
    let headers = gh_headers(&token, "application/vnd.github+json");
    let meta = match util::curl_http_safe(app, "GET", &meta_url, &headers, None, 12, 1024 * 1024, true) {
        Ok((s, b)) if (200..300).contains(&s) => match serde_json::from_slice::<Value>(&b) { Ok(v) => v, Err(e) => return fail(e.to_string()) },
        Ok((s, _)) => return fail(format!("HTTP {}", s)),
        Err(e) => return fail(e),
    };
    let latest_ver = meta["tag_name"].as_str().unwrap_or("").trim_start_matches('v').to_string();
    let assets = meta["assets"].as_array().cloned().unwrap_or_default();
    let asset = assets.into_iter().find(|a| {
        let n = a["name"].as_str().unwrap_or("");
        n.ends_with("-win.zip") || n.to_lowercase().contains("portable")
    });
    let asset = match asset { Some(a) => a, None => return fail("发布资产中未找到 Windows 压缩包".into()) };
    let dl_url = asset["url"].as_str().or_else(|| asset["browser_download_url"].as_str()).unwrap_or("").to_string();
    if dl_url.is_empty() { return fail("资产下载地址缺失".into()); }
    if !util::outbound_ok(app, &dl_url) { return fail("资产下载地址不允许".into()); }
    let raw_name = asset["name"].as_str().unwrap_or("update.zip");
    let name = Path::new(raw_name).file_name().map(|s| s.to_string_lossy().to_string()).unwrap_or_else(|| "update.zip".into());
    let dest_dir = downloads_dir();
    let _ = std::fs::create_dir_all(&dest_dir);
    let dest = dest_dir.join(&name);
    let dl_headers = vec![
        ("Authorization".to_string(), format!("Bearer {}", token)),
        ("Accept".to_string(), "application/octet-stream".to_string()),
        ("User-Agent".to_string(), "OpsDeck".to_string()),
    ];
    match util::curl_download_safe(app, &dl_url, &dl_headers, 300, 1024 * 1024 * 1024, &dest) {
        Ok(()) => {
            let size = std::fs::metadata(&dest).map(|m| m.len()).unwrap_or(0);
            util::audit(app, "update.download", &name);
            util::emit_value(app, "update:status", json!({"event": "downloaded", "version": latest_ver, "name": name, "size": size}));
            json!({"ok": true, "path": dest.to_string_lossy(), "name": name, "size": size})
        }
        Err(e) => fail(e),
    }
}

/* ================= 保存文件对话框 ================= */
pub fn system_save_file_inner(app: &AppHandle, p_raw: Value) -> Result<Value, String> {
    use tauri_plugin_dialog::DialogExt;
    let p = util::sanitize_value(&p_raw);
    let name = p["name"].as_str().filter(|s| !s.is_empty()).unwrap_or("export");
    let ext = p["ext"].as_str().unwrap_or("txt").trim_start_matches('.');
    let default_path = downloads_dir().join(name);
    let picked = app.dialog().file()
        .set_title("导出日志")
        .set_file_name(default_path.to_string_lossy().to_string())
        .add_filter("File", &[ext])
        .blocking_save_file();
    let path = match picked.and_then(|f| f.into_path().ok()) { Some(p) => p, None => return Ok(Value::Null) };
    if let Some(b64) = p["base64"].as_str().filter(|s| !s.is_empty()) {
        use base64::Engine;
        let bytes = base64::engine::general_purpose::STANDARD.decode(b64).map_err(|e| e.to_string())?;
        std::fs::write(&path, bytes).map_err(|e| e.to_string())?;
    } else {
        std::fs::write(&path, p["text"].as_str().unwrap_or("")).map_err(|e| e.to_string())?;
    }
    Ok(json!(path.to_string_lossy()))
}

/* ================= 日历 / quorum ================= */
pub fn cal_month_inner(p_raw: Value) -> Value {
    let p = util::sanitize_value(&p_raw);
    let props = p["props"].as_array().cloned().unwrap_or_default();
    let now = util::now_ms();
    let (y, mo, _, _, _, _) = util::local_parts(now);
    let dim = match mo { 1 | 3 | 5 | 7 | 8 | 10 | 12 => 31, 4 | 6 | 9 | 11 => 30, 2 => if (y % 4 == 0 && y % 100 != 0) || y % 400 == 0 { 29 } else { 28 }, _ => 30 };
    let mut days: Vec<[i64; 3]> = vec![[0, 0, 0]; dim as usize];
    for pr in &props {
        let ts = pr["ts"].as_i64().or_else(|| pr["ts"].as_f64().map(|f| f as i64)).unwrap_or(0);
        let (py, pmo, pd, _, _, _) = util::local_parts(ts);
        if py != y || pmo != mo { continue; }
        let k = match pr["status"].as_str().unwrap_or("") { "pending" => Some(0), "approved" => Some(1), "rejected" => Some(2), _ => None };
        if let Some(k) = k {
            if pd >= 1 && (pd as usize) <= days.len() { days[(pd - 1) as usize][k] += 1; }
        }
    }
    let out_days: Vec<Value> = days.iter().map(|d| json!({"p": d[0], "a": d[1], "r": d[2]})).collect();
    json!({"month": format!("{:04}-{:02}", y, mo), "days": out_days})
}
pub fn quorum_review_inner(app: &AppHandle) -> Value {
    let stats = { let st = app.state::<AppState>(); let db = st.db.lock_rec(); db.root.get("fedLeaseStats").cloned().unwrap_or(Value::Null) };
    let stats = if stats.is_object() { stats } else { Value::Null };
    let days = stats["firstAt"].as_i64().map(|f| ((util::now_ms() - f) / 86_400_000).max(0)).unwrap_or(0);
    let verdict = if stats.is_null() || days < 90 { "insufficient" }
        else if stats["conflicts"].as_i64().unwrap_or(0) > 10 { "review" } else { "hold" };
    json!({"ok": true, "stats": stats, "daysCollected": days, "verdict": verdict})
}


/* ================= Tauri 命令封装 ================= */
#[tauri::command]
pub fn fed_peers(app: AppHandle) -> Value { json!(fed_list(&app)) }
#[tauri::command]
pub fn fed_add(app: AppHandle, p: Value) -> Value { fed_add_inner(&app, p) }
#[tauri::command]
pub fn fed_remove(app: AppHandle, url: String) -> Value { fed_remove_inner(&app, &url) }
#[tauri::command]
pub fn fed_refresh(app: AppHandle) -> Value { fed_refresh_inner(&app) }
#[tauri::command]
pub fn fed_overview(app: AppHandle) -> Value { fed_overview_inner(&app) }
#[tauri::command]
pub fn fed_profile_snapshot(app: AppHandle) -> Value { fed_profile_snapshot_inner(&app) }
#[tauri::command]
pub fn fed_apply_profile(app: AppHandle, p: Value) -> Value { fed_apply_profile_inner(&app, p) }
#[tauri::command]
pub fn fed_delete_profile(app: AppHandle, id: String) -> Value { fed_delete_profile_inner(&app, &id) }
#[tauri::command]
pub fn fed_guard_check(app: AppHandle, name: String) -> Value { fed_guard_check_inner(&app, &name) }
#[tauri::command]
pub fn agent_decide(app: AppHandle, p: Value) -> Value { agent_decide_inner(&app, p) }
#[tauri::command]
pub fn agent_proposals(app: AppHandle) -> Value { agent_proposals_inner(&app) }
#[tauri::command]
pub fn agent_rollback(app: AppHandle, p: Value) -> Value { agent_rollback_inner(&app, p) }
#[tauri::command]
pub fn agent_restore_logs(app: AppHandle, p: Value) -> Value { agent_restore_logs_inner(&app, p) }
#[tauri::command]
pub fn lan_generate_recovery_codes(app: AppHandle) -> Value { lan_recovery_codes_inner(&app) }
#[tauri::command]
pub fn lan_bio_creds(app: AppHandle, p: Value) -> Value { lan_bio_creds_inner(&app, p) }
#[tauri::command]
pub fn update_gh_check(app: AppHandle) -> Value { update_gh_check_inner(&app) }
#[tauri::command]
pub fn update_gh_download(app: AppHandle) -> Value { update_gh_download_inner(&app) }
#[tauri::command]
pub fn system_save_file(app: AppHandle, p: Value) -> Result<Value, String> { system_save_file_inner(&app, p) }
#[tauri::command]
pub fn cal_month(p: Value) -> Value { cal_month_inner(p) }
#[tauri::command]
pub fn quorum_review(app: AppHandle) -> Value { quorum_review_inner(&app) }
#[tauri::command]
pub fn vault_migrate_credentials(app: AppHandle) -> Value { vault_migrate_credentials_inner(&app) }
#[tauri::command]
pub fn e2e_seed(app: AppHandle, p: Value) -> Value { e2e_seed_inner(&app, p) }
#[tauri::command]
pub fn e2e_seed_proposals(app: AppHandle, p: Value) -> Value { e2e_seed_proposals_inner(&app, p) }
#[tauri::command]
pub fn e2e_bench_logs(app: AppHandle, p: Value) -> Value { e2e_bench_logs_inner(&app, p) }
#[tauri::command]
pub fn market_mirror_check(app: AppHandle) -> Value { crate::market::market_mirror_check(&app) }
#[tauri::command]
pub fn market_quarantine(app: AppHandle, p: Value) -> Value { crate::market::market_quarantine(&app, p) }
#[tauri::command]
pub fn market_owners_save(app: AppHandle, p: Value) -> Value { crate::config::market_owners_save(&app, p) }
#[tauri::command]
pub fn plugins_install(app: AppHandle, url: String, consent: Option<bool>) -> Value { crate::market::install_plugin(&app, url, consent.unwrap_or(false)) }
#[tauri::command]
pub fn plugins_install_from_lock(app: AppHandle, p: Value) -> Value { crate::market::install_from_lock(&app, p) }
#[tauri::command]
pub fn market_list(app: AppHandle) -> Value { crate::market::market_list(&app) }
#[tauri::command]
pub fn market_check(app: AppHandle) -> Value { crate::market::market_check(&app) }
#[tauri::command]
pub fn market_verify_chain(app: AppHandle) -> Value { crate::market::market_verify_chain(&app) }
#[tauri::command]
pub fn alerts_parse(src: String) -> Value { crate::alerts::parse_alert(&src) }
#[tauri::command]
pub fn alerts_mute(app: AppHandle, p: Value) -> Value { crate::alerts::mute_alert(&app, p) }
#[tauri::command]
pub fn alerts_history_clear(app: AppHandle) -> Value { crate::alerts::history_clear(&app) }
#[tauri::command]
pub fn slo_get(app: AppHandle) -> Value { crate::alerts::slo_snapshot(&app) }

/* ================= 其余命令封装（委托 config/market/alerts/extra） ================= */
#[tauri::command]
pub fn selfcheck(app: AppHandle) -> Value { selfcheck_inner(&app) }
#[tauri::command]
pub fn examples_create(app: AppHandle, p: Value) -> Value { examples_create_inner(&app, p) }
#[tauri::command]
pub fn analysis_llm_reset(app: AppHandle, service_id: String) -> Value { analysis_llm_reset_inner(&app, &service_id) }
#[tauri::command]
pub fn api_regen(app: AppHandle) -> Value { api_regen_inner(&app) }
#[tauri::command]
pub fn sync_push(app: AppHandle) -> Value { sync_push_inner(&app) }
#[tauri::command]
pub fn sync_pull(app: AppHandle) -> Value { sync_pull_inner(&app) }
#[tauri::command]
pub fn sync_retry_now(app: AppHandle) -> Value { sync_retry_now_inner(&app) }
#[tauri::command]
pub fn docker_action(app: AppHandle, service_id: String, action: String) -> Value { docker_action_inner(&app, &service_id, &action) }
#[tauri::command]
pub fn plugins_rescan(app: AppHandle) -> Value { let list = crate::market::scan_plugins(&app); json!({"ok": true, "list": list}) }
#[tauri::command]
pub fn lan_qr(app: AppHandle) -> Value { lan_qr_inner(&app) }
#[tauri::command]
pub fn lan_regen(app: AppHandle) -> Value { lan_regen_inner(&app) }
#[tauri::command]
pub fn fts_fed_search(app: AppHandle, p: Value) -> Value { fts_fed_search_inner(&app, p) }
#[tauri::command]
pub fn migrate_scan(p: Value) -> Value { migrate_scan_inner(p) }
#[tauri::command]
pub fn migrate_import(app: AppHandle, p: Value) -> Value { migrate_import_inner(&app, p) }
#[tauri::command]
pub fn config_preview(app: AppHandle) -> Value { crate::config::config_preview(&app) }
#[tauri::command]
pub fn config_apply_set(app: AppHandle, p: Value) -> Value { crate::config::config_apply_set(&app, p) }
#[tauri::command]
pub fn config_rollback(app: AppHandle) -> Value { crate::config::config_rollback(&app) }
#[tauri::command]
pub fn config_pr_list(app: AppHandle) -> Value { crate::config::config_pr_list(&app) }
#[tauri::command]
pub fn config_push(app: AppHandle, pr: Option<bool>) -> Value { crate::config::config_push(&app, pr.unwrap_or(false)) }
#[tauri::command]
pub fn cfgsvc_test(app: AppHandle) -> Value { crate::config::cfgsvc_test(&app) }
#[tauri::command]
pub fn cfgsvc_preview(app: AppHandle) -> Value { crate::config::cfgsvc_preview(&app) }
#[tauri::command]
pub fn cfgsvc_push(app: AppHandle) -> Value { crate::config::cfgsvc_push(&app) }
#[tauri::command]
pub fn cfgsvc_propose(app: AppHandle, p: Value) -> Value { crate::config::cfgsvc_propose(&app, p) }
#[tauri::command]
pub fn cfgsvc_proposals(app: AppHandle) -> Value { crate::config::cfgsvc_proposals(&app) }
#[tauri::command]
pub fn cfgsvc_decide(app: AppHandle, p: Value) -> Value { crate::config::cfgsvc_decide(&app, p) }
#[tauri::command]
pub fn cfgsvc_history(app: AppHandle) -> Value { crate::config::cfgsvc_history(&app) }
#[tauri::command]
pub fn cfgsvc_pull_at(app: AppHandle, ts: Value) -> Value { crate::config::cfgsvc_pull_at(&app, ts) }
#[tauri::command]
pub fn cfgsvc_proposal_detail(app: AppHandle, p: Value) -> Value { crate::config::cfgsvc_proposal_detail(&app, p) }
#[tauri::command]
pub fn cfgsvc_comment(app: AppHandle, p: Value) -> Value { crate::config::cfgsvc_comment(&app, p) }
#[tauri::command]
pub fn cfgsvc_comment_edit(app: AppHandle, p: Value) -> Value { crate::config::cfgsvc_comment_edit(&app, p) }
#[tauri::command]
pub fn cfgsvc_comment_delete(app: AppHandle, p: Value) -> Value { crate::config::cfgsvc_comment_delete(&app, p) }
