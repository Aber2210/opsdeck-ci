/* N76/N80：告警 / SLO（alerts:parse、alerts:mute、alerts:historyClear、slo:get）+ 告警求值引擎
   （对齐 scripts/alert-service.js / alert-lib.js：阈值/事件求值、冷却与静默、告警历史、通知联动、重启动作、联邦广播）。 */
use crate::core::{arr_mut_of, arr_of, AlertNode, MutexExt};
use crate::util::{now_ms, sanitize_value};
use crate::{runtime, AppState};
use serde_json::{json, Value};
use std::collections::HashMap;
use tauri::{AppHandle, Manager};

fn string_of(v: &Value) -> String {
    match v {
        Value::Null => String::new(),
        Value::String(s) => s.clone(),
        Value::Number(n) => n.to_string(),
        Value::Bool(b) => b.to_string(),
        _ => String::new(),
    }
}
fn num_of(v: &Value) -> Option<f64> {
    match v {
        Value::Number(n) => n.as_f64(),
        Value::String(s) => s.trim().parse::<f64>().ok(),
        _ => None,
    }
}
fn clamp_num(v: f64, min: f64, max: f64, def: f64) -> f64 {
    if v.is_finite() { v.max(min).min(max) } else { def }
}
fn alert_expr_from(a: &Value) -> String {
    if let Some(e) = a["expr"].as_str().filter(|s| !s.is_empty()) { return e.to_string(); }
    let metric = a["metric"].as_str().unwrap_or("cpu");
    if metric == "healthTimeout" || metric == "crash" { return format!("event({})", metric); }
    format!("{} > {} for {}s", metric, a["threshold"].as_f64().unwrap_or(80.0), a["sustainSec"].as_f64().unwrap_or(30.0))
}
fn num_json(n: f64) -> Value {
    if n.is_finite() && n.fract() == 0.0 && n >= i64::MIN as f64 && n <= i64::MAX as f64 { json!(n as i64) } else { json!(n) }
}
fn ast_json(n: &AlertNode) -> Value {
    match n {
        AlertNode::Metric { metric, op, value } => json!({"kind": "metric", "metric": metric, "op": op, "value": num_json(*value)}),
        AlertNode::Event(ev) => json!({"kind": "event", "event": ev}),
        AlertNode::And(l, r) => json!({"kind": "and", "l": ast_json(l), "r": ast_json(r)}),
        AlertNode::Or(l, r) => json!({"kind": "or", "l": ast_json(l), "r": ast_json(r)}),
    }
}
/* 与 alert-lib.normalizeAlert 同字段/同顺序：跨运行时共享 data.json（Electron 仍读取 ast/astHasEvent 求值） */
pub fn normalize_alert(a: &Value) -> Value {
    let expr = alert_expr_from(a);
    let parsed = crate::core::parse_alert_expr(&expr);
    let id = a["id"].as_str().filter(|s| !s.is_empty()).map(String::from).unwrap_or_else(crate::util::uuid);
    let name: String = crate::util::truncate_chars(&string_of(&a["name"]), 60);
    let service_id = a["serviceId"].as_str().map(String::from).unwrap_or_else(|| "*".into());
    let cooldown = clamp_num(num_of(&a["cooldownSec"]).unwrap_or(300.0), 30.0, 86400.0, 300.0);
    let acts = &a["actions"];
    let (sustain, ast_val, has_event, parse_err, ok) = match &parsed {
        Ok(e) => (e.sustain, ast_json(&e.root), e.has_event, Value::Null, true),
        Err(e) => (30u32, Value::Null, false, json!(e), false),
    };
    json!({
        "id": id, "name": name, "serviceId": service_id, "expr": expr,
        "ast": ast_val, "sustain": sustain, "astHasEvent": has_event,
        "cooldownSec": num_json(cooldown),
        "actions": {"notify": crate::util::as_truthy(&acts["notify"]), "restart": crate::util::as_truthy(&acts["restart"])},
        "enabled": (a["enabled"] != json!(false)) && ok,
        "parseError": parse_err,
        "silenceUntil": num_of(&a["silenceUntil"]).unwrap_or(0.0) as i64,
    })
}
fn cmp_op(v: Option<f64>, op: &str, tv: f64) -> bool {
    let Some(v) = v else { return false; };
    if v < 0.0 { return false; }
    match op {
        ">" => v > tv, ">=" => v >= tv, "<" => v < tv, "<=" => v <= tv, "=" => v == tv, _ => v == tv,
    }
}
fn eval_node_metric(n: &AlertNode, id: &str, need: usize, history: &HashMap<String, Vec<Value>>) -> bool {
    match n {
        AlertNode::And(l, r) => eval_node_metric(l, id, need, history) && eval_node_metric(r, id, need, history),
        AlertNode::Or(l, r) => eval_node_metric(l, id, need, history) || eval_node_metric(r, id, need, history),
        AlertNode::Event(_) => false,
        AlertNode::Metric { metric, op, value } => {
            let arr = history.get(id);
            let win: Vec<&Value> = match arr {
                Some(a) => { let start = a.len().saturating_sub(need); a[start..].iter().collect() }
                None => Vec::new(),
            };
            if win.len() < need { return false; }
            win.iter().all(|p| cmp_op(p.get(metric.as_str()).and_then(|x| x.as_f64()), op, *value))
        }
    }
}
fn eval_node_event(n: &AlertNode, id: &str, metric: &str, last_metrics: &HashMap<String, Value>) -> bool {
    match n {
        AlertNode::And(l, r) => eval_node_event(l, id, metric, last_metrics) && eval_node_event(r, id, metric, last_metrics),
        AlertNode::Or(l, r) => eval_node_event(l, id, metric, last_metrics) || eval_node_event(r, id, metric, last_metrics),
        AlertNode::Event(ev) => ev == metric,
        AlertNode::Metric { metric: m, op, value } => {
            let v = last_metrics.get(id).and_then(|x| x.get(m.as_str())).and_then(|x| x.as_f64()).unwrap_or(-1.0);
            cmp_op(Some(v), op, *value)
        }
    }
}
fn is_silenced(app: &AppHandle, al: &Value, now: i64) -> bool {
    let global = {
        let st = app.state::<AppState>();
        let db = st.db.lock_rec();
        db.root["settings"]["alertsMutedUntil"].as_i64().unwrap_or(0)
    };
    now < al["silenceUntil"].as_i64().unwrap_or(0) || now < global
}
/* [N81] 对齐 Electron alertHistoryPush：取目标运行服务错误聚类 Top 样本前 80 字作为 hint */
fn top_cluster_hint(app: &AppHandle, targets: &[String]) -> Option<String> {
    for id in targets {
        if !crate::commands::is_valid_service_id(id) { continue; }
        let mut vals = crate::fts::cluster_values(app, id);
        if vals.is_empty() { continue; }
        vals.sort_by(|a, b| b["count"].as_i64().unwrap_or(0).cmp(&a["count"].as_i64().unwrap_or(0)));
        let top = &vals[0];
        let sample = top["sample"].as_str().unwrap_or("");
        return if sample.is_empty() { None } else { Some(crate::util::truncate_chars(sample, 80)) };
    }
    None
}
fn alert_history_push(app: &AppHandle, kind: &str, al: &Value, targets: &[String], names: &str, cond: &str) {
    let hint = top_cluster_hint(app, targets);
    let st = app.state::<AppState>();
    let mut db = st.db.lock_rec();
    if !db.root["alertHistory"].is_array() { db.root["alertHistory"] = json!([]); }
    let arr = arr_mut_of(&mut db.root, "alertHistory");
    arr.insert(0, json!({
        "ts": now_ms(), "id": al["id"], "name": al["name"], "kind": kind,
        "services": crate::util::truncate_chars(names, 120),
        "cond": crate::util::truncate_chars(cond, 120),
        "hint": match hint { Some(h) => json!(h), None => Value::Null },
    }));
    if arr.len() > 500 { arr.truncate(500); }
    let dir = crate::util::data_dir(app);
    st.persist_db(db, &dir);
}
pub(crate) fn send_ntfy(app: &AppHandle, title: &str, message: &str) {
    let (topic, raw_url, raw_token) = {
        let st = app.state::<AppState>();
        let db = st.db.lock_rec();
        let n = &db.root["settings"]["notify"]["ntfy"];
        (n["topic"].as_str().unwrap_or("").to_string(),
         n["url"].as_str().unwrap_or("").to_string(),
         n["token"].as_str().unwrap_or("").to_string())
    };
    if topic.is_empty() { return; }
    let base = crate::util::resolve_secret(app, if raw_url.is_empty() { "https://ntfy.sh" } else { &raw_url });
    let url = format!("{}/{}", base.trim_end_matches('/'), crate::util::url_encode(&topic));
    if !crate::util::outbound_ok(app, &url) { return; }
    let mut headers = vec![
        ("Title".to_string(), format!("LSM {}", title)),
        ("Tags".to_string(), "rotating_light".to_string()),
    ];
    let token = crate::util::resolve_secret(app, &raw_token);
    if !token.is_empty() {
        use base64::Engine;
        let basic = base64::engine::general_purpose::STANDARD.encode(format!(":{}", token));
        headers.push(("Authorization".to_string(), format!("Basic {}", basic)));
    }
    let body = crate::util::redact_text(message);
    let _ = crate::util::curl_http_safe(app, "POST", &url, &headers, Some(&body), 6, 256 * 1024, false);
}
fn fire_alert(app: &AppHandle, al: &Value, targets: &[String], names: &str, cond: &str) {
    let now = now_ms();
    let name = al["name"].as_str().unwrap_or("");
    if is_silenced(app, al, now) {
        let text = format!("🔇 告警「{}」被静默窗口抑制", name);
        for id in targets { crate::fts::log_append(app, id, "system", &text); }
        return;
    }
    let msg = format!("🚨 告警触发：{} {}", names, cond);
    let acts = &al["actions"];
    if crate::util::as_truthy(&acts["notify"]) {
        let metric = al["metric"].as_str().unwrap_or("");
        let value = al.get("threshold").map(|v| match v { Value::String(s) => s.clone(), other => other.to_string() }).unwrap_or_default();
        crate::util::send_webhook_vars(app, "alert", "", &msg, &[("name", name), ("cond", cond), ("metric", metric), ("value", &value)]);
    }
    send_ntfy(app, "alert", &msg);
    for id in targets { crate::fts::log_append(app, id, "system", &format!("🚨 {}", msg)); }
    alert_history_push(app, "fire", al, targets, names, cond);
    crate::util::audit(app, "alert.fire", &format!("{} · {}", name, names));
    if crate::util::as_truthy(&acts["restart"]) {
        for id in targets {
            crate::fts::log_append(app, id, "system", "🔁 由告警规则触发重启");
            let _ = runtime::stop_service(app, id);
            let _ = runtime::launch_service(app, id, None, None);
        }
    }
    crate::fed::broadcast_alert(app, &format!("🚨 告警触发：{} {}", names, cond));
}
/* 阈值型告警求值（由指标采样循环每轮调用；require = ceil(sustain/5) 个采样点全越限） */
pub fn eval_threshold_alerts(app: &AppHandle) {
    let (alerts, history, names_map, running_ids) = {
        let st = app.state::<AppState>();
        let db = st.db.lock_rec();
        let alerts: Vec<Value> = db.root["settings"]["alerts"].as_array().cloned().unwrap_or_default();
        let names: HashMap<String, String> = arr_of(&db.root, "services").iter()
            .filter_map(|s| Some((s["id"].as_str()?.to_string(), s["name"].as_str().unwrap_or("").to_string()))).collect();
        drop(db);
        let history = st.history.lock_rec().clone();
        let running_ids: Vec<String> = st.running.lock_rec().keys().cloned().collect();
        (alerts, history, names, running_ids)
    };
    let now = now_ms();
    for al in alerts.iter().filter(|a| a["enabled"] != json!(false) && a["astHasEvent"] != json!(true)) {
        let Some(al_id) = al["id"].as_str() else { continue; };
        let expr = al["expr"].as_str().unwrap_or("");
        let Ok(parsed) = crate::core::parse_alert_expr(expr) else { continue; };
        if parsed.has_event { continue; }
        let (active, mut last_fire) = {
            let st = app.state::<AppState>();
            let g = st.alert_state.lock_rec();
            g.get(al_id).cloned().unwrap_or((false, 0))
        };
        let targets: Vec<String> = match al["serviceId"].as_str().unwrap_or("*") {
            "*" => running_ids.clone(),
            sid => if running_ids.iter().any(|r| r == sid) { vec![sid.to_string()] } else { Vec::new() },
        };
        if targets.is_empty() {
            if active {
                { let st = app.state::<AppState>(); st.alert_state.lock_rec().insert(al_id.to_string(), (false, last_fire)); }
                if crate::util::as_truthy(&al["actions"]["notify"]) {
                    let text = format!("✅ 告警恢复：{}（{}）", al["name"].as_str().unwrap_or(""), expr);
                    crate::util::send_webhook_vars(app, "alert", "", &text, &[("name", al["name"].as_str().unwrap_or("")), ("cond", expr)]);
                }
                alert_history_push(app, "recover", al, &[], "-", expr);
            }
            continue;
        }
        let need = ((al["sustain"].as_u64().unwrap_or(30) as f64 / 5.0).ceil() as usize).max(1);
        let breached = targets.iter().any(|id| eval_node_metric(&parsed.root, id, need, &history));
        let names = {
            let v: Vec<String> = targets.iter().filter_map(|id| names_map.get(id).cloned()).collect();
            if v.is_empty() { "-".to_string() } else { v.join("、") }
        };
        if breached && !active {
            let cooldown_ms = (num_of(&al["cooldownSec"]).unwrap_or(300.0).max(30.0) * 1000.0) as i64;
            if now - last_fire >= cooldown_ms && !is_silenced(app, al, now) {
                last_fire = now;
                { let st = app.state::<AppState>(); st.alert_state.lock_rec().insert(al_id.to_string(), (true, last_fire)); }
                fire_alert(app, al, &targets, &names, expr);
            }
        } else if !breached && active {
            { let st = app.state::<AppState>(); st.alert_state.lock_rec().insert(al_id.to_string(), (false, last_fire)); }
            if crate::util::as_truthy(&al["actions"]["notify"]) {
                let short = expr.split(" for ").next().unwrap_or(expr);
                let text = format!("✅ 告警恢复：{} {}", names, short);
                crate::util::send_webhook_vars(app, "alert", "", &text, &[("name", al["name"].as_str().unwrap_or("")), ("cond", expr)]);
            }
            for id in &targets { crate::fts::log_append(app, id, "system", &format!("✅ 告警恢复（{}）", expr)); }
            alert_history_push(app, "recover", al, &targets, &names, expr);
            crate::util::audit(app, "alert.recover", &format!("{} · {}", al["name"].as_str().unwrap_or(""), names));
        }
    }
}
/* 事件型告警求值（健康超时/进程崩溃时由 runtime 调用） */
pub fn eval_event_alerts(app: &AppHandle, metric: &str, svc: &Value) {
    let svc_id = svc["id"].as_str().unwrap_or("");
    let svc_name = svc["name"].as_str().unwrap_or("");
    let (alerts, last_metrics) = {
        let st = app.state::<AppState>();
        let db = st.db.lock_rec();
        let alerts: Vec<Value> = db.root["settings"]["alerts"].as_array().cloned().unwrap_or_default();
        drop(db);
        let lm = st.last_metrics.lock_rec().clone();
        (alerts, lm)
    };
    let now = now_ms();
    for al in alerts.iter().filter(|a| a["enabled"] != json!(false) && a["astHasEvent"] == json!(true)) {
        let sid = al["serviceId"].as_str().unwrap_or("*");
        if sid != "*" && sid != svc_id { continue; }
        let Some(al_id) = al["id"].as_str() else { continue; };
        let last_fire = { let st = app.state::<AppState>(); let v = st.alert_state.lock_rec().get(al_id).map(|(_, lf)| *lf).unwrap_or(0); v };
        let cooldown_ms = (num_of(&al["cooldownSec"]).unwrap_or(300.0).max(30.0) * 1000.0) as i64;
        if now - last_fire < cooldown_ms { continue; }
        let expr = al["expr"].as_str().unwrap_or("");
        let parsed = match crate::core::parse_alert_expr(expr) { Ok(p) => p, Err(_) => continue };
        if !eval_node_event(&parsed.root, svc_id, metric, &last_metrics) { continue; }
        {
            let st = app.state::<AppState>();
            let active = st.alert_state.lock_rec().get(al_id).map(|(a, _)| *a).unwrap_or(false);
            st.alert_state.lock_rec().insert(al_id.to_string(), (active, now));
        }
        fire_alert(app, al, &[svc_id.to_string()], svc_name, expr);
    }
}
pub fn drop_service_state(app: &AppHandle, id: &str) {
    let st = app.state::<AppState>();
    st.alert_state.lock_rec().remove(id);
}

