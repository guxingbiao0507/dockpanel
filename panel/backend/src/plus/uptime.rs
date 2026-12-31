//! What the uptime monitors lacked next to a dedicated uptime tool.
//!
//! Upstream checks URLs, ports, pings and heartbeats and keeps every check, but a
//! list of monitors showed only the last one: whether a monitor has been flapping
//! all morning, and how available it was this month, took one request per monitor
//! and the original interface. `overview` answers that for all of the caller's
//! monitors in one go.
//!
//! It also watches the certificate of every HTTPS monitor. Upstream knows the
//! expiry of certificates the panel itself issued; a monitor on somebody else's
//! site — the point of monitoring external addresses — said nothing until the
//! day the certificate ran out and the check turned red.

use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;

use axum::{
    extract::{Path, State},
    http::StatusCode,
    routing::{get, post},
    Json, Router,
};
use serde_json::{json, Value};
use uuid::Uuid;

use super::R;
use crate::auth::AdminUser;
use crate::error::{err, internal_error};
use crate::AppState;

pub const DDL: &str = "CREATE TABLE IF NOT EXISTS plus_uptime_cert (
    monitor_id UUID PRIMARY KEY REFERENCES monitors(id) ON DELETE CASCADE,
    host TEXT NOT NULL DEFAULT '',
    not_after TIMESTAMPTZ,
    error TEXT NOT NULL DEFAULT '',
    checked_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
)";

/// What a monitor can be told beyond upstream's columns.
pub const DDL_OPTS: &str = "CREATE TABLE IF NOT EXISTS plus_monitor_opts (
    monitor_id UUID PRIMARY KEY REFERENCES monitors(id) ON DELETE CASCADE,
    retries INT NOT NULL DEFAULT 0,
    json_path TEXT NOT NULL DEFAULT '',
    json_expect TEXT NOT NULL DEFAULT '',
    dns_expect TEXT NOT NULL DEFAULT ''
)";

/// More of the same, added later: where a process or script check runs, what
/// counts as too slow, how often a lasting outage is repeated, one more place to
/// tell, and a task to start when the monitor goes down.
pub const DDL_OPTS_MORE: &str = "ALTER TABLE plus_monitor_opts
    ADD COLUMN IF NOT EXISTS server_id UUID REFERENCES servers(id) ON DELETE SET NULL,
    ADD COLUMN IF NOT EXISTS script TEXT NOT NULL DEFAULT '',
    ADD COLUMN IF NOT EXISTS slow_ms INT NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS remind_mins INT NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS reminded_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS notify_url TEXT NOT NULL DEFAULT '',
    ADD COLUMN IF NOT EXISTS task_cron TEXT NOT NULL DEFAULT ''";

#[derive(sqlx::FromRow, Default, Clone)]
struct Opts {
    retries: i32,
    json_path: String,
    json_expect: String,
    dns_expect: String,
    server_id: Option<Uuid>,
    script: String,
    slow_ms: i32,
    remind_mins: i32,
    /// Encrypted, as upstream keeps its webhook addresses.
    notify_url: String,
    task_cron: String,
}

const OPT_COLS: &str = "retries, json_path, json_expect, dns_expect, server_id, script, slow_ms, remind_mins, notify_url, task_cron";

/// The agents, for the checks that run on a node. Set once when the background loop starts.
static AGENTS: std::sync::OnceLock<crate::services::agent::AgentRegistry> = std::sync::OnceLock::new();

pub fn set_agents(agents: crate::services::agent::AgentRegistry) {
    let _ = AGENTS.set(agents);
}

/// Said when a check could not be made because the panel was still starting.
/// It is no news about what is monitored: [`refine`] leaves the status as it was.
const STARTING: &str = "面板还在启动，这次没有检查";

