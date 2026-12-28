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

/// Nodes that could not be reached when a site was taken off them. They still
/// serve it, so the withdrawal is owed until it succeeds.
pub const DDL_WITHDRAW: &str = "CREATE TABLE IF NOT EXISTS plus_edge_withdraw (
    edge_id TEXT NOT NULL,
    server_id UUID NOT NULL,
    name TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (edge_id, server_id)
)";

/// One change at a time, so that the background pass cannot push a definition
/// that a save is just replacing.
static CHANGING: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

fn canonical(v: &Value, out: &mut String) {
    match v {
        Value::Object(m) => {
            let mut keys: Vec<&String> = m.keys().collect();
            keys.sort();
            out.push('{');
            for k in keys {
                out.push_str(&format!("{k:?}:"));
                canonical(&m[k], out);
                out.push(',');
            }
            out.push('}');
        }
        Value::Array(a) => {
            out.push('[');
            for x in a {
                canonical(x, out);
                out.push(',');
            }
            out.push(']');
        }
        other => out.push_str(&other.to_string()),
    }
}

/// Fingerprint of a definition, the same whatever order its keys come in.
fn rev_of(config: &Value) -> String {
    use sha2::{Digest, Sha256};
    let mut c = config.clone();
    if let Some(o) = c.as_object_mut() {
        o.remove("rev");
    }
    let mut text = String::new();
    canonical(&c, &mut text);
    hex::encode(Sha256::digest(text.as_bytes()))[..16].to_string()
}

fn stamped(config: &Value) -> Value {
    let mut c = config.clone();
    c["rev"] = json!(rev_of(config));
    c
}

#[derive(PartialEq, Debug)]
enum Held {
    Current,
    Old,
    Missing,
}

/// What a node's answer says about its copy of a site.
fn held(node: &Value, id: &str, config: &Value) -> Held {
    match node["edges"].as_array().and_then(|a| a.iter().find(|e| e["id"] == id)) {
        None => Held::Missing,
        // An agent from before fingerprints cannot say; do not push to it forever.
        Some(e) if e["rev"].is_null() => Held::Current,
        Some(e) if e["rev"] == rev_of(config).as_str() => Held::Current,
        Some(_) => Held::Old,
    }
}

/// What a node said to a definition it did not accept: fingerprint, reason, when.
/// Asking again every minute changes nothing, and the page has to say why.
static REFUSED: std::sync::Mutex<std::collections::BTreeMap<(String, Uuid), (String, String, std::time::Instant)>> = std::sync::Mutex::new(std::collections::BTreeMap::new());
/// What it was refused for may have gone by itself, such as a name that did not resolve.
const ASK_AGAIN: std::time::Duration = std::time::Duration::from_secs(600);

/// Remember, or forget, a node's verdict on a definition.
fn verdict(id: &str, sid: Uuid, config: &Value, refusal: Option<&ApiError>) {
    let Ok(mut r) = REFUSED.lock() else { return };
    match refusal {
        Some(e) if is_refusal(e) => {
            r.insert((id.to_string(), sid), (rev_of(config), why_of(e), std::time::Instant::now()));
        }
        // Not reached: that says nothing about the definition.
        Some(_) => {}
        None => {
            r.remove(&(id.to_string(), sid));
        }
    }
}

/// Why a node does not have this very definition, and whether to leave it alone for now.
fn refused(id: &str, sid: Uuid, config: &Value) -> Option<(String, bool)> {
    let r = REFUSED.lock().ok()?;
    let (rev, why, at) = r.get(&(id.to_string(), sid))?;
    (*rev == rev_of(config)).then(|| (why.clone(), at.elapsed() < ASK_AGAIN))
}

fn is_refusal(e: &ApiError) -> bool {
    // A conflict: something else on that node answers to one of the names.
    matches!(e.0, StatusCode::BAD_REQUEST | StatusCode::UNPROCESSABLE_ENTITY | StatusCode::CONFLICT)
}

fn why_of(e: &ApiError) -> String {
    e.1 .0.get("error").and_then(|m| m.as_str()).unwrap_or("未知错误").to_string()
}

/// Take a site off a node, or remember that it is still owed.
async fn withdraw(state: &AppState, id: &str, name: &str, sid: Uuid) -> bool {
    let gone = match state.agents.for_server(sid).await {
        Ok(a) => a.delete(&format!("/plus/edge/{id}")).await.is_ok(),
        Err(_) => false,
    };
    if !gone {
        let owed = sqlx::query("INSERT INTO plus_edge_withdraw (edge_id, server_id, name) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING").bind(id).bind(sid).bind(name).execute(&state.db).await;
        if let Err(e) = owed {
            tracing::error!("plus: could not remember to take edge site {id} off {sid}: {e}");
        }
    }
    gone
}

