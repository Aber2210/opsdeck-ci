/* N77：Tauri LAN 凭据栈 / ops / alerts / WebAuthn 注册与验签（补齐 N76 残余 `cred:events`）。
 * 与 Electron `scripts/lan-service.js` 同语义：PIN/恢复码 scrypt 校验、5 次失败锁定 300s（持久化 cred-state.json）、
 * 一次性 challenge、bioCreds 归一/注册（上限 3）、credEvents 保留 50 条并发射前 10 条、ops 限流 5 次/分钟。
 * 仅用既有依赖（scrypt/base64/sha2/serde_json/tiny_http），不新增 cargo 依赖。 */
use crate::core::MutexExt;
use crate::p256;
use crate::runtime::{self, ServerSlot};
use crate::util;
use crate::{AppState, extra};
use base64::Engine;
use serde_json::{json, Value};
use std::collections::HashSet;
use std::io::Read;
use std::sync::Arc;
use tauri::{AppHandle, Manager};

const CRED_LOCK_MS: i64 = 300_000;
const BIO_MAX: usize = 3;

#[derive(Default)]
pub struct CredState { pub fails: i64, pub locked_until: i64, pub loaded: bool }

pub struct OpsBucket { pub n: i64, pub reset_at: i64 }
impl Default for OpsBucket {
    fn default() -> Self { OpsBucket { n: 5, reset_at: 0 } }
}

pub struct LanState {
    pub cred: CredState,
    pub challenges: HashSet<String>,
    pub ops: OpsBucket,
}
impl Default for LanState {
    fn default() -> Self { LanState { cred: CredState::default(), challenges: HashSet::new(), ops: OpsBucket::default() } }
}

pub fn ops_allowed(bucket: &mut OpsBucket) -> bool {
    let now = util::now_ms();
    if now > bucket.reset_at { bucket.n = 5; bucket.reset_at = now + 60_000; }
    let ok = bucket.n > 0;
    bucket.n -= 1;
    ok
}

fn hostname() -> String {
    std::env::var("COMPUTERNAME").or_else(|_| std::env::var("HOSTNAME")).unwrap_or_else(|_| "lsm".into())
}

fn b64url_decode(s: &str) -> Option<Vec<u8>> {
    let t = s.trim_end_matches('=');
    base64::engine::general_purpose::URL_SAFE_NO_PAD.decode(t).ok()
        .or_else(|| base64::engine::general_purpose::STANDARD_NO_PAD.decode(t).ok())
}

