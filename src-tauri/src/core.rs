use aes_gcm::{aead::{Aead, KeyInit}, Aes256Gcm, Nonce};
use base64::Engine;
use serde_json::{json, Value};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
pub fn b64() -> base64::engine::GeneralPurpose { base64::engine::general_purpose::STANDARD }
/* 锁 poison 恢复：持锁线程 panic 后（poison）仍可取回内部数据，避免后续所有锁调用级联 panic */
pub trait MutexExt<T> { fn lock_rec(&self) -> std::sync::MutexGuard<'_, T>; }
impl<T> MutexExt<T> for std::sync::Mutex<T> {
    fn lock_rec(&self) -> std::sync::MutexGuard<'_, T> {
        match self.lock() { Ok(g) => g, Err(p) => p.into_inner() }
    }
}
/* 安全数组访问：非数组/缺失按空数组处理（配合 normalize 的类型收口，替代散落的 as_array().unwrap()） */
pub fn arr_of<'a>(root: &'a Value, key: &str) -> &'a [Value] {
    root.get(key).and_then(|v| v.as_array()).map(|a| a.as_slice()).unwrap_or(&[])
}
pub fn arr_mut_of<'a>(root: &'a mut Value, key: &str) -> &'a mut Vec<Value> {
    if !root.get(key).map(|v| v.is_array()).unwrap_or(false) { root[key] = json!([]); }
    match root.get_mut(key).and_then(|v| v.as_array_mut()) {
        Some(a) => a,
        None => unreachable!("arr_mut_of 已确保目标为数组"),
    }
}
static SAVE_SEQ: AtomicU64 = AtomicU64::new(0);
/* ---------- 数据库（与 Electron 端 data.json 同构） ---------- */
/* [N85] 对齐 Electron main-bootstrap.initStorage：DATA_VERSION 版本闸门；解析成功时以 DEFAULT_SETTINGS 为底
   合并嵌套默认值并归一各数组/映射（services/terminals/settings/profiles/workspaces/templates/history/pluginPins/
   alertHistory/audit/fedProfiles/syncQueue/agentProposals），空库模板与 makeDefaultDb 同形。 */
pub const DATA_VERSION: i64 = 9;
/* [N88] 对齐 Electron initStorage 的 `dialog.showErrorBox('数据版本过高', ...)`：启动告警由 core 产出、main 以 GUI 展示 */
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum StartupNotice {
    VersionTooHigh { version: String, backup: String },
}
impl StartupNotice {
    pub fn title(&self) -> &'static str {
        match self { Self::VersionTooHigh { .. } => "数据版本过高" }
    }
    pub fn message(&self) -> String {
        match self {
            Self::VersionTooHigh { version, backup } =>
                format!("数据文件版本（v{}）高于当前应用（v{}），已备份为 {}，请升级应用。", version, DATA_VERSION, backup),
        }
    }
}
pub fn default_db() -> Value {
    json!({"version": DATA_VERSION, "services": [], "terminals": [], "settings": {}, "lastRunning": [], "profiles": [],
        "workspaces": [], "templates": [], "history": [], "pluginPins": {}, "alertHistory": [], "audit": [],
        "fedProfiles": [], "syncQueue": [], "agentProposals": []})
}
/* Node `Number(x)` / `+x` 近似：null→0、bool→0/1、数字原值、字符串去空白后转数值（空串 0）；其余 NaN(缺失) */
fn js_number(v: &Value) -> Option<f64> {
    match v {
        Value::Null => Some(0.0),
        Value::Bool(b) => Some(if *b { 1.0 } else { 0.0 }),
        Value::Number(n) => n.as_f64(),
        Value::String(s) => { let t = s.trim(); if t.is_empty() { Some(0.0) } else { t.parse::<f64>().ok().filter(|f| !f.is_nan()) } }
        _ => None,
    }
}
fn js_num_json(n: f64) -> Value {
    if n.is_finite() && n.fract() == 0.0 && (-9_007_199_254_740_992.0..=9_007_199_254_740_992.0).contains(&n) { json!(n as i64) } else { json!(n) }
}
fn js_string(v: &Value) -> String {
    match v {
        Value::Null => "null".into(),
        Value::Bool(b) => if *b { "true".into() } else { "false".into() },
        Value::Number(n) => n.to_string(),
        Value::String(s) => s.clone(),
        Value::Array(a) => a.iter().map(|x| if x.is_null() { String::new() } else { js_string(x) }).collect::<Vec<_>>().join(","),
        Value::Object(_) => "[object Object]".into(),
    }
}
fn js_string_truthy(v: &Value) -> String { if crate::util::as_truthy(v) { js_string(v) } else { String::new() } }
fn js_string_nullish(v: &Value) -> String { if v.is_null() { String::new() } else { js_string(v) } }
fn version_exceeds(v: &Value, max: i64) -> bool { js_number(&v["version"]).map(|n| n > max as f64).unwrap_or(false) }
/* DEFAULT_SETTINGS 同值（对齐 scripts/normalize-lib.js） */
pub fn default_settings() -> Value {
    json!({
        "theme": "dark", "launchMode": "embedded", "stopEmbeddedOnQuit": true, "language": "zh-CN",
        "restoreOnStart": false, "openAtLogin": false, "minimizeToTray": false,
        "hotkeys": {"toggleWindow": {"enabled": true, "accel": "Ctrl+Alt+M"},
                    "startAll": {"enabled": true, "accel": "Ctrl+Alt+A"},
                    "stopAll": {"enabled": false, "accel": "Ctrl+Alt+S"}},
        "logPanelHeight": 260, "density": "comfortable", "wizardDone": false, "alertsMutedUntil": 0,
        "sync": {"url": "", "username": "", "password": ""},
        "notify": {
            "webhook": {"url": "", "provider": "generic"},
            "events": {"crash": true, "ready": false, "healthTimeout": true, "autoRestart": true},
            "ntfy": {"url": "https://ntfy.sh", "topic": "", "token": ""},
            "templates": {}
        },
        "observability": {"otlp": {"url": "", "service": "lsm"}},
        "crash": {"endpoint": "", "enabled": false},
        "configRepo": {"url": "", "branch": "main", "token": ""},
        "metrics": {"enabled": false, "port": 9927, "bind": "127.0.0.1"},
        "lan": {"enabled": false, "port": 9928, "token": ""},
        "api": {"enabled": false, "port": 9929, "token": "", "bind": "127.0.0.1"},
        "configService": {"url": "", "token": ""},
        "federation": {"id": "", "name": "", "manual": [], "guard": true, "discoverable": true},
        "market": {"url": "", "mirrors": [], "watch": false},
        "ssrf": {"allowPrivate": false},
        "llm": {"endpoint": "", "model": "", "apiKey": "", "redact": true, "stream": true},
        "card": {"showNote": true, "showTags": true, "showCmds": true, "showMetrics": true, "showPath": true, "size": "m"},
        "alerts": []
    })
}
/* 顶层 Object.assign({}, defaults, patch)：patch 仅对象键覆盖；BAD_KEYS 跳过（防原型污染） */
fn assign_merge(defaults: &Value, patch: &Value) -> Value {
    let mut out = defaults.as_object().cloned().unwrap_or_default();
    if let Some(p) = patch.as_object() {
        for (k, v) in p {
            if crate::util::BAD_KEYS.contains(&k.as_str()) { continue; }
            out.insert(k.clone(), v.clone());
        }
    }
    Value::Object(out)
}
/* 对齐 Electron initStorage 的 settings 构造：Object.assign(DEFAULT_SETTINGS, parsed.settings, {热键/嵌套归一并列})；
   注意 observability 不参与嵌套默认合并、card 仅按 normalizeCard(parsed.settings.card)（与 Electron 逐句同语义） */
