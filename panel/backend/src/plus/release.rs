//! Releasing one application to several nodes.
//!
//! Upstream's Git deploy builds and runs one container on one server. An
//! application that runs on four web nodes behind a load balancer was four
//! deployments kept in step by hand. An application here is a name, the nodes it
//! runs on, and the steps that put a version on a node (pull, build, restart —
//! whatever the application needs, as a script). A release runs those steps on
//! the nodes: all at once, or one after another stopping at the first that
//! fails; on a few nodes first and on the rest once those look right; again on
//! the nodes that failed; and back to an earlier version when it was a mistake.
//!
//! The steps get `RELEASE_VERSION`, `RELEASE_APP`, `RELEASE_ENV`, `RELEASE_ID`,
//! `RELEASE_ROLLBACK` and `BATCH_NODE`. A repository can start a release by
//! calling the application's address on a push.

use axum::{
    extract::{Path, State},
    http::StatusCode,
    routing::{get, post, put},
    Json, Router,
};
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use uuid::Uuid;

use super::batch;
use super::R;
use crate::auth::{AdminUser, Claims};
use crate::error::{err, internal_error, ApiError};
use crate::services::agent::AgentRegistry;
use crate::AppState;

pub const DDL_APPS: &str = "CREATE TABLE IF NOT EXISTS plus_release_apps (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID,
    name TEXT NOT NULL UNIQUE,
    env TEXT NOT NULL DEFAULT '',
    servers JSONB NOT NULL DEFAULT '[]',
    script TEXT NOT NULL DEFAULT '',
    rollback_script TEXT NOT NULL DEFAULT '',
    mode TEXT NOT NULL DEFAULT 'serial',
    stop_on_fail BOOLEAN NOT NULL DEFAULT TRUE,
    timeout_secs INT NOT NULL DEFAULT 600,
    keep INT NOT NULL DEFAULT 30,
    hook_hash TEXT NOT NULL DEFAULT '',
    hook_hint TEXT NOT NULL DEFAULT '',
    hook_ref TEXT NOT NULL DEFAULT '',
    hook_review BOOLEAN NOT NULL DEFAULT FALSE,
    notify BOOLEAN NOT NULL DEFAULT TRUE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
)";

pub const DDL_RELEASES: &str = "CREATE TABLE IF NOT EXISTS plus_releases (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    app_id UUID NOT NULL REFERENCES plus_release_apps(id) ON DELETE CASCADE,
    kind TEXT NOT NULL DEFAULT 'publish',
    version TEXT NOT NULL,
    note TEXT NOT NULL DEFAULT '',
    source TEXT NOT NULL DEFAULT 'manual',
    by_email TEXT NOT NULL DEFAULT '',
    scope JSONB NOT NULL DEFAULT '[]',
    status TEXT NOT NULL DEFAULT 'running',
    reviewer TEXT NOT NULL DEFAULT '',
    reason TEXT NOT NULL DEFAULT '',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    finished_at TIMESTAMPTZ
)";

/// One release of an application at a time, whoever asks at the same moment.
/// Made after [`DDL_STALE`], so that nothing left "running" is in its way.
pub const DDL_ONE: &str = "CREATE UNIQUE INDEX IF NOT EXISTS plus_releases_one_running ON plus_releases (app_id) WHERE status = 'running'";

/// A release cut short by a restart of the panel says so.
pub const DDL_STALE: &str = "UPDATE plus_releases SET status = 'interrupted', finished_at = NOW() WHERE status = 'running'";

#[derive(Clone)]
struct App {
    id: Uuid,
    user_id: Option<Uuid>,
    name: String,
    env: String,
    servers: Vec<Uuid>,
    script: String,
    rollback_script: String,
    mode: String,
    stop_on_fail: bool,
    timeout_secs: i32,
    keep: i32,
    hook_ref: String,
    hook_review: bool,
    notify: bool,
}

fn ids(v: &Value) -> Vec<Uuid> {
    v.as_array().map(|a| a.iter().filter_map(|x| x.as_str().and_then(|s| s.parse().ok())).collect()).unwrap_or_default()
}

const APP_COLS: &str = "id, user_id, name, env, servers, script, rollback_script, mode, stop_on_fail, timeout_secs, keep, hook_ref, hook_review, notify";
type AppRow = (Uuid, Option<Uuid>, String, String, Value, String, String, String, bool, i32, i32, String, bool, bool);

fn app_of(r: AppRow) -> App {
    App { id: r.0, user_id: r.1, name: r.2, env: r.3, servers: ids(&r.4), script: r.5, rollback_script: r.6, mode: r.7, stop_on_fail: r.8, timeout_secs: r.9, keep: r.10, hook_ref: r.11, hook_review: r.12, notify: r.13 }
}

async fn app(db: &sqlx::PgPool, id: Uuid) -> Result<App, ApiError> {
    let row: Option<AppRow> = sqlx::query_as(&format!("SELECT {APP_COLS} FROM plus_release_apps WHERE id = $1")).bind(id).fetch_optional(db).await.map_err(|e| internal_error("release", e))?;
    row.map(app_of).ok_or_else(|| err(StatusCode::NOT_FOUND, "没有这个应用"))
}

/// A version is a tag, a branch, a commit or a build number: what a person would
/// type after `git checkout`, and nothing a shell would read as more than a word.
pub fn version_ok(v: &str) -> bool {
    !v.is_empty() && v.len() <= 100 && !v.starts_with('-') && v.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-' | '/' | '+' | '@' | ':'))
}

/// How a release stands once a run of it has ended: `ok` when every node of the
/// application has the version, `gray` when the nodes tried so far all have it
/// and others were left for later, `partial` when some of those tried failed,
/// `fail` when none took it.
pub fn settled(scope: &[Uuid], have: &[Uuid], last_run: &str) -> &'static str {
    if !scope.is_empty() && scope.iter().all(|s| have.contains(s)) {
        "ok"
    } else if last_run == "ok" {
        "gray"
    } else if last_run == "stopped" {
        "stopped"
    } else if have.is_empty() {
        "fail"
    } else {
        "partial"
    }
}

