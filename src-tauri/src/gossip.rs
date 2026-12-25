/* [N131 R286] 联邦 gossip v2 Rust 侧纯函数：与 scripts/fed-gossip-lib.js 同语义（LWW/版本向量/
   delta 构造与校验合并/快照墓碑/定向选点/分区健康状态机），共享 test/fixtures/gossip-vectors.json 向量。
   仅非默认 Tauri 轨的纯函数层；命令级接线不在此处（默认发布轨保持 Electron）。 */
use serde_json::{json, Map, Value};

pub const KINDS: [&str; 3] = ["services", "profiles", "alerts"];
pub const MAX_CLOCK: i64 = 0x7fff_ffff;
pub const MAX_ID: usize = 128;
pub const MAX_ORIGIN: usize = 64;

fn num_f64(v: &Value) -> Option<f64> {
    match v {
        Value::Number(n) => n.as_f64(),
        Value::String(s) => s.trim().parse::<f64>().ok(),
        _ => None,
    }
}

fn num_value(f: f64) -> Value {
    if f.is_finite() && f.fract() == 0.0 && f.abs() < 9.0e15 { json!(f as i64) } else { json!(f) }
}

pub fn empty_vector() -> Value {
    json!({"services": 0, "profiles": 0, "alerts": 0})
}

pub fn normalize_vector(v: &Value) -> Value {
    let mut out = Map::new();
    for k in KINDS {
        let n = v.get(k).and_then(num_f64).filter(|n| n.is_finite() && *n >= 0.0);
        let val = match n {
            Some(n) => (n.floor() as i64).min(MAX_CLOCK),
            None => 0,
        };
        out.insert(k.to_string(), json!(val));
    }
    Value::Object(out)
}

fn vec_of(v: &Value, kind: &str) -> i64 {
    v.get(kind).and_then(Value::as_i64).unwrap_or(0)
}

pub fn normalize_known(raw: &Value) -> Value {
    normalize_known_max(raw, 200)
}

pub fn normalize_known_max(raw: &Value, max_origins: usize) -> Value {
    let mut out = Map::new();
    let Some(obj) = raw.as_object() else { return Value::Object(out) };
    let mut n = 0usize;
    for (origin, vec) in obj {
        if n >= max_origins { break; }
        let o = origin.trim();
        if o.is_empty() || o.len() > MAX_ORIGIN { continue; }
        out.insert(o.to_string(), normalize_vector(vec));
        n += 1;
    }
    Value::Object(out)
}

pub fn stable_json(v: &Value) -> String {
    match v {
        Value::Array(a) => {
            let parts: Vec<String> = a.iter().map(stable_json).collect();
            format!("[{}]", parts.join(","))
        }
        Value::Object(m) => {
            let mut keys: Vec<&String> = m.keys().collect();
            keys.sort();
            let parts: Vec<String> = keys.iter().map(|k| {
                format!("{}:{}", serde_json::to_string(*k).unwrap_or_default(), stable_json(&m[*k]))
            }).collect();
            format!("{{{}}}", parts.join(","))
        }
        _ => serde_json::to_string(v).unwrap_or_default(),
    }
}

pub fn version_greater(a: &Value, b: &Value) -> bool {
    if a.is_null() { return false; }
    if b.is_null() { return true; }
    let aseq = a.get("seq").and_then(Value::as_f64).unwrap_or(f64::NEG_INFINITY);
    let bseq = b.get("seq").and_then(Value::as_f64).unwrap_or(f64::NEG_INFINITY);
    if aseq != bseq { return aseq > bseq; }
    let ats = a.get("ts").and_then(Value::as_f64).unwrap_or(f64::NEG_INFINITY);
    let bts = b.get("ts").and_then(Value::as_f64).unwrap_or(f64::NEG_INFINITY);
    if ats != bts { return ats > bts; }
    let ao = a.get("origin").and_then(Value::as_str).unwrap_or("");
    let bo = b.get("origin").and_then(Value::as_str).unwrap_or("");
    ao > bo
}

pub fn create_gossip_state(node_id: &str, now: i64) -> Value {
    let node: String = {
        let s = if node_id.is_empty() { "self" } else { node_id };
        s.chars().take(MAX_ORIGIN).collect()
    };
    let mut known = Map::new();
    known.insert(node.clone(), empty_vector());
    json!({
        "node": node,
        "clock": 0,
        "items": {"services": {}, "profiles": {}, "alerts": {}},
        "known": Value::Object(known),
        "local": {"services": {}, "profiles": {}, "alerts": {}},
        "dirty": {"services": {}, "profiles": {}, "alerts": {}},
        "createdAt": now,
    })
}

