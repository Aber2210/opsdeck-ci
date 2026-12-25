/* N76：Tauri 并行轨剩余项补齐的共享工具层（与 Electron 端 util-lib/normalize-lib 语义对齐）。
   仅使用既有依赖（serde_json/base64/sha2/std），不新增 npm/cargo 依赖。 */
use crate::core::MutexExt;
use crate::AppState;
use base64::Engine;
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use tauri::{AppHandle, Emitter, Manager};

pub const BAD_KEYS: [&str; 3] = ["__proto__", "constructor", "prototype"];

pub fn now_ms() -> i64 { crate::runtime::now_ms() }
pub fn uuid() -> String { uuid::Uuid::new_v4().to_string() }

pub fn data_dir(app: &AppHandle) -> PathBuf {
    app.state::<std::sync::Mutex<PathBuf>>().lock_rec().clone()
}
pub fn logs_dir(app: &AppHandle) -> PathBuf { data_dir(app).join("logs") }
pub fn analysis_dir(app: &AppHandle) -> PathBuf { data_dir(app).join("analysis") }
pub fn plugins_dir(app: &AppHandle) -> PathBuf { data_dir(app).join("plugins") }
pub fn market_cache_dir(app: &AppHandle) -> PathBuf { data_dir(app).join("market-cache") }
pub fn git_dir(app: &AppHandle) -> PathBuf { data_dir(app).join("git-config") }