/// What a push says should be released, if anything: `Ok(None)` is a call that
/// is fine to get but releases nothing (a ping, a deleted branch, another branch).
pub fn from_push(body: &Value, only: &str) -> Result<Option<String>, String> {
    if let Some(v) = body["version"].as_str() {
        return if version_ok(v.trim()) { Ok(Some(v.trim().to_string())) } else { Err("version 里有不能用的字符".into()) };
    }
    let Some(git_ref) = body["ref"].as_str() else {
        // GitHub's ping, or a call with nothing in it.
        return if body.get("zen").is_some() || body.get("hook").is_some() { Ok(None) } else { Err("没有 version，也不是一次推送（没有 ref）".into()) };
    };
    let after = body["after"].as_str().or_else(|| body["checkout_sha"].as_str()).or_else(|| body["head_commit"]["id"].as_str()).unwrap_or("");
    if body["deleted"].as_bool() == Some(true) || (!after.is_empty() && after.chars().all(|c| c == '0')) {
        return Ok(None);
    }
    let (is_tag, name) = match (git_ref.strip_prefix("refs/tags/"), git_ref.strip_prefix("refs/heads/")) {
        (Some(t), _) => (true, t),
        (_, Some(b)) => (false, b),
        _ => (false, git_ref),
    };
    let only = only.trim();
    let wanted = match only {
        "" => true,
        "tag" | "tags" => is_tag,
        pattern => match pattern.strip_suffix('*') {
            Some(prefix) => name.starts_with(prefix),
            None => name == pattern && !is_tag,
        },
    };
    if !wanted {
        return Ok(None);
    }
    let version = if is_tag || after.len() < 7 { name.to_string() } else { after.chars().take(12).collect() };
    if version_ok(&version) { Ok(Some(version)) } else { Err("推送里的分支或标签名不能当版本用".into()) }
}

async fn have(db: &sqlx::PgPool, release: Uuid) -> Vec<Uuid> {
    let rows: Vec<(Uuid,)> = sqlx::query_as("SELECT DISTINCT x.server_id FROM plus_batch_results x JOIN plus_batch_runs r ON r.id = x.run_id WHERE r.release_id = $1 AND x.status = 'ok'").bind(release).fetch_all(db).await.unwrap_or_default();
    rows.into_iter().map(|r| r.0).collect()
}

fn word(status: &str, rollback: bool) -> &'static str {
    match (status, rollback) {
        ("ok", false) => "发布成功",
        ("ok", true) => "回滚成功",
        ("gray", _) => "灰度完成",
        ("stopped", false) => "发布已停止",
        ("stopped", true) => "回滚已停止",
        ("partial", _) => "部分节点失败",
        (_, false) => "发布失败",
        (_, true) => "回滚失败",
    }
}

const BUSY: &str = "这个应用正在发布，等它结束再操作";
const NO_NODES: &str = "这个应用的节点都已经从面板删除了，请先编辑应用，重新选节点";

/// The database's word that another release of the application is running already.
fn taken(e: &sqlx::Error) -> bool {
    matches!(e, sqlx::Error::Database(d) if d.is_unique_violation())
}

/// Makes `release`, as long as it still stands at `from`, the one that is
/// running. Two that try at the same moment: the index lets one through.
async fn claim(db: &sqlx::PgPool, release: Uuid, from: &str) -> Result<(), ApiError> {
    match sqlx::query("UPDATE plus_releases SET status = 'running', finished_at = NULL WHERE id = $1 AND status = $2").bind(release).bind(from).execute(db).await {
        Ok(r) if r.rows_affected() == 1 => Ok(()),
        Ok(_) => Err(err(StatusCode::CONFLICT, "这次发布刚刚被别人操作过，请刷新")),
        Err(e) if taken(&e) => Err(err(StatusCode::CONFLICT, BUSY)),
        Err(e) => Err(internal_error("release", e)),
    }
}

/// Undoes [`claim`] when the run could not be started.
async fn unclaim(db: &sqlx::PgPool, release: Uuid, back: &str) {
    let _ = sqlx::query("UPDATE plus_releases SET status = $2, finished_at = CASE WHEN $2 IN ('queued', 'pending_review') THEN NULL ELSE NOW() END WHERE id = $1 AND status = 'running'").bind(release).bind(back).execute(db).await;
}

/// Pushes that came while something else was running and are no longer wanted.
async fn drop_queued(db: &sqlx::PgPool, app: Uuid, why: &str) {
    let _ = sqlx::query("UPDATE plus_releases SET status = 'superseded', reason = $2, finished_at = NOW() WHERE app_id = $1 AND status = 'queued'").bind(app).bind(why).execute(db).await;
}

/// Starts the push that waited for the release before it, if there is one. Only
/// the last of several is released: the ones before it are in it already.
/// (Boxed: a release that ends starts the next, which ends in turn.)
fn next_queued(db: sqlx::PgPool, agents: AgentRegistry, app_id: Uuid) -> std::pin::Pin<Box<dyn std::future::Future<Output = ()> + Send>> {
    Box::pin(async move {
        let last: Option<(Uuid, String)> = sqlx::query_as("SELECT id, version FROM plus_releases WHERE app_id = $1 AND status = 'queued' ORDER BY created_at DESC LIMIT 1").bind(app_id).fetch_optional(&db).await.unwrap_or(None);
        let (Some((id, version)), Ok(a)) = (last, app(&db, app_id).await) else {
            return;
        };
        if claim(&db, id, "queued").await.is_err() {
            return;
        }
        drop_queued(&db, app_id, "后面又有新的推送，发的是更新的版本").await;
        let nodes = batch::nodes_left(&db, &a.servers).await.unwrap_or_default();
        if nodes.is_empty() {
            let _ = sqlx::query("UPDATE plus_releases SET status = 'fail', reason = $2, finished_at = NOW() WHERE id = $1").bind(id).bind(NO_NODES).execute(&db).await;
            return;
        }
        // Five batches running elsewhere: it goes back to waiting, and the next sweep tries again.
        if launch(&db, &agents, &a, id, &version, false, nodes, (None, "webhook")).await.is_err() {
            unclaim(&db, id, "queued").await;
        }
    })
}

