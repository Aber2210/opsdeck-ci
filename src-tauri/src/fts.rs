/* N77：Tauri 端 FTS 索引（与 Electron `fts-worker.js` 同语义的轻量 Rust 后端，不新增依赖）。
 *  - 启动后台扫描 `logs/<id>.log` 建索引 → 发射 `fts:status { ready: true }`（异常 `{ ready:false, fatal:true }`）；
 *  - `log_append` 同步落盘 + 增量入索引；索引未就绪时进入有界 pending 队列，就绪后补入；
 *  - `logs_search` / `/api/v1/search` / 联邦搜索共用同一索引与过滤（q/serviceId/stream/from/to/limit）；
 *  - 轮转阈值 2MB 保留末 1500 行（与 Electron `rotateIfNeeded` 同策略）；文本截断 4000 字符、总行数上限 200000。 */
use crate::core::MutexExt;
use crate::util;
use crate::AppState;
use serde_json::{json, Value};
use std::collections::VecDeque;
use std::io::Write;
use std::path::Path;
use std::sync::Mutex;
use tauri::{AppHandle, Manager};

pub const CAP_ROWS: usize = 200_000;
const CAP_TEXT: usize = 4000;
const QUEUE_CAP: usize = 20_000;
const FILE_ROTATE_BYTES: u64 = 2 * 1024 * 1024;
const FILE_KEEP_LINES: usize = 1500;
pub const NOT_READY: &str = "索引尚未就绪（正在后台初始化 / 迁移历史日志）";

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct IndexedEntry {
    pub ts: i64,
    pub service: String,
    pub stream: String,
    pub text: String,
}

pub struct FtsState {
    pub entries: VecDeque<IndexedEntry>,
    pub pending: VecDeque<IndexedEntry>,
    pub ready: bool,
    pub fatal: bool,
}
impl Default for FtsState {
    fn default() -> Self {
        FtsState { entries: VecDeque::new(), pending: VecDeque::new(), ready: false, fatal: false }
    }
}
static LOG_IO: Mutex<()> = Mutex::new(());

/* 轻量 ANSI 清理（CSI/OSC 序列；对应 Electron stripansi-lib 的常见面） */
pub fn strip_ansi(s: &str) -> String {
    if !s.contains('\x1b') { return s.to_string(); }
    let mut out = String::with_capacity(s.len());
    let mut it = s.chars().peekable();
    while let Some(c) = it.next() {
        if c != '\x1b' { out.push(c); continue; }
        match it.peek().copied() {
            Some('[') => {
                it.next();
                while let Some(n) = it.next() {
                    if ('@'..='~').contains(&n) { break; }
                }
            }
            Some(']') => {
                it.next();
                while let Some(n) = it.next() {
                    if n == '\x07' { break; }
                    if n == '\x1b' && it.peek() == Some(&'\\') { it.next(); break; }
                }
            }
            Some(_) => { it.next(); }
            None => {}
        }
    }
    out
}

fn push_entry(entries: &mut VecDeque<IndexedEntry>, service: &str, ts: i64, stream: &str, text: &str) {
    while entries.len() >= CAP_ROWS { entries.pop_front(); }
    entries.push_back(IndexedEntry {
        ts,
        service: service.to_string(),
        stream: stream.to_string(),
        text: util::truncate_chars(&strip_ansi(text), CAP_TEXT),
    });
}

fn parse_log_line(line: &str) -> Option<(i64, String, String)> {
    if line.trim().is_empty() { return None; }
    let v: Value = serde_json::from_str(line).ok()?;
    let text = v["text"].as_str()?;
    let ts = v["ts"].as_i64().or_else(|| v["ts"].as_f64().map(|f| f as i64)).unwrap_or(0);
    let stream = v["stream"].as_str().unwrap_or("stdout").to_string();
    Some((ts, stream, text.to_string()))
}