pub fn truncate_chars(s: &str, max: usize) -> String {
    s.chars().take(max).collect()
}
pub fn sanitize_value(v: &Value) -> Value { sanitize_depth(v, 0) }
fn sanitize_depth(v: &Value, depth: usize) -> Value {
    if depth > 8 { return Value::Null; }
    match v {
        Value::Array(a) => Value::Array(a.iter().filter(|x| !x.is_null() || !matches!(x, Value::Null)).map(|x| sanitize_depth(x, depth + 1)).collect()),
        Value::Object(o) => {
            let mut m = Map::new();
            for (k, val) in o {
                if BAD_KEYS.contains(&k.as_str()) { continue; }
                m.insert(k.clone(), sanitize_depth(val, depth + 1));
            }
            Value::Object(m)
        }
        Value::String(s) => Value::String(truncate_chars(s, 200000)),
        other => other.clone(),
    }
}
pub fn normalize_profile(p: &Value) -> Value {
    let id = p["id"].as_str().filter(|s| crate::commands::is_valid_service_id(s)).map(String::from).unwrap_or_else(uuid);
    let name = p["name"].as_str().unwrap_or("").trim().to_string();
    let service_ids: Vec<Value> = p["serviceIds"].as_array().map(|a| a.iter().filter_map(|x| x.as_str().map(|s| json!(s))).collect()).unwrap_or_default();
    json!({"id": id, "name": name, "serviceIds": service_ids})
}
pub fn normalize_fed_profile(p: &Value) -> Value {
    let id = p["id"].as_str().filter(|s| !s.is_empty()).map(String::from).unwrap_or_else(uuid);
    let name = p["name"].as_str().unwrap_or("").trim().to_string();
    let placement: Vec<Value> = p["placement"].as_array().map(|a| a.iter().filter_map(|x| {
        let sid = x["serviceId"].as_str()?;
        let node = x["node"].as_str()?;
        if sid.is_empty() { return None; }
        Some(json!({"serviceId": sid, "node": node}))
    }).collect()).unwrap_or_default();
    json!({"id": id, "name": name, "placement": placement})
}
/* ---------- [N80] 与 Electron util-lib/normalize-lib 对齐的纯函数 ---------- */
/* [F-02] 渲染层掩码单源（与 scripts/util-lib.js SECRET_MASK 同值） */
pub const SECRET_MASK: &str = "••••••••";
fn string_of(v: &Value) -> String {
    match v {
        Value::Null => String::new(),
        Value::String(s) => s.clone(),
        Value::Number(n) => n.to_string(),
        Value::Bool(b) => b.to_string(),
        _ => String::new(),
    }
}
pub fn normalize_fed_manual(v: &Value) -> Value {
    let arr: Vec<Value> = v.as_array().cloned().unwrap_or_default().into_iter().filter_map(|m| {
        if !m.is_object() { return None; }
        let url = string_of(&m["url"]);
        if !(url.starts_with("http://") || url.starts_with("https://")) { return None; }
        Some(json!({"url": url, "token": string_of(&m["token"]), "name": string_of(&m["name"])}))
    }).collect();
    Value::Array(arr)
}
/* [N63] 市场镜像源归一：数组或空白/逗号分隔文本；仅 http(s)、去尾斜杠、无凭据、去重、最多 10 个 */
pub fn normalize_market_mirrors(v: &Value) -> Vec<Value> {
    let raw: Vec<String> = match v {
        Value::Array(a) => a.iter().map(|x| match x { Value::String(s) => s.clone(), Value::Null => String::new(), other => other.to_string() }).collect(),
        Value::String(s) => s.split(|c: char| c.is_whitespace() || c == ',' || c == '，').map(String::from).collect(),
        _ => Vec::new(),
    };
    let mut out: Vec<String> = Vec::new();
    for x in raw {
        let s = x.trim().trim_end_matches('/').to_string();
        let lower = s.to_ascii_lowercase();
        if !(lower.starts_with("http://") || lower.starts_with("https://")) { continue; }
        if s.chars().any(|c| c.is_whitespace()) { continue; }
        let rest = match s.split_once("://") { Some((_, r)) => r, None => continue };
        let authority = rest.split('/').next().unwrap_or("");
        if let Some((userinfo, _)) = authority.rsplit_once('@') {
            if !userinfo.is_empty() { continue; }       /* 含凭据拒绝 */
        }
        let host = authority.rsplit_once('@').map(|(_, h)| h).unwrap_or(authority);
        if host.is_empty() { continue; }
        if out.iter().any(|o| o == &s) { continue; }
        out.push(s);
        if out.len() >= 10 { break; }
    }
    out.into_iter().map(|s| json!(s)).collect()
}
pub fn normalize_card(c: &Value) -> Value {
    let size = match c["size"].as_str() { Some("s") => "s", Some("l") => "l", _ => "m" };
    json!({
        "showNote": c["showNote"] != json!(false), "showTags": c["showTags"] != json!(false),
        "showCmds": c["showCmds"] != json!(false), "showMetrics": c["showMetrics"] != json!(false),
        "showPath": c["showPath"] != json!(false), "size": size,
    })
}
/* 与 normalize-lib DEFAULT_HOTKEYS + Object.assign 浅合并语义一致 */
pub fn with_default_hotkeys(patch_hotkeys: &Value) -> Value {
    let mut out = json!({
        "toggleWindow": {"enabled": true, "accel": "Ctrl+Alt+M"},
        "startAll": {"enabled": true, "accel": "Ctrl+Alt+A"},
        "stopAll": {"enabled": false, "accel": "Ctrl+Alt+S"}
    });
    if let Some(o) = patch_hotkeys.as_object() {
        for (k, v) in o {
            if BAD_KEYS.contains(&k.as_str()) { continue; }
            out[k.as_str()] = v.clone();
        }
    }
    out
}
/* [S-11] 回传掩码守卫：SECRET_PATHS 值为 SECRET_MASK 的键从 patch 删除；federation.manual[].token 掩码回填旧值 */
pub fn scrub_secret_mask(patch: &mut Value, prev_settings: &Value) {
    for p in SECRET_PATHS {
        let last = p[p.len() - 1];
        let mut cur: Option<&mut Value> = Some(patch);
        for k in &p[..p.len() - 1] {
            cur = match cur { Some(v) => v.get_mut(*k), None => None };
            if cur.is_none() { break; }
        }
        if let Some(parent) = cur {
            let is_mask = parent.get(last).and_then(|v| v.as_str()) == Some(SECRET_MASK);
            if is_mask {
                if let Some(o) = parent.as_object_mut() { o.remove(last); }
            }
        }
    }
    let prev_manual: Vec<Value> = prev_settings.pointer("/federation/manual").and_then(|m| m.as_array()).cloned().unwrap_or_default();
    if let Some(arr) = patch.pointer_mut("/federation/manual").and_then(|m| m.as_array_mut()) {
        for m in arr.iter_mut() {
            if m.get("token").and_then(|v| v.as_str()) == Some(SECRET_MASK) {
                let url = m.get("url").and_then(|v| v.as_str()).unwrap_or("").to_string();
                let prev_tok = prev_manual.iter().find(|x| x["url"].as_str() == Some(url.as_str()))
                    .map(|x| x["token"].clone()).unwrap_or_else(|| json!(""));
                if let Some(o) = m.as_object_mut() { o.insert("token".into(), prev_tok); }
            }
        }
    }
}
/* [v7] 出站脱敏（与 scripts/util-lib.js redactText 同目标：Bearer/github/sk-/URL 凭据/长 hex/PEM） */
fn is_token_char(c: char) -> bool { c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.' | '~' | '+' | '/' | '=') }
fn is_hex(c: char) -> bool { c.is_ascii_hexdigit() }
pub fn redact_text(s: &str) -> String {
    /* 1) URL 凭据 password@ → [REDACTED]@ */
    let mut out = String::with_capacity(s.len());
    let chars: Vec<char> = s.chars().collect();
    let mut i = 0usize;
    while i < chars.len() {
        if i + 3 < chars.len() && chars[i] == ':' && chars[i + 1] == '/' && chars[i + 2] == '/' {
            out.push_str("://");
            i += 3;
            /* 扫描 authority 至 '/' 或空白，寻找 user:pass@ */
            let start = i;
            while i < chars.len() && !chars[i].is_whitespace() && chars[i] != '/' && chars[i] != '@' { i += 1; }
            if i < chars.len() && chars[i] == '@' {
                let userinfo: String = chars[start..i].iter().collect();
                if let Some((user, _pass)) = userinfo.split_once(':') {
                    out.push_str(user);
                    out.push_str(":[REDACTED]@");
                    i += 1;
                    continue;
                }
                out.push_str(&userinfo);
            } else {
                out.extend(chars[start..i].iter());
            }
            continue;
        }
        out.push(chars[i]);
        i += 1;
    }
    let s = out;
    /* 2) Bearer token */
    let mut out = String::with_capacity(s.len());
    let lower = s.to_ascii_lowercase();
    let mut i = 0usize;
    while i < s.len() {
        if lower[i..].starts_with("bearer ") {
            out.push_str(&s[i..i + 7]);
            let mut j = i + 7;
            while j < s.len() {
                let c = s[j..].chars().next().unwrap();
                if is_token_char(c) { j += c.len_utf8(); } else { break; }
            }
            let tok = &s[i + 7..j];
            if tok.len() >= 8 { out.push_str("[REDACTED]"); } else { out.push_str(tok); }
            i = j;
        } else {
            let c = s[i..].chars().next().unwrap();
            out.push(c);
            i += c.len_utf8();
        }
    }
    /* 3) 前缀令牌 / 长 hex（逐段扫描重建） */
    let s = out;
    redact_prefix_tokens(&s)
}
fn redact_prefix_tokens(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut i = 0usize;
    while i < s.len() {
        let rest = &s[i..];
        let mut hit: Option<(&str, usize)> = None;
        for pref in ["github_pat_", "ghp_", "gho_", "ghu_", "ghs_", "ghr_"] {
            if rest.starts_with(pref) {
                let mut j = i + pref.len();
                while j < s.len() {
                    let c = s[j..].chars().next().unwrap();
                    if c.is_ascii_alphanumeric() || c == '_' { j += c.len_utf8(); } else { break; }
                }
                if j - i >= pref.len() + 16 { hit = Some(("[REDACTED:github]", j)); }
                break;
            }
        }
        if hit.is_none() && rest.starts_with("sk-") {
            let mut j = i + 3;
            while j < s.len() {
                let c = s[j..].chars().next().unwrap();
                if c.is_ascii_alphanumeric() { j += c.len_utf8(); } else { break; }
            }
            if j - i >= 3 + 16 { hit = Some(("[REDACTED:sk]", j)); }
        }
        if hit.is_none() {
            let mut j = i;
            while j < s.len() {
                let c = s[j..].chars().next().unwrap();
                if is_hex(c) { j += c.len_utf8(); } else { break; }
            }
            if j - i >= 32 { hit = Some(("[REDACTED:hex]", j)); }
        }
        match hit {
            Some((rep, j)) => { out.push_str(rep); i = j; }
            None => { let c = s[i..].chars().next().unwrap(); out.push(c); i += c.len_utf8(); }
        }
    }
    out
}
/* [N81] 后端 i18n 文案查询（对齐 Electron t(key, params)；缺文件时回退内置 zh 文案） */
fn i18n_fallback_zh(key: &str) -> &'static str {
    match key {
        "tray.show" => "显示主窗口",
        "tray.startAll" => "全部启动",
        "tray.stopAll" => "全部停止",
        "tray.quit" => "退出",
        "app.title" => "OpsDeck · 本地服务驾驶舱",
        "log.secretMissing" => "⚠ 密钥「{name}」未解锁或不存在，注入空值",
        "nt.sent" => "🔔 通知已发送",
        "nt.fail" => "🔔 通知发送失败",
        "log.healthOk" => "🩺 健康检查通过，服务已就绪",
        "log.healthTimeout" => "🩺 健康检查超时（未在期限内通过）",
        "hs.timeout" => "探活超时",
        "hs.ready" => "已就绪",
        "ag.dryRestart" => "将停止并重新启动「{n}」",
        "ag.dryDocker" => "将在「{n}」目录执行 docker compose restart",
        "ag.dryPrune" => "将清空「{n}」的会话日志与错误聚类",
        "ag.dryNpm" => "将在「{n}」目录执行 npm install",
        "ag.dryKill" => "将结束占用端口 {p} 的进程（破坏性，不可自动回滚）",
        "ag.dryKillWho" => "将结束占用端口 {p} 的进程：PID {pid}（{cmd}）——不可自动回滚",
        "ag.dryKillNone" => "端口 {p} 当前无占用进程（动作将无效果）",
        _ => "",
    }
}
pub fn i18n_t(app: &AppHandle, key: &str, params: &[(&str, &str)]) -> String {
    let configured: String = {
        let st = app.state::<AppState>();
        let db = st.db.lock_rec();
        db.root["settings"]["language"].as_str().unwrap_or("system").to_string()
    };
    i18n_t_cfg(app, Some(configured.as_str()), key, params)
}
/* 调用方已持 db 锁时使用（不从 settings 读取 language，避免重复加锁） */
pub fn i18n_t_cfg(app: &AppHandle, configured: Option<&str>, key: &str, params: &[(&str, &str)]) -> String {
    let dict: Value = std::fs::read_to_string(crate::commands::i18n_path(app)).ok()
        .and_then(|s| serde_json::from_str(&s).ok()).unwrap_or(Value::Null);
    let env_locale = std::env::var("LC_ALL").ok().filter(|s| !s.is_empty())
        .or_else(|| std::env::var("LC_MESSAGES").ok().filter(|s| !s.is_empty()))
        .or_else(|| std::env::var("LANG").ok().filter(|s| !s.is_empty()));
    let lang = crate::commands::resolve_lang(configured, env_locale.as_deref());
    let mut s = dict[lang][key].as_str()
        .or_else(|| dict["zh-CN"][key].as_str())
        .map(String::from)
        .unwrap_or_else(|| {
            let fb = i18n_fallback_zh(key);
            if fb.is_empty() { key.to_string() } else { fb.to_string() }
        });
    for (k, v) in params { s = s.replace(&format!("{{{}}}", k), v); }
    s
}
/* [N81] 对齐 Electron util-lib.extractLsmAction：匹配含 "lsm_action" 的单行 JSON 片段并校验动作白名单 */
pub fn extract_lsm_action(text: &str) -> Option<Value> {
    let bytes = text.as_bytes();
    let mut i = 0usize;
    while let Some(rel) = text[i..].find('{') {
        let start = i + rel;
        let mut j = start + 1;
        let mut closed: Option<usize> = None;
        while j < bytes.len() {
            match bytes[j] {
                b'}' => { closed = Some(j); break; }
                b'{' | b'\n' => break,
                _ => {}
            }
            j += 1;
        }
        if let Some(end) = closed {
            let cand = &text[start..=end];
            if cand.contains("\"lsm_action\"") {
                let jv = serde_json::from_str::<Value>(cand).ok()?;
                let action = jv["lsm_action"].as_str().unwrap_or("");
                if !matches!(action, "restart-service" | "docker-restart" | "npm-install" | "kill-port") { return None; }
                let sid = match jv["serviceId"].as_str() { Some(s) if !s.is_empty() => json!(s), _ => Value::Null };
                /* [N82] 对齐 JS `j.port || null`：非零数值/非空字符串（含数字字符串）等 truthy 原样返回 */
                let port = match &jv["port"] {
                    Value::Null => Value::Null,
                    Value::Bool(b) => if *b { json!(true) } else { Value::Null },
                    Value::Number(n) => {
                        let p = n.as_f64().unwrap_or(0.0);
                        if !p.is_finite() || p == 0.0 { Value::Null }
                        else if p.fract() == 0.0 { json!(p as i64) }
                        else { json!(p) }
                    }
                    Value::String(s) => if s.is_empty() { Value::Null } else { json!(s) },
                    other => other.clone(),
                };
                return Some(json!({"action": action, "serviceId": sid, "port": port}));
            }
        }
        i = start + 1;
    }
    None
}
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum WebhookResult { Skipped, Sent, Failed }
/* [N80] 告警/通知模板变量替换（新增 vars：name/cond/metric/value 等）；[N81] 返回结果供 nt.sent/nt.fail 日志 */
pub fn send_webhook_vars(app: &AppHandle, event: &str, svc_name: &str, message: &str, vars: &[(&str, &str)]) -> WebhookResult {
    let (url, provider, origin, tpl, allow_private) = {
        let st = app.state::<AppState>();
        let db = st.db.lock_rec();
        let n = &db.root["settings"]["notify"];
        let url = resolve_secret(app, n["webhook"]["url"].as_str().unwrap_or(""));
        let origin = db.root["settings"]["federation"]["name"].as_str().filter(|s| !s.is_empty()).map(String::from)
            .unwrap_or_else(|| std::env::var("COMPUTERNAME").or_else(|_| std::env::var("HOSTNAME")).unwrap_or_else(|_| "lsm".into()));
        (url, n["webhook"]["provider"].as_str().unwrap_or("generic").to_string(), origin,
         n["templates"]["alert"].as_str().unwrap_or("").to_string(),
         db.root["settings"]["ssrf"]["allowPrivate"].as_bool().unwrap_or(false))
    };
    if url.is_empty() || !assert_safe_url(&url, allow_private) { return WebhookResult::Skipped; }
    let mut text = if !tpl.trim().is_empty() {
        let mut t = tpl.replace("{host}", &origin).replace("{service}", svc_name).replace("{event}", event)
            .replace("{message}", message).replace("{ts}", &now_ms().to_string());
        for (k, v) in vars { t = t.replace(&format!("{{{}}}", k), v); }
        t
    } else {
        format!("[LSM@{}]{} {}", origin, if svc_name.is_empty() { String::new() } else { format!(" {}", svc_name) }, message)
    };
    text = redact_text(&text);
    let body = match provider.as_str() {
        "slack" => json!({"text": text}),
        "dingtalk" | "wecom" => json!({"msgtype": "text", "text": {"content": text}}),
        _ => json!({"event": event, "service": svc_name, "message": text, "ts": now_ms()}),
    };
    match curl_http_safe(app, "POST", &url, &[header_pair("Content-Type", "application/json")],
                    Some(&body.to_string()), 5, 64 * 1024, true) {
        Ok(_) => WebhookResult::Sent,
        Err(_) => WebhookResult::Failed,
    }
}
pub fn coerce_port(v: &Value, def: Option<u16>) -> Option<u16> {
    let n = match v {
        Value::Number(n) => n.as_i64().or_else(|| n.as_f64().map(|f| f as i64)),
        Value::String(s) => s.trim().parse::<i64>().ok(),
        _ => None,
    };
    match n { Some(x) if (1024..=65535).contains(&x) => Some(x as u16), _ => def }
}
pub fn command(program: &str) -> Command {
    let mut c = Command::new(program);
    hide_window(&mut c);
    c
}
pub fn iso_now() -> String {
    let ms = now_ms();
    let (y, mo, d, h, mi, s) = utc_parts(ms);
    format!("{:04}-{:02}-{:02}T{:02}:{:02}:{:02}.{:03}Z", y, mo, d, h, mi, s, ms.rem_euclid(1000))
}
pub fn utc_parts(ms: i64) -> (i64, u32, u32, u32, u32, u32) {
    let secs = ms.div_euclid(1000);
    let days = secs.div_euclid(86400);
    let sod = secs.rem_euclid(86400);
    let z = days + 719468;
    let era = if z >= 0 { z } else { z - 146096 } / 146097;
    let doe = (z - era * 146097) as i64;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let m = (if mp < 10 { mp + 3 } else { mp - 9 }) as u32;
    let y = if m <= 2 { y + 1 } else { y };
    (y, m, d, (sod / 3600) as u32, ((sod % 3600) / 60) as u32, (sod % 60) as u32)
}
pub fn local_offset_minutes() -> i64 {
    static OFF: std::sync::OnceLock<i64> = std::sync::OnceLock::new();
    *OFF.get_or_init(|| {
        if cfg!(windows) {
            let out = command("powershell.exe").args(["-NoProfile", "-Command", "[DateTimeOffset]::Now.Offset.TotalMinutes"]).output().ok();
            return out.and_then(|o| String::from_utf8_lossy(&o.stdout).trim().parse::<f64>().ok()).map(|f| f.round() as i64).unwrap_or(0);
        }
        let out = command("date").arg("+%z").output().ok();
        if let Some(o) = out {
            let s = String::from_utf8_lossy(&o.stdout).trim().to_string();
            if s.len() >= 5 {
                let sign = if s.starts_with('-') { -1 } else { 1 };
                let hh: i64 = s[1..3].parse().unwrap_or(0);
                let mm: i64 = s[3..5].parse().unwrap_or(0);
                return sign * (hh * 60 + mm);
            }
        }
        0
    })
}
pub fn local_parts(ms: i64) -> (i64, u32, u32, u32, u32, u32) {
    utc_parts(ms + local_offset_minutes() * 60000)
}