/// Starts what waits: after a restart of the panel, or when too much was running.
pub async fn sweep_queued(db: &sqlx::PgPool, agents: &AgentRegistry) {
    let waiting: Vec<(Uuid,)> = sqlx::query_as("SELECT DISTINCT q.app_id FROM plus_releases q WHERE q.status = 'queued' AND NOT EXISTS (SELECT 1 FROM plus_releases r WHERE r.app_id = q.app_id AND r.status = 'running')").fetch_all(db).await.unwrap_or_default();
    for (app_id,) in waiting {
        next_queued(db.clone(), agents.clone(), app_id).await;
    }
}

/// Runs the application's steps for `release` (already claimed) on `nodes`, and settles the release when they end.
#[allow(clippy::too_many_arguments)]
async fn launch(db: &sqlx::PgPool, agents: &AgentRegistry, a: &App, release: Uuid, version: &str, rollback: bool, nodes: Vec<(Uuid, String)>, by: (Option<Uuid>, &str)) -> Result<Uuid, ApiError> {
    if batch::running(db).await >= 5 {
        return Err(err(StatusCode::TOO_MANY_REQUESTS, "已经有 5 个批量任务在执行，等它们结束再发"));
    }
    let script = if rollback && !a.rollback_script.trim().is_empty() { a.rollback_script.clone() } else { a.script.clone() };
    let env = vec![
        ("RELEASE_APP".to_string(), a.name.clone()),
        ("RELEASE_ENV".to_string(), a.env.clone()),
        ("RELEASE_VERSION".to_string(), version.to_string()),
        ("RELEASE_ID".to_string(), release.simple().to_string()),
        ("RELEASE_ROLLBACK".to_string(), if rollback { "1" } else { "0" }.to_string()),
    ];
    let spec = batch::Spec {
        kind: "command",
        title: format!("{} {} {version}", a.name, if rollback { "回滚到" } else { "发布" }),
        script,
        file_path: String::new(),
        file_size: 0,
        file_sha256: String::new(),
        serial: a.mode == "serial",
        stop_on_fail: a.stop_on_fail,
        timeout_secs: a.timeout_secs,
        env,
        release: Some(release),
    };
    let run = batch::create(db, by, &spec, &nodes).await.map_err(|e| internal_error("release", e))?;
    let (db, agents, a, version) = (db.clone(), agents.clone(), a.clone(), version.to_string());
    tokio::spawn(async move {
        let last = batch::execute(db.clone(), agents.clone(), run, None).await;
        let scope: Value = sqlx::query_scalar("SELECT scope FROM plus_releases WHERE id = $1").bind(release).fetch_optional(&db).await.unwrap_or(None).unwrap_or(json!([]));
        // Counted over the nodes the panel still has: one removed since would keep the release unfinished for good.
        let all = ids(&scope);
        let scope: Vec<Uuid> = match batch::nodes_left(&db, &all).await {
            Ok(left) if !left.is_empty() => left.into_iter().map(|n| n.0).collect(),
            _ => all,
        };
        let got = have(&db, release).await;
        let status = settled(&scope, &got, last);
        let _ = sqlx::query("UPDATE plus_releases SET status = $2, scope = $3, finished_at = NOW() WHERE id = $1").bind(release).bind(status).bind(json!(scope.iter().map(|s| s.to_string()).collect::<Vec<_>>())).execute(&db).await;
        if status == "stopped" {
            // Whoever stopped it did not mean the next one to start at once.
            drop_queued(&db, a.id, "前一次发布被手动停止，排队的推送没有再发").await;
        } else {
            next_queued(db.clone(), agents, a.id).await;
        }
        if a.notify {
            let subject = format!("[{}] {} {version}", word(status, rollback), a.name);
            let failed: Vec<(String,)> = sqlx::query_as("SELECT server_name FROM plus_batch_results WHERE run_id = $1 AND status <> 'ok' ORDER BY seq").bind(run).fetch_all(&db).await.unwrap_or_default();
            let mut message = format!("{} 个节点里已有 {} 个是这个版本。", scope.len(), scope.iter().filter(|s| got.contains(s)).count());
            if !failed.is_empty() {
                message.push_str(&format!("这一次没有成功的节点：{}。", failed.iter().map(|f| f.0.as_str()).collect::<Vec<_>>().join("、")));
            }
            if let Some(user) = a.user_id {
                if let Some(c) = crate::services::notifications::get_user_channels(&db, user, None).await {
                    let html = format!("<p>{}</p>", crate::helpers::html_escape(&message));
                    crate::services::notifications::send_notification(&db, &c, &subject, &message, &html, None).await;
                }
            }
            crate::services::notifications::notify_panel(&db, a.user_id, &subject, &message, if status == "ok" || status == "gray" { "info" } else { "warning" }, "release", Some("/notifications")).await;
        }
    });
    Ok(run)
}

async fn busy(db: &sqlx::PgPool, app: Uuid) -> bool {
    sqlx::query_scalar::<_, i64>("SELECT COUNT(*) FROM plus_releases WHERE app_id = $1 AND status = 'running'").bind(app).fetch_one(db).await.unwrap_or(0) > 0
}

async fn prune(db: &sqlx::PgPool, a: &App) {
    let old: Vec<(Uuid,)> = sqlx::query_as("SELECT id FROM plus_releases WHERE app_id = $1 AND status NOT IN ('running', 'queued') ORDER BY created_at DESC OFFSET $2").bind(a.id).bind(a.keep.max(5) as i64).fetch_all(db).await.unwrap_or_default();
    for (id,) in old {
        let _ = sqlx::query("DELETE FROM plus_batch_runs WHERE release_id = $1").bind(id).execute(db).await;
        let _ = sqlx::query("DELETE FROM plus_releases WHERE id = $1").bind(id).execute(db).await;
    }
}

