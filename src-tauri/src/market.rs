/* N76：插件安装/离线安装、市场索引/更新/透明日志/镜像巡检与隔离、插件目录完整性扫描。
   与 Electron scripts/market-service.js / plugin-service.js / plugin-verify-lib.js 同语义。 */
use crate::core::MutexExt;
use crate::util::{self, as_truthy};
use crate::{runtime, AppState};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use tauri::{AppHandle, Manager};

/* ---------- 既有签名单源（保留） ---------- */
pub fn canonical(v: &Value) -> String {
    if let Some(obj) = v.as_object() {
        let mut keys: Vec<&String> = obj.keys().filter(|k| k.as_str() != "signature").collect();
        keys.sort();
        "{".to_string() + &keys.iter().map(|k| format!("{}:{}", serde_json::to_string(k).unwrap_or_else(|_| format!("\"{}\"", k)), canonical(&obj[k.as_str()]))).collect::<Vec<_>>().join(",") + "}"
    } else if let Some(arr) = v.as_array() {
        "[".to_string() + &arr.iter().map(canonical).collect::<Vec<_>>().join(",") + "]"
    } else { serde_json::to_string(v).unwrap_or_default() }
}
pub fn verify_manifest(man: &Value) -> bool {
    let sig = match man["signature"]["sig"].as_str() { Some(s) => s, None => return false };
    let pk = match man["signature"]["pubkey"].as_str() { Some(s) => s, None => return false };
    use base64::Engine;
    use ed25519_dalek::{Signature, Verifier, VerifyingKey};
    let raw = match base64::engine::general_purpose::STANDARD.decode(pk) { Ok(r) => r, Err(_) => return false };
    if raw.len() != 32 { return false; }
    let mut kb = [0u8; 32]; kb.copy_from_slice(&raw);
    let vk = match VerifyingKey::from_bytes(&kb) { Ok(k) => k, Err(_) => return false };
    let sigb = match base64::engine::general_purpose::STANDARD.decode(sig) { Ok(r) => r, Err(_) => return false };
    let sig = match Signature::from_slice(&sigb) { Ok(s) => s, Err(_) => return false };
    vk.verify(canonical(man).as_bytes(), &sig).is_ok()
}
pub fn sha256_hex(buf: &[u8]) -> String {
    let mut h = Sha256::new(); h.update(buf);
    h.finalize().iter().map(|b| format!("{:02x}", b)).collect()
}
pub fn rotation_allowed(chain: &[Value], from: &str, to: &str) -> bool {
    chain.iter().any(|e| e["rotate"]["from"].as_str() == Some(from) && e["rotate"]["to"].as_str() == Some(to))
}
pub fn curl_bytes(url: &str, timeout_s: u64) -> Result<Vec<u8>, String> {
    let out = util::command("curl").args(["-sS", "-m", &timeout_s.to_string(), url]).output().map_err(|e| e.to_string())?;
    if !out.status.success() { return Err(String::from_utf8_lossy(&out.stderr).chars().take(200).collect::<String>()); }
    Ok(out.stdout)
}

/* ---------- 透明日志链校验（trust-lib 同算法） ---------- */
const TRUST_FIELDS: [&str; 6] = ["ts", "name", "version", "pubkey", "sha256", "rotate"];
fn trust_canon(e: &Value) -> String {
    TRUST_FIELDS.iter().map(|k| serde_json::to_string(e.get(*k).unwrap_or(&Value::Null)).unwrap_or_else(|_| "null".into())).collect::<Vec<_>>().join(",")
}
fn trust_entry_hash(prev: &str, e: &Value) -> String {
    sha256_hex(format!("{}|{}", prev, trust_canon(e)).as_bytes())
}
pub fn verify_chain(log: &[Value]) -> bool {
    let mut prev = String::new();
    for e in log {
        if e["prev"].as_str().unwrap_or("") != prev { return false; }
        if trust_entry_hash(&prev, e) != e["hash"].as_str().unwrap_or("") { return false; }
        prev = e["hash"].as_str().unwrap_or("").to_string();
    }
    true
}
pub fn diff_indexes(base: &Value, other: &Value) -> Vec<Value> {
    let mut drift = Vec::new();
    let bp = base["plugins"].as_object();
    let op = other["plugins"].as_object();
    let empty_map = serde_json::Map::new();
    let bp = bp.unwrap_or(&empty_map);
    let op = op.unwrap_or(&empty_map);
    for n in bp.keys() {
        let a = bp[n]["latest"]["distSha256"].as_str().filter(|s| !s.is_empty());
        let b = op.get(n).and_then(|v| v["latest"]["distSha256"].as_str()).filter(|s| !s.is_empty());
        if a != b { drift.push(json!({"plugin": n, "base": a, "there": b})); }
    }
    for n in op.keys() {
        if !bp.contains_key(n) {
            let b = op[n]["latest"]["distSha256"].as_str().filter(|s| !s.is_empty());
            drift.push(json!({"plugin": n, "extra": true, "base": null, "there": b}));
        }
    }
    drift
}