pub fn version_vector(state: &Value) -> Value {
    normalize_known(&state["known"])
}

fn valid_kind_id(kind: &str, id: &str) -> bool {
    KINDS.contains(&kind) && !id.is_empty() && id.len() <= MAX_ID
}

pub fn write_local(state: &mut Value, kind: &str, id: &str, value: Value, deleted: bool, now: i64) -> Value {
    let clock = state["clock"].as_i64().unwrap_or(0).max(0).saturating_add(1).min(MAX_CLOCK);
    let node = state["node"].as_str().unwrap_or("self").to_string();
    let seq = clock;
    state["clock"] = json!(seq);
    let ts = now.max(0);
    let item = json!({
        "kind": kind,
        "id": id,
        "value": if deleted { Value::Null } else { value },
        "deleted": deleted,
        "seq": seq,
        "ts": ts,
        "origin": node,
    });
    if !state["items"][kind].is_object() { state["items"][kind] = json!({}); }
    state["items"][kind][id] = item.clone();
    let ns = node.as_str();
    if !state["known"][ns].is_object() { state["known"][ns] = empty_vector(); }
    let cur_known = vec_of(&state["known"][ns], kind);
    if !state["known"][ns][kind].is_number() { state["known"][ns][kind] = json!(0); }
    state["known"][ns][kind] = json!(cur_known.max(seq));
    if !state["dirty"][kind].is_object() { state["dirty"][kind] = json!({}); }
    state["dirty"][kind][id] = json!(true);
    item
}

pub fn local_put(state: &mut Value, kind: &str, id: &str, value: &Value, now: i64) -> Result<bool, String> {
    if !valid_kind_id(kind, id) { return Err("gossip kind/id 非法".into()); }
    let canon = stable_json(value);
    let cur = state["items"][kind][id].clone();
    if !cur.is_null() && cur.get("deleted").and_then(Value::as_bool) == Some(false)
        && stable_json(&cur["value"]) == canon {
        state["local"][kind][id] = json!(canon);
        return Ok(false);
    }
    write_local(state, kind, id, value.clone(), false, now);
    state["local"][kind][id] = json!(canon);
    Ok(true)
}

pub fn local_delete(state: &mut Value, kind: &str, id: &str, now: i64) -> Result<bool, String> {
    if !valid_kind_id(kind, id) { return Err("gossip kind/id 非法".into()); }
    let cur = state["items"][kind][id].clone();
    let had_local = state["local"][kind].as_object().map(|m| m.contains_key(id)).unwrap_or(false);
    if let Some(m) = state["local"][kind].as_object_mut() { m.remove(id); }
    let is_tomb = cur.is_null() || cur.get("deleted").and_then(Value::as_bool) == Some(true);
    if is_tomb && !had_local { return Ok(false); }
    write_local(state, kind, id, Value::Null, true, now);
    Ok(true)
}

pub fn trim_tombstones(state: &mut Value, kind: &str, limit: usize) {
    let node = state["node"].as_str().unwrap_or("").to_string();
    let mut tombs: Vec<(i64, String)> = state["items"][kind].as_object().map(|m| {
        m.iter().filter_map(|(id, item)| {
            let is_local_tomb = item.get("deleted").and_then(Value::as_bool) == Some(true)
                && item.get("origin").and_then(Value::as_str) == Some(node.as_str());
            if is_local_tomb { Some((item.get("seq").and_then(Value::as_i64).unwrap_or(0), id.clone())) } else { None }
        }).collect()
    }).unwrap_or_default();
    if tombs.len() <= limit { return; }
    tombs.sort_by(|a, b| a.0.cmp(&b.0));
    let drop_n = tombs.len() - limit;
    if let Some(m) = state["items"][kind].as_object_mut() {
        for (_, id) in tombs.into_iter().take(drop_n) { m.remove(&id); }
    }
}