// ── Applications ────────────────────────────────────────────────────────────

#[derive(Deserialize)]
struct AppBody {
    name: String,
    #[serde(default)]
    env: String,
    servers: Vec<Uuid>,
    script: String,
    #[serde(default)]
    rollback_script: String,
    #[serde(default)]
    mode: String,
    #[serde(default = "yes")]
    stop_on_fail: bool,
    #[serde(default)]
    timeout_secs: i32,
    #[serde(default)]
    keep: i32,
    #[serde(default)]
    hook_ref: String,
    #[serde(default)]
    hook_review: bool,
    #[serde(default = "yes")]
    notify: bool,
}

fn yes() -> bool {
    true
}

async fn app_save(state: &AppState, claims: &Claims, id: Option<Uuid>, body: AppBody) -> R {
    let name = body.name.trim();
    if name.is_empty() || name.chars().count() > 60 {
        return Err(err(StatusCode::BAD_REQUEST, "应用要有名字，最多 60 个字"));
    }
    if body.env.chars().count() > 30 || body.hook_ref.len() > 100 {
        return Err(err(StatusCode::BAD_REQUEST, "环境名最多 30 个字，分支规则最多 100 个字符"));
    }
    if body.script.trim().is_empty() || body.script.len() > 20_000 || body.rollback_script.len() > 20_000 {
        return Err(err(StatusCode::BAD_REQUEST, "发布步骤不能为空，每段最多 20000 个字符"));
    }
    if body.servers.is_empty() || body.servers.len() > 200 {
        return Err(err(StatusCode::BAD_REQUEST, "至少选一台节点，最多 200 台"));
    }
    // The editor hands back what the application had: a node removed since is dropped here.
    let nodes = batch::nodes_left(&state.db, &body.servers).await.map_err(|e| internal_error("release", e))?;
    if nodes.is_empty() {
        return Err(err(StatusCode::BAD_REQUEST, "选的节点都不存在"));
    }
    let secs = if body.timeout_secs == 0 { 600 } else { body.timeout_secs };
    let keep = if body.keep == 0 { 30 } else { body.keep };
    if !(5..=1800).contains(&secs) || !(5..=200).contains(&keep) {
        return Err(err(StatusCode::BAD_REQUEST, "每台节点的超时应在 5 到 1800 秒之间，保留的发布记录应在 5 到 200 条之间"));
    }
    let servers = json!(nodes.iter().map(|n| n.0.to_string()).collect::<Vec<_>>());
    let mode = if body.mode == "parallel" { "parallel" } else { "serial" };
    let saved: Result<(Uuid,), sqlx::Error> = match id {
        None => {
            sqlx::query_as("INSERT INTO plus_release_apps (user_id, name, env, servers, script, rollback_script, mode, stop_on_fail, timeout_secs, keep, hook_ref, hook_review, notify) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13) RETURNING id")
                .bind(claims.sub)
                .bind(name)
                .bind(body.env.trim())
                .bind(&servers)
                .bind(&body.script)
                .bind(&body.rollback_script)
                .bind(mode)
                .bind(body.stop_on_fail)
                .bind(secs)
                .bind(keep)
                .bind(body.hook_ref.trim())
                .bind(body.hook_review)
                .bind(body.notify)
                .fetch_one(&state.db)
                .await
        }
        Some(id) => {
            sqlx::query_as("UPDATE plus_release_apps SET name = $2, env = $3, servers = $4, script = $5, rollback_script = $6, mode = $7, stop_on_fail = $8, timeout_secs = $9, keep = $10, hook_ref = $11, hook_review = $12, notify = $13, updated_at = NOW() WHERE id = $1 RETURNING id")
                .bind(id)
                .bind(name)
                .bind(body.env.trim())
                .bind(&servers)
                .bind(&body.script)
                .bind(&body.rollback_script)
                .bind(mode)
                .bind(body.stop_on_fail)
                .bind(secs)
                .bind(keep)
                .bind(body.hook_ref.trim())
                .bind(body.hook_review)
                .bind(body.notify)
                .fetch_one(&state.db)
                .await
        }
    };
    let saved = match saved {
        Ok(s) => s,
        Err(sqlx::Error::RowNotFound) => return Err(err(StatusCode::NOT_FOUND, "没有这个应用")),
        Err(sqlx::Error::Database(e)) if e.is_unique_violation() => return Err(err(StatusCode::CONFLICT, "已经有一个同名的应用")),
        Err(e) => return Err(internal_error("release", e)),
    };
    // The steps run as root on every node of the application: who wrote them is worth a line.
    super::audit(state, claims, None, "plus.release.app", "release", name).await;
    Ok(Json(json!({ "id": saved.0 })))
}

async fn app_create(State(state): State<AppState>, AdminUser(claims): AdminUser, Json(body): Json<AppBody>) -> R {
    app_save(&state, &claims, None, body).await
}

async fn app_update(State(state): State<AppState>, AdminUser(claims): AdminUser, Path(id): Path<Uuid>, Json(body): Json<AppBody>) -> R {
    app_save(&state, &claims, Some(id), body).await
}

async fn app_remove(State(state): State<AppState>, AdminUser(claims): AdminUser, Path(id): Path<Uuid>) -> R {
    let a = app(&state.db, id).await?;
    if busy(&state.db, id).await {
        return Err(err(StatusCode::CONFLICT, "这个应用正在发布，等它结束再删"));
    }
    sqlx::query("DELETE FROM plus_batch_runs WHERE release_id IN (SELECT id FROM plus_releases WHERE app_id = $1)").bind(id).execute(&state.db).await.map_err(|e| internal_error("release", e))?;
    sqlx::query("DELETE FROM plus_release_apps WHERE id = $1").bind(id).execute(&state.db).await.map_err(|e| internal_error("release", e))?;
    super::audit(&state, &claims, None, "plus.release.app.delete", "release", &a.name).await;
    Ok(Json(json!({ "ok": true })))
}