/// The result of one check, as upstream's checks return it: status code, error, verdict, milliseconds.
pub type Outcome = (Option<i32>, Option<String>, &'static str, i32);

/// The monitor types this fork adds to upstream's http / tcp / ping / heartbeat.
pub fn type_ok(kind: &str) -> bool {
    matches!(kind, "dns" | "process" | "script")
}

/// At most this many failed checks in a row may be waited out before a monitor is called down.
const RETRIES_MAX: i32 = 10;

/// How many of the latest checks the status bar of one monitor shows.
const BAR: i64 = 40;
/// A certificate with this many days left raises a warning; with `CERT_URGENT` or fewer, a critical one.
const CERT_WARN: i64 = 14;
const CERT_URGENT: i64 = 3;
const CERT_ALERT: &str = "monitor_cert";
/// A certificate is read again after this long.
const CERT_EVERY_HOURS: i32 = 12;

pub fn router() -> Router<AppState> {
    Router::new().route("/api/plus/uptime/overview", get(overview)).route("/api/plus/uptime/{id}/cert", post(cert_now)).route("/api/plus/uptime/{id}/opts", axum::routing::put(opts_put))
}

async fn opts(db: &sqlx::PgPool, id: Uuid) -> Opts {
    sqlx::query_as(&format!("SELECT {OPT_COLS} FROM plus_monitor_opts WHERE monitor_id = $1")).bind(id).fetch_optional(db).await.unwrap_or(None).unwrap_or_default()
}

/// A process or script check, made by the agent of the node the monitor names
/// (the panel's own machine when it names none).
async fn on_node(kind: &str, target: &str, o: &Opts) -> Outcome {
    // The checks start a moment before the agents are known; one made in between waits.
    let mut waited = 0;
    let agents = loop {
        match AGENTS.get() {
            Some(a) => break a,
            None if waited >= 60 => return (None, Some(STARTING.into()), "down", 0),
            None => tokio::time::sleep(Duration::from_millis(500)).await,
        }
        waited += 1;
    };
    let agent = match agents.for_server_or_local(o.server_id).await {
        Ok(a) => a,
        Err(e) => return (None, Some(format!("连不上节点：{e}")), "down", 0),
    };
    let started = std::time::Instant::now();
    let body = json!({ "kind": kind, "name": target, "script": o.script });
    let ask = || tokio::time::timeout(Duration::from_secs(45), agent.post("/plus/probe", Some(body.clone())));
    let mut answer = ask().await;
    if matches!(answer, Ok(Err(crate::services::agent::AgentError::Connection(_)))) {
        // An agent being updated is away for a few seconds; that is not an outage of what it looks at.
        tokio::time::sleep(Duration::from_secs(10)).await;
        answer = ask().await;
    }
    let ms = started.elapsed().as_millis() as i32;
    match answer {
        Err(_) => (None, Some("节点 45 秒没有答复".into()), "down", ms),
        Ok(Err(e)) => (None, Some(format!("节点没有完成检查（节点代理太旧时也会这样，升级后再试）：{e}")), "down", ms),
        Ok(Ok(v)) if v["ok"].as_bool() == Some(true) => (Some(0), None, "up", ms),
        Ok(Ok(v)) => {
            let said = v["output"].as_str().unwrap_or("").trim();
            let why = match (kind, said.is_empty()) {
                ("script", true) => format!("脚本以 {} 结束，没有输出", v["code"].as_i64().unwrap_or(1)),
                ("script", false) => format!("脚本以 {} 结束：{said}", v["code"].as_i64().unwrap_or(1)),
                (_, true) => "检查没有通过".to_string(),
                (_, false) => said.to_string(),
            };
            (None, Some(why.chars().take(1000).collect()), "down", ms)
        }
    }
}

/// Whether the addresses a name resolves to are what was expected: any of them
/// when nothing is expected, otherwise the expected one must be among them.
fn dns_verdict(found: &[std::net::IpAddr], expect: &str) -> Result<(), String> {
    let list = || found.iter().map(|a| a.to_string()).collect::<Vec<_>>().join("、");
    if found.is_empty() {
        return Err("域名没有解析出任何地址".into());
    }
    let expect = expect.trim();
    if expect.is_empty() {
        return Ok(());
    }
    match expect.parse::<std::net::IpAddr>() {
        Ok(want) if found.contains(&want) => Ok(()),
        Ok(want) => Err(format!("解析结果是 {}，里面没有 {want}", list())),
        Err(_) => Err(format!("期望的地址 {expect} 不是一个 IP")),
    }
}

/// A check of a type upstream does not know. `dns`: the name must resolve (A and
/// AAAA, through the resolver of the panel's machine), and to the expected
/// address when one is set — a domain that lapsed, was pointed elsewhere or lost
/// its record shows here before the site check can say why it fails.
pub async fn check(kind: &str, target: &str, db: &sqlx::PgPool, id: Uuid) -> Outcome {
    let o = opts(db, id).await;
    match kind {
        "dns" => {}
        "process" | "script" => {
            // Anybody signed in can create a monitor; looking inside a machine is an administrator's.
            let admin: Option<(bool,)> = sqlx::query_as("SELECT u.role = 'admin' FROM monitors m JOIN users u ON u.id = m.user_id WHERE m.id = $1").bind(id).fetch_optional(db).await.unwrap_or(None);
            if admin != Some((true,)) {
                return (None, Some("进程和脚本检测只有管理员的监控可以用".into()), "down", 0);
            }
            return on_node(kind, target, &o).await;
        }
        _ => return (None, Some(format!("不认识的监控类型 {kind}")), "down", 0),
    }
    let host = target.trim().trim_start_matches("dns://").trim_end_matches('.').to_string();
    let started = std::time::Instant::now();
    let found = tokio::time::timeout(Duration::from_secs(10), tokio::net::lookup_host((host.as_str(), 0))).await;
    let ms = started.elapsed().as_millis() as i32;
    let found: Vec<std::net::IpAddr> = match found {
        Err(_) => return (None, Some("解析超时".into()), "down", ms),
        Ok(Err(e)) => return (None, Some(format!("解析失败：{e}")), "down", ms),
        Ok(Ok(list)) => list.map(|a| a.ip()).collect(),
    };
    match dns_verdict(&found, &o.dns_expect) {
        // Code 0 with no error is how upstream's port check records a success too.
        Ok(()) => (Some(0), None, "up", ms),
        Err(e) => (None, Some(e), "down", ms),
    }
}

/// The value at a dotted path in a JSON document: `data.status`, `items.0.name`.
fn json_at<'a>(doc: &'a Value, path: &str) -> Option<&'a Value> {
    path.trim().trim_start_matches("$.").split('.').filter(|p| !p.is_empty()).try_fold(doc, |at, key| match at {
        Value::Array(list) => key.parse::<usize>().ok().and_then(|i| list.get(i)),
        other => other.get(key),
    })
}

/// Whether a JSON answer satisfies the rule: the path must be there, and equal the
/// expected text when one is set (numbers and booleans compared as written).
fn json_verdict(body: &str, path: &str, expect: &str) -> Result<(), String> {
    let doc: Value = serde_json::from_str(body).map_err(|_| "返回的内容不是 JSON".to_string())?;
    let Some(found) = json_at(&doc, path) else {
        return Err(format!("JSON 里没有 {path}"));
    };
    let text = match found {
        Value::String(s) => s.clone(),
        other => other.to_string(),
    };
    let expect = expect.trim();
    if expect.is_empty() {
        return if matches!(found, Value::Null | Value::Bool(false)) { Err(format!("JSON 里的 {path} 是 {text}")) } else { Ok(()) };
    }
    if text == expect {
        Ok(())
    } else {
        Err(format!("JSON 里的 {path} 是 {}，期望 {expect}", text.chars().take(80).collect::<String>()))
    }
}

async fn json_check(url: &str, path: &str, expect: &str) -> Result<(), String> {
    let (host, port) = crate::helpers::url_authority(url)?;
    // No redirects: the address was checked for this host only.
    let client = crate::helpers::pinned_client(&host, port, reqwest::Client::builder().timeout(Duration::from_secs(15)).redirect(reqwest::redirect::Policy::none())).await?;
    let mut answer = client.get(url).header("Accept", "application/json").send().await.map_err(|e| format!("取不到内容：{}", e.without_url()))?;
    let mut body = Vec::new();
    while let Some(chunk) = answer.chunk().await.map_err(|e| format!("读不完内容：{}", e.without_url()))? {
        body.extend_from_slice(&chunk);
        if body.len() > 1024 * 1024 {
            return Err("返回的内容超过 1 MB，不做 JSON 检查".into());
        }
    }
    json_verdict(&String::from_utf8_lossy(&body), path, expect)
}

