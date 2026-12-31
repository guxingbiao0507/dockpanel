//! Security of the whole fleet on one page.
//!
//! Upstream scans a server when asked (or weekly) and shows the result for the
//! server that is selected. Here every node is on one list: the node's own risk
//! check (`/plus/risk` on its agent: how one logs in to it, what is exposed,
//! what changed) next to the latest result of upstream's scan, with one button
//! that runs both on every node. What is critical raises an alert, once.
//!
//! The panel checks every online node by itself a few minutes after it starts
//! and every six hours from then on.

use std::time::Duration;

use axum::{
    extract::{Path, State},
    http::StatusCode,
    routing::{get, post},
    Json, Router,
};
use serde::Deserialize;
use serde_json::{json, Value};
use sqlx::PgPool;
use uuid::Uuid;

use super::{audit, jobs, pass, R};
use crate::auth::{AdminUser, AuthUser, Claims, ServerScope};
use crate::error::{err, internal_error};
use crate::services::agent::{AgentError, AgentRegistry, FleetMember};
use crate::services::notifications::{fire_alert, resolve_alert};
use crate::AppState;

pub const DDL: &str = "CREATE TABLE IF NOT EXISTS plus_risk (
    server_id UUID PRIMARY KEY REFERENCES servers(id) ON DELETE CASCADE,
    checked_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    critical INT NOT NULL DEFAULT 0,
    warning INT NOT NULL DEFAULT 0,
    info INT NOT NULL DEFAULT 0,
    items TEXT NOT NULL DEFAULT '[]',
    error TEXT NOT NULL DEFAULT ''
)";
/// The state a check looked at, by name: accepting it says which one is meant.
pub const DDL_STATE: &str = "ALTER TABLE plus_risk ADD COLUMN IF NOT EXISTS state_id TEXT NOT NULL DEFAULT ''";

const ALERT: &str = "security_risk";
const CHECK_SECS: u64 = 120;

/// 100 is nothing found; a critical finding costs 20, a warning 5 (upstream's scale).
fn score(critical: i64, warning: i64) -> i64 {
    (100 - 20 * critical - 5 * warning).max(0)
}

/// Ask one node and keep its answer. A node that cannot answer keeps what it
/// said last time, with the reason it did not answer now.
async fn check_one(db: &PgPool, m: &FleetMember) {
    let answer = match tokio::time::timeout(Duration::from_secs(CHECK_SECS), m.agent.get("/plus/risk")).await {
        Err(_) => Err(format!("节点在 {CHECK_SECS} 秒内没有答复")),
        Ok(Err(AgentError::NotFound(_))) | Ok(Err(AgentError::Status(404, _))) => Err("这个节点的代理程序还没有风险检查功能，请先在「面板更新」里升级节点".to_string()),
        Ok(Err(e)) => Err(format!("节点没有答复：{e}")),
        Ok(Ok(v)) if v["items"].is_array() => Ok(v),
        Ok(Ok(_)) => Err("节点的答复看不懂".to_string()),
    };
    let done = match &answer {
        Ok(v) => {
            sqlx::query(
                "INSERT INTO plus_risk (server_id, checked_at, critical, warning, info, items, error, state_id) VALUES ($1, NOW(), $2, $3, $4, $5, '', $6) \
                 ON CONFLICT (server_id) DO UPDATE SET checked_at = NOW(), critical = EXCLUDED.critical, warning = EXCLUDED.warning, info = EXCLUDED.info, items = EXCLUDED.items, error = '', state_id = EXCLUDED.state_id",
            )
            .bind(m.id)
            .bind(v["critical"].as_i64().unwrap_or(0) as i32)
            .bind(v["warning"].as_i64().unwrap_or(0) as i32)
            .bind(v["info"].as_i64().unwrap_or(0) as i32)
            .bind(v["items"].to_string())
            .bind(v["state_id"].as_str().unwrap_or(""))
            .execute(db)
            .await
        }
        Err(why) => sqlx::query("INSERT INTO plus_risk (server_id, error) VALUES ($1, $2) ON CONFLICT (server_id) DO UPDATE SET error = EXCLUDED.error").bind(m.id).bind(why).execute(db).await,
    };
    if let Err(e) = done {
        tracing::error!("plus risk: cannot keep the result of {}: {e}", m.name);
    }
    if let Ok(v) = answer {
        alerts(db, m, v["items"].as_array().map(Vec::as_slice).unwrap_or(&[])).await;
    }
}