pub fn as_truthy(v: &Value) -> bool {
    match v {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64().map(|x| x != 0.0).unwrap_or(false),
        Value::String(s) => !s.is_empty(),
        Value::Array(_) | Value::Object(_) => true,
    }
}

/* `${SECRET:name}` 解析（与 vault-service resolveEnvValue 同语义：锁定/缺失归空，其余原样） */
pub fn resolve_secret(app: &AppHandle, raw: &str) -> String {
    if !raw.contains("${SECRET:") { return raw.to_string(); }
    let st = app.state::<AppState>();
    let v = st.vault.lock_rec();
    let unlocked = v.key.is_some();
    let secrets = v.data.get("secrets").cloned().unwrap_or(json!({}));
    drop(v);
    let mut out = String::new();
    let mut rest = raw;
    while let Some(i) = rest.find("${SECRET:") {
        out.push_str(&rest[..i]);
        let after = &rest[i + 9..];
        match after.find('}') {
            Some(j) => {
                let name = &after[..j];
                let val = if unlocked { secrets.get(name).and_then(|x| x.as_str()).unwrap_or("") } else { "" };
                out.push_str(val);
                rest = &after[j + 1..];
            }
            None => { out.push_str(&rest[i..]); return out; }
        }
    }
    out.push_str(rest);
    out
}

/* ---------- settings 密钥掩码/快照/回写 ---------- */
pub const SECRET_PATHS: &[&[&str]] = &[
    &["sync", "password"], &["configRepo", "token"], &["llm", "apiKey"], &["api", "token"],
    &["lan", "token"], &["lan", "pinHash"], &["lan", "pinSalt"], &["federation", "secret"],
    &["notify", "webhook", "url"], &["notify", "ntfy", "token"], &["configService", "token"],
    &["metrics", "token"], &["update", "ghToken"], &["market", "token"],
];
fn get_path<'a>(v: &'a Value, path: &[&str]) -> Option<&'a Value> {
    let mut cur = v;
    for k in path { cur = cur.get(*k)?; }
    Some(cur)
}
fn get_path_mut<'a>(v: &'a mut Value, path: &[&str]) -> Option<&'a mut Value> {
    let mut cur = v;
    for k in path { cur = cur.get_mut(*k)?; }
    Some(cur)
}
pub fn mask_settings(settings: &Value, mask: &str) -> Value {
    let mut c = settings.clone();
    for p in SECRET_PATHS {
        if let Some(target) = get_path_mut(&mut c, p) {
            if as_truthy(target) { *target = json!(mask); }
        }
    }
    if let Some(manual) = c.pointer_mut("/federation/manual").and_then(|m| m.as_array_mut()) {
        for m in manual.iter_mut() {
            if let Some(tok) = m.get_mut("token") {
                let truthy = as_truthy(tok);
                *tok = json!(if truthy { mask } else { "" });
            }
        }
    }
    c
}

#[derive(Clone, Debug)]
pub enum Seg { Key(String), Idx(usize) }
fn seg_path_get<'a>(v: &'a Value, segs: &[Seg]) -> Option<&'a Value> {
    let mut cur = v;
    for s in segs {
        cur = match s {
            Seg::Key(k) => cur.get(k)?,
            Seg::Idx(i) => cur.get(*i)?,
        };
    }
    Some(cur)
}
fn seg_path_get_mut<'a>(v: &'a mut Value, segs: &[Seg]) -> Option<&'a mut Value> {
    let mut cur = v;
    for s in segs {
        cur = match s {
            Seg::Key(k) => cur.get_mut(k)?,
            Seg::Idx(i) => cur.get_mut(*i)?,
        };
    }
    Some(cur)
}
pub fn snapshot_secrets(settings: &Value) -> Vec<(Vec<Seg>, Value)> {
    let mut out = Vec::new();
    for p in SECRET_PATHS {
        let segs: Vec<Seg> = p.iter().map(|k| Seg::Key(k.to_string())).collect();
        if let Some(val) = seg_path_get(settings, &segs) {
            if !val.is_null() { out.push((segs, val.clone())); }
        }
    }
    if let Some(manual) = settings.pointer("/federation/manual").and_then(|m| m.as_array()) {
        for (i, m) in manual.iter().enumerate() {
            if let Some(tok) = m.get("token") {
                if !tok.is_null() {
                    out.push((vec![Seg::Key("federation".into()), Seg::Key("manual".into()), Seg::Idx(i), Seg::Key("token".into())], tok.clone()));
                }
            }
        }
    }
    out
}
pub fn restore_secrets(settings: &mut Value, snap: &[(Vec<Seg>, Value)]) {
    for (segs, val) in snap {
        if let Some(target) = seg_path_get_mut(settings, segs) { *target = val.clone(); }
    }
}
pub fn merge_shallow(prev: &Value, patch: &Value) -> Value {
    let po = prev.as_object();
    let no = patch.as_object();
    match (po, no) {
        (Some(p), Some(n)) => {
            let mut out = p.clone();
            for (k, nv) in n {
                if BAD_KEYS.contains(&k.as_str()) { continue; }
                let merged = match (p.get(k), nv) {
                    (Some(Value::Object(pv)), Value::Object(nvo)) => {
                        let mut m = pv.clone();
                        for (k2, v2) in nvo { if !BAD_KEYS.contains(&k2.as_str()) { m.insert(k2.clone(), v2.clone()); } }
                        Value::Object(m)
                    }
                    _ => nv.clone(),
                };
                out.insert(k.clone(), merged);
            }
            Value::Object(out)
        }
        _ => patch.clone(),
    }
}
pub fn masked_root(app: &AppHandle) -> Value {
    let st = app.state::<AppState>();
    let db = st.db.lock_rec();
    let mut clone = db.root.clone();
    let settings = clone.get("settings").cloned().unwrap_or(json!({}));
    clone["settings"] = mask_settings(&settings, "");
    if let Some(s) = clone.get_mut("settings").and_then(|s| s.get_mut("crash")) {
        *s = json!({"endpoint": "", "enabled": false});
    }
    clone["history"] = json!([]);
    clone["pluginPins"] = json!({});
    clone
}

/* ---------- JSON path（config-diff pathGet/pathSet） ---------- */
fn parse_path(path: &str) -> Option<Vec<(String, Option<usize>)>> {
    let mut out = Vec::new();
    for part in path.split('.') {
        if part.is_empty() { return None; }
        if let Some(lb) = part.find('[') {
            if !part.ends_with(']') { return None; }
            let key = &part[..lb];
            if key.is_empty() || BAD_KEYS.contains(&key) { return None; }
            let idx: usize = part[lb + 1..part.len() - 1].parse().ok()?;
            out.push((key.to_string(), Some(idx)));
        } else {
            if BAD_KEYS.contains(&part) { return None; }
            out.push((part.to_string(), None));
        }
    }
    Some(out)
}
pub fn path_get(v: &Value, path: &str) -> Option<Value> {
    let segs = parse_path(path)?;
    let mut cur = v;
    for (k, idx) in segs {
        cur = cur.get(&k)?;
        if let Some(i) = idx { cur = cur.get(i)?; }
    }
    Some(cur.clone())
}
fn set_path(cur: &mut Value, segs: &[(String, Option<usize>)], pos: usize, value: Value) {
    let (k, idx) = &segs[pos];
    let last = pos == segs.len() - 1;
    let obj = if cur.is_object() { cur.as_object_mut().unwrap() } else { *cur = json!({}); cur.as_object_mut().unwrap() };
    if let Some(n) = idx {
        let arrv = obj.entry(k.clone()).or_insert_with(|| json!([]));
        if !arrv.is_array() { *arrv = json!([]); }
        let arr = arrv.as_array_mut().unwrap();
        while arr.len() <= *n { arr.push(json!({})); }
        if last { arr[*n] = value; } else { set_path(&mut arr[*n], segs, pos + 1, value); }
    } else if last {
        obj.insert(k.clone(), value);
    } else {
        let next = obj.entry(k.clone()).or_insert_with(|| json!({}));
        if !next.is_object() { *next = json!({}); }
        set_path(next, segs, pos + 1, value);
    }
}
pub fn path_set(v: &mut Value, path: &str, value: Value) {
    let segs = match parse_path(path) { Some(s) => s, None => return };
    if segs.is_empty() { return; }
    set_path(v, &segs, 0, value);
}

/* ---------- 出站 URL 校验（[N94] 对齐 Electron assertSafeUrl/checkHostSafe：协议/凭据/字面私网 + 主机名 DNS 解析后
   全部地址私网/回环/保留拒绝；curl 仍自行解析，连接期 lookup 锁定/重定向限制仍属既有残余面） ---------- */
