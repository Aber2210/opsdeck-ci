/* [N83] 崩溃报告落盘与脱敏上报：对齐 Electron `scripts/history-service.js` `writeCrash`
   （`crash-reports/crash-<Date.now()>.json` 与 `settings.crash.{enabled,endpoint}` 上报）。 */
use crate::core::MutexExt;
use crate::util;
use crate::AppState;
use serde_json::{json, Value};
use tauri::{AppHandle, Manager};

pub fn crash_file_value(time: &str, kind: &str, detail: &Value) -> Value {
    json!({"time": time, "kind": kind, "detail": detail})
}
/* 对齐 Electron `JSON.parse(redactText(JSON.stringify(detail)))` 后再序列化上报 */
pub fn crash_report_body(time: &str, kind: &str, detail: &Value, version: &str, platform: &str, arch: &str) -> Value {
    let raw = serde_json::to_string(detail).unwrap_or_else(|_| "null".to_string());
    let redacted: Value = serde_json::from_str(&util::redact_text(&raw)).unwrap_or(Value::Null);
    json!({"time": time, "kind": kind, "detail": redacted, "version": version, "platform": platform, "arch": arch})
}
pub fn write_crash_file(dir: &std::path::Path, now: i64, time: &str, kind: &str, detail: &Value) -> Result<std::path::PathBuf, String> {
    let path = dir.join(format!("crash-{}.json", now));
    util::write_json_atomic(&path, &crash_file_value(time, kind, detail))?;
    Ok(path)
}
pub fn write_crash(app: &AppHandle, kind: &str, detail: Value) {
    let time = util::iso_now();
    let now = util::now_ms();
    let dir = util::data_dir(app).join("crash-reports");
    let _ = write_crash_file(&dir, now, &time, kind, &detail);
    let (enabled, endpoint) = {
        let st = app.state::<AppState>();
        let db = st.db.lock_rec();
        let c = &db.root["settings"]["crash"];
        (util::as_truthy(&c["enabled"]), c["endpoint"].as_str().unwrap_or("").to_string())
    };
    if !enabled || endpoint.is_empty() { return; }
    if !util::outbound_ok(app, &endpoint) { return; }
    let body = crash_report_body(&time, kind, &detail, env!("CARGO_PKG_VERSION"),
        util::platform_name(), util::arch_name()).to_string();
    let app_h = app.clone();
    std::thread::spawn(move || {
        let headers = [util::header_pair("Content-Type", "application/json")];
        let _ = util::curl_http_safe(&app_h, "POST", &endpoint, &headers, Some(&body), 8, 256 * 1024, false);
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn write_crash_file_matches_electron_payload() {
        let dir = std::env::temp_dir().join(format!("lsm-n83-crash-{}-{}", std::process::id(), util::now_ms()));
        let detail = json!({"message": "boom", "stack": "at main.rs:1:2"});
        let path = write_crash_file(&dir, 1700000000000, "2026-12-21T00:00:00.000Z", "uncaughtException", &detail).unwrap();
        assert_eq!(path.file_name().unwrap().to_string_lossy(), "crash-1700000000000.json");
        let saved: Value = serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
        assert_eq!(saved["time"], "2026-12-21T00:00:00.000Z");
        assert_eq!(saved["kind"], "uncaughtException");
        assert_eq!(saved["detail"]["message"], "boom");
        assert_eq!(saved["detail"]["stack"], "at main.rs:1:2");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn crash_report_body_redacts_detail_and_carries_meta() {
        let detail = json!({"message": "Authorization: Bearer sk-abcdefghijklmnop", "stack": "at x"});
        let body = crash_report_body("2026-12-21T00:00:00.000Z", "uncaughtException", &detail,
            env!("CARGO_PKG_VERSION"), util::platform_name(), util::arch_name());
        assert_eq!(body["time"], "2026-12-21T00:00:00.000Z");
        assert_eq!(body["kind"], "uncaughtException");
        assert_eq!(body["detail"]["message"], "Authorization: Bearer [REDACTED]");
        assert_eq!(body["detail"]["stack"], "at x");
        assert_eq!(body["version"], env!("CARGO_PKG_VERSION"));
        assert_eq!(body["platform"], util::platform_name());
        assert_eq!(body["arch"], util::arch_name());
    }
}
