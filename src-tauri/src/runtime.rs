use crate::core::{arr_mut_of, arr_of, build_script, kill_tree, normalize_service, MutexExt};
use crate::util;
use crate::AppState;
use portable_pty::Child as _;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::io::{BufRead, BufReader, Read, Write};
use std::process::{Command, Stdio};
use std::sync::Mutex;
use tauri::{AppHandle, Emitter, Manager};

/* [N77] 可重启 HTTP 服务槽：Server::unblock() 让 accept 循环退出，join 后释放端口 */
pub struct ServerSlot {
    pub server: std::sync::Arc<tiny_http::Server>,
    pub join: Option<std::thread::JoinHandle<()>>,
}
impl ServerSlot {
    pub fn stop(mut self) {
        self.server.unblock();
        if let Some(j) = self.join.take() { let _ = j.join(); }
    }
}
pub fn set_service_urls(app: &AppHandle, service_id: &str, urls: Vec<String>) {
    let st = app.state::<AppState>();
    st.urls.lock_rec().insert(service_id.to_string(), urls.clone());
    util::emit_value(app, "service:url", json!({"serviceId": service_id, "urls": urls}));
}
pub struct ProcRec {
    pub pid: u32,
    pub mode: String,
    pub pty: bool,
    pub manual: bool,
    pub token: u64,
    pub terminal_id: Option<String>,
    pub started_at: i64,
    pub writer: Option<Box<dyn Write + Send>>,      // pty 输入
    pub pty_killer: Option<Box<dyn portable_pty::ChildKiller + Send + Sync>>,   /* [R3-A-01] 内嵌 pty 子进程终止句柄（portable-pty 0.8 无 pid 访问器，pid=0 使 kill_tree 无效） */
    pub pty_master: Option<Box<dyn portable_pty::MasterPty + Send>>,   /* [N-2] 保活 ConPTY：launch_service 返回时 drop PtyMaster 会关闭伪控制台并连带终止 pty 子进程（0xC0000142 瞬死）——必须随会话存活 */
}
/* [N89] 对齐 Electron `running` Map 的插入序：keys()/iter() 按首次启动顺序（停止后重启排到末尾，覆盖已有键保持原位）；
   `on_app_exit` 的 lastRunning 落盘与 `stop_all` 停止顺序因此确定，不再受 HashMap 随机序影响 */
