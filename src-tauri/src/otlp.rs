/* [N83] OTLP 日志导出（观测性）：对齐 Electron `scripts/rest-service.js` `otlpFeed`/`otlpFlush`
   与 `scripts/lifecycle-service.js` 15s 定时调度（pushLog → onOtlp → otlpFeed）。
   仅 stderr/system 入队，脱敏去 ANSI 截 500 字；缓冲区最多 200 条 FIFO；
   批量 POST `<url>/v1/logs`（8s 超时），网络失败回灌前 100 条（对齐 Electron catch）。 */
use crate::core::MutexExt;
use crate::util;
use crate::AppState;
use serde_json::{json, Value};
use tauri::{AppHandle, Manager};

pub const OTLP_BUF_CAP: usize = 200;
pub const OTLP_TEXT_MAX: usize = 500;
pub const OTLP_REQUEUE_MAX: usize = 100;

/* 与 Electron `otlpFeed` 同语义：仅 stderr/system 入队，text=redactText(stripAnsi(text)).slice(0,500) */
pub fn otlp_record(service_id: &str, stream: &str, text: &str, ts: i64) -> Option<Value> {
    if stream != "stderr" && stream != "system" { return None; }
    let clean = util::redact_text(&crate::fts::strip_ansi(text));
    let text = util::truncate_chars(&clean, OTLP_TEXT_MAX);
    let sev = if stream == "stderr" { "ERROR" } else { "INFO" };
    Some(json!({"ts": ts, "service": service_id, "sev": sev, "text": text}))
}
/* 环形上限 200（对齐 Electron `otlpBuf.splice(0, otlpBuf.length - 200)`） */
pub fn otlp_push(buf: &mut Vec<Value>, rec: Value) {
    buf.push(rec);
    if buf.len() > OTLP_BUF_CAP { let n = buf.len() - OTLP_BUF_CAP; buf.drain(0..n); }
}
/* `<url>/v1/logs`（去尾斜杠；对齐 Electron `o.url.replace(/\/+$/, '') + '/v1/logs'`） */
pub fn otlp_endpoint(url: &str) -> String {
    format!("{}/v1/logs", url.trim_end_matches('/'))
}
/* OTLP/HTTP JSON（Logs）：resourceLogs[].scopeLogs[].logRecords[]；timeUnixNano 对齐 JS
   `String(ts * 1e6)`（13 位毫秒时间戳下 IEEE-754 最短表示与整数乘法一致，已用 Node 20 万样本核对） */