pub fn parse_alert(src: &str) -> Value {
    match crate::core::parse_alert_expr(src) {
        Ok(e) => json!({"ok": true, "sustain": e.sustain, "hasEvent": e.has_event}),
        Err(e) => json!({"ok": false, "error": e}),
    }
}

pub fn mute_alert(app: &AppHandle, p: Value) -> Value {
    let p = sanitize_value(&p);
    let id = p["id"].as_str().unwrap_or("");
    let ms = p["ms"].as_f64().unwrap_or(0.0);
    let until = if ms > 0.0 { now_ms() + ms as i64 } else { 0 };
    let st = app.state::<AppState>();
    let mut db = st.db.lock_rec();
    if id == "*" {
        db.root["settings"]["alertsMutedUntil"] = json!(until);
        let dir = crate::util::data_dir(app);
        st.persist_db(db, &dir);
        return json!({"ok": true, "until": until});
    }
    let alerts = arr_mut_of(&mut db.root["settings"], "alerts");
    if let Some(al) = alerts.iter_mut().find(|a| a["id"].as_str() == Some(id)) {
        al["silenceUntil"] = json!(until);
        let dir = crate::util::data_dir(app);
        st.persist_db(db, &dir);
        return json!({"ok": true, "until": until});
    }
    json!({"ok": false, "error": "告警规则不存在"})
}