#[derive(Default)]
pub struct RunningMap {
    map: HashMap<String, ProcRec>,
    order: Vec<String>,
}
impl RunningMap {
    pub fn new() -> Self { Self::default() }
    pub fn insert(&mut self, key: String, val: ProcRec) -> Option<ProcRec> {
        if !self.map.contains_key(&key) { self.order.push(key.clone()); }
        self.map.insert(key, val)
    }
    pub fn remove(&mut self, key: &str) -> Option<ProcRec> {
        let removed = self.map.remove(key);
        if removed.is_some() { self.order.retain(|k| k != key); }
        removed
    }
    pub fn contains_key(&self, key: &str) -> bool { self.map.contains_key(key) }
    pub fn get(&self, key: &str) -> Option<&ProcRec> { self.map.get(key) }
    pub fn get_mut(&mut self, key: &str) -> Option<&mut ProcRec> { self.map.get_mut(key) }
    pub fn len(&self) -> usize { self.map.len() }
    pub fn keys(&self) -> impl Iterator<Item = &String> + '_ {
        self.order.iter().filter(move |k| self.map.contains_key(k.as_str()))
    }
    pub fn iter(&self) -> impl Iterator<Item = (&String, &ProcRec)> + '_ {
        self.order.iter().filter_map(move |k| self.map.get(k).map(|v| (k, v)))
    }
}
static TOKEN: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
pub fn now_ms() -> i64 { std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0) }
/* [N76] 从输出片段检测本地服务 URL（与 process-service.js detectUrls 同规则，不引入 regex） */
fn parse_port_run(digits: &str) -> Option<String> {
    let all: String = digits.chars().take_while(|c| c.is_ascii_digit()).collect();
    if all.len() < 2 || all.len() > 5 { return None; }        /* 2-5 位；>5 位按 JS (?!\d) 语义不匹配 */
    if all.len() >= 4 && all.parse::<u32>().ok().map(|p| p == 0 || p > 65535).unwrap_or(true) { return None; }
    Some(all)
}
fn skip_sep(s: &str) -> &str {
    s.trim_start().trim_start_matches(|c: char| c == ':' || c == '：').trim_start()
}
fn local_urls_in(text: &str) -> Vec<String> {
    let lower = text.to_ascii_lowercase();
    let mut ports: Vec<String> = Vec::new();
    for marker in ["localhost:", "127.0.0.1:", "0.0.0.0:", "[::1]:"] {
        for (i, _) in lower.match_indices(marker) {
            if let Some(p) = parse_port_run(&lower[i + marker.len()..]) { ports.push(p); }
        }
    }
    for (i, _) in lower.match_indices("on port") {
        let rest = skip_sep(&lower[i + 7..]);
        if let Some(p) = parse_port_run(rest) { if p.len() >= 4 { ports.push(p); } }
    }
    for (i, _) in text.match_indices("端口") {
        let rest = skip_sep(&text[i + "端口".len()..]);
        if let Some(p) = parse_port_run(rest) { if p.len() >= 4 { ports.push(p); } }
    }
    ports.into_iter().map(|p| format!("http://localhost:{}", p)).collect()
}
fn tail_keep(s: &str, max: usize) -> String {
    let count = s.chars().count();
    if count <= max { s.to_string() } else { s.chars().skip(count - max).collect() }
}
fn emit_status(app: &AppHandle) {
    let st = app.state::<crate::AppState>();
    let mut info = serde_json::Map::new();
    for (id, r) in st.running.lock_rec().iter() {
        info.insert(id.clone(), json!({"mode": r.mode, "startedAt": r.started_at, "pid": r.pid,
            "terminalId": r.terminal_id, "pty": r.pty}));
    }
    let _ = app.emit("service:status", Value::Object(info));
}
pub fn resolve_terminal(db: &Value, svc: &Value, cmds: &Value) -> Option<Value> {
    let terms = db["terminals"].as_array()?;
    for c in cmds.as_array().unwrap_or(&vec![]) {
        if let Some(tid) = c["terminalId"].as_str() {
            if let Some(t) = terms.iter().find(|x| x["id"].as_str() == Some(tid)) { return Some(t.clone()); }
        }
    }
    let pref: &[(&str, &[&str])] = &[
        ("npm", &["bash","powershell","pwsh","cmd","wt"]),
        ("python", &["powershell","pwsh","cmd","bash","wt"]),
        ("docker", &["bash","powershell","pwsh","cmd","wt"]),
    ];
    let fallback = match svc["type"].as_str().unwrap_or("generic") {
        "node" => "npm", "python" => "python", "docker" => "docker", _ => "generic",
    };
    let mut ordered: Vec<&str> = vec![];
    for (k, list) in pref { if *k == fallback { for x in *list { if !ordered.contains(&x) { ordered.push(x); } } } }
    for x in ["bash","powershell","pwsh","cmd","wt"] { if !ordered.contains(&x) { ordered.push(x); } }
    for tt in ordered {
        if let Some(t) = terms.iter().find(|x| x["type"].as_str() == Some(tt) && x["path"].as_str().is_some()) { return Some(t.clone()); }
    }
    terms.first().cloned()
}
/* launch_service 内嵌分支之前插入：远程分支（与 Node 端同策略） */
pub fn launch_remote(app: &AppHandle, svc: &Value, cmds: &Value, external: bool) -> Result<Value, String> {
    use crate::core::build_script;
    let st = app.state::<crate::AppState>();
    let mut db = st.db.lock_rec();
    let host = svc["host"].as_str().unwrap_or("local");
    let dir = if host == "wsl" {
        let p = svc["remote"]["path"].as_str()
            .map(|s| s.to_string())
            .unwrap_or_else(|| to_wsl_path(svc["path"].as_str().unwrap_or(".")));
        p
    } else {
        svc["remote"]["path"].as_str().unwrap_or_else(|| svc["path"].as_str().unwrap_or(".")).to_string()
    };
    let script = build_script(cmds, "bash", external);
    let mut pre = format!("cd '{}'", dir);
    for e in svc["env"].as_array().unwrap_or(&vec![]) {
        if let (Some(k), Some(v)) = (e["key"].as_str(), e["value"].as_str()) {
            let resolved = crate::util::resolve_secret(app, v);
            pre.push_str(&format!(" && export {}='{}'", k, resolved.replace('\'', "'\\''")));
        }
    }
    let full = format!("{} && {}", pre, script);
    let token = TOKEN.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
    let child = if host == "wsl" {
        std::process::Command::new("wsl.exe").args(["-e", "bash", "-lc", &format!("{}; exec bash", full)])
            .creation_flags_win().spawn().map_err(|e| e.to_string())?
    } else {
        let r = &svc["remote"];
        std::process::Command::new("ssh").args([
            "-t", "-p", r["sshPort"].as_u64().unwrap_or(22).to_string().as_str(),
            &format!("{}@{}", r["sshUser"].as_str().unwrap_or(""), r["sshHost"].as_str().unwrap_or("")),
            &full,
        ]).creation_flags_win().spawn().map_err(|e| e.to_string())?
    };
    let pid = child.id();
    let mut recs = st.running.lock_rec();
    recs.insert(svc["id"].as_str().unwrap_or("").to_string(), ProcRec {
        pid, mode: "external".into(), pty: false, manual: false, token,
        terminal_id: None, started_at: now_ms(), writer: None, pty_killer: None, pty_master: None,
    });
    drop(recs); drop(db);
    record_launch(app, svc["id"].as_str().unwrap_or(""), &full, "external");
    emit_status(app);
    spawn_exit_watcher(app.clone(), svc["id"].as_str().unwrap_or("").to_string(), child, token);
    Ok(json!({"ok": true, "pid": pid}))
}
pub fn to_wsl_path(p: &str) -> String {
    let b = p.replace('\\', "/");
    if let Some(rest) = b.strip_prefix(|c: char| c.is_ascii_alphabetic()).filter(|_| b.len() > 2 && b.as_bytes()[1] == b':' as u8) {
        let drive = b.chars().next().map(|c| c.to_ascii_lowercase()).unwrap_or('c');
        format!("/mnt/{}/{}", drive, &b[3..])
    } else { p.to_string() }
}
trait WinFlags { fn creation_flags_win(&mut self) -> &mut Self; }
#[cfg(windows)]
impl WinFlags for std::process::Command {
    fn creation_flags_win(&mut self) -> &mut Self { use std::os::windows::process::CommandExt; self.creation_flags(0x08000000); self }
}
#[cfg(not(windows))]
impl WinFlags for std::process::Command { fn creation_flags_win(&mut self) -> &mut Self { self } }
/* [N81] 对齐 Electron process-service.missingSecrets/childEnv：env ${SECRET:name} 缺失提示 + 启动时解析注入密钥 */
fn missing_secret_names(unlocked: bool, secrets: &Value, svc: &Value) -> Vec<String> {
    let mut miss: Vec<String> = Vec::new();
    for e in svc["env"].as_array().unwrap_or(&vec![]) {
        let Some(val) = e["value"].as_str() else { continue; };
        let mut rest = val;
        while let Some(i) = rest.find("${SECRET:") {
            let after = &rest[i + 9..];
            match after.find('}') {
                Some(j) => {
                    let name = &after[..j];
                    let exists = unlocked && secrets.get(name).map(|x| !x.is_null()).unwrap_or(false);
                    if !exists && !name.is_empty() && !miss.iter().any(|x| x == name) { miss.push(name.to_string()); }
                    rest = &after[j + 1..];
                }
                None => break,
            }
        }
    }
    miss
}
fn apply_svc_env(cmd: &mut Command, app: &AppHandle, svc: &Value) {
    cmd.env("PYTHONIOENCODING", "utf-8").env("FORCE_COLOR", "1");
    for e in svc["env"].as_array().unwrap_or(&vec![]) {
        if let (Some(k), Some(v)) = (e["key"].as_str(), e["value"].as_str()) {
            cmd.env(k, util::resolve_secret(app, v));
        }
    }
}
pub fn launch_service(app: &AppHandle, service_id: &str, mode: Option<&str>, terminal_id: Option<&str>) -> Result<Value, String> {
    let st = app.state::<crate::AppState>();
    let dir = app.state::<Mutex<std::path::PathBuf>>().lock_rec().clone();
    let mut db = st.db.lock_rec();
    let svc = arr_mut_of(&mut db.root, "services").iter_mut()
        .find(|s| s["id"].as_str() == Some(service_id)).ok_or("服务不存在")?.clone();
    /* [N79] 校验与文案对齐 Electron launchServiceById */
    if svc["archived"].as_bool().unwrap_or(false) { return Err("已归档的服务不可启动".into()); }
    if st.running.lock_rec().contains_key(service_id) { return Err("服务已在运行".into()); }
    let cmds: Value = svc["commands"].clone();
    let enabled: Vec<&Value> = cmds.as_array().map(|a| a.iter().filter(|c|
        c["cmd"].as_str().map(|s| !s.is_empty()).unwrap_or(false)
            && c["enabled"].as_bool().unwrap_or(true)).collect()).unwrap_or_default();
    if enabled.is_empty() { return Err("没有已启用的启动命令".into()); }
    let host = svc["host"].as_str().unwrap_or("local");
    if host == "wsl" && !cfg!(windows) { return Err("WSL 运行仅支持 Windows".into()); }
    if host == "ssh" && svc["remote"]["sshHost"].as_str().map(|s| s.trim().is_empty()).unwrap_or(true) {
        return Err("SSH 服务需要填写主机地址".into());
    }
    let requested = mode.filter(|m| *m == "external" || *m == "embedded");
    let mode = requested.unwrap_or(db.root["settings"]["launchMode"].as_str().unwrap_or("embedded")).to_string();
    let token = TOKEN.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
    /* [N81] 启动前记录缺失密钥（对齐 Electron log.secretMissing） */
    {
        let (unlocked, secrets) = { let v = st.vault.lock_rec(); (v.key.is_some(), v.data.get("secrets").cloned().unwrap_or(json!({}))) };
        let miss = missing_secret_names(unlocked, &secrets, &svc);
        if !miss.is_empty() {
            let names = miss.join("、");
            let lang = db.root["settings"]["language"].as_str().unwrap_or("system");
            let text = util::i18n_t_cfg(app, Some(lang), "log.secretMissing", &[("name", &names)]);
            crate::fts::log_append(app, service_id, "system", &text);
        }
    }
    let mut recs = st.running.lock_rec();
    if mode == "external" {
        let terminal = terminal_id.and_then(|id| db.root["terminals"].as_array().and_then(|a| a.iter().find(|x| x["id"].as_str() == Some(id)).cloned()))
            .or_else(|| resolve_terminal(&db.root, &svc, &cmds)).ok_or("未找到可用终端，请先在「终端管理」中添加")?;
        let kind = match terminal["type"].as_str().unwrap_or("") { "bash" => "bash", "pwsh" => "ps7", "powershell" => "ps5", _ => "cmd" };
        let script = build_script(&cmds, kind, true);
        let mut c = Command::new(terminal["path"].as_str().unwrap_or("bash"));
        let path = svc["path"].as_str().unwrap_or(".");
        c.current_dir(path);
        apply_svc_env(&mut c, app, &svc);
        match kind {
            "bash" => { c.args(["-l", "-c", &format!("{}; exec bash", script)]); }
            "cmd" => { c.args(["/k", &format!("chcp 65001>nul & {}", script)]); }
            _ => { c.args(["-NoExit", "-ExecutionPolicy", "Bypass", "-Command", &script]); }
        }
        let child = c.spawn().map_err(|e| e.to_string())?;
        let child_pid = child.id();
        recs.insert(service_id.into(), ProcRec { pid: child_pid, mode: "external".into(), pty: false, manual: false, token, terminal_id: terminal["id"].as_str().map(String::from), started_at: now_ms(), writer: None, pty_killer: None, pty_master: None });
        drop(recs); drop(db);
        let mode_label = format!("external:{}", terminal["name"].as_str().unwrap_or(""));
        record_launch(app, service_id, &script, &mode_label);
        emit_status(app);
        set_probing_state(app, service_id, &svc);
        set_service_urls(app, service_id, Vec::new());
        spawn_exit_watcher(app.clone(), service_id.to_string(), child, token);
        Ok(json!({"ok": true, "pid": child_pid, "mode": mode}))
    } else {
        // 内嵌：portable-pty 交互式（Windows 走 cmd，Unix 走 login shell）
        let pair = portable_pty::native_pty_system().openpty(portable_pty::PtySize { rows: 30, cols: 100, pixel_width: 0, pixel_height: 0 })
            .map_err(|e| e.to_string())?;
        let mut builder = if cfg!(windows) {
            let mut b = portable_pty::CommandBuilder::new("cmd.exe");
            b.cwd(path_of(&svc));
            b
        } else {
            let mut b = portable_pty::CommandBuilder::new(std::env::var("SHELL").unwrap_or_else(|_| "/bin/bash".into()));
            b.arg("-l"); b.cwd(path_of(&svc));
            b
        };
        builder.env("PYTHONIOENCODING", "utf-8");
        builder.env("FORCE_COLOR", "1");
        for e in svc["env"].as_array().unwrap_or(&vec![]) {
            if let (Some(k), Some(v)) = (e["key"].as_str(), e["value"].as_str()) {
                builder.env(k, util::resolve_secret(app, v));
            }
        }
        let mut child = pair.slave.spawn_command(builder).map_err(|e| e.to_string())?;
        let pty_killer = child.clone_killer();   /* [R3-A-01] stop_service 经句柄终止（pid=0 时 taskkill 恒拒） */
        let pid: u32 = 0; /* portable-pty 0.8 Child 无 pid 访问器；真实 pid 由退出观察线程上报 */
        let mut reader = BufReader::new(pair.master.try_clone_reader().map_err(|e| e.to_string())?);
        let mut writer = pair.master.take_writer().map_err(|e| e.to_string())?;
        let script = build_script(&cmds, if cfg!(windows) { "cmd" } else { "bash" }, false);
        let init = if cfg!(windows) { format!("chcp 65001>nul\r\n{}\r\n", script) } else { format!("{}\n", script) };
        let _ = writer.write_all(init.as_bytes());
        /* [N-2] PtyMaster 随会话保活（存入 ProcRec，随 stop_service 移除才释放）——
           原实现在 launch_service 返回时 drop `pair` → ClosePseudoConsole 连带终止 pty 子进程（0xC0000142 瞬死），内嵌模式从未真正可用 */
        recs.insert(service_id.into(), ProcRec { pid, mode: "embedded".into(), pty: true, manual: false, token, terminal_id: None, started_at: now_ms(), writer: Some(Box::new(writer)), pty_killer: Some(pty_killer), pty_master: Some(pair.master) });
        drop(recs); drop(db);
        record_launch(app, service_id, &script, "embedded");
        emit_status(app);
        set_probing_state(app, service_id, &svc);
        set_service_urls(app, service_id, Vec::new());
        // 输出线程 → pty:data + service:log（落盘+FTS）+ service:url
        let app2 = app.clone(); let sid = service_id.to_string();
        std::thread::spawn(move || {
            let mut buf = String::new();
            let mut seen_urls: Vec<String> = Vec::new();
            let mut tail = String::new();
            loop {
                buf.clear();
                match reader.read_line(&mut buf) {
                    Ok(0) | Err(_) => break,
                    Ok(_) => {
                        let _ = app2.emit("pty:data", json!({"serviceId": sid, "data": buf.clone()}));
                        crate::fts::log_append(&app2, &sid, "stdout", &buf);
                        let combined = format!("{}{}", tail, buf);
                        tail = tail_keep(&combined, 200);
                        let mut changed = false;
                        for u in local_urls_in(&combined) {
                            if !seen_urls.contains(&u) { seen_urls.push(u); changed = true; }
                        }
                        if changed {
                            let st = app2.state::<AppState>();
                            st.urls.lock_rec().insert(sid.clone(), seen_urls.clone());
                            util::emit_value(&app2, "service:url", json!({"serviceId": sid, "urls": seen_urls}));
                        }
                    }
                }
            }
        });
        let app3 = app.clone(); let sid2 = service_id.to_string();
        std::thread::spawn(move || {
            if let Ok(status) = child.wait() { on_exit(&app3, &sid2, token, Some(status.exit_code() as i32)); }
        });
        Ok(json!({"ok": true, "pid": pid, "mode": "embedded", "pty": true}))
    }
}
/* [N79] 对齐 Electron launchWithDeps/waitReady：依赖闭包拓扑启动、跳过已运行、环检测、健康就绪等待 */
async fn wait_ready(app: &AppHandle, id: &str, timeout_ms: u64) -> bool {
    let t0 = std::time::Instant::now();
    loop {
        {
            let st = app.state::<crate::AppState>();
            let ready = st.health.lock_rec().get(id).map(|s| s == "ready").unwrap_or(false);
            if ready { return true; }
            if !st.running.lock_rec().contains_key(id) { return false; }
        }
        if t0.elapsed().as_millis() as u64 > timeout_ms { return false; }
        tokio::time::sleep(std::time::Duration::from_millis(500)).await;
    }
}
pub async fn launch_with_deps(app: &AppHandle, service_id: &str) -> Result<Value, String> {
    let (found, closure, services) = {
        let st = app.state::<crate::AppState>();
        let db = st.db.lock_rec();
        let services: Vec<Value> = arr_of(&db.root, "services").to_vec();
        let found = services.iter().any(|s| s["id"].as_str() == Some(service_id));
        let closure = util::dep_closure(&services, service_id);
        (found, closure, services)
    };
    if !found { return Err("服务不存在".into()); }
    let (order, cycle) = util::topo_sort(&closure);
    if cycle { return Err("依赖关系存在循环，无法保存".into()); }
    for id in order {
        if id == service_id { continue; }
        let dep = match services.iter().find(|s| s["id"].as_str() == Some(id.as_str())) { Some(d) => d.clone(), None => continue };
        let name = dep["name"].as_str().unwrap_or("").to_string();
        let already = {
            let st = app.state::<crate::AppState>();
            let val = st.running.lock_rec().contains_key(&id);
            val
        };
        if already {
            crate::fts::log_append(app, service_id, "system", &format!("↷ 依赖「{}」已在运行", name));
            continue;
        }
        match launch_service(app, &id, None, None) {
            Ok(_) => {}
            Err(e) => {
                crate::fts::log_append(app, service_id, "system", &format!("⚠ 依赖「{}」启动失败：{}", name, e));
                continue;
            }
        }
        if dep["health"]["type"].as_str().unwrap_or("none") != "none" {
            crate::fts::log_append(app, service_id, "system", &format!("… 等待「{}」就绪", name));
            let timeout_ms = (dep["health"]["timeout"].as_f64().unwrap_or(120.0).max(10.0) * 1000.0) as u64;
            if !wait_ready(app, &id, timeout_ms).await {
                crate::fts::log_append(app, service_id, "system", &format!("⚠ 等待「{}」就绪超时，继续启动", name));
            }
        }
    }
    launch_service(app, service_id, None, None)
}
fn path_of(svc: &Value) -> &str { svc["path"].as_str().unwrap_or(".") }
fn spawn_exit_watcher(app: AppHandle, sid: String, mut child: std::process::Child, token: u64) {
    std::thread::spawn(move || {
        if let Ok(status) = child.wait() { on_exit(&app, &sid, token, status.code()); }
    });
}
fn notify_event(app: &AppHandle, event: &str, svc: &Value, message: &str) {
    let on = {
        let st = app.state::<AppState>();
        let db = st.db.lock_rec();
        crate::util::as_truthy(&db.root["settings"]["notify"]["events"][event])
    };
    if !on { return; }
    /* [N81] 对齐 Electron notify-service：webhook 成功/失败记服务日志 nt.sent/nt.fail；跳过（未配置/出站拒绝）不记 */
    let res = crate::util::send_webhook(app, event, svc["name"].as_str().unwrap_or(""), message);
    let sid = svc["id"].as_str().unwrap_or("");
    if !sid.is_empty() {
        match res {
            crate::util::WebhookResult::Sent => {
                let text = util::i18n_t(app, "nt.sent", &[]);
                crate::fts::log_append(app, sid, "system", &text);
            }
            crate::util::WebhookResult::Failed => {
                let text = util::i18n_t(app, "nt.fail", &[]);
                crate::fts::log_append(app, sid, "system", &text);
            }
            crate::util::WebhookResult::Skipped => {}
        }
    }
}
pub fn record_launch(app: &AppHandle, id: &str, script: &str, mode: &str) {
    /* [N80] 对齐 Electron history-service.recordLaunch：追加 {id,ts,serviceId,script,mode,exitCode:null,durationMs:null}，上限 500 */
    let st = app.state::<AppState>();
    let mut db = st.db.lock_rec();
    if !db.root["history"].is_array() { db.root["history"] = json!([]); }
    let arr = arr_mut_of(&mut db.root, "history");
    arr.push(json!({"id": crate::util::uuid(), "ts": now_ms(), "serviceId": id,
        "script": crate::util::truncate_chars(script, 2000), "mode": mode,
        "exitCode": Value::Null, "durationMs": Value::Null}));
    if arr.len() > 500 { let drop_n = arr.len() - 500; arr.drain(0..drop_n); }
    let dir = crate::util::data_dir(app);
    st.persist_db(db, &dir);
}
pub fn record_exit(app: &AppHandle, id: &str, code: Option<i32>) {
    /* [N80] 对齐 Electron recordExit：回填最近一条未退出记录 exitCode/durationMs */
    let st = app.state::<AppState>();
    let mut db = st.db.lock_rec();
    let arr = arr_mut_of(&mut db.root, "history");
    let pos = arr.iter().rposition(|x| x["serviceId"].as_str() == Some(id) && x["exitCode"].is_null());
    if let Some(i) = pos {
        let ts = arr[i]["ts"].as_i64().unwrap_or(0);
        arr[i]["exitCode"] = match code { Some(c) => json!(c), None => Value::Null };
        arr[i]["durationMs"] = json!(crate::runtime::now_ms() - ts);
        let dir = crate::util::data_dir(app);
        st.persist_db(db, &dir);
    }
}
fn on_exit(app: &AppHandle, sid: &str, token: u64, code: Option<i32>) {
    /* [N80] 对齐 Electron onProcExit：手动停止/旧令牌不写退出日志、不触发崩溃告警与自动重启；非零退出评估 crash 事件告警 */
    let st = app.state::<crate::AppState>();
    let manual = st.manual_tokens.lock_rec().remove(&token);   /* [N82] 读取即清理，避免手动停止令牌集合无界增长 */
    let had_rec = {
        let mut recs = st.running.lock_rec();
        match recs.get(sid) {
            Some(r) if r.token == token => { recs.remove(sid); true }
            Some(_) => return,
            None => false,
        }
    };
    record_exit(app, sid, code);
    if manual || !had_rec {
        if manual { emit_status(app); }
        return;
    }
    crate::fts::log_append(app, sid, "system", &format!("■ 进程已退出（退出码 {}）", code.map(|c| c.to_string()).unwrap_or("null".into())));
    stop_health(app, sid, false);
    st.metrics_prev.lock_rec().remove(sid);
    st.history.lock_rec().remove(sid);
    emit_status(app);
    if let Some(code) = code {
        if code != 0 {
            let svc = { let db = st.db.lock_rec(); arr_of(&db.root, "services").iter().find(|s| s["id"].as_str() == Some(sid)).cloned() };
            if let Some(svc) = svc {
                notify_event(app, "crash", &svc, &format!("■ 进程已退出（退出码 {}）", code));
                crate::alerts::eval_event_alerts(app, "crash", &svc);
            }
            maybe_auto_restart(app, sid, &format!("exit {}", code));
        }
    }
}
/* [N80] 对齐 health-service：按服务计数、指数退避上限、上限日志+通知、60s 稳定清零（原全局静态 AR 跨服务串扰） */
fn maybe_auto_restart(app: &AppHandle, sid: &str, reason: &str) {
    let st = app.state::<crate::AppState>();
    let svc = { let db = st.db.lock_rec(); db.root["services"].as_array().and_then(|a| a.iter().find(|s| s["id"].as_str() == Some(sid))).cloned() };
    let Some(svc) = svc else { return; };
    if !svc["autoRestart"]["enabled"].as_bool().unwrap_or(false) || svc["archived"].as_bool().unwrap_or(false) { return; }
    let max = svc["autoRestart"]["maxRetries"].as_i64().unwrap_or(3).clamp(1, 10);
    let base = svc["autoRestart"]["backoffSec"].as_i64().unwrap_or(5).clamp(1, 600);
    let retries = {
        let mut m = st.auto_restart_counts.lock_rec();
        let e = m.entry(sid.to_string()).or_insert(0);
        if (*e as i64) >= max { *e } else { let r = *e; *e += 1; r }
    };
    if retries as i64 >= max {
        let msg = format!("⛔ 自动重启已达上限（{} 次），停止重试", max);
        crate::fts::log_append(app, sid, "system", &msg);
        notify_event(app, "autoRestart", &svc, &msg);
        return;
    }
    let n = retries + 1;
    let delay = base.saturating_mul(1i64 << retries.min(20));
    crate::fts::log_append(app, sid, "system", &format!("🔁 将在 {} 秒后自动重启（第 {} 次，原因：{}）", delay, n, reason));
    notify_event(app, "autoRestart", &svc, &format!("将在 {}s 后自动重启（第 {} 次）", delay, n));
    let app2 = app.clone(); let sid2 = sid.to_string();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(std::time::Duration::from_secs(delay.max(1) as u64)).await;
        match launch_service(&app2, &sid2, None, None) {
            Ok(_) => {
                let app3 = app2.clone(); let sid3 = sid2.clone();
                tauri::async_runtime::spawn(async move {
                    tokio::time::sleep(std::time::Duration::from_secs(60)).await;
                    let st = app3.state::<crate::AppState>();
                    let still = st.running.lock_rec().contains_key(&sid3);
                    let mut m = st.auto_restart_counts.lock_rec();
                    if still && m.contains_key(&sid3) {
                        m.insert(sid3.clone(), 0);
                        drop(m);
                        crate::fts::log_append(&app3, &sid3, "system", "✓ 服务稳定运行，自动重启计数已清零");
                    }
                });
            }
            Err(_) => { app2.state::<crate::AppState>().auto_restart_counts.lock_rec().remove(&sid2); }
        }
    });
}
pub fn stop_service(app: &AppHandle, sid: &str) -> Result<Value, String> {
    let st = app.state::<crate::AppState>();
    let (token, pid) = {
        let mut recs = st.running.lock_rec();
        let r = recs.get_mut(sid).ok_or("服务未在运行")?;
        r.manual = true;
        let token = r.token;
        /* [R3-A-01] 内嵌 pty 先经句柄终止（portable-pty 0.8 无 pid，记录恒 0，taskkill /pid 0 被 Windows 拒绝）；
           kill_tree 兜底覆盖外部模式（真实 pid），对内嵌 pid=0 为无害 no-op */
        if let Some(k) = r.pty_killer.as_mut() { let _ = k.kill(); }
        let pid = r.pid;
        recs.remove(sid);
        (token, pid)
    };
    st.manual_tokens.lock_rec().insert(token);   /* [N80] 手动停止令牌：退出观察线程补 recordExit 但不触发自动重启/崩溃告警 */
    crate::fts::log_append(app, sid, "system", "⏹ 正在终止进程树…");
    if pid != 0 { kill_tree(pid); }   /* [N-2] pid=0（pty 无句柄记录）时 taskkill /pid 0 只会徒劳枚举关键系统进程，跳过 */
    stop_health(app, sid, false);
    st.metrics_prev.lock_rec().remove(sid);
    emit_status(app);
    Ok(json!({"ok": true}))
}
pub fn start_all(app: AppHandle) {
    let st = app.state::<crate::AppState>();
    let ids: Vec<String> = {
        let db = st.db.lock_rec();
        arr_of(&db.root, "services").iter()
            .filter(|s| !s["archived"].as_bool().unwrap_or(false))
            .filter(|s| s["commands"].as_array().map(|a| !a.is_empty()).unwrap_or(false))
            .filter_map(|s| s["id"].as_str().map(String::from)).collect()
    };
    for id in ids { if !st.running.lock_rec().contains_key(&id) { let _ = launch_service(&app, &id, None, None); } }
}
pub fn stop_all(app: AppHandle) {
    let st = app.state::<crate::AppState>();
    let ids: Vec<String> = st.running.lock_rec().keys().cloned().collect();
    for id in ids { let _ = stop_service(&app, &id); }
}
/* [N84] 对齐 Electron shell-service restoreLastRunning：restoreOnStart 为真时筛选 lastRunning 中仍存在且未归档的服务 id（保留顺序与重复） */
fn restore_ids(settings: &Value, last_running: &Value, services: &Value) -> Vec<String> {
    if !util::as_truthy(&settings["restoreOnStart"]) { return Vec::new(); }
    let Some(last) = last_running.as_array() else { return Vec::new(); };
    let svcs = services.as_array().map(|a| a.as_slice()).unwrap_or(&[]);
    last.iter().filter_map(|x| x.as_str())
        .filter(|id| svcs.iter().any(|s| s["id"].as_str() == Some(*id) && !util::as_truthy(&s["archived"])))
        .map(String::from).collect()
}
pub fn restore_last_running(app: &AppHandle) {
    let ids = {
        let st = app.state::<crate::AppState>();
        let db = st.db.lock_rec();
        restore_ids(&db.root["settings"], &db.root["lastRunning"], &db.root["services"])
    };
    for id in ids {
        let _ = launch_service(app, &id, None, None);
        std::thread::sleep(std::time::Duration::from_millis(500));
    }
}
/* [N84] 对齐 Electron DEFAULT_SETTINGS.stopEmbeddedOnQuit=true：缺省 true，其余按 JS truthy */
fn stop_embedded_enabled(settings: &Value) -> bool {
    match settings.get("stopEmbeddedOnQuit") { Some(v) => util::as_truthy(v), None => true }
}
/* [N84] 对齐 Electron process-service.stopAllEmbedded：退出时仅终止 embedded 运行记录（不写退出日志/不发事件）；
   Tauri pty 记录 pid=0，经 pty_killer 句柄终止（external 不处理） */