async fn apps(State(state): State<AppState>, AdminUser(_): AdminUser) -> R {
    let rows: Vec<AppRow> = sqlx::query_as(&format!("SELECT {APP_COLS} FROM plus_release_apps ORDER BY name")).fetch_all(&state.db).await.map_err(|e| internal_error("release", e))?;
    let hooks: Vec<(Uuid, String)> = sqlx::query_as("SELECT id, hook_hint FROM plus_release_apps WHERE hook_hash <> ''").fetch_all(&state.db).await.unwrap_or_default();
    let known: Vec<(Uuid,)> = sqlx::query_as("SELECT id FROM servers").fetch_all(&state.db).await.map_err(|e| internal_error("release", e))?;
    let mut out = Vec::new();
    for mut a in rows.into_iter().map(app_of) {
        let before = a.servers.len();
        a.servers.retain(|s| known.iter().any(|k| k.0 == *s));
        let gone = before - a.servers.len();
        let last: Option<(Uuid, String, String, String, chrono::DateTime<chrono::Utc>)> = sqlx::query_as("SELECT id, kind, version, status, created_at FROM plus_releases WHERE app_id = $1 ORDER BY created_at DESC LIMIT 1").bind(a.id).fetch_optional(&state.db).await.unwrap_or(None);
        // What the nodes run now, as far as the panel put it there: the last version that reached every node.
        let live: Option<(String,)> = sqlx::query_as("SELECT version FROM plus_releases WHERE app_id = $1 AND status = 'ok' ORDER BY finished_at DESC LIMIT 1").bind(a.id).fetch_optional(&state.db).await.unwrap_or(None);
        let waiting: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM plus_releases WHERE app_id = $1 AND status = 'pending_review'").bind(a.id).fetch_one(&state.db).await.unwrap_or(0);
        out.push(json!({
            "id": a.id, "name": a.name, "env": a.env, "servers": a.servers, "script": a.script, "rollback_script": a.rollback_script, "mode": a.mode, "stop_on_fail": a.stop_on_fail,
            "timeout_secs": a.timeout_secs, "keep": a.keep, "hook_ref": a.hook_ref, "hook_review": a.hook_review, "notify": a.notify,
            "hook_hint": hooks.iter().find(|h| h.0 == a.id).map(|h| h.1.clone()),
            "last": last.map(|(id, kind, version, status, at)| json!({ "id": id, "kind": kind, "version": version, "status": status, "created_at": at })),
            "live": live.map(|l| l.0), "waiting": waiting, "gone": gone,
        }));
    }
    Ok(Json(json!({ "apps": out })))
}