pub fn otlp_body(batch: &[Value], service: &str) -> String {
    let records: Vec<Value> = batch.iter().map(|x| {
        let ts = x["ts"].as_i64().unwrap_or(0);
        let nanos = ts.saturating_mul(1_000_000).to_string();
        json!({
            "timeUnixNano": nanos,
            "severityText": x["sev"].as_str().unwrap_or("INFO"),
            "body": {"stringValue": x["text"].as_str().unwrap_or("")},
            "attributes": [{"key": "lsm.service", "value": {"stringValue": x["service"].as_str().unwrap_or("")}}]
        })
    }).collect();
    json!({"resourceLogs": [{
        "resource": {"attributes": [{"key": "service.name", "value": {"stringValue": service}}]},
        "scopeLogs": [{"logRecords": records}]
    }]}).to_string()
}
/* 失败回灌：失败批次取前 100 条插回队头（对齐 Electron `otlpBuf.unshift(...batch.slice(0, 100))`） */
pub fn otlp_requeue(buf: &mut Vec<Value>, batch: Vec<Value>) {
    let mut keep: Vec<Value> = batch.into_iter().take(OTLP_REQUEUE_MAX).collect();
    keep.append(buf);
    *buf = keep;
}
fn otlp_cfg(app: &AppHandle) -> (String, String) {
    let st = app.state::<AppState>();
    let db = st.db.lock_rec();
    let o = &db.root["settings"]["observability"]["otlp"];
    let url = o["url"].as_str().unwrap_or("").to_string();
    let service = o["service"].as_str().filter(|s| !s.is_empty()).unwrap_or("lsm").to_string();
    (url, service)
}
pub fn otlp_feed(app: &AppHandle, service_id: &str, stream: &str, text: &str, ts: i64) {
    let (url, _) = otlp_cfg(app);
    if url.is_empty() { return; }
    let Some(rec) = otlp_record(service_id, stream, text, ts) else { return; };
    let st = app.state::<AppState>();
    let mut buf = st.otlp_buf.lock_rec();
    otlp_push(&mut buf, rec);
}
pub fn otlp_flush(app: &AppHandle) {
    let (url, service) = otlp_cfg(app);
    if url.is_empty() { return; }
    let st = app.state::<AppState>();
    let batch: Vec<Value> = {
        let mut buf = st.otlp_buf.lock_rec();
        if buf.is_empty() { return; }
        std::mem::take(&mut *buf)
    };
    let endpoint = otlp_endpoint(&url);
    /* 出站校验失败：已取出批次丢弃（对齐 Electron：先 splice 再判断 outboundOk） */
    if !util::outbound_ok(app, &endpoint) { return; }
    let body = otlp_body(&batch, &service);
    let headers = [util::header_pair("Content-Type", "application/json")];
    let res = util::curl_http_safe(app, "POST", &endpoint, &headers, Some(&body), 8, 1024 * 1024, false);
    /* curl 非零退出（网络错误/超时）才回灌；HTTP 非 2xx 与 Electron fetch 一样不抛错、不回灌 */
    if res.is_err() {
        let mut buf = st.otlp_buf.lock_rec();
        otlp_requeue(&mut buf, batch);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn otlp_record_filters_streams_and_redacts() {
        assert!(otlp_record("s1", "stdout", "hello", 1).is_none());
        let err = otlp_record("s1", "stderr", "\x1b[31mError\u{1b}[0m Bearer sk-abcdefghijkl", 123).unwrap();
        assert_eq!(err["ts"], 123);
        assert_eq!(err["service"], "s1");
        assert_eq!(err["sev"], "ERROR");
        assert_eq!(err["text"], "Error Bearer [REDACTED]");
        let sys = otlp_record("s2", "system", "started", 456).unwrap();
        assert_eq!(sys["sev"], "INFO");
        assert_eq!(sys["text"], "started");
        let long = otlp_record("s1", "system", &"x".repeat(600), 7).unwrap();
        assert_eq!(long["text"].as_str().unwrap().chars().count(), OTLP_TEXT_MAX);
    }

    #[test]
    fn otlp_push_caps_buffer_at_200_fifo() {
        let mut buf = Vec::new();
        for i in 0..250i64 {
            otlp_push(&mut buf, json!({"ts": i, "service": "s", "sev": "INFO", "text": "x"}));
        }
        assert_eq!(buf.len(), OTLP_BUF_CAP);
        assert_eq!(buf[0]["ts"], 50);
        assert_eq!(buf[199]["ts"], 249);
    }

    #[test]
    fn otlp_endpoint_trims_trailing_slashes() {
        assert_eq!(otlp_endpoint("http://collector:4318"), "http://collector:4318/v1/logs");
        assert_eq!(otlp_endpoint("http://collector:4318/"), "http://collector:4318/v1/logs");
        assert_eq!(otlp_endpoint("http://collector:4318///"), "http://collector:4318/v1/logs");
        assert_eq!(otlp_endpoint("http://collector/base"), "http://collector/base/v1/logs");
    }

    #[test]
    fn otlp_body_matches_electron_shape() {
        let batch = vec![
            json!({"ts": 1700000000000i64, "service": "svc1", "sev": "ERROR", "text": "boom"}),
            json!({"ts": 1700000000123i64, "service": "svc2", "sev": "INFO", "text": "ok"}),
        ];
        let body: Value = serde_json::from_str(&otlp_body(&batch, "lsm")).unwrap();
        let rl = &body["resourceLogs"][0];
        assert_eq!(rl["resource"]["attributes"][0]["key"], "service.name");
        assert_eq!(rl["resource"]["attributes"][0]["value"]["stringValue"], "lsm");
        let recs = rl["scopeLogs"][0]["logRecords"].as_array().unwrap();
        assert_eq!(recs.len(), 2);
        assert_eq!(recs[0]["timeUnixNano"], "1700000000000000000");
        assert_eq!(recs[0]["severityText"], "ERROR");
        assert_eq!(recs[0]["body"]["stringValue"], "boom");
        assert_eq!(recs[0]["attributes"][0]["key"], "lsm.service");
        assert_eq!(recs[0]["attributes"][0]["value"]["stringValue"], "svc1");
        assert_eq!(recs[1]["timeUnixNano"], "1700000000123000000");
        assert_eq!(recs[1]["severityText"], "INFO");
        assert_eq!(recs[1]["body"]["stringValue"], "ok");
    }

    #[test]
    fn otlp_requeue_keeps_first_100_before_buffer() {
        let mut buf = vec![json!({"ts": 900})];
        let batch: Vec<Value> = (0..150i64).map(|i| json!({"ts": i})).collect();
        otlp_requeue(&mut buf, batch);
        assert_eq!(buf.len(), OTLP_REQUEUE_MAX + 1);
        assert_eq!(buf[0]["ts"], 0);
        assert_eq!(buf[99]["ts"], 99);
        assert_eq!(buf[100]["ts"], 900);
    }
}
