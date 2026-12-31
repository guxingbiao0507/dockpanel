//! The load of every node on one screen.
//!
//! Upstream shows one server at a time: to compare nodes one had to switch the
//! active server and read its dashboard, node after node. This asks every online
//! node at once (a few seconds at most) and falls back to what the node last
//! reported for one that does not answer in time. The CPU curve of the last hour
//! comes from the samples upstream already keeps (`metrics_history`).

use std::collections::HashMap;
use std::time::Duration;

use axum::{extract::State, routing::get, Json, Router};
use serde_json::{json, Value};
use sqlx::Row;
use uuid::Uuid;

use super::R;
use crate::auth::AdminUser;
use crate::error::internal_error;
use crate::AppState;

/// How long one node may take to answer before its last report is shown instead.
const ASK_SECS: u64 = 4;
/// The curve: the last hour in two-minute steps.
const SPARK_STEPS: usize = 30;
const SPARK_STEP_SECS: i64 = 120;

/// Interfaces that carry no traffic of the machine itself: loopback, and the
/// bridges and pairs Docker and libvirt make (their traffic is counted again on
/// the real interface).
fn is_own_interface(name: &str) -> bool {
    !(name == "lo" || ["veth", "docker", "br-", "virbr", "cni", "flannel", "cali", "kube"].iter().any(|p| name.starts_with(p)))
}

/// Bytes per second in and out, summed over the machine's own interfaces.
fn traffic(interfaces: &Value) -> (u64, u64) {
    let mut sum = (0u64, 0u64);
    for i in interfaces.as_array().map(Vec::as_slice).unwrap_or(&[]) {
        if is_own_interface(i["name"].as_str().unwrap_or("lo")) {
            sum.0 += i["rx_rate"].as_u64().unwrap_or(0);
            sum.1 += i["tx_rate"].as_u64().unwrap_or(0);
        }
    }
    sum
}

/// Place samples `(step, value)` on the curve; a step without a sample stays empty.
fn spark(now_step: i64, samples: &[(i64, f64)]) -> Vec<Option<f64>> {
    let mut out = vec![None; SPARK_STEPS];
    for (step, v) in samples {
        let back = now_step - step;
        if (0..SPARK_STEPS as i64).contains(&back) {
            out[SPARK_STEPS - 1 - back as usize] = Some((v * 10.0).round() / 10.0);
        }
    }
    out
}