pub fn stop_all_embedded(app: &AppHandle) {
    let st = app.state::<crate::AppState>();
    {
        let db = st.db.lock_rec();
        if !stop_embedded_enabled(&db.root["settings"]) { return; }
    }
    let mut stopped: Vec<(u64, u32)> = Vec::new();
    {
        let mut recs = st.running.lock_rec();
        let ids: Vec<String> = recs.iter().filter(|(_, r)| r.mode == "embedded").map(|(id, _)| id.clone()).collect();
        for id in ids {
            if let Some(mut r) = recs.remove(&id) {
                if let Some(k) = r.pty_killer.as_mut() { let _ = k.kill(); }
                stopped.push((r.token, r.pid));
            }
        }
    }
    for (token, pid) in stopped {
        st.manual_tokens.lock_rec().insert(token);
        if pid != 0 { kill_tree(pid); }
    }
}
/* [N84/N97] 对齐 Electron lifecycle before-quit：记录当前运行集合并落盘（快照先于停内嵌，保证 embedded id 不丢） */
fn snapshot_last_running(app: &AppHandle) {
    let st = app.state::<crate::AppState>();
    let ids: Vec<String> = st.running.lock_rec().keys().cloned().collect();
    let mut db = st.db.lock_rec();
    db.root["lastRunning"] = json!(ids);
    st.persist_db(db, &util::data_dir(app));
}
pub fn on_app_exit(app: &AppHandle) {
    snapshot_last_running(app);
    stop_all_embedded(app);
}
/* [N97] 对齐 Electron before-quit 两段式退出（首请求 preventDefault + 置 quitting + 异步落盘后再 app.quit，
   二段请求放行/三入拦截）：Tauri 的 FTS 聚类持久化为同步原子写（无 Electron worker 700ms 等待）、
   `persist_db` 亦同步原子落盘（SaveQueue 串行，无 Electron saveDb(true) ≤2s 异步竞态），
   故在后台线程同步完成“聚类持久化 → lastRunning 落盘 → 停内嵌服务”后置完成标记并请求退出 */
#[derive(Debug, PartialEq, Eq, Clone, Copy)]
pub enum ExitAction { PreventLastWindow, BeginFlush, PreventFlushing, AllowExit }
pub fn exit_request_action(platform: &str, code_is_some: bool, windows_empty: bool, quitting: bool,
                           last_window_closed: bool, flush_started: bool, flush_done: bool) -> ExitAction {
    if should_prevent_last_window_exit(platform, code_is_some, windows_empty, quitting, last_window_closed) {
        return ExitAction::PreventLastWindow;
    }
    if flush_done { return ExitAction::AllowExit; }
    if flush_started { return ExitAction::PreventFlushing; }
    ExitAction::BeginFlush
}
pub fn run_exit_flush(app: &AppHandle) {
    crate::fts::persist_clusters(app);
    snapshot_last_running(app);
    stop_all_embedded(app);
    app.state::<crate::AppState>().exit_flushed.store(true, std::sync::atomic::Ordering::SeqCst);
    app.exit(0);
}
/* ---------- 健康探针循环（[N81] 对齐 health-service：按服务首探 1.5s + interval(2-60s, 默认5s)、代次守卫、
   probing→ready/timeout、3s http/tcp 与 8s plugin probeCmd、事件/自动重启/docker 提案） ---------- */
fn bump_health_gen(app: &AppHandle, id: &str) -> u64 {
    let st = app.state::<crate::AppState>();
    let mut g = st.health_gen.lock_rec();
    let e = g.entry(id.to_string()).or_insert(0);
    *e += 1;
    *e
}
fn set_health_state(app: &AppHandle, id: &str, state: &str) {
    let st = app.state::<crate::AppState>();
    let prev = st.health.lock_rec().get(id).cloned();
    if prev.as_deref() == Some(state) { return; }
    st.health.lock_rec().insert(id.to_string(), state.to_string());
    {
        let mut hh = st.health_history.lock_rec();
        let vec = hh.entry(id.to_string()).or_default();
        if vec.last().map(|x| x.1 != state).unwrap_or(true) {
            vec.push((now_ms(), state.to_string()));
            if vec.len() > 500 { let drop_n = vec.len() - 500; vec.drain(0..drop_n); }
        }
    }
    let m: serde_json::Map<String, Value> = st.health.lock_rec().iter().map(|(k, v)| (k.clone(), json!(v))).collect();
    util::emit_value(app, "service:health", Value::Object(m));
}
fn stop_health(app: &AppHandle, id: &str, silent: bool) {
    bump_health_gen(app, id);
    if silent { return; }
    let st = app.state::<crate::AppState>();
    st.health.lock_rec().remove(id);
    {
        let mut hh = st.health_history.lock_rec();
        let vec = hh.entry(id.to_string()).or_default();
        if vec.last().map(|x| x.1 != "off").unwrap_or(true) {
            vec.push((now_ms(), "off".into()));
            if vec.len() > 500 { let drop_n = vec.len() - 500; vec.drain(0..drop_n); }
        }
    }
    let m: serde_json::Map<String, Value> = st.health.lock_rec().iter().map(|(k, v)| (k.clone(), json!(v))).collect();
    util::emit_value(app, "service:health", Value::Object(m));
}
fn run_probe_cmd(cmd: &str, timeout_ms: u64) -> bool {
    let mut c = if cfg!(windows) {
        let mut c = Command::new("cmd.exe");
        c.args(["/d", "/c", cmd]);
        c
    } else {
        let mut c = Command::new("sh");
        c.args(["-c", cmd]);
        c
    };
    c.creation_flags_win().stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
    let mut child = match c.spawn() { Ok(ch) => ch, Err(_) => return false };
    let t0 = std::time::Instant::now();
    loop {
        match child.try_wait() {
            Ok(Some(st)) => return st.success(),
            Ok(None) => {
                if t0.elapsed() > std::time::Duration::from_millis(timeout_ms) {
                    let _ = child.kill();
                    return false;
                }
                std::thread::sleep(std::time::Duration::from_millis(50));
            }
            Err(_) => return false,
        }
    }
}
/* [N98] 对齐 Electron plugin-service（B-lite 沙箱宿主）+ health-service pluginCall：
   无 probeCmd 的 plugin 健康探针经 Node `--permission` 运行 scripts/plugin-host.js（JSON-lines 协议），
   仅允许读脚本目录与插件目录（就绪插件声明 fs:logs 时追加 logs 只读），清除 NODE_OPTIONS；
   宿主不可用/5s 超时/退出即 false，收到匹配请求 id 的 JSON 响应对象即 true（对齐 `!!v`，ok:false 亦真） */
