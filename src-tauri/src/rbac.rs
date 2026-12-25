/* [N131 R299] RBAC/策略校验 Rust 纯函数（对齐 scripts/rbac-lib.js + scripts/policy-lib.js）。
   与 Node 共享 test/fixtures/rbac-vectors.json 向量；仅非默认 Tauri 轨纯函数层。 */
use serde_json::{json, Map, Value};

pub fn level(role: &str) -> Option<i32> {
    match role {
        "viewer" => Some(0),
        "operator" => Some(1),
        "approver" => Some(2),
        "admin" => Some(3),
        _ => None,
    }
}

pub fn action_level(action: &str) -> Option<i32> {
    match action {
        "read" => Some(0),
        "propose" => Some(1),
        "approve" => Some(2),
        "admin" => Some(3),
        _ => None,
    }
}

/** deny-by-default：未知角色/动作恒 false。 */
pub fn can(role: &str, action: &str) -> bool {
    let Some(r) = level(role) else { return false; };
    let need = action_level(action).unwrap_or(99);
    r >= need
}

fn acl_entries(policy: &Value) -> Option<&Map<String, Value>> {
    policy.get("allowTagsPerUser").and_then(Value::as_object)
}

/** 显式用户优先、其次 '*'；均无 → None（不限制）；列出但非数组 → Some(空) fail-closed。 */
pub fn allowed_tags_for(user: &str, policy: &Value) -> Option<Vec<String>> {
    let entries = acl_entries(policy)?;
    let tags = if let Some(t) = entries.get(user) {
        t
    } else if let Some(t) = entries.get("*") {
        t
    } else {
        return None;
    };
    let Some(arr) = tags.as_array() else { return Some(Vec::new()); };
    Some(arr.iter().filter_map(|x| x.as_str()).map(|s| s.trim()).filter(|s| !s.is_empty()).map(|s| s.to_string()).collect())
}

pub fn can_access_service(user: &str, role: &str, svc: &Value, policy: &Value) -> bool {
    if role == "admin" { return true; }
    let Some(allowed) = allowed_tags_for(user, policy) else { return true; };
    if allowed.is_empty() { return false; }
    let Some(tags) = svc.get("tags").and_then(Value::as_array) else { return false; };
    tags.iter().filter_map(|t| t.as_str()).any(|t| allowed.iter().any(|a| a == t))
}

pub fn filter_visible_services(user: &str, role: &str, services: &[Value], policy: &Value) -> Vec<Value> {
    if role == "admin" { return services.to_vec(); }
    let Some(allowed) = allowed_tags_for(user, policy) else { return services.to_vec(); };
    if allowed.is_empty() { return Vec::new(); }
    services.iter().filter(|svc| {
        svc.get("tags").and_then(Value::as_array)
            .map(|tags| tags.iter().filter_map(|t| t.as_str()).any(|t| allowed.iter().any(|a| a == t)))
            .unwrap_or(false)
    }).cloned().collect()
}

fn valid_user(user: &str) -> bool {
    let n = user.chars().count();
    (1..=64).contains(&n) && user.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '@' | '*' | '-'))
}

fn push_allow_tags_violations(policy: &Value, out: &mut Vec<String>) {
    let Some(p) = policy.as_object() else { return; };
    let Some(raw) = p.get("allowTagsPerUser") else { return; };
    let Some(m) = raw.as_object() else {
        out.push("allowTagsPerUser: 必须为用户到标签数组的对象".into());
        return;
    };
    if m.len() > 200 { out.push("allowTagsPerUser: 用户数超过上限 200".into()); }
    for (user, tags) in m {
        if !valid_user(user) { out.push(format!("allowTagsPerUser.{}: 用户名不合法", user)); }
        let Some(arr) = tags.as_array() else {
            out.push(format!("allowTagsPerUser.{}: 必须为标签数组", user));
            continue;
        };
        if arr.len() > 50 { out.push(format!("allowTagsPerUser.{}: 标签数超过上限 50", user)); }
        for tag in arr {
            let ok = tag.as_str().map(|s| { let t = s.trim(); !t.is_empty() && t.chars().count() <= 40 }).unwrap_or(false);
            if !ok { out.push(format!("allowTagsPerUser.{}: 标签须为非空字符串且 ≤40 字", user)); }
        }
    }
}

pub fn validate_allow_tags_per_user(policy: &Value) -> Vec<String> {
    let mut out = Vec::new();
    push_allow_tags_violations(policy, &mut out);
    out
}

