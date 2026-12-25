/* N76：Git 配置变更流 / 配置服务客户端（config:* / cfgsvc:* / config:prlist）。
   与 Electron scripts/config-service.js 同语义：预览 diff、apply/resolutions/环回滚、rollback、
   push/PR、配置服务 HTTP（不跟随重定向/出站校验）与提案评论转发。 */
use crate::core::{arr_mut_of, arr_of, MutexExt};
use crate::util::{self, as_truthy, normalize_profile};
use crate::{runtime, AppState};
use serde_json::{json, Value};
use std::path::Path;
use tauri::{AppHandle, Manager};

const SUPPORTED_SCHEMA: i64 = 2;
const CFG_SVC_MAX_BYTES: usize = 2 * 1024 * 1024;

/* ---------- git 捕获 ---------- */
pub fn run_git(args: &[&str], cwd: &Path) -> (i32, String, String) {
    match util::command("git").args(args).current_dir(cwd).output() {
        Ok(o) => (o.status.code().unwrap_or(-1), String::from_utf8_lossy(&o.stdout).to_string(), String::from_utf8_lossy(&o.stderr).to_string()),
        Err(e) => (-1, String::new(), e.to_string()),
    }
}
fn run_capture(program: &str, args: &[&str], cwd: &Path) -> String {
    match util::command(program).args(args).current_dir(cwd).output() {
        Ok(o) => String::from_utf8_lossy(&o.stdout).to_string(),
        Err(_) => String::new(),
    }
}
pub fn git_remote_url(app: &AppHandle) -> Option<String> {
    let st = app.state::<AppState>();
    let db = st.db.lock_rec();
    let c = &db.root["settings"]["configRepo"];
    let mut url = c["url"].as_str().unwrap_or("").trim().to_string();
    if url.is_empty() { return None; }
    let token = c["token"].as_str().filter(|s| !s.is_empty()).map(|s| util::resolve_secret(app, s)).unwrap_or_default();
    if !token.is_empty() && url.to_ascii_lowercase().starts_with("https://") {
        url = format!("https://x-access-token:{}@{}", token, &url[8..]);
    }
    Some(url)
}
pub fn git_ensure_remote(app: &AppHandle) -> Result<(String, std::path::PathBuf), String> {
    let url = git_remote_url(app).ok_or("请先填写仓库 URL")?;
    let branch = {
        let st = app.state::<AppState>();
        let db = st.db.lock_rec();
        let b = db.root["settings"]["configRepo"]["branch"].as_str().unwrap_or("main").trim().to_string();
        if b.is_empty() { "main".into() } else { b }
    };
    let dir = util::git_dir(app);
    let dir_s = dir.to_string_lossy().to_string();
    if !dir.join(".git").exists() {
        let _ = std::fs::remove_dir_all(&dir);
        let home = std::env::var("HOME").or_else(|_| std::env::var("USERPROFILE")).unwrap_or_else(|_| ".".into());
        let (c, out, err) = run_git(&["-c", "protocol.ext.allow=never", "clone", "--depth", "1", "-b", &branch, &url, &dir_s], Path::new(&home));
        if c != 0 {
            let msg = if err.trim().is_empty() { out } else { err };
            return Err(util::truncate_chars(msg.trim(), 300));
        }
    } else {
        let (c, out, err) = run_git(&["fetch", "origin", &branch], &dir);
        if c != 0 {
            let msg = if err.trim().is_empty() { out } else { err };
            return Err(util::truncate_chars(msg.trim(), 300));
        }
    }
    Ok((branch, dir))
}
fn git_show_file(dir: &Path, branch: &str, file: &str) -> Option<Value> {
    let spec = format!("origin/{}:{}", branch, file);
    let (c, out, _) = run_git(&["show", &spec], dir);
    if c != 0 { return None; }
    serde_json::from_str(&out).ok()
}
fn git_list_templates(dir: &Path, branch: &str) -> Vec<Value> {
    let spec = format!("origin/{}", branch);
    let (c, out, _) = run_git(&["ls-tree", "--name-only", &spec, "templates/"], dir);
    if c != 0 { return Vec::new(); }
    let mut res = Vec::new();
    for f in out.split('\n').map(|s| s.trim()).filter(|x| x.ends_with(".json")) {
        let spec = format!("origin/{}:{}", branch, f);
        let (cc, oo, _) = run_git(&["show", &spec], dir);
        if cc == 0 { if let Ok(v) = serde_json::from_str::<Value>(&oo) { res.push(v); } }
    }
    res
}