pub fn sync_snapshot(state: &mut Value, snapshot: &Value, now: i64, tombstone_limit: usize) -> Value {
    let mut put = 0usize;
    let mut deleted = 0usize;
    for kind in KINDS {
        let next: Map<String, Value> = snapshot.get(kind).and_then(Value::as_object).cloned().unwrap_or_default();
        let prev: Map<String, Value> = state["local"][kind].as_object().cloned().unwrap_or_default();
        for (id, val) in &next {
            if id.len() > MAX_ID { continue; }
            let canon = stable_json(val);
            if prev.get(id).and_then(Value::as_str) == Some(canon.as_str()) { continue; }
            write_local(state, kind, id, val.clone(), false, now);
            state["local"][kind][id] = json!(canon);
            put += 1;
        }
        let prev_keys: Vec<String> = prev.keys().cloned().collect();
        for id in prev_keys {
            if next.contains_key(&id) { continue; }
            write_local(state, kind, &id, Value::Null, true, now);
            if let Some(m) = state["local"][kind].as_object_mut() { m.remove(&id); }
            deleted += 1;
        }
        trim_tombstones(state, kind, tombstone_limit);
    }
    json!({"changed": put + deleted, "put": put, "deleted": deleted})
}

pub fn normalize_entry(e: &Value) -> Result<Value, String> {
    let Some(obj) = e.as_object() else { return Err("delta 条目非法".into()); };
    let kind = obj.get("kind").and_then(Value::as_str).unwrap_or("");
    let id = obj.get("id").and_then(Value::as_str).unwrap_or("");
    let origin = obj.get("origin").and_then(Value::as_str).unwrap_or("").trim();
    if !KINDS.contains(&kind) || id.is_empty() || id.len() > MAX_ID { return Err("delta 条目 kind/id 非法".into()); }
    if origin.is_empty() || origin.len() > MAX_ORIGIN { return Err("delta 条目 origin 非法".into()); }
    let seq = obj.get("seq").and_then(num_f64).filter(|n| n.is_finite() && n.fract() == 0.0 && *n >= 1.0 && *n <= MAX_CLOCK as f64)
        .ok_or_else(|| "delta 条目 seq 非法".to_string())?;
    let ts = obj.get("ts").and_then(num_f64).filter(|n| n.is_finite() && *n >= 0.0)
        .ok_or_else(|| "delta 条目 ts 非法".to_string())?;
    let deleted = obj.get("deleted").and_then(Value::as_bool).ok_or_else(|| "delta 条目 deleted 非法".to_string())?;
    let value = if deleted {
        Value::Null
    } else {
        let Some(v) = obj.get("value") else { return Err("delta 条目缺少 value".into()); };
        v.clone()
    };
    Ok(json!({
        "kind": kind,
        "id": id,
        "origin": origin,
        "seq": seq as i64,
        "ts": num_value(ts),
        "deleted": deleted,
        "value": value,
    }))
}

pub fn apply_delta(state: &mut Value, delta: &Value, max_entries: usize) -> Result<Value, String> {
    if delta.get("v").and_then(Value::as_i64) != Some(2) { return Err("delta 版本非法".into()); }
    let entries = delta.get("entries").and_then(Value::as_array).ok_or_else(|| "delta entries 非法".to_string())?;
    if entries.len() > max_entries { return Err("delta 条目过多".into()); }
    let mut norm = Vec::with_capacity(entries.len());
    for e in entries { norm.push(normalize_entry(e)?); }
    let mut changed = 0usize;
    for entry in &norm {
        let origin = entry["origin"].as_str().unwrap_or("").to_string();
        let kind = entry["kind"].as_str().unwrap_or("").to_string();
        let id = entry["id"].as_str().unwrap_or("").to_string();
        let seq = entry["seq"].as_i64().unwrap_or(0);
        let os = origin.as_str();
        let ks = kind.as_str();
        let cur_known = state["known"][os].clone();
        if !cur_known.is_object() { state["known"][os] = empty_vector(); }
        else if state["known"][os][ks].is_null() { state["known"][os][ks] = json!(0); }
        let known_seq = vec_of(&state["known"][os], ks);
        if seq > known_seq { state["known"][os][ks] = json!(seq); }
        let cur = state["items"][ks][id.as_str()].clone();
        if cur.is_null() || version_greater(entry, &cur) {
            state["items"][ks][id.as_str()] = entry.clone();
            changed += 1;
        }
        if seq > state["clock"].as_i64().unwrap_or(0) { state["clock"] = json!(seq); }
    }
    Ok(json!({"applied": norm.len(), "changed": changed}))
}

