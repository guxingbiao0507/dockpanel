//! Off-site backups: the panel's side is a thin, admin-only door to the node,
//! which holds the destinations and does the copying.

use axum::{
    extract::{Path, State},
    routing::{get, post, put},
    Json, Router,
};
use serde_json::Value;

use super::{audit, jobs, pass, seg, R};
use crate::auth::{AdminUser, ServerScope};
use crate::AppState;

const WHAT: &str = "异地备份";

async fn list(AdminUser(_): AdminUser, ServerScope(_, agent): ServerScope) -> R {
    Ok(Json(agent.get("/plus/offsite").await.map_err(|e| pass(WHAT, e))?))
}

async fn save(State(state): State<AppState>, AdminUser(claims): AdminUser, ServerScope(server_id, agent): ServerScope, Path(id): Path<String>, Json(body): Json<Value>) -> R {
    let name = body["name"].as_str().unwrap_or("").to_string();
    let out = agent.put(&format!("/plus/offsite/{}", seg(&id)?), body).await.map_err(|e| pass(WHAT, e))?;
    audit(&state, &claims, Some(server_id), "plus.offsite.save", "offsite", &name).await;
    Ok(Json(out))
}

async fn remove(State(state): State<AppState>, AdminUser(claims): AdminUser, ServerScope(server_id, agent): ServerScope, Path(id): Path<String>) -> R {
    let out = agent.delete(&format!("/plus/offsite/{}", seg(&id)?)).await.map_err(|e| pass(WHAT, e))?;
    audit(&state, &claims, Some(server_id), "plus.offsite.delete", "offsite", &id).await;
    super::watch::close(&state.db, claims.sub, server_id, "backup_failure", &format!("offsite:{id}"), "异地备份").await;
    Ok(Json(out))
}

async fn test(AdminUser(claims): AdminUser, ServerScope(_, agent): ServerScope, Path(id): Path<String>) -> R {
    let path = format!("/plus/offsite/{}/test", seg(&id)?);
    jobs::run(claims.sub, async move { Ok(Json(agent.post_long(&path, None, 900).await.map_err(|e| pass(WHAT, e))?)) }).await
}

async fn run(State(state): State<AppState>, AdminUser(claims): AdminUser, ServerScope(server_id, agent): ServerScope, Path(id): Path<String>) -> R {
    let out = agent.post(&format!("/plus/offsite/{}/run", seg(&id)?), None).await.map_err(|e| pass(WHAT, e))?;
    audit(&state, &claims, Some(server_id), "plus.offsite.run", "offsite", &id).await;
    Ok(Json(out))
}

async fn files(AdminUser(_): AdminUser, ServerScope(_, agent): ServerScope, Path(id): Path<String>) -> R {
    Ok(Json(agent.get(&format!("/plus/offsite/{}/files", seg(&id)?)).await.map_err(|e| pass(WHAT, e))?))
}

async fn fetch(State(state): State<AppState>, AdminUser(claims): AdminUser, ServerScope(server_id, agent): ServerScope, Path(id): Path<String>, Json(body): Json<Value>) -> R {
    let path = body["path"].as_str().unwrap_or("").to_string();
    let route = format!("/plus/offsite/{}/fetch", seg(&id)?);
    // A large backup over a slow line takes hours, a request at most minutes.
    jobs::run(claims.sub, async move {
        let out = agent.post_long(&route, Some(body), 6 * 3600 + 60).await.map_err(|e| pass(WHAT, e))?;
        audit(&state, &claims, Some(server_id), "plus.offsite.fetch", "offsite", &path).await;
        Ok(Json(out))
    })
    .await
}

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/plus/offsite", get(list))
        .route("/api/plus/offsite/{id}", put(save).delete(remove))
        .route("/api/plus/offsite/{id}/test", post(test))
        .route("/api/plus/offsite/{id}/run", post(run))
        .route("/api/plus/offsite/{id}/files", get(files))
        .route("/api/plus/offsite/{id}/fetch", post(fetch))
}
