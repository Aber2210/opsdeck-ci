/** [v15] 增量 SSE 解析（跨块断行安全）；parse_sse 保持 v14.3 API 兼容 */
pub struct SseParser { buf: String }
impl SseParser {
    pub fn new() -> Self { SseParser { buf: String::new() } }
    pub fn feed(&mut self, chunk: &str) -> Vec<(String, String)> {
        self.buf.push_str(chunk);
        let mut frames = Vec::new();
        while let Some(idx) = self.buf.find("\n\n") {
            let block: String = self.buf.drain(..idx + 2).collect();
            frames.push(parse_block(&block));
        }
        frames
    }
    pub fn flush(&mut self) -> Vec<(String, String)> {
        if self.buf.is_empty() { return Vec::new(); }
        let rest = std::mem::take(&mut self.buf);
        vec![parse_block(&rest)]
    }
}
fn parse_block(block: &str) -> (String, String) {
    let mut event = String::new();
    let mut data: Vec<&str> = Vec::new();
    for line in block.lines() {
        if let Some(v) = line.strip_prefix("event:") { event = v.trim().to_string(); }
        else if let Some(v) = line.strip_prefix("data:") { data.push(v.trim_start()); }
    }
    (event, data.join("\n"))
}
pub fn parse_sse(input: &str) -> Vec<(String, String)> {
    let mut p = SseParser::new();
    let mut out = p.feed(input);
    out.extend(p.flush());
    out
}
#[cfg(test)] mod tests {
    #[test]
    fn incremental_split_mid_line() {
        let mut p = super::SseParser::new();
        assert!(p.feed("event: a\nda").is_empty());          /* 半行不成帧 */
        let f = p.feed("ta: x\n\n");
        assert_eq!(f, vec![("a".into(), "x".into())]);
        assert!(p.flush().is_empty());
    }
    #[test]
    fn incremental_multiple_and_tail() {
        let mut p = super::SseParser::new();
        let f = p.feed("data: 1\n\ndata: 2\n\ndata: 3");
        assert_eq!(f.len(), 2);
        assert_eq!(p.flush(), vec![("".into(), "3".into())]);
    }
    #[test]
    fn compat_parse_sse() {                                  /* v14.3 既有用例保持绿 */
        let v = super::parse_sse("event: a\ndata: l1\ndata: l2\n\nevent: b\ndata: x");
        assert_eq!(v, vec![("a".into(), "l1\nl2".into()), ("b".into(), "x".into())]);
    }
}
