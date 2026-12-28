//! The Nginx firewall and the website traffic reports: the agent does the work,
//! this passes requests on and records who changed what.

use std::collections::BTreeMap;

use axum::{
    extract::{Path, Query, State},
    http::StatusCode,
    routing::{get, post, put},
    Json, Router,
};
use serde_json::Value;

use super::{audit, pass, R};
use crate::auth::{AdminUser, ServerScope};
use crate::error::{err, ApiError};
use crate::AppState;

type Q = Query<BTreeMap<String, String>>;

/// The query again, with only the names the agent knows and everything escaped.
fn query(path: &str, q: &BTreeMap<String, String>, known: &[&str]) -> String {
    let args: Vec<String> = q.iter().filter(|(k, v)| known.contains(&k.as_str()) && !v.is_empty()).map(|(k, v)| format!("{k}={}", urlencoding::encode(v))).collect();
    if args.is_empty() { path.to_string() } else { format!("{path}?{}", args.join("&")) }
}

fn domain(s: &str) -> Result<&str, ApiError> {
    if !s.is_empty() && s.len() <= 253 && s.chars().all(|c| c.is_ascii_alphanumeric() || c == '.' || c == '-') && !s.contains("..") {
        Ok(s)
    } else {
        Err(err(StatusCode::BAD_REQUEST, "域名不合法"))
    }
}

async fn waf_show(AdminUser(_): AdminUser, ServerScope(_, agent): ServerScope) -> R {
    agent.get("/plus/waf").await.map(Json).map_err(|e| pass("Firewall", e))
}

async fn waf_store(State(state): State<AppState>, AdminUser(claims): AdminUser, ServerScope(on, agent): ServerScope, Json(body): Json<Value>) -> R {
    let out = agent.put("/plus/waf", body).await.map_err(|e| pass("Firewall", e))?;
    audit(&state, &claims, Some(on), "plus.waf.update", "waf", "global").await;
    Ok(Json(out))
}

async fn waf_ban(State(state): State<AppState>, AdminUser(claims): AdminUser, ServerScope(on, agent): ServerScope, Path(action): Path<String>, Json(body): Json<Value>) -> R {
    if action != "ban" && action != "unban" {
        return Err(err(StatusCode::NOT_FOUND, "没有这个操作"));
    }
    let ip = body.get("ip").and_then(Value::as_str).unwrap_or("").chars().take(64).collect::<String>();
    let out = agent.post(&format!("/plus/waf/{action}"), Some(body)).await.map_err(|e| pass("Firewall", e))?;
    audit(&state, &claims, Some(on), &format!("plus.waf.{action}"), "ip", &ip).await;
    Ok(Json(out))
}

async fn waf_site(State(state): State<AppState>, AdminUser(claims): AdminUser, ServerScope(on, agent): ServerScope, Path(name): Path<String>, Json(body): Json<Value>) -> R {
    let name = domain(&name)?;
    let out = agent.put(&format!("/plus/waf/site/{name}"), body).await.map_err(|e| pass("Firewall", e))?;
    audit(&state, &claims, Some(on), "plus.waf.site", "site", name).await;
    Ok(Json(out))
}

async fn waf_log(AdminUser(_): AdminUser, ServerScope(_, agent): ServerScope, Query(q): Q) -> R {
    agent.get(&query("/plus/waf/log", &q, &["domain", "reason", "q", "limit"])).await.map(Json).map_err(|e| pass("Firewall log", e))
}

async fn waf_report(AdminUser(_): AdminUser, ServerScope(_, agent): ServerScope, Query(q): Q) -> R {
    agent.get(&query("/plus/waf/report", &q, &["from", "to", "days", "back"])).await.map(Json).map_err(|e| pass("Firewall report", e))
}

async fn overview(AdminUser(_): AdminUser, ServerScope(_, agent): ServerScope, Query(q): Q) -> R {
    agent.get(&query("/plus/monitor", &q, &["from", "to", "days", "back"])).await.map(Json).map_err(|e| pass("Traffic report", e))
}

async fn site(AdminUser(_): AdminUser, ServerScope(_, agent): ServerScope, Path(name): Path<String>, Query(q): Q) -> R {
    let path = format!("/plus/monitor/site/{}", domain(&name)?);
    agent.get(&query(&path, &q, &["from", "to", "days", "back"])).await.map(Json).map_err(|e| pass("Traffic report", e))
}

async fn site_log(AdminUser(_): AdminUser, ServerScope(_, agent): ServerScope, Path(name): Path<String>, Query(q): Q) -> R {
    let path = format!("/plus/monitor/site/{}/log", domain(&name)?);
    agent.get(&query(&path, &q, &["kind", "q", "limit"])).await.map(Json).map_err(|e| pass("Site log", e))
}

async fn settings(State(state): State<AppState>, AdminUser(claims): AdminUser, ServerScope(on, agent): ServerScope, Json(body): Json<Value>) -> R {
    let out = agent.put("/plus/monitor/settings", body).await.map_err(|e| pass("Traffic report", e))?;
    audit(&state, &claims, Some(on), "plus.monitor.settings", "monitor", "settings").await;
    Ok(Json(out))
}

async fn geo(AdminUser(_): AdminUser, ServerScope(_, agent): ServerScope) -> R {
    agent.get("/plus/geo").await.map(Json).map_err(|e| pass("IP regions", e))
}

async fn geo_lookup(AdminUser(_): AdminUser, ServerScope(_, agent): ServerScope, Query(q): Q) -> R {
    agent.get(&query("/plus/geo/lookup", &q, &["ip"])).await.map(Json).map_err(|e| pass("IP regions", e))
}

async fn geo_download(State(state): State<AppState>, AdminUser(claims): AdminUser, ServerScope(on, agent): ServerScope) -> R {
    let out = agent.post("/plus/geo/download", None).await.map_err(|e| pass("IP regions", e))?;
    audit(&state, &claims, Some(on), "plus.geo.download", "geo", "ip2region").await;
    Ok(Json(out))
}

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/plus/geo", get(geo))
        .route("/api/plus/geo/lookup", get(geo_lookup))
        .route("/api/plus/geo/download", post(geo_download))
        .route("/api/plus/waf", get(waf_show).put(waf_store))
        .route("/api/plus/waf/log", get(waf_log))
        .route("/api/plus/waf/report", get(waf_report))
        .route("/api/plus/waf/site/{domain}", put(waf_site))
        .route("/api/plus/waf/ip/{action}", post(waf_ban))
        .route("/api/plus/monitor", get(overview))
        .route("/api/plus/monitor/settings", put(settings))
        .route("/api/plus/monitor/site/{domain}", get(site))
        .route("/api/plus/monitor/site/{domain}/log", get(site_log))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_known_arguments_reach_the_agent_and_escaped() {
        let q = BTreeMap::from([("q".to_string(), "a&limit=9 b".to_string()), ("evil".into(), "1".into()), ("limit".into(), "5".into()), ("kind".into(), String::new())]);
        assert_eq!(query("/x", &q, &["kind", "q", "limit"]), "/x?limit=5&q=a%26limit%3D9%20b");
        assert_eq!(query("/x", &q, &[]), "/x");
        assert!(domain("a.example.com").is_ok());
        for bad in ["", "../etc", "a/b", "a?b", "a..b"] {
            assert!(domain(bad).is_err(), "{bad}");
        }
    }
}