/** 策略即代码：forbiddenEnvKeys 明文/env 与 requiredHealthTags 健康检查校验 + allowTagsPerUser 结构校验。 */
pub fn validate_policy(services: &[Value], policy: &Value) -> Value {
    let mut violations: Vec<String> = Vec::new();
    push_allow_tags_violations(policy, &mut violations);
    let forbidden: Vec<String> = policy.get("forbiddenEnvKeys").and_then(Value::as_array)
        .map(|a| a.iter().filter_map(|x| x.as_str()).map(|s| s.to_string()).collect()).unwrap_or_default();
    let required: Vec<String> = policy.get("requiredHealthTags").and_then(Value::as_array)
        .map(|a| a.iter().filter_map(|x| x.as_str()).map(|s| s.to_string()).collect()).unwrap_or_default();
    for s in services {
        let name = s.get("name").and_then(Value::as_str).filter(|x| !x.is_empty())
            .or_else(|| s.get("id").and_then(Value::as_str)).unwrap_or("");
        if let Some(env) = s.get("env").and_then(Value::as_array) {
            for ev in env {
                let key = ev.get("key").and_then(Value::as_str).unwrap_or("");
                let value = ev.get("value").and_then(Value::as_str).unwrap_or("");
                let key_lc = key.to_lowercase();
                let hit = forbidden.iter().any(|k| key_lc.contains(k.as_str()));
                if hit && !value.contains("${SECRET:") {
                    violations.push(format!("{}.env.{}: 明文敏感键（应使用 ${{SECRET:}} 引用）", name, key));
                }
            }
        }
        let tags: Vec<String> = s.get("tags").and_then(Value::as_array)
            .map(|a| a.iter().filter_map(|x| x.as_str()).map(|x| x.to_string()).collect()).unwrap_or_default();
        let requires_health = required.iter().any(|t| tags.iter().any(|x| x == t));
        let no_health = s.get("health").map(|h| h.get("type").and_then(Value::as_str) == Some("none")).unwrap_or(true);
        if requires_health && no_health {
            violations.push(format!("{}: 标签 [{}] 要求配置健康检查", name, required.join("/")));
        }
    }
    json!({"ok": violations.is_empty(), "violations": violations})
}

#[cfg(test)]
mod tests {
    use super::*;
    fn fixture() -> Value {
        serde_json::from_str(include_str!("../../test/fixtures/rbac-vectors.json")).expect("rbac fixture 非法")
    }
    #[test]
    fn fixture_role_matrix_and_acl_vectors() {
        let f = fixture();
        for c in f["canCases"].as_array().unwrap() {
            assert_eq!(can(c["role"].as_str().unwrap(), c["action"].as_str().unwrap()), c["expect"].as_bool().unwrap());
        }
        for c in f["allowedTagsCases"].as_array().unwrap() {
            let got = allowed_tags_for(c["user"].as_str().unwrap(), &c["policy"]);
            let want: Option<Vec<String>> = if c["expect"].is_null() { None } else {
                Some(c["expect"].as_array().unwrap().iter().map(|x| x.as_str().unwrap().to_string()).collect())
            };
            assert_eq!(got, want, "allowedTagsFor 向量不一致: {}", c["user"]);
        }
        for c in f["canAccessCases"].as_array().unwrap() {
            let got = can_access_service(c["user"].as_str().unwrap(), c["role"].as_str().unwrap(), &c["svc"], &c["policy"]);
            assert_eq!(got, c["expect"].as_bool().unwrap(), "canAccessService 向量不一致");
        }
        for c in f["filterCases"].as_array().unwrap() {
            let services: Vec<Value> = c["services"].as_array().unwrap().clone();
            let got: Vec<Value> = filter_visible_services(c["user"].as_str().unwrap(), c["role"].as_str().unwrap(), &services, &c["policy"])
                .into_iter().map(|s| s["id"].clone()).collect();
            assert_eq!(Value::Array(got), c["expect"], "filterVisibleServices 向量不一致");
        }
    }
    #[test]
    fn fixture_policy_validation_vectors_and_limits() {
        let f = fixture();
        for c in f["policyCases"].as_array().unwrap() {
            let services = c["services"].as_array().unwrap().clone();
            assert_eq!(validate_policy(&services, &c["policy"]), c["expect"], "validatePolicy 向量不一致");
        }
        let mut many = Map::new();
        for i in 0..201 { many.insert(format!("u{}", i), json!([])); }
        let v = validate_allow_tags_per_user(&json!({"allowTagsPerUser": many}));
        assert!(v.iter().any(|x| x.contains("上限 200")));
        let mut tags: Vec<Value> = Vec::new();
        for i in 0..51 { tags.push(json!(format!("t{}", i))); }
        let v2 = validate_allow_tags_per_user(&json!({"allowTagsPerUser": {"a": tags}}));
        assert!(v2.iter().any(|x| x.contains("标签数超过上限 50")));
    }
}
