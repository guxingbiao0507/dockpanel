//! Tell someone when a Plus scheduled task or an off-site backup fails. Both run
//! on the nodes on their own, so without this a failure showed up only when
//! somebody opened the page.

use serde_json::Value;
use sqlx::PgPool;
use uuid::Uuid;

use crate::services::agent::{AgentRegistry, FleetMember};
use crate::services::notifications::{fire_alert, resolve_alert};

/// Up to where each node's task results have been read.
pub const DDL: &str = "CREATE TABLE IF NOT EXISTS plus_watch (
    server_id UUID PRIMARY KEY,
    cron_since BIGINT NOT NULL
)";

/// A task that fails every minute is one piece of news, not sixty.
const QUIET_HOURS: i32 = 12;

/// Raise an alert unless this very one is already open. One that was resolved in
/// between does not count: failing again after a recovery is news.
async fn fire(db: &PgPool, m: &FleetMember, kind: &str, key: &str, title: &str, message: &str) {
    let open: Option<(i32,)> = sqlx::query_as("SELECT 1 FROM alerts WHERE server_id = $1 AND alert_type = $2 AND state_key = $3 AND status <> 'resolved' AND created_at > NOW() - make_interval(hours => $4) LIMIT 1")
        .bind(m.id)
        .bind(kind)
        .bind(key)
        .bind(QUIET_HOURS)
        .fetch_optional(db)
        .await
        .unwrap_or(None);
    if open.is_none() {
        fire_alert(db, m.user_id, Some(m.id), None, kind, key, "warning", title, message).await;
    }
}

/// Close the alert of something that is not there any more, or switched off: it
/// will never succeed again, and an open alert is raised once more every half hour.
pub async fn close(db: &PgPool, user_id: Uuid, server_id: Uuid, kind: &str, key: &str, what: &str) {
    resolve_alert(db, user_id, Some(server_id), None, kind, key, &format!("{what}已删除或停用，告警关闭"), "对应的任务已经删除或停用，不会再运行，告警随之关闭。").await;
    // One that somebody acknowledged is not `firing`, and just as over.
    let _ = sqlx::query("UPDATE alerts SET status = 'resolved', resolved_at = NOW() WHERE server_id = $1 AND alert_type = $2 AND state_key = $3 AND status <> 'resolved'").bind(server_id).bind(kind).bind(key).execute(db).await;
}

/// The keys an answer of a node accounts for: what exists and is switched on.
/// `None` when it is no such answer.
fn alive(v: &Value, list: &str, prefix: &str) -> Option<Vec<String>> {
    let items = v[list].as_array()?;
    Some(items.iter().map(|x| if x["job"].is_object() { &x["job"] } else { x }).filter(|x| x["enabled"] != false).filter_map(|x| Some(format!("{prefix}{}", x["id"].as_str()?))).collect())
}

/// Close what is still open about tasks and destinations that are gone.
async fn tidy(db: &PgPool, m: &FleetMember) {
    for (kind, prefix, path, list, what) in [("cron_failure", "plus:", "/plus/cron", "jobs", "计划任务"), ("backup_failure", "offsite:", "/plus/offsite", "destinations", "异地备份")] {
        let open: Vec<(String,)> = sqlx::query_as("SELECT DISTINCT state_key FROM alerts WHERE server_id = $1 AND alert_type = $2 AND starts_with(state_key, $3) AND status <> 'resolved'")
            .bind(m.id)
            .bind(kind)
            .bind(prefix)
            .fetch_all(db)
            .await
            .unwrap_or_default();
        if open.is_empty() {
            continue;
        }
        let Some(there) = m.agent.get(path).await.ok().and_then(|v| alive(&v, list, prefix)) else { continue };
        for (key,) in open.iter().filter(|k| !there.contains(&k.0)) {
            close(db, m.user_id, m.id, kind, key, what).await;
        }
    }
}

/// The newest result of each task, in the order they finished.
fn latest(results: &[Value]) -> Vec<&Value> {
    let mut out: Vec<&Value> = Vec::new();
    for r in results {
        out.retain(|o| o["result"]["id"] != r["result"]["id"]);
        out.push(r);
    }
    out
}

fn describe(r: &Value) -> String {
    let what = match r["result"]["status"].as_str() {
        Some("timeout") => "运行超时，已被终止".to_string(),
        _ => format!("退出码 {}", r["result"]["exit_code"]),
    };
    let tail: Vec<&str> = r["result"]["tail"].as_str().unwrap_or("").trim().lines().collect();
    let tail = tail[tail.len().saturating_sub(5)..].join("\n");
    if tail.is_empty() { what } else { format!("{what}。最后的输出：\n{}", tail.chars().take(600).collect::<String>()) }
}