/// Bring nodes that were away during a change up to date.
pub async fn reconcile(db: &sqlx::PgPool, agents: &crate::services::agent::AgentRegistry) {
    let rows: Vec<Row> = sqlx::query_as("SELECT id, name, kind, config, server_ids FROM plus_edge_sites").fetch_all(db).await.unwrap_or_default();
    // A node that has been removed from the panel can no longer be asked for anything.
    let _ = sqlx::query("DELETE FROM plus_edge_withdraw w WHERE NOT EXISTS (SELECT 1 FROM servers s WHERE s.id = w.server_id)").execute(db).await;
    let owed: Vec<(String, Uuid, String)> = sqlx::query_as("SELECT edge_id, server_id, name FROM plus_edge_withdraw").fetch_all(db).await.unwrap_or_default();
    if rows.is_empty() && owed.is_empty() {
        return;
    }
    for m in agents.online_fleet().await {
        let mine: Vec<&Row> = rows.iter().filter(|r| r.server_ids.contains(&m.id)).collect();
        if !mine.is_empty() {
            let Ok(node) = m.agent.get("/plus/edge?brief=1").await else { continue };
            for r in mine.iter().filter(|r| held(&node, &r.id, &r.config) != Held::Current) {
                let _one = CHANGING.lock().await;
                // As it is now, not as it was when this pass began.
                let now: Option<(Value,)> = sqlx::query_as("SELECT config FROM plus_edge_sites WHERE id = $1 AND $2 = ANY(server_ids)").bind(&r.id).bind(m.id).fetch_optional(db).await.unwrap_or(None);
                let Some((config,)) = now else { continue };
                if refused(&r.id, m.id, &config).is_some_and(|(_, wait)| wait) {
                    continue;
                }
                let res = m.agent.put(&format!("/plus/edge/{}", r.id), stamped(&config)).await.map_err(|e| pass("Edge", e));
                verdict(&r.id, m.id, &config, res.as_ref().err());
                match res {
                    Ok(_) => tracing::info!("plus: edge site {} brought up to date on {}", r.name, m.name),
                    Err(e) => tracing::warn!("plus: edge site {} is out of date on {} and could not be pushed: {}", r.name, m.name, why_of(&e)),
                }
            }
        }
        for (id, _, name) in owed.iter().filter(|o| o.1 == m.id) {
            let _one = CHANGING.lock().await;
            let wanted: Option<(String,)> = sqlx::query_as("SELECT id FROM plus_edge_sites WHERE id = $1 AND $2 = ANY(server_ids)").bind(id).bind(m.id).fetch_optional(db).await.unwrap_or(None);
            if wanted.is_none() {
                if let Err(e) = m.agent.delete(&format!("/plus/edge/{id}")).await {
                    tracing::warn!("plus: edge site {name} is still on {} and could not be taken off: {e}", m.name);
                    continue;
                }
                tracing::info!("plus: edge site {name} taken off {}", m.name);
            }
            let _ = sqlx::query("DELETE FROM plus_edge_withdraw WHERE edge_id = $1 AND server_id = $2").bind(id).bind(m.id).execute(db).await;
        }
    }
}

type Addrs = std::collections::BTreeSet<std::net::IpAddr>;

fn addrs(v: &Value) -> Addrs {
    v.as_array().map(|a| a.iter().filter_map(|x| x.as_str()?.trim().parse().ok()).filter(usable).collect()).unwrap_or_default()
}

/// As the agent sees it: it refuses anything else.
fn usable(ip: &std::net::IpAddr) -> bool {
    !(ip.is_loopback() || ip.is_unspecified() || ip.is_multicast())
}

/// The addresses a node should take visitors' addresses from. `edges` holds, for
/// every node with edge sites on it, the address the panel knows and what the
/// node said (`None` when it did not answer). While one is silent nothing is
/// taken back: it may well be serving, only the panel cannot see it.
fn to_trust(edges: &[(Option<String>, Option<Value>)], now: &Addrs) -> Addrs {
    let mut want = Addrs::new();
    for (ip, said) in edges {
        want.extend(ip.as_deref().and_then(|i| i.trim().parse().ok()).filter(usable));
        match said {
            Some(v) => want.extend(addrs(&v["sources"])),
            None => want.extend(now),
        }
    }
    want
}

