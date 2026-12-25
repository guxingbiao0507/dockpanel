//! Load balancers and CDN sites deployed to several nodes at once.
//!
//! The panel keeps the definition and the list of nodes; every node holds its
//! own copy (see the agent's `plus::edge`) and keeps serving if the panel is
//! away. Saving pushes the definition to each chosen node and withdraws it
//! from nodes that were unticked.

use axum::{
    extract::{Path, State},
    http::StatusCode,
    routing::{get, post, put},
    Json, Router,
};
use serde_json::{json, Value};
use uuid::Uuid;

use super::{audit, pass, seg, R};
use crate::auth::{AdminUser, Claims};
use crate::error::{err, internal_error, ApiError};
use crate::AppState;

pub const DDL: &str = "CREATE TABLE IF NOT EXISTS plus_edge_sites (
    id TEXT PRIMARY KEY,
    user_id UUID NOT NULL,
    name TEXT NOT NULL,
    kind TEXT NOT NULL,
    config JSONB NOT NULL,
    server_ids UUID[] NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
)";

#[derive(sqlx::FromRow)]
struct Row {
    id: String,
    name: String,
    kind: String,
    config: Value,
    server_ids: Vec<Uuid>,
}

#[derive(serde::Deserialize)]
struct SaveBody {
    config: Value,
    server_ids: Vec<Uuid>,
}

async fn owned_servers(state: &AppState, claims: &Claims) -> Result<Vec<(Uuid, String, Option<String>, String)>, ApiError> {
    sqlx::query_as("SELECT id, name, ip_address, status FROM servers WHERE user_id = $1 ORDER BY created_at")
        .bind(claims.sub)
        .fetch_all(&state.db)
        .await
        .map_err(|e| internal_error("list servers", e))
}

/// Every node the caller owns, with whether its agent carries Plus.
async fn nodes(State(state): State<AppState>, AdminUser(claims): AdminUser) -> R {
    let mut out = Vec::new();
    for (id, name, ip, status) in owned_servers(&state, &claims).await? {
        let plus = match state.agents.for_server(id).await {
            Ok(agent) => agent.get("/plus/info").await.ok().and_then(|v| v.get("plus").and_then(|p| p.as_str()).map(str::to_string)),
            Err(_) => None,
        };
        out.push(json!({ "id": id, "name": name, "ip": ip, "status": status, "plus": plus }));
    }
    Ok(Json(json!({ "nodes": out })))
}

async fn row(state: &AppState, claims: &Claims, id: &str) -> Result<Row, ApiError> {
    sqlx::query_as::<_, Row>("SELECT id, name, kind, config, server_ids FROM plus_edge_sites WHERE id = $1 AND user_id = $2")
        .bind(id)
        .bind(claims.sub)
        .fetch_optional(&state.db)
        .await
        .map_err(|e| internal_error("load edge site", e))?
        .ok_or_else(|| err(StatusCode::NOT_FOUND, "没有这个站点"))
}

fn why(e: ApiError) -> String {
    e.1 .0.get("error").and_then(|m| m.as_str()).unwrap_or("未知错误").to_string()
}

