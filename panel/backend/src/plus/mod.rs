//! DockPanel Plus: everything this fork adds on the panel side.
//!
//! Kept apart from upstream's `routes/` and `services/` so merges stay
//! mechanical; `main.rs` reaches in through `plus::router()` only. Every route
//! is under `/api/plus/` and, since these features hand out raw nginx
//! configuration and root shell tasks, every route is administrator-only.

mod edge;
pub mod notify;
mod presets;

use axum::{
    extract::{Path, Query, State},
    http::StatusCode,
    routing::{get, post, put},
    Json, Router,
};
use serde_json::{json, Value};
use uuid::Uuid;

use crate::auth::{AdminUser, Claims, ServerScope};
use crate::error::{agent_error, err, ApiError};
use crate::services::activity;
use crate::services::agent::{AgentError, AgentHandle};
use crate::AppState;

type R = Result<Json<Value>, ApiError>;

/// An agent's refusal, passed on with its own status and wording. Plus routes on
/// the agent answer `{"error": "..."}` in the operator's language already.
fn pass(context: &str, e: AgentError) -> ApiError {
    match e {
        AgentError::Status(code, body) if (400..500).contains(&code) && code != 401 => {
            let msg = serde_json::from_str::<Value>(&body)
                .ok()
                .and_then(|v| v.get("error").and_then(|m| m.as_str()).map(str::to_string))
                .unwrap_or(body);
            if code == 404 && msg.trim().is_empty() {
                return err(StatusCode::NOT_IMPLEMENTED, "这台服务器的代理程序不是 Plus 版本，请先升级该节点的代理程序");
            }
            err(StatusCode::from_u16(code).unwrap_or(StatusCode::BAD_GATEWAY), &msg)
        }
        AgentError::NotFound(_) => err(StatusCode::NOT_IMPLEMENTED, "这台服务器的代理程序不是 Plus 版本，请先升级该节点的代理程序"),
        other => agent_error(context, other),
    }
}

/// Path segments are interpolated into agent URLs: letters, digits, dot, dash.
fn seg(s: &str) -> Result<&str, ApiError> {
    if !s.is_empty() && s.len() <= 64 && s.chars().all(|c| c.is_ascii_alphanumeric() || c == '.' || c == '-') && !s.contains("..") {
        Ok(s)
    } else {
        Err(err(StatusCode::BAD_REQUEST, "参数不合法"))
    }
}

async fn audit(state: &AppState, claims: &Claims, action: &str, kind: &str, name: &str) {
    activity::log_activity(&state.db, claims.sub, &claims.email, action, Some(kind), Some(name), None, None, claims.key_id).await;
}

// ── General ─────────────────────────────────────────────────────────────────

async fn info(AdminUser(_): AdminUser, ServerScope(_, agent): ServerScope) -> R {
    match agent.get("/plus/info").await {
        Ok(v) => Ok(Json(v)),
        Err(AgentError::NotFound(_)) | Err(AgentError::Status(404, _)) => Ok(Json(json!({ "plus": null }))),
        Err(e) => Err(pass("Plus info", e)),
    }
}

async fn rewrite_presets(AdminUser(_): AdminUser) -> Json<Value> {
    Json(json!({ "presets": presets::all() }))
}

// ── Site additions ──────────────────────────────────────────────────────────

async fn site_agent(state: &AppState, id: Uuid, claims: &Claims) -> Result<(String, AgentHandle), ApiError> {
    crate::helpers::site_agent_for_caller(state, id, claims).await
}

async fn vhost_get(State(state): State<AppState>, AdminUser(claims): AdminUser, Path(id): Path<Uuid>) -> R {
    let (domain, agent) = site_agent(&state, id, &claims).await?;
    agent.get(&format!("/plus/vhost/{domain}")).await.map(Json).map_err(|e| pass("Site additions", e))
}

async fn vhost_put(State(state): State<AppState>, AdminUser(claims): AdminUser, Path(id): Path<Uuid>, Json(body): Json<Value>) -> R {
    let (domain, agent) = site_agent(&state, id, &claims).await?;
    // Switching to a legacy PHP may pull an image first.
    let out = agent
        .put_long(&format!("/plus/vhost/{domain}"), body, 1800)
        .await
        .map_err(|e| pass("Site additions", e))?;
    audit(&state, &claims, "plus.vhost.update", "site", &domain).await;
    Ok(Json(out))
}