pub fn build_delta(state: &Value, since: &Value, full: bool, limit: usize, now: i64) -> Value {
    let since_norm = normalize_known(since);
    let lim = if limit == 0 { 200 } else { limit.clamp(1, 1000) };
    let mut all: Vec<(usize, i64, String, Value)> = Vec::new();
    for (ki, kind) in KINDS.iter().enumerate() {
        let Some(items) = state["items"][kind].as_object() else { continue; };
        for (id, item) in items {
            if item.is_null() { continue; }
            let origin = item.get("origin").and_then(Value::as_str).unwrap_or("");
            let seq = item.get("seq").and_then(Value::as_i64).unwrap_or(0);
            if !full {
                let known = since_norm.get(origin).map(|v| vec_of(v, kind)).unwrap_or(0);
                if seq <= known { continue; }
            }
            let deleted = item.get("deleted").and_then(Value::as_bool).unwrap_or(false);
            let entry = json!({
                "kind": item.get("kind").and_then(Value::as_str).unwrap_or(kind),
                "id": item.get("id").and_then(Value::as_str).unwrap_or(id.as_str()),
                "origin": origin,
                "seq": seq,
                "ts": item.get("ts").cloned().unwrap_or(json!(0)),
                "deleted": deleted,
                "value": if deleted { Value::Null } else { item.get("value").cloned().unwrap_or(Value::Null) },
            });
            all.push((ki, seq, id.clone(), entry));
        }
    }
    all.sort_by(|a, b| a.0.cmp(&b.0).then(a.1.cmp(&b.1)).then(a.2.cmp(&b.2)));
    let more = all.len() > lim;
    let entries: Vec<Value> = all.into_iter().take(lim).map(|(_, _, _, e)| e).collect();
    json!({
        "v": 2,
        "node": state["node"].clone(),
        "entries": entries,
        "more": more,
        "full": full,
        "clock": state["clock"].clone(),
        "vector": version_vector(state),
        "generatedAt": now,
    })
}

pub fn pick_gossip_peers(ids: &[String], k: usize, round: i64) -> Vec<String> {
    let mut list: Vec<String> = ids.iter()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .collect();
    list.sort();
    list.dedup();
    let len = list.len();
    if len == 0 || k == 0 { return Vec::new(); }
    let n = k.min(len);
    let start = (((round % len as i64) + len as i64) % len as i64) as usize;
    (0..n).map(|i| list[(start + i) % len].clone()).collect()
}