pub fn apply_settings_defaults(raw: &Value) -> Value {
    let def = default_settings();
    let empty = Value::Null;
    let raw = if raw.is_object() { raw } else { &empty };
    let mut out = assign_merge(&def, raw);
    out["hotkeys"] = crate::util::with_default_hotkeys(&raw["hotkeys"]);
    for k in ["sync", "crash", "configRepo", "metrics", "lan", "api", "llm", "configService"] {
        out[k] = assign_merge(&def[k], &raw[k]);
    }
    let mut notify = assign_merge(&def["notify"], &raw["notify"]);
    notify["webhook"] = assign_merge(&def["notify"]["webhook"], &raw["notify"]["webhook"]);
    notify["events"] = assign_merge(&def["notify"]["events"], &raw["notify"]["events"]);
    out["notify"] = notify;
    let mut market = assign_merge(&def["market"], &raw["market"]);
    market["mirrors"] = json!(crate::util::normalize_market_mirrors(&market["mirrors"]));
    market["watch"] = json!(crate::util::as_truthy(&market["watch"]));
    out["market"] = market;
    let mut fed = assign_merge(&def["federation"], &raw["federation"]);
    fed["manual"] = crate::util::normalize_fed_manual(&fed["manual"]);
    out["federation"] = fed;
    let mut ssrf = assign_merge(&def["ssrf"], &raw["ssrf"]);
    ssrf["allowPrivate"] = json!(crate::util::as_truthy(&ssrf["allowPrivate"]));
    out["ssrf"] = ssrf;
    out["card"] = crate::util::normalize_card(&raw["card"]);
    out
}
fn slice_first(v: &Value, n: usize) -> Vec<Value> {
    v.as_array().map(|a| a[..a.len().min(n)].to_vec()).unwrap_or_default()
}
fn slice_last(v: &Value, n: usize) -> Vec<Value> {
    v.as_array().map(|a| if a.len() > n { a[a.len() - n..].to_vec() } else { a.clone() }).unwrap_or_default()
}
/* [N85] 对齐 Electron initStorage parse 成功路径：默认值注入 + 数组/端口/告警/pluginPins 归一 */
pub fn normalize_loaded_db(parsed: &Value) -> Value {
    let services: Vec<Value> = parsed["services"].as_array().map(|a| a.iter().map(|s| {
        let mut o = if s.is_object() { s.clone() } else { json!({}) };
        normalize_service(&mut o);
        o
    }).collect()).unwrap_or_default();
    let terminals = parsed["terminals"].as_array().cloned().unwrap_or_default();
    let mut settings = apply_settings_defaults(&parsed["settings"]);
    let alerts: Vec<Value> = settings["alerts"].as_array().map(|a| a.iter().map(crate::alerts::normalize_alert).collect()).unwrap_or_default();
    settings["alerts"] = json!(alerts);
    let mport = crate::util::coerce_port(&settings["metrics"]["port"], Some(9927)).unwrap_or(9927);
    let lport = crate::util::coerce_port(&settings["lan"]["port"], Some(9928)).unwrap_or(9928);
    let aport = crate::util::coerce_port(&settings["api"]["port"], Some(9929)).unwrap_or(9929);
    if let Some(m) = settings["metrics"].as_object_mut() { m.insert("port".into(), json!(mport)); }
    if let Some(l) = settings["lan"].as_object_mut() { l.insert("port".into(), json!(lport)); }
    if let Some(a) = settings["api"].as_object_mut() { a.insert("port".into(), json!(aport)); }
    let mut pins = if parsed["pluginPins"].is_object() { parsed["pluginPins"].clone() } else { json!({}) };
    if let Some(o) = pins.as_object_mut() {
        for (_, v) in o.iter_mut() {
            if let Some(s) = v.as_str() { *v = json!({"hash": s, "pub": null}); }
        }
    }
    let profiles: Vec<Value> = parsed["profiles"].as_array().map(|a| a.iter().map(crate::util::normalize_profile).collect()).unwrap_or_default();
    let workspaces: Vec<Value> = parsed["workspaces"].as_array().map(|a| a.iter().map(crate::util::normalize_workspace).collect()).unwrap_or_default();
    let templates: Vec<Value> = parsed["templates"].as_array().map(|a| a.iter().filter(|x| x.is_object() && crate::util::as_truthy(&x["name"])).cloned().collect()).unwrap_or_default();
    let fed_profiles: Vec<Value> = parsed["fedProfiles"].as_array().map(|a| a.iter().map(crate::util::normalize_fed_profile).collect()).unwrap_or_default();
    json!({
        "version": DATA_VERSION,
        "services": services,
        "terminals": terminals,
        "settings": settings,
        "lastRunning": parsed["lastRunning"].as_array().cloned().unwrap_or_default(),
        "profiles": profiles,
        "workspaces": workspaces,
        "templates": templates,
        "history": slice_last(&parsed["history"], 500),
        "pluginPins": pins,
        "alertHistory": slice_first(&parsed["alertHistory"], 500),
        "audit": slice_first(&parsed["audit"], 1000),
        "fedProfiles": fed_profiles,
        "syncQueue": slice_first(&parsed["syncQueue"], 4),
        "agentProposals": slice_first(&parsed["agentProposals"], 20),
    })
}
/* [N85/N88] 对齐 Electron main-bootstrap.migrateLegacyUserData：当前数据目录缺 data.json 时，
   从 appData 下旧品牌目录复制 data.json/vault.lsm/cred-state.json 与 6 个资源目录（不删除旧目录）；
   [N88] 对齐 logger.warn：成功写迁移日志、异常/复制失败写失败日志并返回 false（不阻断启动） */
fn copy_dir_recursive(src: &Path, dst: &Path) -> std::io::Result<()> {
    fs::create_dir_all(dst)?;
    for e in fs::read_dir(src)? {
        let e = e?;
        let sp = e.path();
        let dp = dst.join(e.file_name());
        if sp.is_dir() { copy_dir_recursive(&sp, &dp)?; } else { fs::copy(&sp, &dp)?; }
    }
    Ok(())
}
fn migrate_legacy_inner(cur: &Path, app_data: &Path) -> std::io::Result<bool> {
    fs::create_dir_all(cur)?;
    if cur.join("data.json").exists() { return Ok(false); }
    for legacy in ["local-service-manager", "Local Service Manager"] {
        let dir = app_data.join(legacy);
        if !dir.join("data.json").exists() { continue; }
        for f in ["data.json", "vault.lsm", "cred-state.json"] {
            let sp = dir.join(f);
            if sp.exists() { fs::copy(&sp, cur.join(f))?; }
        }
        for d in ["logs", "icons", "analysis", "plugins", "crash-reports", "market-cache"] {
            let sp = dir.join(d);
            if sp.exists() { copy_dir_recursive(&sp, &cur.join(d))?; }
        }
        eprintln!("[LSM] 已从旧目录迁移用户数据：{} → {}", legacy, cur.display());
        return Ok(true);
    }
    Ok(false)
}
pub fn migrate_legacy_user_data(cur: &Path, app_data: &Path) -> bool {
    match migrate_legacy_inner(cur, app_data) {
        Ok(migrated) => migrated,
        Err(e) => {
            eprintln!("[LSM] 旧数据迁移失败（不影响启动）：{}", e);
            false
        }
    }
}
pub struct Db { pub root: Value }
impl Db {
    /* [N85] 兼容既有调用：只取库、丢弃启动告警（GUI 告警由 main 走 load_with_notice） */
    pub fn load(dir: &Path) -> Db { Self::load_with_notice(dir).0 }
    /* [N88] 对齐 Electron initStorage：版本过高/损坏/读取异常均保留备份并按 stderr 打印 logger.error 同义日志；
       版本过高额外返回 StartupNotice 供 `dialog.showErrorBox` 展示 */
    pub fn load_with_notice(dir: &Path) -> (Db, Option<StartupNotice>) {
        let p = dir.join("data.json");
        let mut notice: Option<StartupNotice> = None;
        let root = match fs::read_to_string(&p) {
            Ok(s) => match serde_json::from_str::<Value>(&s) {
                Ok(v) => {
                    /* [N85/N88] 对齐 Electron [O-1/B-06] 版本闸门：高于当前版本备份 .future-<ts> 后以空库启动并告警 */
                    if version_exceeds(&v, DATA_VERSION) {
                        let bak = dir.join(format!("data.json.future-{}", crate::runtime::now_ms()));
                        let _ = fs::rename(&p, &bak);
                        let backup = bak.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default();
                        let version = js_string(&v["version"]);
                        eprintln!("[LSM] data.json 版本 {} 高于当前支持 {}，已保留为 {}，请升级应用后再启动", version, DATA_VERSION, bak.display());
                        notice = Some(StartupNotice::VersionTooHigh { version, backup });
                        default_db()
                    } else {
                        normalize_loaded_db(&v)
                    }
                }
                Err(e) => {
                    /* [C-06/N88] 损坏隔离：改名保留供抢救，并输出 logger.error 同义日志 */
                    if p.exists() {
                        let bak = dir.join(format!("data.json.corrupt-{}", crate::runtime::now_ms()));
                        let _ = fs::rename(&p, &bak);
                        eprintln!("[LSM] data.json 解析失败，已保留为 {}：{}", bak.display(), e);
                    }
                    default_db()
                }
            },
            Err(e) => {
                /* [N88] 读取异常且文件存在：与解析失败同路径隔离并记录错误；缺失（首次启动）静默 */
                if p.exists() {
                    let bak = dir.join(format!("data.json.corrupt-{}", crate::runtime::now_ms()));
                    let _ = fs::rename(&p, &bak);
                    eprintln!("[LSM] data.json 解析失败，已保留为 {}：{}", bak.display(), e);
                }
                default_db()
            }
        };
        let mut db = Db { root };
        db.normalize();
        (db, notice)
    }
    pub fn save(&self, dir: &Path) {
        /* [C-06] 原子写：唯一临时名 + rename；兼容旧调用/单测，不涉及锁外写序号 */
        write_root_atomic(dir, &self.root);
    }
    pub fn normalize(&mut self) {
        /* 类型收口：null/非数组一律归 []，settings/pluginPins 非对象归 {}（与 JS normalize 一致，防畸形 data.json 触发后续 unwrap） */
        for k in ["services","terminals","profiles","workspaces","templates","lastRunning","history","alertHistory","audit","fedProfiles","syncQueue","agentProposals"] {
            if !self.root[k].is_array() { self.root[k] = json!([]); }
        }
        if !self.root["settings"].is_object() { self.root["settings"] = json!({}); }
        if !self.root["pluginPins"].is_object() { self.root["pluginPins"] = json!({}); }
        if let Some(arr) = self.root["services"].as_array_mut() {
            for v in arr.iter_mut() { normalize_service(v); }
        }
    }
}
/* 原子落盘实现：唯一临时名（pid+nanos+seq）避免并发互覆盖；失败记录日志并清理 tmp */
fn write_root_atomic(dir: &Path, root: &Value) -> bool {
    let body = match serde_json::to_string_pretty(root) {
        Ok(s) => s,
        Err(e) => { eprintln!("[tauri-db] 序列化失败: {}", e); return false; }
    };
    let stamp = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0);
    let tmp = dir.join(format!("data.json.tmp-{}-{}-{}", std::process::id(), stamp, SAVE_SEQ.fetch_add(1, Ordering::Relaxed)));
    if let Err(e) = fs::write(&tmp, &body) {
        eprintln!("[tauri-db] 写入临时文件失败: {}", e);
        let _ = fs::remove_file(&tmp);
        return false;
    }
    if let Err(e) = fs::rename(&tmp, dir.join("data.json")) {
        eprintln!("[tauri-db] 替换 data.json 失败: {}", e);
        let _ = fs::remove_file(&tmp);
        return false;
    }
    true
}
/* 锁外保存协调器：序号在 db 锁内按快照顺序分配；写盘在锁外串行执行。
   若较新快照已落盘，较旧序号直接跳过（不会用旧快照覆盖新数据）。 */