fn token_eq(a: &str, b: &str) -> bool {
    use sha2::{Digest, Sha256};
    if b.is_empty() || a.is_empty() { return false; }
    let d1 = Sha256::digest(a.as_bytes());
    let d2 = Sha256::digest(b.as_bytes());
    d1.iter().zip(d2.iter()).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

pub fn scrypt_verify(secret: &str, salt: &str, hash_b64: &str) -> bool {
    let expected = match base64::engine::general_purpose::STANDARD.decode(hash_b64.as_bytes()) {
        Ok(v) if v.len() == 32 => v,
        _ => return false,
    };
    let params = match scrypt::Params::new(14, 8, 1, 32) { Ok(p) => p, Err(_) => return false };
    let mut out = [0u8; 32];
    if scrypt::scrypt(secret.as_bytes(), salt.as_bytes(), &params, &mut out).is_err() { return false; }
    out.iter().zip(expected.iter()).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

/* 纯函数 WebAuthn 断言验签（与 scripts/webauthn-lib.js 同语义），便于单测 */
pub fn verify_assertion_pure(spki_b64: &str, auth_b64: &str, client_b64: &str, sig_b64: &str,
                             expected_challenge: &str, rp_id: &str, prev_count: i64) -> Result<u32, String> {
    use sha2::{Digest, Sha256};
    let auth = b64url_decode(auth_b64).ok_or("authenticatorData 解码失败")?;
    if auth.len() < 37 { return Err("authData 过短".into()); }
    let flags = auth[32];
    if flags & 0x01 == 0 { return Err("user-present 标志未置位".into()); }
    let mut rh = Sha256::new(); rh.update(rp_id.as_bytes());
    let rp_hash = rh.finalize();
    if auth[..32] != rp_hash[..] { return Err("rpIdHash 不匹配".into()); }
    let sign_count = u32::from_be_bytes([auth[33], auth[34], auth[35], auth[36]]);
    if sign_count != 0 && (sign_count as i64) <= prev_count { return Err("signCount 未递增（疑似重放）".into()); }
    let client_raw = b64url_decode(client_b64).ok_or("clientDataJSON 解码失败")?;
    let client: Value = serde_json::from_slice(&client_raw).map_err(|_| "clientDataJSON 解析失败".to_string())?;
    if client["challenge"].as_str() != Some(expected_challenge) { return Err("challenge 不匹配".into()); }
    let spki = base64::engine::general_purpose::STANDARD.decode(spki_b64.as_bytes()).map_err(|_| "公钥 base64 非法".to_string())?;
    let sig = b64url_decode(sig_b64).ok_or("signature 解码失败")?;
    let mut msg = auth.clone();
    let mut ch = Sha256::new(); ch.update(&client_raw);
    msg.extend_from_slice(&ch.finalize());
    p256::verify_es256(&spki, &msg, &sig)?;
    Ok(sign_count)
}

fn cred_state_path(app: &AppHandle) -> std::path::PathBuf { util::data_dir(app).join("cred-state.json") }
fn cred_ensure_loaded(app: &AppHandle, st: &mut LanState) {
    if st.cred.loaded { return; }
    st.cred.loaded = true;
    if let Ok(s) = std::fs::read_to_string(cred_state_path(app)) {
        if let Ok(j) = serde_json::from_str::<Value>(&s) {
            st.cred.fails = j["fails"].as_i64().unwrap_or(0).max(0);
            st.cred.locked_until = j["lockedUntil"].as_i64().unwrap_or(0).max(0);
        }
    }
}
fn cred_save(app: &AppHandle, cred: &CredState) {
    let _ = util::write_json_atomic(&cred_state_path(app),
        &json!({"fails": cred.fails, "lockedUntil": cred.locked_until, "ts": util::now_ms()}));
}

/* 单 bio → bioCreds 数组首元素迁移（对照 Electron normalizeBioCreds） */
pub fn normalize_bio_creds(app: &AppHandle) {
    let st = app.state::<AppState>();
    let mut db = st.db.lock_rec();
    let migrated = {
        let lan = &mut db.root["settings"]["lan"];
        if lan.is_object() && lan["bio"].is_object() && !lan["bioCreds"].is_array() {
            let mut c = lan["bio"].clone();
            if let Some(o) = c.as_object_mut() {
                if !o.contains_key("name") { o.insert("name".into(), json!("default")); }
                if !o.contains_key("ts") { o.insert("ts".into(), json!(util::now_ms())); }
            }
            lan["bioCreds"] = json!([c]);
            if let Some(o) = lan.as_object_mut() { o.remove("bio"); }
            true
        } else { false }
    };
    if migrated {
        let dir = util::data_dir(app);
        st.persist_db(db, &dir);
    }
}

pub fn lan_rp_id(app: &AppHandle) -> String {
    let (mode, custom) = {
        let st = app.state::<AppState>();
        let db = st.db.lock_rec();
        let lan = &db.root["settings"]["lan"];
        (lan["rpIdMode"].as_str().unwrap_or("ip").to_string(), lan["rpIdCustom"].as_str().unwrap_or("").to_string())
    };
    match mode.as_str() {
        "custom" => if custom.is_empty() { extra::lan_ip() } else { custom },
        "mdns" => {
            let h = hostname();
            let short = h.split('.').next().unwrap_or("lsm").to_string();
            format!("{}.local", short)
        }
        _ => extra::lan_ip(),
    }
}

pub fn cred_event(app: &AppHandle, factor: &str, ok: bool, extra_fields: Value) {
    let st = app.state::<AppState>();
    let mut db = st.db.lock_rec();
    let mut ev = json!({"ts": util::now_ms(), "factor": factor, "ok": ok});
    if let (Some(eo), Some(xo)) = (ev.as_object_mut(), extra_fields.as_object()) {
        for (k, v) in xo { eo.insert(k.clone(), v.clone()); }
    }
    let arr = crate::core::arr_mut_of(&mut db.root, "credEvents");
    arr.insert(0, ev);
    if arr.len() > 50 { arr.truncate(50); }
    let top: Vec<Value> = arr.iter().take(10).cloned().collect();
    let dir = util::data_dir(app);
    st.persist_db(db, &dir);
    util::emit_value(app, "cred:events", top);
}

fn check_lan_pin(app: &AppHandle, b: &Value) -> bool {
    let (ph, salt) = {
        let st = app.state::<AppState>();
        let db = st.db.lock_rec();
        let lan = &db.root["settings"]["lan"];
        (lan["pinHash"].as_str().unwrap_or("").to_string(), lan["pinSalt"].as_str().unwrap_or("").to_string())
    };
    if ph.is_empty() { return true; }
    scrypt_verify(b["pin"].as_str().unwrap_or(""), &salt, &ph)
}

fn check_recovery_code(app: &AppHandle, code: &str) -> bool {
    let st = app.state::<AppState>();
    let idx_ok: Option<usize> = {
        let db = st.db.lock_rec();
        let rec = db.root["settings"]["lan"]["recovery"].as_array().cloned().unwrap_or_default();
        rec.iter().position(|e| {
            !e["used"].as_bool().unwrap_or(false)
                && scrypt_verify(code, e["salt"].as_str().unwrap_or(""), e["hash"].as_str().unwrap_or(""))
        })
    };
    let idx = match idx_ok { Some(i) => i, None => return false };
    let mut db = st.db.lock_rec();
    if let Some(arr) = db.root["settings"]["lan"]["recovery"].as_array_mut() {
        if let Some(e) = arr.get_mut(idx) { e["used"] = json!(true); }
    }
    util::audit_root(&mut db.root, "lan.recoveryUsed", "");
    let dir = util::data_dir(app);
    st.persist_db(db, &dir);
    true
}

fn bio_creds_of(app: &AppHandle) -> Vec<Value> {
    let st = app.state::<AppState>();
    let db = st.db.lock_rec();
    let lan = &db.root["settings"]["lan"];
    if let Some(a) = lan["bioCreds"].as_array() { return a.clone(); }
    if lan["bio"].is_object() { return vec![lan["bio"].clone()]; }
    Vec::new()
}

fn verify_bio_assertion(app: &AppHandle, b: &Value) -> Value {
    let creds = bio_creds_of(app);
    let a = &b["assert"];
    if creds.is_empty() || !a.is_object() { return json!({"ok": true, "passthrough": true}); }
    let challenge = a["challenge"].as_str().unwrap_or("").to_string();
    let challenge_ok = {
        let st = app.state::<AppState>();
        let mut ls = st.lan_state.lock_rec();
        ls.challenges.remove(&challenge)
    };
    if !challenge_ok { return json!({"ok": false, "error": "challenge 无效或已使用"}); }
    let cid = a["credentialIdB64"].as_str().unwrap_or("");
    let cred = creds.iter().find(|c| c["credentialId"].as_str() == Some(cid)).or_else(|| creds.first()).cloned().unwrap_or(Value::Null);
    if cred.is_null() { return json!({"ok": false, "error": "无已注册凭据"}); }
    let rp_id = lan_rp_id(app);
    let prev = cred["signCount"].as_i64().unwrap_or(0);
    let res = verify_assertion_pure(
        cred["spki"].as_str().unwrap_or(""),
        a["authenticatorData"].as_str().unwrap_or(""),
        a["clientDataJSON"].as_str().unwrap_or(""),
        a["signature"].as_str().unwrap_or(""),
        &challenge, &rp_id, prev,
    );
    match res {
        Ok(sign_count) => {
            let st = app.state::<AppState>();
            let mut db = st.db.lock_rec();
            if let Some(arr) = db.root["settings"]["lan"]["bioCreds"].as_array_mut() {
                if let Some(c) = arr.iter_mut().find(|c| c["credentialId"] == cred["credentialId"]) {
                    c["signCount"] = json!(sign_count);
                    c["lastUsed"] = json!(util::now_ms());
                }
            }
            let dir = util::data_dir(app);
            st.persist_db(db, &dir);
            json!({"ok": true, "signCount": sign_count})
        }
        Err(e) => json!({"ok": false, "error": e}),
    }
}

/* 统一凭据入口：PIN / bio / 恢复码 + 5 次失败锁定 */
pub fn ops_credential_check(app: &AppHandle, b: &Value) -> Value {
    let now = util::now_ms();
    {
        let st = app.state::<AppState>();
        let mut ls = st.lan_state.lock_rec();
        cred_ensure_loaded(app, &mut ls);
        if ls.cred.locked_until > now {
            let remain = ((ls.cred.locked_until - now) as f64 / 1000.0).ceil() as i64;
            drop(ls);
            cred_event(app, "none", false, json!({"locked": true}));
            return json!({"ok": false, "error": format!("凭据锁定中（剩余 {} 秒）", remain)});
        }
    }
    let (has_pin, has_bio) = {
        let st = app.state::<AppState>();
        let db = st.db.lock_rec();
        let lan = &db.root["settings"]["lan"];
        let has_pin = !lan["pinHash"].as_str().unwrap_or("").is_empty();
        let has_bio = lan["bioCreds"].as_array().map(|a| !a.is_empty()).unwrap_or(false)
            || !lan["bio"]["spki"].as_str().unwrap_or("").is_empty();
        (has_pin, has_bio)
    };
    if has_bio && b["assert"].is_object() {
        let bv = verify_bio_assertion(app, b);
        if bv["ok"] == json!(true) {
            {
                let st = app.state::<AppState>();
                let mut ls = st.lan_state.lock_rec();
                ls.cred.fails = 0;
                cred_save(app, &ls.cred);
            }
            cred_event(app, "bio", true, json!({}));
            return json!({"ok": true, "factor": "bio"});
        }
    }
    if !has_pin && !has_bio {
        cred_event(app, "none", false, json!({"noCreds": true}));
        return json!({"ok": false, "error": "操控需先在 设置 → LAN 状态页 设置 PIN"});
    }
    if has_pin && check_lan_pin(app, b) {
        {
            let st = app.state::<AppState>();
            let mut ls = st.lan_state.lock_rec();
            ls.cred.fails = 0;
            cred_save(app, &ls.cred);
        }
        cred_event(app, "pin", true, json!({}));
        return json!({"ok": true, "factor": "pin"});
    }
    if let Some(code) = b["recoveryCode"].as_str().filter(|s| !s.is_empty()) {
        if check_recovery_code(app, code) {
            {
                let st = app.state::<AppState>();
                let mut ls = st.lan_state.lock_rec();
                ls.cred.fails = 0;
                cred_save(app, &ls.cred);
            }
            cred_event(app, "recovery", true, json!({}));
            return json!({"ok": true, "factor": "recovery"});
        }
    }
    let fails = {
        let st = app.state::<AppState>();
        let mut ls = st.lan_state.lock_rec();
        ls.cred.fails += 1;
        let f = ls.cred.fails;
        if f >= 5 {
            ls.cred.locked_until = now + CRED_LOCK_MS;
            ls.cred.fails = 0;
        }
        cred_save(app, &ls.cred);
        f
    };
    cred_event(app, "none", false, json!({"fails": fails}));
    if fails >= 5 {
        util::audit(app, "cred.lockout", "");
        util::send_webhook(app, "cred-lockout", "", "[LSM] LAN credential locked for 5 minutes after 5 failures");
    }
    json!({"ok": false, "error": "凭据验证失败"})
}

/* 与 Electron handleOps 同语义；返回 (HTTP 状态码, JSON body) */
pub fn handle_ops(app: &AppHandle, b: &Value) -> (u16, Value) {
    let ops_enabled = {
        let st = app.state::<AppState>();
        let db = st.db.lock_rec();
        util::as_truthy(&db.root["settings"]["lan"]["ops"])
    };
    if !ops_enabled { return (403, json!({"ok": false, "error": "ops disabled"})); }
    if b["confirm"] != json!(true) { return (400, json!({"ok": false, "error": "confirm required"})); }
    let cred = ops_credential_check(app, b);
    if cred["ok"] != json!(true) {
        return (403, json!({"ok": false, "error": cred["error"].clone()}));
    }
    let allowed = {
        let st = app.state::<AppState>();
        let mut ls = st.lan_state.lock_rec();
        ops_allowed(&mut ls.ops)
    };
    if !allowed { return (429, json!({"ok": false, "error": "rate limited"})); }
    let svc = {
        let st = app.state::<AppState>();
        let db = st.db.lock_rec();
        crate::core::arr_of(&db.root, "services").iter()
            .find(|s| s["id"].as_str() == b["serviceId"].as_str() && !s["archived"].as_bool().unwrap_or(false))
            .cloned()
    };
    let svc = match svc { Some(s) => s, None => return (404, json!({"ok": false})) };
    let sid = svc["id"].as_str().unwrap_or("").to_string();
    let name = svc["name"].as_str().unwrap_or("").to_string();
    match b["op"].as_str().unwrap_or("") {
        "start" => {
            let r = runtime::launch_service(app, &sid, None, None);
            util::audit(app, "pwa.ops", &format!("start {}", name));
            match r {
                Ok(_) => (200, json!({"ok": true})),
                Err(e) => (500, json!({"ok": false, "error": e})),
            }
        }
        "stop" => {
            let running = {
                let st = app.state::<AppState>();
                let g = st.running.lock_rec();
                g.contains_key(&sid)
            };
            if !running { return (409, json!({"ok": false, "error": "not running"})); }
            let ok = runtime::stop_service(app, &sid).is_ok();
            util::audit(app, "pwa.ops", &format!("stop {}", name));
            (200, json!({"ok": ok}))
        }
        _ => (400, json!({"ok": false})),
    }
}

pub fn alerts_payload(app: &AppHandle) -> Value {
    let st = app.state::<AppState>();
    let db = st.db.lock_rec();
    let name = db.root["settings"]["federation"]["name"].as_str().filter(|s| !s.is_empty()).map(|s| s.to_string()).unwrap_or_else(hostname);
    let muted_until = db.root["settings"]["alertsMutedUntil"].as_i64()
        .or_else(|| db.root["settings"]["alertsMutedUntil"].as_str().and_then(|s| s.parse::<i64>().ok()))
        .unwrap_or(0);
    let alerts: Vec<Value> = db.root["alertHistory"].as_array().map(|a| a.iter().take(100).cloned().collect()).unwrap_or_default();
    json!({"ts": util::now_ms(), "origin": name, "muted": muted_until > util::now_ms(), "alerts": alerts})
}

pub fn svc_urls(app: &AppHandle, svc: &Value) -> Vec<String> {
    let st = app.state::<AppState>();
    let id = svc["id"].as_str().unwrap_or("");
    let auto: Vec<String> = st.urls.lock_rec().get(id).cloned().unwrap_or_default();
    let open = svc["openUrl"].as_str().unwrap_or("");
    if open.is_empty() { return auto; }
    let mut out = vec![open.to_string()];
    for u in auto { if u != open { out.push(u); } }
    out
}

/* ---------------- 路由解析 / HTTP 响应 ---------------- */
fn parse_lan_path(path: &str) -> Option<(String, String)> {
    let rest = path.strip_prefix("/t/")?;
    let (hex, tail) = match rest.split_once('/') { Some((h, t)) => (h, t), None => (rest, "") };
    if hex.is_empty() || !hex.chars().all(|c| c.is_ascii_hexdigit()) { return None; }
    Some((hex.to_string(), tail.to_string()))
}

fn json_resp(req: tiny_http::Request, status: u16, body: &Value) {
    let mut resp = tiny_http::Response::from_string(body.to_string()).with_status_code(status);
    if let Ok(h) = tiny_http::Header::from_bytes(&b"Content-Type"[..], &b"application/json; charset=utf-8"[..]) { resp = resp.with_header(h); }
    if let Ok(h) = tiny_http::Header::from_bytes(&b"Cache-Control"[..], &b"no-store"[..]) { resp = resp.with_header(h); }
    let _ = req.respond(resp);
}
fn text_resp(req: tiny_http::Request, status: u16, content_type: &str, body: String) {
    let mut resp = tiny_http::Response::from_string(body).with_status_code(status);
    let val = format!("{}; charset=utf-8", content_type);
    if let Ok(h) = tiny_http::Header::from_bytes(&b"Content-Type"[..], val.as_bytes()) { resp = resp.with_header(h); }
    let _ = req.respond(resp);
}
fn read_body(req: &mut tiny_http::Request, limit: usize) -> Option<String> {
    let mut buf = Vec::new();
    {
        let mut r = req.as_reader().take((limit + 1) as u64);
        r.read_to_end(&mut buf).ok()?;
    }
    if buf.len() > limit { return None; }
    Some(String::from_utf8_lossy(&buf).to_string())
}

fn current_lan_token(app: &AppHandle) -> String {
    let st = app.state::<AppState>();
    let db = st.db.lock_rec();
    db.root["settings"]["lan"]["token"].as_str().unwrap_or("").to_string()
}

const LAN_PAGE: &str = r#"<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>*{box-sizing:border-box;margin:0}body{font-family:sans-serif;background:#0b0d13;color:#e8ebf4;padding:14px}.c{background:#151a26;border:1px solid #232a3a;border-radius:12px;padding:12px;margin-bottom:8px}.n{font-weight:600}.s{font-size:11px;color:#6b7488;margin-top:2px}.on{color:#34d399}.off{color:#6b7488}</style></head><body><div id="l">…</div><script>function esc(s){return String(s==null?'':s).replace(/[&<>"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]))}function r(d){document.getElementById('l').innerHTML=(d.services||[]).map(s=>'<div class="c"><div class="n">'+esc(s.name)+' <span class="'+(s.running?'on':'off')+'">'+(s.running?'运行中':'已停止')+'</span></div><div class="s">'+esc(s.type||'')+(s.note?' · '+esc(s.note):'')+'</div></div>').join('')}setInterval(()=>fetch('api/status').then(x=>x.json()).then(r).catch(()=>{}),3000);fetch('api/status').then(x=>x.json()).then(r)</script></body></html>"#;

fn issue_challenge(app: &AppHandle) -> String {
    let st = app.state::<AppState>();
    let mut ls = st.lan_state.lock_rec();
    if ls.challenges.len() > 100 { ls.challenges.clear(); }
    let ch = base64::engine::general_purpose::STANDARD.encode(util::random_bytes(32));
    ls.challenges.insert(ch.clone());
    ch
}

fn handle_lan_request(app: &AppHandle, mut req: tiny_http::Request) {
    let raw = req.url().to_string();
    let path = raw.split('?').next().unwrap_or("").to_string();
    let method = req.method().as_str().to_ascii_uppercase();
    let (hex, tail) = match parse_lan_path(&path) {
        Some(v) => v,
        None => { text_resp(req, 403, "text/plain", "forbidden".into()); return; }
    };
    if !token_eq(&hex, &current_lan_token(app)) {
        text_resp(req, 403, "text/plain", "forbidden".into());
        return;
    }
    let tail = tail.trim_end_matches('/').to_string();
    match tail.as_str() {
        "sw.js" => {
            let js = extra::scripts_dir().and_then(|d| std::fs::read_to_string(d.join("pwa-sw.js")).ok()).unwrap_or_default();
            text_resp(req, 200, "application/javascript", js);
        }
        "manifest.webmanifest" => {
            let m = json!({"name": "LSM Companion", "short_name": "LSM", "start_url": "./", "display": "standalone",
                "background_color": "#0b0d13", "theme_color": "#0b0d13"});
            text_resp(req, 200, "application/manifest+json", m.to_string());
        }
        "api/alerts" => json_resp(req, 200, &alerts_payload(app)),
        "api/challenge" => {
            let ch = issue_challenge(app);
            json_resp(req, 200, &json!({"challenge": ch, "rpId": lan_rp_id(app), "ts": util::now_ms()}));
        }
        "api/bio/register" => {
            if method != "POST" { text_resp(req, 405, "text/plain", String::new()); return; }
            let body_text = match read_body(&mut req, 4096) { Some(s) => s, None => { json_resp(req, 400, &json!({"ok": false, "error": "bad body"})); return; } };
            let parsed = serde_json::from_str::<Value>(&body_text).ok();
            let b = match parsed { Some(v) if v.is_object() => v, _ => json!({}) };
            let mut check = b.clone();
            check["assert"] = Value::Null;
            check["recoveryCode"] = Value::Null;
            let cred = ops_credential_check(app, &check);
            if cred["ok"] != json!(true) {
                json_resp(req, 403, &json!({"ok": false, "error": cred["error"].clone()}));
                return;
            }
            if cred["factor"] == json!("none") {
                json_resp(req, 403, &json!({"ok": false, "error": "注册需先配置 PIN（或使用恢复码）——防止任意客户端自举注册"}));
                return;
            }
            let spki = b["spki"].as_str().unwrap_or("").to_string();
            let credential_id = b["credentialId"].as_str().unwrap_or("").to_string();
            let st = app.state::<AppState>();
            let (dup, full) = {
                let db = st.db.lock_rec();
                let creds = db.root["settings"]["lan"]["bioCreds"].as_array().cloned().unwrap_or_default();
                (creds.iter().any(|c| c["credentialId"].as_str() == Some(credential_id.as_str())), creds.len() >= BIO_MAX)
            };
            if dup { json_resp(req, 409, &json!({"ok": false, "error": "credentialId 已注册"})); return; }
            if full { json_resp(req, 409, &json!({"ok": false, "error": "凭据上限 3"})); return; }
            let der = match base64::engine::general_purpose::STANDARD.decode(spki.as_bytes()) { Ok(v) => v, Err(_) => { json_resp(req, 400, &json!({"ok": false, "error": "bad spki"})); return; } };
            if p256::parse_spki_p256(&der).is_err() {
                json_resp(req, 400, &json!({"ok": false, "error": "bad spki"}));
                return;
            }
            let mut db = st.db.lock_rec();
            if !db.root["settings"]["lan"].is_object() { db.root["settings"]["lan"] = json!({}); }
            let arr = &mut db.root["settings"]["lan"];
            if !arr["bioCreds"].is_array() { arr["bioCreds"] = json!([]); }
            let creds = arr["bioCreds"].as_array_mut().unwrap();
            let auto_name = if b["name"].as_str().map(|s| !s.is_empty()).unwrap_or(false) {
                b["name"].as_str().unwrap_or("").to_string()
            } else { format!("凭据{}", creds.len() + 1) };
            let final_name = util::truncate_chars(&auto_name, 30);
            creds.push(json!({"spki": spki, "credentialId": credential_id, "name": final_name, "signCount": 0, "ts": util::now_ms()}));
            util::audit_root(&mut db.root, "lan.bioRegister", &format!("{} credentialId={}", cred["factor"].as_str().unwrap_or(""), util::truncate_chars(&credential_id, 12)));
            let dir = util::data_dir(app);
            st.persist_db(db, &dir);
            json_resp(req, 200, &json!({"ok": true}));
        }
        "api/ops" => {
            if method != "POST" { text_resp(req, 405, "text/plain", String::new()); return; }
            let body_text = match read_body(&mut req, 4096) { Some(s) => s, None => { json_resp(req, 400, &json!({"ok": false})); return; } };
            let b = serde_json::from_str::<Value>(&body_text).unwrap_or(Value::Null);
            let (code, body) = handle_ops(app, &b);
            json_resp(req, code, &body);
        }
        "api/status" => {
            let st = app.state::<AppState>();
            let db = st.db.lock_rec();
            let recs = st.running.lock_rec();
            let health = st.health.lock_rec();
            let metrics = st.last_metrics.lock_rec();
            let services: Vec<Value> = crate::core::arr_of(&db.root, "services").iter()
                .filter(|s| !s["archived"].as_bool().unwrap_or(false))
                .map(|s| {
                    let id = s["id"].as_str().unwrap_or("");
                    let rec = recs.get(id);
                    let cpu = metrics.get(id).map(|m| m["cpu"].clone()).unwrap_or(Value::Null);
                    let mem = metrics.get(id).map(|m| m["mem"].clone()).unwrap_or(Value::Null);
                    json!({
                        "id": id, "name": s["name"], "type": s["type"], "running": rec.is_some(),
                        "health": health.get(id).map(|h| json!(h)).unwrap_or(Value::Null),
                        "mode": rec.map(|r| json!(r.mode)).unwrap_or(Value::Null),
                        "cpu": cpu, "mem": mem, "urls": svc_urls(app, s), "note": s["note"].as_str().unwrap_or(""),
                    })
                }).collect();
            json_resp(req, 200, &json!({"ts": util::now_ms(), "services": services}));
        }
        "" => text_resp(req, 200, "text/html", LAN_PAGE.to_string()),
        _ => text_resp(req, 403, "text/plain", "forbidden".into()),
    }
}

/* 启动/重启 LAN 服务（settings_save / setup 调用） */
pub fn restart(app: &AppHandle) {
    let old = {
        let st = app.state::<AppState>();
        let taken = st.lan_srv.lock_rec().take();
        taken
    };
    if let Some(slot) = old { slot.stop(); }
    let (enabled, port) = {
        let st = app.state::<AppState>();
        let db = st.db.lock_rec();
        let lan = &db.root["settings"]["lan"];
        (util::as_truthy(&lan["enabled"]), util::coerce_port(&lan["port"], Some(9928)).unwrap_or(9928))
    };
    if !enabled { return; }
    let srv = match tiny_http::Server::http(("0.0.0.0", port)) {
        Ok(s) => Arc::new(s),
        Err(e) => { eprintln!("[tauri-lan] {}", e); return; }
    };
    let app2 = app.clone();
    let srv2 = srv.clone();
    let join = std::thread::spawn(move || {
        for req in srv2.incoming_requests() { handle_lan_request(&app2, req); }
    });
    let st = app.state::<AppState>();
    let mut slot = st.lan_srv.lock_rec();
    *slot = Some(ServerSlot { server: srv, join: Some(join) });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn token_eq_constant_time_semantics() {
        assert!(token_eq("abc123", "abc123"));
        assert!(!token_eq("abc123", "abc124"));
        assert!(!token_eq("", ""));
        assert!(!token_eq("abc", ""));
    }

    #[test]
    fn ops_bucket_allows_five_per_minute() {
        let mut b = OpsBucket::default();
        for _ in 0..5 { assert!(ops_allowed(&mut b)); }
        assert!(!ops_allowed(&mut b));
        b.reset_at = 0;
        assert!(ops_allowed(&mut b));
    }

    #[test]
    fn scrypt_verify_pin_hash() {
        use base64::Engine;
        let salt = "00112233445566778899aabbccddeeff";
        let params = scrypt::Params::new(14, 8, 1, 32).unwrap();
        let mut out = [0u8; 32];
        scrypt::scrypt(b"1234", salt.as_bytes(), &params, &mut out).unwrap();
        let hash = base64::engine::general_purpose::STANDARD.encode(out);
        assert!(scrypt_verify("1234", salt, &hash));
        assert!(!scrypt_verify("4321", salt, &hash));
        assert!(!scrypt_verify("1234", salt, "notb64"));
    }

    #[test]
    fn webauthn_assertion_pure_accepts_der_and_raw() {
        const SPKI: &str = "MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEoT0FE6fEk+3fUPCO5qxF3p9agMaFfZofqaiL5zhFvY94SJVFRa3d3nom4vu/W/YyecjV+6AIRH9nHDw55kURkQ==";
        const AUTH: &str = "cltMiSmED_bIi-SPPqMeiNe0RIXeE2xlobkJZYdNF9UBAAAAAA";
        const CLIENT: &str = "eyJ0eXBlIjoid2ViYXV0aG4uZ2V0IiwiY2hhbGxlbmdlIjoiTmNtcDBTMWxNMGhLWjJ4NWNWbDJkM1F4YzJWamNtVjBZMmhoYkd4bGJtZGwiLCJvcmlnaW4iOiJodHRwOi8vMTkyLjE2OC4xLjUwOjk5MjgifQ";
        const SIG_DER: &str = "MEUCIESoslm90McpnPfPNlB3Degv1NOuFL6MgmFx3cR4TfdKAiEAyN5Ii7vonLzU4BXwW8S_tethlZa9MxQtxRcT2zl25uM";
        const SIG_RAW: &str = "0fM2dzdAiNl0Badm3x7b14D43iVXRi4n5P7YaBFzif8wpsk7lQ7k38IiTygL8gsMYiePaCwtAbRJsFZMFswd-g";
        const RP: &str = "192.168.1.50";
        const CH: &str = "Ncmp0S1lM0hKZ2x5cVl2d3Qxc2VjcmV0Y2hhbGxlbmdl";
        assert_eq!(verify_assertion_pure(SPKI, AUTH, CLIENT, SIG_DER, CH, RP, 0), Ok(0));
        assert_eq!(verify_assertion_pure(SPKI, AUTH, CLIENT, SIG_RAW, CH, RP, 0), Ok(0));
        assert!(verify_assertion_pure(SPKI, AUTH, CLIENT, SIG_DER, "other", RP, 0).is_err());
        assert!(verify_assertion_pure(SPKI, AUTH, CLIENT, SIG_DER, CH, "10.0.0.1", 0).is_err());
        let mut bad_sig = SIG_DER.to_string();
        bad_sig.pop();
        bad_sig.push('A');
        assert!(verify_assertion_pure(SPKI, AUTH, CLIENT, &bad_sig, CH, RP, 0).is_err());
        /* signCount 非 0 且 <= prevCount 判重放（先于验签） */
        use base64::Engine;
        use sha2::{Digest, Sha256};
        let mut auth = Sha256::digest(RP.as_bytes()).to_vec();
        auth.push(0x01);
        auth.extend_from_slice(&[0, 0, 0, 1]);
        let auth_b64 = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(&auth);
        let err = verify_assertion_pure(SPKI, &auth_b64, CLIENT, SIG_RAW, CH, RP, 1).unwrap_err();
        assert!(err.contains("signCount"), "{}", err);
    }

    #[test]
    fn lan_path_parse_and_reject() {
        assert_eq!(parse_lan_path("/t/abc123/api/status"), Some(("abc123".into(), "api/status".into())));
        assert_eq!(parse_lan_path("/t/abc123/"), Some(("abc123".into(), "".into())));
        assert_eq!(parse_lan_path("/t/abc123"), Some(("abc123".into(), "".into())));
        assert_eq!(parse_lan_path("/t/xyz/api/status"), None);
        assert_eq!(parse_lan_path("/api/v1/status"), None);
    }
}