fn scan_logs(dir: &Path) -> VecDeque<IndexedEntry> {
    let mut entries: VecDeque<IndexedEntry> = VecDeque::new();
    let rd = match std::fs::read_dir(dir) { Ok(r) => r, Err(_) => return entries };
    let mut files: Vec<_> = rd.flatten().map(|e| e.path()).filter(|p| p.extension().map(|e| e == "log").unwrap_or(false)).collect();
    files.sort();
    for path in files {
        let id = path.file_stem().unwrap_or_default().to_string_lossy().to_string();
        if !crate::commands::is_valid_service_id(&id) { continue; }
        let text = match std::fs::read_to_string(&path) { Ok(t) => t, Err(_) => continue };
        for line in text.lines() {
            if let Some((ts, stream, t)) = parse_log_line(line) {
                push_entry(&mut entries, &id, ts, &stream, &t);
            }
        }
    }
    entries
}

/* 启动后台建索引并发射 fts:status（幂等：重复调用重建） */
pub fn start_index(app: &AppHandle) {
    let dir = util::logs_dir(app);
    let started = util::now_ms();
    let app2 = app.clone();
    std::thread::spawn(move || {
        let scanned = scan_logs(&dir);
        let st = app2.state::<AppState>();
        let mut fts = st.fts.lock_rec();
        let mut entries = scanned;
        while let Some(entry) = fts.pending.pop_front() {
            let sid = entry.service.clone();
            let dup = entry.ts >= started && entries.iter().any(|e| e.ts == entry.ts && e.service == sid && e.stream == entry.stream && e.text == entry.text);
            if !dup { push_entry(&mut entries, &sid, entry.ts, &entry.stream, &entry.text); }
        }
        fts.entries = entries;
        fts.ready = true;
        fts.fatal = false;
        drop(fts);
        util::emit_value(&app2, "fts:status", json!({"ready": true}));
    });
}

pub fn is_ready(app: &AppHandle) -> bool {
    let st = app.state::<AppState>();
    let ready = st.fts.lock_rec().ready;
    ready
}
pub fn is_fatal(app: &AppHandle) -> bool {
    let st = app.state::<AppState>();
    let fatal = st.fts.lock_rec().fatal;
    fatal
}

fn append_to_file(app: &AppHandle, sid: &str, entry: &Value) {
    if !crate::commands::is_valid_service_id(sid) { return; }
    let _g = LOG_IO.lock().unwrap_or_else(|p| p.into_inner());
    let dir = util::logs_dir(app);
    let _ = std::fs::create_dir_all(&dir);
    let path = dir.join(format!("{}.log", sid));
    if let Ok(md) = std::fs::metadata(&path) {
        if md.len() > FILE_ROTATE_BYTES {
            if let Ok(all) = std::fs::read_to_string(&path) {
                let lines: Vec<&str> = all.lines().filter(|l| !l.is_empty()).collect();
                let start = lines.len().saturating_sub(FILE_KEEP_LINES);
                let body = format!("{}\n", lines[start..].join("\n"));
                let _ = util::write_bytes_atomic(&path, body.as_bytes());
            }
        }
    }
    if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(&path) {
        let _ = writeln!(f, "{}", entry);
    }
}