/// Whether a failed check should not count yet: the monitor is set to wait for
/// `retries` more failures in a row, was not down before, and fewer than that
/// many checks before this one failed.
fn hold_back(retries: i32, was: &str, failed_before: i64) -> bool {
    retries > 0 && was != "down" && failed_before < retries as i64
}

/// A stored status as a verdict that changes nothing.
fn as_it_was(was: &str) -> &'static str {
    match was {
        "up" => "up",
        "down" => "down",
        _ => "pending",
    }
}

/// What this fork adds to a finished check, before upstream acts on it.
///
/// An http monitor with a JSON rule is up only if the rule holds as well. And a
/// monitor told to wait for several failures in a row keeps its status until
/// that many have happened: one dropped packet at night is a red cell in the
/// status bar, not a page to whoever is on call. The check itself is recorded
/// as failed either way.
pub async fn refine(db: &sqlx::PgPool, id: Uuid, kind: &str, url: &str, was: &str, mut outcome: Outcome) -> Outcome {
    if outcome.1.as_deref() == Some(STARTING) {
        outcome.2 = as_it_was(was);
        return outcome;
    }
    let o = opts(db, id).await;
    if outcome.2 == "up" && kind == "http" && !o.json_path.trim().is_empty() {
        if let Err(e) = json_check(url, &o.json_path, &o.json_expect).await {
            outcome = (outcome.0, Some(format!("{JSON_MARK}{e}")), "down", outcome.3);
        }
    }
    if outcome.2 == "up" && o.slow_ms > 0 && outcome.3 > o.slow_ms {
        outcome = (outcome.0, Some(format!("响应用了 {} 毫秒，超过设定的 {} 毫秒", outcome.3, o.slow_ms)), "down", outcome.3);
    }
    if outcome.2 == "down" && o.retries > 0 && was != "down" {
        // The failures in a row just before this check (which is not recorded yet).
        let latest: Vec<(bool,)> = sqlx::query_as("SELECT (status_code IS NOT NULL AND error IS NULL) FROM monitor_checks WHERE monitor_id = $1 ORDER BY checked_at DESC LIMIT $2").bind(id).bind(o.retries as i64).fetch_all(db).await.unwrap_or_default();
        let failed = latest.iter().take_while(|ok| !ok.0).count() as i64;
        if hold_back(o.retries, was, failed) {
            outcome.2 = if was == "up" { "up" } else { "pending" };
        }
    }
    if let Some(change) = turn(was, outcome.2) {
        if !o.notify_url.is_empty() || (change == Turn::Down && !o.task_cron.is_empty()) {
            let (db, why) = (db.clone(), outcome.1.clone().unwrap_or_default());
            tokio::spawn(async move { on_turn(&db, id, &o, change, &why).await });
        }
    }
    outcome
}

/// What a failed JSON rule's explanation starts with.
const JSON_MARK: &str = "JSON 检查：";

/// What may be said in public about why a monitor is down.
///
/// Upstream publishes an incident's cause on the status page, which needs no
/// login, and mails it to that page's subscribers. What the checks added here
/// have to say is for the owner only: a script's output, the name of a process,
/// a value out of an API's answer, the addresses a name resolves to. The owner
/// gets all of it in the alert and in the monitor's list of checks.
pub fn public_cause<'a>(kind: &str, cause: &'a str) -> &'a str {
    match kind {
        "script" => "检查没有通过",
        "process" => "服务没有在运行",
        "dns" => "域名解析异常",
        _ if cause.starts_with(JSON_MARK) => "接口返回的内容不符合预期",
        _ => cause,
    }
}

/// A heartbeat monitor went quiet, or was heard from again. Upstream handles
/// those apart from the checks that go through [`refine`].
pub async fn beat(db: &sqlx::PgPool, id: Uuid, down: bool) {
    let o = opts(db, id).await;
    if !o.notify_url.is_empty() || (down && !o.task_cron.is_empty()) {
        let db = db.clone();
        tokio::spawn(async move { on_turn(&db, id, &o, if down { Turn::Down } else { Turn::Up }, "超过设定的时间没有收到上报").await });
    }
}

#[derive(Debug, PartialEq, Clone, Copy)]
enum Turn {
    Down,
    Up,
}

/// Whether a check moved the monitor: into an outage, or out of one.
fn turn(was: &str, now: &str) -> Option<Turn> {
    match (was == "down", now == "down") {
        (false, true) => Some(Turn::Down),
        (true, false) if now == "up" => Some(Turn::Up),
        _ => None,
    }
}

/// Sends `subject` to the monitor's own address, if it has one. Upstream's
/// sender is used, so a Feishu / DingTalk / WeCom robot gets its own format and
/// an internal address is refused.
async fn tell(db: &sqlx::PgPool, o: &Opts, subject: &str, message: &str) {
    let Some(secret) = AGENTS.get().map(|a| a.jwt_secret().to_string()) else {
        return;
    };
    let Ok(url) = crate::services::secrets_crypto::decrypt_credential(&o.notify_url, &secret) else {
        return;
    };
    let channels = crate::services::notifications::NotifyChannels { email: None, slack_url: None, discord_url: None, pagerduty_key: None, webhook_url: Some(url), muted_types: String::new() };
    let html = format!("<p>{}</p>", crate::helpers::html_escape(message));
    crate::services::notifications::send_notification(db, &channels, subject, message, &html, None).await;
}

/// What this fork does when a monitor goes down or comes back: tell the
/// monitor's own address, and start the task it was given for an outage.
async fn on_turn(db: &sqlx::PgPool, id: Uuid, o: &Opts, change: Turn, why: &str) {
    let name: String = sqlx::query_scalar("SELECT name FROM monitors WHERE id = $1").bind(id).fetch_optional(db).await.unwrap_or(None).unwrap_or_default();
    if !o.notify_url.is_empty() {
        match change {
            Turn::Down => tell(db, o, &format!("[异常] {name}"), if why.is_empty() { "检查没有通过" } else { why }).await,
            Turn::Up => tell(db, o, &format!("[恢复] {name}"), "检查恢复正常").await,
        }
    }
    if change == Turn::Down && !o.task_cron.is_empty() {
        let ran = match AGENTS.get() {
            Some(agents) => match agents.for_server_or_local(o.server_id).await {
                Ok(agent) => agent.post(&format!("/plus/cron/{}/run", o.task_cron), None).await.map(|_| ()).map_err(|e| e.to_string()),
                Err(e) => Err(e.to_string()),
            },
            None => Err("面板还在启动".into()),
        };
        let (level, text) = match &ran {
            Ok(()) => ("info", format!("监控「{name}」异常，已启动计划任务 {}", o.task_cron)),
            Err(e) => ("warning", format!("监控「{name}」异常，但计划任务 {} 没能启动：{e}", o.task_cron)),
        };
        crate::services::system_log::log_event(db, level, "uptime", &text, None).await;
    }
}