/* ---------- 市场 HTTP / 隔离状态 ---------- */
fn now_ms() -> i64 { runtime::now_ms() }
fn raw_market_token(app: &AppHandle) -> String {
    let st = app.state::<AppState>();
    let db = st.db.lock_rec();
    db.root["settings"]["market"]["token"].as_str().unwrap_or("").to_string()
}
fn market_headers(app: &AppHandle) -> Vec<(String, String)> {
    let tk = raw_market_token(app);
    if tk.is_empty() { Vec::new() } else { vec![util::header_pair("Authorization", &format!("Bearer {}", tk))] }
}
fn is_quarantined(app: &AppHandle, origin: &str) -> bool {
    let st = app.state::<AppState>();
    let mut q = st.market_quarantine.lock_rec();
    match q.get(origin).copied() {
        Some(until) => { if until <= now_ms() { q.remove(origin); false } else { true } }
        None => false,
    }
}
fn quarantine_origin(app: &AppHandle, origin: &str) -> i64 {
    let u = origin.trim_end_matches('/');
    if u.is_empty() { return 0; }
    let until = now_ms() + 30 * 60 * 1000;
    let st = app.state::<AppState>();
    st.market_quarantine.lock_rec().insert(u.to_string(), until);
    until
}
fn quarantine_list(app: &AppHandle) -> Vec<Value> {
    let st = app.state::<AppState>();
    let mut q = st.market_quarantine.lock_rec();
    let now = now_ms();
    q.retain(|_, until| *until > now);
    q.iter().map(|(url, until)| json!({"url": url, "until": until})).collect()
}
fn clear_quarantine(app: &AppHandle, clear: &Value) -> i64 {
    let st = app.state::<AppState>();
    let mut q = st.market_quarantine.lock_rec();
    if clear.as_bool() == Some(true) || clear.as_str() == Some("*") {
        let n = q.len() as i64;
        q.clear();
        return n;
    }
    let u = clear.as_str().unwrap_or("").trim_end_matches('/').to_string();
    if !u.is_empty() && q.remove(&u).is_some() { 1 } else { 0 }
}
fn active_origins(app: &AppHandle) -> Vec<String> {
    util::market_origins(app).into_iter().filter(|u| !is_quarantined(app, u)).collect()
}
fn url_pathname(u: &str) -> String {
    let without_scheme = match u.find("://") { Some(i) => &u[i + 3..], None => u };
    match without_scheme.find('/') { Some(i) => without_scheme[i..].to_string(), None => "/".to_string() }
}
fn resolve_url(base: &str, rel: &str) -> String {
    if rel.starts_with("http://") || rel.starts_with("https://") { return rel.to_string(); }
    if rel.starts_with('/') {
        if let Some(i) = base.find("://") {
            let rest = &base[i + 3..];
            let host_end = rest.find('/').unwrap_or(rest.len());
            return format!("{}{}", &base[..i + 3 + host_end], rel);
        }
    }
    let scheme_end = base.find("://").map(|x| x + 3).unwrap_or(0);
    match base.rfind('/') {
        Some(i) if i >= scheme_end && i > scheme_end => format!("{}/{}", &base[..i], rel),
        _ => format!("{}/{}", base, rel),
    }
}
fn fetch_any(app: &AppHandle, pathname: &str, timeout_s: u64) -> Result<Value, String> {
    let mut last_err = "no market origin".to_string();
    for base in active_origins(app) {
        let headers = market_headers(app);
        match util::curl_http_safe(app, "GET", &format!("{}{}", base, pathname), &headers, None, timeout_s, 2 * 1024 * 1024, false) {
            Ok((s, body)) if (200..300).contains(&s) => return serde_json::from_slice::<Value>(&body).map_err(|e| e.to_string()),
            Ok((s, _)) => last_err = format!("HTTP {}", s),
            Err(e) => last_err = e,
        }
    }
    Err(last_err)
}
fn fetch_buf_any(app: &AppHandle, u: &str) -> Option<Vec<u8>> {
    let mut cands = vec![u.to_string()];
    let pn = url_pathname(u);
    for base in active_origins(app) { cands.push(format!("{}{}", base, pn)); }
    for cand in cands {
        if !util::outbound_ok(app, &cand) { continue; }
        let headers = market_headers(app);
        if let Ok((s, body)) = util::curl_http_safe(app, "GET", &cand, &headers, None, 60, 2 * 1024 * 1024, false) {
            if (200..300).contains(&s) && body.len() <= 2 * 1024 * 1024 { return Some(body); }
        }
    }
    None
}

/* ---------- 插件目录扫描（plugin-service + plugin-verify-lib 语义） ---------- */
fn walk_plugin_files(dir: &std::path::Path) -> Vec<(String, String)> {
    let mut out = Vec::new();
    fn walk(d: &std::path::Path, rel: &str, out: &mut Vec<(String, String)>) {
        let rd = match std::fs::read_dir(d) { Ok(r) => r, Err(_) => return };
        for e in rd.flatten() {
            let name = e.file_name().to_string_lossy().to_string();
            let r = if rel.is_empty() { name.clone() } else { format!("{}/{}", rel, name) };
            let p = e.path();
            if p.is_dir() { walk(&p, &r, out); }
            else if r != "manifest.json" {
                if let Ok(b) = std::fs::read(&p) { out.push((r, sha256_hex(&b))); }
            }
        }
    }
    walk(dir, "", &mut out);
    out.sort_by(|a, b| a.0.cmp(&b.0));
    out
}
fn sha256_file(p: &std::path::Path) -> Option<String> { std::fs::read(p).ok().map(|b| sha256_hex(&b)) }
fn pkg_hash_of(files: &[(String, String)]) -> String {
    let mut sorted = files.to_vec();
    sorted.sort_by(|a, b| a.0.cmp(&b.0));
    let mut h = Sha256::new();
    for (p, s) in &sorted { h.update(format!("{}:{}\n", p, s).as_bytes()); }
    h.finalize().iter().map(|b| format!("{:02x}", b)).collect()
}
/* 返回 (status, signed, 需持久化的新 pin) */
fn verify_plugin_dir(dir: &std::path::Path, mf: &std::path::Path, manifest: &mut Value, pin: Option<&Value>) -> (String, bool, Option<Value>) {
    let manifest_hash = sha256_file(mf);
    let pin_pub = pin.and_then(|p| p["pub"].as_str()).unwrap_or("");
    let mf_changed = pin.and_then(|p| p["manifestHash"].as_str()).filter(|s| !s.is_empty()).map(|ph| manifest_hash.as_deref().map(|mh| mh != ph).unwrap_or(false)).unwrap_or(false);
    let files: Vec<(String, String)> = manifest["files"].as_array().map(|a| a.iter().filter_map(|f| {
        Some((f["path"].as_str()?.to_string(), f["sha256"].as_str()?.to_string()))
    }).collect()).unwrap_or_default();
    if files.is_empty() {
        let disk = walk_plugin_files(dir);
        if disk.is_empty() { return ("ok".into(), !pin_pub.is_empty(), None); }
        let disk_hash = pkg_hash_of(&disk);
        let bad_hash = pin.and_then(|p| p["hash"].as_str()).filter(|s| !s.is_empty()).map(|ph| ph != disk_hash).unwrap_or(false);
        if bad_hash || mf_changed { return ("tampered".into(), false, None); }
        let mf_files: Vec<Value> = disk.iter().map(|(p, s)| json!({"path": p, "sha256": s})).collect();
        if let Some(o) = manifest.as_object_mut() { o.insert("files".into(), json!(mf_files)); }
        let _ = std::fs::write(mf, serde_json::to_string_pretty(manifest).unwrap_or_default());
        let mf_after = sha256_file(mf);
        let new_pin = json!({"hash": disk_hash, "pub": if pin_pub.is_empty() { Value::Null } else { json!(pin_pub) }, "manifestHash": mf_after});
        return ("ok".into(), !pin_pub.is_empty(), Some(new_pin));
    }
    let pkg_hash = pkg_hash_of(&files);
    for (rel, sha) in &files {
        let p = dir.join(rel);
        if sha256_file(&p).as_deref() != Some(sha.as_str()) { return ("tampered".into(), false, None); }
    }
    if mf_changed { return ("tampered".into(), false, None); }
    match pin {
        None => {
            let new_pin = json!({"hash": pkg_hash, "pub": null, "manifestHash": manifest_hash});
            ("ok".into(), false, Some(new_pin))
        }
        Some(pv) => {
            if pv["hash"].as_str() != Some(pkg_hash.as_str()) { return ("tampered".into(), false, None); }
            let signed = pv["pub"].as_str().map(|s| !s.is_empty()).unwrap_or(false);
            if pv["manifestHash"].as_str().filter(|s| !s.is_empty()).is_none() {
                let new_pin = json!({"hash": pkg_hash, "pub": pv["pub"].clone(), "manifestHash": manifest_hash});
                return ("ok".into(), signed, Some(new_pin));
            }
            ("ok".into(), signed, None)
        }
    }
}
pub fn scan_plugins(app: &AppHandle) -> Vec<Value> {
    let dir = util::plugins_dir(app);
    let _ = std::fs::create_dir_all(&dir);
    let mut out = Vec::new();
    let mut entries: Vec<std::fs::DirEntry> = match std::fs::read_dir(&dir) { Ok(r) => r.flatten().collect(), Err(_) => return out };
    entries.sort_by_key(|e| e.file_name());
    let pins_snapshot: Value = { let st = app.state::<AppState>(); let db = st.db.lock_rec(); db.root["pluginPins"].clone() };
    let mut pin_updates: Vec<(String, Value)> = Vec::new();
    for ent in entries {
        let p = ent.path();
        let file = ent.file_name().to_string_lossy().to_string();
        if p.is_dir() {
            let mf = p.join("manifest.json");
            if !mf.exists() { continue; }
            let mut manifest: Value = match std::fs::read_to_string(&mf).ok().and_then(|s| serde_json::from_str(&s).ok()) {
                Some(v) => v, None => { out.push(json!({"name": ent.file_name().to_string_lossy(), "file": file, "status": "error"})); continue; }
            };
            let name = manifest["name"].as_str().filter(|s| !s.is_empty()).map(String::from).unwrap_or_else(|| ent.file_name().to_string_lossy().to_string());
            let perms: Vec<Value> = manifest["permissions"].as_array().map(|a| a.iter().filter(|x| x.as_str().map(|s| matches!(s, "ctx:env" | "net" | "fs:logs")).unwrap_or(false)).take(10).cloned().collect()).unwrap_or_default();
            let probe_cmd = manifest["probeCmd"].as_str().map(String::from);
            let pin = pins_snapshot.get(&name);
            let (status, signed, new_pin) = verify_plugin_dir(&p, &mf, &mut manifest, pin);
            if let Some(np) = new_pin { pin_updates.push((name.clone(), np)); }
            if status != "ok" { out.push(json!({"name": name, "file": file, "status": status})); continue; }
            out.push(json!({"name": name, "file": file, "status": "ok", "probeCmd": probe_cmd, "signed": signed, "perms": perms}));
        } else if file.ends_with(".js") {
            let name = file.trim_end_matches(".js").to_string();
            if !p.exists() { out.push(json!({"name": name, "file": file, "status": "error"})); continue; }
            let hash = match sha256_file(&p) { Some(h) => h, None => { out.push(json!({"name": name, "file": file, "status": "error"})); continue; } };
            let pin = pins_snapshot.get(&name);
            match pin {
                None => {
                    pin_updates.push((name.clone(), json!({"hash": hash, "pub": null})));
                    out.push(json!({"name": name, "file": file, "status": "ok", "probeCmd": null, "signed": false}));
                }
                Some(pv) => {
                    if pv["hash"].as_str() != Some(hash.as_str()) {
                        out.push(json!({"name": name, "file": file, "status": "tampered", "probeCmd": null}));
                    } else {
                        out.push(json!({"name": name, "file": file, "status": "ok", "probeCmd": null, "signed": pv["pub"].as_str().map(|s| !s.is_empty()).unwrap_or(false)}));
                    }
                }
            }
        }
    }
    if !pin_updates.is_empty() {
        let st = app.state::<AppState>();
        let mut db = st.db.lock_rec();
        if !db.root["pluginPins"].is_object() { db.root["pluginPins"] = json!({}); }
        let mut changed = false;
        for (name, pin) in pin_updates {
            if db.root["pluginPins"].get(&name) != Some(&pin) {
                db.root["pluginPins"][name] = pin;
                changed = true;
            }
        }
        if changed { let d = util::data_dir(app); st.persist_db(db, &d); }
    }
    out
}

