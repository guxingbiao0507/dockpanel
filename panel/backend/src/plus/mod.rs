//! DockPanel Plus: everything this fork adds on the panel side.
//!
//! Kept apart from upstream's `routes/` and `services/` so merges stay
//! mechanical; `main.rs` reaches in through `plus::router()` only. Every route
//! is under `/api/plus/` and, since these features hand out raw nginx
//! configuration and root shell tasks, every route is administrator-only, except
//! the sign-in routes in [`sso`].

mod btimport;
pub mod dns;
mod edge;
mod fleet;
mod batch;
mod push;
mod release;
mod uptime;
mod jobs;
mod offsite;
pub mod join;
pub mod notify;
mod presets;
mod traffic;
pub mod retention;
mod risk;
pub mod safety;
pub mod sso;
mod term;
pub mod update;
mod watch;

pub use term::direct as term_direct;
pub use uptime::{beat as uptime_beat, check as uptime_check, public_cause as uptime_public_cause, refine as uptime_refine, type_ok as monitor_type_ok};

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

/// Record who did what, and on which node (`None` for an action that spans nodes).
async fn audit(state: &AppState, claims: &Claims, on: Option<Uuid>, action: &str, kind: &str, name: &str) {
    activity::log_activity_on_server(&state.db, claims.sub, &claims.email, action, Some(kind), Some(name), None, None, on, claims.key_id).await;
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
    jobs::run(claims.sub, async move {
        let out = agent
            .put_long(&format!("/plus/vhost/{domain}"), body, 1800)
            .await
            .map_err(|e| pass("Site additions", e))?;
        let on: Option<(Uuid,)> = sqlx::query_as("SELECT server_id FROM sites WHERE id = $1").bind(id).fetch_optional(&state.db).await.unwrap_or(None);
        audit(&state, &claims, on.map(|s| s.0), "plus.vhost.update", "site", &domain).await;
        Ok(Json(out))
    })
    .await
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

// ── Legacy PHP ──────────────────────────────────────────────────────────────

async fn php_list(AdminUser(_): AdminUser, ServerScope(_, agent): ServerScope) -> R {
    agent.get("/plus/php/legacy").await.map(Json).map_err(|e| pass("Legacy PHP", e))
}

async fn php_action(
    State(state): State<AppState>,
    AdminUser(claims): AdminUser,
    ServerScope(server_id, agent): ServerScope,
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
    audit(&state, &claims, Some(server_id), &format!("plus.php.{action}"), "php", ver).await;
    Ok(Json(out))
}

async fn php_remove(State(state): State<AppState>, AdminUser(claims): AdminUser, ServerScope(server_id, agent): ServerScope, Path(ver): Path<String>) -> R {
    let ver = seg(&ver)?;
    let out = agent.delete(&format!("/plus/php/legacy/{ver}")).await.map_err(|e| pass("Legacy PHP", e))?;
    audit(&state, &claims, Some(server_id), "plus.php.remove", "php", ver).await;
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
    ServerScope(server_id, agent): ServerScope,
    Path(ver): Path<String>,
    Json(body): Json<Value>,
) -> R {
    let ver = seg(&ver)?;
    let out = agent.put(&format!("/plus/php/legacy/{ver}/ini"), body).await.map_err(|e| pass("Legacy PHP", e))?;
    audit(&state, &claims, Some(server_id), "plus.php.ini", "php", ver).await;
    Ok(Json(out))
}

// ── Server-level scheduled tasks ────────────────────────────────────────────

async fn cron_list(AdminUser(_): AdminUser, ServerScope(_, agent): ServerScope) -> R {
    agent.get("/plus/cron").await.map(Json).map_err(|e| pass("Scheduled tasks", e))
}

async fn cron_check(AdminUser(_): AdminUser, ServerScope(_, agent): ServerScope, Json(body): Json<Value>) -> R {
    agent.post("/plus/cron/check", Some(body)).await.map(Json).map_err(|e| pass("Scheduled tasks", e))
}

async fn cron_save(state: &AppState, claims: &Claims, on: Uuid, agent: &AgentHandle, id: &str, body: Value) -> R {
    let name = body.get("name").and_then(|n| n.as_str()).unwrap_or(id).to_string();
    let out = agent.put(&format!("/plus/cron/{id}"), body).await.map_err(|e| pass("Scheduled tasks", e))?;
    audit(state, claims, Some(on), "plus.cron.save", "cron", &name).await;
    Ok(Json(out))
}

async fn cron_create(State(state): State<AppState>, AdminUser(claims): AdminUser, ServerScope(server_id, agent): ServerScope, Json(body): Json<Value>) -> R {
    let id = Uuid::new_v4().simple().to_string()[..16].to_string();
    cron_save(&state, &claims, server_id, &agent, &id, body).await
}

async fn cron_update(
    State(state): State<AppState>,
    AdminUser(claims): AdminUser,
    ServerScope(server_id, agent): ServerScope,
    Path(id): Path<String>,
    Json(body): Json<Value>,
) -> R {
    cron_save(&state, &claims, server_id, &agent, seg(&id)?, body).await
}

async fn cron_remove(State(state): State<AppState>, AdminUser(claims): AdminUser, ServerScope(server_id, agent): ServerScope, Path(id): Path<String>) -> R {
    let id = seg(&id)?;
    let out = agent.delete(&format!("/plus/cron/{id}")).await.map_err(|e| pass("Scheduled tasks", e))?;
    audit(&state, &claims, Some(server_id), "plus.cron.remove", "cron", id).await;
    watch::close(&state.db, claims.sub, server_id, "cron_failure", &format!("plus:{id}"), "计划任务").await;
    Ok(Json(out))
}

async fn cron_run(State(state): State<AppState>, AdminUser(claims): AdminUser, ServerScope(server_id, agent): ServerScope, Path(id): Path<String>) -> R {
    let id = seg(&id)?;
    let out = agent.post(&format!("/plus/cron/{id}/run"), None).await.map_err(|e| pass("Scheduled tasks", e))?;
    audit(&state, &claims, Some(server_id), "plus.cron.run", "cron", id).await;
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

async fn pages_save(state: &AppState, claims: &Claims, on: Uuid, agent: &AgentHandle, id: &str, body: Value) -> R {
    let name = body.get("name").and_then(|n| n.as_str()).unwrap_or(id).to_string();
    let out = agent.put(&format!("/plus/pages/{id}"), body).await.map_err(|e| pass("Pages", e))?;
    audit(state, claims, Some(on), "plus.pages.save", "pages", &name).await;
    Ok(Json(out))
}

async fn pages_create(State(state): State<AppState>, AdminUser(claims): AdminUser, ServerScope(server_id, agent): ServerScope, Json(body): Json<Value>) -> R {
    let id = Uuid::new_v4().simple().to_string()[..16].to_string();
    pages_save(&state, &claims, server_id, &agent, &id, body).await
}

async fn pages_update(State(state): State<AppState>, AdminUser(claims): AdminUser, ServerScope(server_id, agent): ServerScope, Path(id): Path<String>, Json(body): Json<Value>) -> R {
    pages_save(&state, &claims, server_id, &agent, seg(&id)?, body).await
}

async fn pages_remove(State(state): State<AppState>, AdminUser(claims): AdminUser, ServerScope(server_id, agent): ServerScope, Path(id): Path<String>) -> R {
    let id = seg(&id)?;
    let out = agent.delete(&format!("/plus/pages/{id}")).await.map_err(|e| pass("Pages", e))?;
    audit(&state, &claims, Some(server_id), "plus.pages.remove", "pages", id).await;
    Ok(Json(out))
}

/// A build may pull an image and run `npm install`, hence the long wait.
async fn pages_deploy(State(state): State<AppState>, AdminUser(claims): AdminUser, ServerScope(server_id, agent): ServerScope, Path(id): Path<String>, Json(body): Json<Value>) -> R {
    let id = seg(&id)?.to_string();
    jobs::run(claims.sub, async move {
        let out = agent.post_long(&format!("/plus/pages/{id}/deploy"), Some(body), 2400).await.map_err(|e| pass("Pages", e))?;
        audit(&state, &claims, Some(server_id), "plus.pages.deploy", "pages", &id).await;
        Ok(Json(out))
    })
    .await
}

async fn pages_rollback(State(state): State<AppState>, AdminUser(claims): AdminUser, ServerScope(server_id, agent): ServerScope, Path((id, n)): Path<(String, u64)>) -> R {
    let id = seg(&id)?;
    let out = agent.post(&format!("/plus/pages/{id}/rollback/{n}"), None).await.map_err(|e| pass("Pages", e))?;
    audit(&state, &claims, Some(server_id), "plus.pages.rollback", "pages", id).await;
    Ok(Json(out))
}

// ── Process guard ───────────────────────────────────────────────────────────

async fn guard_list(AdminUser(_): AdminUser, ServerScope(_, agent): ServerScope) -> R {
    agent.get("/plus/guard").await.map(Json).map_err(|e| pass("Guard", e))
}

async fn guard_save(state: &AppState, claims: &Claims, on: Uuid, agent: &AgentHandle, id: &str, body: Value) -> R {
    let name = body.get("name").and_then(|n| n.as_str()).unwrap_or(id).to_string();
    let out = agent.put(&format!("/plus/guard/{id}"), body).await.map_err(|e| pass("Guard", e))?;
    audit(state, claims, Some(on), "plus.guard.save", "guard", &name).await;
    Ok(Json(out))
}

async fn guard_create(State(state): State<AppState>, AdminUser(claims): AdminUser, ServerScope(server_id, agent): ServerScope, Json(body): Json<Value>) -> R {
    let id = Uuid::new_v4().simple().to_string()[..16].to_string();
    guard_save(&state, &claims, server_id, &agent, &id, body).await
}

async fn guard_update(State(state): State<AppState>, AdminUser(claims): AdminUser, ServerScope(server_id, agent): ServerScope, Path(id): Path<String>, Json(body): Json<Value>) -> R {
    guard_save(&state, &claims, server_id, &agent, seg(&id)?, body).await
}

async fn guard_remove(State(state): State<AppState>, AdminUser(claims): AdminUser, ServerScope(server_id, agent): ServerScope, Path(id): Path<String>) -> R {
    let id = seg(&id)?;
    let out = agent.delete(&format!("/plus/guard/{id}")).await.map_err(|e| pass("Guard", e))?;
    audit(&state, &claims, Some(server_id), "plus.guard.remove", "guard", id).await;
    Ok(Json(out))
}

async fn guard_log(AdminUser(_): AdminUser, ServerScope(_, agent): ServerScope, Path(id): Path<String>) -> R {
    agent.get(&format!("/plus/guard/{}/log", seg(&id)?)).await.map(Json).map_err(|e| pass("Guard", e))
}

async fn guard_action(State(state): State<AppState>, AdminUser(claims): AdminUser, ServerScope(server_id, agent): ServerScope, Path((id, action)): Path<(String, String)>) -> R {
    let (id, action) = (seg(&id)?, seg(&action)?);
    let out = agent.post(&format!("/plus/guard/{id}/{action}"), None).await.map_err(|e| pass("Guard", e))?;
    audit(&state, &claims, Some(server_id), &format!("plus.guard.{action}"), "guard", id).await;
    Ok(Json(out))
}

// ── Workers ─────────────────────────────────────────────────────────────────

async fn workers_list(AdminUser(_): AdminUser, ServerScope(_, agent): ServerScope) -> R {
    agent.get("/plus/workers").await.map(Json).map_err(|e| pass("Workers", e))
}

/// Builds an image on first use, which can take many minutes.
async fn workers_runtime_install(State(state): State<AppState>, AdminUser(claims): AdminUser, ServerScope(server_id, agent): ServerScope) -> R {
    jobs::run(claims.sub, async move {
        let out = agent.post_long("/plus/workers-runtime/install", None, 3300).await.map_err(|e| pass("Workers", e))?;
        audit(&state, &claims, Some(server_id), "plus.workers.runtime", "workers", "runtime").await;
        Ok(Json(out))
    })
    .await
}

#[derive(serde::Deserialize)]
struct WorkerQuery {
    /// Meant as a new worker, so an existing one of that name is not replaced.
    new: Option<u8>,
}

async fn workers_save(State(state): State<AppState>, AdminUser(claims): AdminUser, ServerScope(server_id, agent): ServerScope, Path(name): Path<String>, Query(q): Query<WorkerQuery>, Json(body): Json<Value>) -> R {
    let name = seg(&name)?.to_string();
    let new = if q.new.is_some() { "?new=1" } else { "" };
    jobs::run(claims.sub, async move {
        let out = agent.put_long(&format!("/plus/workers/{name}{new}"), body, 300).await.map_err(|e| pass("Workers", e))?;
        audit(&state, &claims, Some(server_id), "plus.workers.deploy", "workers", &name).await;
        Ok(Json(out))
    })
    .await
}

async fn workers_remove(State(state): State<AppState>, AdminUser(claims): AdminUser, ServerScope(server_id, agent): ServerScope, Path(name): Path<String>) -> R {
    let name = seg(&name)?;
    let out = agent.delete(&format!("/plus/workers/{name}")).await.map_err(|e| pass("Workers", e))?;
    audit(&state, &claims, Some(server_id), "plus.workers.remove", "workers", name).await;
    Ok(Json(out))
}

async fn workers_logs(AdminUser(_): AdminUser, ServerScope(_, agent): ServerScope, Path(name): Path<String>) -> R {
    agent.get(&format!("/plus/workers/{}/logs?tail=300", seg(&name)?)).await.map(Json).map_err(|e| pass("Workers", e))
}

async fn workers_trigger(State(state): State<AppState>, AdminUser(claims): AdminUser, ServerScope(server_id, agent): ServerScope, Path(name): Path<String>, Json(body): Json<Value>) -> R {
    let name = seg(&name)?;
    let out = agent.post_long(&format!("/plus/workers/{name}/trigger"), Some(body), 180).await.map_err(|e| pass("Workers", e))?;
    audit(&state, &claims, Some(server_id), "plus.workers.trigger", "workers", name).await;
    Ok(Json(out))
}

async fn workers_rollback(State(state): State<AppState>, AdminUser(claims): AdminUser, ServerScope(server_id, agent): ServerScope, Path((name, n)): Path<(String, u64)>) -> R {
    let name = seg(&name)?.to_string();
    jobs::run(claims.sub, async move {
        let out = agent.post_long(&format!("/plus/workers/{name}/rollback/{n}"), None, 300).await.map_err(|e| pass("Workers", e))?;
        audit(&state, &claims, Some(server_id), "plus.workers.rollback", "workers", &name).await;
        Ok(Json(out))
    })
    .await
}

/// The Cloudflare token in the body is forwarded to the node for this one
/// deploy and is neither stored nor logged here.
async fn workers_cloudflare(State(state): State<AppState>, AdminUser(claims): AdminUser, ServerScope(server_id, agent): ServerScope, Path(name): Path<String>, Json(body): Json<Value>) -> R {
    let name = seg(&name)?.to_string();
    jobs::run(claims.sub, async move {
        let out = agent.post_long(&format!("/plus/workers/{name}/cloudflare"), Some(body), 1000).await.map_err(|e| pass("Cloudflare", e))?;
        audit(&state, &claims, Some(server_id), "plus.workers.cloudflare", "workers", &name).await;
        Ok(Json(out))
    })
    .await
}

async fn pages_cloudflare(State(state): State<AppState>, AdminUser(claims): AdminUser, ServerScope(server_id, agent): ServerScope, Path(id): Path<String>, Json(body): Json<Value>) -> R {
    let id = seg(&id)?.to_string();
    jobs::run(claims.sub, async move {
        let out = agent.post_long(&format!("/plus/pages/{id}/cloudflare"), Some(body), 1000).await.map_err(|e| pass("Cloudflare", e))?;
        audit(&state, &claims, Some(server_id), "plus.pages.cloudflare", "pages", &id).await;
        Ok(Json(out))
    })
    .await
}

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/plus/info", get(info))
        .route("/api/plus/jobs/{id}", get(jobs::status))
        .route("/api/plus/rewrite-presets", get(rewrite_presets))
        .route("/api/plus/vhosts", get(vhost_list))
        .route("/api/plus/sites/{id}/vhost", get(vhost_get).put(vhost_put))
        .route("/api/plus/sites/{id}/vhost/preview", post(vhost_preview))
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
        .route("/api/plus/guard", get(guard_list).post(guard_create))
        .route("/api/plus/guard/{id}", put(guard_update).delete(guard_remove))
        .route("/api/plus/guard/{id}/log", get(guard_log))
        .route("/api/plus/guard/{id}/{action}", post(guard_action))
        .route("/api/plus/workers", get(workers_list))
        .route("/api/plus/workers-runtime/install", post(workers_runtime_install))
        .route("/api/plus/workers/{name}", put(workers_save).delete(workers_remove).layer(axum::extract::DefaultBodyLimit::max(4 * 1024 * 1024)))
        .route("/api/plus/workers/{name}/logs", get(workers_logs))
        .route("/api/plus/workers/{name}/trigger", post(workers_trigger))
        .route("/api/plus/workers/{name}/cloudflare", post(workers_cloudflare))
        .route("/api/plus/workers/{name}/rollback/{n}", post(workers_rollback))
        .route("/api/plus/pages/{id}/cloudflare", post(pages_cloudflare))
        .route("/api/plus/pages", get(pages_list).post(pages_create))
        .route("/api/plus/pages/{id}", put(pages_update).delete(pages_remove))
        .route("/api/plus/pages/{id}/deploy", post(pages_deploy).layer(axum::extract::DefaultBodyLimit::max(140 * 1024 * 1024)))
        .route("/api/plus/pages/{id}/rollback/{n}", post(pages_rollback))
        .merge(edge::router())
        .merge(btimport::router())
        .merge(offsite::router())
        .merge(traffic::router())
        .merge(sso::router())
        .merge(update::router())
        .merge(join::router())
        .merge(fleet::router())
        .merge(term::router())
        .merge(risk::router())
        .merge(uptime::router())
        .merge(push::router())
        .merge(batch::router())
        .merge(release::router())
}

/// Tables the fork owns. Created here, idempotently, so that upstream's
/// migration directory (and its pinned count) stays untouched.
pub async fn init(db: &sqlx::PgPool) {
    for ddl in [edge::DDL, edge::DDL_WITHDRAW, btimport::DDL, retention::DDL, watch::DDL, sso::DDL, sso::DDL_LINKS, term::DDL, term::DDL_CMDS, term::DDL_CMDS_INDEX, term::DDL_CLOSE, risk::DDL, risk::DDL_STATE, uptime::DDL, uptime::DDL_OPTS, uptime::DDL_OPTS_MORE, batch::DDL, batch::DDL_RESULTS, batch::DDL_TEMPLATES, batch::DDL_STALE_RESULTS, batch::DDL_STALE_RUNS, release::DDL_APPS, release::DDL_RELEASES, release::DDL_STALE, release::DDL_ONE, push::DDL, push::DDL_LOG] {
        if let Err(e) = sqlx::query(ddl).execute(db).await {
            tracing::error!("plus: could not prepare a table: {e}");
        }
    }
    // Upstream's first migration stores its own name as the panel name; a name the admin chose stays.
    if let Err(e) = sqlx::query("UPDATE settings SET value = 'QuickPanel' WHERE key = 'panel_name' AND value = 'DockPanel'").execute(db).await {
        tracing::error!("plus: could not set the panel name: {e}");
    }
}

/// Work the panel does on its own: bring nodes that missed an update up to date,
/// and report what failed on them.
pub async fn background(db: sqlx::PgPool, agents: crate::services::agent::AgentRegistry, mut stop: tokio::sync::broadcast::Receiver<()>) {
    uptime::set_agents(agents.clone());
    let mut round = 0u32;
    loop {
        tokio::select! {
            _ = tokio::time::sleep(std::time::Duration::from_secs(60)) => {}
            _ = stop.recv() => return,
        }
        // On its own task, so that a panic costs one round and not the loop.
        let (db, agents) = (db.clone(), agents.clone());
        let done = tokio::spawn(async move {
            edge::reconcile(&db, &agents).await;
            edge::share_addresses(&db, &agents).await;
            if round % 5 == 0 {
                watch::check(&db, &agents).await;
            }
            if round % 60 == 2 {
                term::tidy(&db).await;
            }
            if round % 10 == 4 {
                fleet::watch_disks(&db, &agents).await;
            }
            uptime::sweep_reminders(&db).await;
            release::sweep_queued(&db, &agents).await;
            if round % 5 == 3 {
                uptime::sweep_certs(&db).await;
            }
            if round % 360 == 6 {
                risk::sweep(&db, &agents).await;
            }
        });
        if let Err(e) = done.await {
            tracing::error!("plus: a background round failed: {e}");
        }
        round = round.wrapping_add(1);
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