/// How long an outage has lasted, in words.
fn lasted(mins: i64) -> String {
    match mins {
        m if m < 60 => format!("{m} 分钟"),
        m if m < 48 * 60 => format!("{} 小时 {} 分钟", m / 60, m % 60),
        m => format!("{} 天 {} 小时", m / 1440, m % 1440 / 60),
    }
}

/// Upstream says "down" once, when it happens. A monitor told to repeat it says
/// so again every so many minutes for as long as the outage lasts, through the
/// account's channels and the monitor's own address.
pub async fn sweep_reminders(db: &sqlx::PgPool) {
    let due: Vec<(Uuid, Uuid, String, i64)> = sqlx::query_as(
        "SELECT m.id, m.user_id, m.name, (EXTRACT(EPOCH FROM NOW() - i.started_at) / 60)::int8 FROM monitors m \
         JOIN plus_monitor_opts o ON o.monitor_id = m.id \
         JOIN LATERAL (SELECT started_at FROM incidents WHERE monitor_id = m.id AND resolved_at IS NULL ORDER BY started_at DESC LIMIT 1) i ON TRUE \
         WHERE m.enabled AND m.status = 'down' AND o.remind_mins > 0 AND NOT EXISTS (SELECT 1 FROM maintenance_windows w WHERE w.user_id = m.user_id AND w.starts_at <= NOW() AND w.ends_at >= NOW()) AND GREATEST(i.started_at, COALESCE(o.reminded_at, i.started_at)) < NOW() - make_interval(mins => o.remind_mins) LIMIT 20",
    )
    .fetch_all(db)
    .await
    .unwrap_or_default();
    for (id, user, name, mins) in due {
        // Marked first: a slow mail server must not make the same reminder go out twice.
        let _ = sqlx::query("UPDATE plus_monitor_opts SET reminded_at = NOW() WHERE monitor_id = $1").bind(id).execute(db).await;
        let (subject, message) = (format!("[仍然异常] {name}"), format!("监控「{name}」已经异常 {}，还没有恢复。", lasted(mins)));
        if let Some(c) = crate::services::notifications::get_user_channels(db, user, None).await {
            let html = format!("<p>{}</p>", crate::helpers::html_escape(&message));
            crate::services::notifications::send_notification(db, &c, &subject, &message, &html, None).await;
        }
        crate::services::notifications::notify_panel(db, Some(user), &subject, &message, "warning", "monitor", Some("/notifications")).await;
        let o = opts(db, id).await;
        if !o.notify_url.is_empty() {
            tell(db, &o, &subject, &message).await;
        }
    }
}

#[derive(serde::Deserialize)]
struct OptsBody {
    #[serde(default)]
    retries: i32,
    #[serde(default)]
    json_path: String,
    #[serde(default)]
    json_expect: String,
    #[serde(default)]
    dns_expect: String,
    #[serde(default)]
    server_id: Option<Uuid>,
    #[serde(default)]
    script: String,
    #[serde(default)]
    slow_ms: i32,
    #[serde(default)]
    remind_mins: i32,
    /// Absent: keep the stored address. Empty: remove it.
    #[serde(default)]
    notify_url: Option<String>,
    #[serde(default)]
    task_cron: String,
}