/* ---------- 插件安装（plugins:install） ---------- */
fn valid_plugin_name(n: &str) -> bool {
    !n.is_empty() && n.len() <= 40 && n.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
}
fn safe_rel_path(p: &str) -> Option<String> {
    let norm = p.replace('\\', "/");
    if norm.contains("..") { return None; }
    let mut parts: Vec<&str> = Vec::new();
    for seg in norm.split('/') {
        if seg.is_empty() || seg == "." { continue; }
        if seg.contains(':') { return None; }
        parts.push(seg);
    }
    if parts.is_empty() { None } else { Some(parts.join("/")) }
}
pub fn install_plugin(app: &AppHandle, url: String, consent: bool) -> Value {
    let u = url.trim().to_string();
    let is_http = u.starts_with("http://") || u.starts_with("https://");
    if !is_http || !util::outbound_ok(app, &u) { return json!({"ok": false, "error": "请输入 http(s) 清单 URL"}); }
    let (status, body) = match util::curl_http_safe(app, "GET", &u, &[], None, 15, 2 * 1024 * 1024, false) {
        Ok(x) => x,
        Err(e) => return json!({"ok": false, "error": e}),
    };
    if !(200..300).contains(&status) { return json!({"ok": false, "error": format!("HTTP {}", status)}); }
    let man: Value = match serde_json::from_slice(&body) { Ok(v) => v, Err(e) => return json!({"ok": false, "error": e.to_string()}) };
    let name = man["name"].as_str().unwrap_or("").to_string();
    if !valid_plugin_name(&name) { return json!({"ok": false, "error": "清单格式无效"}); }
    if !as_truthy(&man["main"]) && !as_truthy(&man["probeCmd"]) { return json!({"ok": false, "error": "清单格式无效"}); }
    let perms: Vec<Value> = man["permissions"].as_array().map(|a| a.iter().filter_map(|x| {
        let s = x.as_str()?;
        if s.len() <= 30 && !s.is_empty() && s.chars().all(|c| c.is_ascii_lowercase() || c == '_') { Some(json!(s)) } else { None }
    }).take(10).collect()).unwrap_or_default();
    if !perms.is_empty() && !consent {
        return json!({"needsConsent": true, "permissions": perms});
    }
    let mkt = {
        let st = app.state::<AppState>();
        let db = st.db.lock_rec();
        db.root["settings"]["market"]["url"].as_str().unwrap_or("").trim().trim_end_matches('/').to_string()
    };
    let sig_pub_opt = man["signature"]["pubkey"].as_str().filter(|s| !s.is_empty()).map(String::from);
    if !mkt.is_empty() && util::outbound_ok(app, &mkt) {
        if let Some(sp) = &sig_pub_opt {
            if let Ok((ks, kb)) = util::curl_http_safe(app, "GET", &format!("{}/keys", mkt), &[], None, 6, 1024 * 1024, false) {
                if (200..300).contains(&ks) {
                    if let Ok(kj) = serde_json::from_slice::<Value>(&kb) {
                        if kj["revoked"].as_array().map(|a| a.iter().any(|x| x.as_str() == Some(sp.as_str()))).unwrap_or(false) {
                            return json!({"ok": false, "error": "签名公钥已被吊销"});
                        }
                    }
                }
            }
        }
        if let Ok((ls, lb)) = util::curl_http_safe(app, "GET", &format!("{}/log", mkt), &[], None, 6, 2 * 1024 * 1024, false) {
            if (200..300).contains(&ls) {
                if let Ok(lj) = serde_json::from_slice::<Value>(&lb) {
                    let log = lj["log"].as_array().cloned().unwrap_or_default();
                    if !verify_chain(&log) { return json!({"ok": false, "error": "信任链校验失败！"}); }
                    let on_chain = log.iter().any(|e| e["name"].as_str() == Some(name.as_str()) && (sig_pub_opt.is_none() || e["pubkey"].as_str() == sig_pub_opt.as_deref()));
                    if !on_chain && !log.is_empty() {
                        if sig_pub_opt.is_some() { return json!({"ok": false, "error": "签名公钥不在市场透明日志中（可能非该市场签发），已拒绝安装"}); }
                        util::audit(app, "plugin.offChain", &name);
                    }
                }
            }
        }
    }
    let mut verified = false;
    let mut pub_b64: Option<String> = None;
    let sig_obj = &man["signature"];
    if sig_obj.is_object() && sig_obj["algo"].as_str() == Some("ed25519") && sig_obj["pubkey"].as_str().map(|s| !s.is_empty()).unwrap_or(false) && sig_obj["sig"].as_str().map(|s| !s.is_empty()).unwrap_or(false) {
        if verify_manifest(&man) {
            verified = true;
            pub_b64 = sig_obj["pubkey"].as_str().map(String::from);
        } else {
            return json!({"ok": false, "error": "签名验证失败"});
        }
    }
    if pub_b64.is_none() && !consent {
        return json!({"needsConsent": true, "unsigned": true, "permissions": perms});
    }
    let multi = man["files"].as_array().map(|a| !a.is_empty()).unwrap_or(false);
    if !multi {
        let du = man["dist"]["url"].as_str().unwrap_or("");
        let du_http = du.starts_with("http://") || du.starts_with("https://");
        let sha = man["dist"]["sha256"].as_str().unwrap_or("");
        if !du_http || sha.len() != 64 || !sha.chars().all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase()) {
            return json!({"ok": false, "error": "清单格式无效"});
        }
    }
    let pin_before: Option<Value> = { let st = app.state::<AppState>(); let db = st.db.lock_rec(); db.root["pluginPins"].get(&name).cloned() };
    let pin_checks = |hash: &str, consent: bool| -> Option<Value> {
        if let Some(pin) = &pin_before {
            let pin_pub = pin["pub"].as_str().unwrap_or("");
            if !pin_pub.is_empty() && pub_b64.is_some() && pub_b64.as_deref() != Some(pin_pub) {
                return Some(json!({"ok": false, "error": "签名公钥变更（拒绝升级）"}));
            }
            if pin_pub.is_empty() && pub_b64.is_some() && !consent {
                return Some(json!({"needsConsent": true, "keyChange": true, "permissions": perms}));
            }
            let pin_hash = pin["hash"].as_str().unwrap_or("");
            if pin_pub.is_empty() && !pin_hash.is_empty() && pin_hash != hash {
                return Some(json!({"ok": false, "error": "指纹不匹配"}));
            }
        }
        None
    };
    let persist_pin = |hash: &str| {
        let st = app.state::<AppState>();
        let mut db = st.db.lock_rec();
        if !db.root["pluginPins"].is_object() { db.root["pluginPins"] = json!({}); }
        db.root["pluginPins"][&name] = json!({"hash": hash, "pub": pub_b64.as_ref().map(|p| json!(p)).unwrap_or(Value::Null)});
        let d = util::data_dir(app);
        st.persist_db(db, &d);
    };
    let plugins_dir = util::plugins_dir(app);
    let _ = std::fs::create_dir_all(&plugins_dir);
    let mut pkg_hash = String::new();
    let mut single_buf: Option<Vec<u8>> = None;
    let mut single_hash = String::new();
    if multi {
        let mut written: Vec<(String, Vec<u8>)> = Vec::new();
        for f in man["files"].as_array().cloned().unwrap_or_default() {
            let fp = f["path"].as_str().unwrap_or("");
            let fsha = f["sha256"].as_str().unwrap_or("");
            if fp.is_empty() || fsha.len() != 64 || !fsha.chars().all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase()) || safe_rel_path(fp).is_none() {
                return json!({"ok": false, "error": "清单格式无效"});
            }
            let frel = f["url"].as_str().filter(|s| !s.is_empty()).unwrap_or(fp);
            let fu = resolve_url(&u, frel);
            if !util::outbound_ok(app, &fu) { return json!({"ok": false, "error": "请输入 http(s) 清单 URL"}); }
            let (fs, fb) = match util::curl_http_safe(app, "GET", &fu, &[], None, 60, 2 * 1024 * 1024, false) {
                Ok(x) => x,
                Err(e) => {
                    let low = e.to_lowercase();
                    if low.contains("too large") || low.contains("file size") { return json!({"ok": false, "error": "插件文件超过 2MB"}); }
                    return json!({"ok": false, "error": e});
                }
            };
            if !(200..300).contains(&fs) { return json!({"ok": false, "error": format!("HTTP {}", fs)}); }
            if fb.len() > 2 * 1024 * 1024 { return json!({"ok": false, "error": "插件文件超过 2MB"}); }
            if sha256_hex(&fb) != fsha { return json!({"ok": false, "error": "文件哈希与清单不符"}); }
            written.push((fp.to_string(), fb));
        }
        let meta: Vec<(String, String)> = written.iter().map(|(p, b)| (p.clone(), sha256_hex(b))).collect();
        pkg_hash = pkg_hash_of(&meta);
        if let Some(err) = pin_checks(&pkg_hash, consent) { return err; }
        persist_pin(&pkg_hash);
        let dd = plugins_dir.join(&name);
        let _ = std::fs::remove_dir_all(&dd);
        for (p, b) in &written {
            let rel = match safe_rel_path(p) { Some(r) => r, None => return json!({"ok": false, "error": "清单格式无效"}) };
            let dest = dd.join(&rel);
            if let Some(parent) = dest.parent() { let _ = std::fs::create_dir_all(parent); }
            if !dest.starts_with(&dd) { return json!({"ok": false, "error": "清单格式无效"}); }
            let _ = std::fs::write(&dest, b);
        }
        let mut mf = serde_json::Map::new();
        mf.insert("name".into(), json!(name));
        mf.insert("version".into(), json!(man["version"].as_str().filter(|s| !s.is_empty()).unwrap_or("1.0.0")));
        if !man["main"].is_null() { mf.insert("main".into(), man["main"].clone()); }
        if !man["probeCmd"].is_null() { mf.insert("probeCmd".into(), man["probeCmd"].clone()); }
        mf.insert("files".into(), Value::Array(written.iter().map(|(p, b)| json!({"path": p, "sha256": sha256_hex(b)})).collect()));
        let _ = std::fs::write(dd.join("manifest.json"), serde_json::to_string_pretty(&Value::Object(mf)).unwrap_or_default());
    } else {
        let rel = man["dist"]["url"].as_str().unwrap_or("");
        let du = resolve_url(&u, rel);
        let buf = match fetch_buf_any(app, &du) { Some(b) => b, None => return json!({"ok": false, "error": format!("HTTP fetch failed: {}", rel)}) };
        single_hash = sha256_hex(&buf);
        if single_hash != man["dist"]["sha256"].as_str().unwrap_or("") { return json!({"ok": false, "error": "文件哈希与清单不符"}); }
        if let Some(err) = pin_checks(&single_hash, consent) { return err; }
        persist_pin(&single_hash);
        single_buf = Some(buf.clone());
        if as_truthy(&man["main"]) {
            let _ = std::fs::write(plugins_dir.join(format!("{}.js", name)), &buf);
        } else {
            let dd = plugins_dir.join(&name);
            let _ = std::fs::create_dir_all(&dd);
            let mut mf = serde_json::Map::new();
            mf.insert("name".into(), json!(name));
            if !man["probeCmd"].is_null() { mf.insert("probeCmd".into(), man["probeCmd"].clone()); }
            mf.insert("version".into(), json!(man["version"].as_str().filter(|s| !s.is_empty()).unwrap_or("1.0.0")));
            let _ = std::fs::write(dd.join("manifest.json"), serde_json::to_string_pretty(&Value::Object(mf)).unwrap_or_default());
        }
    }
    let version = man["version"].as_str().filter(|s| !s.is_empty()).unwrap_or("1.0.0").to_string();
    let main_sha = if multi { pkg_hash.clone() } else { single_hash.clone() };
    let mut closure = vec![json!({"name": name, "version": version, "sha256": main_sha, "manifestUrl": u, "range": "*"})];
    if let Some(deps) = man["deps"].as_array().filter(|a| !a.is_empty()) {
        let mut available: HashMap<String, Vec<String>> = HashMap::new();
        let mut manifest_of: HashMap<String, Value> = HashMap::new();
        let mut manifest_url_of: HashMap<String, String> = HashMap::new();
        let mut wants: Vec<(String, String)> = Vec::new();
        let dep_missing = |dn: &str| json!({"ok": false, "error": format!("依赖 {} 在市场不存在", dn)});
        for d in deps {
            let dn = d["name"].as_str().unwrap_or("").to_string();
            let dr = d["range"].as_str().filter(|s| !s.is_empty()).unwrap_or("*").to_string();
            wants.push((dn.clone(), dr.clone()));
            let vr = match fetch_any(app, &format!("/plugins/{}/versions", util::url_encode(&dn)), 8) {
                Ok(v) => v, Err(_) => return dep_missing(&dn),
            };
            let varr = vr["versions"].as_array().cloned().unwrap_or_default();
            let vers: Vec<String> = varr.iter().filter_map(|x| x["version"].as_str().filter(|s| !s.is_empty()).map(String::from)).collect();
            if vers.is_empty() { return dep_missing(&dn); }
            available.insert(dn.clone(), vers.clone());
            let mut cands: Vec<String> = vers.iter().filter(|v| util::satisfies(v, &dr)).cloned().collect();
            cands.sort_by(|a, b| util::cmp_vers(a, b));
            let best = match cands.pop() { Some(v) => v, None => return dep_missing(&dn) };
            let idx = varr.iter().find(|x| x["version"].as_str() == Some(best.as_str())).cloned().unwrap_or(json!({}));
            let mu = idx["manifestUrl"].as_str().unwrap_or("").to_string();
            let dep_man: Option<Value> = if !mu.is_empty() && util::outbound_ok(app, &mu) {
                util::curl_http_safe(app, "GET", &mu, &market_headers(app), None, 8, 2 * 1024 * 1024, false).ok().and_then(|(s, b)| {
                    if (200..300).contains(&s) { serde_json::from_slice(&b).ok() } else { None }
                })
            } else { None };
            let dm = match dep_man { Some(m) => m, None => return dep_missing(&dn) };
            if !dm["dist"].is_object() || !as_truthy(&dm["dist"]["sha256"]) { return dep_missing(&dn); }
            let actual_ver = dm["version"].as_str().filter(|s| !s.is_empty()).map(String::from).unwrap_or(best);
            available.insert(dn.clone(), vec![actual_ver]);
            manifest_url_of.insert(dn.clone(), mu);
            manifest_of.insert(dn, dm);
        }
        let deps_of = |nm: &str| -> Vec<(String, String)> {
            manifest_of.get(nm).and_then(|m| m["deps"].as_array()).map(|a| a.iter().filter_map(|d| {
                Some((d["name"].as_str()?.to_string(), d["range"].as_str().filter(|s| !s.is_empty()).unwrap_or("*").to_string()))
            }).collect()).unwrap_or_default()
        };
        let plan = match util::resolve_deps(&available, &wants, &deps_of) {
            Ok(p) => p,
            Err(e) => return json!({"ok": false, "error": e}),
        };
        for (item_name, item_version) in plan {
            if !valid_plugin_name(&item_name) { return json!({"ok": false, "error": "清单格式无效"}); }
            let dm = match manifest_of.get(&item_name) { Some(m) => m.clone(), None => continue };
            let durl = resolve_url(&u, dm["dist"]["url"].as_str().unwrap_or(""));
            let want_sha = dm["dist"]["sha256"].as_str().unwrap_or("").to_string();
            let buf2 = match fetch_buf_any(app, &durl) { Some(b) => b, None => return json!({"ok": false, "error": format!("文件哈希与清单不符 (dep {})", item_name)}) };
            if sha256_hex(&buf2) != want_sha { return json!({"ok": false, "error": format!("文件哈希与清单不符 (dep {})", item_name)}); }
            let _ = std::fs::write(plugins_dir.join(format!("{}.js", item_name)), &buf2);
            {
                let st = app.state::<AppState>();
                let mut db = st.db.lock_rec();
                if !db.root["pluginPins"].is_object() { db.root["pluginPins"] = json!({}); }
                db.root["pluginPins"][&item_name] = json!({"hash": want_sha, "pub": dm["signature"]["pubkey"].as_str(), "perms": []});
                let d = util::data_dir(app);
                st.persist_db(db, &d);
            }
            let mc = util::market_cache_dir(app);
            let _ = std::fs::create_dir_all(&mc);
            let _ = std::fs::write(mc.join(format!("{}-{}.js", item_name, item_version)), &buf2);
            let murl = manifest_url_of.get(&item_name).filter(|s| !s.is_empty()).cloned().unwrap_or_else(|| dm["dist"]["url"].as_str().unwrap_or("").to_string());
            closure.push(json!({"name": item_name, "version": item_version, "sha256": want_sha, "manifestUrl": murl, "range": "*"}));
        }
    }
    let mc = util::market_cache_dir(app);
    let _ = std::fs::create_dir_all(&mc);
    if !multi {
        if let Some(b) = &single_buf {
            let _ = std::fs::write(mc.join(format!("{}-{}.js", name, version)), b);
        }
    }
    let lock = json!({"schema": 2, "ts": now_ms(), "entries": closure});
    let _ = std::fs::write(plugins_dir.join(format!("{}-lock.json", name)), serde_json::to_string_pretty(&lock).unwrap_or_default());
    let _ = scan_plugins(app);
    let detail = format!("{}{}{}{}", name, if verified { " (signed)" } else { " (unsigned)" }, if multi { " multi" } else { "" },
        if closure.len() > 1 { format!(" deps={}", closure.len() - 1) } else { String::new() });
    util::audit(app, "plugin.install", &detail);
    if as_truthy(&man["deprecated"]) { util::audit(app, "plugin.deprecated", &name); }
    json!({"ok": true, "name": name, "signed": verified, "unsigned": !as_truthy(&man["signature"]),
        "deprecated": if man["deprecated"].is_null() { Value::Null } else { man["deprecated"].clone() }})
}
pub fn install(app: &AppHandle, manifest_url: &str, consent: Option<bool>) -> Value {
    install_plugin(app, manifest_url.to_string(), consent.unwrap_or(false))
}