async fn list(State(state): State<AppState>, AdminUser(claims): AdminUser) -> R {
    let rows: Vec<Row> = sqlx::query_as("SELECT id, name, kind, config, server_ids FROM plus_edge_sites WHERE user_id = $1 ORDER BY created_at")
        .bind(claims.sub)
        .fetch_all(&state.db)
        .await
        .map_err(|e| internal_error("list edge sites", e))?;
    // One status call per node, shared by all of its sites.
    let mut per_node: std::collections::HashMap<Uuid, Result<Value, String>> = std::collections::HashMap::new();
    for sid in rows.iter().flat_map(|r| r.server_ids.iter().copied()).collect::<std::collections::BTreeSet<_>>() {
        let res = match state.agents.for_server(sid).await {
            Ok(a) => a.get("/plus/edge").await.map_err(|e| why(pass("Edge", e))),
            Err(e) => Err(format!("节点不可达：{e}")),
        };
        per_node.insert(sid, res);
    }
    let out: Vec<Value> = rows
        .iter()
        .map(|r| {
            let nodes: Vec<Value> = r
                .server_ids
                .iter()
                .map(|sid| match per_node.get(sid) {
                    Some(Ok(v)) => {
                        let st = v["edges"].as_array().and_then(|a| a.iter().find(|e| e["id"] == r.id.as_str())).cloned();
                        json!({ "server_id": sid, "ok": st.is_some(), "error": if st.is_some() { Value::Null } else { json!("节点上没有这份配置，请重新保存以下发") }, "status": st })
                    }
                    Some(Err(e)) => json!({ "server_id": sid, "ok": false, "error": e }),
                    None => json!({ "server_id": sid, "ok": false, "error": "未知" }),
                })
                .collect();
            json!({ "id": r.id, "name": r.name, "kind": r.kind, "config": r.config, "server_ids": r.server_ids, "nodes": nodes })
        })
        .collect();
    Ok(Json(json!({ "edges": out })))
}

async fn save(state: &AppState, claims: &Claims, id: &str, body: SaveBody, previous: Vec<Uuid>) -> R {
    if body.server_ids.is_empty() {
        return Err(err(StatusCode::BAD_REQUEST, "请至少选择一个节点"));
    }
    let owned: Vec<Uuid> = owned_servers(state, claims).await?.into_iter().map(|s| s.0).collect();
    if body.server_ids.iter().any(|s| !owned.contains(s)) {
        return Err(err(StatusCode::FORBIDDEN, "所选节点不存在或不属于你"));
    }
    let name = body.config.get("name").and_then(|n| n.as_str()).unwrap_or("").trim().to_string();
    let kind = body.config.get("kind").and_then(|n| n.as_str()).unwrap_or("lb").to_string();
    if name.is_empty() {
        return Err(err(StatusCode::BAD_REQUEST, "请填写名称"));
    }

    // Push first: the first node's verdict on the definition decides whether it
    // is stored at all, so a definition nginx refuses never becomes a row.
    let mut results = Vec::new();
    let mut any_ok = false;
    for (i, sid) in body.server_ids.iter().enumerate() {
        let res = match state.agents.for_server(*sid).await {
            Ok(a) => a.put(&format!("/plus/edge/{id}"), body.config.clone()).await.map_err(|e| pass("Edge", e)),
            Err(e) => Err(err(StatusCode::BAD_GATEWAY, &format!("节点不可达：{e}"))),
        };
        match res {
            Ok(_) => {
                any_ok = true;
                results.push(json!({ "server_id": sid, "ok": true }));
            }
            Err(e) => {
                // A refusal of the definition itself is the same on every node.
                if i == 0 && !any_ok && (e.0 == StatusCode::BAD_REQUEST || e.0 == StatusCode::UNPROCESSABLE_ENTITY) {
                    return Err(e);
                }
                results.push(json!({ "server_id": sid, "ok": false, "error": why(e) }));
            }
        }
    }
    if !any_ok {
        return Err(err(StatusCode::BAD_GATEWAY, &format!("没有任何节点下发成功：{}", results[0]["error"].as_str().unwrap_or(""))));
    }
    for sid in previous.iter().filter(|s| !body.server_ids.contains(s)) {
        if let Ok(a) = state.agents.for_server(*sid).await {
            let _ = a.delete(&format!("/plus/edge/{id}")).await;
        }
    }
    sqlx::query(
        "INSERT INTO plus_edge_sites (id, user_id, name, kind, config, server_ids) VALUES ($1,$2,$3,$4,$5,$6)
         ON CONFLICT (id) DO UPDATE SET name = $3, kind = $4, config = $5, server_ids = $6, updated_at = NOW()",
    )
    .bind(id)
    .bind(claims.sub)
    .bind(&name)
    .bind(&kind)
    .bind(&body.config)
    .bind(&body.server_ids)
    .execute(&state.db)
    .await
    .map_err(|e| internal_error("save edge site", e))?;
    audit(state, claims, None, "plus.edge.save", "edge", &name).await;
    Ok(Json(json!({ "ok": true, "id": id, "nodes": results })))
}