/// One alert per critical finding, raised when it appears and closed when it is gone.
async fn alerts(db: &PgPool, m: &FleetMember, items: &[Value]) {
    let open: Vec<(String,)> = sqlx::query_as("SELECT DISTINCT state_key FROM alerts WHERE server_id = $1 AND alert_type = $2 AND status <> 'resolved'").bind(m.id).bind(ALERT).fetch_all(db).await.unwrap_or_default();
    let critical: Vec<&Value> = items.iter().filter(|i| i["severity"] == "critical").collect();
    for i in &critical {
        let key = i["key"].as_str().unwrap_or("");
        if !key.is_empty() && !open.iter().any(|(k,)| k == key) {
            let title = format!("安全风险：{}（{}）", i["title"].as_str().unwrap_or(""), m.name);
            let message = format!("{}\n处理建议：{}", i["detail"].as_str().unwrap_or(""), i["advice"].as_str().unwrap_or(""));
            fire_alert(db, m.user_id, Some(m.id), None, ALERT, key, "critical", &title, &message).await;
        }
    }
    for (key,) in open {
        if !critical.iter().any(|i| i["key"] == key.as_str()) {
            resolve_alert(db, m.user_id, Some(m.id), None, ALERT, &key, &format!("安全风险已消除（{}）", m.name), "这一项在最近一次检查里已经不存在。").await;
            let _ = sqlx::query("UPDATE alerts SET status = 'resolved', resolved_at = NOW() WHERE server_id = $1 AND alert_type = $2 AND state_key = $3 AND status <> 'resolved'").bind(m.id).bind(ALERT).bind(&key).execute(db).await;
        }
    }
}

/// The panel's periodic look at every node that is online.
pub async fn sweep(db: &PgPool, agents: &AgentRegistry) {
    let fleet = agents.online_fleet().await;
    futures::future::join_all(fleet.iter().map(|m| check_one(db, m))).await;
}

/// Findings about the panel itself.
async fn panel_items(db: &PgPool) -> Vec<Value> {
    let mut out = Vec::new();
    let bare: Vec<(String,)> = sqlx::query_as("SELECT email FROM users WHERE role = 'admin' AND NOT totp_enabled ORDER BY email").fetch_all(db).await.unwrap_or_default();
    if !bare.is_empty() {
        out.push(json!({ "key": "admin_2fa", "severity": "warning", "title": format!("{} 个管理员账号没有开两步验证", bare.len()),
            "detail": bare.iter().map(|(e,)| e.as_str()).collect::<Vec<_>>().join("、"),
            "advice": "管理员能在每个节点上打开 root 终端。在「账号」页为这些账号开启两步验证（只用单点登录的账号可忽略）。" }));
    }
    if !crate::services::security_hardening::get_setting_bool(db, "security_session_recording", true).await {
        out.push(json!({ "key": "recording_off", "severity": "warning", "title": "终端会话录像已关闭",
            "detail": "节点终端只记录谁在什么时候连过、敲了哪些命令，屏幕内容没有保存，事后无法回放。", "advice": "在「安全」页重新打开会话录像。" }));
    }
    let unpinned: Vec<(String,)> = sqlx::query_as("SELECT name FROM servers WHERE NOT is_local AND status = 'online' AND COALESCE(cert_fingerprint, '') = '' ORDER BY name").fetch_all(db).await.unwrap_or_default();
    if !unpinned.is_empty() {
        out.push(json!({ "key": "node_unpinned", "severity": "info", "title": format!("{} 个节点还没有记录证书指纹", unpinned.len()),
            "detail": unpinned.iter().map(|(n,)| n.as_str()).collect::<Vec<_>>().join("、"), "advice": "节点下一次上报时会自动记录。一直没有的话，在节点详情里重新获取接入命令执行一次。" }));
    }
    out
}