pub fn advance_peer_health(prev: &Value, reachable: bool, now: i64, down_after_ms: i64, min_heal_interval_ms: i64) -> (Value, Option<&'static str>) {
    let mut p: Map<String, Value> = prev.as_object().cloned().unwrap_or_default();
    let mut event: Option<&'static str> = None;
    if !reachable {
        if p.get("reachable").and_then(Value::as_bool) != Some(false) {
            p.insert("reachable".into(), json!(false));
            p.insert("downSince".into(), json!(now));
        } else if p.get("downSince").and_then(Value::as_i64).is_none() {
            p.insert("downSince".into(), json!(now));
        }
        let down_since = p.get("downSince").and_then(Value::as_i64).unwrap_or(now);
        let partitioned = p.get("partitioned").and_then(Value::as_bool).unwrap_or(false);
        if !partitioned && now - down_since >= down_after_ms.max(0) {
            p.insert("partitioned".into(), json!(true));
            p.insert("lastEventAt".into(), json!(now));
            event = Some("partition");
        }
    } else {
        let was_partitioned = p.get("partitioned").and_then(Value::as_bool).unwrap_or(false);
        if was_partitioned {
            p.insert("partitioned".into(), json!(false));
            p.insert("downSince".into(), json!(0));
            let last_heal = p.get("lastHealAt").and_then(Value::as_i64).unwrap_or(0);
            if last_heal == 0 || now - last_heal >= min_heal_interval_ms.max(0) {
                p.insert("lastHealAt".into(), json!(now));
                p.insert("lastEventAt".into(), json!(now));
                event = Some("heal");
            }
        } else if p.get("reachable").and_then(Value::as_bool) == Some(false) {
            p.insert("downSince".into(), json!(0));
        }
        p.insert("reachable".into(), json!(true));
    }
    p.insert("lastCheckAt".into(), json!(now));
    (Value::Object(p), event)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fixture() -> Value {
        serde_json::from_str(include_str!("../../test/fixtures/gossip-vectors.json")).expect("gossip fixture 非法")
    }

    fn apply_ops(state: &mut Value, ops: &Value) {
        for op in ops.as_array().unwrap() {
            let kind = op["kind"].as_str().unwrap();
            let id = op["id"].as_str().unwrap();
            let now = op["now"].as_i64().unwrap();
            if op["op"].as_str() == Some("delete") {
                local_delete(state, kind, id, now).unwrap();
            } else {
                local_put(state, kind, id, &op["value"], now).unwrap();
            }
        }
    }

    fn live_view(state: &Value) -> Value {
        let mut out = Map::new();
        for kind in KINDS {
            let mut m = Map::new();
            if let Some(items) = state["items"][kind].as_object() {
                for (id, item) in items {
                    if item.get("deleted").and_then(Value::as_bool) != Some(true) {
                        m.insert(id.clone(), item["value"].clone());
                    }
                }
            }
            out.insert(kind.to_string(), Value::Object(m));
        }
        Value::Object(out)
    }

    #[test]
    fn fixture_normalize_stable_vector_peers() {
        let f = fixture();
        for c in f["normalizeVector"].as_array().unwrap() {
            assert_eq!(normalize_vector(&c["in"]), c["out"], "normalizeVector 向量不一致");
        }
        let nk = &f["normalizeKnown"];
        let got = normalize_known(&nk["in"]);
        let keys: Vec<&String> = got.as_object().unwrap().keys().collect();
        let want_keys: Vec<&str> = nk["outKeys"].as_array().unwrap().iter().map(|v| v.as_str().unwrap()).collect();
        assert_eq!(keys, want_keys.iter().collect::<Vec<_>>());
        assert_eq!(got["p1"], nk["outP1"]);
        assert_eq!(got["bad"], nk["outBad"]);
        for c in f["stableJson"].as_array().unwrap() {
            assert_eq!(stable_json(&c["in"]), c["out"].as_str().unwrap());
        }
        for c in f["versionGreater"].as_array().unwrap() {
            assert_eq!(version_greater(&c["a"], &c["b"]), c["out"].as_bool().unwrap(), "versionGreater 向量不一致");
        }
        for c in f["pickPeers"].as_array().unwrap() {
            let ids: Vec<String> = c["ids"].as_array().unwrap().iter().map(|v| v.as_str().unwrap().to_string()).collect();
            let k = c["k"].as_u64().unwrap() as usize;
            let round = c["round"].as_i64().unwrap();
            let got: Vec<Value> = pick_gossip_peers(&ids, k, round).into_iter().map(Value::String).collect();
            assert_eq!(Value::Array(got), c["out"], "pickPeers 向量不一致");
        }
    }

    #[test]
    fn fixture_apply_delta_and_invalid_rejected_atomically() {
        let f = fixture();
        let fx = &f["applyDelta"];
        let mut st = create_gossip_state(fx["node"].as_str().unwrap(), 1);
        apply_ops(&mut st, &fx["ops"]);
        let res = apply_delta(&mut st, &fx["delta"], 2000).unwrap();
        assert_eq!(res["applied"], fx["expect"]["applied"]);
        assert_eq!(res["changed"], fx["expect"]["changed"]);
        assert_eq!(live_view(&st), fx["expect"]["live"]);
        assert_eq!(st["known"]["A"], fx["expect"]["knownA"]);
        assert_eq!(st["known"]["B"], fx["expect"]["knownB"]);
        assert_eq!(st["clock"], fx["expect"]["clock"]);
        let again = apply_delta(&mut st, &fx["delta"], 2000).unwrap();
        assert_eq!(again["changed"], fx["expect"]["reapplyChanged"]);

        /* 非法条目任一命中即整体拒绝且无副作用 */
        let before = st.clone();
        for bad in fx["invalidEntries"].as_array().unwrap() {
            let delta = json!({"v": 2, "entries": [bad.clone()]});
            assert!(apply_delta(&mut st, &delta, 2000).is_err(), "非法条目应被拒绝: {}", bad);
            assert_eq!(st, before, "非法 delta 不得产生副作用");
        }
        assert!(apply_delta(&mut st, &json!({"v": 1, "entries": []}), 2000).is_err());
        let one = json!({"v": 2, "entries": [fx["delta"]["entries"][0].clone()]});
        assert!(apply_delta(&mut st, &one, 0).is_err());
        assert!(apply_delta(&mut st, &json!({"v": 2, "entries": []}), 0).is_ok());
        let too_many = json!({"v": 2, "entries": fx["delta"]["entries"].as_array().unwrap().iter().take(2).cloned().collect::<Vec<_>>()});
        assert!(apply_delta(&mut st, &too_many, 1).is_err());
    }

    #[test]
    fn fixture_build_delta_paging_full_and_since() {
        let f = fixture();
        let fx = &f["buildDelta"];
        let mut st = create_gossip_state(fx["node"].as_str().unwrap(), 1);
        apply_ops(&mut st, &fx["ops"]);
        assert_eq!(st["clock"], fx["expectClock"]);
        for c in fx["calls"].as_array().unwrap() {
            let d = build_delta(&st, &c["since"], c["full"].as_bool().unwrap(), c["limit"].as_u64().unwrap() as usize, 30);
            let keys: Vec<String> = d["entries"].as_array().unwrap().iter()
                .map(|e| format!("{}:{}", e["kind"].as_str().unwrap(), e["id"].as_str().unwrap()))
                .collect();
            let want: Vec<String> = c["expectKeys"].as_array().unwrap().iter().map(|v| v.as_str().unwrap().to_string()).collect();
            assert_eq!(keys, want);
            assert_eq!(d["more"], c["expectMore"]);
            assert_eq!(d["full"], c["expectFull"]);
            let deleted = d["entries"].as_array().unwrap().iter().filter(|e| e["deleted"].as_bool() == Some(true)).count();
            assert_eq!(deleted as u64, c["expectDeleted"].as_u64().unwrap());
            assert_eq!(d["vector"]["A"], fx["expectVector"]);
        }
    }

    #[test]
    fn fixture_sync_snapshot_tombstone_and_remote_protection() {
        let f = fixture();
        let fx = &f["syncSnapshot"];
        let mut a = create_gossip_state("A", 1);
        local_put(&mut a, "services", "s1", &json!({"name": "S1"}), 100).unwrap();
        let mut b = create_gossip_state("B", 1);
        local_put(&mut b, "profiles", "remoteP", &json!({"name": "RP"}), 101).unwrap();
        let delta = build_delta(&b, &a["known"], false, 200, 100);
        apply_delta(&mut a, &delta, 2000).unwrap();
        let r1 = sync_snapshot(&mut a, &json!({"services": {"s1": {"name": "S1"}, "s2": {"name": "S2"}}, "profiles": {"p1": {"name": "P1"}}, "alerts": {}}), 200, 200);
        assert_eq!(r1, fx["expectFirst"]);
        let r2 = sync_snapshot(&mut a, &json!({"services": {"s1": {"name": "S1"}}, "profiles": {"p1": {"name": "P1"}}, "alerts": {}}), 201, 200);
        assert_eq!(r2, fx["expectSecond"]);
        assert_eq!(a["items"]["services"]["s2"]["deleted"], true);
        assert_eq!(a["items"]["services"]["s2"]["origin"], "A");
        assert_eq!(a["items"]["profiles"]["remoteP"]["deleted"], false);
        assert_eq!(a["items"]["profiles"]["remoteP"]["value"]["name"], "RP");

        let mut t = create_gossip_state("T", 1);
        for i in 0..5 {
            local_put(&mut t, "alerts", &format!("a{}", i), &json!({"i": i}), i + 1).unwrap();
        }
        sync_snapshot(&mut t, &json!({"services": {}, "profiles": {}, "alerts": {}}), 100, 2);
        let mut tombs: Vec<String> = t["items"]["alerts"].as_object().unwrap().iter()
            .filter(|(_, x)| x["deleted"].as_bool() == Some(true))
            .map(|(id, _)| id.clone()).collect();
        tombs.sort();
        let want: Vec<String> = fx["expectTombstones"].as_array().unwrap().iter().map(|v| v.as_str().unwrap().to_string()).collect();
        assert_eq!(tombs, want);
    }

    #[test]
    fn fixture_health_partition_once_and_heal_cooldown() {
        let f = fixture();
        let fx = &f["health"];
        let down_after = fx["downAfterMs"].as_i64().unwrap();
        let min_heal = fx["minHealIntervalMs"].as_i64().unwrap();
        let mut prev = json!({});
        let mut events: Vec<Value> = Vec::new();
        for step in fx["steps"].as_array().unwrap() {
            let (state, ev) = advance_peer_health(&prev, step["reachable"].as_bool().unwrap(), step["now"].as_i64().unwrap(), down_after, min_heal);
            prev = state;
            events.push(match ev { Some(s) => json!(s), None => Value::Null });
        }
        assert_eq!(Value::Array(events), fx["expectEvents"]);
        assert_eq!(prev, fx["expectState"]);
    }
}