fn plugin_host_allowed(plugins: &[Value]) -> (Vec<String>, bool) {
    let ready: Vec<String> = plugins.iter()
        .filter(|p| p["status"].as_str() == Some("ok"))
        .filter_map(|p| p["name"].as_str().filter(|s| !s.is_empty()).map(String::from))
        .collect();
    let need_logs = plugins.iter().any(|p| p["status"].as_str() == Some("ok")
        && p["perms"].as_array().map(|a| a.iter().any(|x| x.as_str() == Some("fs:logs"))).unwrap_or(false));
    (ready, need_logs)
}
fn plugin_host_result(line: &str, expect_id: &str) -> Option<bool> {
    let v: Value = serde_json::from_str(line.trim()).ok()?;
    if !v.is_object() || v["id"].as_str() != Some(expect_id) { return None; }
    Some(true)
}
fn plugin_host_call(node: &str, scripts: &std::path::Path, plugins_dir: &std::path::Path,
                    logs_dir: Option<&std::path::Path>, plugin: &str, svc: &Value, perms: &[Value],
                    ready: &[String], need_logs: bool) -> bool {
    let host = scripts.join("plugin-host.js");
    if !host.is_file() { return false; }
    let allowed = serde_json::to_string(ready).unwrap_or_else(|_| "[]".into());
    let mut c = Command::new(node);
    c.arg("--permission");
    c.arg(format!("--allow-fs-read={}", scripts.to_string_lossy()));
    c.arg(format!("--allow-fs-read={}", plugins_dir.to_string_lossy()));
    if need_logs {
        if let Some(lg) = logs_dir { c.arg(format!("--allow-fs-read={}", lg.to_string_lossy())); }
    }
    c.arg(&host).arg(plugins_dir).arg(allowed);
    c.env_remove("NODE_OPTIONS");
    c.creation_flags_win();
    c.stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null());
    let mut child = match c.spawn() { Ok(ch) => ch, Err(_) => return false };
    if let Some(mut stdin) = child.stdin.take() {
        let req = json!({"id": "p1", "plugin": plugin, "args": svc, "perms": perms}).to_string();
        let _ = stdin.write_all(format!("{}\n", req).as_bytes());
        let _ = stdin.flush();
    }
    let stdout = match child.stdout.take() { Some(o) => o, None => { let _ = child.kill(); return false; } };
    let (tx, rx) = std::sync::mpsc::channel::<bool>();
    std::thread::spawn(move || {
        for line in BufReader::new(stdout).lines().map_while(Result::ok) {
            if let Some(ok) = plugin_host_result(&line, "p1") { let _ = tx.send(ok); return; }
        }
        let _ = tx.send(false);
    });
    let ok = rx.recv_timeout(std::time::Duration::from_millis(5000)).unwrap_or(false);
    let _ = child.kill();
    let _ = child.wait();
    ok
}
fn plugin_probe_via_host(app: &AppHandle, plugin: &str, svc: &Value, perms: &[Value], plugins: &[Value]) -> bool {
    let node = match util::which("node") { Some(n) => n, None => return false };
    let scripts = match crate::extra::scripts_dir() { Some(d) => d, None => return false };
    let plugins_dir = util::plugins_dir(app);
    let logs = util::data_dir(app).join("logs");
    let (ready, need_logs) = plugin_host_allowed(plugins);
    plugin_host_call(&node, &scripts, &plugins_dir, Some(&logs), plugin, svc, perms, &ready, need_logs)
}
fn probe(app: &AppHandle, svc: &Value) -> bool {
    let h = &svc["health"];
    let htype = h["type"].as_str().unwrap_or("none");
    let port = match crate::util::coerce_port(&h["port"], None) { Some(p) => p, None => return false };
    match htype {
        "tcp" => {
            use std::net::ToSocketAddrs;
            let addrs: Vec<std::net::SocketAddr> = ("localhost", port).to_socket_addrs().map(|it| it.collect()).unwrap_or_default();
            addrs.iter().any(|a| std::net::TcpStream::connect_timeout(a, std::time::Duration::from_secs(3)).is_ok())
        }
        "http" => {
            let raw = h["path"].as_str().unwrap_or("/");
            let path = if raw.starts_with('/') { raw.to_string() } else { format!("/{}", raw) };
            crate::core::http_request("GET", &format!("http://localhost:{}{}", port, path), None, None).is_ok()
        }
        "plugin" => {
            let name = h["pluginName"].as_str().unwrap_or("");
            let plugins = crate::market::scan_plugins(app);
            let found = plugins.iter().find(|p| p["name"].as_str() == Some(name));
            match found {
                Some(p) if p["status"].as_str() == Some("ok") => {
                    match p["probeCmd"].as_str().filter(|s| !s.is_empty()) {
                        Some(cmd) => run_probe_cmd(cmd, 8000),
                        /* [N98] 对齐 Electron health-service pluginCall(pluginName, svc).then(v => !!v)：
                           经 Node 沙箱宿主执行 probe(ctx)，仅宿主不可用/超时/退出为 false（不再恒真） */
                        None => {
                            let perms = p["perms"].as_array().cloned().unwrap_or_default();
                            plugin_probe_via_host(app, name, svc, &perms, &plugins)
                        }
                    }
                }
                _ => false,
            }
        }
        _ => true,
    }
}
fn start_health_probe(app: &AppHandle, id: &str, svc: &Value) {
    let interval_ms = {
        let v = svc["health"]["interval"].as_f64().unwrap_or(5.0);
        (if v.is_finite() { v.clamp(2.0, 60.0) } else { 5.0 } * 1000.0) as u64
    };
    let timeout_ms = {
        let v = svc["health"]["timeout"].as_f64().unwrap_or(120.0);
        (if v.is_finite() { v.clamp(10.0, 3600.0) } else { 120.0 } * 1000.0) as i64
    };
    let gen = bump_health_gen(app, id);
    let app = app.clone();
    let id = id.to_string();
    let svc = svc.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(std::time::Duration::from_millis(1500)).await;
        let started = now_ms();
        loop {
            let alive = {
                let st = app.state::<crate::AppState>();
                let g = *st.health_gen.lock_rec().get(&id).unwrap_or(&0);
                g == gen && st.running.lock_rec().contains_key(&id)
            };
            if !alive { return; }
            let ok = {
                let a2 = app.clone(); let s2 = svc.clone();
                tauri::async_runtime::spawn_blocking(move || probe(&a2, &s2)).await.unwrap_or(false)
            };
            let alive = {
                let st = app.state::<crate::AppState>();
                let g = *st.health_gen.lock_rec().get(&id).unwrap_or(&0);
                g == gen && st.running.lock_rec().contains_key(&id)
            };
            if !alive { return; }
            if ok {
                set_health_state(&app, &id, "ready");
                let msg = util::i18n_t(&app, "log.healthOk", &[]);
                crate::fts::log_append(&app, &id, "system", &msg);
                let short = util::i18n_t(&app, "hs.ready", &[]);
                notify_event(&app, "ready", &svc, &short);
                bump_health_gen(&app, &id);
                return;
            } else if now_ms() - started > timeout_ms {
                set_health_state(&app, &id, "timeout");
                let msg = util::i18n_t(&app, "log.healthTimeout", &[]);
                crate::fts::log_append(&app, &id, "system", &msg);
                let short = util::i18n_t(&app, "hs.timeout", &[]);
                notify_event(&app, "healthTimeout", &svc, &short);
                crate::alerts::eval_event_alerts(&app, "healthTimeout", &svc);
                if svc["type"].as_str() == Some("docker") {
                    let reason = format!("健康超时：{}", svc["name"].as_str().unwrap_or(""));
                    crate::extra::propose_action(&app, "healthTimeout", &id, "docker-restart", json!({}), &reason);
                }
                if svc["autoRestart"]["enabled"].as_bool().unwrap_or(false) {
                    let _ = stop_service(&app, &id);
                    maybe_auto_restart(&app, &id, &short);
                }
                bump_health_gen(&app, &id);
                return;
            }
            tokio::time::sleep(std::time::Duration::from_millis(interval_ms)).await;
        }
    });
}
fn set_probing_state(app: &AppHandle, id: &str, svc: &Value) {
    if svc["health"]["type"].as_str().unwrap_or("none") == "none" { return; }
    let st = app.state::<AppState>();
    st.health.lock_rec().insert(id.to_string(), "probing".into());
    {
        let mut hh = st.health_history.lock_rec();
        let vec = hh.entry(id.to_string()).or_default();
        if vec.last().map(|x| x.1 != "probing").unwrap_or(true) {
            vec.push((now_ms(), "probing".into()));
            if vec.len() > 500 { let drop_n = vec.len() - 500; vec.drain(0..drop_n); }
        }
    }
    let m: serde_json::Map<String, Value> = st.health.lock_rec().iter().map(|(k, v)| (k.clone(), json!(v))).collect();
    util::emit_value(app, "service:health", Value::Object(m));
    drop(st);
    start_health_probe(app, id, svc);
}
/* ---------- 指标采样循环（对齐 metrics-service：Win CIM 100ns CPU 差分 / Unix ps；进程树聚合；720 点历史） ---------- */
struct ProcInfo { ppid: u32, mem: f64, cpu_secs: Option<f64>, cpu_pct: Option<f64> }
fn sample_processes() -> Option<std::collections::HashMap<u32, ProcInfo>> {
    if cfg!(windows) {
        let out = crate::util::command("powershell.exe").args(["-NoProfile", "-Command",
            "Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,WorkingSetSize,UserModeTime,KernelModeTime | ConvertTo-Json -Compress"])
            .output().ok()?;
        let text = String::from_utf8_lossy(&out.stdout);
        let trimmed = text.trim();
        if trimmed.is_empty() { return None; }
        let v: Value = serde_json::from_str(trimmed).ok()?;
        let rows: Vec<&Value> = match &v { Value::Array(a) => a.iter().collect(), Value::Object(_) => vec![&v], _ => return None };
        let mut map = std::collections::HashMap::new();
        for p in rows {
            let pid = p["ProcessId"].as_u64().unwrap_or(0) as u32;
            if pid == 0 { continue; }
            let cpu_secs = (p["UserModeTime"].as_f64().unwrap_or(0.0) + p["KernelModeTime"].as_f64().unwrap_or(0.0)) / 1e7;
            map.insert(pid, ProcInfo {
                ppid: p["ParentProcessId"].as_u64().unwrap_or(0) as u32,
                mem: p["WorkingSetSize"].as_f64().unwrap_or(0.0),
                cpu_secs: Some(cpu_secs), cpu_pct: None,
            });
        }
        if map.is_empty() { None } else { Some(map) }
    } else {
        let out = crate::util::command("ps").args(["-axo", "pid=,ppid=,pcpu=,rss="]).output().ok()?;
        let text = String::from_utf8_lossy(&out.stdout);
        let mut map = std::collections::HashMap::new();
        for line in text.lines() {
            let parts: Vec<&str> = line.split_whitespace().collect();
            if parts.len() < 4 { continue; }
            let pid: u32 = match parts[0].parse() { Ok(p) if p != 0 => p, _ => continue };
            map.insert(pid, ProcInfo {
                ppid: parts[1].parse().unwrap_or(0),
                mem: parts[3].parse::<f64>().unwrap_or(0.0) * 1024.0,
                cpu_secs: None,
                cpu_pct: Some(parts[2].parse::<f64>().unwrap_or(0.0)),
            });
        }
        if map.is_empty() { None } else { Some(map) }
    }
}
fn sample_metrics_once(app: &AppHandle) {
    let targets: Vec<(String, u32)> = {
        let st = app.state::<crate::AppState>();
        let db = st.db.lock_rec();
        let recs = st.running.lock_rec();
        let mut targets = Vec::new();
        for s in arr_of(&db.root, "services") {
            let Some(id) = s["id"].as_str() else { continue; };
            let Some(rec) = recs.get(id) else { continue; };
            if rec.pid == 0 { continue; }
            let host = s["host"].as_str().unwrap_or("local");
            if host != "local" { continue; }
            targets.push((id.to_string(), rec.pid));
        }
        targets
    };
    if targets.is_empty() { return; }
    let Some(snap) = sample_processes() else { return; };
    let mut children: std::collections::HashMap<u32, Vec<u32>> = std::collections::HashMap::new();
    for (pid, info) in &snap { children.entry(info.ppid).or_default().push(*pid); }
    let now = now_ms();
    let st = app.state::<crate::AppState>();
    let last_ts = *st.metrics_last_ts.lock_rec();
    let dt = if last_ts > 0 { ((now - last_ts) as f64 / 1000.0).max(0.5) } else { 0.0 };
    let mut out = serde_json::Map::new();
    let mut prev_updates: Vec<(String, f64)> = Vec::new();
    for (id, root_pid) in &targets {
        let mut stack = vec![*root_pid];
        let mut seen: std::collections::HashSet<u32> = std::collections::HashSet::new();
        let mut pids: Vec<u32> = Vec::new();
        while let Some(p) = stack.pop() {
            if !seen.insert(p) || !snap.contains_key(&p) { continue; }
            pids.push(p);
            if let Some(kids) = children.get(&p) { for k in kids { stack.push(*k); } }
        }
        let mut mem = 0.0f64;
        let mut cpu_secs = 0.0f64;
        let mut has_secs = false;
        let mut cpu_pct = 0.0f64;
        let mut has_pct = false;
        for p in &pids {
            if let Some(i) = snap.get(p) {
                mem += i.mem;
                if let Some(s) = i.cpu_secs { cpu_secs += s; has_secs = true; }
                if let Some(pc) = i.cpu_pct { cpu_pct += pc; has_pct = true; }
            }
        }
        let cpu_opt: Option<f64> = if has_pct && !has_secs {
            Some(cpu_pct)
        } else if dt > 0.0 {
            let prev = st.metrics_prev.lock_rec().get(id).cloned();
            prev.map(|p| ((cpu_secs - p) / dt) * 100.0)
        } else { None };
        prev_updates.push((id.clone(), cpu_secs));
        let cpu_val = cpu_opt.map(|c| (c.max(0.0) * 10.0).round() / 10.0);
        let mem_mb = (mem / 1048576.0).round() as i64;
        let entry = json!({"cpu": cpu_val, "mem": mem_mb, "procs": pids.len()});
        out.insert(id.clone(), entry.clone());
        st.last_metrics.lock_rec().insert(id.clone(), entry);
        {
            let mut hist = st.history.lock_rec();
            let arr = hist.entry(id.clone()).or_default();
            arr.push(json!({"t": now, "cpu": cpu_val, "mem": mem_mb}));
            let len = arr.len();
            if len > 720 { arr.drain(0..len - 720); }
        }
    }
    {
        let mut prev = st.metrics_prev.lock_rec();
        for (id, cs) in prev_updates { prev.insert(id, cs); }
    }
    *st.metrics_last_ts.lock_rec() = now;
    let _ = app.emit("service:metrics", Value::Object(out));
    crate::alerts::eval_threshold_alerts(app);
}
pub fn start_metrics_loop(app: AppHandle) {
    tauri::async_runtime::spawn(async move {
        loop {
            let n = { let st = app.state::<crate::AppState>(); let v = st.running.lock_rec().len(); v };
            let secs = if n >= 20 { 15 } else if n >= 5 { 10 } else { 5 };
            tokio::time::sleep(std::time::Duration::from_secs(secs)).await;
            let n2 = { let st = app.state::<crate::AppState>(); let v = st.running.lock_rec().len(); v };
            if n2 == 0 { continue; }
            sample_metrics_once(&app);
        }
    });
}
/* [N77] REST API 服务端（与 Electron rest-service.js 路由/鉴权/载荷对齐；可重启） */
fn query_decode(s: &str) -> String {
    let bytes = s.as_bytes();
    let mut out: Vec<u8> = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'+' => { out.push(b' '); i += 1; }
            b'%' if i + 2 < bytes.len() => {
                let h = (bytes[i + 1] as char).to_digit(16).zip((bytes[i + 2] as char).to_digit(16));
                match h {
                    Some((a, b)) => { out.push((a * 16 + b) as u8); i += 3; }
                    None => { out.push(bytes[i]); i += 1; }
                }
            }
            c => { out.push(c); i += 1; }
        }
    }
    String::from_utf8_lossy(&out).to_string()
}
fn query_params(raw: &str) -> HashMap<String, String> {
    let mut out = HashMap::new();
    if let Some((_, qs)) = raw.split_once('?') {
        for pair in qs.split('&') {
            if pair.is_empty() { continue; }
            let (k, v) = pair.split_once('=').unwrap_or((pair, ""));
            out.insert(query_decode(k), query_decode(v));
        }
    }
    out
}
fn read_req_body(req: &mut tiny_http::Request, limit: usize) -> Option<String> {
    let mut buf = Vec::new();
    {
        let mut r = req.as_reader().take((limit + 1) as u64);
        r.read_to_end(&mut buf).ok()?;
    }
    if buf.len() > limit { return None; }
    Some(String::from_utf8_lossy(&buf).to_string())
}
fn respond_json(req: tiny_http::Request, status: u16, body: &Value) {
    let mut resp = tiny_http::Response::from_string(body.to_string()).with_status_code(status);
    if let Ok(h) = tiny_http::Header::from_bytes(&b"Content-Type"[..], &b"application/json; charset=utf-8"[..]) { resp = resp.with_header(h); }
    if let Ok(h) = tiny_http::Header::from_bytes(&b"Cache-Control"[..], &b"no-store"[..]) { resp = resp.with_header(h); }
    let _ = req.respond(resp);
}
fn api_tokens(app: &AppHandle) -> Vec<String> {
    let (tok_raw, secret_raw) = {
        let st = app.state::<AppState>();
        let db = st.db.lock_rec();
        (db.root["settings"]["api"]["token"].as_str().unwrap_or("").to_string(),
         db.root["settings"]["federation"]["secret"].as_str().unwrap_or("").to_string())
    };
    let mut list = Vec::new();
    let tok = util::resolve_secret(app, &tok_raw);
    if !tok.is_empty() { list.push(tok); }
    let secret = util::resolve_secret(app, &secret_raw);
    if !secret.is_empty() { list.push(secret); }
    list
}
fn token_match(got: &str, tokens: &[String]) -> bool {
    use sha2::{Digest, Sha256};
    if got.is_empty() { return false; }
    let d1 = Sha256::digest(got.as_bytes());
    tokens.iter().any(|t| {
        if t.is_empty() { return false; }
        let d2 = Sha256::digest(t.as_bytes());
        d1.iter().zip(d2.iter()).fold(0u8, |a, (x, y)| a | (x ^ y)) == 0
    })
}