/* ---------- 纯函数：校验/告警/摘要/diff/冲突 ---------- */
pub fn validate_remote_services(remotes: &[Value]) -> Vec<Value> {
    let mut issues = Vec::new();
    for (idx, s) in remotes.iter().enumerate() {
        let label = s["name"].as_str().filter(|x| !x.is_empty())
            .or_else(|| s["id"].as_str().filter(|x| !x.is_empty()))
            .map(String::from).unwrap_or_else(|| format!("#{}", idx));
        if !as_truthy(&s["id"]) { issues.push(json!({"service": label, "field": "id", "blocking": true, "msg": "缺少 id（阻塞）"})); }
        if !as_truthy(&s["name"]) { issues.push(json!({"service": label, "field": "name", "blocking": true, "msg": "缺少 name（阻塞）"})); }
        if !as_truthy(&s["path"]) { issues.push(json!({"service": label, "field": "path", "blocking": true, "msg": "缺少 path（阻塞）"})); }
        if let Some(cmds) = s["commands"].as_array() {
            for (ci, c) in cmds.iter().enumerate() {
                if !as_truthy(&c["cmd"]) {
                    issues.push(json!({"service": label, "field": format!("commands[{}]", ci), "blocking": false, "msg": "存在空命令（警告）"}));
                }
            }
        }
        let hp = &s["health"]["port"];
        if as_truthy(hp) {
            let ok = match hp { Value::String(x) => x.chars().all(|c| c.is_ascii_digit()) && !x.is_empty(), Value::Number(n) => n.is_u64() || n.is_i64(), _ => false };
            if !ok { issues.push(json!({"service": label, "field": "health.port", "blocking": false, "msg": "健康端口非数字（警告）"})); }
        }
        if s.get("dependsOn").map(|d| !d.is_null() && !d.is_array()).unwrap_or(false) {
            issues.push(json!({"service": label, "field": "dependsOn", "blocking": false, "msg": "dependsOn 应为数组（警告）"}));
        }
    }
    issues
}
pub fn secret_warnings(app: &AppHandle, remotes: &[Value]) -> Vec<Value> {
    let st = app.state::<AppState>();
    let v = st.vault.lock_rec();
    let unlocked = v.key.is_some();
    let secrets = v.data.get("secrets").cloned().unwrap_or(json!({}));
    drop(v);
    let mut warns = Vec::new();
    let mut seen = std::collections::HashSet::new();
    for s in remotes {
        let sid = s["id"].as_str().unwrap_or("");
        for ev in s["env"].as_array().map(|a| a.as_slice()).unwrap_or(&[]) {
            let val = ev["value"].as_str().unwrap_or("");
            let mut rest = val;
            while let Some(i) = rest.find("${SECRET:") {
                let after = &rest[i + 9..];
                match after.find('}') {
                    Some(j) => {
                        let name = &after[..j];
                        let key = format!("{}:{}", sid, name);
                        if seen.insert(key) {
                            let sname = s["name"].clone();
                            if !unlocked {
                                warns.push(json!({"service": sname, "name": name, "msg": "保险库未解锁，无法校验"}));
                            } else if !secrets.get(name).map(|x| !x.is_null()).unwrap_or(false) {
                                warns.push(json!({"service": sname, "name": name, "msg": "保险库中不存在"}));
                            }
                        }
                        rest = &after[j + 1..];
                    }
                    None => { rest = ""; }
                }
            }
        }
    }
    warns
}
pub fn short(v: &Value) -> String {
    let s = serde_json::to_string(v).unwrap_or_default();
    if s.chars().count() > 60 { format!("{}…", util::truncate_chars(&s, 57)) } else { s }
}
fn get_or_null(v: &Value, k: &str) -> Value { v.get(k).cloned().unwrap_or(Value::Null) }
fn get_or(v: &Value, k: &str, def: Value) -> Value { v.get(k).cloned().unwrap_or(def) }
fn type_of(v: &Value) -> &'static str {
    match v { Value::Null => "null", Value::Bool(_) => "boolean", Value::Number(_) => "number", Value::String(_) => "string", Value::Array(_) => "array", Value::Object(_) => "object" }
}
fn deep_diff(a: &Value, b: &Value, pfx: &str, out: &mut Vec<Value>) {
    if a == b { return; }
    let ta = type_of(a);
    let tb = type_of(b);
    if ta != tb { out.push(json!({"path": pfx, "from": short(a), "to": short(b)})); return; }
    if ta == "object" {
        let mut keys: Vec<String> = Vec::new();
        if let Some(ma) = a.as_object() { for k in ma.keys() { if !keys.contains(k) { keys.push(k.clone()); } } }
        if let Some(mb) = b.as_object() { for k in mb.keys() { if !keys.contains(k) { keys.push(k.clone()); } } }
        keys.sort();
        for k in keys {
            let p = if pfx.is_empty() { k.clone() } else { format!("{}.{}", pfx, k) };
            deep_diff(&get_or_null(a, &k), &get_or_null(b, &k), &p, out);
        }
        return;
    }
    if ta == "array" {
        if a != b { out.push(json!({"path": pfx, "from": short(a), "to": short(b)})); }
        return;
    }
    out.push(json!({"path": pfx, "from": short(a), "to": short(b)}));
}
fn cmd_ids(v: &Value) -> Vec<(String, Value)> {
    v.as_array().map(|a| a.iter().filter_map(|c| c["id"].as_str().map(|id| (id.to_string(), c.clone()))).collect()).unwrap_or_default()
}
pub fn service_diff(local: &Value, remote: &Value, out: &mut Vec<Value>) {
    let lc = cmd_ids(&get_or(local, "commands", json!([])));
    let rc = cmd_ids(&get_or(remote, "commands", json!([])));
    let same_len = lc.len() == rc.len();
    let same_ids = lc.iter().all(|(k, _)| rc.iter().any(|(x, _)| x == k)) && rc.iter().all(|(k, _)| lc.iter().any(|(x, _)| x == k));
    if !same_len || !same_ids {
        let lcmds: Vec<Value> = get_or(local, "commands", json!([])).as_array().map(|a| a.iter().map(|c| get_or_null(c, "cmd")).collect()).unwrap_or_default();
        let rcmds: Vec<Value> = get_or(remote, "commands", json!([])).as_array().map(|a| a.iter().map(|c| get_or_null(c, "cmd")).collect()).unwrap_or_default();
        out.push(json!({"path": "commands", "from": short(&Value::Array(lcmds)), "to": short(&Value::Array(rcmds))}));
    } else {
        for (id, c) in &lc {
            if let Some((_, r)) = rc.iter().find(|(x, _)| x == id) {
                let name = c["name"].as_str().filter(|s| !s.is_empty()).unwrap_or(id);
                deep_diff(c, r, &format!("commands[{}]", name), out);
            }
        }
    }
    for k in ["name", "path", "note", "type", "openUrl", "host"] {
        deep_diff(&get_or_null(local, k), &get_or_null(remote, k), k, out);
    }
    for k in ["tags", "dependsOn", "env"] {
        deep_diff(&get_or(local, k, json!([])), &get_or(remote, k, json!([])), k, out);
    }
    for k in ["health", "autoRestart", "remote"] {
        deep_diff(&get_or(local, k, json!({})), &get_or(remote, k, json!({})), k, out);
    }
}
fn detect_probe(l: &Value, r: &Value, b: &Value, pfx: &str, fields: &mut Vec<String>) {
    if l == r { return; }
    let tl = type_of(l);
    let tr = type_of(r);
    if tl != tr || tl != "object" {
        let l_chg = l != b;
        let r_chg = r != b;
        if l_chg && r_chg { fields.push(pfx.to_string()); }
        return;
    }
    let mut keys: Vec<String> = Vec::new();
    for v in [l, r, b] { if let Some(m) = v.as_object() { for k in m.keys() { if !keys.contains(k) { keys.push(k.clone()); } } } }
    for k in keys {
        let p = if pfx.is_empty() { k.clone() } else { format!("{}.{}", pfx, k) };
        detect_probe(&get_or_null(l, &k), &get_or_null(r, &k), &get_or_null(b, &k), &p, fields);
    }
}
pub fn detect_conflicts(local: &Value, remote: &Value, ext_base: Option<&Value>, config_base: Option<&Value>) -> Option<Value> {
    let rid = remote["id"].as_str().unwrap_or("");
    let mut base = ext_base.and_then(|b| b.get(rid)).cloned();
    if base.is_none() { base = config_base.and_then(|b| b.get(rid)).cloned(); }
    let base = base?;
    let mut fields = Vec::new();
    for k in ["name", "note", "commands", "health", "autoRestart", "tags", "dependsOn", "env", "openUrl", "host", "remote"] {
        detect_probe(&get_or_null(local, k), &get_or_null(remote, k), &get_or_null(&base, k), k, &mut fields);
    }
    if fields.is_empty() { None } else {
        let lv = local["updatedAt"].as_i64().unwrap_or(0);
        let rv = remote["updatedAt"].as_i64().unwrap_or(0);
        Some(json!({"fields": fields, "updatedAt": {"local": lv, "remote": rv}}))
    }
}
fn base_services_map(db: &Value) -> Option<Value> {
    let base = db["configBase"]["services"].as_object()?;
    Some(Value::Object(base.clone()))
}
pub fn build_preview(app: &AppHandle, remote_data: &Value, ext_base: Option<Value>) -> Value {
    let (db_clone, cfg_base) = {
        let st = app.state::<AppState>();
        let db = st.db.lock_rec();
        (db.root.clone(), base_services_map(&db.root))
    };
    let remotes: Vec<Value> = remote_data["services"].as_array().map(|a| a.iter().filter_map(|s| {
        if !s.is_object() { return None; }
        let mut x = s.clone();
        crate::core::normalize_service(&mut x);
        Some(x)
    }).collect()).unwrap_or_default();
    let rprof: Vec<Value> = remote_data["profiles"].as_array().map(|a| a.iter().map(normalize_profile).collect()).unwrap_or_default();
    let rt: Vec<Value> = remote_data["templates"].as_array().cloned().unwrap_or_default();
    let local_services = db_clone["services"].as_array().cloned().unwrap_or_default();
    let local_profiles = db_clone["profiles"].as_array().cloned().unwrap_or_default();
    let local_templates = db_clone["templates"].as_array().cloned().unwrap_or_default();
    let mut services = Vec::new();
    for r in &remotes {
        let rid = r["id"].as_str().unwrap_or("");
        if let Some(l) = local_services.iter().find(|s| s["id"].as_str() == Some(rid)) {
            let mut fields = Vec::new();
            service_diff(l, r, &mut fields);
            let conflict = detect_conflicts(l, r, ext_base.as_ref(), cfg_base.as_ref()).unwrap_or(Value::Null);
            if !fields.is_empty() {
                services.push(json!({"op": "modify", "id": r["id"], "name": r["name"], "fields": fields, "conflict": conflict}));
            }
        } else {
            services.push(json!({"op": "add", "id": r["id"], "name": r["name"], "fields": []}));
        }
    }
    for l in &local_services {
        let lid = l["id"].as_str().unwrap_or("");
        if !remotes.iter().any(|r| r["id"].as_str() == Some(lid)) {
            services.push(json!({"op": "remove", "id": l["id"], "name": l["name"], "fields": []}));
        }
    }
    let mut profiles = Vec::new();
    for p in &rprof {
        let pid = p["id"].as_str().unwrap_or("");
        if !local_profiles.iter().any(|x| x["id"].as_str() == Some(pid)) {
            profiles.push(json!({"op": "add", "id": p["id"], "name": p["name"]}));
        }
    }
    for p in &local_profiles {
        let pid = p["id"].as_str().unwrap_or("");
        if !rprof.iter().any(|x| x["id"].as_str() == Some(pid)) {
            profiles.push(json!({"op": "remove", "id": p["id"], "name": p["name"]}));
        }
    }
    let mut templates = Vec::new();
    for tp in &rt {
        let name = tp["name"].as_str().unwrap_or("");
        if name.is_empty() { continue; }
        let tid = tp["id"].as_str().unwrap_or(name);
        if !local_templates.iter().any(|x| x["id"].as_str() == Some(tid)) {
            templates.push(json!({"op": "add", "id": tid, "name": name}));
        }
    }
    let sv = remote_data["schemaVersion"].as_i64().unwrap_or(1);
    let schema_note = if sv > SUPPORTED_SCHEMA { json!(format!("配置 schema v{} 高于当前支持 v{}", sv, SUPPORTED_SCHEMA)) }
        else if sv < SUPPORTED_SCHEMA { json!("旧版配置 schema 已迁移") } else { Value::Null };
    let issues = validate_remote_services(&remotes);
    let warnings = secret_warnings(app, &remotes);
    json!({"ok": true, "services": services, "profiles": profiles, "templates": templates,
        "schemaVersion": sv, "schemaNote": schema_note, "issues": issues, "secretWarnings": warnings,
        "remote": {"services": remotes, "profiles": rprof, "templates": rt}})
}

