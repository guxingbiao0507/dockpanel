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

/// The fullest filesystem of a node's answer to `/plus/disks`.
fn fullest(disks: &Value) -> Option<(String, f64)> {
    disks.as_array()?.iter().filter_map(|d| Some((d["mount"].as_str()?.to_string(), d["pct"].as_f64()?))).max_by(|a, b| a.1.total_cmp(&b.1).then(b.0.len().cmp(&a.0.len())))
}

const DISK_ALERT: &str = "disk_mount";
/// A data disk this full raises an alert, unless the admin set another line; it
/// is over once it is `DISK_GAP` points below.
const DISK_FULL: i64 = 90;
const DISK_GAP: f64 = 5.0;
const DISK_FULL_KEY: &str = "plus_disk_full_pct";

async fn disk_line(db: &sqlx::PgPool) -> i64 {
    let row: Option<(String,)> = sqlx::query_as("SELECT value FROM settings WHERE key = $1").bind(DISK_FULL_KEY).fetch_optional(db).await.unwrap_or(None);
    row.and_then(|r| r.0.parse::<i64>().ok()).filter(|v| (50..=99).contains(v)).unwrap_or(DISK_FULL)
}

async fn settings_get(State(state): State<AppState>, AdminUser(_claims): AdminUser) -> R {
    Ok(Json(json!({ "disk_full_pct": disk_line(&state.db).await })))
}

#[derive(serde::Deserialize)]
struct SettingsBody {
    disk_full_pct: i64,
}

async fn settings_put(State(state): State<AppState>, AdminUser(claims): AdminUser, Json(body): Json<SettingsBody>) -> R {
    if !(50..=99).contains(&body.disk_full_pct) {
        return Err(crate::error::err(axum::http::StatusCode::BAD_REQUEST, "告警线应在 50 到 99 之间"));
    }
    sqlx::query("INSERT INTO settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value").bind(DISK_FULL_KEY).bind(body.disk_full_pct.to_string()).execute(&state.db).await.map_err(|e| internal_error("fleet settings", e))?;
    super::audit(&state, &claims, None, "plus.fleet.settings", "fleet", &format!("数据盘告警线 {}%", body.disk_full_pct)).await;
    Ok(Json(json!({ "disk_full_pct": body.disk_full_pct })))
}

/// Which mounts to raise an alert for and which open ones to close, from a
/// node's disks and the mounts that have an alert open. `/` is upstream's own
/// alert and is left to it.
fn disk_verdicts(disks: &Value, open: &[String], full: f64) -> (Vec<(String, f64)>, Vec<String>) {
    let now: Vec<(String, f64)> = disks.as_array().map(Vec::as_slice).unwrap_or(&[]).iter().filter_map(|d| Some((d["mount"].as_str()?.to_string(), d["pct"].as_f64()?))).filter(|(m, _)| m != "/").collect();
    let raise = now.iter().filter(|(m, p)| *p >= full && !open.contains(m)).cloned().collect();
    let close = open.iter().filter(|m| now.iter().find(|(n, _)| n == *m).is_none_or(|(_, p)| *p < full - DISK_GAP)).cloned().collect();
    (raise, close)
}

/// Upstream's disk alert looks at `/` only. This is the same alert for every
/// other filesystem of every online node.
pub async fn watch_disks(db: &sqlx::PgPool, agents: &crate::services::agent::AgentRegistry) {
    use crate::services::notifications::{fire_alert, resolve_alert};
    let full = disk_line(db).await as f64;
    let clear = full - DISK_GAP;
    for m in agents.online_fleet().await {
        let Ok(Ok(answer)) = tokio::time::timeout(Duration::from_secs(15), m.agent.get("/plus/disks")).await else {
            continue;
        };
        let open: Vec<(String,)> = sqlx::query_as("SELECT DISTINCT state_key FROM alerts WHERE server_id = $1 AND alert_type = $2 AND status <> 'resolved'").bind(m.id).bind(DISK_ALERT).fetch_all(db).await.unwrap_or_default();
        let open: Vec<String> = open.into_iter().map(|o| o.0).collect();
        let (raise, close) = disk_verdicts(&answer["disks"], &open, full);
        for (mount, pct) in raise {
            fire_alert(db, m.user_id, Some(m.id), None, DISK_ALERT, &mount, "warning", &format!("磁盘快满了：{} 的 {mount} 已用 {pct:.0}%", m.name), &format!("节点 {} 上挂载在 {mount} 的磁盘已用 {pct:.1}%（达到 {full:.0}% 就提醒）。清理或扩容；用到 {clear:.0}% 以下后这条告警自动结束。", m.name)).await;
        }
        for mount in close {
            resolve_alert(db, m.user_id, Some(m.id), None, DISK_ALERT, &mount, &format!("磁盘空间恢复：{} 的 {mount}", m.name), "这块磁盘的用量已经降到提醒线以下，或者已经卸载。").await;
            let _ = sqlx::query("UPDATE alerts SET status = 'resolved', resolved_at = NOW() WHERE server_id = $1 AND alert_type = $2 AND state_key = $3 AND status <> 'resolved'").bind(m.id).bind(DISK_ALERT).bind(&mount).execute(db).await;
        }
    }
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
            let all = async { tokio::join!(agent.get("/system/info"), agent.get("/system/network"), agent.get("/plus/disks")) };
            let (info, net, disks) = tokio::time::timeout(Duration::from_secs(ASK_SECS), all).await.ok()?;
            Some((info.ok()?, net.unwrap_or(Value::Null), disks.unwrap_or(Value::Null)))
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
            if let Some((info, net, disks)) = live {
                // Every filesystem of the node; the fullest one is what matters on a list.
                if let Some((mount, pct)) = fullest(&disks["disks"]) {
                    s["disks"] = disks["disks"].clone();
                    s["disk_worst"] = json!({ "mount": mount, "pct": pct });
                }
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
    Router::new().route("/api/plus/fleet/load", get(load)).route("/api/plus/fleet/settings", get(settings_get).put(settings_put))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_full_data_disk_raises_one_alert_and_closes_it_once_there_is_room() {
        let disks = json!([{ "mount": "/", "pct": 97.0 }, { "mount": "/data", "pct": 93.5 }, { "mount": "/mnt/nas", "pct": 40.0 }]);
        assert_eq!(fullest(&disks), Some(("/".to_string(), 97.0)));
        // Equally full: the root is the one named.
        assert_eq!(fullest(&json!([{ "mount": "/", "pct": 50.0 }, { "mount": "/srv/data", "pct": 50.0 }])), Some(("/".to_string(), 50.0)));
        // `/` is upstream's alert; `/data` is ours, once.
        assert_eq!(disk_verdicts(&disks, &[], 90.0), (vec![("/data".to_string(), 93.5)], vec![]));
        assert_eq!(disk_verdicts(&disks, &["/data".to_string()], 90.0), (vec![], vec![]));
        // Between the two lines an open alert stays open; below, or unmounted, it closes.
        let later = json!([{ "mount": "/data", "pct": 87.0 }]);
        assert_eq!(disk_verdicts(&later, &["/data".to_string(), "/old".to_string()], 90.0), (vec![], vec!["/old".to_string()]));
        // A line the admin moved up: 93.5% is no longer over it.
        assert_eq!(disk_verdicts(&disks, &[], 95.0), (vec![], vec![]));
        let freed = json!([{ "mount": "/data", "pct": 60.0 }]);
        assert_eq!(disk_verdicts(&freed, &["/data".to_string()], 90.0), (vec![], vec!["/data".to_string()]));
    }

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
