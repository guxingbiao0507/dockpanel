//! Feishu / Lark, DingTalk and WeCom group robots.
//!
//! Their webhook URLs are pasted into upstream's generic "Webhook URL" field;
//! the payload is reshaped here to what each robot expects, so no new setting
//! or column is needed. Any other URL keeps upstream's payload.

use serde_json::{json, Value};

/// The robot's own payload for `url`, or `None` when it is not one of them.
pub fn shape(url: &str, subject: &str, message: &str) -> Option<Value> {
    let host = url.strip_prefix("https://")?.split(['/', '?', ':']).next()?.to_ascii_lowercase();
    let text = if message.is_empty() { subject.to_string() } else { format!("{subject}\n{message}") };
    match host.as_str() {
        "open.feishu.cn" | "open.larksuite.com" => Some(json!({ "msg_type": "text", "content": { "text": text } })),
        "oapi.dingtalk.com" => Some(json!({ "msgtype": "text", "text": { "content": text } })),
        "qyapi.weixin.qq.com" => Some(json!({ "msgtype": "text", "text": { "content": text } })),
        _ => None,
    }
}

/// Upstream's webhook payload, turned into the robot's own when `url` is one.
/// Slack- and Discord-shaped payloads (`text` / `content`) pass through as well,
/// so a robot URL pasted into either of those fields also works.
pub fn reshape(url: &str, payload: Value) -> Value {
    let pick = |k: &str| payload.get(k).and_then(|v| v.as_str()).unwrap_or("").to_string();
    let (subject, message) = match (pick("title"), pick("message")) {
        (t, m) if !t.is_empty() || !m.is_empty() => (t, m),
        _ => (pick("text"), pick("content")),
    };
    let (subject, message) = if subject.is_empty() { (message, String::new()) } else { (subject, message) };
    shape(url, &subject, &message).unwrap_or(payload)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn robots_get_their_own_payload_and_others_do_not() {
        let f = shape("https://open.feishu.cn/open-apis/bot/v2/hook/x", "告警", "磁盘已满").unwrap();
        assert_eq!(f["msg_type"], "text");
        assert_eq!(f["content"]["text"], "告警\n磁盘已满");
        assert_eq!(shape("https://oapi.dingtalk.com/robot/send?access_token=x", "a", "b").unwrap()["text"]["content"], "a\nb");
        assert_eq!(shape("https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=x", "a", "b").unwrap()["msgtype"], "text");
        assert!(shape("https://example.com/hook", "a", "b").is_none());
        // A look-alike host or plain http is not a robot.
        assert!(shape("https://open.feishu.cn.evil.example/x", "a", "b").is_none());
        assert!(shape("http://oapi.dingtalk.com/robot/send", "a", "b").is_none());
        let up = json!({ "title": "t", "message": "m", "severity": "critical" });
        assert_eq!(reshape("https://example.com/h", up.clone()), up);
        assert_eq!(reshape("https://open.feishu.cn/open-apis/bot/v2/hook/x", up)["content"]["text"], "t\nm");
        assert_eq!(reshape("https://oapi.dingtalk.com/robot/send", json!({ "text": "only" }))["text"]["content"], "only");
    }
}