/// Tell every node which addresses its owner's edge nodes send from, so that the
/// sites behind them see the visitor and not the edge.
pub async fn share_addresses(db: &sqlx::PgPool, agents: &crate::services::agent::AgentRegistry) {
    use std::collections::{HashMap, HashSet};
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::time::{Duration, Instant};
    // Nothing to give and nothing to take back: leave the nodes in peace.
    static IDLE: AtomicBool = AtomicBool::new(false);
    // What a node refused, and when: its own nginx configuration decides about
    // this already, and asking every minute will not change that.
    static REFUSED: std::sync::Mutex<Option<HashMap<Uuid, (Addrs, Instant)>>> = std::sync::Mutex::new(None);

    let Ok(sites) = sqlx::query_as::<_, (Uuid, Vec<Uuid>)>("SELECT user_id, server_ids FROM plus_edge_sites").fetch_all(db).await else { return };
    if sites.is_empty() && IDLE.load(Ordering::Relaxed) {
        return;
    }
    let Ok(servers) = sqlx::query_as::<_, (Uuid, Uuid, Option<String>)>("SELECT id, user_id, ip_address FROM servers").fetch_all(db).await else { return };
    let mut said: HashMap<Uuid, Value> = HashMap::new();
    let online = agents.online_fleet().await;
    for m in &online {
        if let Ok(v) = m.agent.get("/plus/realip").await {
            said.insert(m.id, v);
        }
    }
    let mut settled = servers.iter().all(|s| said.contains_key(&s.0));
    for m in &online {
        let Some(mine) = said.get(&m.id) else { continue };
        let edge_ids: HashSet<Uuid> = sites.iter().filter(|s| s.0 == m.user_id).flat_map(|s| s.1.iter().copied()).collect();
        let edges: Vec<(Option<String>, Option<Value>)> = servers.iter().filter(|s| s.1 == m.user_id && edge_ids.contains(&s.0)).map(|s| (s.2.clone(), said.get(&s.0).cloned())).collect();
        let now = addrs(&mine["trusted"]);
        let want = to_trust(&edges, &now);
        if want == now {
            continue;
        }
        settled = false;
        let refused = REFUSED.lock().ok().and_then(|r| r.as_ref()?.get(&m.id).cloned());
        if refused.is_some_and(|(w, at)| w == want && at.elapsed() < Duration::from_secs(3600)) {
            continue;
        }
        match m.agent.put("/plus/realip", json!({ "trusted": want })).await {
            Ok(_) => tracing::info!("plus: {} takes visitors' addresses from {} edge node address(es)", m.name, want.len()),
            Err(e) => {
                tracing::warn!("plus: {} does not take visitors' addresses from the edge nodes: {e}", m.name);
                if let Ok(mut r) = REFUSED.lock() {
                    r.get_or_insert_with(HashMap::new).insert(m.id, (want, Instant::now()));
                }
            }
        }
    }
    IDLE.store(sites.is_empty() && settled, Ordering::Relaxed);
}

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
    why_of(&e)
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
                        let error = match held(v, &r.id, &r.config) {
                            Held::Current => Value::Null,
                            _ if refused(&r.id, *sid, &r.config).is_some() => {
                                let (why, _) = refused(&r.id, *sid, &r.config).unwrap_or_default();
                                json!(format!("这个节点不接受当前配置，还没有生效（每 10 分钟再试一次，改好后保存会立即重试）：{why}"))
                            }
                            Held::Old => json!("节点上还是旧配置，面板会在一两分钟内自动重新下发"),
                            Held::Missing => json!("节点上没有这份配置，面板会在一两分钟内自动重新下发"),
                        };
                        json!({ "server_id": sid, "ok": error.is_null(), "error": error, "status": st })
                    }
                    Some(Err(e)) => json!({ "server_id": sid, "ok": false, "error": e }),
                    None => json!({ "server_id": sid, "ok": false, "error": "未知" }),
                })
                .collect();
            json!({ "id": r.id, "name": r.name, "kind": r.kind, "config": r.config, "server_ids": r.server_ids, "nodes": nodes })
        })
        .collect();
    let owed: Vec<(String, String)> = sqlx::query_as("SELECT w.name, s.name FROM plus_edge_withdraw w JOIN servers s ON s.id = w.server_id WHERE s.user_id = $1 ORDER BY w.created_at")
        .bind(claims.sub)
        .fetch_all(&state.db)
        .await
        .unwrap_or_default();
    let owed: Vec<Value> = owed.into_iter().map(|(name, node)| json!({ "name": name, "node": node })).collect();
    Ok(Json(json!({ "edges": out, "withdrawing": owed })))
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

    let _one = CHANGING.lock().await;
    // Push first: the first node's verdict on the definition decides whether it
    // is stored at all, so a definition nginx refuses never becomes a row.
    let mut results = Vec::new();
    let mut any_ok = false;
    for (i, sid) in body.server_ids.iter().enumerate() {
        let res = match state.agents.for_server(*sid).await {
            Ok(a) => a.put(&format!("/plus/edge/{id}"), stamped(&body.config)).await.map_err(|e| pass("Edge", e)),
            Err(e) => Err(err(StatusCode::BAD_GATEWAY, &format!("节点不可达：{e}"))),
        };
        verdict(id, *sid, &body.config, res.as_ref().err());
        match res {
            Ok(_) => {
                any_ok = true;
                results.push(json!({ "server_id": sid, "ok": true }));
            }
            Err(e) => {
                // A refusal of the definition itself is the same on every node.
                if i == 0 && !any_ok && is_refusal(&e) {
                    return Err(e);
                }
                results.push(json!({ "server_id": sid, "ok": false, "error": why(e) }));
            }
        }
    }
    if !any_ok {
        return Err(err(StatusCode::BAD_GATEWAY, &format!("没有任何节点下发成功：{}", results[0]["error"].as_str().unwrap_or(""))));
    }
    let mut left = Vec::new();
    for sid in previous.iter().filter(|s| !body.server_ids.contains(s)) {
        if !withdraw(state, id, &name, *sid).await {
            left.push(*sid);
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
    let _ = sqlx::query("DELETE FROM plus_edge_withdraw WHERE edge_id = $1 AND server_id = ANY($2)").bind(id).bind(&body.server_ids).execute(&state.db).await;
    audit(state, claims, None, "plus.edge.save", "edge", &name).await;
    Ok(Json(json!({ "ok": true, "id": id, "nodes": results, "unreachable": left })))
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
    let _one = CHANGING.lock().await;
    let mut left = Vec::new();
    for sid in &r.server_ids {
        if !withdraw(&state, &r.id, &r.name, *sid).await {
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_edge_nodes_are_trusted_and_a_silent_one_is_not_forgotten() {
        let now = addrs(&json!(["10.0.0.9", "203.0.113.1"]));
        let ip = |s: &str| s.parse::<std::net::IpAddr>().unwrap();
        let said = |s: &[&str]| Some(json!({ "sources": s, "trusted": [] }));
        let got = to_trust(&[(Some(" 203.0.113.1 ".into()), said(&["10.0.0.5"])), (None, said(&["127.0.0.1", "nonsense"]))], &now);
        assert_eq!(got, [ip("203.0.113.1"), ip("10.0.0.5")].into_iter().collect());
        let got = to_trust(&[(Some("203.0.113.1".into()), None), (Some("edge.example.com".into()), said(&["10.0.0.5"]))], &now);
        assert_eq!(got, [ip("203.0.113.1"), ip("10.0.0.5"), ip("10.0.0.9")].into_iter().collect());
        assert!(to_trust(&[], &now).is_empty(), "no edge nodes, nobody to trust");
    }

    #[test]
    fn a_refused_definition_is_left_alone_until_it_changes() {
        let (id, sid) = ("refused-test", Uuid::new_v4());
        let (a, b) = (json!({ "name": "a" }), json!({ "name": "b" }));
        verdict(id, sid, &a, Some(&err(StatusCode::BAD_GATEWAY, "节点不可达")));
        assert!(refused(id, sid, &a).is_none(), "not being reached is no refusal");
        verdict(id, sid, &a, Some(&err(StatusCode::UNPROCESSABLE_ENTITY, "host not found")));
        assert_eq!(refused(id, sid, &a), Some(("host not found".into(), true)));
        assert!(refused(id, sid, &b).is_none() && refused(id, Uuid::new_v4(), &a).is_none());
        verdict(id, sid, &a, None);
        assert!(refused(id, sid, &a).is_none());
    }

    #[test]
    fn a_node_that_missed_an_update_is_noticed() {
        let a = json!({ "name": "x", "backends": [{ "addr": "10.0.0.1:80", "weight": 1 }] });
        let b = json!({ "backends": [{ "weight": 1, "addr": "10.0.0.1:80" }], "name": "x", "rev": "old" });
        assert_eq!(rev_of(&a), rev_of(&b), "key order and the stamp itself do not count");
        let c = json!({ "name": "x", "backends": [{ "addr": "10.0.0.2:80", "weight": 1 }] });
        assert_ne!(rev_of(&a), rev_of(&c));

        let node = |rev: Value| json!({ "edges": [{ "id": "e1", "rev": rev }] });
        assert_eq!(held(&node(stamped(&a)["rev"].clone()), "e1", &b), Held::Current);
        assert_eq!(held(&node(stamped(&a)["rev"].clone()), "e1", &c), Held::Old);
        assert_eq!(held(&node(json!("")), "e1", &a), Held::Old);
        assert_eq!(held(&node(Value::Null), "e1", &a), Held::Current);
        assert_eq!(held(&node(Value::Null), "e2", &a), Held::Missing);
    }
}