pub fn split_url(url: &str) -> Option<(String, String, Option<u16>, String, String)> {
    let lower = url.to_ascii_lowercase();
    let (scheme, rest) = if lower.starts_with("http://") { ("http", &url[7..]) }
        else if lower.starts_with("https://") { ("https", &url[8..]) } else { return None };
    let (authority, path) = match rest.find(['/', '?', '#']) {
        Some(i) => (&rest[..i], rest[i..].to_string()),
        None => (rest, "/".to_string()),
    };
    if authority.is_empty() || authority.contains('@') { return None; }
    let (host, port) = if authority.starts_with('[') {
        let end = authority.find(']')?;
        let host = authority[1..end].to_string();
        let port = if authority[end + 1..].starts_with(':') { authority[end + 2..].parse().ok() } else { None };
        (host, port)
    } else if let Some(i) = authority.rfind(':') {
        let host = authority[..i].to_string();
        let port = authority[i + 1..].parse().ok();
        (host, port)
    } else { (authority.to_string(), None) };
    if host.is_empty() { return None; }
    Some((scheme.to_string(), host, port, path, authority.to_string()))
}
pub fn is_private_ip(ip: &str) -> bool {
    let s = ip.trim().trim_matches(['[', ']']).to_ascii_lowercase();
    if let Ok(v4) = s.parse::<std::net::Ipv4Addr>() {
        let o = v4.octets();
        return o[0] == 0 || o[0] == 10 || o[0] == 127 || o[0] >= 224
            || (o[0] == 100 && (64..=127).contains(&o[1]))
            || (o[0] == 169 && o[1] == 254)
            || (o[0] == 172 && (16..=31).contains(&o[1]))
            || (o[0] == 192 && (o[1] == 168 || (o[1] == 0 && (o[2] == 0 || o[2] == 2)) || (o[1] == 88 && o[2] == 99)))
            || (o[0] == 198 && ((o[1] == 18 || o[1] == 19) || (o[1] == 51 && o[2] == 100)))
            || (o[0] == 203 && o[1] == 0 && o[2] == 113);
    }
    if let Ok(v6) = s.parse::<std::net::Ipv6Addr>() {
        if v6.is_unspecified() || v6.is_loopback() || v6.is_multicast() { return true; }
        if let Some(v4) = v6.to_ipv4_mapped() { return is_private_ip(&v4.to_string()); }
        let seg = v6.segments();
        let zero_prefix = seg[0] == 0 && seg[1] == 0 && seg[2] == 0 && seg[3] == 0 && seg[4] == 0;
        if zero_prefix && seg[5] == 0 && (seg[6] != 0 || seg[7] == 0 || seg[7] == 1) { return true; }
        if zero_prefix && seg[5] == 0 { return is_private_ip(&format!("{}.{}.{}.{}", seg[6] >> 8, seg[6] & 255, seg[7] >> 8, seg[7] & 255)); }
        if seg[0] == 0x64 && seg[1] == 0xff9b && seg[2] == 0 && seg[3] == 0 && seg[4] == 0 && seg[5] == 0 {
            return is_private_ip(&format!("{}.{}.{}.{}", seg[6] >> 8, seg[6] & 255, seg[7] >> 8, seg[7] & 255));
        }
        if (seg[0] & 0xfe00) == 0xfc00 { return true; }
        if (seg[0] & 0xffc0) == 0xfe80 || (seg[0] & 0xffc0) == 0xfec0 { return true; }
        if seg[0] == 0x2001 && seg[1] == 0x0db8 { return true; }
        return false;
    }
    false
}
fn resolve_host_addrs(host: &str) -> Vec<String> {
    use std::net::ToSocketAddrs;
    match (host, 0u16).to_socket_addrs() {
        Ok(it) => it.map(|a| a.ip().to_string()).collect(),
        Err(_) => Vec::new(),
    }
}
fn ssrf_allow_private(app: &AppHandle) -> bool {
    let st = app.state::<AppState>();
    let db = st.db.lock_rec();
    db.root["settings"]["ssrf"]["allowPrivate"].as_bool().unwrap_or(false)
}
/* [N96] 出站解析钉扎（对齐 Electron safeFetch 连接期 lookup 锁定）：
   返回 (host, port, 解析地址列表) 供 curl `--resolve` 固定连接地址；allowPrivate=true 不钉扎（放行语义）；
   字面 IP 不触发 DNS 且私网拒绝；主机名解析失败/无结果/任一私网/回环/保留地址拒绝 */
pub fn outbound_pin_with_resolver(url: &str, allow_private: bool, resolve: &dyn Fn(&str) -> Vec<String>)
    -> Result<Option<(String, u16, Vec<String>)>, String> {
    let (scheme, host, port_opt, _, _) = split_url(url).ok_or_else(|| "URL 无效".to_string())?;
    if allow_private { return Ok(None); }
    let host_lc = host.to_ascii_lowercase();
    if host_lc == "localhost" || host_lc.ends_with(".localhost") { return Err("回环主机名不允许".into()); }
    if host_lc.parse::<std::net::IpAddr>().is_ok() {
        if is_private_ip(&host_lc) { return Err("目标为内网/回环/保留地址".into()); }
        return Ok(None);
    }
    let addrs = resolve(&host_lc);
    if addrs.is_empty() { return Err("DNS 解析失败或无结果".into()); }
    if addrs.iter().any(|a| is_private_ip(a)) { return Err("解析到内网/回环/保留地址".into()); }
    let port = port_opt.unwrap_or(if scheme == "https" { 443 } else { 80 });
    Ok(Some((host_lc, port, addrs)))
}
pub fn outbound_pin(app: &AppHandle, url: &str) -> Result<Option<(String, u16, Vec<String>)>, String> {
    outbound_pin_with_resolver(url, ssrf_allow_private(app), &resolve_host_addrs)
}
fn curl_pin_target(pin: &(String, u16, Vec<String>)) -> Option<String> {
    let (host, port, addrs) = pin;
    let addr = addrs.iter().find(|a| !a.contains(':')).or_else(|| addrs.first())?;
    let formatted = if addr.contains(':') { format!("[{}]", addr) } else { addr.clone() };
    Some(format!("{}:{}:{}", host, port, formatted))
}
/* 供 curl 命令追加 `--resolve` 钉扎参数（无钉扎/allowPrivate 时不追加） */
pub fn append_curl_pin(c: &mut Command, pin: Option<&(String, u16, Vec<String>)>) {
    if let Some(pin) = pin {
        if let Some(spec) = curl_pin_target(pin) { c.args(["--resolve", &spec]); }
    }
}
/* [N94] 可注入解析器的出站 URL 校验：
   - 协议仅 http/https、拒绝 userinfo（split_url）
   - allowPrivate=true 直接放行（仍校验协议/凭据/主机，对齐 Electron assertSafeUrl）
   - localhost/.localhost 与内网/回环/保留字面量拒绝（不触发 DNS）
   - 主机名解析：所有地址任一为私网/回环/保留即拒绝；解析失败或无结果拒绝（对齐 checkHostSafe） */
pub fn assert_safe_url_with_resolver(url: &str, allow_private: bool, resolve: &dyn Fn(&str) -> Vec<String>) -> bool {
    let (_, host, _, _, _) = match split_url(url) { Some(x) => x, None => return false };
    let host = host.to_ascii_lowercase();
    if allow_private { return true; }
    if host == "localhost" || host.ends_with(".localhost") { return false; }
    if host.parse::<std::net::IpAddr>().is_ok() { return !is_private_ip(&host); }
    let addrs = resolve(&host);
    if addrs.is_empty() { return false; }
    !addrs.iter().any(|a| is_private_ip(a))
}
pub fn assert_safe_url(url: &str, allow_private: bool) -> bool {
    assert_safe_url_with_resolver(url, allow_private, &resolve_host_addrs)
}
pub fn outbound_ok(app: &AppHandle, url: &str) -> bool {
    outbound_pin(app, url).is_ok()
}
/* 市场源列表（主源 + mirrors；http(s) 且过出站校验；去尾斜杠） */
pub fn market_origins(app: &AppHandle) -> Vec<String> {
    let (url, mirrors) = {
        let st = app.state::<AppState>();
        let db = st.db.lock_rec();
        let mk = &db.root["settings"]["market"];
        let url = mk["url"].as_str().unwrap_or("").to_string();
        let mirrors: Vec<String> = mk["mirrors"].as_array().map(|a| a.iter().filter_map(|x| x.as_str().filter(|s| s.starts_with("http://") || s.starts_with("https://")).map(String::from)).collect()).unwrap_or_default();
        (url, mirrors)
    };
    let mut all = vec![url];
    all.extend(mirrors);
    all.into_iter().filter(|s| !s.is_empty()).map(|s| s.trim_end_matches('/').to_string()).filter(|s| !s.is_empty() && outbound_ok(app, s)).collect()
}
pub fn url_encode(s: &str) -> String {
    let mut out = String::new();
    for b in s.bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~') { out.push(b as char); }
        else { out.push_str(&format!("%{:02X}", b)); }
    }
    out
}

/* ---------- curl HTTP 封装（统一超时/响应上限/不跟随重定向或按需跟随） ---------- */
fn hide_window(c: &mut Command) -> &mut Command {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x08000000;
        c.creation_flags(CREATE_NO_WINDOW);
    }
    c
}
/* [N95] 单次 curl 请求：同时读取最终状态码与未跟随时的 redirect_url；[N96] 可选 `--resolve` 钉扎 */
fn curl_exec(method: &str, url: &str, headers: &[(String, String)], body: Option<&str>,
             timeout_s: u64, max_bytes: usize, follow: bool,
             pin: Option<&(String, u16, Vec<String>)>) -> Result<(u16, Vec<u8>, String), String> {
    let mut c = Command::new("curl");
    hide_window(&mut c);
    c.args(["-sS", "--proto", "=http,https", "--max-time", &timeout_s.to_string(),
        "--max-filesize", &max_bytes.to_string(), "-X", method, "-w", "\n%{http_code}\n%{redirect_url}"]);
    if follow { c.arg("-L"); }
    append_curl_pin(&mut c, pin);
    for (k, v) in headers {
        if k.eq_ignore_ascii_case("content-length") || k.eq_ignore_ascii_case("host") { continue; }
        c.args(["-H", &format!("{}: {}", k, v)]);
    }
    if let Some(b) = body {
        c.args(["--data-binary", b]);
    }
    c.arg(url);
    c.stdin(Stdio::null());
    let out = c.output().map_err(|e| e.to_string())?;
    if !out.status.success() {
        let err = String::from_utf8_lossy(&out.stderr).trim().chars().take(200).collect::<String>();
        return Err(if err.is_empty() { format!("curl exit {:?}", out.status.code()) } else { err });
    }
    let stdout = out.stdout;
    let nl2 = stdout.iter().rposition(|b| *b == b'\n').ok_or("bad response")?;
    let redirect = String::from_utf8_lossy(&stdout[nl2 + 1..]).trim().to_string();
    let rest = &stdout[..nl2];
    let nl1 = rest.iter().rposition(|b| *b == b'\n').ok_or("bad response")?;
    let body_bytes = rest[..nl1].to_vec();
    let status_s = String::from_utf8_lossy(&rest[nl1 + 1..]).trim().to_string();
    let status: u16 = status_s.parse().map_err(|_| "HTTP 状态解析失败".to_string())?;
    if body_bytes.len() > max_bytes {
        return Err("响应内容过大".into());
    }
    Ok((status, body_bytes, redirect))
}
pub fn curl_http(method: &str, url: &str, headers: &[(String, String)], body: Option<&str>,
                 timeout_s: u64, max_bytes: usize, follow: bool) -> Result<(u16, Vec<u8>), String> {
    let (status, body, _) = curl_exec(method, url, headers, body, timeout_s, max_bytes, follow, None)?;
    Ok((status, body))
}
/* [N95] 重定向安全语义（对齐 Electron safeFetch 不绕过出站校验；Tauri 对确需跟随的调用逐跳校验） */
pub fn is_redirect_status(status: u16) -> bool {
    matches!(status, 301 | 302 | 303 | 307 | 308)
}
fn join_url_path(dir: &str, rel: &str) -> String {
    let (rpath, suffix) = match rel.find(['?', '#']) {
        Some(i) => (&rel[..i], &rel[i..]),
        None => (rel, ""),
    };
    let combined = if rpath.starts_with('/') { rpath.to_string() } else { format!("{}{}", dir, rpath) };
    let mut parts: Vec<&str> = Vec::new();
    for seg in combined.split('/') {
        match seg {
            "" | "." => {}
            ".." => { parts.pop(); }
            s => parts.push(s),
        }
    }
    format!("/{}{}", parts.join("/"), suffix)
}
/* 解析 Location：绝对 http(s)、协议相对 //、根路径、相对路径、仅查询/片段；非 http(s) 协议拒绝 */
pub fn resolve_redirect_url(base: &str, location: &str) -> Option<String> {
    let loc = location.trim();
    if loc.is_empty() { return None; }
    let lower = loc.to_ascii_lowercase();
    if lower.starts_with("http://") || lower.starts_with("https://") { return Some(loc.to_string()); }
    let (scheme, _host, _port, base_path, authority) = split_url(base)?;
    if let Some(rest) = loc.strip_prefix("//") {
        return Some(format!("{}://{}", scheme, rest));
    }
    if loc.starts_with('/') {
        return Some(format!("{}://{}{}", scheme, authority, join_url_path("/", loc)));
    }
    let head_end = loc.find(['/', '?', '#']).unwrap_or(loc.len());
    if loc[..head_end].contains(':') { return None; }
    let base_no_clip = base_path.split(['?', '#']).next().unwrap_or("/");
    let base_no_clip = if base_no_clip.is_empty() { "/" } else { base_no_clip };
    if loc.starts_with('?') {
        return Some(format!("{}://{}{}{}", scheme, authority, base_no_clip, loc));
    }
    if loc.starts_with('#') {
        return Some(format!("{}://{}{}", scheme, authority, base_no_clip));
    }
    let dir = match base_no_clip.rfind('/') {
        Some(i) => &base_no_clip[..=i],
        None => "/",
    };
    Some(format!("{}://{}{}", scheme, authority, join_url_path(dir, loc)))
}
/* [N95] 重定向后的方法/请求体变更（curl -L 语义：303 及 301/302 的 POST 转 GET 且去除 body；307/308 保持） */
pub fn redirect_request(method: &str, body: Option<&str>, status: u16) -> (String, Option<String>) {
    let m = method.to_ascii_uppercase();
    if status == 303 {
        if m == "HEAD" { return (m, body.map(String::from)); }
        return ("GET".into(), None);
    }
    if (status == 301 || status == 302) && m == "POST" {
        return ("GET".into(), None);
    }
    (m, body.map(String::from))
}
fn same_origin_host(a: &str, b: &str) -> bool {
    match (split_url(a), split_url(b)) {
        (Some((sa, ha, pa, _, _)), Some((sb, hb, pb, _, _))) => {
            sa.eq_ignore_ascii_case(&sb) && ha.eq_ignore_ascii_case(&hb) && pa == pb
        }
        _ => false,
    }
}
fn strip_cross_origin_headers(headers: &mut Vec<(String, String)>) {
    headers.retain(|(k, _)| {
        !(k.eq_ignore_ascii_case("authorization")
            || k.eq_ignore_ascii_case("cookie")
            || k.eq_ignore_ascii_case("proxy-authorization"))
    });
}
fn follow_safe_redirects<F, S>(method: &str, url: &str, headers: &[(String, String)], body: Option<&str>, timeout_s: u64,
                               check: &F, send: &S) -> Result<(u16, Vec<u8>), String>