/* [N82] 错误聚类缓存（对齐 Electron log-service：ensureClusters/clusterFeed/persistClusters） */
#[derive(Default)]
pub struct ClusterState {
    pub maps: std::collections::HashMap<String, serde_json::Map<String, Value>>,
    pub loaded: std::collections::HashSet<String>,
    pub dirty: std::collections::HashSet<String>,
}
fn js_word_char(c: char) -> bool { c.is_ascii_alphanumeric() || c == '_' }
fn has_word_ci(text: &str, word: &str) -> bool {
    let lower = text.to_ascii_lowercase();
    let bytes = lower.as_bytes();
    let wb = word.as_bytes();
    if wb.is_empty() || bytes.len() < wb.len() { return false; }
    let mut i = 0usize;
    while i + wb.len() <= bytes.len() {
        if &bytes[i..i + wb.len()] == wb {
            let before_ok = i == 0 || !js_word_char(bytes[i - 1] as char);
            let after = i + wb.len();
            let after_ok = after == bytes.len() || !js_word_char(bytes[after] as char);
            if before_ok && after_ok { return true; }
        }
        i += 1;
    }
    false
}
fn has_error_word(text: &str) -> bool {
    ["error", "exception", "fatal", "traceback", "failed"].iter().any(|w| has_word_ci(text, w))
}
fn replace_timestamps(s: &str) -> String {
    /* \d{4}-\d{2}-\d{2}[T ][\d:.]+Z? → TS */
    let cs: Vec<char> = s.chars().collect();
    let mut out = String::new();
    let mut i = 0usize;
    while i < cs.len() {
        let mut matched = None;
        if i + 11 <= cs.len()
            && cs[i].is_ascii_digit() && cs[i + 1].is_ascii_digit() && cs[i + 2].is_ascii_digit() && cs[i + 3].is_ascii_digit()
            && cs[i + 4] == '-' && cs[i + 5].is_ascii_digit() && cs[i + 6].is_ascii_digit()
            && cs[i + 7] == '-' && cs[i + 8].is_ascii_digit() && cs[i + 9].is_ascii_digit()
            && (cs[i + 10] == 'T' || cs[i + 10] == ' ')
        {
            let mut j = i + 11;
            while j < cs.len() && (cs[j].is_ascii_digit() || cs[j] == ':' || cs[j] == '.') { j += 1; }
            if j > i + 11 {
                if j < cs.len() && cs[j] == 'Z' { j += 1; }
                matched = Some(j);
            }
        }
        if let Some(end) = matched { out.push_str("TS"); i = end; }
        else { out.push(cs[i]); i += 1; }
    }
    out
}
fn replace_numbers(s: &str) -> String {
    /* \b\d+(\.\d+)?\b → N（含可选小数回溯） */
    let cs: Vec<char> = s.chars().collect();
    let n = cs.len();
    let mut out = String::new();
    let mut i = 0usize;
    while i < n {
        if cs[i].is_ascii_digit() && (i == 0 || !js_word_char(cs[i - 1])) {
            let mut j = i;
            while j < n && cs[j].is_ascii_digit() { j += 1; }
            if j + 1 < n && cs[j] == '.' && cs[j + 1].is_ascii_digit() {
                let mut k = j + 2;
                while k < n && cs[k].is_ascii_digit() { k += 1; }
                if k >= n || !js_word_char(cs[k]) { out.push('N'); i = k; continue; }
            }
            if j >= n || !js_word_char(cs[j]) { out.push('N'); i = j; continue; }
        }
        out.push(cs[i]);
        i += 1;
    }
    out
}
fn replace_hex_ci(s: &str) -> String {
    /* \b[0-9a-f]{8,}\b（/i）→ H */
    let cs: Vec<char> = s.chars().collect();
    let n = cs.len();
    let mut out = String::new();
    let mut i = 0usize;
    while i < n {
        if cs[i].is_ascii_hexdigit() && (i == 0 || !js_word_char(cs[i - 1])) {
            let mut j = i;
            while j < n && cs[j].is_ascii_hexdigit() { j += 1; }
            if j - i >= 8 && (j >= n || !js_word_char(cs[j])) { out.push('H'); i = j; continue; }
        }
        out.push(cs[i]);
        i += 1;
    }
    out
}
fn replace_paths(s: &str) -> String {
    /* (?:[A-Za-z]:)?[\\/][^\s'"`]+ → P */
    let cs: Vec<char> = s.chars().collect();
    let n = cs.len();
    let is_path_char = |c: char| !c.is_whitespace() && c != '\'' && c != '"' && c != '`';
    let mut out = String::new();
    let mut i = 0usize;
    while i < n {
        if i + 2 < n && cs[i].is_ascii_alphabetic() && cs[i + 1] == ':' && (cs[i + 2] == '\\' || cs[i + 2] == '/') {
            let mut j = i + 3;
            while j < n && is_path_char(cs[j]) { j += 1; }
            if j > i + 3 { out.push('P'); i = j; continue; }
        }
        if cs[i] == '\\' || cs[i] == '/' {
            let mut j = i + 1;
            while j < n && is_path_char(cs[j]) { j += 1; }
            if j > i + 1 { out.push('P'); i = j; continue; }
        }
        out.push(cs[i]);
        i += 1;
    }
    out
}
fn replace_quotes(s: &str) -> String {
    /* '[^']*'|"[^"]*" → Q */
    let cs: Vec<char> = s.chars().collect();
    let n = cs.len();
    let mut out = String::new();
    let mut i = 0usize;
    while i < n {
        if cs[i] == '\'' || cs[i] == '"' {
            let q = cs[i];
            if let Some(rel) = cs[i + 1..].iter().position(|&c| c == q) {
                out.push('Q');
                i = i + 1 + rel + 1;
                continue;
            }
        }
        out.push(cs[i]);
        i += 1;
    }
    out
}
fn collapse_ws(s: &str) -> String {
    let mut out = String::new();
    let mut in_ws = false;
    for c in s.chars() {
        if c.is_whitespace() {
            if !in_ws { out.push(' '); in_ws = true; }
        } else { out.push(c); in_ws = false; }
    }
    out.trim().to_string()
}
pub fn normalize_cluster_text(raw: &str) -> String {
    let s = replace_timestamps(&strip_ansi(raw));
    let s = replace_numbers(&s);
    let s = replace_hex_ci(&s);
    let s = replace_paths(&s);
    let s = replace_quotes(&s);
    util::truncate_chars(&collapse_ws(&s), 120)
}
fn first_colon_port(text: &str) -> Option<u64> {
    let bytes = text.as_bytes();
    let mut i = 0usize;
    while i < bytes.len() {
        if bytes[i] == b':' {
            let start = i + 1;
            let mut j = start;
            while j < bytes.len() && bytes[j].is_ascii_digit() { j += 1; }
            let len = j - start;
            if (4..=5).contains(&len) {
                if let Ok(n) = text[start..j].parse::<u64>() { return Some(n); }
            }
        }
        i += 1;
    }
    None
}
/* 对齐 Electron ensureClusters(id)：首次访问按 analysis/<id>.json 预载已持久化聚类 */
fn ensure_clusters_loaded_locked(cs: &mut ClusterState, app: &AppHandle, service_id: &str) {
    if cs.loaded.contains(service_id) { return; }
    let mut m = serde_json::Map::new();
    if crate::commands::is_valid_service_id(service_id) {
        let p = util::analysis_dir(app).join(format!("{}.json", service_id));
        if let Some(j) = std::fs::read_to_string(&p).ok().and_then(|s| serde_json::from_str::<Value>(&s).ok()) {
            if let Some(obj) = j["clusters"].as_object() {
                for (k, v) in obj { if v["count"].as_i64().unwrap_or(0) > 0 { m.insert(k.clone(), v.clone()); } }
            }
        }
    }
    cs.maps.insert(service_id.to_string(), m);
    cs.loaded.insert(service_id.to_string());
}
/* 供 analysis_get / LLM context / 告警 hint 读取内存聚类（对齐 Electron ensureClusters 实时视图） */
pub fn cluster_values(app: &AppHandle, service_id: &str) -> Vec<Value> {
    let st = app.state::<AppState>();
    let mut cs = st.clusters.lock_rec();
    ensure_clusters_loaded_locked(&mut cs, app, service_id);
    cs.maps.get(service_id).map(|m| m.values().cloned().collect()).unwrap_or_default()
}
pub fn cluster_feed(app: &AppHandle, service_id: &str, stream: &str, text: &str, ts: i64) {
    if stream != "stderr" && !has_error_word(text) { return; }
    let norm = normalize_cluster_text(text);
    if norm.is_empty() || norm.chars().count() < 4 { return; }
    let first = {
        let st = app.state::<AppState>();
        let mut cs = st.clusters.lock_rec();
        ensure_clusters_loaded_locked(&mut cs, app, service_id);
        let map = cs.maps.entry(service_id.to_string()).or_default();
        if map.len() > 500 { return; }
        let rec = map.entry(norm).or_insert_with(|| json!({
            "count": 0, "first": ts, "last": ts,
            "sample": util::truncate_chars(&strip_ansi(text), 300),
        }));
        if !rec.is_object() {
            *rec = json!({"count": 0, "first": ts, "last": ts, "sample": util::truncate_chars(&strip_ansi(text), 300)});
        }
        let count = rec["count"].as_i64().unwrap_or(0) + 1;
        rec["count"] = json!(count);
        rec["last"] = json!(ts);
        cs.dirty.insert(service_id.to_string());
        count == 1
    };
    if !first { return; }
    /* 首现聚类提案（对齐 Electron clusterFeed：原始文本判断 EADDRINUSE / Cannot find module） */
    let lower = text.to_ascii_lowercase();
    if lower.contains("eaddrinuse") {
        if let Some(port) = first_colon_port(text) {
            crate::extra::propose_action(app, "log", service_id, "kill-port", json!({"port": port}), "端口占用");
        }
    }
    if lower.contains("cannot find module") {
        crate::extra::propose_action(app, "log", service_id, "npm-install", json!({}), "依赖缺失");
    }
}
pub fn persist_clusters(app: &AppHandle) {
    let ids: Vec<String> = {
        let st = app.state::<AppState>();
        let mut cs = st.clusters.lock_rec();
        if cs.dirty.is_empty() { return; }
        cs.dirty.drain().collect()
    };
    let dir = util::analysis_dir(app);
    for id in ids {
        if !crate::commands::is_valid_service_id(&id) { continue; }
        let clusters = {
            let st = app.state::<AppState>();
            let cs = st.clusters.lock_rec();
            let Some(m) = cs.maps.get(&id) else { continue; };
            let mut entries: Vec<(&String, &Value)> = m.iter().collect();
            entries.sort_by(|a, b| b.1["last"].as_i64().unwrap_or(0).cmp(&a.1["last"].as_i64().unwrap_or(0)));
            let mut obj = serde_json::Map::new();
            for (k, v) in entries.into_iter().take(200) { obj.insert(k.clone(), v.clone()); }
            Value::Object(obj)
        };
        let _ = std::fs::create_dir_all(&dir);
        let _ = util::write_json_atomic(&dir.join(format!("{}.json", id)), &json!({"clusters": clusters}));
    }
}
/* 记录一条日志：落盘 + FTS 入索引（未就绪入 pending）+ 发射 service:log（Tauri 桥接 onLog/onLogBatch 兼容）。
   返回写入的 entry。 */