async fn overview(db: &PgPool) -> Result<Value, sqlx::Error> {
    let servers: Vec<(Uuid, String, bool, String)> = sqlx::query_as("SELECT id, name, is_local, status FROM servers ORDER BY is_local DESC, name").fetch_all(db).await?;
    let risks: Vec<(Uuid, chrono::DateTime<chrono::Utc>, i32, i32, i32, String)> = sqlx::query_as("SELECT server_id, checked_at, critical, warning, info, error FROM plus_risk").fetch_all(db).await?;
    let scans: Vec<(Uuid, Uuid, String, i32, i32, i32, chrono::DateTime<chrono::Utc>)> = sqlx::query_as(
        "SELECT DISTINCT ON (server_id) server_id, id, status, critical_count, warning_count, info_count, COALESCE(completed_at, started_at) \
         FROM security_scans WHERE server_id IS NOT NULL ORDER BY server_id, created_at DESC",
    )
    .fetch_all(db)
    .await?;
    let list: Vec<Value> = servers
        .into_iter()
        .map(|(id, name, is_local, status)| {
            let risk = risks.iter().find(|r| r.0 == id);
            let scan = scans.iter().find(|s| s.0 == id);
            let critical = risk.map_or(0, |r| r.2 as i64) + scan.map_or(0, |s| s.3 as i64);
            let warning = risk.map_or(0, |r| r.3 as i64) + scan.map_or(0, |s| s.4 as i64);
            json!({
                "id": id, "name": name, "is_local": is_local, "status": status,
                "risk": risk.map(|r| json!({ "checked_at": r.1, "critical": r.2, "warning": r.3, "info": r.4, "error": r.5 })),
                "scan": scan.map(|s| json!({ "id": s.1, "status": s.2, "critical": s.3, "warning": s.4, "info": s.5, "at": s.6 })),
                "critical": critical, "warning": warning,
                "score": (risk.is_some() || scan.is_some()).then(|| score(critical, warning)),
            })
        })
        .collect();
    Ok(json!({ "servers": list, "panel": panel_items(db).await }))
}

