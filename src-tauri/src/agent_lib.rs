/* [N131 R298] Tauri B5 代理动作纯函数：端口持有者输出解析（netstat/lsof）与提案状态机。
   仅非默认 Tauri 轨纯函数层；命令级流程由 extra.rs 注入调用。 */
pub const AGENT_ACTIONS: [&str; 5] = ["restart-service", "docker-restart", "prune-logs", "npm-install", "kill-port"];

pub fn is_allowed_action(action: &str) -> bool {
    AGENT_ACTIONS.contains(&action)
}

/** 提案状态机：仅 pending 可决策；拒绝→rejected；批准且动作白名单内→done，否则 failed。 */
pub fn next_status(current: &str, event: &str, action: &str) -> Result<&'static str, &'static str> {
    if current != "pending" { return Err("not pending"); }
    match event {
        "reject" => Ok("rejected"),
        "approve" => Ok(if is_allowed_action(action) { "done" } else { "failed" }),
        _ => Err("unknown event"),
    }
}

fn port_token_matches(token: &str, port: u64) -> bool {
    token.rsplit_once(':').map(|(_, p)| p == port.to_string()).unwrap_or(false)
}

/** Windows `netstat -ano` 输出解析：仅 LISTENING 行、本地地址精确匹配端口、PID>0。 */
pub fn parse_netstat_pid(output: &str, port: u64) -> Option<u32> {
    for line in output.lines() {
        let toks: Vec<&str> = line.split_whitespace().collect();
        if toks.len() < 4 { continue; }
        if !toks.iter().any(|t| t.eq_ignore_ascii_case("LISTENING")) { continue; }
        if !port_token_matches(toks[1], port) { continue; }
        if let Some(pid) = toks.last().and_then(|s| s.parse::<u32>().ok()) {
            if pid > 0 { return Some(pid); }
        }
    }
    None
}

/** Linux `lsof -t -i:<port>` 输出解析：取首个非空正整数行。 */
pub fn parse_lsof_pid(output: &str) -> Option<u32> {
    output.lines().map(str::trim).find(|l| !l.is_empty())
        .and_then(|l| l.parse::<u32>().ok()).filter(|pid| *pid > 0)
}

pub fn parse_port_holder(output: &str, port: u64, windows: bool) -> Option<u32> {
    if windows { parse_netstat_pid(output, port) } else { parse_lsof_pid(output) }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn netstat_parses_exact_port_and_listen_only() {
        let out = "  TCP    0.0.0.0:30000          0.0.0.0:0              LISTENING       111\n  TCP    127.0.0.1:3000         0.0.0.0:0              LISTENING       222\n  TCP    [::]:3000              [::]:0                 LISTENING       333\n";
        assert_eq!(parse_netstat_pid(out, 3000), Some(222));
        assert_eq!(parse_netstat_pid(out, 30000), Some(111));
        assert_eq!(parse_netstat_pid(out, 300), None);
        assert_eq!(parse_netstat_pid(out, 4000), None);
        let established = "  TCP    127.0.0.1:3000         127.0.0.1:50000        ESTABLISHED     444\n";
        assert_eq!(parse_netstat_pid(established, 3000), None);
        let zero_pid = "  TCP    127.0.0.1:3000         0.0.0.0:0              LISTENING       0\n  TCP    127.0.0.1:3000         0.0.0.0:0              LISTENING       555\n";
        assert_eq!(parse_netstat_pid(zero_pid, 3000), Some(555));
        assert_eq!(parse_netstat_pid("", 3000), None);
    }

    #[test]
    fn lsof_and_dispatch() {
        assert_eq!(parse_lsof_pid(" 123 \n456\n"), Some(123));
        assert_eq!(parse_lsof_pid("\n\n"), None);
        assert_eq!(parse_lsof_pid("not-a-pid\n"), None);
        let win = "  TCP    127.0.0.1:8080         0.0.0.0:0              LISTENING       777\n";
        assert_eq!(parse_port_holder(win, 8080, true), Some(777));
        assert_eq!(parse_port_holder("777\n", 8080, false), Some(777));
        assert_eq!(parse_port_holder("", 8080, false), None);
    }

    #[test]
    fn proposal_state_machine() {
        assert!(is_allowed_action("kill-port"));
        assert!(!is_allowed_action("rm-rf"));
        assert_eq!(next_status("pending", "reject", "kill-port"), Ok("rejected"));
        assert_eq!(next_status("pending", "approve", "restart-service"), Ok("done"));
        assert_eq!(next_status("pending", "approve", "unknown"), Ok("failed"));
        assert_eq!(next_status("done", "approve", "kill-port"), Err("not pending"));
        assert_eq!(next_status("rejected", "reject", "kill-port"), Err("not pending"));
        assert_eq!(next_status("pending", "bogus", "kill-port"), Err("unknown event"));
    }
}