async fn opts_put(State(state): State<AppState>, AdminUser(claims): AdminUser, Path(id): Path<Uuid>, Json(body): Json<OptsBody>) -> R {
    let owned: Option<(String,)> = sqlx::query_as("SELECT name FROM monitors WHERE id = $1 AND user_id = $2").bind(id).bind(claims.sub).fetch_optional(&state.db).await.map_err(|e| internal_error("uptime opts", e))?;
    let Some((name,)) = owned else {
        return Err(err(StatusCode::NOT_FOUND, "没有这个监控"));
    };
    if !(0..=RETRIES_MAX).contains(&body.retries) {
        return Err(err(StatusCode::BAD_REQUEST, "连续失败次数应在 0 到 10 之间"));
    }
    let (path, expect, dns) = (body.json_path.trim(), body.json_expect.trim(), body.dns_expect.trim());
    if path.len() > 200 || expect.len() > 200 {
        return Err(err(StatusCode::BAD_REQUEST, "JSON 路径和期望值最多 200 个字符"));
    }
    if !dns.is_empty() && dns.parse::<std::net::IpAddr>().is_err() {
        return Err(err(StatusCode::BAD_REQUEST, "期望的解析地址要填一个 IP"));
    }
    if !(0..=120_000).contains(&body.slow_ms) || !(0..=1440).contains(&body.remind_mins) {
        return Err(err(StatusCode::BAD_REQUEST, "响应时间线应在 0 到 120000 毫秒之间，重复提醒的间隔应在 0 到 1440 分钟之间"));
    }
    if (1..5).contains(&body.remind_mins) {
        return Err(err(StatusCode::BAD_REQUEST, "重复提醒最短 5 分钟一次"));
    }
    if body.script.len() > 4000 {
        return Err(err(StatusCode::BAD_REQUEST, "检查脚本最多 4000 个字符；更长的请写成文件，在这里调用它"));
    }
    let task = body.task_cron.trim();
    if !task.is_empty() {
        super::seg(task)?;
    }
    if let Some(server) = body.server_id {
        let known: Option<(Uuid,)> = sqlx::query_as("SELECT id FROM servers WHERE id = $1").bind(server).fetch_optional(&state.db).await.map_err(|e| internal_error("uptime opts", e))?;
        if known.is_none() {
            return Err(err(StatusCode::BAD_REQUEST, "没有这个节点"));
        }
    }
    let before = opts(&state.db, id).await;
    let notify = match body.notify_url.as_deref().map(str::trim) {
        None => before.notify_url.clone(),
        Some("") => String::new(),
        Some(url) => {
            if !url.starts_with("https://") {
                return Err(err(StatusCode::BAD_REQUEST, "通知地址要以 https:// 开头"));
            }
            crate::helpers::validate_url_not_internal(url).await.map_err(|e| err(StatusCode::BAD_REQUEST, &format!("这个通知地址不能用：{e}")))?;
            crate::services::secrets_crypto::encrypt_credential(url, &state.config.jwt_secret).map_err(|e| internal_error("uptime opts", e))?
        }
    };
    sqlx::query(
        "INSERT INTO plus_monitor_opts (monitor_id, retries, json_path, json_expect, dns_expect, server_id, script, slow_ms, remind_mins, notify_url, task_cron) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) \
         ON CONFLICT (monitor_id) DO UPDATE SET retries = EXCLUDED.retries, json_path = EXCLUDED.json_path, json_expect = EXCLUDED.json_expect, dns_expect = EXCLUDED.dns_expect, server_id = EXCLUDED.server_id, \
         script = EXCLUDED.script, slow_ms = EXCLUDED.slow_ms, remind_mins = EXCLUDED.remind_mins, notify_url = EXCLUDED.notify_url, task_cron = EXCLUDED.task_cron",
    )
    .bind(id)
    .bind(body.retries)
    .bind(path)
    .bind(expect)
    .bind(dns)
    .bind(body.server_id)
    .bind(&body.script)
    .bind(body.slow_ms)
    .bind(body.remind_mins)
    .bind(&notify)
    .bind(task)
    .execute(&state.db)
    .await
    .map_err(|e| internal_error("uptime opts", e))?;
    // A script runs as root on a node, and a task is started without anybody pressing a button: both are worth a line.
    if body.script != before.script && !body.script.trim().is_empty() {
        super::audit(&state, &claims, body.server_id, "plus.uptime.script", "monitor", &name).await;
    }
    if task != before.task_cron && !task.is_empty() {
        super::audit(&state, &claims, body.server_id, "plus.uptime.task", "monitor", &format!("{name} → {task}")).await;
    }
    Ok(Json(json!({ "ok": true, "notify_set": !notify.is_empty() })))
}

/// The length and content of the DER element at the start of `der`, and what follows it.
fn der_item(der: &[u8]) -> Option<(u8, &[u8], &[u8])> {
    let (&tag, rest) = der.split_first()?;
    let (&first, rest) = rest.split_first()?;
    let (len, rest) = if first < 0x80 {
        (first as usize, rest)
    } else {
        let n = (first & 0x7f) as usize;
        if n == 0 || n > 4 || rest.len() < n {
            return None;
        }
        (rest[..n].iter().fold(0usize, |a, b| (a << 8) | *b as usize), &rest[n..])
    };
    (rest.len() >= len).then(|| (tag, &rest[..len], &rest[len..]))
}

/// `notAfter` of an X.509 certificate: Certificate → tbsCertificate → (version,
/// serial, signature, issuer,) validity → second time.
pub fn not_after(cert: &[u8]) -> Option<chrono::DateTime<chrono::Utc>> {
    let (_, certificate, _) = der_item(cert)?;
    let (_, mut tbs, _) = der_item(certificate)?;
    // The version is optional and explicitly tagged [0].
    if tbs.first() == Some(&0xa0) {
        tbs = der_item(tbs)?.2;
    }
    for _ in 0..3 {
        tbs = der_item(tbs)?.2; // serial, signature algorithm, issuer
    }
    let (_, validity, _) = der_item(tbs)?;
    let (_, _, after) = der_item(validity)?;
    let (tag, time, _) = der_item(after)?;
    let text = std::str::from_utf8(time).ok()?;
    let full = match tag {
        // UTCTime has two digits for the year: 50 and above are the 1900s.
        0x17 if text.len() >= 13 => format!("{}{text}", if &text[..2] < "50" { "20" } else { "19" }),
        0x18 => text.to_string(),
        _ => return None,
    };
    chrono::NaiveDateTime::parse_from_str(full.get(..14)?, "%Y%m%d%H%M%S").ok().map(|t| t.and_utc())
}

/// Accepts whatever certificate is shown: this connection sends nothing and only
/// reads the expiry date. Whether the site is up, and whether its chain is
/// trusted, is what the monitor's own check decides.
#[derive(Debug)]
struct AnyCert(Arc<rustls::crypto::CryptoProvider>);

impl rustls::client::danger::ServerCertVerifier for AnyCert {
    fn verify_server_cert(&self, _: &rustls::pki_types::CertificateDer<'_>, _: &[rustls::pki_types::CertificateDer<'_>], _: &rustls::pki_types::ServerName<'_>, _: &[u8], _: rustls::pki_types::UnixTime) -> Result<rustls::client::danger::ServerCertVerified, rustls::Error> {
        Ok(rustls::client::danger::ServerCertVerified::assertion())
    }

    fn verify_tls12_signature(&self, message: &[u8], cert: &rustls::pki_types::CertificateDer<'_>, dss: &rustls::DigitallySignedStruct) -> Result<rustls::client::danger::HandshakeSignatureValid, rustls::Error> {
        rustls::crypto::verify_tls12_signature(message, cert, dss, &self.0.signature_verification_algorithms)
    }

    fn verify_tls13_signature(&self, message: &[u8], cert: &rustls::pki_types::CertificateDer<'_>, dss: &rustls::DigitallySignedStruct) -> Result<rustls::client::danger::HandshakeSignatureValid, rustls::Error> {
        rustls::crypto::verify_tls13_signature(message, cert, dss, &self.0.signature_verification_algorithms)
    }

    fn supported_verify_schemes(&self) -> Vec<rustls::SignatureScheme> {
        self.0.signature_verification_algorithms.supported_schemes()
    }
}