/* ---------- 离线安装（plugins:installFromLock） ---------- */
pub fn install_from_lock(app: &AppHandle, p_raw: Value) -> Value {
    let p = util::sanitize_value(&p_raw);
    let name = p["name"].as_str().unwrap_or("").to_string();
    if !valid_plugin_name(&name) { return json!({"ok": false, "error": "清单格式无效"}); }
    let plugins_dir = util::plugins_dir(app);
    let lock_path = plugins_dir.join(format!("{}-lock.json", name));
    let mut lock: Value = match std::fs::read_to_string(&lock_path).ok().and_then(|s| serde_json::from_str(&s).ok()) {
        Some(v) => v, None => return json!({"ok": false, "error": "no lock"}),
    };
    let orig_entries = lock["entries"].as_array().cloned().unwrap_or_default();
    let mut new_entries: Vec<Value> = Vec::new();
    for en in &orig_entries {
        let mut e = en.clone();
        if !as_truthy(e.get("range").unwrap_or(&Value::Null)) {
            if let Some(o) = e.as_object_mut() { o.insert("range".into(), json!("*")); }
        }
        new_entries.push(e);
    }
    let changed = orig_entries != new_entries || lock["schema"].as_i64() != Some(2);
    if changed {
        lock["schema"] = json!(2);
        lock["entries"] = json!(new_entries);
        let _ = std::fs::write(&lock_path, serde_json::to_string_pretty(&lock).unwrap_or_default());
        util::audit(app, "plugin.lockMigrated", &name);
    }
    let entries = lock["entries"].as_array().cloned().unwrap_or_default();
    let mut miss: Vec<String> = Vec::new();
    let mut bufs: Vec<(String, Vec<u8>)> = Vec::new();
    for en in &entries {
        let en_name = en["name"].as_str().unwrap_or("").to_string();
        let en_ver = en["version"].as_str().unwrap_or("").to_string();
        let en_sha = en["sha256"].as_str().unwrap_or("").to_string();
        if !valid_plugin_name(&en_name) { return json!({"ok": false, "error": "清单格式无效"}); }
        let cache = util::market_cache_dir(app).join(format!("{}-{}.js", en_name, en_ver));
        let ok = std::fs::read(&cache).ok().filter(|b| sha256_hex(b) == en_sha);
        match ok {
            Some(b) => bufs.push((en_name, b)),
            None => miss.push(en_name),
        }
    }
    if !miss.is_empty() {
        return json!({"ok": false, "error": format!("离线缓存缺失：{}（需联网安装一次）", miss.join("、"))});
    }
    let _ = std::fs::create_dir_all(&plugins_dir);
    for (en_name, b) in &bufs {
        let _ = std::fs::write(plugins_dir.join(format!("{}.js", en_name)), b);
    }
    let _ = scan_plugins(app);
    util::audit(app, "plugin.installOffline", &name);
    json!({"ok": true, "entries": entries.len()})
}