pub fn log_append(app: &AppHandle, service_id: &str, stream: &str, text: &str) -> Value {
    let entry = json!({"ts": util::now_ms(), "stream": stream, "text": text});
    append_to_file(app, service_id, &entry);
    let ts = entry["ts"].as_i64().unwrap_or(0);
    let st = app.state::<AppState>();
    {
        let mut fts = st.fts.lock_rec();
        if fts.ready {
            push_entry(&mut fts.entries, service_id, ts, stream, text);
        } else if fts.pending.len() < QUEUE_CAP {
            let clean = util::truncate_chars(&strip_ansi(text), CAP_TEXT);
            fts.pending.push_back(IndexedEntry { ts, service: service_id.to_string(), stream: stream.to_string(), text: clean });
        }
    }
    util::emit_value(app, "service:log", json!({"serviceId": service_id, "entry": entry.clone()}));
    cluster_feed(app, service_id, stream, text, ts);
    crate::otlp::otlp_feed(app, service_id, stream, text, ts);
    entry
}

/* 清空某服务索引条目（对照 Electron 清日志/删除服务；事件由调用方处理） */
pub fn drop_service(app: &AppHandle, service_id: &str) {
    let st = app.state::<AppState>();
    let mut fts = st.fts.lock_rec();
    fts.entries.retain(|e| e.service != service_id);
    fts.pending.retain(|e| e.service != service_id);
}
/* [N82] 清除服务内存聚类（对齐 Electron clearServiceLogs/deleteService：errClusters/clusterDirty.delete） */
pub fn drop_clusters(app: &AppHandle, service_id: &str) {
    let st = app.state::<AppState>();
    let mut cs = st.clusters.lock_rec();
    cs.maps.remove(service_id);
    cs.loaded.remove(service_id);
    cs.dirty.remove(service_id);
}