async fn vhost_preview(State(state): State<AppState>, AdminUser(claims): AdminUser, Path(id): Path<Uuid>, Json(body): Json<Value>) -> R {
    let (domain, agent) = site_agent(&state, id, &claims).await?;
    agent
        .post(&format!("/plus/vhost/{domain}/preview"), Some(body))
        .await
        .map(Json)
        .map_err(|e| pass("Site additions", e))
}

async fn vhost_list(AdminUser(_): AdminUser, ServerScope(_, agent): ServerScope) -> R {
    agent.get("/plus/vhost").await.map(Json).map_err(|e| pass("Site additions", e))
}

#[derive(serde::Deserialize)]
struct WafLogQuery {
    domain: Option<String>,
    limit: Option<u32>,
}

async fn waf_log(AdminUser(_): AdminUser, ServerScope(_, agent): ServerScope, Query(q): Query<WafLogQuery>) -> R {
    let mut path = format!("/plus/waf/log?limit={}", q.limit.unwrap_or(200).min(2000));
    if let Some(d) = q.domain.as_deref() {
        path.push_str(&format!("&domain={}", seg(d)?));
    }
    agent.get(&path).await.map(Json).map_err(|e| pass("Firewall log", e))
}

// ── Legacy PHP ──────────────────────────────────────────────────────────────

async fn php_list(AdminUser(_): AdminUser, ServerScope(_, agent): ServerScope) -> R {
    agent.get("/plus/php/legacy").await.map(Json).map_err(|e| pass("Legacy PHP", e))
}

async fn php_action(
    State(state): State<AppState>,
    AdminUser(claims): AdminUser,
    ServerScope(_, agent): ServerScope,
    Path((ver, action)): Path<(String, String)>,
) -> R {
    let ver = seg(&ver)?;
    if action != "install" && action != "restart" {
        return Err(err(StatusCode::NOT_FOUND, "未知操作"));
    }
    let out = agent
        .post_long(&format!("/plus/php/legacy/{ver}/{action}"), None, 180)
        .await
        .map_err(|e| pass("Legacy PHP", e))?;
    audit(&state, &claims, &format!("plus.php.{action}"), "php", ver).await;
    Ok(Json(out))
}

async fn php_remove(State(state): State<AppState>, AdminUser(claims): AdminUser, ServerScope(_, agent): ServerScope, Path(ver): Path<String>) -> R {
    let ver = seg(&ver)?;
    let out = agent.delete(&format!("/plus/php/legacy/{ver}")).await.map_err(|e| pass("Legacy PHP", e))?;
    audit(&state, &claims, "plus.php.remove", "php", ver).await;
    Ok(Json(out))
}

async fn php_info(AdminUser(_): AdminUser, ServerScope(_, agent): ServerScope, Path(ver): Path<String>) -> R {
    agent.get(&format!("/plus/php/legacy/{}/info", seg(&ver)?)).await.map(Json).map_err(|e| pass("Legacy PHP", e))
}

async fn php_ini_get(AdminUser(_): AdminUser, ServerScope(_, agent): ServerScope, Path(ver): Path<String>) -> R {
    agent.get(&format!("/plus/php/legacy/{}/ini", seg(&ver)?)).await.map(Json).map_err(|e| pass("Legacy PHP", e))
}

async fn php_ini_put(
    State(state): State<AppState>,
    AdminUser(claims): AdminUser,
    ServerScope(_, agent): ServerScope,
    Path(ver): Path<String>,
    Json(body): Json<Value>,
) -> R {
    let ver = seg(&ver)?;
    let out = agent.put(&format!("/plus/php/legacy/{ver}/ini"), body).await.map_err(|e| pass("Legacy PHP", e))?;
    audit(&state, &claims, "plus.php.ini", "php", ver).await;
    Ok(Json(out))
}

// ── Server-level scheduled tasks ────────────────────────────────────────────

async fn cron_list(AdminUser(_): AdminUser, ServerScope(_, agent): ServerScope) -> R {
    agent.get("/plus/cron").await.map(Json).map_err(|e| pass("Scheduled tasks", e))
}