/* ---------- 市场：索引/更新/透明日志/镜像巡检/隔离 ---------- */
fn market_base(app: &AppHandle) -> String {
    let st = app.state::<AppState>();
    let db = st.db.lock_rec();
    db.root["settings"]["market"]["url"].as_str().unwrap_or("").trim().trim_end_matches('/').to_string()
}
pub fn market_list(app: &AppHandle) -> Value {
    let u = market_base(app);
    if u.is_empty() { return json!({"ok": false, "error": "请先在设置中填写市场地址"}); }
    if !util::outbound_ok(app, &u) { return json!({"ok": false, "error": "市场 URL 不允许（协议须 http/https 且不含凭据）"}); }
    match util::curl_http_safe(app, "GET", &format!("{}/plugins", u), &[], None, 8, 2 * 1024 * 1024, false) {
        Ok((s, b)) if (200..300).contains(&s) => {
            let index: Value = match serde_json::from_slice(&b) { Ok(v) => v, Err(e) => return json!({"ok": false, "error": e.to_string()}) };
            let mut revoked = Vec::new();
            if let Ok((ks, kb)) = util::curl_http_safe(app, "GET", &format!("{}/keys", u), &[], None, 5, 1024 * 1024, false) {
                if (200..300).contains(&ks) {
                    if let Ok(kj) = serde_json::from_slice::<Value>(&kb) {
                        revoked = kj["revoked"].as_array().cloned().unwrap_or_default();
                    }
                }
            }
            json!({"ok": true, "index": index, "revoked": revoked})
        }
        Ok((s, _)) => json!({"ok": false, "error": format!("HTTP {}", s)}),
        Err(e) => json!({"ok": false, "error": e}),
    }
}
pub fn market_check(app: &AppHandle) -> Value {
    let u = market_base(app);
    if u.is_empty() { return json!({"ok": false, "error": "请先在设置中填写市场地址"}); }
    if !util::outbound_ok(app, &u) { return json!({"ok": false, "error": "市场 URL 不允许（协议须 http/https 且不含凭据）"}); }
    let pins: Vec<(String, String)> = {
        let st = app.state::<AppState>();
        let db = st.db.lock_rec();
        db.root["pluginPins"].as_object().map(|m| m.iter().filter_map(|(n, p)| {
            if p["hash"].as_str().map(|s| !s.is_empty()).unwrap_or(false) { Some((n.clone(), p["hash"].as_str().unwrap_or("").to_string())) } else { None }
        }).collect()).unwrap_or_default()
    };
    if pins.is_empty() { return json!({"ok": true, "updates": [], "failed": [], "unreachable": false}); }
    let mut updates = Vec::new();
    let mut failed = Vec::new();
    let mut reachable = false;
    for (name, hash) in &pins {
        let url = format!("{}/plugins/{}/latest?h={}", u, util::url_encode(name), hash);
        match util::curl_http_safe(app, "GET", &url, &[], None, 8, 1024 * 1024, false) {
            Ok((s, b)) => {
                if !(200..300).contains(&s) {
                    if s != 404 { failed.push(json!(name)); }
                    continue;
                }
                reachable = true;
                if let Ok(j) = serde_json::from_slice::<Value>(&b) {
                    if as_truthy(&j["update"]) {
                        updates.push(json!({"name": name, "latest": j["latest"], "manifestUrl": j["manifestUrl"]}));
                    }
                }
            }
            Err(_) => failed.push(json!(name)),
        }
    }
    let unreachable = !reachable && failed.len() == pins.len();
    json!({"ok": true, "updates": updates, "failed": failed, "unreachable": unreachable})
}
pub fn market_verify_chain(app: &AppHandle) -> Value {
    let u = market_base(app);
    if u.is_empty() { return json!({"ok": false, "error": "请先在设置中填写市场地址"}); }
    if !util::outbound_ok(app, &u) { return json!({"ok": false, "error": "市场 URL 不允许（协议须 http/https 且不含凭据）"}); }
    let witness = { let st = app.state::<AppState>(); let db = st.db.lock_rec(); db.root["settings"]["market"]["witness"].as_str().unwrap_or("").trim().trim_end_matches('/').to_string() };
    let (ls, lb) = match util::curl_http_safe(app, "GET", &format!("{}/log", u), &[], None, 8, 2 * 1024 * 1024, false) {
        Ok(x) => x, Err(e) => return json!({"ok": false, "error": e}),
    };
    if !(200..300).contains(&ls) { return json!({"ok": false, "error": format!("HTTP {}", ls)}); }
    let j: Value = match serde_json::from_slice(&lb) { Ok(v) => v, Err(e) => return json!({"ok": false, "error": e.to_string()}) };
    let log = j["log"].as_array().cloned().unwrap_or_default();
    let valid = verify_chain(&log);
    let mut witness_ok = Value::Null;
    if !witness.is_empty() && valid && !log.is_empty() {
        if !util::outbound_ok(app, &witness) {
            witness_ok = json!(false);
        } else {
        match util::curl_http_safe(app, "GET", &format!("{}/witness/{}", witness, util::url_encode(&u)), &[], None, 6, 1024 * 1024, false) {
            Ok((ws, wb)) if (200..300).contains(&ws) => {
                if let Ok(wj) = serde_json::from_slice::<Value>(&wb) {
                    let head = &log[log.len() - 1]["hash"];
                    witness_ok = json!(wj["head"] == *head);
                } else { witness_ok = json!(false); }
            }
            _ => witness_ok = json!(false),
        }
        }
    }
    json!({"ok": true, "valid": valid, "witnessOk": witness_ok, "length": log.len()})
}
fn selfcheck_against_chain(app: &AppHandle, base: &str) -> Value {
    let index: Value;
    let log: Vec<Value>;
    match util::curl_http_safe(app, "GET", &format!("{}/plugins", base), &[], None, 8, 2 * 1024 * 1024, false) {
        Ok((s, b)) if (200..300).contains(&s) => {
            index = match serde_json::from_slice(&b) { Ok(v) => v, Err(e) => return json!({"ok": false, "error": e.to_string()}) };
        }
        Ok((s, _)) => return json!({"ok": false, "error": format!("HTTP {}", s)}),
        Err(e) => return json!({"ok": false, "error": e}),
    }
    match util::curl_http_safe(app, "GET", &format!("{}/log", base), &[], None, 8, 2 * 1024 * 1024, false) {
        Ok((s, b)) if (200..300).contains(&s) => {
            log = serde_json::from_slice::<Value>(&b).ok().and_then(|j| j["log"].as_array().cloned()).unwrap_or_default();
        }
        Ok((s, _)) => return json!({"ok": false, "error": format!("HTTP {}", s)}),
        Err(e) => return json!({"ok": false, "error": e}),
    }
    let valid = verify_chain(&log);
    let mut chain_by: HashMap<String, Value> = HashMap::new();
    for e in &log {
        if let Some(n) = e["name"].as_str() { if n != "__rotate__" { chain_by.insert(n.to_string(), e.clone()); } }
    }
    let bp = index["plugins"].as_object().cloned().unwrap_or_default();
    let mut drift = Vec::new();
    for (n, pv) in &bp {
        let latest = &pv["latest"];
        let ce = chain_by.get(n);
        let base_sha = latest["distSha256"].as_str().filter(|s| !s.is_empty());
        let there_sha = ce.and_then(|e| e["sha256"].as_str());
        let mismatch_sha = there_sha != base_sha;
        let ver_mismatch = latest["version"].as_i64().is_some() || latest["version"].is_string() || latest["version"].is_f64();
        let ver_bad = ver_mismatch && latest["version"] != ce.map(|e| e["version"].clone()).unwrap_or(Value::Null);
        if ce.is_none() || mismatch_sha || ver_bad {
            drift.push(json!({"plugin": n, "base": base_sha, "there": there_sha}));
        }
    }
    for (n, ce) in &chain_by {
        if !bp.contains_key(n) {
            drift.push(json!({"plugin": n, "extra": true, "base": null, "there": ce["sha256"].as_str()}));
        }
    }
    if !drift.is_empty() {
        let names: Vec<&str> = drift.iter().take(20).filter_map(|d| d["plugin"].as_str()).collect();
        util::audit(app, "market.mirrorDrift", &format!("{} selfcheck ({}): {}", base, drift.len(), names.join(",")));
        util::send_webhook(app, "market.mirrorDrift", "", &format!("检测到 {} 处镜像漂移（详见控制台/审计）", drift.len()));
    }
    json!({"ok": true, "selfcheck": true, "base": base, "valid": valid, "drifted": drift.len(), "drift": drift,
        "mirrors": [], "newlyQuarantined": [], "quarantine": quarantine_list(app)})
}
pub fn market_mirror_check(app: &AppHandle) -> Value {
    let all = util::market_origins(app);
    if all.is_empty() { return json!({"ok": false, "error": "请先在设置中填写市场地址"}); }
    if all.len() < 2 { return selfcheck_against_chain(app, &all[0]); }
    let active: Vec<String> = all.iter().filter(|u| !is_quarantined(app, u)).cloned().collect();
    let base = active.first().cloned().unwrap_or_else(|| all[0].clone());
    let base_index: Value = match util::curl_http_safe(app, "GET", &format!("{}/plugins", base), &[], None, 8, 2 * 1024 * 1024, false) {
        Ok((s, b)) if (200..300).contains(&s) => match serde_json::from_slice(&b) { Ok(v) => v, Err(e) => return json!({"ok": false, "error": e.to_string()}) },
        Ok((s, _)) => return json!({"ok": false, "error": format!("HTTP {}", s)}),
        Err(e) => return json!({"ok": false, "error": e}),
    };
    let mut mirrors = Vec::new();
    let mut newly: Vec<String> = Vec::new();
    let mut total: i64 = 0;
    for url in all.iter().skip(1) {
        if is_quarantined(app, url) {
            mirrors.push(json!({"url": url, "ok": false, "skipped": true, "quarantined": true, "drifted": 0, "drift": []}));
            continue;
        }
        match util::curl_http_safe(app, "GET", &format!("{}/plugins", url), &[], None, 8, 2 * 1024 * 1024, false) {
            Ok((s, b)) if (200..300).contains(&s) => {
                let idx: Value = match serde_json::from_slice(&b) { Ok(v) => v, Err(e) => { mirrors.push(json!({"url": url, "ok": false, "error": e.to_string(), "drifted": 0, "drift": []})); continue; } };
                let drift = diff_indexes(&base_index, &idx);
                total += drift.len() as i64;
                let mut quarantined = false;
                if !drift.is_empty() {
                    let names: Vec<&str> = drift.iter().take(20).filter_map(|d| d["plugin"].as_str()).collect();
                    util::audit(app, "market.mirrorDrift", &format!("{} ({}): {}", url, drift.len(), names.join(",")));
                    if drift.len() > 10 {
                        quarantine_origin(app, url);
                        newly.push(url.clone());
                        quarantined = true;
                        util::audit(app, "market.mirrorQuarantine", url);
                    }
                }
                mirrors.push(json!({"url": url, "ok": true, "drifted": drift.len(), "drift": drift, "quarantined": quarantined}));
            }
            Ok((s, _)) => mirrors.push(json!({"url": url, "ok": false, "error": format!("HTTP {}", s), "drifted": 0, "drift": []})),
            Err(e) => mirrors.push(json!({"url": url, "ok": false, "error": e, "drifted": 0, "drift": []})),
        }
    }
    if total > 0 { util::send_webhook(app, "market.mirrorDrift", "", &format!("检测到 {} 处镜像漂移（详见控制台/审计）", total)); }
    json!({"ok": true, "selfcheck": false, "base": base, "drifted": total, "mirrors": mirrors,
        "newlyQuarantined": newly, "quarantine": quarantine_list(app)})
}
pub fn market_quarantine(app: &AppHandle, p_raw: Value) -> Value {
    let p = util::sanitize_value(&p_raw);
    let clear = p.get("clear").cloned().unwrap_or(Value::Null);
    let mut cleared = 0i64;
    if as_truthy(&clear) {
        cleared = clear_quarantine(app, &clear);
        if cleared > 0 {
            let tag = if clear.as_bool() == Some(true) { "*".to_string() } else { clear.as_str().unwrap_or("").to_string() };
            util::audit(app, "market.quarantineCleared", &tag);
        }
    }
    json!({"ok": true, "cleared": cleared, "list": quarantine_list(app)})
}

