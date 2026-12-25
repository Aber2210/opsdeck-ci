/* [N131 R285] INI 解析/迁移纯函数（对齐 scripts/migrate-lib.js parseIni 与 migrate-parse 映射）：
   重复节合并、注释/无效行忽略、空值保留、引号剥离；migrate_ini 输出 systemd/supervisor 迁移项，
   未知段保留并告警。共享 test/fixtures/ini-vectors.json 向量；仅非默认 Tauri 轨纯函数层。 */
use serde_json::{json, Map, Value};

fn valid_key(s: &str) -> bool {
    !s.is_empty() && s.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | '-'))
}

fn parse_section_line(line: &str) -> Option<String> {
    let t = line.trim_end();
    if !t.starts_with('[') || !t.ends_with(']') || t.len() < 3 { return None; }
    let inner = &t[1..t.len() - 1];
    if inner.is_empty() || inner.contains(']') { return None; }
    Some(inner.to_string())
}

fn parse_kv_line(line: &str) -> Option<(String, String)> {
    let eq = line.find('=')?;
    let left = line[..eq].trim_end();
    if !valid_key(left) { return None; }
    let mut val = line[eq + 1..].trim().to_string();
    if val.starts_with('"') || val.starts_with('\'') { val.remove(0); }
    if val.ends_with('"') || val.ends_with('\'') { val.pop(); }
    Some((left.to_string(), val))
}

fn parse_ini_tracked(text: &str) -> (Value, Vec<String>) {
    let mut out = Map::new();
    let mut warnings: Vec<String> = Vec::new();
    let mut sec: Option<String> = None;
    for raw in text.split('\n') {
        let line = raw.strip_suffix('\r').unwrap_or(raw);
        if let Some(name) = parse_section_line(line) {
            if out.contains_key(&name) {
                warnings.push(format!("duplicate section: {}", name));
            } else {
                out.insert(name.clone(), Value::Object(Map::new()));
            }
            sec = Some(name);
            continue;
        }
        let Some(ref s) = sec else { continue; };
        let Some((k, v)) = parse_kv_line(line) else { continue; };
        if let Some(sec_obj) = out.get_mut(s).and_then(Value::as_object_mut) {
            sec_obj.insert(k, Value::String(v));
        }
    }
    (Value::Object(out), warnings)
}

pub fn parse_ini(text: &str) -> Value {
    parse_ini_tracked(text).0
}

fn sec_str<'a>(sections: &'a Value, sec: &str, key: &str) -> Option<&'a str> {
    sections.get(sec).and_then(|s| s.get(key)).and_then(Value::as_str).filter(|s| !s.is_empty())
}

/** parseIni + systemd/supervisor 迁移映射：未知段保留在 sections 并告警；重复节告警且后值覆盖。 */
pub fn migrate_ini(text: &str, source_name: &str, base_dir: &str) -> Value {
    let (sections, mut warnings) = parse_ini_tracked(text);
    let mut items: Vec<Value> = Vec::new();
    if let Some(map) = sections.as_object() {
        for name in map.keys() {
            let known = matches!(name.as_str(), "Unit" | "Service" | "Install") || name.starts_with("program:");
            if !known { warnings.push(format!("unknown section: {}", name)); }
        }
    }
    if let Some(cmd) = sec_str(&sections, "Service", "ExecStart") {
        let name = sec_str(&sections, "Unit", "Description").unwrap_or(source_name);
        let cwd = sec_str(&sections, "Service", "WorkingDirectory").unwrap_or("/");
        items.push(json!({"name": name, "cwd": cwd, "cmd": cmd, "type": "generic", "port": null, "source": "systemd"}));
    }
    if let Some(map) = sections.as_object() {
        for (name, sec) in map {
            let Some(prog) = name.strip_prefix("program:") else { continue; };
            let Some(cmd) = sec.get("command").and_then(Value::as_str).filter(|s| !s.is_empty()) else { continue; };
            let item_name = if prog.is_empty() { "sup" } else { prog };
            let cwd = sec.get("directory").and_then(Value::as_str).filter(|s| !s.is_empty()).unwrap_or(base_dir);
            items.push(json!({"name": item_name, "cwd": cwd, "cmd": cmd, "type": "generic", "port": null, "source": "supervisor"}));
        }
    }
    json!({"ok": true, "sections": sections, "items": Value::Array(items), "warnings": warnings})
}

#[cfg(test)]
mod tests {
    use super::*;
    fn fixture() -> Value {
        serde_json::from_str(include_str!("../../test/fixtures/ini-vectors.json")).expect("ini fixture 非法")
    }
    #[test]
    fn fixture_parse_ini_matches_node_vectors() {
        let f = fixture();
        for c in f["parseCases"].as_array().unwrap() {
            assert_eq!(parse_ini(c["text"].as_str().unwrap()), c["expect"], "parseIni 向量不一致: {}", c["name"]);
        }
        let dup = &f["duplicate"];
        let (sections, warnings) = parse_ini_tracked(dup["text"].as_str().unwrap());
        assert_eq!(sections, dup["expectSections"]);
        assert_eq!(warnings, dup["expectWarnings"].as_array().unwrap().iter().map(|x| x.as_str().unwrap().to_string()).collect::<Vec<_>>());
    }
    #[test]
    fn fixture_migrate_ini_items_and_warnings() {
        let f = fixture();
        for c in f["migrateCases"].as_array().unwrap() {
            let out = migrate_ini(c["text"].as_str().unwrap(), c["sourceName"].as_str().unwrap(), c["baseDir"].as_str().unwrap());
            assert_eq!(out["items"], c["expectItems"], "migrate 项不一致: {}", c["name"]);
            assert_eq!(out["warnings"], c["expectWarnings"], "migrate 告警不一致: {}", c["name"]);
            let keys: Vec<Value> = out["sections"].as_object().unwrap().keys().map(|k| Value::String(k.clone())).collect();
            assert_eq!(Value::Array(keys), c["expectSectionKeys"], "未知段保留不一致: {}", c["name"]);
            assert!(out["sections"].as_object().unwrap().len() == c["expectSectionKeys"].as_array().unwrap().len());
        }
    }
}