/* [N80] Prometheus /metrics 服务（对齐 main.js startMetricsServer：/metrics、Bearer 鉴权、文本 0.0.4、转义与行集） */
pub fn restart_metrics(app: &AppHandle) {
    let old = {
        let st = app.state::<AppState>();
        let v = st.metrics_srv.lock_rec().take();
        v
    };
    if let Some(slot) = old { slot.stop(); }
    let (enabled, port, host, token) = {
        let st = app.state::<AppState>();
        let db = st.db.lock_rec();
        let cfg = &db.root["settings"]["metrics"];
        (util::as_truthy(&cfg["enabled"]),
         util::coerce_port(&cfg["port"], Some(9927)).unwrap_or(9927),
         if cfg["bind"].as_str() == Some("0.0.0.0") { "0.0.0.0" } else { "127.0.0.1" },
         cfg["token"].as_str().unwrap_or("").to_string())
    };
    if !enabled { return; }
    let srv = match tiny_http::Server::http((host, port)) {
        Ok(s) => std::sync::Arc::new(s),
        Err(e) => { eprintln!("[tauri-metrics] {}", e); return; }
    };
    let app2 = app.clone();
    let srv2 = srv.clone();
    let join = std::thread::spawn(move || {
        for req in srv2.incoming_requests() { handle_metrics_request(&app2, req, &token); }
    });
    let st = app.state::<AppState>();
    *st.metrics_srv.lock_rec() = Some(ServerSlot { server: srv, join: Some(join) });
}
fn metrics_esc_label(s: &str) -> String {
    s.replace('\\', "\\\\").replace('"', "\\\"").replace('\n', "\\n")
}
fn handle_metrics_request(app: &AppHandle, req: tiny_http::Request, token: &str) {
    let path = req.url().split('?').next().unwrap_or("").to_string();
    let reply = |req: tiny_http::Request, code: u16, body: String, ctype: &'static [u8]| {
        let mut resp = tiny_http::Response::from_string(body).with_status_code(code);
        if let Ok(h) = tiny_http::Header::from_bytes(&b"Content-Type"[..], ctype) { resp = resp.with_header(h); }
        let _ = req.respond(resp);
    };
    if path != "/metrics" {
        reply(req, 404, String::new(), &b"text/plain; charset=utf-8"[..]);
        return;
    }
    if !token.is_empty() {
        let auth = req.headers().iter().find(|h| h.field.equiv("Authorization")).map(|h| h.value.as_str().to_string()).unwrap_or_default();
        let lower = auth.to_ascii_lowercase();
        let got = if lower.starts_with("bearer ") { auth[7..].to_string() } else { String::new() };
        let ok = {
            use sha2::{Digest, Sha256};
            if got.is_empty() { false } else {
                let a = Sha256::digest(got.as_bytes());
                let b = Sha256::digest(token.as_bytes());
                a.iter().zip(b.iter()).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
            }
        };
        if !ok {
            reply(req, 403, "forbidden".into(), &b"text/plain; charset=utf-8"[..]);
            return;
        }
    }
    let mut lines: Vec<String> = vec![
        "# HELP lsm_info OpsDeck build info".into(),
        "# TYPE lsm_info gauge".into(),
        format!("lsm_info{{version=\"{}\",platform=\"{}\"}} 1", env!("CARGO_PKG_VERSION"), util::platform_name()),
    ];
    let (running_ids, services, health_map, metrics_map) = {
        let st = app.state::<AppState>();
        let db = st.db.lock_rec();
        let services: Vec<Value> = arr_of(&db.root, "services").to_vec();
        let running_ids: Vec<String> = st.running.lock_rec().keys().cloned().collect();
        let health_map: HashMap<String, String> = st.health.lock_rec().clone();
        let metrics_map: HashMap<String, Value> = st.last_metrics.lock_rec().clone();
        (running_ids, services, health_map, metrics_map)
    };
    for id in &running_ids {
        let Some(svc) = services.iter().find(|s| s["id"].as_str() == Some(id.as_str())) else { continue; };
        let n = metrics_esc_label(svc["name"].as_str().unwrap_or(""));
        let m = metrics_map.get(id).cloned().unwrap_or_else(|| json!({}));
        let hs = health_map.get(id).cloned();
        lines.push(format!("lsm_service_up{{name=\"{}\"}} 1", n));
        lines.push(format!("lsm_service_health_ready{{name=\"{}\"}} {}", n, if hs.as_deref() == Some("ready") { 1 } else { 0 }));
        lines.push(format!("lsm_service_health_state{{name=\"{}\",state=\"{}\"}} 1", n, metrics_esc_label(hs.as_deref().unwrap_or("off"))));
        let cpu = m.get("cpu").and_then(|v| v.as_f64()).map(|v| format!("{}", v)).unwrap_or_else(|| "NaN".into());
        let mem = m.get("mem").and_then(|v| v.as_f64()).map(|v| format!("{}", v)).unwrap_or_else(|| "0".into());
        let procs = m.get("procs").and_then(|v| v.as_i64()).map(|v| v.to_string()).unwrap_or_else(|| "0".into());
        lines.push(format!("lsm_service_cpu_percent{{name=\"{}\"}} {}", n, cpu));
        lines.push(format!("lsm_service_mem_bytes{{name=\"{}\"}} {}", n, mem));
        lines.push(format!("lsm_service_processes{{name=\"{}\"}} {}", n, procs));
    }
    reply(req, 200, lines.join("\n") + "\n", &b"text/plain; version=0.0.4; charset=utf-8"[..]);
}

pub fn restart_api(app: &AppHandle) {
    let old = {
        let st = app.state::<AppState>();
        let taken = st.api_srv.lock_rec().take();
        taken
    };
    if let Some(slot) = old { slot.stop(); }
    let (enabled, port, host) = {
        let st = app.state::<AppState>();
        let db = st.db.lock_rec();
        let a = &db.root["settings"]["api"];
        (util::as_truthy(&a["enabled"]),
         util::coerce_port(&a["port"], Some(9929)).unwrap_or(9929),
         if a["bind"].as_str() == Some("0.0.0.0") { "0.0.0.0" } else { "127.0.0.1" })
    };
    if !enabled { return; }
    let need_gen = {
        let st = app.state::<AppState>();
        let db = st.db.lock_rec();
        db.root["settings"]["api"]["token"].as_str().map(|s| s.is_empty()).unwrap_or(true)
    };
    if need_gen {
        let st = app.state::<AppState>();
        let mut db = st.db.lock_rec();
        if !db.root["settings"]["api"].is_object() { db.root["settings"]["api"] = json!({}); }
        db.root["settings"]["api"]["token"] = json!(util::hex_of(&util::random_bytes(16)));
        let dir = util::data_dir(app);
        st.persist_db(db, &dir);
    }
    let srv = match tiny_http::Server::http((host, port)) {
        Ok(s) => std::sync::Arc::new(s),
        Err(e) => { eprintln!("[tauri-api] {}", e); return; }
    };
    let app2 = app.clone();
    let srv2 = srv.clone();
    let join = std::thread::spawn(move || {
        for req in srv2.incoming_requests() { handle_api_request(&app2, req); }
    });
    let st = app.state::<AppState>();
    let mut slot = st.api_srv.lock_rec();
    *slot = Some(ServerSlot { server: srv, join: Some(join) });
}