/// The expiry of the certificate `url` serves. The address is resolved the way
/// the monitor's own check resolves it: an internal address is refused.
async fn read_cert(url: &str) -> Result<(String, chrono::DateTime<chrono::Utc>), String> {
    let (host, port) = crate::helpers::url_authority(url)?;
    let addr = crate::helpers::resolve_validated(&host, port).await.map_err(|e| format!("内网地址或解析不了的地址不读取证书（{e}）"))?;
    let tcp = tokio::time::timeout(Duration::from_secs(8), tokio::net::TcpStream::connect(addr)).await.map_err(|_| "连接超时".to_string())?.map_err(|e| format!("连不上：{e}"))?;
    let config = rustls::ClientConfig::builder().dangerous().with_custom_certificate_verifier(Arc::new(AnyCert(Arc::new(rustls::crypto::aws_lc_rs::default_provider())))).with_no_client_auth();
    let name = rustls::pki_types::ServerName::try_from(host.clone()).map_err(|_| "地址不合法".to_string())?;
    let tls = tokio::time::timeout(Duration::from_secs(8), tokio_rustls::TlsConnector::from(Arc::new(config)).connect(name, tcp)).await.map_err(|_| "加密握手超时".to_string())?.map_err(|e| format!("加密握手失败：{e}"))?;
    let der = tls.get_ref().1.peer_certificates().and_then(|c| c.first()).ok_or("对方没有出示证书")?;
    not_after(der.as_ref()).map(|t| (host, t)).ok_or_else(|| "读不出证书的到期时间".to_string())
}

/// What `days` left means for the alert of one monitor: `Some(severity)` to have
/// one open, `None` to have none.
fn cert_verdict(days: i64) -> Option<&'static str> {
    match days {
        d if d <= CERT_URGENT => Some("critical"),
        d if d <= CERT_WARN => Some("warning"),
        _ => None,
    }
}

async fn check_cert(db: &sqlx::PgPool, id: Uuid, user: Uuid, site: Option<Uuid>, name: &str, url: &str) -> Value {
    use crate::services::notifications::{fire_alert, resolve_alert};
    let key = id.to_string();
    let open: Option<(String,)> = sqlx::query_as("SELECT severity FROM alerts WHERE user_id = $1 AND alert_type = $2 AND state_key = $3 AND status <> 'resolved' LIMIT 1").bind(user).bind(CERT_ALERT).bind(&key).fetch_optional(db).await.unwrap_or(None);
    let close = |why: &'static str| async move {
        resolve_alert(db, user, None, site, CERT_ALERT, &id.to_string(), &format!("证书已更新：{name}"), why).await;
        let _ = sqlx::query("UPDATE alerts SET status = 'resolved', resolved_at = NOW() WHERE user_id = $1 AND alert_type = $2 AND state_key = $3 AND status <> 'resolved'").bind(user).bind(CERT_ALERT).bind(id.to_string()).execute(db).await;
    };
    match read_cert(url).await {
        Ok((host, until)) => {
            let _ = sqlx::query("INSERT INTO plus_uptime_cert (monitor_id, host, not_after, error, checked_at) VALUES ($1, $2, $3, '', NOW()) ON CONFLICT (monitor_id) DO UPDATE SET host = EXCLUDED.host, not_after = EXCLUDED.not_after, error = '', checked_at = NOW()").bind(id).bind(&host).bind(until).execute(db).await;
            let days = (until - chrono::Utc::now()).num_days();
            match (cert_verdict(days), open) {
                // Raised once per level: a warning at 14 days, again as critical at 3.
                (Some(level), was) if was.as_ref().map(|w| w.0.as_str()) != Some(level) => {
                    if was.is_some() {
                        let _ = sqlx::query("UPDATE alerts SET status = 'resolved', resolved_at = NOW() WHERE user_id = $1 AND alert_type = $2 AND state_key = $3 AND status <> 'resolved'").bind(user).bind(CERT_ALERT).bind(&key).execute(db).await;
                    }
                    let (title, message) = if days < 0 {
                        (format!("证书已过期：{name}"), format!("{host} 的证书已于 {} 过期，访客会看到安全警告。请尽快更换。", until.format("%Y-%m-%d")))
                    } else {
                        (format!("证书还有 {days} 天到期：{name}"), format!("{host} 的证书将在 {} 到期（还有 {days} 天）。到期后访客会看到安全警告，请提前续期。", until.format("%Y-%m-%d")))
                    };
                    fire_alert(db, user, None, site, CERT_ALERT, &key, level, &title, &message).await;
                }
                (None, Some(_)) => close("证书的到期时间已经在提醒线之外。").await,
                _ => {}
            }
            json!({ "host": host, "not_after": until, "days": days, "error": "" })
        }
        Err(e) => {
            // The old date stays: one failed reading does not make a known expiry unknown.
            let _ = sqlx::query("INSERT INTO plus_uptime_cert (monitor_id, error, checked_at) VALUES ($1, $2, NOW()) ON CONFLICT (monitor_id) DO UPDATE SET error = EXCLUDED.error, checked_at = NOW()").bind(id).bind(&e).execute(db).await;
            json!({ "error": e })
        }
    }
}

/// Reads the certificate of the HTTPS monitors that are due. A few per round, so a
/// long list of slow sites does not hold up everything else the loop does.
pub async fn sweep_certs(db: &sqlx::PgPool) {
    let due: Vec<(Uuid, Uuid, Option<Uuid>, String, String)> = sqlx::query_as(
        "SELECT m.id, m.user_id, m.site_id, m.name, m.url FROM monitors m LEFT JOIN plus_uptime_cert c ON c.monitor_id = m.id \
         WHERE m.enabled AND m.monitor_type = 'http' AND m.url ILIKE 'https://%' AND (c.checked_at IS NULL OR c.checked_at < NOW() - make_interval(hours => $1)) \
         ORDER BY c.checked_at NULLS FIRST LIMIT 10",
    )
    .bind(CERT_EVERY_HOURS)
    .fetch_all(db)
    .await
    .unwrap_or_default();
    for (id, user, site, name, url) in due {
        check_cert(db, id, user, site, &name, &url).await;
    }
    // A monitor that was deleted, paused or pointed at plain HTTP no longer has a certificate to warn about.
    let _ = sqlx::query(
        "UPDATE alerts a SET status = 'resolved', resolved_at = NOW() WHERE a.alert_type = $1 AND a.status <> 'resolved' \
         AND NOT EXISTS (SELECT 1 FROM monitors m WHERE m.id::text = a.state_key AND m.enabled AND m.url ILIKE 'https://%')",
    )
    .bind(CERT_ALERT)
    .execute(db)
    .await;
}

