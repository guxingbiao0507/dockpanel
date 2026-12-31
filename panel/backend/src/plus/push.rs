//! One HTTP request that reaches every notification channel the account has.
//!
//! A backup script, a CI job or a device that wants to tell somebody something
//! had no way in: alerts are raised by the panel's own checks only. A push key
//! is an address such a script can call — `curl` with a title and a text — and
//! the message goes out through the channels already set under notifications
//! (mail, Slack, Discord, the webhook that also speaks Feishu / DingTalk / WeCom)
//! and into the panel's own notification list.
//!
//! The key is the whole credential, so only its hash is kept; it is shown once.
//! A key can send messages and nothing else.

use std::collections::HashMap;
use std::sync::{LazyLock, Mutex};
use std::time::{Duration, Instant};

use axum::{
    extract::{Path, Query, State},
    http::StatusCode,
    routing::{get, post, put},
    Json, Router,
};
use serde::Deserialize;
use serde_json::json;
use sha2::{Digest, Sha256};
use uuid::Uuid;

use super::R;
use crate::auth::AdminUser;
use crate::error::{err, internal_error};
use crate::AppState;

pub const DDL: &str = "CREATE TABLE IF NOT EXISTS plus_push_keys (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    token_hash TEXT NOT NULL UNIQUE,
    hint TEXT NOT NULL DEFAULT '',
    enabled BOOLEAN NOT NULL DEFAULT TRUE,
    used_count BIGINT NOT NULL DEFAULT 0,
    last_used_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
)";

pub const DDL_LOG: &str = "CREATE TABLE IF NOT EXISTS plus_push_log (
    id BIGSERIAL PRIMARY KEY,
    key_id UUID NOT NULL REFERENCES plus_push_keys(id) ON DELETE CASCADE,
    title TEXT NOT NULL,
    level TEXT NOT NULL,
    channels INT NOT NULL DEFAULT 0,
    sent_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
)";

/// One key may send this many messages a minute: enough for a script that reports
/// each step, not enough for a loop gone wrong to bury a chat group.
const PER_MINUTE: usize = 20;
const TITLE_MAX: usize = 200;
const TEXT_MAX: usize = 4000;
/// The log keeps this many messages per key.
const LOG_KEEP: i64 = 200;

static RECENT: LazyLock<Mutex<HashMap<Uuid, Vec<Instant>>>> = LazyLock::new(|| Mutex::new(HashMap::new()));

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/plus/push/keys", get(keys).post(create))
        .route("/api/plus/push/keys/{id}", put(update).delete(remove))
        .route("/api/plus/push/log", get(log))
        .route("/api/plus/push/send/{token}", post(send).get(send_query))
}

fn hash(token: &str) -> String {
    hex::encode(Sha256::digest(token.as_bytes()))
}

/// Whether one more message fits in this key's minute; counts it if so.
fn allow(recent: &mut Vec<Instant>, now: Instant) -> bool {
    recent.retain(|t| now.duration_since(*t) < Duration::from_secs(60));
    if recent.len() >= PER_MINUTE {
        return false;
    }
    recent.push(now);
    true
}

/// `info`, `warning` or `critical`, whatever spelling the caller used.
fn level_of(given: Option<&str>) -> &'static str {
    match given.unwrap_or("").trim().to_ascii_lowercase().as_str() {
        "critical" | "error" | "fatal" | "严重" => "critical",
        "warning" | "warn" | "警告" => "warning",
        _ => "info",
    }
}

fn clip(text: &str, max: usize) -> String {
    let text = text.trim();
    if text.chars().count() <= max {
        text.to_string()
    } else {
        format!("{}…", text.chars().take(max).collect::<String>())
    }
}

async fn keys(State(state): State<AppState>, AdminUser(claims): AdminUser) -> R {
    let rows: Vec<(Uuid, String, String, bool, i64, Option<chrono::DateTime<chrono::Utc>>, chrono::DateTime<chrono::Utc>)> = sqlx::query_as("SELECT id, name, hint, enabled, used_count, last_used_at, created_at FROM plus_push_keys WHERE user_id = $1 ORDER BY created_at").bind(claims.sub).fetch_all(&state.db).await.map_err(|e| internal_error("push keys", e))?;
    let channels = crate::services::notifications::get_user_channels(&state.db, claims.sub, None).await;
    let ready: Vec<&str> = channels.as_ref().map(|c| [("邮件", c.email.is_some()), ("Slack", c.slack_url.is_some()), ("Discord", c.discord_url.is_some()), ("PagerDuty", c.pagerduty_key.is_some()), ("Webhook", c.webhook_url.is_some())].into_iter().filter(|(_, on)| *on).map(|(n, _)| n).collect()).unwrap_or_default();
    Ok(Json(json!({
        "keys": rows.into_iter().map(|(id, name, hint, enabled, used, last, created)| json!({ "id": id, "name": name, "hint": hint, "enabled": enabled, "used_count": used, "last_used_at": last, "created_at": created })).collect::<Vec<_>>(),
        "channels": ready,
        "per_minute": PER_MINUTE,
    })))
}