fn handle_api_request(app: &AppHandle, mut req: tiny_http::Request) {
    let raw_url = req.url().to_string();
    let auth = req.headers().iter().find(|h| h.field.equiv("Authorization")).map(|h| h.value.as_str().to_string()).unwrap_or_default();
    let bearer = auth.strip_prefix("Bearer ").unwrap_or("").to_string();
    let params = query_params(&raw_url);
    /* [O-5] 兑现 deprecations.json：?token= 默认拒绝（与 Electron [S-10] 同语义+同逃生口），防反代/访问日志泄漏 */
    let allow_q = std::env::var("LSM_ALLOW_QUERY_TOKEN").as_deref() == Ok("1");
    let q_raw = params.get("token").cloned().unwrap_or_default();
    if !q_raw.is_empty() && !allow_q {
        eprintln!("[tauri-api] ?token= 已按 deprecations.json 移除，本次请求拒绝——改用 Authorization: Bearer 头（紧急兼容：LSM_ALLOW_QUERY_TOKEN=1）");
        util::audit(app, "rest.query-token-rejected", "");
        respond_json(req, 403, &json!({"ok": false}));
        return;
    }
    let q = if allow_q { q_raw } else { String::new() };
    let tokens = api_tokens(app);
    if !token_match(&bearer, &tokens) && !token_match(&q, &tokens) {
        respond_json(req, 403, &json!({"ok": false}));
        return;
    }
    let path = raw_url.split('?').next().unwrap_or("").to_string();
    let method = req.method().as_str().to_ascii_uppercase();

    if path == "/api/v1/alerts" {
        let payload = crate::lan::alerts_payload(app);
        respond_json(req, 200, &payload);
        return;
    }
    if path == "/api/v1/search" {
        let mut sp = serde_json::Map::new();
        sp.insert("q".into(), json!(params.get("q").cloned().unwrap_or_default()));
        sp.insert("serviceId".into(), json!(params.get("serviceId").cloned().unwrap_or_default()));
        sp.insert("stream".into(), json!(params.get("stream").cloned().unwrap_or_else(|| "all".into())));
        if let Some(v) = params.get("from").filter(|s| !s.is_empty()) { sp.insert("from".into(), json!(v)); }
        if let Some(v) = params.get("to").filter(|s| !s.is_empty()) { sp.insert("to".into(), json!(v)); }
        let lim = params.get("limit").and_then(|s| s.parse::<i64>().ok()).filter(|n| *n != 0)
            .map(|n| n.clamp(1, 100)).unwrap_or(50);
        sp.insert("limit".into(), json!(lim));
        match crate::fts::search_results(app, &Value::Object(sp)) {
            Ok(results) => respond_json(req, 200, &json!({"ok": true, "results": results})),
            Err(e) => respond_json(req, 503, &json!({"ok": false, "error": e})),
        }
        return;
    }
    if path == "/api/v1/ops" && method == "POST" {
        let body_text = match read_req_body(&mut req, 4096) { Some(s) => s, None => { respond_json(req, 400, &json!({"ok": false})); return; } };
        let b = match serde_json::from_str::<Value>(&body_text) { Ok(v) => v, Err(_) => { respond_json(req, 400, &json!({"ok": false})); return; } };
        let (code, body) = crate::lan::handle_ops(app, &b);
        respond_json(req, code, &body);
        return;
    }
    if path == "/api/v1/federation" {
        let peers = crate::extra::fed_list(app);
        let leases: Vec<Value> = {
            let st = app.state::<AppState>();
            let g = st.fed.leases.lock_rec();
            g.iter().map(|(k, (holder, exp))| {
                let mut it = k.splitn(2, '|');
                let dom = it.next().unwrap_or("");
                let sid = it.next().unwrap_or("");
                json!({"serviceId": sid, "holder": holder, "expiresAt": exp, "domain": if dom == "(default)" { "" } else { dom }})
            }).collect()
        };
        respond_json(req, 200, &json!({"ts": now_ms(), "peers": peers, "leases": leases}));
        return;
    }
    if path == "/api/v1/profiles" {
        let profiles: Vec<Value> = {
            let st = app.state::<AppState>();
            let db = st.db.lock_rec();
            arr_of(&db.root, "profiles").iter().map(|p| json!({"id": p["id"], "name": p["name"],
                "placement": p["serviceIds"].as_array().cloned().unwrap_or_default()})).collect()
        };
        respond_json(req, 200, &json!({"ts": now_ms(), "profiles": profiles}));
        return;
    }
    if path == "/api/v1/profiles/apply" && method == "POST" {
        let body_text = match read_req_body(&mut req, 4096) { Some(s) => s, None => { respond_json(req, 400, &json!({"ok": false})); return; } };
        let b = match serde_json::from_str::<Value>(&body_text) { Ok(v) => v, Err(_) => { respond_json(req, 400, &json!({"ok": false})); return; } };
        if b["confirm"] != json!(true) { respond_json(req, 400, &json!({"ok": false, "error": "confirm required"})); return; }
        let id = b["id"].as_str().unwrap_or("").to_string();
        let r = crate::commands::profile_apply(app.clone(), id, Some(false));
        let code = if r["ok"] == json!(true) { 200 } else { 404 };
        respond_json(req, code, &r);
        return;
    }
    if path == "/api/v1/snapshot" {
        let snapshot = {
            let st = app.state::<AppState>();
            let db = st.db.lock_rec();
            let recs = st.running.lock_rec();
            let health = st.health.lock_rec();
            let metrics = st.last_metrics.lock_rec();
            let services: Vec<Value> = arr_of(&db.root, "services").iter()
                .filter(|s| !s["archived"].as_bool().unwrap_or(false))
                .map(|s| json!({"id": s["id"], "name": s["name"], "type": s["type"], "note": s["note"]})).collect();
            let running: serde_json::Map<String, Value> = recs.iter().map(|(id, r)| (id.clone(), json!({"mode": r.mode}))).collect();
            let health_map: serde_json::Map<String, Value> = health.iter().map(|(k, v)| (k.clone(), json!(v))).collect();
            let metrics_map: serde_json::Map<String, Value> = metrics.iter().map(|(k, v)| (k.clone(), v.clone())).collect();
            let urls_map: serde_json::Map<String, Value> = arr_of(&db.root, "services").iter()
                .filter(|s| !s["archived"].as_bool().unwrap_or(false))
                .filter_map(|s| s["id"].as_str().map(|id| (id.to_string(), json!(crate::lan::svc_urls(app, s)))))
                .collect();
            json!({"ts": now_ms(), "services": services, "running": running, "health": health_map,
                "metrics": metrics_map, "urls": urls_map})
        };
        respond_json(req, 200, &snapshot);
        return;
    }
    if method != "GET" {
        respond_json(req, 405, &json!({"ok": false}));
        return;
    }
    if path == "/api/v1/status" {
        let body = {
            let st = app.state::<AppState>();
            let db = st.db.lock_rec();
            let recs = st.running.lock_rec();
            let health = st.health.lock_rec();
            let mut m = serde_json::Map::new();
            for (id, r) in recs.iter() { m.insert(id.clone(), json!({"mode": r.mode, "startedAt": r.started_at, "pid": r.pid})); }
            let hmap: serde_json::Map<String, Value> = health.iter().map(|(k, v)| (k.clone(), json!(v))).collect();
            let svc_count = arr_of(&db.root, "services").iter().filter(|s| !s["archived"].as_bool().unwrap_or(false)).count();
            json!({"ts": now_ms(), "version": env!("CARGO_PKG_VERSION"), "platform": util::platform_name(),
                "running": Value::Object(m), "health": Value::Object(hmap),
                "counts": {"services": svc_count, "running": recs.len()}})
        };
        respond_json(req, 200, &body);
        return;
    }
    if let Some(rest) = path.strip_prefix("/api/v1/services/") {
        if !rest.is_empty() && !rest.contains('/') {
            let key = query_decode(rest);
            let found = {
                let st = app.state::<AppState>();
                let db = st.db.lock_rec();
                let recs = st.running.lock_rec();
                let health = st.health.lock_rec();
                let metrics = st.last_metrics.lock_rec();
                arr_of(&db.root, "services").iter()
                    .find(|s| !s["archived"].as_bool().unwrap_or(false)
                        && (s["id"].as_str() == Some(key.as_str()) || s["name"].as_str() == Some(key.as_str())))
                    .map(|s| {
                        let id = s["id"].as_str().unwrap_or("");
                        json!({"id": s["id"], "name": s["name"], "type": s["type"], "running": recs.contains_key(id),
                            "health": health.get(id).map(|h| json!(h)).unwrap_or(Value::Null),
                            "metrics": metrics.get(id).cloned().unwrap_or(Value::Null),
                            "urls": crate::lan::svc_urls(app, s), "tags": s["tags"].as_array().cloned().unwrap_or_default(),
                            "note": s["note"].as_str().unwrap_or("")})
                    })
            };
            match found {
                Some(v) => respond_json(req, 200, &v),
                None => respond_json(req, 404, &json!({"ok": false, "error": "not found"})),
            }
            return;
        }
    }
    if path == "/api/v1/services" || path == "/api/v1/services/" {
        let body = {
            let st = app.state::<AppState>();
            let db = st.db.lock_rec();
            let recs = st.running.lock_rec();
            let health = st.health.lock_rec();
            let metrics = st.last_metrics.lock_rec();
            let services: Vec<Value> = arr_of(&db.root, "services").iter()
                .filter(|s| !s["archived"].as_bool().unwrap_or(false))
                .map(|s| {
                    let id = s["id"].as_str().unwrap_or("");
                    json!({"id": s["id"], "name": s["name"], "type": s["type"], "running": recs.contains_key(id),
                        "health": health.get(id).map(|h| json!(h)).unwrap_or(Value::Null),
                        "metrics": metrics.get(id).cloned().unwrap_or(Value::Null),
                        "urls": crate::lan::svc_urls(app, s)})
                }).collect();
            json!({"ts": now_ms(), "services": services})
        };
        respond_json(req, 200, &body);
        return;
    }
    respond_json(req, 404, &json!({"ok": false}));
}


/* [N86] 对齐 Electron shell-service 多窗口与平台生命周期语义 */
pub fn encode_uri_component(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for b in s.as_bytes() {
        let c = *b;
        let keep = c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_' | b'.' | b'!' | b'~' | b'*' | b'\'' | b'(' | b')');
        if keep { out.push(c as char); } else { out.push_str(&format!("%{:02X}", c)); }
    }
    out
}
/* Electron createWindow(wsQuery)：wsQuery 真值才带 ?ws=encodeURIComponent(...)；openNewWindow 以 wsId||'' 传入 */
pub fn ws_window_path(ws_id: Option<&str>) -> Option<String> {
    ws_id.filter(|s| !s.is_empty()).map(|s| format!("index.html?ws={}", encode_uri_component(s)))
}
/* Electron lifecycle window-all-closed/before-quit：仅 macOS 用户关闭最后窗口（code None、窗口表空、窗口序刚清空的一次性标记）
   且非退出中才保持进程存活；程序化退出或已置退出标记后系统级 Quit（无窗口 Cmd+Q）一律放行 */
pub fn should_prevent_last_window_exit(platform: &str, code_is_some: bool, windows_empty: bool, quitting: bool, last_window_closed: bool) -> bool {
    platform == "macos" && !quitting && !code_is_some && windows_empty && last_window_closed
}
/* [N92] ExitRequested 入口：一次性消费「最后窗口已关闭」标记后判定是否保留进程（首次拦截后清除，后续无窗口系统 Quit 放行） */
pub fn take_prevent_with_flags(platform: &str, code_is_some: bool, windows_empty: bool, quitting: bool, last_window_closed: &std::sync::atomic::AtomicBool) -> bool {
    let last = last_window_closed.swap(false, std::sync::atomic::Ordering::SeqCst);
    should_prevent_last_window_exit(platform, code_is_some, windows_empty, quitting, last)
}
/* [N90] 对齐 Electron `shell-service.js` `getFocusWindow() || windows[windows.length-1]`：
   优先最近聚焦且仍存在的窗口，否则取创建序最后一个仍存在的窗口 */