async fn hook_mint(State(state): State<AppState>, AdminUser(claims): AdminUser, Path(id): Path<Uuid>) -> R {
    let a = app(&state.db, id).await?;
    let token = format!("{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple());
    let hint = token[token.len() - 4..].to_string();
    sqlx::query("UPDATE plus_release_apps SET hook_hash = $2, hook_hint = $3 WHERE id = $1").bind(id).bind(hex::encode(Sha256::digest(token.as_bytes()))).bind(&hint).execute(&state.db).await.map_err(|e| internal_error("release", e))?;
    super::audit(&state, &claims, None, "plus.release.hook", "release", &a.name).await;
    // Shown once: only its hash is kept.
    Ok(Json(json!({ "token": token, "hint": hint })))
}

async fn hook_drop(State(state): State<AppState>, AdminUser(claims): AdminUser, Path(id): Path<Uuid>) -> R {
    let a = app(&state.db, id).await?;
    sqlx::query("UPDATE plus_release_apps SET hook_hash = '', hook_hint = '' WHERE id = $1").bind(id).execute(&state.db).await.map_err(|e| internal_error("release", e))?;
    super::audit(&state, &claims, None, "plus.release.hook.delete", "release", &a.name).await;
    Ok(Json(json!({ "ok": true })))
}

// ── Releases ────────────────────────────────────────────────────────────────

async fn releases(State(state): State<AppState>, AdminUser(_): AdminUser, Path(id): Path<Uuid>) -> R {
    let a = app(&state.db, id).await?;
    let rows: Vec<(Uuid, String, String, String, String, String, Value, String, String, String, chrono::DateTime<chrono::Utc>, Option<chrono::DateTime<chrono::Utc>>)> =
        sqlx::query_as("SELECT id, kind, version, note, source, by_email, scope, status, reviewer, reason, created_at, finished_at FROM plus_releases WHERE app_id = $1 ORDER BY created_at DESC LIMIT $2").bind(id).bind(a.keep as i64).fetch_all(&state.db).await.map_err(|e| internal_error("release", e))?;
    let mut out = Vec::new();
    for (rid, kind, version, note, source, by, scope, status, reviewer, reason, at, done) in rows {
        let (scope, got) = (ids(&scope), have(&state.db, rid).await);
        out.push(json!({ "id": rid, "kind": kind, "version": version, "note": note, "source": source, "by": by, "status": status, "reviewer": reviewer, "reason": reason, "created_at": at, "finished_at": done, "nodes": scope.len(), "done": scope.iter().filter(|s| got.contains(s)).count(), "have": got }));
    }
    Ok(Json(json!({ "releases": out })))
}

#[derive(Deserialize)]
struct PublishBody {
    version: String,
    #[serde(default)]
    note: String,
    /// The nodes to start with; none means all of the application's.
    #[serde(default)]
    servers: Vec<Uuid>,
}

async fn record(db: &sqlx::PgPool, a: &App, kind: &str, version: &str, note: &str, source: &str, by: &str, status: &str) -> Result<Uuid, ApiError> {
    let scope = json!(a.servers.iter().map(|s| s.to_string()).collect::<Vec<_>>());
    let row: (Uuid,) = sqlx::query_as("INSERT INTO plus_releases (app_id, kind, version, note, source, by_email, scope, status) VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id")
        .bind(a.id)
        .bind(kind)
        .bind(version)
        .bind(note)
        .bind(source)
        .bind(by)
        .bind(scope)
        .bind(status)
        .fetch_one(db)
        .await
        .map_err(|e| if taken(&e) { err(StatusCode::CONFLICT, BUSY) } else { internal_error("release", e) })?;
    Ok(row.0)
}

/// The nodes to work on, without the ones no longer in the panel; an error when none is left.
async fn nodes_for(db: &sqlx::PgPool, servers: &[Uuid]) -> Result<Vec<(Uuid, String)>, ApiError> {
    match batch::nodes_left(db, servers).await {
        Ok(n) if n.is_empty() => Err(err(StatusCode::BAD_REQUEST, NO_NODES)),
        Ok(n) => Ok(n),
        Err(e) => Err(internal_error("release", e)),
    }
}

async fn publish(State(state): State<AppState>, AdminUser(claims): AdminUser, Path(id): Path<Uuid>, Json(body): Json<PublishBody>) -> R {
    let a = app(&state.db, id).await?;
    let version = body.version.trim();
    if !version_ok(version) {
        return Err(err(StatusCode::BAD_REQUEST, "版本填标签、分支、提交号或构建号：字母、数字和 . _ - / + @ :，最多 100 个字符"));
    }
    if body.note.chars().count() > 300 {
        return Err(err(StatusCode::BAD_REQUEST, "备注最多 300 个字"));
    }
    if let Some(other) = body.servers.iter().find(|s| !a.servers.contains(s)) {
        return Err(err(StatusCode::BAD_REQUEST, &format!("节点 {other} 不在这个应用里")));
    }
    // In the application's order, whichever order they were ticked in.
    let first: Vec<Uuid> = if body.servers.is_empty() { a.servers.clone() } else { a.servers.iter().filter(|s| body.servers.contains(s)).copied().collect() };
    let nodes = nodes_for(&state.db, &first).await?;
    let release = record(&state.db, &a, "publish", version, body.note.trim(), "manual", &claims.email, "running").await?;
    if let Err(e) = launch(&state.db, &state.agents, &a, release, version, false, nodes.clone(), (Some(claims.sub), &claims.email)).await {
        let _ = sqlx::query("DELETE FROM plus_releases WHERE id = $1").bind(release).execute(&state.db).await;
        return Err(e);
    }
    drop_queued(&state.db, id, "之后手工发布了别的版本").await;
    super::audit(&state, &claims, None, "plus.release.publish", "release", &format!("{} {version}（{} / {} 台）", a.name, nodes.len(), a.servers.len())).await;
    prune(&state.db, &a).await;
    Ok(Json(json!({ "id": release })))
}

#[derive(Deserialize)]
struct RollbackBody {
    release: Uuid,
}

async fn rollback(State(state): State<AppState>, AdminUser(claims): AdminUser, Path(id): Path<Uuid>, Json(body): Json<RollbackBody>) -> R {
    let a = app(&state.db, id).await?;
    let to: Option<(String,)> = sqlx::query_as("SELECT version FROM plus_releases WHERE id = $1 AND app_id = $2 AND kind = 'publish'").bind(body.release).bind(id).fetch_optional(&state.db).await.map_err(|e| internal_error("release", e))?;
    let Some((version,)) = to else {
        return Err(err(StatusCode::NOT_FOUND, "没有这次发布"));
    };
    let nodes = nodes_for(&state.db, &a.servers).await?;
    let release = record(&state.db, &a, "rollback", &version, &format!("回滚到 {version}"), "manual", &claims.email, "running").await?;
    if let Err(e) = launch(&state.db, &state.agents, &a, release, &version, true, nodes, (Some(claims.sub), &claims.email)).await {
        let _ = sqlx::query("DELETE FROM plus_releases WHERE id = $1").bind(release).execute(&state.db).await;
        return Err(e);
    }
    drop_queued(&state.db, id, "之后回滚到了别的版本").await;
    super::audit(&state, &claims, None, "plus.release.rollback", "release", &format!("{} → {version}", a.name)).await;
    Ok(Json(json!({ "id": release })))
}

struct Rel {
    app: App,
    kind: String,
    version: String,
    status: String,
    scope: Vec<Uuid>,
}

async fn rel(db: &sqlx::PgPool, id: Uuid) -> Result<Rel, ApiError> {
    let row: Option<(Uuid, String, String, String, Value)> = sqlx::query_as("SELECT app_id, kind, version, status, scope FROM plus_releases WHERE id = $1").bind(id).fetch_optional(db).await.map_err(|e| internal_error("release", e))?;
    let Some((app_id, kind, version, status, scope)) = row else {
        return Err(err(StatusCode::NOT_FOUND, "没有这次发布"));
    };
    Ok(Rel { app: app(db, app_id).await?, kind, version, status, scope: ids(&scope) })
}

/// More nodes for a release that is under way: the ones it has not reached
/// (`rest`), or only the ones it tried and failed on.
async fn more(state: &AppState, claims: &Claims, id: Uuid, rest: bool) -> R {
    let r = rel(&state.db, id).await?;
    if !matches!(r.status.as_str(), "gray" | "partial" | "fail" | "interrupted" | "stopped") {
        return Err(err(StatusCode::CONFLICT, match r.status.as_str() {
            "running" => "这次发布还在执行",
            "ok" => "这次发布已经到了全部节点",
            "superseded" => "这次推送没有发布，已经被后面的取代",
            _ => "这次发布还没有开始执行",
        }));
    }
    let got = have(&state.db, id).await;
    let tried: Vec<(Uuid,)> = sqlx::query_as("SELECT DISTINCT x.server_id FROM plus_batch_results x JOIN plus_batch_runs b ON b.id = x.run_id WHERE b.release_id = $1").bind(id).fetch_all(&state.db).await.unwrap_or_default();
    // Nodes taken out of the application since are left alone.
    let next: Vec<Uuid> = r.scope.iter().filter(|s| r.app.servers.contains(s) && !got.contains(s) && (rest || tried.iter().any(|t| t.0 == **s))).copied().collect();
    if next.is_empty() {
        return Err(err(StatusCode::BAD_REQUEST, if rest { "没有剩下的节点了" } else { "没有失败的节点要补发" }));
    }
    let nodes = nodes_for(&state.db, &next).await?;
    let count = nodes.len();
    claim(&state.db, id, &r.status).await?;
    if let Err(e) = launch(&state.db, &state.agents, &r.app, id, &r.version, r.kind == "rollback", nodes, (Some(claims.sub), &claims.email)).await {
        unclaim(&state.db, id, &r.status).await;
        return Err(e);
    }
    super::audit(state, claims, None, if rest { "plus.release.continue" } else { "plus.release.retry" }, "release", &format!("{} {}（{count} 台）", r.app.name, r.version)).await;
    Ok(Json(json!({ "id": id, "nodes": count })))
}

async fn go_on(State(state): State<AppState>, AdminUser(claims): AdminUser, Path(id): Path<Uuid>) -> R {
    more(&state, &claims, id, true).await
}

async fn retry(State(state): State<AppState>, AdminUser(claims): AdminUser, Path(id): Path<Uuid>) -> R {
    more(&state, &claims, id, false).await
}

async fn approve(State(state): State<AppState>, AdminUser(claims): AdminUser, Path(id): Path<Uuid>) -> R {
    let r = rel(&state.db, id).await?;
    if r.status != "pending_review" {
        return Err(err(StatusCode::CONFLICT, "这次发布不在等待审核"));
    }
    let nodes = nodes_for(&state.db, &r.app.servers).await?;
    claim(&state.db, id, "pending_review").await?;
    // The nodes of the application as it is now, not as it was when the push came.
    sqlx::query("UPDATE plus_releases SET reviewer = $2, scope = $3 WHERE id = $1").bind(id).bind(&claims.email).bind(json!(r.app.servers.iter().map(|s| s.to_string()).collect::<Vec<_>>())).execute(&state.db).await.map_err(|e| internal_error("release", e))?;
    if let Err(e) = launch(&state.db, &state.agents, &r.app, id, &r.version, false, nodes, (Some(claims.sub), &claims.email)).await {
        unclaim(&state.db, id, "pending_review").await;
        return Err(e);
    }
    super::audit(&state, &claims, None, "plus.release.approve", "release", &format!("{} {}", r.app.name, r.version)).await;
    Ok(Json(json!({ "id": id })))
}

#[derive(Deserialize)]
struct RejectBody {
    #[serde(default)]
    reason: String,
}

async fn reject(State(state): State<AppState>, AdminUser(claims): AdminUser, Path(id): Path<Uuid>, Json(body): Json<RejectBody>) -> R {
    let r = rel(&state.db, id).await?;
    if r.status != "pending_review" {
        return Err(err(StatusCode::CONFLICT, "这次发布不在等待审核"));
    }
    let reason: String = body.reason.trim().chars().take(300).collect();
    sqlx::query("UPDATE plus_releases SET status = 'rejected', reviewer = $2, reason = $3, finished_at = NOW() WHERE id = $1").bind(id).bind(&claims.email).bind(&reason).execute(&state.db).await.map_err(|e| internal_error("release", e))?;
    super::audit(&state, &claims, None, "plus.release.reject", "release", &format!("{} {}", r.app.name, r.version)).await;
    Ok(Json(json!({ "ok": true })))
}

/// Stops a release that is running, or takes a push out of the queue.
async fn stop(State(state): State<AppState>, AdminUser(claims): AdminUser, Path(id): Path<Uuid>) -> R {
    let r = rel(&state.db, id).await?;
    let queued = sqlx::query("UPDATE plus_releases SET status = 'stopped', finished_at = NOW() WHERE id = $1 AND status = 'queued'").bind(id).execute(&state.db).await.map_err(|e| internal_error("release", e))?.rows_affected() > 0;
    if !queued {
        let run: Option<Uuid> = sqlx::query_scalar("SELECT id FROM plus_batch_runs WHERE release_id = $1 AND finished_at IS NULL ORDER BY created_at DESC LIMIT 1").bind(id).fetch_optional(&state.db).await.map_err(|e| internal_error("release", e))?;
        let stopped = match run {
            Some(run) => batch::stop(&state.db, &state.agents, run).await,
            None => false,
        };
        if !stopped {
            return Err(err(StatusCode::CONFLICT, "这次发布没有在执行"));
        }
    }
    super::audit(&state, &claims, None, "plus.release.stop", "release", &format!("{} {}", r.app.name, r.version)).await;
    Ok(Json(json!({ "ok": true })))
}

/// A repository calling on a push. Nobody is signed in: the address is the secret.
async fn hook(State(state): State<AppState>, Path(token): Path<String>, body: Option<Json<Value>>) -> R {
    // The same answer for a wrong address and a removed one.
    let gone = || err(StatusCode::NOT_FOUND, "没有这个发布地址");
    if token.len() != 64 || !token.chars().all(|c| c.is_ascii_hexdigit()) {
        return Err(gone());
    }
    let row: Option<AppRow> = sqlx::query_as(&format!("SELECT {APP_COLS} FROM plus_release_apps WHERE hook_hash = $1")).bind(hex::encode(Sha256::digest(token.as_bytes()))).fetch_optional(&state.db).await.map_err(|e| internal_error("release", e))?;
    let a = row.map(app_of).ok_or_else(gone)?;
    let body = body.map(|b| b.0).unwrap_or(Value::Null);
    let version = match from_push(&body, &a.hook_ref) {
        Ok(Some(v)) => v,
        Ok(None) => return Ok(Json(json!({ "ok": true, "released": false, "why": "这次推送不在要发布的分支或标签上" }))),
        Err(e) => return Err(err(StatusCode::BAD_REQUEST, &e)),
    };
    if a.hook_review {
        let waiting: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM plus_releases WHERE app_id = $1 AND status = 'pending_review'").bind(a.id).fetch_one(&state.db).await.unwrap_or(0);
        if waiting >= 20 {
            return Err(err(StatusCode::TOO_MANY_REQUESTS, "等待审核的发布太多了，先处理掉一些"));
        }
        let release = record(&state.db, &a, "publish", &version, "", "webhook", "", "pending_review").await?;
        crate::services::notifications::notify_panel(&state.db, a.user_id, &format!("[等待审核] {} {version}", a.name), "代码仓库推送触发了一次发布，在「应用发布」里通过或驳回。", "info", "release", Some("/notifications")).await;
        return Ok(Json(json!({ "ok": true, "released": false, "waiting": true, "id": release })));
    }
    nodes_for(&state.db, &a.servers).await?;
    // Every push is written down first and started from the queue, so that one
    // that comes while the application is being released is not lost.
    let release = record(&state.db, &a, "publish", &version, "", "webhook", "", "queued").await?;
    next_queued(state.db.clone(), state.agents.clone(), a.id).await;
    let status: String = sqlx::query_scalar("SELECT status FROM plus_releases WHERE id = $1").bind(release).fetch_optional(&state.db).await.unwrap_or(None).unwrap_or_default();
    crate::services::activity::log_activity_on_server(&state.db, a.user_id.unwrap_or_default(), "webhook", "plus.release.publish", Some("release"), Some(&format!("{} {version}（推送触发）", a.name)), None, None, None, None).await;
    prune(&state.db, &a).await;
    let queued = status == "queued";
    Ok(Json(json!({ "ok": true, "released": !queued && status != "superseded", "queued": queued, "id": release, "version": version })))
}

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/plus/release/apps", get(apps).post(app_create))
        .route("/api/plus/release/apps/{id}", put(app_update).delete(app_remove))
        .route("/api/plus/release/apps/{id}/hook", post(hook_mint).delete(hook_drop))
        .route("/api/plus/release/apps/{id}/releases", get(releases))
        .route("/api/plus/release/apps/{id}/publish", post(publish))
        .route("/api/plus/release/apps/{id}/rollback", post(rollback))
        .route("/api/plus/release/{id}/continue", post(go_on))
        .route("/api/plus/release/{id}/retry", post(retry))
        .route("/api/plus/release/{id}/stop", post(stop))
        .route("/api/plus/release/{id}/approve", post(approve))
        .route("/api/plus/release/{id}/reject", post(reject))
        .route("/api/plus/release/hook/{token}", post(hook).layer(axum::extract::DefaultBodyLimit::max(512 * 1024)))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_release_is_done_when_every_node_has_it_and_gray_when_the_first_ones_do() {
        let (a, b, c) = (Uuid::from_u128(1), Uuid::from_u128(2), Uuid::from_u128(3));
        assert_eq!(settled(&[a, b, c], &[a, b, c], "ok"), "ok");
        // Two more nodes took it on a later run that had one failure: all three have it now.
        assert_eq!(settled(&[a, b, c], &[c, a, b], "partial"), "ok");
        assert_eq!(settled(&[a, b, c], &[a], "ok"), "gray");
        assert_eq!(settled(&[a, b, c], &[a], "partial"), "partial");
        assert_eq!(settled(&[a, b, c], &[a], "fail"), "partial");
        assert_eq!(settled(&[a, b, c], &[], "fail"), "fail");
        assert_eq!(settled(&[], &[], "fail"), "fail");
        // Stopped by hand: said so, unless every node had it by then.
        assert_eq!(settled(&[a, b, c], &[a], "stopped"), "stopped");
        assert_eq!(settled(&[a, b], &[a, b], "stopped"), "ok");
    }

    #[test]
    fn a_version_is_one_word() {
        for good in ["v1.4.2", "main", "release/2026-12", "3f9c2ab71d04", "build-118+hotfix", "registry:5000/app@sha256:abc"] {
            assert!(version_ok(good), "{good}");
        }
        for bad in ["", "v1 4", "v1;rm -rf /", "$(id)", "-rf", "a`b`", "v1\n", "a|b", "中文"] {
            assert!(!version_ok(bad), "{bad}");
        }
        assert!(!version_ok(&"x".repeat(101)));
    }

    #[test]
    fn a_push_releases_only_what_the_application_asked_for() {
        let branch = json!({ "ref": "refs/heads/main", "after": "3f9c2ab71d04aa11bb22cc33dd44ee55ff660011" });
        let tag = json!({ "ref": "refs/tags/v2.0.1", "after": "3f9c2ab71d04aa11bb22cc33dd44ee55ff660011" });
        assert_eq!(from_push(&branch, ""), Ok(Some("3f9c2ab71d04".into())));
        assert_eq!(from_push(&branch, "main"), Ok(Some("3f9c2ab71d04".into())));
        assert_eq!(from_push(&branch, "release"), Ok(None));
        assert_eq!(from_push(&branch, "tags"), Ok(None));
        assert_eq!(from_push(&tag, "tags"), Ok(Some("v2.0.1".into())));
        assert_eq!(from_push(&tag, "v2*"), Ok(Some("v2.0.1".into())));
        assert_eq!(from_push(&tag, "v3*"), Ok(None));
        // A tag named like the branch does not pass for the branch.
        assert_eq!(from_push(&json!({ "ref": "refs/tags/main" }), "main"), Ok(None));
        // GitLab names the commit differently; a branch with no commit releases by its name.
        assert_eq!(from_push(&json!({ "ref": "refs/heads/main", "checkout_sha": "aabbccddeeff00112233" }), "main"), Ok(Some("aabbccddeeff".into())));
        assert_eq!(from_push(&json!({ "ref": "refs/heads/main" }), ""), Ok(Some("main".into())));
        // A deleted branch, and the ping a new hook sends, release nothing.
        assert_eq!(from_push(&json!({ "ref": "refs/heads/old", "after": "0000000000000000000000000000000000000000" }), ""), Ok(None));
        assert_eq!(from_push(&json!({ "zen": "Keep it logically awesome.", "hook": {} }), ""), Ok(None));
        // A script can simply name the version.
        assert_eq!(from_push(&json!({ "version": " build-118 " }), "main"), Ok(Some("build-118".into())));
        assert!(from_push(&json!({ "version": "x; id" }), "").is_err());
        assert!(from_push(&json!({}), "").is_err());
        assert!(from_push(&Value::Null, "").is_err());
    }
}