/* [N80] 市场镜像定时巡检（对齐 market-service syncWatch：settings.market.watch 驱动，15 分钟周期） */
pub fn start_market_watch(app: AppHandle) {
    tauri::async_runtime::spawn(async move {
        const PERIOD_MS: i64 = 15 * 60 * 1000;
        let mut armed = false;
        let mut last_run: i64 = 0;
        loop {
            tokio::time::sleep(std::time::Duration::from_secs(10)).await;
            let enabled = {
                let st = app.state::<AppState>();
                let db = st.db.lock_rec();
                db.root["settings"]["market"]["watch"].as_bool().unwrap_or(false)
            };
            if !enabled { armed = false; last_run = 0; continue; }
            let now = runtime::now_ms();
            if !armed { armed = true; last_run = now; continue; }
            if now - last_run < PERIOD_MS { continue; }
            last_run = now;
            let app2 = app.clone();
            let _ = tauri::async_runtime::spawn_blocking(move || { let _ = market_mirror_check(&app2); });
        }
    });
}

/* ---------- B4 离线队列（文件型，纯函数可测） ---------- */
pub fn queue_push(q: &mut Vec<Value>, target: &str, err: &str) {
    q.retain(|x| x["target"].as_str() != Some(target));
    q.push(json!({"target": target, "ts": runtime::now_ms(), "error": err}));
}
#[tauri::command]
pub fn market_install_b3(app: AppHandle, manifest_url: String, consent: Option<bool>) -> Value {
    crate::market::install(&app, &manifest_url, consent)
}