pub fn pick_focus_label(focus: Option<&str>, order: &[String], exists: impl Fn(&str) -> bool) -> Option<String> {
    if let Some(f) = focus.filter(|f| exists(f)) { return Some(f.to_string()); }
    order.iter().rev().find(|l| exists(l.as_str())).cloned()
}
/* [N90] 对齐 Electron `win.on('closed')`：从 windows Set 删除该窗；若为焦点窗则回退到剩余首个窗口（创建序首项） */
pub fn remove_window_tracking(order: &mut Vec<String>, focus: &mut Option<String>, label: &str) {
    order.retain(|l| l != label);
    if focus.as_deref() == Some(label) { *focus = order.first().cloned(); }
}
/* [N91] 对齐 Electron createWindow `win.on('close')`：仅 `!isQuitting() && minimizeToTray && tray` 时隐藏 */
pub fn should_hide_on_close(minimize_to_tray: bool, has_tray: bool, quitting: bool) -> bool {
    minimize_to_tray && has_tray && !quitting
}
pub fn mark_quitting(app: &AppHandle) {
    app.state::<crate::AppState>().quitting.store(true, std::sync::atomic::Ordering::SeqCst);
}
/* [N90] 所有窗口通用：minimizeToTray 关闭隐藏（退出中放行）+ 焦点/创建序跟踪（Focused/Destroyed），对齐 Electron createWindow 监听 */
pub fn attach_window_close_handler(app: &AppHandle, win: &tauri::WebviewWindow) {
    let h = app.clone();
    let label = win.label().to_string();
    win.on_window_event(move |event| match event {
        tauri::WindowEvent::CloseRequested { api, .. } => {
            let (minimize, quitting) = {
                let st = h.state::<AppState>();
                let minimize = {
                    let db = st.db.lock_rec();
                    crate::util::as_truthy(&db.root["settings"]["minimizeToTray"])
                };
                (minimize, st.quitting.load(std::sync::atomic::Ordering::SeqCst))
            };
            if should_hide_on_close(minimize, h.tray_by_id("main").is_some(), quitting) {
                api.prevent_close();
                if let Some(w) = h.get_webview_window(&label) { let _ = w.hide(); }
            }
        }
        tauri::WindowEvent::Focused(true) => {
            let st = h.state::<AppState>();
            *st.focus_window.lock_rec() = Some(label.clone());
        }
        tauri::WindowEvent::Destroyed => {
            let st = h.state::<AppState>();
            let mut order = st.window_order.lock_rec();
            let mut focus = st.focus_window.lock_rec();
            remove_window_tracking(&mut order, &mut focus, &label);
            /* [N92] 窗口序清空即最后窗口被销毁：置一次性标记供 ExitRequested 区分「关闭最后窗口」与之后的无窗口系统 Quit */
            if order.is_empty() {
                st.last_window_closed.store(true, std::sync::atomic::Ordering::SeqCst);
            }
        }
        _ => {}
    });
}
/* [N90] toggleMainWindow 显示后聚焦目标：按焦点跟踪/创建序从实际窗口表选择，避免 HashMap 随机序 */
pub fn pick_focus_window(app: &AppHandle) -> Option<tauri::WebviewWindow> {
    let (focus, order) = {
        let st = app.state::<AppState>();
        let focus = { st.focus_window.lock_rec().clone() };
        let order = { st.window_order.lock_rec().clone() };
        (focus, order)
    };
    let label = pick_focus_label(focus.as_deref(), &order, |l| app.get_webview_window(l).is_some())?;
    app.get_webview_window(&label)
}
/* [N87] 对齐 Electron shell-service `createWindow` 的窗口创建语义（不新增依赖） */
pub const WINDOW_BG: tauri::window::Color = tauri::window::Color(11, 13, 19, 255); /* #0b0d13 */
pub const WINDOW_ICON_SIZE: u32 = 32;
pub const WINDOW_ICON_RGB: [u8; 3] = [91, 140, 255];
const WINDOW_ICON_EDGE_RGB: [u8; 3] = [124, 158, 255];
/* Electron `makePngIcon(32, [91,140,255])`：2px 边框 [124,158,255] + 内部填充；直接输出 RGBA 供 tauri Image 使用 */
pub fn window_icon_rgba(size: u32, rgb: [u8; 3]) -> Vec<u8> {
    let mut out = Vec::with_capacity((size as usize) * (size as usize) * 4);
    for y in 0..size {
        for x in 0..size {
            let edge = x < 2 || y < 2 || x >= size.saturating_sub(2) || y >= size.saturating_sub(2);
            let v = if edge { WINDOW_ICON_EDGE_RGB } else { rgb };
            out.extend_from_slice(&[v[0], v[1], v[2], 255]);
        }
    }
    out
}
pub fn window_icon() -> tauri::image::Image<'static> {
    tauri::image::Image::new_owned(window_icon_rgba(WINDOW_ICON_SIZE, WINDOW_ICON_RGB), WINDOW_ICON_SIZE, WINDOW_ICON_SIZE)
}
/* [N91] 对齐 Electron shell-service buildTray `makePngIcon(16, [91,140,255])`（同 2px 边框 + 内部填充） */
pub const TRAY_ICON_SIZE: u32 = 16;
pub fn tray_icon_rgba() -> Vec<u8> { window_icon_rgba(TRAY_ICON_SIZE, WINDOW_ICON_RGB) }
pub fn tray_icon() -> tauri::image::Image<'static> {
    tauri::image::Image::new_owned(tray_icon_rgba(), TRAY_ICON_SIZE, TRAY_ICON_SIZE)
}
/* Electron `will-navigate` preventDefault：只允许应用自身源（macOS/Linux `tauri://localhost`，Windows WebView2 `http(s)://tauri.localhost`），外部导航一律阻止 */
pub fn allow_app_navigation(url: &tauri::Url) -> bool {
    match url.scheme() {
        "tauri" => url.host_str() == Some("localhost"),
        "http" | "https" => url.host_str() == Some("tauri.localhost"),
        _ => false,
    }
}
/* 崩溃重载失败回退 createWindow(wsQuery/bla) 用：从当前应用 URL 还原 `WebviewUrl::App` 相对路径（path + query） */
pub fn app_path_from_url(url: &tauri::Url) -> Option<String> {
    if !allow_app_navigation(url) { return None; }
    let path = url.path().trim_start_matches('/');
    let path = if path.is_empty() { "index.html" } else { path };
    Some(match url.query() {
        Some(q) if !q.is_empty() => format!("{}?{}", path, q),
        _ => path.to_string(),
    })
}
/* 统一建窗语义：标题本地化、1320x880 / 最小 1000x640、背景 #0b0d13、初始隐藏并在页面加载完成后显示（对齐 show:false + ready-to-show）、
   32px 图标、仅应用源导航、拒绝 window.open（on_new_window Deny）、关闭到托盘处理；Tauri 未设应用菜单栏，等价 Electron autoHideMenuBar */
fn build_window(app: &AppHandle, label: &str, url: tauri::WebviewUrl) -> tauri::Result<tauri::WebviewWindow> {
    let title = crate::util::i18n_t(app, "app.title", &[]);
    let win = tauri::WebviewWindowBuilder::new(app, label, url)
        .title(title)
        .inner_size(1320.0, 880.0)
        .min_inner_size(1000.0, 640.0)
        .background_color(WINDOW_BG)
        .visible(false)
        .icon(window_icon())?
        .on_navigation(|u| allow_app_navigation(u))
        .on_new_window(|_, _| tauri::webview::NewWindowResponse::Deny)
        .on_page_load(|win, payload| {
            if let tauri::webview::PageLoadEvent::Finished = payload.event() { let _ = win.show(); }
        })
        .build()?;
    {
        /* [N90] 记录窗口创建序（对齐 Electron shell-service `windows` Set 插入序；同标签重建先移除旧位再追加） */
        let st = app.state::<crate::AppState>();
        let mut order = st.window_order.lock_rec();
        order.retain(|l| l != label);
        order.push(label.to_string());
        /* [N92] 有新窗口存在：清除「最后窗口已关闭」一次性标记（含 Reopen 重建主窗） */
        st.last_window_closed.store(false, std::sync::atomic::Ordering::SeqCst);
    }
    attach_window_close_handler(app, &win);
    Ok(win)
}
/* [N86/N87] 主窗与 macOS Reopen 共用（tauri.conf.json 不再自动建窗，统一走 build_window 全量语义） */
pub fn create_main_window(app: &AppHandle) -> tauri::Result<tauri::WebviewWindow> {
    build_window(app, "main", tauri::WebviewUrl::default())
}
/* [N86/N87] 工作区新窗口（wsId 非空才带 ?ws=encoded），共用 createWindow 全量语义 */
pub fn create_workspace_window(app: &AppHandle, ws_id: Option<&str>) -> tauri::Result<tauri::WebviewWindow> {
    let url = match ws_window_path(ws_id) {
        Some(p) => tauri::WebviewUrl::App(p.into()),
        None => tauri::WebviewUrl::default(),
    };
    build_window(app, &format!("ws-{}", crate::util::uuid()), url)
}
/* [N87] 对齐 Electron `webContents.on('render-process-gone')`：Tauri 2.12.5 仅 macOS 提供该钩子（wry Windows/Linux 无进程终止回调）；
   记录崩溃 → 错误对话框（重新加载/关闭）→ 重载失败按原窗口重建。Tauri 无 Chromium details，仅记 reason=terminated。 */