/* ---------- config:* ---------- */
pub fn config_preview(app: &AppHandle) -> Value {
    let (branch, dir) = match git_ensure_remote(app) { Ok(x) => x, Err(e) => return json!({"ok": false, "error": e}) };
    let rs = git_show_file(&dir, &branch, "services.json");
    let rp = git_show_file(&dir, &branch, "profiles.json");
    let rt = git_list_templates(&dir, &branch);
    let schema = git_show_file(&dir, &branch, "lsm-schema.json");
    let services = match &rs {
        Some(v) if v.is_object() && v["services"].is_array() => v["services"].clone(),
        Some(v) if v.is_array() => v.clone(),
        _ => json!([]),
    };
    let profiles = match &rp {
        Some(v) if v.is_array() => v.clone(),
        _ => match &rs { Some(v) if v.is_object() && v["profiles"].is_array() => v["profiles"].clone(), _ => json!([]) },
    };
    let data = json!({"services": services, "profiles": profiles, "templates": rt,
        "schemaVersion": schema.as_ref().and_then(|s| s["version"].as_i64())});
    build_preview(app, &data, None)
}
pub fn snapshot_config_base(root: &mut Value) {
    let services: serde_json::Map<String, Value> = root["services"].as_array().map(|a| a.iter().filter_map(|s| s["id"].as_str().map(|id| (id.to_string(), s.clone()))).collect()).unwrap_or_default();
    let profiles: serde_json::Map<String, Value> = root["profiles"].as_array().map(|a| a.iter().filter_map(|s| s["id"].as_str().map(|id| (id.to_string(), s.clone()))).collect()).unwrap_or_default();
    root["configBase"] = json!({"ts": runtime::now_ms(), "services": Value::Object(services), "profiles": Value::Object(profiles)});
}
pub fn config_apply_set(app: &AppHandle, p_raw: Value) -> Value {
    let p = util::sanitize_value(&p_raw);
    let source = p["source"].as_str().unwrap_or("git").to_string();
    let mut g: Option<(String, std::path::PathBuf)> = None;
    if source != "svc" {
        match git_ensure_remote(app) { Ok(x) => g = Some(x), Err(e) => return json!({"ok": false, "error": e}) }
    }
    let preview = &p["preview"];
    let sel_raw = p.get("selected");
    let has_sel = sel_raw.map(|x| x.is_array()).unwrap_or(false);
    let sel: Vec<String> = sel_raw.and_then(|x| x.as_array()).map(|a| a.iter().filter_map(|s| s.as_str().map(String::from)).collect()).unwrap_or_default();
    let rs: Vec<Value> = preview["remote"]["services"].as_array().cloned().unwrap_or_default();
    let rp: Vec<Value> = preview["remote"]["profiles"].as_array().cloned().unwrap_or_default();
    let rt: Vec<Value> = preview["remote"]["templates"].as_array().cloned().unwrap_or_default();
    let blocked: Vec<String> = validate_remote_services(&rs).iter().filter(|x| x["blocking"].as_bool().unwrap_or(false)).filter_map(|x| {
        let sname = x["service"].as_str().unwrap_or("");
        let s = rs.iter().find(|v| v["name"].as_str() == Some(sname) || v["id"].as_str() == Some(sname));
        Some(s.and_then(|v| v["id"].as_str()).unwrap_or(sname).to_string())
    }).collect();
    let now = runtime::now_ms();
    let mut snap = json!({
        "ts": now,
        "services": {"added": [], "modified": {}, "removed": []},
        "profiles": {"added": [], "modified": {}, "removed": []},
        "templates": {"added": []}
    });
    {
        let st = app.state::<AppState>();
        let mut db = st.db.lock_rec();
        let has_sel_fn = |kind: &str, id: &str| !has_sel || sel.iter().any(|s| s == &format!("{}:{}", kind, id));
        let changes = preview["services"].as_array().cloned().unwrap_or_default();
        for ch in &changes {
            let ch_id = ch["id"].as_str().unwrap_or("");
            if !has_sel_fn("s", ch_id) { continue; }
            if ch["op"].as_str() == Some("add") && blocked.iter().any(|b| b == ch_id) { continue; }
            match ch["op"].as_str().unwrap_or("") {
                "add" => {
                    if let Some(r0) = rs.iter().find(|x| x["id"].as_str() == Some(ch_id)) {
                        let mut r = r0.clone();
                        let rid = r["id"].as_str().unwrap_or("");
                        if !crate::commands::is_valid_service_id(rid) { r["id"] = json!(util::uuid()); }
                        let actual = r["id"].as_str().unwrap_or("").to_string();
                        arr_mut_of(&mut db.root, "services").push(r);
                        snap["services"]["added"].as_array_mut().unwrap().push(json!(actual));
                    }
                }
                "modify" => {
                    let arr = arr_mut_of(&mut db.root, "services");
                    if let Some(i) = arr.iter().position(|s| s["id"].as_str() == Some(ch_id)) {
                        if let Some(r0) = rs.iter().find(|x| x["id"].as_str() == Some(ch_id)) {
                            let old = arr[i].clone();
                            let mut fin = r0.clone();
                            if let Some(res) = p["resolutions"].get(ch_id).and_then(|x| x.as_object()) {
                                for (f, side) in res {
                                    if side.as_str() == Some("local") {
                                        if let Some(v) = util::path_get(&old, f) { util::path_set(&mut fin, f, v); }
                                    }
                                }
                            }
                            arr[i] = fin;
                            snap["services"]["modified"][ch_id] = old;
                        }
                    }
                }
                "remove" => {
                    let arr = arr_mut_of(&mut db.root, "services");
                    if let Some(i) = arr.iter().position(|s| s["id"].as_str() == Some(ch_id)) {
                        let old = arr.remove(i);
                        snap["services"]["removed"].as_array_mut().unwrap().push(old);
                    }
                }
                _ => {}
            }
        }
        let pchanges = preview["profiles"].as_array().cloned().unwrap_or_default();
        for ch in &pchanges {
            let ch_id = ch["id"].as_str().unwrap_or("");
            if !has_sel_fn("p", ch_id) { continue; }
            if ch["op"].as_str() == Some("add") && blocked.iter().any(|b| b == ch_id) { continue; }
            match ch["op"].as_str().unwrap_or("") {
                "add" => {
                    if let Some(r0) = rp.iter().find(|x| x["id"].as_str() == Some(ch_id)) {
                        let r = normalize_profile(r0);
                        let actual = r["id"].as_str().unwrap_or("").to_string();
                        arr_mut_of(&mut db.root, "profiles").push(r);
                        snap["profiles"]["added"].as_array_mut().unwrap().push(json!(actual));
                    }
                }
                "modify" => {
                    let arr = arr_mut_of(&mut db.root, "profiles");
                    if let Some(i) = arr.iter().position(|s| s["id"].as_str() == Some(ch_id)) {
                        if let Some(r0) = rp.iter().find(|x| x["id"].as_str() == Some(ch_id)) {
                            let old = arr[i].clone();
                            let mut fin = normalize_profile(r0);
                            if let Some(res) = p["resolutions"].get(ch_id).and_then(|x| x.as_object()) {
                                for (f, side) in res {
                                    if side.as_str() == Some("local") {
                                        if let Some(v) = util::path_get(&old, f) { util::path_set(&mut fin, f, v); }
                                    }
                                }
                            }
                            arr[i] = fin;
                            snap["profiles"]["modified"][ch_id] = old;
                        }
                    }
                }
                "remove" => {
                    let arr = arr_mut_of(&mut db.root, "profiles");
                    if let Some(i) = arr.iter().position(|s| s["id"].as_str() == Some(ch_id)) {
                        let old = arr.remove(i);
                        snap["profiles"]["removed"].as_array_mut().unwrap().push(old);
                    }
                }
                _ => {}
            }
        }
        let tchanges = preview["templates"].as_array().cloned().unwrap_or_default();
        for ch in &tchanges {
            let ch_id = ch["id"].as_str().unwrap_or("");
            if has_sel && !sel.iter().any(|s| s == &format!("t:{}", ch_id)) { continue; }
            if let Some(r0) = rt.iter().find(|x| x["id"].as_str().unwrap_or(x["name"].as_str().unwrap_or("")) == ch_id) {
                let tid_key = r0["id"].as_str().unwrap_or(r0["name"].as_str().unwrap_or(""));
                if !arr_of(&db.root, "templates").iter().any(|x| x["id"].as_str() == Some(tid_key)) {
                    let rid = r0["id"].as_str().unwrap_or("");
                    let tid = if crate::commands::is_valid_service_id(rid) { rid.to_string() } else { util::uuid() };
                    let mut tpl = r0.clone();
                    tpl["id"] = json!(tid);
                    arr_mut_of(&mut db.root, "templates").push(tpl);
                    snap["templates"]["added"].as_array_mut().unwrap().push(json!(ch_id));
                }
            }
        }
        let cyc = {
            let svcs = arr_of(&db.root, "services");
            util::services_have_cycle(svcs)
        };
        if cyc {
            for idv in snap["services"]["added"].as_array().cloned().unwrap_or_default() {
                let id = idv.as_str().unwrap_or("");
                arr_mut_of(&mut db.root, "services").retain(|s| s["id"].as_str() != Some(id));
            }
            if let Some(m) = snap["services"]["modified"].as_object() {
                for (id, old) in m {
                    let arr = arr_mut_of(&mut db.root, "services");
                    if let Some(i) = arr.iter().position(|s| s["id"].as_str() == Some(id.as_str())) { arr[i] = old.clone(); }
                }
            }
            for old in snap["services"]["removed"].as_array().cloned().unwrap_or_default() {
                let arr = arr_mut_of(&mut db.root, "services");
                if !arr.iter().any(|s| s["id"] == old["id"]) { arr.push(old); }
            }
            return json!({"ok": false, "error": "依赖关系存在循环，无法保存"});
        }
        let rb = util::data_dir(app).join("config-rollback.json");
        let _ = util::write_bytes_atomic(&rb, snap.to_string().as_bytes());
        db.root["settings"]["configSchemaVersion"] = json!(SUPPORTED_SCHEMA);
        snapshot_config_base(&mut db.root);
        util::audit_root(&mut db.root, "config.apply", &format!("svc={}",
            snap["services"]["added"].as_array().map(|a| a.len()).unwrap_or(0)
            + snap["services"]["modified"].as_object().map(|a| a.len()).unwrap_or(0)
            + snap["services"]["removed"].as_array().map(|a| a.len()).unwrap_or(0)));
        let dir = util::data_dir(app);
        st.persist_db(db, &dir);
    }
    if let Some((branch, dir)) = g {
        let _ = run_git(&["reset", "--hard", &format!("origin/{}", branch)], &dir);
    }
    json!({"ok": true, "counts": {
        "services": snap["services"]["added"].as_array().map(|a| a.len()).unwrap_or(0)
            + snap["services"]["modified"].as_object().map(|a| a.len()).unwrap_or(0)
            + snap["services"]["removed"].as_array().map(|a| a.len()).unwrap_or(0),
        "profiles": snap["profiles"]["added"].as_array().map(|a| a.len()).unwrap_or(0)
            + snap["profiles"]["modified"].as_object().map(|a| a.len()).unwrap_or(0)
            + snap["profiles"]["removed"].as_array().map(|a| a.len()).unwrap_or(0),
        "templates": snap["templates"]["added"].as_array().map(|a| a.len()).unwrap_or(0)},
        "skipped": blocked})
}
pub fn config_rollback(app: &AppHandle) -> Value {
    let rb = util::data_dir(app).join("config-rollback.json");
    let snap: Value = match std::fs::read_to_string(&rb).ok().and_then(|s| serde_json::from_str(&s).ok()) {
        Some(v) => v, None => return json!({"ok": false, "error": "没有可回滚的变更记录"}),
    };
    let st = app.state::<AppState>();
    let mut db = st.db.lock_rec();
    for idv in snap["services"]["added"].as_array().cloned().unwrap_or_default() {
        let id = idv.as_str().unwrap_or("");
        arr_mut_of(&mut db.root, "services").retain(|s| s["id"].as_str() != Some(id));
    }
    if let Some(m) = snap["services"]["modified"].as_object() {
        for (id, old) in m {
            let arr = arr_mut_of(&mut db.root, "services");
            if let Some(i) = arr.iter().position(|s| s["id"].as_str() == Some(id.as_str())) { arr[i] = old.clone(); }
        }
    }
    for old in snap["services"]["removed"].as_array().cloned().unwrap_or_default() {
        let arr = arr_mut_of(&mut db.root, "services");
        if !arr.iter().any(|s| s["id"] == old["id"]) { arr.push(old); }
    }
    for idv in snap["profiles"]["added"].as_array().cloned().unwrap_or_default() {
        let id = idv.as_str().unwrap_or("");
        arr_mut_of(&mut db.root, "profiles").retain(|s| s["id"].as_str() != Some(id));
    }
    if let Some(m) = snap["profiles"]["modified"].as_object() {
        for (id, old) in m {
            let arr = arr_mut_of(&mut db.root, "profiles");
            if let Some(i) = arr.iter().position(|s| s["id"].as_str() == Some(id.as_str())) { arr[i] = old.clone(); }
        }
    }
    for old in snap["profiles"]["removed"].as_array().cloned().unwrap_or_default() {
        let arr = arr_mut_of(&mut db.root, "profiles");
        if !arr.iter().any(|s| s["id"] == old["id"]) { arr.push(old); }
    }
    for idv in snap["templates"]["added"].as_array().cloned().unwrap_or_default() {
        let id = idv.as_str().unwrap_or("");
        arr_mut_of(&mut db.root, "templates").retain(|s| s["id"].as_str() != Some(id));
    }
    util::audit_root(&mut db.root, "config.rollback", "");
    let dir = util::data_dir(app);
    st.persist_db(db, &dir);
    let _ = std::fs::remove_file(&rb);
    json!({"ok": true})
}
fn build_push_summary(old_list: &[Value], new_list: &[Value], profiles: &[Value], templates: &[Value]) -> String {
    let old_ids: Vec<&str> = old_list.iter().filter_map(|s| s["id"].as_str()).collect();
    let new_ids: Vec<&str> = new_list.iter().filter_map(|s| s["id"].as_str()).collect();
    let add: Vec<&str> = new_ids.iter().copied().filter(|x| !old_ids.contains(x)).collect();
    let rem: Vec<&str> = old_ids.iter().copied().filter(|x| !new_ids.contains(x)).collect();
    let modn = new_list.iter().filter(|s| s["id"].as_str().map(|x| old_ids.contains(&x)).unwrap_or(false)).count();
    let add_names: String = util::truncate_chars(&add.iter().map(|id| new_list.iter().find(|s| s["id"].as_str() == Some(*id)).and_then(|s| s["name"].as_str()).unwrap_or("").to_string()).collect::<Vec<_>>().join("、"), 200);
    let rem_names: String = util::truncate_chars(&rem.iter().map(|id| old_list.iter().find(|s| s["id"].as_str() == Some(*id)).and_then(|s| s["name"].as_str()).unwrap_or("").to_string()).collect::<Vec<_>>().join("、"), 200);
    format!("# LSM 配置同步 {}\n| 类型 | 数量 |\n|---|---|\n| 服务总数 | {} |\n| 新增 | {}{} |\n| 删除 | {}{} |\n| 可能修改 | {} |\n| 方案 | {} |\n| 模板 | {} |\n> 由 OpsDeck 生成；推送内容不含密钥/令牌。\n",
        util::iso_now(), new_list.len(),
        add.len(), if add.is_empty() { String::new() } else { format!("：{}", add_names) },
        rem.len(), if rem.is_empty() { String::new() } else { format!("：{}", rem_names) },
        modn, profiles.len(), templates.len())
}
pub fn config_push(app: &AppHandle, want_pr: bool) -> Value {
    let url = match git_remote_url(app) { Some(u) => u, None => return json!({"ok": false, "error": "请先填写仓库 URL"}) };
    let (branch, raw_url, templates) = {
        let st = app.state::<AppState>();
        let db = st.db.lock_rec();
        let branch = db.root["settings"]["configRepo"]["branch"].as_str().unwrap_or("main").trim().to_string();
        let raw_url = db.root["settings"]["configRepo"]["url"].as_str().unwrap_or("").trim().to_string();
        let templates = db.root["templates"].as_array().cloned().unwrap_or_default();
        (if branch.is_empty() { "main".into() } else { branch }, raw_url, templates)
    };
    let masked = util::masked_root(app);
    let _ = url;
    let dir = util::git_dir(app);
    if !dir.join(".git").exists() { return json!({"ok": false, "error": "请先拉取一次以初始化本地仓库"}); }
    let tpl_dir = dir.join("templates");
    let _ = std::fs::create_dir_all(&tpl_dir);
    let old_services: Option<Value> = std::fs::read_to_string(dir.join("services.json")).ok().and_then(|s| serde_json::from_str(&s).ok());
    let body = json!({"services": masked["services"], "terminals": masked["terminals"], "profiles": masked["profiles"]});
    let _ = std::fs::write(dir.join("services.json"), serde_json::to_string_pretty(&body).unwrap_or_default());
    let _ = std::fs::write(dir.join("profiles.json"), serde_json::to_string_pretty(&masked["profiles"]).unwrap_or_default());
    let _ = std::fs::write(dir.join("lsm-schema.json"), serde_json::to_string_pretty(&json!({"version": SUPPORTED_SCHEMA})).unwrap_or_default());
    if let Ok(rd) = std::fs::read_dir(&tpl_dir) {
        for e in rd.flatten() {
            if e.file_name().to_string_lossy().ends_with(".json") { let _ = std::fs::remove_file(e.path()); }
        }
    }
    for tp in &templates {
        let tid = tp["id"].as_str().filter(|x| crate::commands::is_valid_service_id(x)).map(String::from).unwrap_or_else(util::uuid);
        let _ = std::fs::write(tpl_dir.join(format!("tpl-{}.json", tid)), serde_json::to_string_pretty(tp).unwrap_or_default());
    }
    let old_list = old_services.as_ref().and_then(|v| v["services"].as_array()).cloned().unwrap_or_default();
    let new_list = masked["services"].as_array().cloned().unwrap_or_default();
    let profiles = masked["profiles"].as_array().cloned().unwrap_or_default();
    let summary = build_push_summary(&old_list, &new_list, &profiles, &templates);
    let _ = std::fs::write(dir.join("lsm-change-summary.md"), &summary);
    let dir_s = dir.to_string_lossy().to_string();
    let _ = run_git(&["config", "protocol.ext.allow", "never"], &dir);
    let (c, out, err) = run_git(&["add", "-A"], &dir);
    if c != 0 { return json!({"ok": false, "error": format!("同步失败：{}", util::truncate_chars(err.trim(), 300))}); }
    let iso = util::iso_now();
    let (c, out, err) = run_git(&["commit", "-m", &format!("LSM config sync {}", iso)], &dir);
    let combined = format!("{}{}", out, err);
    let nothing = combined.to_ascii_lowercase().contains("nothing to commit") || combined.to_ascii_lowercase().contains("no changes added");
    if c != 0 && !nothing {
        let msg = if err.trim().is_empty() { util::truncate_chars(out.trim(), 300) } else { util::truncate_chars(err.trim(), 300) };
        return json!({"ok": false, "error": format!("同步失败：{}", msg)});
    }
    if nothing { return json!({"ok": true, "upToDate": true}); }
    let push_branch = if want_pr {
        let compact: String = iso.chars().filter(|c| !matches!(c, '-' | ':' | 'T') && c.is_ascii_digit()).take(12).collect();
        format!("lsm-sync-{}", compact)
    } else { branch.clone() };
    let (c, out, err) = run_git(&["push", "origin", &format!("HEAD:{}", push_branch)], &dir);
    if c != 0 {
        let msg = if err.trim().is_empty() { util::truncate_chars(out.trim(), 300) } else { util::truncate_chars(err.trim(), 300) };
        return json!({"ok": false, "error": format!("同步失败：{}", msg)});
    }
    let mut pr_url = Value::Null;
    if want_pr {
        if let Some(_gh) = util::which("gh") {
            let title = format!("LSM config sync {}", util::truncate_chars(&iso, 16));
            let body_file = dir.join("lsm-change-summary.md").to_string_lossy().to_string();
            let gr = run_capture("gh", &["pr", "create", "--title", &title, "--body-file", &body_file, "--base", &branch, "--head", &push_branch], dir.as_path());
            if let Some(m) = find_pull_url(&gr) { pr_url = json!(m); }
        }
        if pr_url.is_null() {
            if let Some((owner, repo)) = parse_github_repo(&raw_url) {
                pr_url = json!(format!("https://github.com/{}/{}/compare/{}...{}", owner, repo, branch, push_branch));
            }
        }
    }
    {
        let st = app.state::<AppState>();
        let mut db = st.db.lock_rec();
        snapshot_config_base(&mut db.root);
        util::audit_root(&mut db.root, "config.push", &format!("{}{}", push_branch, if want_pr { " +PR" } else { "" }));
        let d = util::data_dir(app);
        st.persist_db(db, &d);
    }
    json!({"ok": true, "prUrl": pr_url, "branch": push_branch})
}
fn find_pull_url(s: &str) -> Option<String> {
    let i = s.find("https://")?;
    let rest = &s[i..];
    let end = rest.find(|c: char| c.is_whitespace()).unwrap_or(rest.len());
    let url = &rest[..end];
    if let Some(p) = url.find("/pull/") {
        let tail = &url[p + 6..];
        let digits: String = tail.chars().take_while(|c| c.is_ascii_digit()).collect();
        if !digits.is_empty() { return Some(url[..p + 6 + digits.len()].to_string()); }
    }
    None
}
fn parse_github_repo(url: &str) -> Option<(String, String)> {
    let rest = url.strip_prefix("https://")?;
    let slash = rest.find('/')?;
    let host = &rest[..slash];
    if host.contains('@') { /* 带 token 的 URL 已脱敏为主机前 userinfo，这里只处理无凭据 */ }
    let path = rest[slash + 1..].trim_end_matches('/');
    let mut parts = path.split('/');
    let owner = parts.next()?.to_string();
    let repo = parts.next()?.trim_end_matches(".git").to_string();
    if owner.is_empty() || repo.is_empty() { return None; }
    Some((owner, repo))
}
pub fn config_pr_list(app: &AppHandle) -> Value {
    let dir = util::git_dir(app);
    if !dir.join(".git").exists() { return json!({"ok": false, "error": "请先拉取一次以初始化本地仓库"}); }
    if util::which("gh").is_none() { return json!({"ok": false, "gh": false}); }
    let out = run_capture("gh", &["pr", "list", "--json", "number,title,url", "--state", "open", "--limit", "20"], &dir);
    match serde_json::from_str::<Value>(out.trim()) {
        Ok(v) => json!({"ok": true, "prs": v}),
        Err(_) => json!({"ok": false, "error": "gh parse"}),
    }
}