where
    F: Fn(&str) -> Result<Option<(String, u16, Vec<String>)>, String>,
    S: Fn(&str, &str, Option<&str>, &[(String, String)], Option<&(String, u16, Vec<String>)>, u64) -> Result<(u16, Vec<u8>, String), String>,
{
    let mut pin = check(url).map_err(|_| "URL 不允许".to_string())?;
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(timeout_s.max(1));
    let mut method = method.to_ascii_uppercase();
    let mut cur = url.to_string();
    let mut body = body.map(String::from);
    let mut cur_headers = headers.to_vec();
    for hop in 0..=5 {
        let remaining = deadline.saturating_duration_since(std::time::Instant::now()).as_secs().max(1);
        let (status, buf, redirect) = send(&method, &cur, body.as_deref(), &cur_headers, pin.as_ref(), remaining)?;
        if !is_redirect_status(status) || redirect.trim().is_empty() { return Ok((status, buf)); }
        if hop == 5 { return Err("重定向次数过多".into()); }
        let next = resolve_redirect_url(&cur, redirect.trim()).ok_or_else(|| "重定向地址无效".to_string())?;
        let next_pin = check(&next).map_err(|_| "重定向目标不允许".to_string())?;
        let (m2, b2) = redirect_request(&method, body.as_deref(), status);
        if !same_origin_host(&cur, &next) { strip_cross_origin_headers(&mut cur_headers); }
        method = m2;
        body = b2;
        cur = next;
        pin = next_pin;
    }
    Err("重定向次数过多".into())
}
fn curl_http_safe_with_check<F: Fn(&str) -> Result<Option<(String, u16, Vec<String>)>, String>>(
    method: &str, url: &str, headers: &[(String, String)], body: Option<&str>,
    timeout_s: u64, max_bytes: usize, follow: bool, check: &F) -> Result<(u16, Vec<u8>), String> {
    if !follow {
        let pin = check(url).map_err(|_| "URL 不允许".to_string())?;
        let (status, buf, _) = curl_exec(method, url, headers, body, timeout_s, max_bytes, false, pin.as_ref())?;
        return Ok((status, buf));
    }
    follow_safe_redirects(method, url, headers, body, timeout_s, check,
        &|m, u, b, h, pin, t| curl_exec(m, u, h, b, t, max_bytes, false, pin))
}
/* [N95/N96] 出站专用 curl：初始 URL 与每次重定向目标均过 outbound_pin（协议/凭据/DNS 私网拒绝），
   并以 `--resolve` 钉扎解析地址防 DNS rebinding TOCTOU */
pub fn curl_http_safe(app: &AppHandle, method: &str, url: &str, headers: &[(String, String)], body: Option<&str>,
                      timeout_s: u64, max_bytes: usize, follow: bool) -> Result<(u16, Vec<u8>), String> {
    curl_http_safe_with_check(method, url, headers, body, timeout_s, max_bytes, follow, &|u| outbound_pin(app, u))
}
/* [N95/N96] 安全下载：逐跳校验并钉扎重定向目标后写入 dest；HTTP 非 2xx 视为失败并清理临时文件 */
pub fn curl_download_safe(app: &AppHandle, url: &str, headers: &[(String, String)],
                          timeout_s: u64, max_bytes: usize, dest: &Path) -> Result<(), String> {
    let fail = |msg: String| -> String { let _ = std::fs::remove_file(dest); msg };
    let mut cur = url.to_string();
    let mut cur_pin = match outbound_pin(app, &cur) { Ok(p) => p, Err(_) => return Err("URL 不允许".into()) };
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(timeout_s.max(1));
    let mut cur_headers = headers.to_vec();
    for hop in 0..=5 {
        let remaining = deadline.saturating_duration_since(std::time::Instant::now()).as_secs().max(1);
        let mut c = Command::new("curl");
        hide_window(&mut c);
        c.args(["-sS", "--proto", "=http,https", "--max-time", &remaining.to_string(),
            "--max-filesize", &max_bytes.to_string(), "-w", "\n%{http_code}\n%{redirect_url}", "-o"]);
        c.arg(dest);
        append_curl_pin(&mut c, cur_pin.as_ref());
        for (k, v) in &cur_headers {
            if k.eq_ignore_ascii_case("content-length") || k.eq_ignore_ascii_case("host") { continue; }
            c.args(["-H", &format!("{}: {}", k, v)]);
        }
        c.arg(&cur);
        c.stdin(Stdio::null());
        let out = match c.output() { Ok(o) => o, Err(e) => return Err(fail(e.to_string())) };
        if !out.status.success() {
            let err = String::from_utf8_lossy(&out.stderr).trim().chars().take(200).collect::<String>();
            return Err(fail(if err.is_empty() { format!("curl exit {:?}", out.status.code()) } else { err }));
        }
        let stdout = out.stdout;
        let nl2 = match stdout.iter().rposition(|b| *b == b'\n') { Some(i) => i, None => return Err(fail("bad response".into())) };
        let redirect = String::from_utf8_lossy(&stdout[nl2 + 1..]).trim().to_string();
        let rest = &stdout[..nl2];
        let nl1 = match rest.iter().rposition(|b| *b == b'\n') { Some(i) => i, None => return Err(fail("bad response".into())) };
        let status: u16 = match String::from_utf8_lossy(&rest[nl1 + 1..]).trim().parse() {
            Ok(s) => s, Err(_) => return Err(fail("HTTP 状态解析失败".into())),
        };
        if is_redirect_status(status) && !redirect.is_empty() {
            if hop == 5 { return Err(fail("重定向次数过多".into())); }
            let next = match resolve_redirect_url(&cur, &redirect) { Some(n) => n, None => return Err(fail("重定向地址无效".into())) };
            let next_pin = match outbound_pin(app, &next) { Ok(p) => p, Err(_) => return Err(fail("重定向目标不允许".into())) };
            if !same_origin_host(&cur, &next) { strip_cross_origin_headers(&mut cur_headers); }
            let _ = std::fs::remove_file(dest);
            cur = next;
            cur_pin = next_pin;
            continue;
        }
        if !(200..300).contains(&status) { return Err(fail(format!("HTTP {}", status))); }
        return Ok(());
    }
    Err(fail("重定向次数过多".into()))
}
pub fn http_json(method: &str, url: &str, headers: &[(String, String)], body: Option<&str>,
                 timeout_s: u64, follow: bool) -> Result<(u16, Value, String), String> {
    let (status, buf) = curl_http(method, url, headers, body, timeout_s, 2 * 1024 * 1024, follow)?;
    let text = String::from_utf8_lossy(&buf).to_string();
    let parsed: Value = serde_json::from_str(&text).unwrap_or(Value::Null);
    Ok((status, parsed, text))
}
pub fn header_pair(k: &str, v: &str) -> (String, String) { (k.to_string(), v.to_string()) }

/* ---------- 哈希 / 包哈希 ---------- */
pub fn sha256_hex(buf: &[u8]) -> String {
    let mut h = Sha256::new(); h.update(buf);
    h.finalize().iter().map(|b| format!("{:02x}", b)).collect()
}
pub fn package_hash_of(files: &[(String, String)]) -> String {
    let mut sorted: Vec<&(String, String)> = files.iter().collect();
    sorted.sort_by(|a, b| a.0.cmp(&b.0));
    let mut h = Sha256::new();
    for (p, s) in sorted {
        h.update(format!("{}:{}\n", p, s).as_bytes());
    }
    h.finalize().iter().map(|b| format!("{:02x}", b)).collect()
}
pub fn random_bytes(n: usize) -> Vec<u8> {
    use rand::RngCore;
    let mut b = vec![0u8; n];
    rand::thread_rng().fill_bytes(&mut b);
    b
}
pub fn hex_of(bytes: &[u8]) -> String { bytes.iter().map(|b| format!("{:02x}", b)).collect() }