async fn load(State(state): State<AppState>, AdminUser(_claims): AdminUser) -> R {
    let rows = sqlx::query(
        "SELECT id, name, is_local, status, ip_address, agent_version, cpu_cores::int8 AS cores, ram_mb::int8 AS ram_mb, disk_gb::float8 AS disk_gb, \
         cpu_usage::float8 AS cpu, mem_used_mb::int8 AS mem_used, mem_usage_pct::float8 AS mem_pct, disk_used_gb::float8 AS disk_used, \
         disk_usage_pct::float8 AS disk_pct, uptime_secs::int8 AS uptime, last_seen_at \
         FROM servers ORDER BY is_local DESC, name",
    )
    .fetch_all(&state.db)
    .await
    .map_err(|e| internal_error("fleet load", e))?;

    let now_step = chrono::Utc::now().timestamp() / SPARK_STEP_SECS;
    let history: Vec<(Uuid, i64, f64)> = sqlx::query_as(
        "SELECT server_id, (EXTRACT(EPOCH FROM created_at)::int8 / $1) AS step, AVG(cpu_pct)::float8 FROM metrics_history \
         WHERE server_id IS NOT NULL AND created_at > NOW() - make_interval(secs => $2) GROUP BY 1, 2",
    )
    .bind(SPARK_STEP_SECS)
    .bind((SPARK_STEP_SECS * SPARK_STEPS as i64) as f64)
    .fetch_all(&state.db)
    .await
    .unwrap_or_default();
    let mut curves: HashMap<Uuid, Vec<(i64, f64)>> = HashMap::new();
    for (id, step, v) in history {
        curves.entry(id).or_default().push((step, v));
    }

    let asked = futures::future::join_all(rows.iter().map(|r| {
        let (id, online): (Uuid, bool) = (r.get("id"), r.get::<String, _>("status") == "online");
        let agents = state.agents.clone();
        async move {
            if !online {
                return None;
            }
            let agent = agents.for_server(id).await.ok()?;
            let both = async { tokio::join!(agent.get("/system/info"), agent.get("/system/network")) };
            let (info, net) = tokio::time::timeout(Duration::from_secs(ASK_SECS), both).await.ok()?;
            Some((info.ok()?, net.unwrap_or(Value::Null)))
        }
    }))
    .await;

    let servers: Vec<Value> = rows
        .iter()
        .zip(asked)
        .map(|(r, live)| {
            let id: Uuid = r.get("id");
            let mut s = json!({
                "id": id,
                "name": r.get::<String, _>("name"),
                "is_local": r.get::<bool, _>("is_local"),
                "status": r.get::<String, _>("status"),
                "ip_address": r.get::<Option<String>, _>("ip_address"),
                "agent_version": r.get::<Option<String>, _>("agent_version"),
                "last_seen_at": r.get::<Option<chrono::DateTime<chrono::Utc>>, _>("last_seen_at"),
                "cpu_cores": r.get::<Option<i64>, _>("cores"),
                "cpu_pct": r.get::<Option<f64>, _>("cpu"),
                "mem_pct": r.get::<Option<f64>, _>("mem_pct"),
                "mem_used_mb": r.get::<Option<i64>, _>("mem_used"),
                "mem_total_mb": r.get::<Option<i64>, _>("ram_mb"),
                "disk_pct": r.get::<Option<f64>, _>("disk_pct"),
                "disk_used_gb": r.get::<Option<f64>, _>("disk_used"),
                "disk_total_gb": r.get::<Option<f64>, _>("disk_gb"),
                "uptime_secs": r.get::<Option<i64>, _>("uptime"),
                "live": false,
                "spark": spark(now_step, curves.get(&id).map(Vec::as_slice).unwrap_or(&[])),
            });
            if let Some((info, net)) = live {
                let (rx, tx) = traffic(&net);
                for (to, from) in [
                    ("cpu_cores", "cpu_count"), ("cpu_pct", "cpu_usage"), ("mem_pct", "mem_usage_pct"), ("mem_used_mb", "mem_used_mb"), ("mem_total_mb", "mem_total_mb"),
                    ("disk_pct", "disk_usage_pct"), ("disk_used_gb", "disk_used_gb"), ("disk_total_gb", "disk_total_gb"), ("uptime_secs", "uptime_secs"),
                    ("load1", "load_avg_1"), ("load5", "load_avg_5"), ("load15", "load_avg_15"), ("hostname", "hostname"), ("os", "os"),
                ] {
                    if !info[from].is_null() {
                        s[to] = info[from].clone();
                    }
                }
                s["live"] = json!(true);
                s["rx_rate"] = json!(rx);
                s["tx_rate"] = json!(tx);
            }
            s
        })
        .collect();

    Ok(Json(json!({ "servers": servers, "spark_step_secs": SPARK_STEP_SECS })))
}

pub fn router() -> Router<AppState> {
    Router::new().route("/api/plus/fleet/load", get(load))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn traffic_leaves_out_loopback_and_container_bridges() {
        let v = json!([
            { "name": "lo", "rx_rate": 900, "tx_rate": 900 },
            { "name": "eth0", "rx_rate": 100, "tx_rate": 20 },
            { "name": "docker0", "rx_rate": 50, "tx_rate": 50 },
            { "name": "veth12ab", "rx_rate": 50, "tx_rate": 50 },
            { "name": "br-0f3c", "rx_rate": 7, "tx_rate": 7 },
            { "name": "ens5", "rx_rate": 1, "tx_rate": 2 },
        ]);
        assert_eq!(traffic(&v), (101, 22));
        assert_eq!(traffic(&Value::Null), (0, 0));
    }

    #[test]
    fn the_curve_ends_now_and_keeps_gaps_empty() {
        let c = spark(1000, &[(1000, 12.34), (999, 50.0), (971, 7.0), (970, 99.0), (1001, 99.0)]);
        assert_eq!(c.len(), SPARK_STEPS);
        assert_eq!(c[SPARK_STEPS - 1], Some(12.3));
        assert_eq!(c[SPARK_STEPS - 2], Some(50.0));
        assert_eq!(c[0], Some(7.0));
        assert_eq!(c.iter().filter(|v| v.is_some()).count(), 3);
    }
}