async fn cron(db: &PgPool, m: &FleetMember) {
    let seen: Option<(i64,)> = sqlx::query_as("SELECT cron_since FROM plus_watch WHERE server_id = $1").bind(m.id).fetch_optional(db).await.unwrap_or(None);
    let Ok(v) = m.agent.get(&format!("/plus/cron/results?since={}", seen.map(|s| s.0).unwrap_or(i64::MAX))).await else { return };
    let results = v["results"].as_array().cloned().unwrap_or_default();
    // The first look at a node only marks the place: old failures are not news.
    let upto = results.last().and_then(|r| r["result"]["end_ms"].as_i64()).or(if seen.is_none() { v["now"].as_i64() } else { None });
    for r in latest(&results) {
        let name = r["name"].as_str().unwrap_or("");
        let key = format!("plus:{}", r["result"]["id"].as_str().unwrap_or(""));
        if r["result"]["status"] == "ok" {
            resolve_alert(db, m.user_id, Some(m.id), None, "cron_failure", &key, &format!("计划任务已恢复：{name}"), &format!("{} 上的计划任务「{name}」已重新执行成功。", m.name)).await;
        } else {
            fire(db, m, "cron_failure", &key, &format!("计划任务失败：{name}"), &format!("{} 上的计划任务「{name}」执行失败：{}", m.name, describe(r))).await;
        }
    }
    if let Some(at) = upto {
        let saved = sqlx::query("INSERT INTO plus_watch (server_id, cron_since) VALUES ($1, $2) ON CONFLICT (server_id) DO UPDATE SET cron_since = $2").bind(m.id).bind(at).execute(db).await;
        if let Err(e) = saved {
            tracing::error!("plus: could not remember the task results of {}: {e}", m.name);
        }
    }
}

async fn offsite(db: &PgPool, m: &FleetMember) {
    let Ok(v) = m.agent.get("/plus/offsite").await else { return };
    for d in v["destinations"].as_array().into_iter().flatten() {
        // While one is running, its state is still that of the round before.
        if d["enabled"] != true || d["state"]["last_run"].as_i64().unwrap_or(0) == 0 || !d["state"]["running"].is_null() {
            continue;
        }
        let name = d["name"].as_str().unwrap_or("");
        let key = format!("offsite:{}", d["id"].as_str().unwrap_or(""));
        let error = d["state"]["last_error"].as_str().unwrap_or("");
        if error.is_empty() {
            resolve_alert(db, m.user_id, Some(m.id), None, "backup_failure", &key, &format!("异地备份已恢复：{name}"), &format!("{} 的异地备份「{name}」已恢复正常。", m.name)).await;
        } else {
            fire(db, m, "backup_failure", &key, &format!("异地备份失败：{name}"), &format!("{} 的异地备份「{name}」没有全部完成：{}", m.name, error.chars().take(600).collect::<String>())).await;
        }
    }
}

pub async fn check(db: &PgPool, agents: &AgentRegistry) {
    for m in agents.online_fleet().await {
        cron(db, &m).await;
        offsite(db, &m).await;
        tidy(db, &m).await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn what_is_gone_or_off_is_told_from_an_answer_that_says_nothing() {
        let v = json!({ "jobs": [{ "job": { "id": "a", "enabled": true } }, { "job": { "id": "b", "enabled": false } }], "destinations": [{ "id": "d", "enabled": true }] });
        assert_eq!(alive(&v, "jobs", "plus:").unwrap(), ["plus:a"]);
        assert_eq!(alive(&v, "destinations", "offsite:").unwrap(), ["offsite:d"]);
        assert_eq!(alive(&json!({ "jobs": [] }), "jobs", "plus:").unwrap().len(), 0);
        assert!(alive(&json!({ "error": "x" }), "jobs", "plus:").is_none());
    }

    #[test]
    fn only_the_last_run_of_a_task_counts() {
        let r = |id: &str, status: &str| json!({ "name": id, "result": { "id": id, "status": status, "exit_code": 1, "tail": "a\nb\n" } });
        let all = [r("one", "fail"), r("two", "ok"), r("one", "ok"), r("two", "timeout")];
        let l = latest(&all);
        assert_eq!(l.iter().map(|x| (x["name"].as_str().unwrap(), x["result"]["status"].as_str().unwrap())).collect::<Vec<_>>(), [("one", "ok"), ("two", "timeout")]);
        assert_eq!(describe(&all[0]), "退出码 1。最后的输出：\na\nb");
        assert!(describe(&all[3]).starts_with("运行超时"));
    }
}