#[cfg(target_os = "macos")]
pub fn handle_render_process_gone(webview: &tauri::Webview<tauri::Wry>) {
    use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};
    let app = webview.app_handle();
    let label = webview.label().to_string();
    let url = webview.url().ok();
    crate::crash::write_crash(app, "render-process-gone", json!({"reason": "terminated"}));
    let reload = crate::util::i18n_t(app, "cr.reload", &[]);
    let close = crate::util::i18n_t(app, "common.close", &[]);
    let message = crate::util::i18n_t(app, "cr.msg", &[]);
    let mut dialog = app.dialog().message(message).title("Renderer Crashed")
        .kind(MessageDialogKind::Error)
        .buttons(MessageDialogButtons::OkCancelCustom(reload, close));
    if let Some(win) = app.get_webview_window(&label) { dialog = dialog.parent(&win); }
    let dialog_app = app.clone();
    dialog.show(move |ok| {
        if !ok { return; }
        if let Some(win) = dialog_app.get_webview_window(&label) {
            if win.reload().is_ok() { return; }
        }
        if label == "main" {
            if let Err(e) = create_main_window(&dialog_app) { eprintln!("[tauri] 重建主窗口失败: {}", e); }
        } else if let Some(path) = url.as_ref().and_then(app_path_from_url) {
            let new_label = format!("ws-{}", crate::util::uuid());
            if let Err(e) = build_window(&dialog_app, &new_label, tauri::WebviewUrl::App(path.into())) {
                eprintln!("[tauri] 重建工作区窗口失败: {}", e);
            }
        }
    });
}
/* [N87] 应用级渲染进程终止钩子（仅 macOS 分支生效；非 macOS 原样返回 builder） */
pub fn attach_render_crash_hook(builder: tauri::Builder<tauri::Wry>) -> tauri::Builder<tauri::Wry> {
    #[cfg(target_os = "macos")]
    { builder.on_web_content_process_terminate(handle_render_process_gone) }
    #[cfg(not(target_os = "macos"))]
    { builder }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn encode_uri_component_matches_node() {
        assert_eq!(encode_uri_component("abc-123_x.y~!*'()"), "abc-123_x.y~!*'()");
        assert_eq!(encode_uri_component("ws 1/中文?x=1&y=2"), "ws%201%2F%E4%B8%AD%E6%96%87%3Fx%3D1%26y%3D2");
        assert_eq!(encode_uri_component("a%20b#c+z"), "a%2520b%23c%2Bz");
    }
    #[test]
    fn ws_window_path_matches_electron() {
        assert_eq!(ws_window_path(None), None);
        assert_eq!(ws_window_path(Some("")), None, "createWindow('') 不带 search");
        assert_eq!(ws_window_path(Some("abcd-1234")), Some("index.html?ws=abcd-1234".to_string()));
        assert_eq!(ws_window_path(Some("一 个/ws")), Some("index.html?ws=%E4%B8%80%20%E4%B8%AA%2Fws".to_string()));
    }
    #[test]
    fn should_prevent_last_window_exit_matches_electron() {
        assert!(should_prevent_last_window_exit("macos", false, true, false, true));
        assert!(!should_prevent_last_window_exit("macos", true, true, false, true), "程序化退出不拦截");
        assert!(!should_prevent_last_window_exit("macos", false, false, false, true), "仍有窗口不拦截");
        assert!(!should_prevent_last_window_exit("macos", false, true, true, true), "退出中不拦截");
        assert!(!should_prevent_last_window_exit("macos", false, true, false, false), "无最后窗口销毁标记不拦截");
        assert!(!should_prevent_last_window_exit("windows", false, true, false, true), "非 macOS window-all-closed 退出");
        assert!(!should_prevent_last_window_exit("linux", false, true, false, true));
    }
    #[test]
    fn no_window_system_quit_is_not_prevented_after_last_window_close() {
        /* 模拟 WindowEvent::Destroyed 清空窗口序：首次 ExitRequested（关闭最后窗口）拦截并消费标记 */
        let last_closed = std::sync::atomic::AtomicBool::new(true);
        let quitting = std::sync::atomic::AtomicBool::new(false);
        assert!(take_prevent_with_flags("macos", false, true, quitting.load(std::sync::atomic::Ordering::SeqCst), &last_closed), "关闭最后窗口：macOS 保留进程");
        assert!(!last_closed.load(std::sync::atomic::Ordering::SeqCst), "标记一次性消费");
        /* 随后应用保持存活且无窗口：系统级 Quit（Cmd+Q/Dock 退出）不再被拦截 */
        assert!(!take_prevent_with_flags("macos", false, true, quitting.load(std::sync::atomic::Ordering::SeqCst), &last_closed), "无窗口系统 Quit 放行");
        /* 退出中（quitting=true）即使标记存在也不拦截 */
        last_closed.store(true, std::sync::atomic::Ordering::SeqCst);
        quitting.store(true, std::sync::atomic::Ordering::SeqCst);
        assert!(!take_prevent_with_flags("macos", false, true, quitting.load(std::sync::atomic::Ordering::SeqCst), &last_closed), "退出中放行系统 Quit");
    }
    #[test]
    fn detect_local_urls_matches_process_service_rules() {
        let urls = local_urls_in("Server running at http://localhost:3000 and 127.0.0.1:8080 ready");
        assert_eq!(urls, vec!["http://localhost:3000".to_string(), "http://localhost:8080".to_string()]);
        let urls2 = local_urls_in("listening on port 5173 / 服务端口：9928");
        assert_eq!(urls2, vec!["http://localhost:5173".to_string(), "http://localhost:9928".to_string()]);
        assert!(local_urls_in("localhost:123456 no match").is_empty());
    }
    #[test]
    fn tail_keep_keeps_tail_chars() {
        assert_eq!(tail_keep("abcdef", 3), "def");
        assert_eq!(tail_keep("端口启动", 2), "启动");
    }
    #[test]
    fn missing_secret_names_matches_electron() {
        let svc = json!({"env": [
            {"key": "A", "value": "x${SECRET:A}y"},
            {"key": "B", "value": "${SECRET:B}-${SECRET:B}"},
            {"key": "D", "value": "${SECRET:未闭合"}
        ]});
        let secrets = json!({"A": "v"});
        assert_eq!(missing_secret_names(true, &secrets, &svc), vec!["B".to_string()]);
        assert_eq!(missing_secret_names(false, &secrets, &svc), vec!["A".to_string(), "B".to_string()]);
    }
    #[test]
    fn restore_ids_matches_electron() {
        let services = json!([
            {"id": "a"},
            {"id": "b", "archived": true},
            {"id": "c", "archived": false}
        ]);
        let last = json!(["a", "b", "c", "a", 7]);
        assert_eq!(restore_ids(&json!({"restoreOnStart": true}), &last, &services), vec!["a", "c", "a"]);
        assert!(restore_ids(&json!({"restoreOnStart": false}), &last, &services).is_empty());
        assert!(restore_ids(&json!({}), &last, &services).is_empty());
        assert!(restore_ids(&json!({"restoreOnStart": true}), &json!([]), &services).is_empty());
    }
    #[test]
    fn stop_embedded_enabled_matches_electron_defaults() {
        assert!(stop_embedded_enabled(&json!({})));
        assert!(stop_embedded_enabled(&json!({"stopEmbeddedOnQuit": true})));
        assert!(!stop_embedded_enabled(&json!({"stopEmbeddedOnQuit": false})));
        assert!(stop_embedded_enabled(&json!({"stopEmbeddedOnQuit": "false"})));
    }
    #[test]
    fn window_icon_matches_electron_make_png_icon() {
        let rgba = window_icon_rgba(32, WINDOW_ICON_RGB);
        assert_eq!(rgba.len(), 32 * 32 * 4);
        let px = |x: usize, y: usize| -> [u8; 4] {
            let i = (y * 32 + x) * 4;
            [rgba[i], rgba[i + 1], rgba[i + 2], rgba[i + 3]]
        };
        assert_eq!(px(0, 0), [124, 158, 255, 255], "2px 边框");
        assert_eq!(px(1, 15), [124, 158, 255, 255], "左 2px 边框");
        assert_eq!(px(2, 2), [91, 140, 255, 255], "内部填充 rgb");
        assert_eq!(px(29, 29), [91, 140, 255, 255]);
        assert_eq!(px(30, 29), [124, 158, 255, 255], "x>=W-2 边框");
        assert_eq!(px(31, 31), [124, 158, 255, 255]);
        let icon = window_icon();
        assert_eq!((icon.width(), icon.height()), (32, 32));
        assert_eq!(WINDOW_BG, tauri::window::Color(11, 13, 19, 255), "#0b0d13");
    }
    #[test]
    fn allow_app_navigation_matches_app_origins() {
        let allow = |s: &str| allow_app_navigation(&tauri::Url::parse(s).unwrap());
        assert!(allow("tauri://localhost/index.html"));
        assert!(allow("tauri://localhost/index.html?ws=abcd-1234"));
        assert!(allow("http://tauri.localhost/index.html"));
        assert!(allow("https://tauri.localhost/index.html?ws=x"));
        assert!(!allow("https://evil.example/index.html"), "外部导航阻止");
        assert!(!allow("http://localhost:3000/"), "本地服务端口不属应用自身源");
        assert!(!allow("tauri://other/index.html"));
        assert!(!allow("file:///C:/Windows/win.ini"));
        assert!(!allow("javascript:alert(1)"));
    }
    #[test]
    fn app_path_from_url_preserves_path_and_query() {
        let path = |s: &str| app_path_from_url(&tauri::Url::parse(s).unwrap());
        assert_eq!(path("tauri://localhost/index.html?ws=abcd-1234"), Some("index.html?ws=abcd-1234".to_string()));
        assert_eq!(path("http://tauri.localhost/index.html?ws=%E4%B8%80"), Some("index.html?ws=%E4%B8%80".to_string()));
        assert_eq!(path("https://tauri.localhost/"), Some("index.html".to_string()));
        assert_eq!(path("https://evil.example/index.html"), None);
    }
    #[test]
    fn running_map_preserves_insertion_order_like_js_map() {
        fn rec(pid: u32) -> ProcRec {
            ProcRec { pid, mode: "external".into(), pty: false, manual: false, token: pid as u64,
                terminal_id: None, started_at: 0, writer: None, pty_killer: None, pty_master: None }
        }
        let mut runs = RunningMap::new();
        assert_eq!(runs.len(), 0);
        assert!(runs.insert("b".into(), rec(1)).is_none());
        runs.insert("a".into(), rec(2));
        runs.insert("c".into(), rec(3));
        assert_eq!(runs.keys().cloned().collect::<Vec<String>>(), vec!["b", "a", "c"]);
        assert_eq!(runs.iter().map(|(k, r)| format!("{}:{}", k, r.pid)).collect::<Vec<_>>(), vec!["b:1", "a:2", "c:3"]);
        /* 覆盖已有键保持原位置（JS Map.set 语义） */
        assert_eq!(runs.insert("a".into(), rec(9)).unwrap().pid, 2);
        assert_eq!(runs.get("a").unwrap().pid, 9);
        assert_eq!(runs.keys().cloned().collect::<Vec<String>>(), vec!["b", "a", "c"]);
        /* 移除后重新插入排到末尾（停止后重启语义） */
        assert_eq!(runs.remove("b").unwrap().pid, 1);
        assert!(runs.remove("b").is_none());
        assert!(!runs.contains_key("b"));
        assert_eq!(runs.keys().cloned().collect::<Vec<String>>(), vec!["a", "c"]);
        runs.insert("b".into(), rec(4));
        assert_eq!(runs.keys().cloned().collect::<Vec<String>>(), vec!["a", "c", "b"]);
        /* get_mut 修改不改变顺序；lastRunning = [...running.keys()] 保持该顺序 */
        runs.get_mut("c").unwrap().pid = 33;
        assert_eq!(runs.iter().map(|(k, r)| format!("{}:{}", k, r.pid)).collect::<Vec<_>>(), vec!["a:9", "c:33", "b:4"]);
        assert_eq!(runs.len(), 3);
    }
    #[test]
    fn window_focus_tracking_matches_electron_shell_service() {
        let order = vec!["main".to_string(), "ws-1".to_string(), "ws-2".to_string()];
        let exists = |l: &str| l == "main" || l == "ws-1" || l == "ws-2";
        /* toggle 显示后聚焦最近聚焦窗；失效焦点回退创建序最后窗口 */
        assert_eq!(pick_focus_label(Some("ws-1"), &order, exists), Some("ws-1".to_string()));
        assert_eq!(pick_focus_label(Some("gone"), &order, exists), Some("ws-2".to_string()));
        assert_eq!(pick_focus_label(None, &order, |l| l == "main"), Some("main".to_string()));
        assert_eq!(pick_focus_label(None, &order, |_| false), None);
        /* closed：从 windows Set 移除；非焦点窗销毁焦点不变，焦点窗销毁回退剩余首个窗口（创建序首项） */
        let mut ord = vec!["main".to_string(), "ws-1".to_string(), "ws-2".to_string()];
        let mut focus = Some("ws-1".to_string());
        remove_window_tracking(&mut ord, &mut focus, "ws-2");
        assert_eq!(ord, vec!["main".to_string(), "ws-1".to_string()]);
        assert_eq!(focus, Some("ws-1".to_string()));
        remove_window_tracking(&mut ord, &mut focus, "ws-1");
        assert_eq!(ord, vec!["main".to_string()]);
        assert_eq!(focus, Some("main".to_string()));
        remove_window_tracking(&mut ord, &mut focus, "main");
        assert!(ord.is_empty());
        assert_eq!(focus, None);
        /* 移除不存在标签为 no-op */
        let mut ord2 = vec!["main".to_string()];
        let mut focus2 = Some("main".to_string());
        remove_window_tracking(&mut ord2, &mut focus2, "missing");
        assert_eq!(ord2, vec!["main".to_string()]);
        assert_eq!(focus2, Some("main".to_string()));
    }
    #[test]
    fn tray_icon_matches_electron_make_png_icon_16() {
        let rgba = tray_icon_rgba();
        assert_eq!(rgba.len(), 16 * 16 * 4);
        let px = |x: usize, y: usize| { let i = (y * 16 + x) * 4; [rgba[i], rgba[i + 1], rgba[i + 2], rgba[i + 3]] };
        assert_eq!(px(0, 0), [124, 158, 255, 255], "左上 2px 边框");
        assert_eq!(px(1, 7), [124, 158, 255, 255]);
        assert_eq!(px(14, 8), [124, 158, 255, 255], "x>=W-2 边框");
        assert_eq!(px(15, 15), [124, 158, 255, 255]);
        assert_eq!(px(2, 2), [91, 140, 255, 255], "内部填充 rgb");
        assert_eq!(px(8, 8), [91, 140, 255, 255]);
        assert_eq!(px(13, 13), [91, 140, 255, 255]);
        let icon = tray_icon();
        assert_eq!((icon.width(), icon.height()), (16, 16));
    }
    #[test]
    fn should_hide_on_close_matches_electron_quitting_gate() {
        assert!(should_hide_on_close(true, true, false));
        assert!(!should_hide_on_close(true, true, true), "退出中放行关闭（!isQuitting）");
        assert!(!should_hide_on_close(true, false, false), "无托盘不隐藏");
        assert!(!should_hide_on_close(false, true, false));
        assert!(!should_hide_on_close(false, false, true));
    }
    #[test]
    fn exit_request_action_matches_electron_two_phase_before_quit() {
        use ExitAction::*;
        /* macOS 关闭最后窗口：保留进程（不进入两段式落盘） */
        assert_eq!(exit_request_action("macos", false, true, false, true, false, false), PreventLastWindow);
        /* 首次真实退出（程序化/托盘/系统 Quit）：阻止退出并启动后台落盘 */
        assert_eq!(exit_request_action("windows", true, true, false, false, false, false), BeginFlush);
        assert_eq!(exit_request_action("linux", false, true, false, false, false, false), BeginFlush);
        assert_eq!(exit_request_action("macos", false, false, false, false, false, false), BeginFlush, "仍有窗口时 last 标记为 false");
        /* 落盘中重复请求：继续阻止退出（Electron getQuitting 已 true 但未 flush 完成） */
        assert_eq!(exit_request_action("windows", true, true, true, false, true, false), PreventFlushing);
        assert_eq!(exit_request_action("macos", false, true, true, false, true, false), PreventFlushing);
        /* 落盘完成后放行退出（Electron quitFlushed 后不再 preventDefault） */
        assert_eq!(exit_request_action("windows", true, true, true, false, true, true), AllowExit);
        assert_eq!(exit_request_action("macos", false, true, true, false, true, true), AllowExit);
        /* 退出中且无 last 标记：不拦截最后窗口关闭 */
        assert!(!should_prevent_last_window_exit("macos", false, true, true, true));
        /* 主窗销毁后的无窗口系统 Quit：一次性标记已被前次消费，进入两段式后放行 */
        assert_eq!(exit_request_action("macos", false, true, true, false, true, true), AllowExit);
    }
    #[test]
    fn plugin_host_parses_json_lines_like_electron_plugin_call() {
        assert_eq!(plugin_host_result("{\"id\":\"p1\",\"ok\":true,\"value\":true}", "p1"), Some(true));
        assert_eq!(plugin_host_result("{\"id\":\"p1\",\"ok\":false,\"error\":\"x\"}", "p1"), Some(true), "ok:false 响应对象经 !!v 仍为真");
        assert_eq!(plugin_host_result("{\"id\":\"p2\",\"ok\":true}", "p1"), None, "忽略非本请求响应");
        assert_eq!(plugin_host_result("not json", "p1"), None);
        assert_eq!(plugin_host_result("[1,2]", "p1"), None);
        let plugins = vec![
            json!({"name": "a", "status": "ok", "perms": ["fs:logs"]}),
            json!({"name": "b", "status": "ok"}),
            json!({"name": "c", "status": "tampered"}),
        ];
        let (ready, need_logs) = plugin_host_allowed(&plugins);
        assert_eq!(ready, vec!["a".to_string(), "b".to_string()], "仅 status==ok 插件进入宿主允许名单");
        assert!(need_logs, "就绪插件声明 fs:logs 时追加 logs 只读授权");
        let (ready2, need_logs2) = plugin_host_allowed(&[json!({"name": "b", "status": "ok"})]);
        assert_eq!(ready2, vec!["b".to_string()]);
        assert!(!need_logs2);
        assert!(!plugin_host_call("node", std::path::Path::new("__lsm_no_such_scripts__"),
            std::path::Path::new("__lsm_no_such_plugins__"), None, "p", &json!({}), &[], &["p".into()], false),
            "宿主脚本缺失直接 false");
    }
    #[test]
    fn plugin_host_executes_probe_in_node_permission_sandbox() {
        let Some(node) = util::which("node") else { return; };
        let major: u32 = Command::new(&node).arg("--version").output().ok()
            .map(|o| String::from_utf8_lossy(&o.stdout).trim().trim_start_matches('v').split('.').next()
                .and_then(|s| s.parse().ok()).unwrap_or(0)).unwrap_or(0);
        if major < 20 { return; }   /* Node --permission 需 20+ */
        let Some(scripts) = crate::extra::scripts_dir() else { return; };
        if !scripts.join("plugin-host.js").is_file() { return; }
        let dir = std::env::temp_dir().join(format!("lsm-n98-plugin-{}-{}", std::process::id(), util::now_ms()));
        let pdir = dir.join("demo");
        let _ = std::fs::create_dir_all(&pdir);
        let _ = std::fs::write(pdir.join("manifest.json"), r#"{"name":"demo","version":"1.0.0","main":"index.js"}"#);
        let _ = std::fs::write(pdir.join("index.js"), "module.exports = { probe: async (ctx) => true };\n");
        let ok = plugin_host_call(&node, &scripts, &dir, None, "demo", &json!({}), &[], &["demo".to_string()], false);
        let _ = std::fs::remove_dir_all(&dir);
        assert!(ok, "沙箱宿主执行 probe 返回响应对象（!!v 为真）");
    }
}