pub fn history_clear(app: &AppHandle) -> Value {
    let st = app.state::<AppState>();
    let mut db = st.db.lock_rec();
    db.root["alertHistory"] = json!([]);
    let dir = crate::util::data_dir(app);
    st.persist_db(db, &dir);
    json!({"ok": true})
}

/* 与 alert-lib sloSnapshot 同算法：1h 窗口内 ready 时长占比（% 保留 1 位小数） */
pub fn slo_snapshot(app: &AppHandle) -> Value {
    let st = app.state::<AppState>();
    let hist = st.health_history.lock_rec().clone();
    drop(st);
    let now = now_ms();
    let mut out = serde_json::Map::new();
    for (id, arr) in hist {
        let win: Vec<(i64, String)> = arr.into_iter()
            .filter(|(t, _)| now - *t < 3_600_000)
            .collect();
        if win.len() < 2 { continue; }
        let mut ready_ms: i64 = 0;
        let mut cursor = win[0].0;
        let mut cur = win[0].1.clone();
        for &(ts, ref state) in &win[1..] {
            if cur == "ready" { ready_ms += ts - cursor; }
            cursor = ts;
            cur = state.clone();
        }
        if cur == "ready" { ready_ms += now - cursor; }
        let window_ms = now - win[0].0;
        if window_ms <= 0 { continue; }
        let pct = ((ready_ms as f64 / window_ms as f64) * 1000.0).round() / 10.0;
        out.insert(id, json!({"windowMs": window_ms, "readyMs": ready_ms, "pct": pct}));
    }
    Value::Object(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn parse_alert_matches_core() {
        let ok = parse_alert("cpu > 80 for 30s");
        assert_eq!(ok["ok"], json!(true));
        assert_eq!(ok["sustain"], json!(30));
        assert_eq!(ok["hasEvent"], json!(false));
        let ev = parse_alert("event(crash)");
        assert_eq!(ev["hasEvent"], json!(true));
        assert_eq!(parse_alert("bad")["ok"], json!(false));
    }
    /* [N80] normalize_alert 产出 Electron 兼容字段与 AST 形态（跨运行时共享 data.json） */
    #[test]
    fn normalize_alert_matches_electron_shape() {
        let n = normalize_alert(&json!({"id": "a1", "name": "CPU 高", "serviceId": "s1",
            "expr": "cpu > 80 and mem > 512 for 60s", "cooldownSec": 10, "actions": {"notify": 1, "restart": true}}));
        assert_eq!(n["id"], json!("a1"));
        assert_eq!(n["serviceId"], json!("s1"));
        assert_eq!(n["sustain"], json!(60));
        assert_eq!(n["astHasEvent"], json!(false));
        assert_eq!(n["cooldownSec"], json!(30));                 /* 下限 30 */
        assert_eq!(n["actions"]["notify"], json!(true));
        assert_eq!(n["actions"]["restart"], json!(true));
        assert_eq!(n["enabled"], json!(true));
        assert_eq!(n["ast"]["kind"], json!("and"));
        assert_eq!(n["ast"]["l"]["kind"], json!("metric"));
        assert_eq!(n["ast"]["l"]["metric"], json!("cpu"));
        assert_eq!(n["ast"]["r"]["value"], json!(512));
        let ev = normalize_alert(&json!({"name": "崩溃", "metric": "crash"}));
        assert_eq!(ev["expr"], json!("event(crash)"));
        assert_eq!(ev["astHasEvent"], json!(true));
        assert_eq!(ev["ast"]["kind"], json!("event"));
        assert_eq!(ev["serviceId"], json!("*"));
        assert!(crate::commands::is_valid_service_id(ev["id"].as_str().unwrap()));
        let bad = normalize_alert(&json!({"name": "坏", "expr": "cpu >> 1"}));
        assert_eq!(bad["enabled"], json!(false));
        assert_eq!(bad["parseError"], json!("parse"));
        assert_eq!(bad["ast"], Value::Null);
    }
    /* [N80] 阈值/事件求值语义与 alert-lib 对齐 */
    #[test]
    fn eval_nodes_match_alert_lib() {
        let mut hist: HashMap<String, Vec<Value>> = HashMap::new();
        hist.insert("s1".into(), vec![
            json!({"t": 1, "cpu": 85.0, "mem": 100.0}),
            json!({"t": 2, "cpu": 90.0, "mem": 100.0}),
            json!({"t": 3, "cpu": 95.0, "mem": 100.0}),
        ]);
        let ast_hi = crate::core::parse_alert_expr("cpu > 80 for 20s").unwrap();
        assert!(eval_node_metric(&ast_hi.root, "s1", 3, &hist));     /* need=ceil(20/5)=4? 这里直接传 need=3 */
        assert!(!eval_node_metric(&ast_hi.root, "s1", 4, &hist));    /* 窗口不足 need → false */
        let ast_miss = crate::core::parse_alert_expr("cpu > 96 for 5s").unwrap();
        assert!(!eval_node_metric(&ast_miss.root, "s1", 1, &hist));
        let ast_or = crate::core::parse_alert_expr("mem > 512 or cpu >= 90 for 5s").unwrap();
        assert!(eval_node_metric(&ast_or.root, "s1", 2, &hist));
        let mut lm: HashMap<String, Value> = HashMap::new();
        lm.insert("s1".into(), json!({"cpu": 95.0, "mem": 600.0, "procs": 3}));
        let ev = crate::core::parse_alert_expr("event(crash)").unwrap();
        assert!(eval_node_event(&ev.root, "s1", "crash", &lm));
        assert!(!eval_node_event(&ev.root, "s1", "healthTimeout", &lm));
        let mix = crate::core::parse_alert_expr("event(healthTimeout) or mem > 512").unwrap();
        assert!(eval_node_event(&mix.root, "s1", "healthTimeout", &lm));
        let m_hi = crate::core::parse_alert_expr("cpu >= 95").unwrap();
        assert!(eval_node_event(&m_hi.root, "s1", "crash", &lm));
        let m_missing = crate::core::parse_alert_expr("cpu > 1").unwrap();
        assert!(!eval_node_event(&m_missing.root, "s2", "crash", &lm));
    }
}