async fn cron_check(AdminUser(_): AdminUser, ServerScope(_, agent): ServerScope, Json(body): Json<Value>) -> R {
    agent.post("/plus/cron/check", Some(body)).await.map(Json).map_err(|e| pass("Scheduled tasks", e))
}

async fn cron_save(state: &AppState, claims: &Claims, agent: &AgentHandle, id: &str, body: Value) -> R {
    let name = body.get("name").and_then(|n| n.as_str()).unwrap_or(id).to_string();
    let out = agent.put(&format!("/plus/cron/{id}"), body).await.map_err(|e| pass("Scheduled tasks", e))?;
    audit(state, claims, "plus.cron.save", "cron", &name).await;
    Ok(Json(out))
}

async fn cron_create(State(state): State<AppState>, AdminUser(claims): AdminUser, ServerScope(_, agent): ServerScope, Json(body): Json<Value>) -> R {
    let id = Uuid::new_v4().simple().to_string()[..16].to_string();
    cron_save(&state, &claims, &agent, &id, body).await
}

async fn cron_update(
    State(state): State<AppState>,
    AdminUser(claims): AdminUser,
    ServerScope(_, agent): ServerScope,
    Path(id): Path<String>,
    Json(body): Json<Value>,
) -> R {
    cron_save(&state, &claims, &agent, seg(&id)?, body).await
}

async fn cron_remove(State(state): State<AppState>, AdminUser(claims): AdminUser, ServerScope(_, agent): ServerScope, Path(id): Path<String>) -> R {
    let id = seg(&id)?;
    let out = agent.delete(&format!("/plus/cron/{id}")).await.map_err(|e| pass("Scheduled tasks", e))?;
    audit(&state, &claims, "plus.cron.remove", "cron", id).await;
    Ok(Json(out))
}

async fn cron_run(State(state): State<AppState>, AdminUser(claims): AdminUser, ServerScope(_, agent): ServerScope, Path(id): Path<String>) -> R {
    let id = seg(&id)?;
    let out = agent.post(&format!("/plus/cron/{id}/run"), None).await.map_err(|e| pass("Scheduled tasks", e))?;
    audit(&state, &claims, "plus.cron.run", "cron", id).await;
    Ok(Json(out))
}

async fn cron_history(AdminUser(_): AdminUser, ServerScope(_, agent): ServerScope, Path(id): Path<String>) -> R {
    agent.get(&format!("/plus/cron/{}/history?limit=100", seg(&id)?)).await.map(Json).map_err(|e| pass("Scheduled tasks", e))
}

#[derive(serde::Deserialize)]
struct LogQuery {
    file: String,
}

async fn cron_log(AdminUser(_): AdminUser, ServerScope(_, agent): ServerScope, Path(id): Path<String>, Query(q): Query<LogQuery>) -> R {
    agent
        .get(&format!("/plus/cron/{}/log?file={}", seg(&id)?, seg(&q.file)?))
        .await
        .map(Json)
        .map_err(|e| pass("Scheduled tasks", e))
}

// ── Pages ───────────────────────────────────────────────────────────────────

async fn pages_list(AdminUser(_): AdminUser, ServerScope(_, agent): ServerScope) -> R {
    agent.get("/plus/pages").await.map(Json).map_err(|e| pass("Pages", e))
}

async fn pages_save(state: &AppState, claims: &Claims, agent: &AgentHandle, id: &str, body: Value) -> R {
    let name = body.get("name").and_then(|n| n.as_str()).unwrap_or(id).to_string();
    let out = agent.put(&format!("/plus/pages/{id}"), body).await.map_err(|e| pass("Pages", e))?;
    audit(state, claims, "plus.pages.save", "pages", &name).await;
    Ok(Json(out))
}

async fn pages_create(State(state): State<AppState>, AdminUser(claims): AdminUser, ServerScope(_, agent): ServerScope, Json(body): Json<Value>) -> R {
    let id = Uuid::new_v4().simple().to_string()[..16].to_string();
    pages_save(&state, &claims, &agent, &id, body).await
}

async fn pages_update(State(state): State<AppState>, AdminUser(claims): AdminUser, ServerScope(_, agent): ServerScope, Path(id): Path<String>, Json(body): Json<Value>) -> R {
    pages_save(&state, &claims, &agent, seg(&id)?, body).await
}