/* 从日志文件重建某服务索引（agent:restoreLogs 重写文件后调用） */
pub fn reindex_service(app: &AppHandle, service_id: &str) {
    let path = util::logs_dir(app).join(format!("{}.log", service_id));
    let text = std::fs::read_to_string(path).unwrap_or_default();
    let parsed: Vec<(i64, String, String)> = text.lines().filter_map(parse_log_line).collect();
    let st = app.state::<AppState>();
    let mut fts = st.fts.lock_rec();
    fts.entries.retain(|e| e.service != service_id);
    for (ts, stream, t) in parsed {
        push_entry(&mut fts.entries, service_id, ts, &stream, &t);
    }
}

fn find_ci(hay: &str, needle_lower: &str) -> Option<usize> {
    if needle_lower.is_empty() { return None; }
    hay.to_ascii_lowercase().find(needle_lower)
}

/* FTS5 trigram 风格摘要：命中两侧各留约 40 字符，命中片段用 ⟦⟧ 包裹 */
fn make_snippet(text: &str, _q_lower: &str, idx: usize, q_len: usize) -> String {
    let chars: Vec<(usize, char)> = text.char_indices().collect();
    let total = chars.len();
    let byte_to_char = |b: usize| chars.iter().position(|(bi, _)| *bi >= b).unwrap_or(total);
    let start_c = byte_to_char(idx);
    let end_c = byte_to_char(idx + q_len).min(total);
    let from_c = start_c.saturating_sub(40);
    let to_c = (end_c + 40).min(total);
    let slice_char = |a: usize, b: usize| -> String {
        if a >= total || a >= b { return String::new(); }
        text[chars[a].0..if b < total { chars[b].0 } else { text.len() }].to_string()
    };
    let before = slice_char(from_c, start_c);
    let hit = slice_char(start_c, end_c);
    let after = slice_char(end_c, to_c);
    let mut out = String::new();
    if from_c > 0 { out.push('…'); }
    out.push_str(&before);
    out.push('⟦');
    out.push_str(&hit);
    out.push('⟧');
    out.push_str(&after);
    if to_c < total { out.push('…'); }
    out
}