#[cfg(test)]
mod tests {
    use super::*;
    use ed25519_dalek::Signer;
    #[test]
    fn canonical_sorted() {
        let v: Value = serde_json::from_str(r#"{"b":1,"a":[2,{"z":1,"y":2}]}"#).unwrap();
        assert_eq!(canonical(&v), r#"{"a":[2,{"y":2,"z":1}],"b":1}"#);
    }
    #[test]
    fn sign_verify_roundtrip() {
        use ed25519_dalek::SigningKey;
        let sk = SigningKey::from_bytes(&[7u8; 32]);
        let mut man: Value = serde_json::from_str(r#"{"name":"p","dist":{"sha256":"x"}}"#).unwrap();
        let sig = sk.sign(canonical(&man).as_bytes());
        use base64::Engine;
        man["signature"] = json!({"algo":"ed25519",
            "pubkey": base64::engine::general_purpose::STANDARD.encode(sk.verifying_key().to_bytes()),
            "sig": base64::engine::general_purpose::STANDARD.encode(sig.to_bytes())});
        assert!(verify_manifest(&man));
        man["name"] = json!("evil");
        assert!(!verify_manifest(&man));
    }
    #[test]
    fn rotation_gate() {
        let chain: Vec<Value> = vec![serde_json::from_str(r#"{"rotate":{"from":"k1","to":"k2"}}"#).unwrap()];
        assert!(rotation_allowed(&chain, "k1", "k2"));
        assert!(!rotation_allowed(&chain, "k1", "k3"));
    }
    #[test]
    fn trust_chain_matches_js_algorithm() {
        /* 与 scripts/trust-lib.js appendEntry 同算法手工构造两条链 */
        let e1 = json!({"ts": 1, "name": "a", "version": "1.0.0", "pubkey": null, "sha256": "abc", "rotate": null});
        let h1 = trust_entry_hash("", &e1);
        let mut ent1 = e1.clone();
        ent1["prev"] = json!("");
        ent1["hash"] = json!(h1);
        let e2 = json!({"ts": 2, "name": "b", "version": "2.0.0", "pubkey": "pk", "sha256": "def", "rotate": null});
        let h2 = trust_entry_hash(&h1, &e2);
        let mut ent2 = e2.clone();
        ent2["prev"] = json!(h1);
        ent2["hash"] = json!(h2);
        let log = vec![ent1, ent2];
        assert!(verify_chain(&log));
        let mut bad = log.clone();
        bad[1]["sha256"] = json!("zzz");
        assert!(!verify_chain(&bad));
    }
    #[test]
    fn diff_indexes_shape() {
        let base = json!({"plugins": {"a": {"latest": {"distSha256": "x"}}, "b": {"latest": {"distSha256": "y"}}}});
        let other = json!({"plugins": {"a": {"latest": {"distSha256": "x"}}, "c": {"latest": {"distSha256": "z"}}}});
        let d = diff_indexes(&base, &other);
        assert_eq!(d.len(), 2);
        assert!(d.iter().any(|x| x["plugin"] == "b" && x["base"] == "y" && x["there"].is_null()));
        assert!(d.iter().any(|x| x["plugin"] == "c" && x["extra"] == true));
    }
}
#[cfg(test)]
mod q_tests {
    #[test]
    fn push_replaces() {
        let mut q = vec![];
        super::queue_push(&mut q, "git", "e1");
        super::queue_push(&mut q, "git", "e2");
        assert_eq!(q.len(), 1);
        assert_eq!(q[0]["error"], "e2");
    }
}