/* ---------- 版本与依赖解析（semver-lite，与 dep-lib.js 对齐） ---------- */
pub fn parse_ver(v: &str) -> Option<[u64; 3]> {
    let mut parts = v.trim().split('.');
    let a = parts.next()?.chars().take_while(|c| c.is_ascii_digit()).collect::<String>().parse().ok()?;
    let rest: Vec<&str> = parts.collect();
    let grab = |s: Option<&&str>| -> u64 {
        s.and_then(|x| x.chars().take_while(|c| c.is_ascii_digit()).collect::<String>().parse().ok()).unwrap_or(0)
    };
    Some([a, grab(rest.first()), grab(rest.get(1))])
}
pub fn cmp_vers(a: &str, b: &str) -> std::cmp::Ordering {
    parse_ver(a).unwrap_or([0, 0, 0]).cmp(&parse_ver(b).unwrap_or([0, 0, 0]))
}
pub fn satisfies(ver: &str, range: &str) -> bool {
    let r = range.trim();
    if r.is_empty() || r == "*" { return true; }
    let v = match parse_ver(ver) { Some(v) => v, None => return false };
    let parse_r = |s: &str| parse_ver(s);
    if let Some(rest) = r.strip_prefix('^') {
        let w = match parse_r(rest) { Some(w) => w, None => return false };
        if v[0] != w[0] { return false; }
        if v[0] == 0 { return v[1] == w[1] && v[2] >= w[2]; }
        return v[1] > w[1] || (v[1] == w[1] && v[2] >= w[2]);
    }
    if let Some(rest) = r.strip_prefix('~') {
        let w = match parse_r(rest) { Some(w) => w, None => return false };
        return v[0] == w[0] && v[1] == w[1] && v[2] >= w[2];
    }
    if let Some(rest) = r.strip_prefix(">=") {
        return parse_r(rest).map(|w| v >= w).unwrap_or(false);
    }
    if let Some(rest) = r.strip_prefix('>') {
        return parse_r(rest).map(|w| v > w).unwrap_or(false);
    }
    parse_r(r).map(|w| v == w).unwrap_or(false)
}
/* resolveDeps：available name -> versions, wants [{name,range}], deps_of(name) -> [{name,range}] */
pub fn resolve_deps(available: &std::collections::HashMap<String, Vec<String>>,
                    wants: &[(String, String)],
                    deps_of: &dyn Fn(&str) -> Vec<(String, String)>)
                    -> Result<Vec<(String, String)>, String> {
    let mut reqs: std::collections::HashMap<String, Vec<String>> = Default::default();
    let mut chosen: std::collections::HashMap<String, String> = Default::default();
    let mut queue: std::collections::VecDeque<(String, String)> = wants.iter().cloned().collect();
    while let Some((name, range)) = queue.pop_front() {
        reqs.entry(name.clone()).or_default().push(range);
        if chosen.contains_key(&name) { continue; }
        let mut vers = available.get(&name).cloned().unwrap_or_default();
        vers.sort_by(|a, b| cmp_vers(a, b));
        vers.reverse();
        let pick = vers.into_iter().find(|v| reqs[&name].iter().all(|r| satisfies(v, r)));
        let v = pick.ok_or_else(|| {
            let mut rs: Vec<String> = reqs[&name].clone();
            rs.sort(); rs.dedup();
            format!("依赖冲突：{} 需满足 {}", name, rs.join(" / "))
        })?;
        chosen.insert(name.clone(), v);
        for (dn, dr) in deps_of(&name) { queue.push_back((dn, dr)); }
    }
    Ok(chosen.into_iter().collect())
}

/* ---------- 服务拓扑/环检测 ---------- */
pub fn topo_sort(services: &[Value]) -> (Vec<String>, bool) {
    let mut map: std::collections::HashMap<String, &Value> = Default::default();
    for s in services { if let Some(id) = s["id"].as_str() { map.insert(id.to_string(), s); } }
    let mut state: std::collections::HashMap<String, u8> = Default::default();
    let mut order = Vec::new();
    let mut cycle = false;
    fn visit(id: &str, map: &std::collections::HashMap<String, &Value>, state: &mut std::collections::HashMap<String, u8>, order: &mut Vec<String>, cycle: &mut bool) {
        match state.get(id).copied().unwrap_or(0) {
            2 => return,
            1 => { *cycle = true; return; }
            _ => {}
        }
        state.insert(id.to_string(), 1);
        if let Some(svc) = map.get(id) {
            if let Some(deps) = svc["dependsOn"].as_array() {
                for d in deps {
                    if let Some(ds) = d.as_str() { if map.contains_key(ds) { visit(ds, map, state, order, cycle); } }
                }
            }
        }
        state.insert(id.to_string(), 2);
        order.push(id.to_string());
    }
    for s in services { if let Some(id) = s["id"].as_str() { if !map.contains_key(id) { continue; } visit(id, &map, &mut state, &mut order, &mut cycle); } }
    (order, cycle)
}
pub fn services_have_cycle(services: &[Value]) -> bool { topo_sort(services).1 }

/* ---------- 审计 / 事件 / 通知 ---------- */
pub fn audit_root(root: &mut Value, action: &str, detail: &str) {
    let audit = crate::core::arr_mut_of(root, "audit");
    audit.insert(0, json!({"ts": now_ms(), "actor": "local", "action": truncate_chars(action, 40), "detail": truncate_chars(detail, 200)}));
    if audit.len() > 1000 { audit.truncate(1000); }
}
pub fn audit(app: &AppHandle, action: &str, detail: &str) {
    let st = app.state::<AppState>();
    let mut db = st.db.lock_rec();
    audit_root(&mut db.root, action, detail);
    let dir = data_dir(app);
    st.persist_db(db, &dir);
}
pub fn emit_value<T: Clone + serde::Serialize>(app: &AppHandle, event: &str, payload: T) {
    let _ = app.emit(event, payload);
}
pub fn send_webhook(app: &AppHandle, event: &str, svc_name: &str, message: &str) -> WebhookResult {
    send_webhook_vars(app, event, svc_name, message, &[])
}

/* ---------- 命令查找/系统信息 ---------- */
pub fn which(exe: &str) -> Option<String> {
    if exe.contains('/') || exe.contains('\\') {
        let p = Path::new(exe);
        return if p.is_file() { Some(p.to_string_lossy().to_string()) } else { None };
    }
    let path = std::env::var_os("PATH")?;
    let exts: Vec<String> = if cfg!(windows) {
        std::env::var("PATHEXT").unwrap_or_else(|_| ".COM;.EXE;.BAT;.CMD".into())
            .split(';').filter(|s| !s.is_empty()).map(|s| s.to_ascii_lowercase()).collect()
    } else { vec![String::new()] };
    for dir in std::env::split_paths(&path) {
        let direct = dir.join(exe);
        if direct.is_file() { return Some(direct.to_string_lossy().to_string()); }
        for ext in &exts {
            let cand = dir.join(format!("{}{}", exe, ext));
            if cand.is_file() { return Some(cand.to_string_lossy().to_string()); }
        }
    }
    None
}
pub fn platform_name() -> &'static str {
    if cfg!(target_os = "windows") { "win32" } else if cfg!(target_os = "macos") { "darwin" } else { "linux" }
}
pub fn arch_name() -> &'static str {
    match std::env::consts::ARCH {
        "x86_64" => "x64", "aarch64" => "arm64", "x86" => "ia32", other => other,
    }
}
pub fn tmp_dir() -> PathBuf { std::env::temp_dir() }
pub fn write_bytes_atomic(path: &Path, bytes: &[u8]) -> Result<(), String> {
    if let Some(parent) = path.parent() { let _ = std::fs::create_dir_all(parent); }
    let tmp = path.with_file_name(format!("{}.tmp-{}-{}", path.file_name().map(|s| s.to_string_lossy().to_string()).unwrap_or_else(|| "f".into()), std::process::id(), now_ms()));
    std::fs::write(&tmp, bytes).map_err(|e| { let _ = std::fs::remove_file(&tmp); e.to_string() })?;
    std::fs::rename(&tmp, path).map_err(|e| { let _ = std::fs::remove_file(&tmp); e.to_string() })
}
pub fn write_json_atomic(path: &Path, v: &Value) -> Result<(), String> {
    let text = serde_json::to_string_pretty(v).map_err(|e| e.to_string())?;
    write_bytes_atomic(path, text.as_bytes())
}
pub fn json_short(v: &Value) -> String {
    let s = serde_json::to_string(v).unwrap_or_default();
    if s.chars().count() > 60 { format!("{}…", truncate_chars(&s, 57)) } else { s }
}
/* ---------- [N79] Electron ↔ Tauri 语义对齐的纯函数 ---------- */
/* 与 scripts/normalize-lib.js normalizeWorkspace 同语义：名称去空白、非法/缺失 id 重生成、
   过滤/布局枚举回退默认（防恶意 id 属性/路径逃逸） */