async fn cert_now(State(state): State<AppState>, AdminUser(claims): AdminUser, Path(id): Path<Uuid>) -> R {
    let m: Option<(Uuid, Option<Uuid>, String, String, String)> = sqlx::query_as("SELECT user_id, site_id, name, url, monitor_type FROM monitors WHERE id = $1 AND user_id = $2").bind(id).bind(claims.sub).fetch_optional(&state.db).await.map_err(|e| internal_error("uptime cert", e))?;
    let Some((user, site, name, url, kind)) = m else {
        return Err(err(StatusCode::NOT_FOUND, "没有这个监控"));
    };
    if kind != "http" || !url.to_ascii_lowercase().starts_with("https://") {
        return Err(err(StatusCode::BAD_REQUEST, "只有 https 网址的监控有证书可查"));
    }
    Ok(Json(check_cert(&state.db, id, user, site, &name, &url).await))
}

/// For every monitor of the caller: the outcome of its latest checks (oldest
/// first, `1` up, `0` down), how available it was, and its certificate.
async fn overview(State(state): State<AppState>, AdminUser(claims): AdminUser) -> R {
    let bars: Vec<(Uuid, bool)> = sqlx::query_as(
        "SELECT monitor_id, ok FROM (SELECT c.monitor_id, (c.status_code IS NOT NULL AND c.error IS NULL) AS ok, c.checked_at, \
         ROW_NUMBER() OVER (PARTITION BY c.monitor_id ORDER BY c.checked_at DESC) AS rn \
         FROM monitor_checks c JOIN monitors m ON m.id = c.monitor_id WHERE m.user_id = $1 AND c.checked_at > NOW() - INTERVAL '3 days') t \
         WHERE rn <= $2 ORDER BY monitor_id, checked_at",
    )
    .bind(claims.sub)
    .bind(BAR)
    .fetch_all(&state.db)
    .await
    .map_err(|e| internal_error("uptime overview", e))?;
    let rates: Vec<(Uuid, i64, i64, i64, i64)> = sqlx::query_as(
        "SELECT c.monitor_id, \
         COUNT(*) FILTER (WHERE c.checked_at > NOW() - INTERVAL '24 hours' AND c.status_code IS NOT NULL AND c.error IS NULL), \
         COUNT(*) FILTER (WHERE c.checked_at > NOW() - INTERVAL '24 hours'), \
         COUNT(*) FILTER (WHERE c.status_code IS NOT NULL AND c.error IS NULL), COUNT(*) \
         FROM monitor_checks c JOIN monitors m ON m.id = c.monitor_id WHERE m.user_id = $1 AND c.checked_at > NOW() - INTERVAL '30 days' GROUP BY c.monitor_id",
    )
    .bind(claims.sub)
    .fetch_all(&state.db)
    .await
    .map_err(|e| internal_error("uptime overview", e))?;
    let certs: Vec<(Uuid, Option<chrono::DateTime<chrono::Utc>>, String, chrono::DateTime<chrono::Utc>)> = sqlx::query_as("SELECT c.monitor_id, c.not_after, c.error, c.checked_at FROM plus_uptime_cert c JOIN monitors m ON m.id = c.monitor_id WHERE m.user_id = $1").bind(claims.sub).fetch_all(&state.db).await.unwrap_or_default();

    let mut out: HashMap<Uuid, Value> = HashMap::new();
    for (id, ok) in bars {
        let entry = out.entry(id).or_insert_with(|| json!({ "bar": [] }));
        if let Some(bar) = entry["bar"].as_array_mut() {
            bar.push(json!(ok as u8));
        }
    }
    let pct = |ok: i64, all: i64| if all == 0 { Value::Null } else { json!((ok as f64 * 10000.0 / all as f64).round() / 100.0) };
    for (id, ok_day, all_day, ok_month, all_month) in rates {
        let entry = out.entry(id).or_insert_with(|| json!({ "bar": [] }));
        entry["uptime_24h"] = pct(ok_day, all_day);
        entry["uptime_30d"] = pct(ok_month, all_month);
    }
    let now = chrono::Utc::now();
    for (id, until, error, checked) in certs {
        let entry = out.entry(id).or_insert_with(|| json!({ "bar": [] }));
        entry["cert"] = json!({ "not_after": until, "days": until.map(|u| (u - now).num_days()), "error": error, "checked_at": checked });
    }
    let set: Vec<(Uuid,)> = sqlx::query_as("SELECT o.monitor_id FROM plus_monitor_opts o JOIN monitors m ON m.id = o.monitor_id WHERE m.user_id = $1").bind(claims.sub).fetch_all(&state.db).await.unwrap_or_default();
    for (id,) in set {
        let o = opts(&state.db, id).await;
        // The address itself stays in the panel: whether one is set is all the page needs.
        out.entry(id).or_insert_with(|| json!({ "bar": [] }))["opts"] = json!({ "retries": o.retries, "json_path": o.json_path, "json_expect": o.json_expect, "dns_expect": o.dns_expect, "server_id": o.server_id, "script": o.script, "slow_ms": o.slow_ms, "remind_mins": o.remind_mins, "notify_set": !o.notify_url.is_empty(), "task_cron": o.task_cron });
    }
    Ok(Json(json!({ "monitors": out, "cert_warn_days": CERT_WARN })))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn der(tag: u8, body: &[u8]) -> Vec<u8> {
        let mut out = vec![tag];
        if body.len() < 0x80 {
            out.push(body.len() as u8);
        } else {
            out.extend([0x82, (body.len() >> 8) as u8, body.len() as u8]);
        }
        out.extend(body);
        out
    }

    /// The skeleton of a certificate, as far as `not_after` reads it.
    fn cert(version: bool, after: (u8, &str)) -> Vec<u8> {
        let mut tbs = Vec::new();
        if version {
            tbs.extend(der(0xa0, &der(0x02, &[2])));
        }
        tbs.extend(der(0x02, &[0x01; 9])); // serial
        tbs.extend(der(0x30, &der(0x06, &[0x2a, 0x86, 0x48]))); // signature algorithm
        tbs.extend(der(0x30, &[0x31; 150])); // issuer, long enough for a two-byte length
        tbs.extend(der(0x30, &[der(0x17, b"240101000000Z"), der(after.0, after.1.as_bytes())].concat()));
        tbs.extend(der(0x30, &[])); // subject
        der(0x30, &[der(0x30, &tbs), der(0x30, &[]), der(0x03, &[0])].concat())
    }

    #[test]
    fn the_expiry_is_read_from_a_certificate_in_either_time_format() {
        let at = |s: &str| chrono::DateTime::parse_from_rfc3339(s).unwrap().with_timezone(&chrono::Utc);
        assert_eq!(not_after(&cert(true, (0x17, "270315120000Z"))), Some(at("2027-03-15T12:00:00Z")));
        // v1 certificates have no version field; UTCTime years from 50 on are the 1900s.
        assert_eq!(not_after(&cert(false, (0x17, "991231235959Z"))), Some(at("1999-12-31T23:59:59Z")));
        assert_eq!(not_after(&cert(true, (0x18, "20510101000000Z"))), Some(at("2051-01-01T00:00:00Z")));
        // Rubbish is no date, not a panic.
        assert_eq!(not_after(&[]), None);
        assert_eq!(not_after(&[0x30, 0x82, 0xff, 0xff, 1, 2, 3]), None);
        assert_eq!(not_after(&cert(true, (0x17, "not-a-time!!!"))), None);
    }

    #[test]
    fn a_json_rule_reads_a_path_and_compares_as_written() {
        let body = r#"{"status":"ok","data":{"queue":3,"ready":true,"nodes":[{"name":"a"},{"name":"b"}],"last_error":null}}"#;
        assert_eq!(json_verdict(body, "status", "ok"), Ok(()));
        assert_eq!(json_verdict(body, "$.data.queue", "3"), Ok(()));
        assert_eq!(json_verdict(body, "data.ready", "true"), Ok(()));
        assert_eq!(json_verdict(body, "data.nodes.1.name", "b"), Ok(()));
        // No expected value: the path has to be there and not be null or false.
        assert_eq!(json_verdict(body, "data.nodes", ""), Ok(()));
        assert!(json_verdict(body, "data.last_error", "").is_err());
        assert!(json_verdict(body, "data.missing", "").unwrap_err().contains("没有"));
        assert!(json_verdict(body, "status", "fine").unwrap_err().contains("期望 fine"));
        assert!(json_verdict("<html>502</html>", "status", "ok").unwrap_err().contains("不是 JSON"));
    }

    #[test]
    fn a_name_must_resolve_and_to_the_expected_address_when_one_is_set() {
        let found: Vec<std::net::IpAddr> = vec!["192.0.2.10".parse().unwrap(), "2001:db8::1".parse().unwrap()];
        assert_eq!(dns_verdict(&found, ""), Ok(()));
        assert_eq!(dns_verdict(&found, " 192.0.2.10 "), Ok(()));
        assert_eq!(dns_verdict(&found, "2001:db8:0:0:0:0:0:1"), Ok(()));
        assert!(dns_verdict(&found, "192.0.2.99").unwrap_err().contains("没有 192.0.2.99"));
        assert!(dns_verdict(&[], "").is_err());
        assert!(type_ok("dns") && !type_ok("http") && !type_ok("anything"));
    }

    #[test]
    fn an_outage_begins_and_ends_once_and_is_described_in_words() {
        assert_eq!(turn("up", "down"), Some(Turn::Down));
        assert_eq!(turn("pending", "down"), Some(Turn::Down));
        assert_eq!(turn("down", "up"), Some(Turn::Up));
        // Staying where it was is no turn, and neither is a failure that is being waited out.
        assert_eq!(turn("down", "down"), None);
        assert_eq!(turn("up", "up"), None);
        assert_eq!(turn("down", "pending"), None);
        assert_eq!(lasted(7), "7 分钟");
        assert_eq!(lasted(135), "2 小时 15 分钟");
        assert_eq!(lasted(3 * 1440 + 125), "3 天 2 小时");
        assert!(type_ok("process") && type_ok("script"));
    }

    #[test]
    fn the_public_status_page_never_quotes_what_was_found_inside() {
        for (kind, cause) in [("script", "脚本以 3 结束：db password rejected"), ("process", "没有找到进程 order-service"), ("dns", "解析结果是 192.0.2.10，里面没有 192.0.2.99"), ("http", "JSON 检查：JSON 里的 data.token 是 abc，期望 ok")] {
            let said = public_cause(kind, cause);
            assert!(!cause.contains(said) && !said.contains("password") && !said.contains("order-service") && !said.contains("192.0.2") && !said.contains("abc"), "{kind}: {said}");
        }
        // What upstream finds from outside is said as before.
        assert_eq!(public_cause("http", "HTTP 502"), "HTTP 502");
        assert_eq!(public_cause("tcp", "Connection refused"), "Connection refused");
    }

    #[test]
    fn a_check_that_was_not_made_moves_nothing() {
        for was in ["up", "down", "pending", ""] {
            assert_eq!(turn(was, as_it_was(was)), None, "{was}");
        }
    }

    #[test]
    fn a_failure_waits_for_as_many_more_as_the_monitor_was_told() {
        // Not told to wait: the first failure counts.
        assert!(!hold_back(0, "up", 0));
        // Told to wait for two more: held at the first and second, not at the third.
        assert!(hold_back(2, "up", 0));
        assert!(hold_back(2, "up", 1));
        assert!(!hold_back(2, "up", 2));
        // Already down: nothing to hold back.
        assert!(!hold_back(2, "down", 0));
    }

    #[test]
    fn a_certificate_warns_at_two_weeks_and_is_critical_in_the_last_days() {
        assert_eq!(cert_verdict(90), None);
        assert_eq!(cert_verdict(15), None);
        assert_eq!(cert_verdict(14), Some("warning"));
        assert_eq!(cert_verdict(4), Some("warning"));
        assert_eq!(cert_verdict(3), Some("critical"));
        assert_eq!(cert_verdict(-2), Some("critical"));
    }
}
