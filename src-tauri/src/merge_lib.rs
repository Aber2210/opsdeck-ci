/* [N131 R299] 三方自动合并 Rust 纯函数（对齐 scripts/merge-lib.js：diffFields/autoMergeProposal）。
   与 Node 共享 test/fixtures/merge-vectors.json 向量；仅非默认 Tauri 轨纯函数层。 */
use serde_json::{json, Map, Value};

fn obj(v: &Value) -> Option<&Map<String, Value>> { v.as_object() }

fn json_str(v: Option<&Value>) -> Option<String> {
    v.map(|x| serde_json::to_string(x).unwrap_or_default())
}

/** 仅提案方相对 base 变化的字段自动生效；双改字段进入 conflicts；提案退回本地值忽略。 */
pub fn diff_fields(cur: &Value, base: &Value, prop: &Value) -> Value {
    let c = obj(cur);
    let b = obj(base);
    let p = obj(prop);
    let mut keys: Vec<String> = Vec::new();
    for src in [c, b, p] {
        if let Some(m) = src {
            for k in m.keys() {
                if !keys.iter().any(|x| x == k) { keys.push(k.clone()); }
            }
        }
    }
    let mut auto = Map::new();
    let mut conflicts: Vec<Value> = Vec::new();
    for k in keys {
        let cv = c.and_then(|m| m.get(&k));
        let bv = b.and_then(|m| m.get(&k));
        let pv = p.and_then(|m| m.get(&k));
        let cs = json_str(cv);
        let bs = json_str(bv);
        let ps = json_str(pv);
        if ps == cs { continue; }
        if cs == bs {
            auto.insert(k, pv.cloned().unwrap_or(Value::Null));
        } else if ps != bs {
            conflicts.push(Value::String(k));
        }
    }
    json!({"auto": Value::Object(auto), "conflicts": Value::Array(conflicts)})
}

/** 服务级三方合并：新增自动；双改字段进 conflicts；本地未动删除自动、本地改过删除冲突。 */
pub fn auto_merge_proposal(current: &Value, base: &Value, proposal: &Value) -> Value {
    let cm = obj(current);
    let bm = obj(base);
    let pm = obj(proposal);
    let mut auto = Map::new();
    let mut conflicts: Vec<Value> = Vec::new();
    if let Some(pmap) = pm {
        for (id, prop) in pmap {
            let Some(cur_v) = cm.and_then(|m| m.get(id)) else {
                auto.insert(id.clone(), prop.clone());
                continue;
            };
            let empty = json!({});
            let base_v = bm.and_then(|m| m.get(id)).unwrap_or(&empty);
            let r = diff_fields(cur_v, base_v, prop);
            let has_conflict = r["conflicts"].as_array().map(|a| !a.is_empty()).unwrap_or(false);
            if has_conflict {
                conflicts.push(json!({"id": id, "fields": r["conflicts"]}));
            } else {
                let mut merged = cur_v.as_object().cloned().unwrap_or_default();
                if let Some(a) = r["auto"].as_object() {
                    for (k, v) in a { merged.insert(k.clone(), v.clone()); }
                }
                auto.insert(id.clone(), Value::Object(merged));
            }
        }
    }
    if let Some(cmap) = cm {
        for (id, cur) in cmap {
            if pm.map(|m| m.contains_key(id)).unwrap_or(false) { continue; }
            let base_v = bm.and_then(|m| m.get(id)).cloned().unwrap_or(Value::Null);
            if *cur == base_v { /* 本地未动 → 自动删除（不写入 auto） */ }
            else { conflicts.push(json!({"id": id, "fields": ["__deleted__"]})); }
        }
    }
    let fully = conflicts.is_empty();
    json!({"auto": Value::Object(auto), "conflicts": Value::Array(conflicts), "fullyAuto": fully})
}

#[cfg(test)]
mod tests {
    use super::*;
    fn fixture() -> Value {
        serde_json::from_str(include_str!("../../test/fixtures/merge-vectors.json")).expect("merge fixture 非法")
    }
    #[test]
    fn fixture_diff_fields_matches_node_vectors() {
        let f = fixture();
        for c in f["diffCases"].as_array().unwrap() {
            assert_eq!(diff_fields(&c["cur"], &c["base"], &c["prop"]), c["expect"], "diffFields 向量不一致");
        }
    }
    #[test]
    fn fixture_auto_merge_matches_node_vectors() {
        let f = fixture();
        for c in f["mergeCases"].as_array().unwrap() {
            let got = auto_merge_proposal(&c["current"], &c["base"], &c["proposal"]);
            assert_eq!(got, c["expect"], "autoMergeProposal 向量不一致: {}", c["name"]);
        }
    }
}