pub fn normalize_workspace(w: &Value) -> Value {
    let id = w["id"].as_str().filter(|s| crate::commands::is_valid_service_id(s)).map(String::from).unwrap_or_else(uuid);
    let name = w["name"].as_str().unwrap_or("").trim().to_string();
    let query = w["query"].as_str().unwrap_or("").to_string();
    let tag_filter = w["tagFilter"].as_str().unwrap_or("").to_string();
    let status_filter = match w["statusFilter"].as_str() { Some("running") => "running", Some("stopped") => "stopped", _ => "all" };
    let layout = if w["layout"].as_str() == Some("list") { "list" } else { "grid" };
    json!({"id": id, "name": name, "query": query, "tagFilter": tag_filter, "statusFilter": status_filter, "layout": layout})
}
/* 与 scripts/dep-lib.js depClosure 同语义：目标 + 传递 dependsOn 闭包；缺失/已归档依赖跳过 */
pub fn dep_closure(services: &[Value], id: &str) -> Vec<Value> {
    let mut set: Vec<String> = vec![id.to_string()];
    let mut stack: Vec<String> = vec![id.to_string()];
    while let Some(cur_id) = stack.pop() {
        let cur = services.iter().find(|s| s["id"].as_str() == Some(cur_id.as_str()));
        if let Some(deps) = cur.and_then(|s| s["dependsOn"].as_array()) {
            for d in deps {
                if let Some(ds) = d.as_str() {
                    if !set.iter().any(|x| x == ds)
                        && services.iter().any(|s| s["id"].as_str() == Some(ds) && !s["archived"].as_bool().unwrap_or(false)) {
                        set.push(ds.to_string());
                        stack.push(ds.to_string());
                    }
                }
            }
        }
    }
    set.into_iter().filter_map(|x| services.iter().find(|s| s["id"].as_str() == Some(x.as_str())).cloned()).collect()
}
/* 与 scripts/process-service.js cascadeStop 同语义：收集目标 + 传递运行中依赖方，按拓扑逆序停止 */
pub fn cascade_stop_plan(services: &[Value], running_ids: &[String], id: &str) -> (Vec<String>, Vec<String>) {
    let mut dependents: Vec<String> = Vec::new();
    let mut stack: Vec<String> = vec![id.to_string()];
    while let Some(cur) = stack.pop() {
        for s in services {
            let sid = s["id"].as_str().unwrap_or("");
            let depends_cur = s["dependsOn"].as_array().map(|a| a.iter().any(|d| d.as_str() == Some(cur.as_str()))).unwrap_or(false);
            if depends_cur && running_ids.iter().any(|r| r == sid) && !dependents.iter().any(|d| d == sid) {
                dependents.push(sid.to_string());
                stack.push(sid.to_string());
            }
        }
    }
    let members: Vec<Value> = services.iter().filter(|s| {
        s["id"].as_str().map(|sid| sid == id || dependents.iter().any(|d| d == sid)).unwrap_or(false)
    }).cloned().collect();
    let (order, _cycle) = topo_sort(&members);
    (dependents, order.into_iter().rev().collect())
}
/* [N80] 内置服务模板（与 scripts/builtin-templates.js 同数据，供 data_get templates 合并） */
pub fn builtin_templates() -> Vec<Value> {
    vec![
        json!({"id":"tpl-node","name":"Node.js 开发服务","type":"node",
            "commands":[{"name":"安装依赖","cmd":"npm install","cmdType":"npm"},{"name":"开发","cmd":"npm run dev","cmdType":"npm"}],
            "health":{"type":"http","port":3000,"path":"/"},"note":"package.json scripts: dev"}),
        json!({"id":"tpl-fastapi","name":"Python FastAPI","type":"python",
            "commands":[{"name":"安装依赖","cmd":"pip install fastapi uvicorn","cmdType":"python"},{"name":"启动","cmd":"uvicorn main:app --reload --port 8000","cmdType":"python"}],
            "health":{"type":"http","port":8000,"path":"/docs"},"note":"入口 main:app"}),
        json!({"id":"tpl-flask","name":"Python Flask","type":"python",
            "commands":[{"name":"启动","cmd":"python app.py","cmdType":"python"}],
            "health":{"type":"http","port":5000,"path":"/"},"note":"app.py 内含 app.run()"}),
        json!({"id":"tpl-django","name":"Python Django","type":"python",
            "commands":[{"name":"启动","cmd":"python manage.py runserver","cmdType":"python"}],
            "health":{"type":"http","port":8000,"path":"/"},"note":""}),
        json!({"id":"tpl-go","name":"Go 服务","type":"go",
            "commands":[{"name":"运行","cmd":"go run .","cmdType":"generic"}],
            "health":{"type":"tcp","port":8080,"path":"/"},"note":"监听端口需与代码一致"}),
        json!({"id":"tpl-docker","name":"Docker Compose","type":"docker",
            "commands":[{"name":"启动","cmd":"docker compose up","cmdType":"docker"}],
            "health":{"type":"none"},"note":"compose.yaml 项目"}),
    ]
}
/* [N80] 与 scripts/lan-service.js lanHttpsFingerprint 同算法：读 lan-https-cert.pem，
   按 /-----[^-]+-----|s/g 语义移除 PEM 头尾块与所有小写 s 后取 sha256 hex（无证书返回 None） */