/* ---------- cfgsvc:* ---------- */
fn cfg_svc_base(app: &AppHandle) -> String {
    let st = app.state::<AppState>();
    let db = st.db.lock_rec();
    db.root["settings"]["configService"]["url"].as_str().unwrap_or("").trim().trim_end_matches('/').to_string()
}
fn cfg_svc_available(app: &AppHandle) -> Option<String> {
    let base = cfg_svc_base(app);
    if base.is_empty() || !util::outbound_ok(app, &base) { return None; }
    Some(base)
}
fn cfg_svc_fetch(app: &AppHandle, pathname: &str, method: &str, extra_headers: &[(String, String)], body: Option<&str>, timeout_s: u64) -> Result<(u16, Value, String), String> {
    let base = cfg_svc_available(app).ok_or_else(|| "请先填写服务地址".to_string())?;
    let token = {
        let st = app.state::<AppState>();
        let db = st.db.lock_rec();
        let raw = db.root["settings"]["configService"]["token"].as_str().unwrap_or("").to_string();
        util::resolve_secret(app, &raw)
    };
    let mut headers = vec![util::header_pair("Accept", "application/json")];
    if !token.is_empty() { headers.push(util::header_pair("Authorization", &format!("Bearer {}", token))); }
    for (k, v) in extra_headers { headers.push(util::header_pair(k, v)); }
    let (status, buf) = util::curl_http_safe(app, method, &format!("{}{}", base, pathname), &headers, body, timeout_s, CFG_SVC_MAX_BYTES, false)?;
    let text = String::from_utf8_lossy(&buf).to_string();
    let parsed: Value = serde_json::from_str(&text).unwrap_or(Value::Null);
    Ok((status, parsed, text))
}
fn ok_status(s: u16) -> bool { (200..300).contains(&s) }
pub fn cfgsvc_test(app: &AppHandle) -> Value {
    if cfg_svc_available(app).is_none() { return json!({"ok": false, "error": "请先填写服务地址"}); }
    match cfg_svc_fetch(app, "/api/me", "GET", &[], None, 8) {
        Ok((s, j, _)) if ok_status(s) => json!({"ok": true, "user": j["user"], "role": j["role"]}),
        Ok((s, _, _)) => json!({"ok": false, "error": format!("HTTP {}", s)}),
        Err(e) => json!({"ok": false, "error": e}),
    }
}
fn preview_at_config(app: &AppHandle, at: Option<&str>) -> Result<Value, String> {
    let path = match at { Some(ts) => format!("/api/config?at={}", util::url_encode(ts)), None => "/api/config".to_string() };
    let (s, j, _) = cfg_svc_fetch(app, &path, "GET", &[], None, 10)?;
    if !ok_status(s) { return Ok(json!({"ok": false, "error": format!("HTTP {}", s)})); }
    if !as_truthy(&j["config"]) { return Ok(json!({"ok": false, "error": "缺少 path（阻塞）"})); }
    let mut ext_base = None;
    if let Ok((bs, bj, _)) = cfg_svc_fetch(app, "/api/base", "GET", &[], None, 6) {
        if ok_status(bs) && as_truthy(&bj["base"]) {
            if let Some(arr) = bj["base"]["services"].as_array() {
                let m: serde_json::Map<String, Value> = arr.iter().filter_map(|s| s["id"].as_str().map(|id| (id.to_string(), s.clone()))).collect();
                ext_base = Some(Value::Object(m));
            }
        }
    }
    let mut out = build_preview(app, &j["config"], ext_base);
    out["source"] = json!("svc");
    Ok(out)
}
pub fn cfgsvc_preview(app: &AppHandle) -> Value {
    if cfg_svc_available(app).is_none() { return json!({"ok": false, "error": "请先填写服务地址"}); }
    preview_at_config(app, None).unwrap_or_else(|e| json!({"ok": false, "error": e}))
}
pub fn cfgsvc_pull_at(app: &AppHandle, ts: Value) -> Value {
    if cfg_svc_available(app).is_none() || !as_truthy(&ts) { return json!({"ok": false, "error": "请先填写服务地址"}); }
    let ts_s = match &ts { Value::String(s) => s.clone(), Value::Number(n) => n.to_string(), _ => ts.to_string() };
    preview_at_config(app, Some(&ts_s)).unwrap_or_else(|e| json!({"ok": false, "error": e}))
}
pub fn cfgsvc_push(app: &AppHandle) -> Value {
    if cfg_svc_available(app).is_none() { return json!({"ok": false, "error": "请先填写服务地址"}); }
    let masked = util::masked_root(app);
    let body = json!({"schemaVersion": SUPPORTED_SCHEMA, "services": masked["services"], "terminals": masked["terminals"], "profiles": masked["profiles"], "templates": masked["templates"]}).to_string();
    let headers = [util::header_pair("Content-Type", "application/json")];
    match cfg_svc_fetch(app, "/api/config", "PUT", &headers, Some(&body), 15) {
        Ok((s, _, _)) if ok_status(s) => {
            let n = masked["services"].as_array().map(|a| a.len()).unwrap_or(0);
            let st = app.state::<AppState>();
            let mut db = st.db.lock_rec();
            snapshot_config_base(&mut db.root);
            util::audit_root(&mut db.root, "cfgsvc.push", &format!("services={}", n));
            let dir = util::data_dir(app);
            st.persist_db(db, &dir);
            json!({"ok": true})
        }
        Ok((s, _, _)) => json!({"ok": false, "error": format!("HTTP {}", s)}),
        Err(e) => json!({"ok": false, "error": e}),
    }
}
pub fn cfgsvc_propose(app: &AppHandle, p_raw: Value) -> Value {
    if cfg_svc_available(app).is_none() { return json!({"ok": false, "error": "请先填写服务地址"}); }
    let pt = util::sanitize_value(&p_raw);
    let tags: Vec<String> = match &pt["tags"] {
        Value::Array(a) => a.iter().map(|x| x.as_str().map(String::from).unwrap_or_else(|| x.to_string())).map(|s| s.trim().to_string()).filter(|s| !s.is_empty()).collect(),
        v => v.as_str().unwrap_or("").split(',').map(|s| s.trim().to_string()).filter(|s| !s.is_empty()).collect(),
    };
    let tags: Vec<String> = tags.into_iter().take(5).collect();
    let masked = util::masked_root(app);
    let mut body = json!({"schemaVersion": SUPPORTED_SCHEMA, "services": masked["services"], "terminals": masked["terminals"], "profiles": masked["profiles"], "templates": masked["templates"]});
    if !tags.is_empty() { body["tags"] = json!(tags); }
    let headers = [util::header_pair("Content-Type", "application/json")];
    match cfg_svc_fetch(app, "/api/proposal", "POST", &headers, Some(&body.to_string()), 15) {
        Ok((s, j, _)) if ok_status(s) => {
            let st = app.state::<AppState>();
            let mut db = st.db.lock_rec();
            util::audit_root(&mut db.root, "cfgsvc.propose", &format!("#{}", j["id"].as_str().map(String::from).unwrap_or_else(|| j["id"].to_string())));
            let dir = util::data_dir(app);
            st.persist_db(db, &dir);
            json!({"ok": true, "id": j["id"]})
        }
        Ok((s, _, _)) => json!({"ok": false, "error": format!("HTTP {}", s)}),
        Err(e) => json!({"ok": false, "error": e}),
    }
}
pub fn cfgsvc_proposals(app: &AppHandle) -> Value {
    if cfg_svc_available(app).is_none() { return json!({"ok": false, "error": "请先填写服务地址"}); }
    match cfg_svc_fetch(app, "/api/proposals", "GET", &[], None, 8) {
        Ok((s, j, _)) if ok_status(s) => json!({"ok": true, "proposals": j["proposals"].as_array().cloned().unwrap_or_default()}),
        Ok((s, _, _)) => json!({"ok": false, "error": format!("HTTP {}", s)}),
        Err(e) => json!({"ok": false, "error": e}),
    }
}
pub fn cfgsvc_decide(app: &AppHandle, p_raw: Value) -> Value {
    let p = util::sanitize_value(&p_raw);
    if cfg_svc_available(app).is_none() { return json!({"ok": false, "error": "请先填写服务地址"}); }
    let id = p["id"].as_str().map(String::from).unwrap_or_else(|| p["id"].to_string());
    let approve = as_truthy(&p["approve"]);
    let path = format!("/api/proposals/{}/{}", util::url_encode(&id), if approve { "approve" } else { "reject" });
    match cfg_svc_fetch(app, &path, "POST", &[], None, 10) {
        Ok((s, _, _)) if ok_status(s) => {
            let st = app.state::<AppState>();
            let mut db = st.db.lock_rec();
            util::audit_root(&mut db.root, "cfgsvc.decide", &format!("#{} {}", id, if approve { "approve" } else { "reject" }));
            let dir = util::data_dir(app);
            st.persist_db(db, &dir);
            json!({"ok": true})
        }
        Ok((s, _, _)) => json!({"ok": false, "error": format!("HTTP {}", s)}),
        Err(e) => json!({"ok": false, "error": e}),
    }
}
pub fn cfgsvc_history(app: &AppHandle) -> Value {
    if cfg_svc_available(app).is_none() { return json!({"ok": false, "error": "请先填写服务地址"}); }
    match cfg_svc_fetch(app, "/api/history", "GET", &[], None, 8) {
        Ok((s, j, _)) if ok_status(s) => json!({"ok": true, "history": j["history"].as_array().cloned().unwrap_or_default()}),
        Ok((s, _, _)) => json!({"ok": false, "error": format!("HTTP {}", s)}),
        Err(e) => json!({"ok": false, "error": e}),
    }
}
pub fn cfgsvc_proposal_detail(app: &AppHandle, p_raw: Value) -> Value {
    let id = util::sanitize_value(&p_raw)["id"].as_str().unwrap_or("").to_string();
    if cfg_svc_available(app).is_none() || id.is_empty() { return json!({"ok": false, "error": "请先填写服务地址"}); }
    match cfg_svc_fetch(app, &format!("/api/proposals/{}", util::url_encode(&id)), "GET", &[], None, 8) {
        Ok((s, j, _)) if ok_status(s) => json!({"ok": true, "proposal": j}),
        Ok((s, _, _)) => json!({"ok": false, "error": format!("HTTP {}", s)}),
        Err(e) => json!({"ok": false, "error": e}),
    }
}
pub fn cfgsvc_comment(app: &AppHandle, p_raw: Value) -> Value {
    let p = util::sanitize_value(&p_raw);
    let id = p["id"].as_str().unwrap_or("").to_string();
    if cfg_svc_available(app).is_none() || id.is_empty() { return json!({"ok": false, "error": "请先填写服务地址"}); }
    let reply_to = match &p["replyTo"] { Value::Null => Value::Null, Value::Number(n) => json!(n), Value::String(s) => s.parse::<f64>().map(|f| if f.fract() == 0.0 { json!(f as i64) } else { json!(f) }).unwrap_or(Value::Null), _ => Value::Null };
    let body = json!({"text": util::truncate_chars(p["text"].as_str().unwrap_or(""), 500), "replyTo": reply_to}).to_string();
    let headers = [util::header_pair("Content-Type", "application/json")];
    match cfg_svc_fetch(app, &format!("/api/proposals/{}/comment", util::url_encode(&id)), "POST", &headers, Some(&body), 8) {
        Ok((_, j, _)) => j,
        Err(e) => json!({"ok": false, "error": e}),
    }
}
pub fn cfgsvc_comment_edit(app: &AppHandle, p_raw: Value) -> Value {
    let p = util::sanitize_value(&p_raw);
    if cfg_svc_available(app).is_none() { return json!({"ok": false, "error": "请先填写服务地址"}); }
    let id = p["id"].as_str().unwrap_or("").to_string();
    let idx = p["idx"].as_f64().map(|f| f.trunc() as i64).unwrap_or(0);
    let body = json!({"text": util::truncate_chars(p["text"].as_str().unwrap_or(""), 500)}).to_string();
    let headers = [util::header_pair("Content-Type", "application/json")];
    match cfg_svc_fetch(app, &format!("/api/proposals/{}/comment/{}/edit", util::url_encode(&id), idx), "POST", &headers, Some(&body), 8) {
        Ok((_, j, _)) => j,
        Err(e) => json!({"ok": false, "error": e}),
    }
}
pub fn cfgsvc_comment_delete(app: &AppHandle, p_raw: Value) -> Value {
    let p = util::sanitize_value(&p_raw);
    if cfg_svc_available(app).is_none() { return json!({"ok": false, "error": "请先填写服务地址"}); }
    let id = p["id"].as_str().unwrap_or("").to_string();
    let idx = p["idx"].as_f64().map(|f| f.trunc() as i64).unwrap_or(0);
    match cfg_svc_fetch(app, &format!("/api/proposals/{}/comment/{}", util::url_encode(&id), idx), "DELETE", &[], None, 8) {
        Ok((_, j, _)) => j,
        Err(e) => json!({"ok": false, "error": e}),
    }
}
pub fn market_owners_save(app: &AppHandle, p_raw: Value) -> Value {
    let p = util::sanitize_value(&p_raw);
    let mk = util::market_origins(app);
    let base = match mk.first() { Some(b) => b.clone(), None => return json!({"ok": false, "error": "请先在设置中填写市场地址"}) };
    let token = {
        let st = app.state::<AppState>();
        let db = st.db.lock_rec();
        util::resolve_secret(app, db.root["settings"]["market"]["token"].as_str().unwrap_or(""))
    };
    let mut headers = vec![util::header_pair("Content-Type", "application/json")];
    if !token.is_empty() { headers.push(util::header_pair("Authorization", &format!("Bearer {}", token))); }
    let add: Vec<Value> = p["add"].as_array().map(|a| a.iter().map(|x| json!(x.as_str().map(String::from).unwrap_or_else(|| x.to_string()))).collect()).unwrap_or_default();
    let remove: Vec<Value> = p["remove"].as_array().map(|a| a.iter().map(|x| json!(x.as_str().map(String::from).unwrap_or_else(|| x.to_string()))).collect()).unwrap_or_default();
    let body = json!({"namespace": p["namespace"].as_str().unwrap_or(""), "add": add, "remove": remove, "quota": if p["quota"].is_null() { Value::Null } else { p["quota"].clone() }}).to_string();
    match util::curl_http_safe(app, "POST", &format!("{}/owners", base), &headers, Some(&body), 8, 1024 * 1024, true) {
        Ok((_, buf)) => serde_json::from_slice::<Value>(&buf).unwrap_or_else(|_| json!({"ok": false, "error": "响应解析失败"})),
        Err(e) => json!({"ok": false, "error": e}),
    }
}

/* 供 util 内部或测试复用 */
pub fn base_from_url(url: &str) -> String { url.trim().trim_end_matches('/').to_string() }