async fn create(State(state): State<AppState>, AdminUser(claims): AdminUser, Json(body): Json<SaveBody>) -> R {
    let id = Uuid::new_v4().simple().to_string()[..16].to_string();
    save(&state, &claims, &id, body, Vec::new()).await
}

async fn update(State(state): State<AppState>, AdminUser(claims): AdminUser, Path(id): Path<String>, Json(body): Json<SaveBody>) -> R {
    let prev = row(&state, &claims, seg(&id)?).await?;
    save(&state, &claims, &prev.id, body, prev.server_ids).await
}

async fn remove(State(state): State<AppState>, AdminUser(claims): AdminUser, Path(id): Path<String>) -> R {
    let r = row(&state, &claims, seg(&id)?).await?;
    let mut left = Vec::new();
    for sid in &r.server_ids {
        let gone = match state.agents.for_server(*sid).await {
            Ok(a) => a.delete(&format!("/plus/edge/{}", r.id)).await.is_ok(),
            Err(_) => false,
        };
        if !gone {
            left.push(*sid);
        }
    }
    sqlx::query("DELETE FROM plus_edge_sites WHERE id = $1 AND user_id = $2")
        .bind(&r.id)
        .bind(claims.sub)
        .execute(&state.db)
        .await
        .map_err(|e| internal_error("delete edge site", e))?;
    audit(&state, &claims, None, "plus.edge.remove", "edge", &r.name).await;
    Ok(Json(json!({ "ok": true, "unreachable": left })))
}

async fn purge(State(state): State<AppState>, AdminUser(claims): AdminUser, Path(id): Path<String>, Json(body): Json<Value>) -> R {
    let r = row(&state, &claims, seg(&id)?).await?;
    let mut results = Vec::new();
    for sid in &r.server_ids {
        let res = match state.agents.for_server(*sid).await {
            Ok(a) => a.post(&format!("/plus/edge/{}/purge", r.id), Some(body.clone())).await.map_err(|e| pass("Edge", e)),
            Err(e) => Err(err(StatusCode::BAD_GATEWAY, &format!("节点不可达：{e}"))),
        };
        results.push(match res {
            Ok(v) => json!({ "server_id": sid, "ok": true, "removed": v["removed"] }),
            Err(e) => {
                if e.0 == StatusCode::BAD_REQUEST {
                    return Err(e);
                }
                json!({ "server_id": sid, "ok": false, "error": why(e) })
            }
        });
    }
    audit(&state, &claims, None, "plus.edge.purge", "edge", &r.name).await;
    Ok(Json(json!({ "nodes": results })))
}

async fn stats(State(state): State<AppState>, AdminUser(claims): AdminUser, Path(id): Path<String>) -> R {
    let r = row(&state, &claims, seg(&id)?).await?;
    let mut results = Vec::new();
    for sid in &r.server_ids {
        let res = match state.agents.for_server(*sid).await {
            Ok(a) => a.get(&format!("/plus/edge/{}/stats", r.id)).await.map_err(|e| why(pass("Edge", e))),
            Err(e) => Err(format!("节点不可达：{e}")),
        };
        results.push(match res {
            Ok(v) => json!({ "server_id": sid, "ok": true, "stats": v["stats"], "status": v["status"] }),
            Err(e) => json!({ "server_id": sid, "ok": false, "error": e }),
        });
    }
    Ok(Json(json!({ "nodes": results })))
}

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/plus/nodes", get(nodes))
        .route("/api/plus/edge", get(list).post(create))
        .route("/api/plus/edge/{id}", put(update).delete(remove))
        .route("/api/plus/edge/{id}/purge", post(purge))
        .route("/api/plus/edge/{id}/stats", get(stats))
}