/* 返回 Ok(results) 或 Err(未就绪错误文本)；结果按 ts 降序截断 limit */
pub fn search_results(app: &AppHandle, p_raw: &Value) -> Result<Vec<Value>, String> {
    let p = util::sanitize_value(p_raw);
    let q = p["q"].as_str().unwrap_or("").trim().to_string();
    if q.is_empty() { return Ok(Vec::new()); }
    let st = app.state::<AppState>();
    let fts = st.fts.lock_rec();
    if !fts.ready { return Err(NOT_READY.to_string()); }
    let q_lower = q.to_ascii_lowercase();
    let q_len = q.len();
    let q_chars = q.chars().count();
    let service_filter = p["serviceId"].as_str().filter(|s| !s.is_empty());
    let stream_filter = p["stream"].as_str().filter(|s| !s.is_empty() && *s != "all");
    let from = p["from"].as_i64().or_else(|| p["from"].as_str().and_then(|s| s.parse().ok()));
    let to = p["to"].as_i64().or_else(|| p["to"].as_str().and_then(|s| s.parse().ok()));
    let limit = p["limit"]
        .as_i64().or_else(|| p["limit"].as_str().and_then(|s| s.parse().ok()))
        .map(|n| n.clamp(1, 500) as usize).unwrap_or(200);
    let mut results: Vec<Value> = Vec::new();
    for e in fts.entries.iter() {
        if let Some(f) = service_filter { if f != e.service { continue; } }
        if let Some(sf) = stream_filter { if sf != e.stream { continue; } }
        if let Some(f) = from { if e.ts < f { continue; } }
        if let Some(t) = to { if e.ts > t { continue; } }
        let idx = match find_ci(&e.text, &q_lower) { Some(i) => i, None => continue };
        let snip = if q_chars >= 3 { make_snippet(&e.text, &q_lower, idx, q_len) } else { e.text.clone() };
        results.push(json!({"ts": e.ts, "service": e.service, "stream": e.stream, "snip": snip}));
    }
    drop(fts);
    results.sort_by(|a, b| b["ts"].as_i64().unwrap_or(0).cmp(&a["ts"].as_i64().unwrap_or(0)));
    results.truncate(limit);
    Ok(results)
}

pub fn search(app: &AppHandle, p: &Value) -> Value {
    match search_results(app, p) {
        Ok(results) => json!({"ok": true, "results": results}),
        Err(e) => json!({"ok": false, "error": e}),
    }
}