async fn pages_remove(State(state): State<AppState>, AdminUser(claims): AdminUser, ServerScope(_, agent): ServerScope, Path(id): Path<String>) -> R {
    let id = seg(&id)?;
    let out = agent.delete(&format!("/plus/pages/{id}")).await.map_err(|e| pass("Pages", e))?;
    audit(&state, &claims, "plus.pages.remove", "pages", id).await;
    Ok(Json(out))
}

/// A build may pull an image and run `npm install`, hence the long wait.
async fn pages_deploy(State(state): State<AppState>, AdminUser(claims): AdminUser, ServerScope(_, agent): ServerScope, Path(id): Path<String>, Json(body): Json<Value>) -> R {
    let id = seg(&id)?;
    let out = agent.post_long(&format!("/plus/pages/{id}/deploy"), Some(body), 2400).await.map_err(|e| pass("Pages", e))?;
    audit(&state, &claims, "plus.pages.deploy", "pages", id).await;
    Ok(Json(out))
}

async fn pages_rollback(State(state): State<AppState>, AdminUser(claims): AdminUser, ServerScope(_, agent): ServerScope, Path((id, n)): Path<(String, u64)>) -> R {
    let id = seg(&id)?;
    let out = agent.post(&format!("/plus/pages/{id}/rollback/{n}"), None).await.map_err(|e| pass("Pages", e))?;
    audit(&state, &claims, "plus.pages.rollback", "pages", id).await;
    Ok(Json(out))
}

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/plus/info", get(info))
        .route("/api/plus/rewrite-presets", get(rewrite_presets))
        .route("/api/plus/vhosts", get(vhost_list))
        .route("/api/plus/sites/{id}/vhost", get(vhost_get).put(vhost_put))
        .route("/api/plus/sites/{id}/vhost/preview", post(vhost_preview))
        .route("/api/plus/waf/log", get(waf_log))
        .route("/api/plus/php", get(php_list))
        .route("/api/plus/php/{ver}", axum::routing::delete(php_remove))
        .route("/api/plus/php/{ver}/info", get(php_info))
        .route("/api/plus/php/{ver}/ini", get(php_ini_get).put(php_ini_put))
        .route("/api/plus/php/{ver}/{action}", post(php_action))
        .route("/api/plus/cron", get(cron_list).post(cron_create))
        .route("/api/plus/cron/check", post(cron_check))
        .route("/api/plus/cron/{id}", put(cron_update).delete(cron_remove))
        .route("/api/plus/cron/{id}/run", post(cron_run))
        .route("/api/plus/cron/{id}/history", get(cron_history))
        .route("/api/plus/cron/{id}/log", get(cron_log))
        .route("/api/plus/pages", get(pages_list).post(pages_create))
        .route("/api/plus/pages/{id}", put(pages_update).delete(pages_remove))
        .route("/api/plus/pages/{id}/deploy", post(pages_deploy).layer(axum::extract::DefaultBodyLimit::max(140 * 1024 * 1024)))
        .route("/api/plus/pages/{id}/rollback/{n}", post(pages_rollback))
        .merge(edge::router())
}

/// Tables the fork owns. Created here, idempotently, so that upstream's
/// migration directory (and its pinned count) stays untouched.
pub async fn init(db: &sqlx::PgPool) {
    for ddl in [edge::DDL] {
        if let Err(e) = sqlx::query(ddl).execute(db).await {
            tracing::error!("plus: could not prepare a table: {e}");
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn path_segments_cannot_carry_a_path() {
        assert!(seg("7.4").is_ok() && seg("20261225-010203.log").is_ok() && seg("a1b2c3").is_ok());
        for bad in ["", "..", "a/b", "a?b=c", "a b", "../x", "a%2fb"] {
            assert!(seg(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn every_preset_is_balanced_and_named_once() {
        let all = presets::all();
        let mut seen = std::collections::HashSet::new();
        for p in &all {
            assert!(seen.insert(p.key), "duplicate preset {}", p.key);
            assert_eq!(p.rules.matches('{').count(), p.rules.matches('}').count(), "{}", p.key);
        }
        assert!(all.len() >= 12);
    }
}
