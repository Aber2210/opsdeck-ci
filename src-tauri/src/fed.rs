use crate::AppState;
use crate::core::MutexExt;
use hmac::{Mac, Hmac};
use serde_json::{json, Value};
use sha2::Sha256;
use std::collections::HashMap;
use std::net::UdpSocket;
use std::sync::Mutex;
use std::time::Duration;
use crate::runtime::now_ms;
use tauri::{AppHandle, Manager};
pub struct FedState {
    pub leases: Mutex<HashMap<String, (String, i64)>>,                        // leaseKey(domain|sid) -> (holder, expiresAt)
    pub peers: Mutex<HashMap<String, (String, String, String, Option<u64>, i64)>>,  // id -> (name,host,version,apiPort,lastSeen)
    pub seen_alerts: Mutex<Vec<String>>,                                     // lsm-alert 去重键（保序，<=500→300）
}
/// 与 Node 端 fedMac 一致：HMAC-SHA256 全长 64 hex（[F-04] 原截前 8 字节 16 hex，与 Node 侧
/// crypto.createHmac('sha256',secret).update(core).digest('hex') 不等长，跨端互验恒败）
pub fn fed_mac(secret: &str, core: &str) -> String {
    type H = Hmac<Sha256>;
    let mut h = match H::new_from_slice(secret.as_bytes()) { Ok(h) => h, Err(_) => return String::new() };   /* HMAC 接受任意长度密钥，Err 不可达；失败关闭返回空串 */
    h.update(core.as_bytes());
    let out = h.finalize().into_bytes();
    out.iter().map(|b| format!("{:02x}", b)).collect()
}
pub fn fed_verify(m: &serde_json::Value, secret: &str) -> bool {
    // [F-04] 与 Node main.js fedVerify 空密钥分支语义一致：仅放行 discover 类 gossip（app==="lsm"），
    // claim/alert 一律拒绝——原 return true 对所有消息开放，同网段可伪造租约抢占
    if secret.is_empty() { return m["app"].as_str() == Some("lsm"); }
    let mac = match m["mac"].as_str() { Some(s) => s.to_string(), None => return false };
    let mut core = m.clone();
    core["mac"] = serde_json::Value::Null;
    let core_str = {
        // 与 Node 端一致：去 mac 后按插入序序列化（serde_json preserve_order feature）
        let mut s = core.to_string();
        s = s.replace(",\"mac\":null", "");
        s
    };
    fed_mac(secret, &core_str) == mac
}
#[allow(dead_code)]
pub fn lease_valid(leases: &Mutex<HashMap<String, (String, i64)>>, id: &str, holder: &str) -> bool {
    let now = now_ms();
    match leases.lock_rec().get(id) {
        Some((h, exp)) => *exp > now && h != holder,
        None => false,
    }
}
/* ---------- [N80] 联邦身份 / 租约键 / 持久化 / 广播（对齐 scripts/fed-service.js） ---------- */
fn hostname() -> String {
    std::env::var("COMPUTERNAME").or_else(|_| std::env::var("HOSTNAME")).ok()
        .map(|s| s.trim().to_string()).filter(|s| !s.is_empty()).unwrap_or_else(|| "tauri-node".into())
}
fn local_ip() -> String {
    UdpSocket::bind("0.0.0.0:0").and_then(|s| { s.connect("8.8.8.8:80")?; s.local_addr() })
        .map(|a| a.ip().to_string()).unwrap_or_else(|_| "127.0.0.1".into())
}
/* 节点身份缺失时生成 uuid/hostname 并持久化（Electron fedSettings） */
pub fn ensure_identity(app: &AppHandle) -> (String, String) {
    let st = app.state::<AppState>();
    let mut db = st.db.lock_rec();
    if !db.root["settings"]["federation"].is_object() { db.root["settings"]["federation"] = json!({}); }
    let mut changed = false;
    let id_missing = db.root["settings"]["federation"]["id"].as_str().map(|s| s.is_empty()).unwrap_or(true);
    if id_missing { db.root["settings"]["federation"]["id"] = json!(crate::util::uuid()); changed = true; }
    let name_missing = db.root["settings"]["federation"]["name"].as_str().map(|s| s.is_empty()).unwrap_or(true);
    if name_missing { db.root["settings"]["federation"]["name"] = json!(hostname()); changed = true; }
    let id = db.root["settings"]["federation"]["id"].as_str().unwrap_or("").to_string();
    let name = db.root["settings"]["federation"]["name"].as_str().unwrap_or("").to_string();
    if changed { let dir = crate::util::data_dir(app); st.persist_db(db, &dir); }
    (id, name)
}
pub fn self_name(app: &AppHandle) -> String {
    let n = { let st = app.state::<AppState>(); let db = st.db.lock_rec(); db.root["settings"]["federation"]["name"].as_str().unwrap_or("").to_string() };
    if !n.is_empty() { n } else { hostname() }
}
pub fn fed_domain(app: &AppHandle) -> String {
    let st = app.state::<AppState>(); let db = st.db.lock_rec();
    db.root["settings"]["federation"]["domain"].as_str().unwrap_or("").trim().to_string()
}
/* 租约键单一构造（写读同键）：空域归 "(default)" */
pub fn key_for_domain(domain: &str, service_id: &str) -> String {
    format!("{}|{}", if domain.is_empty() { "(default)" } else { domain }, service_id)
}
pub fn lease_key(app: &AppHandle, service_id: &str) -> String {
    key_for_domain(&fed_domain(app), service_id)
}
pub fn load_leases(app: &AppHandle) {
    let path = crate::util::data_dir(app).join("fed-leases.json");
    let Ok(text) = std::fs::read_to_string(path) else { return; };
    let Ok(j) = serde_json::from_str::<Value>(&text) else { return; };
    let now = now_ms();
    let st = app.state::<AppState>();
    let mut leases = st.fed.leases.lock_rec();
    if let Some(o) = j.as_object() {
        for (k, v) in o {
            let exp = v["expiresAt"].as_i64().or_else(|| v.as_i64()).unwrap_or(0);
            let holder = v["holder"].as_str().unwrap_or("").to_string();
            if exp > now && !holder.is_empty() { leases.insert(k.clone(), (holder, exp)); }
        }
    }
}
pub fn save_leases(app: &AppHandle) {
    let st = app.state::<AppState>();
    let now = now_ms();
    let map: serde_json::Map<String, Value> = st.fed.leases.lock_rec().iter()
        .filter(|(_, (_, e))| *e > now)
        .map(|(k, (h, e))| {
            let dom = k.split('|').next().unwrap_or("");
            (k.clone(), json!({"holder": h, "expiresAt": e, "domain": if dom == "(default)" { "" } else { dom }}))
        }).collect();
    let _ = crate::util::write_json_atomic(&crate::util::data_dir(app).join("fed-leases.json"), &Value::Object(map));
}
fn resolve_fed_secret(app: &AppHandle) -> String {
    let raw = { let st = app.state::<AppState>(); let db = st.db.lock_rec(); db.root["settings"]["federation"]["secret"].as_str().unwrap_or("").to_string() };
    crate::util::resolve_secret(app, &raw)
}
fn sign_core(secret: &str, core: &str) -> String {
    if secret.is_empty() || !core.ends_with('}') { return core.to_string(); }
    format!("{},\"mac\":\"{}\"}}", &core[..core.len() - 1], fed_mac(secret, core))
}
fn send_broadcast(msg: &str) {
    if let Ok(s) = UdpSocket::bind("0.0.0.0:0") {
        let _ = s.set_broadcast(true);
        let _ = s.send_to(msg.as_bytes(), "255.255.255.255:9930");
    }
}
pub fn broadcast_claim(app: &AppHandle, service_id: &str) {
    let secret = resolve_fed_secret(app);
    let name = self_name(app);
    let domain = fed_domain(app);
    let core = json!({"app":"lsm-claim","v":1,"serviceId":service_id,"holder":name,"expiresAt":now_ms()+60000,"domain":domain}).to_string();
    send_broadcast(&sign_core(&secret, &core));
}
pub fn broadcast_alert(app: &AppHandle, raw_text: &str) {
    let discoverable = {
        let st = app.state::<AppState>();
        let db = st.db.lock_rec();
        db.root["settings"]["federation"]["discoverable"] != json!(false)
    };
    if !discoverable { return; }
    let secret = resolve_fed_secret(app);
    let origin = self_name(app);
    let text = crate::util::redact_text(raw_text);
    let core = json!({"app":"lsm-alert","v":1,"origin":origin,"ts":now_ms(),"text":text}).to_string();
    send_broadcast(&sign_core(&secret, &core));
}
fn announce_once(app: &AppHandle) {
    let (discoverable, id, name, domain, api_port) = {
        let st = app.state::<AppState>();
        let db = st.db.lock_rec();
        let f = &db.root["settings"]["federation"];
        let discoverable = f["discoverable"] != json!(false);
        let id = f["id"].as_str().unwrap_or("").to_string();
        let name = f["name"].as_str().filter(|s| !s.is_empty()).map(String::from).unwrap_or_else(hostname);
        let domain = f["domain"].as_str().unwrap_or("").trim().to_string();
        let api = &db.root["settings"]["api"];
        let api_enabled = crate::util::as_truthy(&api["enabled"]);
        let port = crate::util::coerce_port(&api["port"], Some(9929)).unwrap_or(9929);
        (discoverable, id, name, domain, if api_enabled { Some(port as u64) } else { None })
    };
    if !discoverable { return; }
    let secret = resolve_fed_secret(app);
    let core = json!({"app":"lsm","v":1,"id":id,"name":name,"host":local_ip(),
        "version":env!("CARGO_PKG_VERSION"),"domain":domain,"apiPort":api_port,"ts":now_ms()}).to_string();
    send_broadcast(&sign_core(&secret, &core));
}
fn prune_peers(app: &AppHandle) {
    let now = now_ms();
    let st = app.state::<AppState>();
    let changed = {
        let mut peers = st.fed.peers.lock_rec();
        let before = peers.len();
        peers.retain(|_, (_, _, _, _, last)| now - *last <= 45000);
        peers.len() != before
    };
    if changed { crate::util::emit_value(app, "fed:peers", crate::extra::fed_list(app)); }
}
fn handle_packet(app: &AppHandle, m: Value) {
    if m["app"].as_str().map(|s| s.is_empty()).unwrap_or(true) { return; }
    let secret = resolve_fed_secret(app);
    if !fed_verify(&m, &secret) { return; }
    /* [P9] 联邦域隔离：本域已配置时跨域包入口丢弃 */
    let my_domain = fed_domain(app);
    if !my_domain.is_empty() && m["domain"].as_str().unwrap_or("") != my_domain.as_str() { return; }
    let kind = m["app"].as_str().unwrap_or("");
    if kind == "lsm-claim" {
        if let (Some(sid), Some(h)) = (m["serviceId"].as_str(), m["holder"].as_str()) {
            let rd = m["domain"].as_str().map(String::from).unwrap_or_else(|| my_domain.clone());
            let key = key_for_domain(&rd, sid);
            let st = app.state::<AppState>();
            st.fed.leases.lock_rec().insert(key, (h.to_string(), m["expiresAt"].as_i64().unwrap_or(0)));
            save_leases(app);
        }
        return;
    }
    if kind == "lsm-alert" {
        let (Some(origin), Some(text)) = (m["origin"].as_str(), m["text"].as_str()) else { return; };
        let ts = m["ts"].as_i64().unwrap_or(0);
        let key = format!("ev|{}|{}|{}", origin, ts, crate::util::truncate_chars(text, 60));
        let st = app.state::<AppState>();
        let fresh = {
            let mut seen = st.fed.seen_alerts.lock_rec();
            if seen.iter().any(|k| k == &key) { false } else {
                seen.push(key);
                if seen.len() > 500 { let drop_n = seen.len() - 300; seen.drain(0..drop_n); }
                true
            }
        };
        if !fresh { return; }
        let (hub, muted_until) = {
            let db = st.db.lock_rec();
            (crate::util::as_truthy(&db.root["settings"]["federation"]["hub"]),
             db.root["settings"]["alertsMutedUntil"].as_i64().unwrap_or(0))
        };
        if hub && muted_until <= now_ms() && now_ms() - ts < 120000 {
            crate::util::send_webhook(app, "fed-alert", "", &crate::util::redact_text(text));
        }
        return;
    }
    if kind == "lsm" {
        let Some(id) = m["id"].as_str() else { return; };
        let me = { let st = app.state::<AppState>(); let db = st.db.lock_rec(); db.root["settings"]["federation"]["id"].as_str().unwrap_or("").to_string() };
        if id == me { return; }
        let api_port = m["apiPort"].as_u64().or_else(|| m["apiPort"].as_str().and_then(|s| s.parse::<u64>().ok()));
        let st = app.state::<AppState>();
        st.fed.peers.lock_rec().insert(id.to_string(), (
            m["name"].as_str().unwrap_or("").to_string(),
            m["host"].as_str().unwrap_or("").to_string(),
            m["version"].as_str().unwrap_or("").to_string(),
            api_port, now_ms()));
        crate::util::emit_value(app, "fed:peers", crate::extra::fed_list(app));
    }
}
fn renew_leases(app: &AppHandle) {
    let now = now_ms();
    let me = self_name(app);
    let running: std::collections::HashSet<String> = {
        let st = app.state::<AppState>();
        let v: std::collections::HashSet<String> = st.running.lock_rec().keys().cloned().collect();
        v
    };
    {
        let st = app.state::<AppState>();
        let mut leases = st.fed.leases.lock_rec();
        for (k, (holder, exp)) in leases.iter_mut() {
            if *exp < now && *holder == me {
                let sid = k.split_once('|').map(|(_, s)| s).unwrap_or(k.as_str());
                if running.contains(sid) { *exp = now + 60000; }
            }
        }
    }
    /* [N81] 对齐 Electron lifecycle 20s 周期 fedLeaseSave：每轮写盘（save_leases 自动过滤已过期条目） */
    save_leases(app);
}
/// 收发循环（对齐 Node 端 v12：先验签后分派；announce 10s；peers 45s 过期清理；租约续期 20s；hub 轮询 30s）
pub fn start_fed(app: tauri::AppHandle) {
    let _ = ensure_identity(&app);
    load_leases(&app);
    {
        let a = app.clone();
        std::thread::spawn(move || loop {
            announce_once(&a);
            std::thread::sleep(Duration::from_secs(10));
        });
    }
    {
        let a = app.clone();
        std::thread::spawn(move || loop {
            std::thread::sleep(Duration::from_secs(20));
            renew_leases(&a);
        });
    }
    {
        let a = app.clone();
        std::thread::spawn(move || loop {
            std::thread::sleep(Duration::from_secs(30));
            crate::extra::fed_hub_once(&a);
        });
    }
    std::thread::spawn(move || {
        let rx = match UdpSocket::bind("0.0.0.0:9930") { Ok(s) => s, Err(e) => { eprintln!("[tauri-fed] bind: {}", e); return; } };
        let _ = rx.set_read_timeout(Some(Duration::from_millis(1000)));
        let mut last_prune = 0i64;
        loop {
            let now = now_ms();
            if now - last_prune > 10000 { last_prune = now; prune_peers(&app); }
            let mut buf = [0u8; 8192];
            if let Ok((n, _)) = rx.recv_from(&mut buf) {
                if let Ok(m) = serde_json::from_slice::<Value>(&buf[..n]) { handle_packet(&app, m); }
            }
        }
    });
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn mac_len_matches_node() {
        // [F-04] 全长 64 hex + 钉住 Node 真值向量（node: crypto.createHmac('sha256','k').update('c').digest('hex')）
        // ——跨运行时语义锁：Rust fed_mac 必须与 Node fedMac 逐 hex 一致
        assert_eq!(fed_mac("k", "c"), "7aa2abf547bf1a1f096eedeeab61b60aa6435f34d7fb4f09abe3f30cf5c00f4f");
    }
    #[test]
    fn verify_empty_secret_only_gossip() {
        // [F-04] 空密钥仅放行 discover 类 gossip（app==="lsm"），claim/alert 拒绝（对齐 Node fedVerify）
        let gossip = json!({"app":"lsm","id":"n1","name":"n","mac":serde_json::Value::Null});
        let claim = json!({"app":"lsm-claim","serviceId":"s","holder":"h","expiresAt":1});
        assert!(fed_verify(&gossip, ""));
        assert!(!fed_verify(&claim, ""));
    }
    #[test]
    fn verify_roundtrip() {
        let core = json!({"app":"lsm-claim","v":1,"serviceId":"s","holder":"h","expiresAt":1});
        let cstr = core.to_string();
        let signed = format!("{},\"mac\":\"{}\"}}", &cstr[..cstr.len() - 1], fed_mac("k", &cstr));
        let m: serde_json::Value = serde_json::from_str(&signed).unwrap();
        assert!(fed_verify(&m, "k"));
        assert!(!fed_verify(&m, "k2"));
    }
    #[test]
    fn lease_expiry() {
        let l = Mutex::new(HashMap::new());
        l.lock_rec().insert("s".into(), ("other".into(), now_ms() - 1));
        assert!(!lease_valid(&l, "s", "me"));                 // 过期
        l.lock_rec().insert("s".into(), ("me".into(), now_ms() + 1000));
        assert!(!lease_valid(&l, "s", "me"));                 // 自持
        l.lock_rec().insert("s".into(), ("other".into(), now_ms() + 1000));
        assert!(lease_valid(&l, "s", "me"));
    }
    /* [N80] 租约键与签核：空域归 (default)、域前缀不改写 sid、签核可被 verify 校验 */
    #[test]
    fn lease_key_and_sign_roundtrip() {
        assert_eq!(key_for_domain("", "abc12345"), "(default)|abc12345");
        assert_eq!(key_for_domain("d1", "abc12345"), "d1|abc12345");
        let core = json!({"app":"lsm-alert","v":1,"origin":"o","ts":1,"text":"🚨 告警触发：a cpu > 80"}).to_string();
        let signed = sign_core("psk", &core);
        let m: Value = serde_json::from_str(&signed).unwrap();
        assert!(fed_verify(&m, "psk"));
        assert!(!fed_verify(&m, "bad"));
        assert_eq!(sign_core("", &core), core);               /* 空密钥原样不签名 */
    }
}