/* 读取某服务日志尾部（service:getLogs IPC；最多 3000 行，与 Electron LOG_LIMIT 对齐） */
pub fn tail_logs(app: &AppHandle, service_id: &str, max_lines: usize) -> Vec<Value> {
    if !crate::commands::is_valid_service_id(service_id) { return Vec::new(); }
    let p = util::logs_dir(app).join(format!("{}.log", service_id));
    let text = std::fs::read_to_string(p).unwrap_or_default();
    let lines: Vec<&str> = text.lines().filter(|l| !l.is_empty()).collect();
    let start = lines.len().saturating_sub(max_lines);
    lines[start..].iter().filter_map(|l| serde_json::from_str::<Value>(l).ok()).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn strip_ansi_removes_csi_and_osc() {
        assert_eq!(strip_ansi("\x1b[31mred\x1b[0m ok"), "red ok");
        assert_eq!(strip_ansi("a\x1b]0;title\x07b"), "ab");
        assert_eq!(strip_ansi("plain"), "plain");
    }

    #[test]
    fn snippet_wraps_match_and_trims() {
        let text = "hello world, this is a service log line with needle inside it";
        let idx = find_ci(text, "needle").unwrap();
        let snip = make_snippet(text, "needle", idx, 6);
        assert!(snip.contains("⟦needle⟧"), "{}", snip);
        let long = format!("{}needle{}", "a".repeat(100), "b".repeat(100));
        let idx2 = find_ci(&long, "needle").unwrap();
        let snip2 = make_snippet(&long, "needle", idx2, 6);
        assert!(snip2.starts_with('…') && snip2.ends_with('…'), "{}", snip2);
        assert!(snip2.contains("⟦needle⟧"));
    }

    #[test]
    fn parse_log_line_skips_invalid() {
        assert!(parse_log_line("not json").is_none());
        assert!(parse_log_line("").is_none());
        assert!(parse_log_line("{\"ts\":1}").is_none());
        let (ts, stream, text) = parse_log_line("{\"ts\":123,\"stream\":\"stderr\",\"text\":\"boom\"}").unwrap();
        assert_eq!((ts, stream.as_str(), text.as_str()), (123, "stderr", "boom"));
    }

    #[test]
    fn find_ci_is_ascii_case_insensitive_and_byte_safe() {
        let s = "Error: Needle 中文 Needle";
        let idx = find_ci(s, "needle").unwrap();
        assert_eq!(&s[idx..idx + 6], "Needle");
        assert!(find_ci(s, "missing").is_none());
        assert!(find_ci(s, "").is_none());
    }

    #[test]
    fn first_colon_port_matches_js_regex() {
        assert_eq!(first_colon_port("listen EADDRINUSE: address already in use :::3000"), Some(3000));
        assert_eq!(first_colon_port("port:54321"), Some(54321));
        assert_eq!(first_colon_port("foo :123 no"), None);
        assert_eq!(first_colon_port("x :123456 y"), None);
    }

    #[test]
    fn normalize_cluster_text_matches_electron() {
        assert_eq!(
            normalize_cluster_text("2026-12-21T12:34:56.789Z Error: failed at /home/user/app/main.js:42 quote 'abc' \"def\" id deadbeef12 1234.5"),
            "TS Error: failed at P quote Q Q id H N");
        assert_eq!(
            normalize_cluster_text("Error: listen EADDRINUSE: address already in use :::3000"),
            "Error: listen EADDRINUSE: address already in use :::N");
        assert_eq!(
            normalize_cluster_text("Cannot find module 'express' Require stack: - C:\\app\\index.js"),
            "Cannot find module Q Require stack: - P");
        assert_eq!(
            normalize_cluster_text("line1\n\t  line2  0x1f id 12345678"),
            "line1 line2 0x1f id N");
        assert_eq!(
            normalize_cluster_text("Error: bad value 12ab 12.34x v1.2.3"),
            "Error: bad value 12ab N.34x v1.N");
        assert_eq!(
            normalize_cluster_text("abc 'unterminated quote ok"),
            "abc 'unterminated quote ok");
        assert!(has_error_word("Error: boom"));
        assert!(!has_error_word("errorless"));
        assert!(!has_error_word("terror"));
    }
}