async fn list(State(state): State<AppState>, AdminUser(_claims): AdminUser) -> R {
    Ok(Json(overview(&state.db).await.map_err(|e| internal_error("risk overview", e))?))
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct CheckBody {
    /// One node; all that are online when left out.
    server: Option<Uuid>,
    /// Also run upstream's scan (sites, containers, malware, ports): slower.
    scan: bool,
}

async fn scan_one(state: &AppState, claims: &Claims, m: &FleetMember, full: bool) -> Option<String> {
    let mut failed = None;
    if full {
        let scanned = crate::routes::security_scans::trigger_scan(State(state.clone()), AuthUser(claims.clone()), ServerScope(m.id, m.agent.clone())).await;
        if let Err((_, Json(body))) = scanned {
            failed = Some(format!("{}：{}", m.name, body["error"].as_str().unwrap_or("扫描失败")));
        }
    }
    check_one(&state.db, m).await;
    failed
}

async fn check(State(state): State<AppState>, AdminUser(claims): AdminUser, body: Option<Json<CheckBody>>) -> R {
    let body = body.map(|Json(b)| b).unwrap_or_default();
    let fleet: Vec<FleetMember> = state.agents.online_fleet().await.into_iter().filter(|m| body.server.is_none_or(|id| id == m.id)).collect();
    if fleet.is_empty() {
        return Err(err(StatusCode::CONFLICT, if body.server.is_some() { "这个节点不在线，没法检查" } else { "没有在线的节点" }));
    }
    let what = if body.scan { "完整扫描" } else { "风险检查" };
    audit(&state, &claims, body.server, "plus.risk.check", "security", &format!("{what}：{}", fleet.iter().map(|m| m.name.as_str()).collect::<Vec<_>>().join("、"))).await;
    jobs::run(claims.sub, async move {
        let failed: Vec<String> = futures::future::join_all(fleet.iter().map(|m| scan_one(&state, &claims, m, body.scan))).await.into_iter().flatten().collect();
        let mut out = overview(&state.db).await.map_err(|e| internal_error("risk overview", e))?;
        out["checked"] = json!(fleet.len());
        out["failed"] = json!(failed);
        Ok(Json(out))
    })
    .await
}

/// The changes of a stored check, in one line for the log.
fn accepted_changes(items: &str) -> String {
    let items: Vec<Value> = serde_json::from_str(items).unwrap_or_default();
    let line = items
        .iter()
        .filter(|i| i["change"] == true)
        .map(|i| format!("{}〔{}〕", i["title"].as_str().unwrap_or(""), i["detail"].as_str().unwrap_or("").lines().filter(|l| l.starts_with('·')).map(|l| l.trim_start_matches('·').trim()).collect::<Vec<_>>().join("；")))
        .collect::<Vec<_>>()
        .join("　");
    line.chars().take(1500).collect()
}

async fn detail_of(db: &PgPool, id: Uuid) -> Result<Value, sqlx::Error> {
    let risk: Option<(chrono::DateTime<chrono::Utc>, String, String)> = sqlx::query_as("SELECT checked_at, items, error FROM plus_risk WHERE server_id = $1").bind(id).fetch_optional(db).await?;
    let scan: Option<(Uuid, String, chrono::DateTime<chrono::Utc>)> = sqlx::query_as("SELECT id, status, COALESCE(completed_at, started_at) FROM security_scans WHERE server_id = $1 ORDER BY created_at DESC LIMIT 1").bind(id).fetch_optional(db).await?;
    let findings: Vec<(String, String, String, Option<String>, Option<String>, Option<String>)> = match &scan {
        Some((scan_id, _, _)) => {
            sqlx::query_as(
                "SELECT check_type, severity, title, description, file_path, remediation FROM security_findings WHERE scan_id = $1 \
                 ORDER BY CASE severity WHEN 'critical' THEN 0 WHEN 'warning' THEN 1 ELSE 2 END, check_type, title LIMIT 300",
            )
            .bind(scan_id)
            .fetch_all(db)
            .await?
        }
        None => Vec::new(),
    };
    Ok(json!({
        "risk": risk.map(|(at, items, error)| json!({ "checked_at": at, "error": error, "items": serde_json::from_str::<Value>(&items).unwrap_or_else(|_| json!([])) })),
        "scan": scan.map(|(scan_id, status, at)| json!({ "id": scan_id, "status": status, "at": at })),
        "findings": findings.into_iter().map(|(check_type, severity, title, description, file_path, remediation)| json!({ "check_type": check_type, "severity": severity, "title": title, "description": description, "file_path": file_path, "remediation": remediation })).collect::<Vec<_>>(),
    }))
}

async fn detail(State(state): State<AppState>, AdminUser(_claims): AdminUser, Path(id): Path<Uuid>) -> R {
    Ok(Json(detail_of(&state.db, id).await.map_err(|e| internal_error("risk detail", e))?))
}

/// "What the last check showed is what should be there": the node takes the
/// login keys, accounts, crontabs and sudoers of THAT check as the state to
/// compare with. The check on the page can be hours old; a node that changed
/// again since refuses, so that nothing is accepted that nobody has seen. The
/// log says what was accepted.
async fn ack(State(state): State<AppState>, AdminUser(claims): AdminUser, Path(id): Path<Uuid>) -> R {
    let Some(m) = state.agents.online_fleet().await.into_iter().find(|m| m.id == id) else {
        return Err(err(StatusCode::CONFLICT, "这个节点不在线"));
    };
    let seen: Option<(String, String)> = sqlx::query_as("SELECT state_id, items FROM plus_risk WHERE server_id = $1").bind(id).fetch_optional(&state.db).await.map_err(|e| internal_error("risk ack", e))?;
    let Some((state_id, items)) = seen.filter(|(s, _)| !s.is_empty()) else {
        return Err(err(StatusCode::CONFLICT, "这个节点还没有可以确认的检查结果：先点「检查」（节点代理太旧的话先升级它）"));
    };
    let accepted = accepted_changes(&items);
    if accepted.is_empty() {
        return Err(err(StatusCode::CONFLICT, "上次检查没有发现变动，没有需要确认的"));
    }
    m.agent.post("/plus/risk/ack", Some(json!({ "state_id": state_id }))).await.map_err(|e| pass("risk ack", e))?;
    audit(&state, &claims, Some(id), "plus.risk.ack", "security", &format!("{}：{}", m.name, accepted)).await;
    check_one(&state.db, &m).await;
    Ok(Json(detail_of(&state.db, id).await.map_err(|e| internal_error("risk detail", e))?))
}

pub fn router() -> Router<AppState> {
    Router::new().route("/api/plus/risk", get(list)).route("/api/plus/risk/check", post(check)).route("/api/plus/risk/{id}", get(detail)).route("/api/plus/risk/{id}/ack", post(ack))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_log_says_which_changes_were_accepted() {
        let items = json!([
            { "key": "new_keys", "change": true, "title": "新增了 1 个 SSH 登录公钥", "detail": "· /root/.ssh/authorized_keys ssh-ed25519 ab12 me\n（对比 2026-01-01 确认过的状态）" },
            { "key": "firewall_off", "change": false, "title": "系统防火墙没有开启", "detail": "x" },
        ])
        .to_string();
        assert_eq!(accepted_changes(&items), "新增了 1 个 SSH 登录公钥〔/root/.ssh/authorized_keys ssh-ed25519 ab12 me〕");
        assert_eq!(accepted_changes("[]"), "");
    }

    #[test]
    fn the_score_follows_upstreams_scale_and_stops_at_zero() {
        assert_eq!(score(0, 0), 100);
        assert_eq!(score(1, 2), 70);
        assert_eq!(score(9, 9), 0);
    }
}