#[derive(Deserialize)]
struct NewKey {
    name: String,
}

async fn create(State(state): State<AppState>, AdminUser(claims): AdminUser, Json(body): Json<NewKey>) -> R {
    let name = body.name.trim();
    if name.is_empty() || name.chars().count() > 60 {
        return Err(err(StatusCode::BAD_REQUEST, "名称不能为空，最多 60 个字"));
    }
    let token = format!("{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple());
    let hint = token[token.len() - 4..].to_string();
    let row: (Uuid,) = sqlx::query_as("INSERT INTO plus_push_keys (user_id, name, token_hash, hint) VALUES ($1, $2, $3, $4) RETURNING id").bind(claims.sub).bind(name).bind(hash(&token)).bind(&hint).fetch_one(&state.db).await.map_err(|e| internal_error("push key create", e))?;
    super::audit(&state, &claims, None, "plus.push.key.create", "push", name).await;
    // The only time the key leaves the panel.
    Ok(Json(json!({ "id": row.0, "name": name, "hint": hint, "token": token })))
}

#[derive(Deserialize)]
struct KeyChange {
    enabled: bool,
}

async fn update(State(state): State<AppState>, AdminUser(claims): AdminUser, Path(id): Path<Uuid>, Json(body): Json<KeyChange>) -> R {
    let row: Option<(String,)> = sqlx::query_as("UPDATE plus_push_keys SET enabled = $1 WHERE id = $2 AND user_id = $3 RETURNING name").bind(body.enabled).bind(id).bind(claims.sub).fetch_optional(&state.db).await.map_err(|e| internal_error("push key update", e))?;
    let Some((name,)) = row else {
        return Err(err(StatusCode::NOT_FOUND, "没有这个推送地址"));
    };
    super::audit(&state, &claims, None, if body.enabled { "plus.push.key.enable" } else { "plus.push.key.disable" }, "push", &name).await;
    Ok(Json(json!({ "ok": true })))
}

async fn remove(State(state): State<AppState>, AdminUser(claims): AdminUser, Path(id): Path<Uuid>) -> R {
    let row: Option<(String,)> = sqlx::query_as("DELETE FROM plus_push_keys WHERE id = $1 AND user_id = $2 RETURNING name").bind(id).bind(claims.sub).fetch_optional(&state.db).await.map_err(|e| internal_error("push key delete", e))?;
    let Some((name,)) = row else {
        return Err(err(StatusCode::NOT_FOUND, "没有这个推送地址"));
    };
    super::audit(&state, &claims, None, "plus.push.key.delete", "push", &name).await;
    Ok(Json(json!({ "ok": true })))
}

async fn log(State(state): State<AppState>, AdminUser(claims): AdminUser) -> R {
    let rows: Vec<(String, String, String, i32, chrono::DateTime<chrono::Utc>)> = sqlx::query_as("SELECT k.name, l.title, l.level, l.channels, l.sent_at FROM plus_push_log l JOIN plus_push_keys k ON k.id = l.key_id WHERE k.user_id = $1 ORDER BY l.id DESC LIMIT 100").bind(claims.sub).fetch_all(&state.db).await.map_err(|e| internal_error("push log", e))?;
    Ok(Json(json!({ "log": rows.into_iter().map(|(key, title, level, channels, at)| json!({ "key": key, "title": title, "level": level, "channels": channels, "sent_at": at })).collect::<Vec<_>>() })))
}

#[derive(Deserialize, Default)]
struct Message {
    title: Option<String>,
    /// The text. `content`, `body`, `message` and `text` are all taken: scripts
    /// written for other push services use one of them.
    #[serde(alias = "body", alias = "message", alias = "text", alias = "msg")]
    content: Option<String>,
    #[serde(alias = "severity", alias = "priority")]
    level: Option<String>,
}

async fn send(State(state): State<AppState>, Path(token): Path<String>, body: Option<Json<Message>>) -> R {
    deliver(&state, &token, body.map(|b| b.0).unwrap_or_default()).await
}

async fn send_query(State(state): State<AppState>, Path(token): Path<String>, Query(q): Query<Message>) -> R {
    deliver(&state, &token, q).await
}

async fn deliver(state: &AppState, token: &str, m: Message) -> R {
    // One answer for a wrong key and a disabled one: the address does not say which keys exist.
    let key: Option<(Uuid, Uuid, String)> = sqlx::query_as("SELECT id, user_id, name FROM plus_push_keys WHERE token_hash = $1 AND enabled").bind(hash(token)).fetch_optional(&state.db).await.map_err(|e| internal_error("push send", e))?;
    let Some((key_id, user, key_name)) = key else {
        return Err(err(StatusCode::NOT_FOUND, "推送地址不存在或已停用"));
    };
    let title = clip(m.title.as_deref().unwrap_or(""), TITLE_MAX);
    let text = clip(m.content.as_deref().unwrap_or(""), TEXT_MAX);
    if title.is_empty() && text.is_empty() {
        return Err(err(StatusCode::BAD_REQUEST, "要有 title 或 content"));
    }
    let title = if title.is_empty() { clip(text.lines().next().unwrap_or(""), 60) } else { title };
    if !allow(RECENT.lock().unwrap_or_else(|e| e.into_inner()).entry(key_id).or_default(), Instant::now()) {
        return Err(err(StatusCode::TOO_MANY_REQUESTS, "发得太快了：每个推送地址每分钟最多 20 条"));
    }
    let level = level_of(m.level.as_deref());
    let subject = match level {
        "critical" => format!("[严重] {title}"),
        "warning" => format!("[警告] {title}"),
        _ => title.clone(),
    };
    let body = if text.is_empty() { format!("来自推送地址「{key_name}」") } else { format!("{text}\n\n来自推送地址「{key_name}」") };
    let channels = crate::services::notifications::get_user_channels(&state.db, user, None).await;
    let count = channels.as_ref().map(|c| [c.email.is_some(), c.slack_url.is_some(), c.discord_url.is_some(), c.pagerduty_key.is_some(), c.webhook_url.is_some()].into_iter().filter(|on| *on).count()).unwrap_or(0);
    if let Some(c) = channels {
        let html = format!("<h3>{}</h3><p style=\"white-space:pre-wrap\">{}</p>", crate::helpers::html_escape(&subject), crate::helpers::html_escape(&body));
        // Sent in the background: the script that called is not kept waiting for a mail server.
        let (db, subject, body) = (state.db.clone(), subject.clone(), body.clone());
        tokio::spawn(async move {
            crate::services::notifications::send_notification(&db, &c, &subject, &body, &html, None).await;
        });
    }
    crate::services::notifications::notify_panel(&state.db, Some(user), &subject, &body, level, "push", Some("/notifications")).await;
    let _ = sqlx::query("UPDATE plus_push_keys SET used_count = used_count + 1, last_used_at = NOW() WHERE id = $1").bind(key_id).execute(&state.db).await;
    let _ = sqlx::query("INSERT INTO plus_push_log (key_id, title, level, channels) VALUES ($1, $2, $3, $4)").bind(key_id).bind(&title).bind(level).bind(count as i32).execute(&state.db).await;
    let _ = sqlx::query("DELETE FROM plus_push_log WHERE key_id = $1 AND id <= (SELECT id FROM plus_push_log WHERE key_id = $1 ORDER BY id DESC OFFSET $2 LIMIT 1)").bind(key_id).bind(LOG_KEEP).execute(&state.db).await;
    Ok(Json(json!({ "ok": true, "channels": count, "level": level })))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_key_sends_twenty_a_minute_and_no_more() {
        let start = Instant::now();
        let mut recent = Vec::new();
        for _ in 0..PER_MINUTE {
            assert!(allow(&mut recent, start));
        }
        assert!(!allow(&mut recent, start + Duration::from_secs(30)));
        // A minute after the first ones they no longer count.
        assert!(allow(&mut recent, start + Duration::from_secs(61)));
    }

    #[test]
    fn levels_and_long_texts_are_brought_into_shape() {
        assert_eq!(level_of(None), "info");
        assert_eq!(level_of(Some(" ERROR ")), "critical");
        assert_eq!(level_of(Some("warn")), "warning");
        assert_eq!(level_of(Some("严重")), "critical");
        assert_eq!(level_of(Some("anything else")), "info");
        assert_eq!(clip("  短  ", 10), "短");
        assert_eq!(clip("一二三四五六", 3), "一二三…");
    }

    #[test]
    fn a_message_is_read_under_the_names_other_services_use() {
        let m: Message = serde_json::from_str(r#"{"title":"备份完成","body":"用时 3 分钟","priority":"warn"}"#).unwrap();
        assert_eq!((m.title.as_deref(), m.content.as_deref(), level_of(m.level.as_deref())), (Some("备份完成"), Some("用时 3 分钟"), "warning"));
        let m: Message = serde_json::from_str(r#"{"text":"只有正文"}"#).unwrap();
        assert_eq!(m.content.as_deref(), Some("只有正文"));
    }
}