pub struct SaveQueue { next: AtomicU64, last_written: AtomicU64, write_lock: std::sync::Mutex<()> }
impl SaveQueue {
    pub const fn new() -> Self {
        SaveQueue { next: AtomicU64::new(0), last_written: AtomicU64::new(0), write_lock: std::sync::Mutex::new(()) }
    }
    pub fn next_seq(&self) -> u64 { self.next.fetch_add(1, Ordering::SeqCst) + 1 }
    pub fn persist(&self, seq: u64, dir: &Path, root: &Value) {
        let _g = match self.write_lock.lock() { Ok(g) => g, Err(p) => p.into_inner() };
        if seq <= self.last_written.load(Ordering::SeqCst) { return; }
        if !write_root_atomic(dir, root) { return; }
        self.last_written.store(seq, Ordering::SeqCst);
    }
}
/* [N85] 对齐 scripts/normalize-lib.js normalizeService 全字段归一（此前仅部分字段收口） */
pub fn normalize_service(v: &mut Value) {
    if !v.is_object() { *v = json!({}); }
    /* tags：保留原字符串，仅按 trim 后非空过滤 */
    let tags: Vec<Value> = v["tags"].as_array().map(|a| a.iter()
        .filter(|x| x.as_str().map(|s| !s.trim().is_empty()).unwrap_or(false)).cloned().collect()).unwrap_or_default();
    v["tags"] = json!(tags);
    v["openUrl"] = json!(v["openUrl"].as_str().map(|s| s.trim().to_string()).unwrap_or_default());
    /* [F-18] dependsOn 去重 + 排除自身 + 非字符串过滤（与 Node [...new Set].filter 一致：先去重后过滤） */
    let self_id = v["id"].as_str().unwrap_or("").to_string();
    let mut depends: Vec<Value> = Vec::new();
    let mut seen: Vec<String> = Vec::new();
    if let Some(arr) = v["dependsOn"].as_array() {
        for x in arr {
            let key = x.to_string();                  /* 以 JSON 表示做 SameValueZero 等价去重键 */
            if seen.contains(&key) { continue; }
            seen.push(key);
            if x.is_string() && x.as_str().unwrap_or("") != self_id { depends.push(x.clone()); }
        }
    }
    v["dependsOn"] = json!(depends);
    /* health：Object.assign(默认六键, s.health || {}) + type 白名单 + port 钳制（非法/越界归 ""） */
    let mut health = json!({"type":"none","port":"","path":"/","interval":5,"timeout":120,"pluginName":""});
    if let Some(ho) = v["health"].as_object() { for (k, val) in ho { health[k] = val.clone(); } }
    if !matches!(health["type"].as_str(), Some("none" | "http" | "tcp" | "plugin")) { health["type"] = json!("none"); }
    health["port"] = match crate::util::coerce_port(&health["port"], None) { Some(p) => json!(p), None => json!("") };
    v["health"] = health;
    let mut ar = json!({"enabled":false,"maxRetries":3,"backoffSec":5});
    if let Some(o) = v["autoRestart"].as_object() { for (k, val) in o { ar[k] = val.clone(); } }
    v["autoRestart"] = ar;
    /* env：过滤 x && x.key，映射 {key: String(x.key), value: String(x.value ?? '')} */
    let env: Vec<Value> = v["env"].as_array().map(|a| a.iter()
        .filter(|x| x.is_object() && crate::util::as_truthy(&x["key"]))
        .map(|x| json!({"key": js_string(&x["key"]), "value": js_string_nullish(&x["value"])})).collect()).unwrap_or_default();
    v["env"] = json!(env);
    /* [F-18] host 白名单（['local','wsl','ssh']，越界归 local） */
    v["host"] = match v["host"].as_str() { Some("wsl") => json!("wsl"), Some("ssh") => json!("ssh"), _ => json!("local") };
    let mut remote = json!({"sshUser":"","sshHost":"","sshPort":22,"path":""});
    if let Some(r) = v["remote"].as_object() {
        remote["sshUser"] = json!(js_string_truthy(r.get("sshUser").unwrap_or(&Value::Null)));
        remote["sshHost"] = json!(js_string_truthy(r.get("sshHost").unwrap_or(&Value::Null)));
        remote["sshPort"] = json!(crate::util::coerce_port(r.get("sshPort").unwrap_or(&Value::Null), Some(22)).unwrap_or(22));
        remote["path"] = json!(js_string_truthy(r.get("path").unwrap_or(&Value::Null)));
    }
    v["remote"] = remote;
    /* graph：x/y 均按 Number 转换有限才保留（null→0、数字字符串可转；缺失→NaN→null） */
    let g = &v["graph"];
    let graph_obj = if g.is_object() {
        let gx = g.get("x").and_then(js_number).filter(|n| n.is_finite());
        let gy = g.get("y").and_then(js_number).filter(|n| n.is_finite());
        match (gx, gy) { (Some(x), Some(y)) => json!({"x": js_num_json(x), "y": js_num_json(y)}), _ => Value::Null }
    } else { Value::Null };
    v["graph"] = graph_obj;
    /* commands：默认八键 + 服务原字段 + exec 按 JS 真值归一（c && c.exec ? c.exec : 'and'） */
    let cmds: Vec<Value> = v["commands"].as_array().map(|a| a.iter().map(|c| {
        let mut cmd = json!({"id": crate::util::uuid(), "name":"", "cmd":"", "cmdType":"generic", "terminalId":"", "enabled":true, "exec":"and"});
        if let Some(o) = c.as_object() { for (k, val) in o { cmd[k] = val.clone(); } }
        cmd["exec"] = if crate::util::as_truthy(c) && crate::util::as_truthy(&c["exec"]) { c["exec"].clone() } else { json!("and") };
        cmd
    }).collect()).unwrap_or_default();
    v["commands"] = json!(cmds);
}
/* ---------- Vault（v7 修正版：结构体自洽，方法携带 dir） ---------- */
pub struct Vault { pub key: Option<[u8; 32]>, pub data: Value, pub blob: Option<Value> }
impl Vault {
    pub fn load(_dir: &Path) -> Vault {
        let _ = _dir;
        Vault { key: None, data: json!({"secrets": {}}), blob: None }
    }
    pub fn setup(&mut self, password: &str, dir: &Path) -> Result<(), String> {
        let salt: [u8; 16] = rand16();
        let key = derive_key(password, &salt)?;
        self.key = Some(key);
        /* [N79] 对齐 Electron vault-service.setup：已解锁时重置仅换密钥，不清空已解密 secrets */
        if self.data.get("secrets").and_then(|s| s.as_object()).is_none() {
            self.data = json!({"secrets": {}});
        }
        self.persist(dir, &salt)?;
        // 回读 blob 以填充 self.blob（后续 persist_vault 回写 salt 需要）
        if let Ok(blob_str) = std::fs::read_to_string(dir.join("vault.lsm")) {
            if let Ok(blob) = serde_json::from_str::<Value>(&blob_str) {
                self.blob = Some(blob);
            }
        }
        Ok(())
    }
    pub fn unlock(&mut self, password: &str, dir: &Path) -> Result<(), String> {
        let blob: Value = std::fs::read_to_string(dir.join("vault.lsm")).ok()
            .and_then(|s| serde_json::from_str(&s).ok())
            .ok_or("vault 未初始化")?;
        let salt = base64::engine::general_purpose::STANDARD
            .decode(blob["salt"].as_str().unwrap_or("")).map_err(|e| e.to_string())?;
        let key = derive_key(password, &salt)?;
        self.unlock_with(dir, &blob, &key)?;
        Ok(())
    }
    fn unlock_with(&mut self, dir: &Path, blob: &Value, key: &[u8; 32]) -> Result<(), String> {
        use aes_gcm::{aead::{Aead, KeyInit}, Aes256Gcm, Nonce};
        use base64::Engine;
        let iv = base64::engine::general_purpose::STANDARD.decode(blob["iv"].as_str().unwrap_or("")).map_err(|e| e.to_string())?;
        let tag = base64::engine::general_purpose::STANDARD.decode(blob["tag"].as_str().unwrap_or("")).map_err(|e| e.to_string())?;
        let ct = base64::engine::general_purpose::STANDARD.decode(blob["ct"].as_str().unwrap_or("")).map_err(|e| e.to_string())?;
        let cipher = Aes256Gcm::new_from_slice(key).map_err(|e| e.to_string())?;
        let mut msg = ct.clone();
        msg.extend_from_slice(&tag);
        let pt = cipher.decrypt(Nonce::from_slice(&iv), msg.as_slice()).map_err(|_| "主密码错误".to_string())?;
        self.data = serde_json::from_slice(&pt).map_err(|e| e.to_string())?;
        self.key = Some(*key);
        self.blob = Some(blob.clone());
        let _ = dir;
        Ok(())
    }
    pub fn persist(&self, dir: &Path, salt: &[u8; 16]) -> Result<(), String> {
        use aes_gcm::{aead::{Aead, KeyInit}, Aes256Gcm, Nonce};
        use base64::Engine;
        let key = self.key.as_ref().ok_or("locked")?;
        let mut iv = [0u8; 12];
        iv.copy_from_slice(&rand16()[..12]);
        let cipher = Aes256Gcm::new_from_slice(key).map_err(|e| e.to_string())?;
        let pt = serde_json::to_vec(&self.data).map_err(|e| e.to_string())?;
        let ct = cipher.encrypt(Nonce::from_slice(&iv), pt.as_slice()).map_err(|e| e.to_string())?;
        let (body, tag) = ct.split_at(ct.len() - 16);
        let blob = json!({
            "salt": base64::engine::general_purpose::STANDARD.encode(salt),
            "iv": base64::engine::general_purpose::STANDARD.encode(iv),
            "tag": base64::engine::general_purpose::STANDARD.encode(tag),
            "ct": base64::engine::general_purpose::STANDARD.encode(body),
        });
        /* [SYS-P2-3] vault.lsm 损坏 = 全部密钥不可恢复 → tmp+rename 原子写（与 Node writeJsonAtomic 同语义） */
        let p = dir.join("vault.lsm");
        let tmp = dir.join(format!("vault.lsm.tmp-{}", crate::runtime::now_ms()));
        let body = serde_json::to_string(&blob).map_err(|e| e.to_string())?;
        std::fs::write(&tmp, body).map_err(|e| e.to_string())?;
        std::fs::rename(&tmp, &p).map_err(|e| { let _ = std::fs::remove_file(&tmp); e.to_string() })
    }
}
pub fn rand16() -> [u8; 16] {
    use rand::RngCore;
    let mut buf = [0u8; 16];
    rand::thread_rng().fill_bytes(&mut buf);
    buf
}
pub fn derive_key(password: &str, salt: &[u8]) -> Result<[u8; 32], String> {
    use scrypt::scrypt;
    let params = scrypt::Params::new(14, 8, 1, 32).map_err(|e| e.to_string())?;   // N=16384 与 Node scryptSync 默认一致
    let mut out = [0u8; 32];
    scrypt(password.as_bytes(), salt, &params, &mut out).map_err(|e| e.to_string())?;
    Ok(out)
}
pub fn aes_gcm_encrypt(key: &[u8; 32], plain: &[u8]) -> Result<(Vec<u8>, Vec<u8>, Vec<u8>), String> {
    let nv = rand16();
    let nonce: [u8; 12] = nv[..12].try_into().map_err(|_| "nonce".to_string())?;
    let cipher = Aes256Gcm::new_from_slice(key).map_err(|e| e.to_string())?;
    let ct = cipher.encrypt(Nonce::from_slice(&nonce), plain).map_err(|e| e.to_string())?;
    Ok((nonce.to_vec(), ct, vec![]))
}
/* ---------- 命令编排脚本构建（与 Node 端语义一致） ---------- */
pub fn build_script(cmds: &Value, kind: &str, keep_alive: bool) -> String {
    let items: Vec<&Value> = cmds.as_array().map(|a| a.iter()
        .filter(|c| c["cmd"].as_str().map(|s| !s.trim().is_empty()).unwrap_or(false) && c["enabled"].as_bool().unwrap_or(true))
        .collect::<Vec<&Value>>()).unwrap_or_default();
    if items.is_empty() { return String::new(); }
    fn exec(c: &Value) -> &str { c["exec"].as_str().unwrap_or("and") }
    if kind == "ps5" || kind == "ps7" {
        let mut parts: Vec<String> = Vec::new();
        let mut par: Vec<String> = Vec::new();
        let flush = |par: &mut Vec<String>, parts: &mut Vec<String>| {
            if par.is_empty() { return; }
            let file = if cfg!(windows) { "cmd" } else { "bash" };
            let flag = if cfg!(windows) { "/c" } else { "-c" };
            let vars: Vec<String> = par.iter().enumerate().map(|(i, c)| {
                format!("$lsmp{} = Start-Process -NoNewWindow -PassThru -FilePath \"{}\" -ArgumentList '{}', '{}'", i, file, flag, c.replace('\'', "''"))
            }).collect();
            let waits: Vec<String> = (0..par.len()).map(|i| format!("$lsmp{}.Id", i)).collect();
            parts.push(format!("{}; Wait-Process -Id {}", vars.join("; "), waits.join(",")));
            par.clear();
        };
        for c in &items {
            if exec(c) == "parallel" { par.push(c["cmd"].as_str().unwrap_or("").to_string()); }
            else { flush(&mut par, &mut parts); parts.push(c["cmd"].as_str().unwrap_or("").to_string()); }
        }
        flush(&mut par, &mut parts);
        let sep = if kind == "ps7" { " && " } else { "; " };
        return parts.join(sep);
    }
    let mut out = String::new();
    for (i, c) in items.iter().enumerate() {
        let piece = if exec(c) == "parallel" {
            let raw = c["cmd"].as_str().unwrap_or("");
            if kind == "cmd" { format!("start \"\" /b cmd /c \"{}\"", raw.replace('"', "\"\"")) }
            else { format!("({}) &", raw) }
        } else { c["cmd"].as_str().unwrap_or("").to_string() };
        if i == 0 { out = piece; continue; }
        let prev = exec(items[i - 1]);
        /* [R3-A-03/B-02] 与 main.js buildScript 同语义：并行块后接串行，bash 先 wait 再接（原空格把串行并入后台列表）；
           并行接并行保持并发（bash 空格，[F2-04 邻接]）；cmd 用独立 & 分隔（原空格把串行并入首块 cmd /c 参数） */
        let sep = match prev {
            "parallel" => if exec(c) == "parallel" {
                if kind == "cmd" { " & " } else { " " }
            } else if kind == "cmd" { " & " } else if exec(c) == "any" { " wait; " } else { " wait && " },
            "any" => if kind == "cmd" { " & " } else { "; " },
            _ => " && ",
        };
        out.push_str(sep); out.push_str(&piece);
    }
    if keep_alive && exec(items[items.len() - 1]) == "parallel" && kind != "cmd" { out.push_str(" wait"); }
    out
}
/* ---------- 进程树终止 ---------- */
pub fn kill_tree(pid: u32) {
    #[cfg(windows)]
    { let _ = std::process::Command::new("taskkill").args(["/pid", &pid.to_string(), "/T", "/F"])
        .creation_flags(0x08000000).status(); }
    #[cfg(not(windows))]
    { let _ = std::process::Command::new("kill").args(["-TERM", &format!("-{}", pid)]).status();
      let pid2 = pid;
      std::thread::spawn(move || {
        std::thread::sleep(std::time::Duration::from_millis(1500));
        let _ = std::process::Command::new("kill").args(["-KILL", &format!("-{}", pid2)]).status();
      }); }
}
trait Flags { fn creation_flags(&mut self, f: u32) -> &mut Self; }
#[cfg(windows)]
impl Flags for std::process::Command {
    fn creation_flags(&mut self, f: u32) -> &mut Self { use std::os::windows::process::CommandExt; CommandExt::creation_flags(self, f); self }
}
/* ---------- 极简 HTTP（探针 / WebDAV http） ---------- */
pub fn http_request(method: &str, url: &str, body: Option<&str>, auth: Option<(&str, &str)>) -> Result<(u16, String), String> {
    /* [N81] https 回退系统 curl（对齐其余 Tauri 出站；原仅支持 http:// 报错） */
    if url.starts_with("https://") {
        let mut c = std::process::Command::new("curl");
        #[cfg(windows)]
        { c.creation_flags(0x08000000); }
        c.args(["-sS", "--proto", "=https", "-m", "5", "-X", method, "-w", "\n%{http_code}"]);
        if let Some((u, p)) = auth {
            let cred = format!("{}:{}", u, p);
            c.args(["-u", &cred]);
        }
        if let Some(b) = body {
            c.args(["-H", "Content-Type: application/json", "--data-binary", b]);
        }
        c.arg(url).stdin(std::process::Stdio::null());
        let out = c.output().map_err(|e| e.to_string())?;
        if !out.status.success() {
            let err = String::from_utf8_lossy(&out.stderr).trim().chars().take(200).collect::<String>();
            return Err(if err.is_empty() { "curl 请求失败".into() } else { err });
        }
        let stdout = String::from_utf8_lossy(&out.stdout).to_string();
        let nl = stdout.rfind('\n').ok_or("bad response")?;
        let status: u16 = stdout[nl + 1..].trim().parse().map_err(|_| "HTTP 状态解析失败".to_string())?;
        return Ok((status, stdout[..nl].to_string()));
    }
    let rest = url.strip_prefix("http://").ok_or("仅支持 http/https URL")?;
    let (hostport, path) = match rest.find('/') {
        Some(i) => (&rest[..i], &rest[i..]),
        None => (rest, "/"),
    };
    let (host, port) = match hostport.rfind(':') {
        Some(i) => (&hostport[..i], hostport[i + 1..].parse::<u16>().unwrap_or(80)),
        None => (hostport, 80),
    };
    use std::io::{Read, Write};
    let mut stream = std::net::TcpStream::connect((host, port)).map_err(|e| e.to_string())?;
    stream.set_read_timeout(Some(std::time::Duration::from_secs(5))).ok();
    let mut req = format!("{} {} HTTP/1.1\r\nHost: {}\r\nConnection: close\r\n", method, path, hostport);
    if let Some((u, p)) = auth {
        let cred = base64::engine::general_purpose::STANDARD.encode(format!("{}:{}", u, p));
        req.push_str(&format!("Authorization: Basic {}\r\n", cred));
    }
    if let Some(b) = body {
        req.push_str(&format!("Content-Type: application/json\r\nContent-Length: {}\r\n", b.len()));
    }
    req.push_str("\r\n");
    stream.write_all(req.as_bytes()).map_err(|e| e.to_string())?;
    if let Some(b) = body { stream.write_all(b.as_bytes()).map_err(|e| e.to_string())?; }
    let mut resp = String::new();
    stream.read_to_string(&mut resp).map_err(|e| e.to_string())?;
    let status: u16 = resp.split_whitespace().nth(1).and_then(|s| s.parse().ok()).unwrap_or(0);
    let body = resp.split("\r\n\r\n").nth(1).unwrap_or("").to_string();
    Ok((status, body))
}
/// v6 叙事明示：按平台打开目录/文件（Windows explorer / mac open / Linux xdg-open）
pub fn open_dir_or(p: &str) -> bool {
    #[cfg(target_os = "windows")]
    let bin = "explorer";
    #[cfg(target_os = "macos")]
    let bin = "open";
    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    let bin = "xdg-open";
    std::process::Command::new(bin).arg(p).spawn().is_ok()
}
pub fn data_dir_hint() -> PathBuf { PathBuf::from(".") }
fn dir_hint() -> PathBuf { data_dir_hint() }
/* ---------- 单元测试（cargo test，CI tauri job 执行） ---------- */
/* ---------- [v8] 告警 DSL 解析（与 JS 端 parseAlertExpr 语义一致） ---------- */
#[derive(Debug, Clone, PartialEq)]
pub enum AlertNode {
    Metric { metric: String, op: String, value: f64 },
    Event(String),
    And(Box<AlertNode>, Box<AlertNode>),
    Or(Box<AlertNode>, Box<AlertNode>),
}
pub struct AlertExpr { pub root: AlertNode, pub sustain: u32, pub has_event: bool }
fn node_has_event(n: &AlertNode) -> bool {
    match n {
        AlertNode::Event(_) => true,
        AlertNode::And(l, r) | AlertNode::Or(l, r) => node_has_event(l) || node_has_event(r),
        _ => false,
    }
}
pub fn parse_alert_expr(src: &str) -> Result<AlertExpr, String> {
    struct P { b: Vec<char>, i: usize }
    impl P {
        fn ws(&mut self) { while self.i < self.b.len() && self.b[self.i].is_whitespace() { self.i += 1; } }
        fn ident(&mut self) -> Option<String> {
            self.ws();
            let s = self.i;
            while self.i < self.b.len() && (self.b[self.i].is_alphanumeric() || self.b[self.i] == '_') { self.i += 1; }
            if s == self.i { None } else { Some(self.b[s..self.i].iter().collect()) }
        }
        fn num(&mut self) -> Option<f64> {
            self.ws();
            let s = self.i;
            while self.i < self.b.len() && (self.b[self.i].is_ascii_digit() || self.b[self.i] == '.') { self.i += 1; }
            if s == self.i { None } else { self.b[s..self.i].iter().collect::<String>().parse().ok() }
        }
        fn op(&mut self) -> Option<String> {
            self.ws();
            for o in [">=", "<=", ">", "<", "="] {
                let cs: Vec<char> = o.chars().collect();
                if self.b[self.i..].starts_with(&cs) { self.i += cs.len(); return Some(o.to_string()); }
            }
            None
        }
        fn atom(&mut self) -> Option<AlertNode> {
            let name = self.ident()?;
            if name == "event" {
                self.ws();
                if self.i >= self.b.len() || self.b[self.i] != '(' { return None; }
                self.i += 1;
                let ev = self.ident()?;
                self.ws();
                if self.i >= self.b.len() || self.b[self.i] != ')' { return None; }
                self.i += 1;
                if ev != "healthTimeout" && ev != "crash" { return None; }
                return Some(AlertNode::Event(ev));
            }
            let op = self.op()?;
            let v = self.num()?;
            if !["cpu", "mem", "procs"].contains(&name.as_str()) { return None; }
            Some(AlertNode::Metric { metric: name, op, value: v })
        }
        fn and_expr(&mut self) -> Option<AlertNode> {
            let mut left = self.atom()?;
            loop {
                let save = self.i;
                match self.ident() {
                    Some(w) if w.eq_ignore_ascii_case("and") => match self.atom() {
                        Some(r) => left = AlertNode::And(Box::new(left), Box::new(r)),
                        None => return None,
                    },
                    _ => { self.i = save; return Some(left); }
                }
            }
        }
        fn or_expr(&mut self) -> Option<AlertNode> {
            let mut left = self.and_expr()?;
            loop {
                let save = self.i;
                match self.ident() {
                    Some(w) if w.eq_ignore_ascii_case("or") => match self.and_expr() {
                        Some(r) => left = AlertNode::Or(Box::new(left), Box::new(r)),
                        None => return None,
                    },
                    _ => { self.i = save; return Some(left); }
                }
            }
        }
    }
    let mut p = P { b: src.trim().chars().collect(), i: 0 };
    if p.b.is_empty() { return Err("empty".into()); }
    let root = p.or_expr().ok_or("parse")?;
    p.ws();
    let mut sustain = 30u32;
    if p.i < p.b.len() {
        let w = p.ident().ok_or("trailing")?;
        if !w.eq_ignore_ascii_case("for") { return Err("trailing".into()); }
        let n = p.num().ok_or("trailing")?;
        sustain = (n.max(5.0).min(3600.0)) as u32;
        p.ws();
        if p.i >= p.b.len() || p.b[p.i] != 's' { return Err("trailing".into()); }
        p.i += 1;
        if p.i < p.b.len() && (p.b[p.i].is_alphanumeric() || p.b[p.i] == '_') { return Err("trailing".into()); }
    }
    p.ws();
    if p.i < p.b.len() { return Err("trailing".into()); }
    Ok(AlertExpr { has_event: node_has_event(&root), sustain, root })
}
#[cfg(test)]
mod tests {
    use super::*;
    use crate::runtime::to_wsl_path;
    /* [F-18] 跨运行时归一样例（与 test/unit/normalize-lib.test.js 的 f18Sample 逐字同源）：
       Node/Rust 对同一畸形 data.json 的归一投影必须一致（health.type 白名单 / dependsOn 去重
       排除自身 / host 白名单 / commands exec 归一）。 */
    const F18_SAMPLE: &str = r#"{
      "id": "abcdef12-1111-2222-3333-444455556666",
      "name": "x", "path": "C:\\tmp\\x",
      "dependsOn": ["svcB", "svcB", "abcdef12-1111-2222-3333-444455556666", 42, null],
      "health": { "type": "grpc", "port": "", "path": "/", "interval": 5, "timeout": 120, "pluginName": "" },
      "host": "kubernetes",
      "commands": [
        { "id": "c1", "name": "", "cmd": "echo hi", "cmdType": "generic", "terminalId": "", "enabled": true, "exec": null },
        { "id": "c2", "name": "", "cmd": "echo yo", "cmdType": "generic", "terminalId": "", "enabled": true }
      ]
    }"#;
    #[test]
    fn normalize_service_matches_node_sample() {
        let mut s: Value = serde_json::from_str(F18_SAMPLE).unwrap();
        normalize_service(&mut s);
        assert_eq!(s["health"]["type"], json!("none"), "health.type 越界(grpc)→none");
        assert_eq!(s["dependsOn"], json!(["svcB"]), "去重+排除自身+非字符串过滤");
        assert_eq!(s["host"], json!("local"), "host 越界(kubernetes)→local");
        assert_eq!(s["commands"][0]["exec"], json!("and"), "exec null→and");
        assert_eq!(s["commands"][1]["exec"], json!("and"), "exec 缺省→and");
        let mut ok: Value = serde_json::from_str(r#"{"id":"s1","health":{"type":"tcp"},"dependsOn":["a","b"],"host":"wsl","commands":[{"cmd":"x","exec":"parallel"}]}"#).unwrap();
        normalize_service(&mut ok);
        assert_eq!(ok["health"]["type"], json!("tcp"), "合法 type 不回退");
        assert_eq!(ok["dependsOn"], json!(["a", "b"]), "合法 dependsOn 不回退");
        assert_eq!(ok["host"], json!("wsl"), "合法 host 不回退");
        assert_eq!(ok["commands"][0]["exec"], json!("parallel"), "合法 exec 不回退");
    }
    #[test]
    fn script_seq() {
        let cmds = json!([{ "cmd": "a", "enabled": true, "exec": "and" },
                           { "cmd": "b", "enabled": true, "exec": "any" },
                           { "cmd": "c", "enabled": true, "exec": "parallel" }]);
        assert_eq!(build_script(&cmds, "bash", true), "a && b; (c) & wait");
    }
    #[test]
    fn script_and() {
        let cmds = json!([{ "cmd": "a", "enabled": true, "exec": "and" },
                           { "cmd": "b", "enabled": true, "exec": "and" }]);
        assert_eq!(build_script(&cmds, "bash", false), "a && b");
    }
    #[test]
    fn script_par_then_serial() {   /* [R3-A-03/B-02] 并行后接串行：bash wait 后 &&；cmd 独立 start 块 & 分隔；
                                       [F2-04 邻接] 并行接并行保持并发（bash 空格） */
        let mix = json!([{ "cmd": "a", "enabled": true, "exec": "and" },
                          { "cmd": "b", "enabled": true, "exec": "parallel" },
                          { "cmd": "c", "enabled": true, "exec": "and" }]);
        assert_eq!(build_script(&mix, "bash", false), "a && (b) & wait && c");
        let par = json!([{ "cmd": "a", "enabled": true, "exec": "parallel" },
                          { "cmd": "b", "enabled": true, "exec": "parallel" },
                          { "cmd": "c", "enabled": true, "exec": "and" }]);
        assert_eq!(build_script(&par, "cmd", false), "start \"\" /b cmd /c \"a\" & start \"\" /b cmd /c \"b\" & c");
        assert_eq!(build_script(&par, "bash", false), "(a) & (b) & wait && c");
        let pp = json!([{ "cmd": "a", "enabled": true, "exec": "parallel" },
                         { "cmd": "b", "enabled": true, "exec": "parallel" }]);
        assert_eq!(build_script(&pp, "bash", true), "(a) & (b) & wait");
    }
    #[test]
    fn wsl_path() { assert_eq!(to_wsl_path("C:\\a\\b"), "/mnt/c/a/b"); }
    #[test]
    fn vault_roundtrip() {
        let dir = std::env::temp_dir().join(format!("lsm-test-{}", std::process::id()));
        let _ = std::fs::create_dir_all(&dir);
        let mut v = Vault::load(&dir);
        v.setup("pw", &dir).unwrap();
        v.data["secrets"]["K"] = json!("V");
        // setup 已 persist（内含正确 salt）；回读 salt 用于再 persist
        let blob_str = std::fs::read_to_string(dir.join("vault.lsm")).unwrap();
        let blob: Value = serde_json::from_str(&blob_str).unwrap();
        let salt_b64 = blob["salt"].as_str().unwrap();
        let salt_bytes = base64::engine::general_purpose::STANDARD.decode(salt_b64).unwrap();
        let mut salt_arr = [0u8; 16];
        salt_arr.copy_from_slice(&salt_bytes);
        v.persist(&dir, &salt_arr).unwrap();
        let mut v2 = Vault::load(&dir);
        assert!(v2.unlock("pw", &dir).is_ok());
        assert_eq!(v2.data["secrets"]["K"].as_str(), Some("V"));
        assert!(v2.unlock("wrong", &dir).is_err());
        let _ = std::fs::remove_dir_all(&dir);
    }
    #[test]
    fn alert_dsl_basic() {
        let e = parse_alert_expr("cpu > 80 for 30s").unwrap();
        assert_eq!(e.sustain, 30);
        assert!(!e.has_event);
    }
    #[test]
    fn alert_dsl_and() {
        let e = parse_alert_expr("mem>512 and cpu>90 for 60s").unwrap();
        assert_eq!(e.sustain, 60);
        assert!(matches!(e.root, AlertNode::And(_, _)));
    }
    #[test]
    fn alert_dsl_event() {
        let e = parse_alert_expr("event(crash) or event(healthTimeout)").unwrap();
        assert!(e.has_event);
    }
    #[test]
    fn alert_dsl_invalid() {
        assert!(parse_alert_expr("foo > 1").is_err());
        assert!(parse_alert_expr("cpu > 80 and").is_err());
        assert!(parse_alert_expr("").is_err());
        assert!(parse_alert_expr("cpu > 80 trailing").is_err());
    }
    #[test]
    fn db_save_atomic_roundtrip() {
        let dir = std::env::temp_dir().join(format!("lsm-db-{}-{}", std::process::id(), crate::runtime::now_ms()));
        let _ = std::fs::create_dir_all(&dir);
        let mut db = Db::load(&dir);
        db.root["services"] = json!([{"id": "abcdef12", "name": "x", "path": "/tmp"}]);
        db.save(&dir);
        let leftover = |d: &Path| std::fs::read_dir(d).unwrap().filter_map(|e| e.ok())
            .filter(|e| e.file_name().to_string_lossy().starts_with("data.json.tmp")).count();
        assert_eq!(leftover(&dir), 0, "保存后不得残留 tmp");
        assert_eq!(Db::load(&dir).root["services"][0]["name"], json!("x"));
        /* 覆盖已存在的 data.json 再次保存（Windows rename 替换语义） */
        db.root["services"][0]["name"] = json!("y");
        db.save(&dir);
        assert_eq!(Db::load(&dir).root["services"][0]["name"], json!("y"));
        assert_eq!(leftover(&dir), 0, "再次保存后不得残留 tmp");
        /* 目标目录不存在：只记录错误，不 panic、不残留 */
        db.save(&dir.join("missing-subdir"));
        let _ = std::fs::remove_dir_all(&dir);
    }
    #[test]
    fn save_queue_skips_stale_snapshot() {
        let dir = std::env::temp_dir().join(format!("lsm-queue-{}-{}", std::process::id(), crate::runtime::now_ms()));
        let _ = std::fs::create_dir_all(&dir);
        let q = SaveQueue::new();
        let s1 = q.next_seq();
        let s2 = q.next_seq();
        let old = json!({"services": [{"id": "abcdef12", "name": "old", "path": "/tmp"}]});
        let new = json!({"services": [{"id": "abcdef12", "name": "new", "path": "/tmp"}]});
        q.persist(s2, &dir, &new);
        q.persist(s1, &dir, &old);                    /* 旧序号后到：必须跳过，不覆盖 new */
        assert_eq!(Db::load(&dir).root["services"][0]["name"], json!("new"));
        let s3 = q.next_seq();
        let newest = json!({"services": [{"id": "abcdef12", "name": "newest", "path": "/tmp"}]});
        q.persist(s3, &dir, &newest);
        assert_eq!(Db::load(&dir).root["services"][0]["name"], json!("newest"));
        q.persist(s3, &dir, &old);                    /* 重复序号同样跳过 */
        assert_eq!(Db::load(&dir).root["services"][0]["name"], json!("newest"));
        let _ = std::fs::remove_dir_all(&dir);
    }
    #[test]
    fn normalize_coerces_wrong_types_and_arr_helpers() {
        let mut db = Db { root: json!({"services":"bad","terminals":{},"settings":[],"pluginPins":null}) };
        db.normalize();
        assert!(db.root["services"].is_array());
        assert!(db.root["terminals"].is_array());
        assert!(db.root["settings"].is_object());
        assert!(db.root["pluginPins"].is_object());
        assert_eq!(arr_of(&db.root, "services").len(), 0);
        arr_mut_of(&mut db.root, "services").push(json!({"id": "x"}));
        assert_eq!(arr_of(&db.root, "services").len(), 1);
    }
    #[test]
    fn lock_rec_recovers_from_poison() {
        let m = std::sync::Arc::new(std::sync::Mutex::new(7));
        let m2 = m.clone();
        let _ = std::thread::spawn(move || {
            let _g = m2.lock().unwrap_or_else(|p| p.into_inner());
            panic!("poison");
        }).join();
        assert!(m.is_poisoned());
        assert_eq!(*m.lock_rec(), 7);
    }
    /* [N85] 对齐 Electron main-bootstrap.initStorage：默认设置注入/嵌套合并/字段归一/告警/pluginPins/端口 */
    #[test]
    fn load_normalizes_like_electron_init_storage() {
        let dir = std::env::temp_dir().join(format!("lsm-n85-load-{}-{}", std::process::id(), crate::runtime::now_ms()));
        let _ = std::fs::create_dir_all(&dir);
        let raw = json!({
            "version": 8,
            "services": [{
                "id": "abcdef12", "name": "x", "path": "/tmp",
                "tags": ["a", "  ", 1, "b"],
                "openUrl": "  http://open  ",
                "health": {"type": "bogus", "port": "3000"},
                "autoRestart": {"enabled": true},
                "env": [{"key": "K", "value": 1}, {"value": "no"}],
                "host": "bad",
                "remote": {"sshUser": "u", "sshPort": "2222"},
                "graph": {"x": "1", "y": 2.5},
                "commands": [{"cmd": "x"}, {"cmd": "y", "exec": "parallel", "id": "c1"}]
            }, null],
            "settings": {
                "theme": "light",
                "hotkeys": {"startAll": {"enabled": false, "accel": "Ctrl+1"}},
                "sync": {"url": "http://s"},
                "notify": {"webhook": {"url": "https://hook"}, "events": {"crash": false}, "ntfy": {"topic": "t"}},
                "market": {"mirrors": "https://a.com/, https://b.com,http://u:p@c.com", "watch": 1},
                "federation": {"manual": [{"url": "https://x", "token": "t"}, {"url": "bad"}]},
                "ssrf": {"allowPrivate": 1},
                "card": {"size": "l", "showNote": false},
                "metrics": {"port": "3000"}, "lan": {"port": "99999"}, "api": {"port": null},
                "alerts": [{"expr": "cpu > 80", "name": "cpu"}],
                "observability": {"otlp": {"url": "http://o"}}
            },
            "terminals": "bad", "profiles": "bad", "workspaces": "bad",
            "templates": [{"name": "t1"}, {"name": ""}, null, {"title": "x"}],
            "history": [1, 2, 3],
            "pluginPins": {"p": "abc", "q": {"hash": "h", "pub": "k"}},
            "alertHistory": [{"id": 1}], "audit": [{"action": "a"}],
            "fedProfiles": [{"name": "fp"}], "syncQueue": [{"a": 1}],
            "agentProposals": [{"id": "p"}], "lastRunning": ["abcdef12"]
        });
        std::fs::write(dir.join("data.json"), raw.to_string()).unwrap();
        let db = Db::load(&dir);
        let r = &db.root;
        assert_eq!(r["version"], json!(9));
        assert_eq!(r["terminals"], json!([]));
        assert_eq!(r["profiles"], json!([]));
        assert_eq!(r["workspaces"], json!([]));
        assert_eq!(r["templates"], json!([{"name": "t1"}]));
        assert_eq!(r["history"], json!([1, 2, 3]));
        assert_eq!(r["alertHistory"], json!([{"id": 1}]));
        assert_eq!(r["audit"], json!([{"action": "a"}]));
        assert_eq!(r["fedProfiles"][0]["name"], json!("fp"));
        assert!(r["fedProfiles"][0]["id"].as_str().map(|s| !s.is_empty()).unwrap_or(false));
        assert_eq!(r["syncQueue"], json!([{"a": 1}]));
        assert_eq!(r["agentProposals"], json!([{"id": "p"}]));
        assert_eq!(r["lastRunning"], json!(["abcdef12"]));
        assert_eq!(r["pluginPins"]["p"], json!({"hash": "abc", "pub": null}));
        assert_eq!(r["pluginPins"]["q"], json!({"hash": "h", "pub": "k"}));
        let s = &r["settings"];
        assert_eq!(s["theme"], json!("light"));
        assert_eq!(s["launchMode"], json!("embedded"));
        assert_eq!(s["stopEmbeddedOnQuit"], json!(true));
        assert_eq!(s["hotkeys"]["toggleWindow"], json!({"enabled": true, "accel": "Ctrl+Alt+M"}));
        assert_eq!(s["hotkeys"]["startAll"], json!({"enabled": false, "accel": "Ctrl+1"}));
        assert_eq!(s["sync"], json!({"url": "http://s", "username": "", "password": ""}));
        assert_eq!(s["notify"]["webhook"], json!({"url": "https://hook", "provider": "generic"}));
        assert_eq!(s["notify"]["events"], json!({"crash": false, "ready": false, "healthTimeout": true, "autoRestart": true}));
        assert_eq!(s["notify"]["ntfy"], json!({"topic": "t"}), "顶层 Object.assign 语义：ntfy 整体替换");
        assert_eq!(s["notify"]["templates"], json!({}));
        assert_eq!(s["observability"], json!({"otlp": {"url": "http://o"}}), "observability 不做嵌套默认合并");
        assert_eq!(s["market"]["mirrors"], json!(["https://a.com", "https://b.com"]));
        assert_eq!(s["market"]["watch"], json!(true));
        assert_eq!(s["federation"]["manual"], json!([{"url": "https://x", "token": "t", "name": ""}]));
        assert_eq!(s["federation"]["guard"], json!(true));
        assert_eq!(s["ssrf"]["allowPrivate"], json!(true));
        assert_eq!(s["card"], json!({"showNote": false, "showTags": true, "showCmds": true, "showMetrics": true, "showPath": true, "size": "l"}));
        assert_eq!(s["metrics"]["port"], json!(3000));
        assert_eq!(s["metrics"]["bind"], json!("127.0.0.1"));
        assert_eq!(s["lan"]["port"], json!(9928));
        assert_eq!(s["api"]["port"], json!(9929));
        assert_eq!(s["alerts"][0]["expr"], json!("cpu > 80"));
        assert_eq!(s["alerts"][0]["enabled"], json!(true));
        assert_eq!(s["alerts"][0]["parseError"], Value::Null);
        assert_eq!(s["alerts"][0]["actions"], json!({"notify": false, "restart": false}));
        let svc = &r["services"][0];
        assert_eq!(svc["tags"], json!(["a", "b"]));
        assert_eq!(svc["openUrl"], json!("http://open"));
        assert_eq!(svc["health"], json!({"type": "none", "port": 3000, "path": "/", "interval": 5, "timeout": 120, "pluginName": ""}));
        assert_eq!(svc["autoRestart"], json!({"enabled": true, "maxRetries": 3, "backoffSec": 5}));
        assert_eq!(svc["env"], json!([{"key": "K", "value": "1"}]));
        assert_eq!(svc["host"], json!("local"));
        assert_eq!(svc["remote"], json!({"sshUser": "u", "sshHost": "", "sshPort": 2222, "path": ""}));
        assert_eq!(svc["graph"], json!({"x": 1, "y": 2.5}));
        assert_eq!(svc["commands"][0]["cmd"], json!("x"));
        assert_eq!(svc["commands"][0]["exec"], json!("and"));
        assert_eq!(svc["commands"][0]["cmdType"], json!("generic"));
        assert_eq!(svc["commands"][0]["enabled"], json!(true));
        assert!(svc["commands"][0]["id"].as_str().map(|x| !x.is_empty()).unwrap_or(false));
        assert_eq!(svc["commands"][1]["id"], json!("c1"));
        assert_eq!(svc["commands"][1]["exec"], json!("parallel"));
        let svc2 = &r["services"][1];
        assert_eq!(svc2["tags"], json!([]));
        assert_eq!(svc2["health"]["type"], json!("none"));
        assert_eq!(svc2["host"], json!("local"));
        assert_eq!(svc2["remote"], json!({"sshUser": "", "sshHost": "", "sshPort": 22, "path": ""}));
        assert_eq!(svc2["graph"], Value::Null);
        assert_eq!(svc2["commands"], json!([]));
        let _ = std::fs::remove_dir_all(&dir);
    }
    #[test]
    fn load_version_gate_and_corrupt_isolation() {
        let dir = std::env::temp_dir().join(format!("lsm-n85-gate-{}-{}", std::process::id(), crate::runtime::now_ms()));
        let _ = std::fs::create_dir_all(&dir);
        /* 缺失 → makeDefaultDb 同形（settings 为空对象，不注入默认值；下次保存/设置页按默认读取） */
        let db = Db::load(&dir);
        assert_eq!(db.root, default_db());
        assert_eq!(db.root["version"], json!(9));
        assert_eq!(db.root["settings"], json!({}));
        let has = |prefix: &str| std::fs::read_dir(&dir).unwrap().flatten().any(|e| e.file_name().to_string_lossy().starts_with(prefix));
        /* 版本过高（数值/数字字符串）→ 备份 .future-* 并以空库启动 */
        std::fs::write(dir.join("data.json"), json!({"version": 10, "services": [{"id": "x"}]}).to_string()).unwrap();
        let db = Db::load(&dir);
        assert_eq!(db.root, default_db());
        assert!(!dir.join("data.json").exists());
        assert!(has("data.json.future-"), "版本过高应保留 .future- 备份");
        std::fs::write(dir.join("data.json"), json!({"version": "10"}).to_string()).unwrap();
        assert_eq!(Db::load(&dir).root, default_db());
        /* 损坏 JSON → .corrupt-* 备份并以空库启动 */
        std::fs::write(dir.join("data.json"), "{bad").unwrap();
        let db = Db::load(&dir);
        assert_eq!(db.root, default_db());
        assert!(has("data.json.corrupt-"), "损坏文件应保留 .corrupt- 备份");
        let _ = std::fs::remove_dir_all(&dir);
    }
    #[test]
    fn load_notice_carries_version_and_backup_for_gui_alert() {
        let dir = std::env::temp_dir().join(format!("lsm-n88-notice-{}-{}", std::process::id(), crate::runtime::now_ms()));
        let _ = std::fs::create_dir_all(&dir);
        /* 正常版本：无告警 */
        std::fs::write(dir.join("data.json"), json!({"version": 9}).to_string()).unwrap();
        assert!(Db::load_with_notice(&dir).1.is_none());
        /* 版本过高：返回 GUI 告警所需标题/文案/备份文件名（对齐 Electron showErrorBox 文案） */
        std::fs::write(dir.join("data.json"), json!({"version": 12}).to_string()).unwrap();
        let (db, notice) = Db::load_with_notice(&dir);
        assert_eq!(db.root, default_db());
        let n = notice.expect("版本过高应返回 StartupNotice");
        assert_eq!(n.title(), "数据版本过高");
        match &n {
            StartupNotice::VersionTooHigh { version, backup } => {
                assert_eq!(version, "12");
                assert!(backup.starts_with("data.json.future-"), "备份名应为 .future- 文件名: {}", backup);
                assert!(dir.join(backup).exists());
                assert_eq!(n.message(), format!("数据文件版本（v12）高于当前应用（v{}），已备份为 {}，请升级应用。", DATA_VERSION, backup));
            }
        }
        /* 数字字符串同样触发并保留原样展示 */
        std::fs::write(dir.join("data.json"), json!({"version": "10"}).to_string()).unwrap();
        let (_, n2) = Db::load_with_notice(&dir);
        match n2.expect("数字字符串版本过高") {
            StartupNotice::VersionTooHigh { version, .. } => assert_eq!(version, "10"),
        }
        /* 损坏 JSON 只留备份、不弹版本告警 */
        std::fs::write(dir.join("data.json"), "{bad").unwrap();
        assert!(Db::load_with_notice(&dir).1.is_none());
        let _ = std::fs::remove_dir_all(&dir);
    }
    #[test]
    fn load_truncates_history_and_queues_like_electron() {
        let dir = std::env::temp_dir().join(format!("lsm-n85-slice-{}-{}", std::process::id(), crate::runtime::now_ms()));
        let _ = std::fs::create_dir_all(&dir);
        let hist: Vec<Value> = (0..510).map(|i| json!(i)).collect();
        let alerts: Vec<Value> = (0..510).map(|i| json!({"i": i})).collect();
        let audit: Vec<Value> = (0..1010).map(|i| json!({"i": i})).collect();
        let props: Vec<u32> = (0..25).collect();
        let raw = json!({"version": 9, "history": hist, "alertHistory": alerts, "audit": audit,
            "syncQueue": [1, 2, 3, 4, 5, 6], "agentProposals": props});
        std::fs::write(dir.join("data.json"), raw.to_string()).unwrap();
        let db = Db::load(&dir);
        assert_eq!(db.root["history"].as_array().unwrap().len(), 500);
        assert_eq!(db.root["history"][0], json!(10));
        assert_eq!(db.root["history"][499], json!(509));
        assert_eq!(db.root["alertHistory"].as_array().unwrap().len(), 500);
        assert_eq!(db.root["alertHistory"][0], json!({"i": 0}));
        assert_eq!(db.root["alertHistory"][499], json!({"i": 499}));
        assert_eq!(db.root["audit"].as_array().unwrap().len(), 1000);
        assert_eq!(db.root["audit"][0], json!({"i": 0}));
        assert_eq!(db.root["syncQueue"], json!([1, 2, 3, 4]));
        assert_eq!(db.root["agentProposals"].as_array().unwrap().len(), 20);
        let _ = std::fs::remove_dir_all(&dir);
    }
    #[test]
    fn migrate_legacy_user_data_copies_once_like_electron() {
        let root = std::env::temp_dir().join(format!("lsm-n85-mig-{}-{}", std::process::id(), crate::runtime::now_ms()));
        let legacy = root.join("local-service-manager");
        std::fs::create_dir_all(legacy.join("logs")).unwrap();
        std::fs::create_dir_all(legacy.join("plugins").join("demo")).unwrap();
        std::fs::write(legacy.join("data.json"), "{\"version\":9}").unwrap();
        std::fs::write(legacy.join("vault.lsm"), "vault").unwrap();
        std::fs::write(legacy.join("logs").join("a.log"), "log").unwrap();
        std::fs::write(legacy.join("plugins").join("demo").join("x.js"), "js").unwrap();
        std::fs::write(legacy.join("cred-state.json.bak"), "skip").unwrap();
        let cur = root.join("com.lsm.app");
        assert!(migrate_legacy_user_data(&cur, &root));
        assert_eq!(std::fs::read_to_string(cur.join("data.json")).unwrap(), "{\"version\":9}");
        assert_eq!(std::fs::read_to_string(cur.join("vault.lsm")).unwrap(), "vault");
        assert_eq!(std::fs::read_to_string(cur.join("logs").join("a.log")).unwrap(), "log");
        assert_eq!(std::fs::read_to_string(cur.join("plugins").join("demo").join("x.js")).unwrap(), "js");
        assert!(!cur.join("cred-state.json.bak").exists());
        std::fs::write(cur.join("data.json"), "changed").unwrap();
        assert!(!migrate_legacy_user_data(&cur, &root), "已有 data.json 时不覆盖");
        assert_eq!(std::fs::read_to_string(cur.join("data.json")).unwrap(), "changed");
        /* 仅旧 "Local Service Manager" 目录存在时亦可迁移 */
        let root2 = root.join("alt");
        std::fs::create_dir_all(root2.join("Local Service Manager")).unwrap();
        std::fs::write(root2.join("Local Service Manager").join("data.json"), "{}").unwrap();
        let cur2 = root2.join("com.lsm.app");
        assert!(migrate_legacy_user_data(&cur2, &root2));
        assert!(cur2.join("data.json").exists());
        /* [N88] 迁移失败（目标路径不可建目录）→ 记日志并返回 false，不 panic、不阻断启动 */
        let blocked = root.join("cur-is-file");
        std::fs::write(&blocked, "keep").unwrap();
        assert!(!migrate_legacy_user_data(&blocked, &root));
        assert_eq!(std::fs::read_to_string(&blocked).unwrap(), "keep");
        let _ = std::fs::remove_dir_all(&root);
    }
}