pub fn lan_https_fp_from_pem(pem: &str) -> String {
    let chars: Vec<char> = pem.chars().collect();
    let mut cleaned = String::new();
    let mut i = 0usize;
    while i < chars.len() {
        if i + 5 <= chars.len() && chars[i..i + 5].iter().collect::<String>() == "-----" {
            let mut j = i + 5;
            while j < chars.len() {
                if chars[j] != '-' {
                    let mut k = j;
                    while k < chars.len() && chars[k] != '-' { k += 1; }
                    if k > j && k + 5 <= chars.len() && chars[k..k + 5].iter().collect::<String>() == "-----" {
                        i = k + 5;
                        break;
                    }
                    j = k;
                } else { j += 1; }
            }
            if j >= chars.len() { break; }
            continue;
        }
        if chars[i] != 's' { cleaned.push(chars[i]); }
        i += 1;
    }
    let mut h = Sha256::new();
    h.update(cleaned.as_bytes());
    h.finalize().iter().map(|b| format!("{:02x}", b)).collect()
}
pub fn lan_https_fp(app: &AppHandle) -> Option<String> {
    let pem = std::fs::read_to_string(data_dir(app).join("lan-https-cert.pem")).ok()?;
    Some(lan_https_fp_from_pem(&pem))
}
#[cfg(test)]
mod n80_tests {
    use super::*;
    #[test]
    fn builtin_templates_match_node() {
        let t = builtin_templates();
        assert_eq!(t.len(), 6);
        let ids: Vec<&str> = t.iter().filter_map(|x| x["id"].as_str()).collect();
        assert_eq!(ids, vec!["tpl-node", "tpl-fastapi", "tpl-flask", "tpl-django", "tpl-go", "tpl-docker"]);
        assert_eq!(t[0]["commands"][0]["cmd"], json!("npm install"));
        assert_eq!(t[5]["health"]["type"], json!("none"));
    }
    #[test]
    fn lan_fp_strips_pem_and_s_like_node_regex() {
        let pem = "-----BEGIN CERTIFICATE-----\nABsC\n-----END CERTIFICATE-----\n";
        let expect = {
            let mut h = Sha256::new();
            h.update(b"\nABC\n\n");
            h.finalize().iter().map(|b| format!("{:02x}", b)).collect::<String>()
        };
        assert_eq!(lan_https_fp_from_pem(pem), expect);
    }
    #[test]
    fn redact_text_masks_tokens_and_credentials() {
        assert_eq!(redact_text("Authorization: Bearer abcdefgh12345678"), "Authorization: Bearer [REDACTED]");
        assert_eq!(redact_text("ghp_1234567890abcdefghij"), "[REDACTED:github]");
        assert_eq!(redact_text("sk-1234567890abcdefghij"), "[REDACTED:sk]");
        assert_eq!(redact_text("https://user:secret@example.com/x"), "https://user:[REDACTED]@example.com/x");
        assert_eq!(redact_text("hello world"), "hello world");
    }
    #[test]
    fn scrub_secret_mask_removes_masked_and_restores_manual() {
        let prev = json!({"federation": {"manual": [{"url": "https://p", "token": "REAL"}]}, "api": {"token": "REALAPI"}});
        let mut patch = json!({
            "api": {"token": SECRET_MASK, "enabled": true},
            "federation": {"manual": [{"url": "https://p", "token": SECRET_MASK}]}
        });
        scrub_secret_mask(&mut patch, &prev);
        assert!(patch["api"].get("token").is_none());
        assert_eq!(patch["api"]["enabled"], json!(true));
        assert_eq!(patch["federation"]["manual"][0]["token"], json!("REAL"));
    }
    #[test]
    fn market_mirrors_normalize_dedupe_and_limit() {
        let m = normalize_market_mirrors(&json!("https://a.com/, https://b.com http://a.com https://user:pass@c.com"));
        assert_eq!(m, vec![json!("https://a.com"), json!("https://b.com"), json!("http://a.com")]);
        let many: Vec<String> = (0..15).map(|i| format!("https://m{}.example.com", i)).collect();
        let got = normalize_market_mirrors(&json!(many));
        assert_eq!(got.len(), 10);
    }
}
#[cfg(test)]
mod n81_tests {
    use super::*;
    #[test]
    fn extract_lsm_action_matches_node() {
        let a = extract_lsm_action("分析完成。\n{\"lsm_action\":\"restart-service\",\"serviceId\":\"s1\",\"port\":3000}").unwrap();
        assert_eq!(a["action"], json!("restart-service"));
        assert_eq!(a["serviceId"], json!("s1"));
        assert_eq!(a["port"], json!(3000));
        let b = extract_lsm_action("{ \"lsm_action\": \"kill-port\", \"port\": 0 }").unwrap();
        assert_eq!(b["action"], json!("kill-port"));
        assert_eq!(b["serviceId"], Value::Null);
        assert_eq!(b["port"], Value::Null);
        /* [N82] 字符串端口按 JS `j.port || null` 透传（空串为 falsy → null） */
        let c = extract_lsm_action("{\"lsm_action\":\"kill-port\",\"serviceId\":\"s2\",\"port\":\"3000\"}").unwrap();
        assert_eq!(c["serviceId"], json!("s2"));
        assert_eq!(c["port"], json!("3000"));
        assert_eq!(extract_lsm_action("{\"lsm_action\":\"kill-port\",\"port\":\"\"}").unwrap()["port"], Value::Null);
        assert_eq!(extract_lsm_action("{\"lsm_action\":\"kill-port\",\"port\":\"0\"}").unwrap()["port"], json!("0"));
        assert!(extract_lsm_action("{\"lsm_action\":\"rm-rf\"}").is_none());
        assert!(extract_lsm_action("{\"lsm_action\":\"kill-port\"\n}").is_none());
        /* JS 正则命中首片段后 JSON.parse 失败直接 return null（不继续找后续片段） */
        assert!(extract_lsm_action("x {\"lsm_action\": bad} y {\"lsm_action\":\"kill-port\"}").is_none());
    }
}
#[cfg(test)]
mod n94_tests {
    use super::*;
    use std::cell::RefCell;
    #[test]
    fn is_private_ip_matches_electron_ranges() {
        for ip in ["127.0.0.1", "10.0.0.1", "172.16.0.1", "172.31.255.255", "192.168.1.1", "169.254.169.254",
                   "100.64.0.1", "0.0.0.0", "224.0.0.1", "255.255.255.255", "198.18.0.1", "203.0.113.9"] {
            assert!(is_private_ip(ip), "应判定为私网/保留：{}", ip);
        }
        for ip in ["8.8.8.8", "1.1.1.1", "172.32.0.1", "192.169.0.1", "100.63.0.1", "100.128.0.1"] {
            assert!(!is_private_ip(ip), "应判定为公网：{}", ip);
        }
        for ip in ["::1", "::", "fc00::1", "fd12::1", "fe80::1", "ff02::1", "2001:db8::1"] {
            assert!(is_private_ip(ip), "IPv6 应判定为私网/保留：{}", ip);
        }
        for ip in ["::ffff:127.0.0.1", "::ffff:10.0.0.1", "64:ff9b::7f00:1", "::127.0.0.1", "[::1]"] {
            assert!(is_private_ip(ip), "嵌入 IPv4/带括号应判定为私网：{}", ip);
        }
        for ip in ["2001:4860:4860::8888", "2606:4700:4700::1111", "::ffff:8.8.8.8"] {
            assert!(!is_private_ip(ip), "IPv6 应判定为公网：{}", ip);
        }
    }
    #[test]
    fn assert_safe_url_rejects_private_dns_results_like_electron() {
        let resolver = |host: &str| -> Vec<String> {
            match host {
                "public.example" => vec!["93.184.216.34".to_string()],
                "private.example" => vec!["10.1.2.3".to_string()],
                "mixed.example" => vec!["93.184.216.34".to_string(), "192.168.1.5".to_string()],
                "v6.example" => vec!["2001:db8::1".to_string()],
                "none.example" => vec![],
                _ => vec![],
            }
        };
        assert!(assert_safe_url_with_resolver("https://public.example/x", false, &resolver));
        assert!(!assert_safe_url_with_resolver("https://private.example/x", false, &resolver), "解析到私网拒绝");
        assert!(!assert_safe_url_with_resolver("https://mixed.example/x", false, &resolver), "任一解析结果私网即拒绝");
        assert!(!assert_safe_url_with_resolver("https://v6.example/x", false, &resolver), "IPv6 保留地址拒绝");
        assert!(!assert_safe_url_with_resolver("https://none.example/x", false, &resolver), "DNS 无结果拒绝");
        assert!(assert_safe_url_with_resolver("https://private.example/x", true, &resolver), "allowPrivate 放行");
        assert!(assert_safe_url_with_resolver("http://localhost:3000/", true, &resolver), "allowPrivate 放行 localhost");
        assert!(!assert_safe_url_with_resolver("http://user:pass@public.example/", false, &resolver), "userinfo 拒绝");
        assert!(!assert_safe_url_with_resolver("ftp://public.example/", false, &resolver), "非 http(s) 拒绝");
        assert!(!assert_safe_url_with_resolver("http://127.0.0.1/", false, &resolver), "字面回环拒绝");
        assert!(!assert_safe_url_with_resolver("http://[::1]/", false, &resolver), "IPv6 字面回环拒绝");
        assert!(!assert_safe_url_with_resolver("http://localhost:3000/", false, &resolver));
        assert!(!assert_safe_url_with_resolver("http://sub.localhost/", false, &resolver));
        assert!(assert_safe_url_with_resolver("http://93.184.216.34/", false, &resolver));
        let calls = RefCell::new(Vec::<String>::new());
        let counting = |host: &str| -> Vec<String> {
            calls.borrow_mut().push(host.to_string());
            if host == "x.example" { vec!["93.184.216.34".to_string()] } else { vec![] }
        };
        assert!(!assert_safe_url_with_resolver("http://127.0.0.1/", false, &counting));
        assert!(assert_safe_url_with_resolver("http://x.example/", true, &counting));
        assert_eq!(*calls.borrow(), Vec::<String>::new(), "字面 IP 与 allowPrivate 不触发 DNS 解析");
        assert!(calls.borrow().is_empty());
        assert!(assert_safe_url_with_resolver("http://x.example/", false, &counting));
        assert_eq!(&*calls.borrow(), &vec!["x.example".to_string()]);
        assert!(!assert_safe_url("http://localhost/", false));
        assert!(!assert_safe_url("http://127.0.0.1/", false));
        assert!(assert_safe_url("ftp://example.com/", true) == false, "allowPrivate 仍校验协议");
    }
}
#[cfg(test)]
mod n95_tests {
    use super::*;
    use std::cell::RefCell;
    #[test]
    fn resolve_redirect_url_matches_browser_rules() {
        let base = "https://a.example:8443/x/y?old=1#f";
        assert_eq!(resolve_redirect_url(base, "/z?q=2").as_deref(), Some("https://a.example:8443/z?q=2"));
        assert_eq!(resolve_redirect_url(base, "next").as_deref(), Some("https://a.example:8443/x/next"));
        assert_eq!(resolve_redirect_url(base, "../up").as_deref(), Some("https://a.example:8443/up"));
        assert_eq!(resolve_redirect_url(base, "//cdn.example/p").as_deref(), Some("https://cdn.example/p"));
        assert_eq!(resolve_redirect_url(base, "http://b.example/q").as_deref(), Some("http://b.example/q"));
        assert_eq!(resolve_redirect_url(base, "?q=2").as_deref(), Some("https://a.example:8443/x/y?q=2"));
        assert_eq!(resolve_redirect_url(base, "https://a.example/x/y").as_deref(), Some("https://a.example/x/y"));
        assert_eq!(resolve_redirect_url(base, "ftp://b.example/q"), None);
        assert_eq!(resolve_redirect_url(base, "javascript:alert(1)"), None);
        assert_eq!(resolve_redirect_url(base, ""), None);
        assert_eq!(resolve_redirect_url("not-a-url", "/x"), None);
    }
    #[test]
    fn redirect_request_matches_curl_semantics() {
        assert_eq!(redirect_request("POST", Some("x"), 303), ("GET".into(), None));
        assert_eq!(redirect_request("POST", Some("x"), 301), ("GET".into(), None));
        assert_eq!(redirect_request("POST", Some("x"), 302), ("GET".into(), None));
        assert_eq!(redirect_request("GET", None, 302), ("GET".into(), None));
        assert_eq!(redirect_request("HEAD", None, 303), ("HEAD".into(), None));
        assert_eq!(redirect_request("PUT", Some("x"), 307), ("PUT".into(), Some("x".into())));
        assert_eq!(redirect_request("post", Some("x"), 308), ("POST".into(), Some("x".into())));
        assert_eq!(redirect_request("DELETE", Some("x"), 302), ("DELETE".into(), Some("x".into())));
        assert!(is_redirect_status(301) && is_redirect_status(308) && !is_redirect_status(200) && !is_redirect_status(304));
    }
    #[test]
    fn safe_redirects_check_each_hop_and_rewrite_method() {
        let check = |u: &str| -> Result<Option<(String, u16, Vec<String>)>, String> {
            if u.starts_with("https://public.example/") || u.starts_with("https://other.example/") { Ok(None) }
            else { Err("denied".into()) }
        };
        let calls = RefCell::new(Vec::<(String, String, Option<String>, Vec<(String, String)>)>::new());
        let send = |m: &str, u: &str, b: Option<&str>, h: &[(String, String)],
                    _pin: Option<&(String, u16, Vec<String>)>, _t: u64| -> Result<(u16, Vec<u8>, String), String> {
            calls.borrow_mut().push((m.to_string(), u.to_string(), b.map(String::from), h.to_vec()));
            match u {
                "https://public.example/start" => Ok((302, vec![], "/next".into())),
                "https://public.example/next" => Ok((302, vec![], "https://other.example/final".into())),
                "https://other.example/final" => Ok((200, b"ok".to_vec(), String::new())),
                "https://public.example/to-private" => Ok((302, vec![], "http://127.0.0.1/admin".into())),
                "https://public.example/loop" => Ok((302, vec![], "/loop".into())),
                "https://public.example/bad-scheme" => Ok((302, vec![], "ftp://public.example/x".into())),
                "http://127.0.0.1/admin" => panic!("已拒绝地址不应被请求"),
                _ => Ok((404, vec![], String::new())),
            }
        };
        let hdrs = vec![("Authorization".to_string(), "Bearer secret".to_string()),
                       ("Accept".to_string(), "application/json".to_string())];
        let (status, body) = follow_safe_redirects("POST", "https://public.example/start", &hdrs, Some("a=1"), 10, &check, &send).unwrap();
        assert_eq!(status, 200);
        assert_eq!(body, b"ok");
        let seen = calls.borrow().clone();
        assert_eq!(seen.len(), 3);
        assert_eq!(seen[1].0, "GET");
        assert_eq!(seen[1].1, "https://public.example/next");
        assert_eq!(seen[1].2, None);
        assert_eq!(seen[1].3.len(), 2, "同源重定向保留请求头");
        assert_eq!(seen[2].1, "https://other.example/final");
        assert_eq!(seen[2].3.iter().map(|(k, _)| k.as_str()).collect::<Vec<_>>(), vec!["Accept"], "跨源重定向剥离凭据头");
        let err = follow_safe_redirects("GET", "https://public.example/to-private", &hdrs, None, 10, &check, &send).unwrap_err();
        assert!(err.contains("重定向目标不允许"), "{}", err);
        assert_eq!(calls.borrow().len(), 4, "拒绝后不得再发请求");
        let err0 = follow_safe_redirects("GET", "http://127.0.0.1/admin", &hdrs, None, 10, &check, &send).unwrap_err();
        assert!(err0.contains("URL 不允许"), "{}", err0);
        let err_scheme = follow_safe_redirects("GET", "https://public.example/bad-scheme", &hdrs, None, 10, &check, &send).unwrap_err();
        assert!(err_scheme.contains("重定向地址无效"), "{}", err_scheme);
        let err_loop = follow_safe_redirects("GET", "https://public.example/loop", &hdrs, None, 10, &check, &send).unwrap_err();
        assert!(err_loop.contains("重定向次数过多"), "{}", err_loop);
    }
    #[test]
    fn outbound_pins_public_addresses_and_rejects_private_like_electron() {
        let resolver = |host: &str| -> Vec<String> {
            match host {
                "public.example" => vec!["93.184.216.34".into(), "2606:4700:4700::1111".into()],
                "only6.example" => vec!["2606:4700:4700::1111".into()],
                "private.example" => vec!["10.0.0.1".into()],
                "mixed.example" => vec!["93.184.216.34".into(), "127.0.0.1".into()],
                _ => vec![],
            }
        };
        let p = outbound_pin_with_resolver("https://public.example/x", false, &resolver).unwrap().unwrap();
        assert_eq!(p.0, "public.example");
        assert_eq!(p.1, 443);
        assert_eq!(p.2.len(), 2);
        assert_eq!(curl_pin_target(&p).as_deref(), Some("public.example:443:93.184.216.34"), "优先 IPv4");
        let p8080 = outbound_pin_with_resolver("http://public.example:8080/x", false, &resolver).unwrap().unwrap();
        assert_eq!(p8080.1, 8080);
        let p6 = outbound_pin_with_resolver("https://only6.example/", false, &resolver).unwrap().unwrap();
        assert_eq!(curl_pin_target(&p6).as_deref(), Some("only6.example:443:[2606:4700:4700::1111]"), "仅 IPv6 时加括号");
        assert!(outbound_pin_with_resolver("https://private.example/x", false, &resolver).is_err());
        assert!(outbound_pin_with_resolver("https://mixed.example/x", false, &resolver).is_err(), "混合应答拒绝");
        assert!(outbound_pin_with_resolver("https://none.example/x", false, &resolver).is_err(), "DNS 无结果拒绝");
        assert!(outbound_pin_with_resolver("http://localhost/x", false, &resolver).is_err());
        assert!(outbound_pin_with_resolver("http://127.0.0.1/x", false, &resolver).is_err());
        assert!(outbound_pin_with_resolver("ftp://public.example/x", false, &resolver).is_err());
        assert!(outbound_pin_with_resolver("http://93.184.216.34/x", false, &resolver).unwrap().is_none(), "公网字面 IP 无需钉扎");
        assert!(outbound_pin_with_resolver("https://public.example/x", true, &resolver).unwrap().is_none(), "allowPrivate 不钉扎");
        assert!(outbound_pin_with_resolver("https://private.example/x", true, &resolver).unwrap().is_none(), "allowPrivate 放行私网");
    }
}
