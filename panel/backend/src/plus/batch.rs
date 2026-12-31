//! One command, or one file, for several nodes at once.
//!
//! The terminal reaches one machine at a time. Reloading a service on every web
//! node, or putting the same config file on all of them, was the same session
//! opened a dozen times. A batch names the nodes, runs on each through its
//! agent — all together, or one after another stopping at the first failure —
//! and keeps what each of them answered.
//!
//! What was sent, by whom and to which nodes is kept with the result, and each
//! batch is one line in the panel's activity log. The same engine carries the
//! releases of `release.rs`.

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use axum::{
    extract::{Path, Query, State},
    http::StatusCode,
    routing::{delete, get, post},
    Json, Router,
};
use base64::Engine;
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use uuid::Uuid;

use super::R;
use crate::auth::AdminUser;
use crate::error::{err, internal_error};
use crate::services::agent::{AgentError, AgentRegistry};
use crate::AppState;

pub const DDL: &str = "CREATE TABLE IF NOT EXISTS plus_batch_runs (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID,
    user_email TEXT NOT NULL DEFAULT '',
    kind TEXT NOT NULL,
    title TEXT NOT NULL DEFAULT '',
    script TEXT NOT NULL DEFAULT '',
    file_path TEXT NOT NULL DEFAULT '',
    file_size BIGINT NOT NULL DEFAULT 0,
    file_sha256 TEXT NOT NULL DEFAULT '',
    mode TEXT NOT NULL DEFAULT 'parallel',
    stop_on_fail BOOLEAN NOT NULL DEFAULT TRUE,
    timeout_secs INT NOT NULL DEFAULT 60,
    env JSONB NOT NULL DEFAULT '{}',
    release_id UUID,
    status TEXT NOT NULL DEFAULT 'running',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    finished_at TIMESTAMPTZ
)";

pub const DDL_RESULTS: &str = "CREATE TABLE IF NOT EXISTS plus_batch_results (
    run_id UUID NOT NULL REFERENCES plus_batch_runs(id) ON DELETE CASCADE,
    seq INT NOT NULL DEFAULT 0,
    server_id UUID NOT NULL,
    server_name TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'pending',
    exit_code INT,
    output TEXT NOT NULL DEFAULT '',
    ms BIGINT NOT NULL DEFAULT 0,
    finished_at TIMESTAMPTZ,
    PRIMARY KEY (run_id, server_id)
)";

pub const DDL_TEMPLATES: &str = "CREATE TABLE IF NOT EXISTS plus_batch_templates (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    name TEXT NOT NULL UNIQUE,
    script TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
)";

/// Run at start: nothing survives a restart of the panel, so whatever still
/// says it is running was cut short — and must say so instead of spinning forever.
pub const DDL_STALE_RESULTS: &str = "UPDATE plus_batch_results SET status = 'interrupted', output = '面板重启了，这台没有执行完', finished_at = NOW() WHERE status IN ('pending', 'running')";
pub const DDL_STALE_RUNS: &str = "UPDATE plus_batch_runs SET status = 'interrupted', finished_at = NOW() WHERE finished_at IS NULL";

/// Nodes a batch talks to at the same time.
const AT_ONCE: usize = 10;
/// Batches that may be running at once, over the whole panel.
const RUNNING_MAX: i64 = 5;
/// Batches kept (those of a release are kept with the release).
const KEEP: i64 = 300;
const NODES_MAX: usize = 200;
const SCRIPT_MAX: usize = 20_000;
const FILE_MAX: usize = 1024 * 1024;

/// What a run does on each node.
pub struct Spec {
    pub kind: &'static str,
    pub title: String,
    pub script: String,
    pub file_path: String,
    pub file_size: i64,
    pub file_sha256: String,
    pub serial: bool,
    pub stop_on_fail: bool,
    pub timeout_secs: i32,
    pub env: Vec<(String, String)>,
    pub release: Option<Uuid>,
}

/// The part of a file batch that is not kept: the bytes, and how they are to lie on disk.
pub struct FilePart {
    pub content: String,
    pub mode: String,
    pub owner: String,
}

/// The runs under way that can be stopped. A run lives and ends with this
/// process, so its flag needs no place in the database.
static LIVE: Mutex<Option<HashMap<Uuid, Arc<AtomicBool>>>> = Mutex::new(None);

struct Listed(Uuid, Arc<AtomicBool>);

impl Listed {
    fn new(run: Uuid) -> Self {
        let flag = LIVE.lock().unwrap_or_else(|e| e.into_inner()).get_or_insert_with(HashMap::new).entry(run).or_default().clone();
        Self(run, flag)
    }

    fn stopped(&self) -> bool {
        self.1.load(Ordering::SeqCst)
    }
}

impl Drop for Listed {
    fn drop(&mut self) {
        if let Some(live) = LIVE.lock().unwrap_or_else(|e| e.into_inner()).as_mut() {
            live.remove(&self.0);
        }
    }
}

/// What a command is called on its node, so that it can be stopped there.
fn key(run: Uuid, server: Uuid) -> String {
    format!("{}-{}", run.simple(), server.simple())
}

/// Stops a run: nodes that have not started are left alone, and what runs on
/// the others is ended there. False when the run is not under way.
pub async fn stop(db: &sqlx::PgPool, agents: &AgentRegistry, run: Uuid) -> bool {
    let Some(flag) = LIVE.lock().unwrap_or_else(|e| e.into_inner()).as_ref().and_then(|l| l.get(&run).cloned()) else {
        return false;
    };
    flag.store(true, Ordering::SeqCst);
    let nodes: Vec<(Uuid,)> = sqlx::query_as("SELECT server_id FROM plus_batch_results WHERE run_id = $1 AND status IN ('pending', 'running')").bind(run).fetch_all(db).await.unwrap_or_default();
    for (server,) in nodes {
        let (db, agents) = (db.clone(), agents.clone());
        tokio::spawn(async move {
            // The command may be on its way to the node still: asked again until it is found or over.
            for _ in 0..15 {
                let status: Option<String> = sqlx::query_scalar("SELECT status FROM plus_batch_results WHERE run_id = $1 AND server_id = $2").bind(run).bind(server).fetch_optional(&db).await.unwrap_or(None);
                if !matches!(status.as_deref(), Some("pending" | "running")) {
                    return;
                }
                if status.as_deref() == Some("running") {
                    if let Ok(agent) = agents.for_server(server).await {
                        if agent.post("/plus/exec/stop", Some(json!({ "key": key(run, server) }))).await.is_ok_and(|v| v["found"].as_bool() == Some(true)) {
                            return;
                        }
                    }
                }
                tokio::time::sleep(std::time::Duration::from_secs(1)).await;
            }
        });
    }
    true
}

/// Records a run and its nodes, in the order they will be worked through.
pub async fn create(db: &sqlx::PgPool, by: (Option<Uuid>, &str), spec: &Spec, nodes: &[(Uuid, String)]) -> Result<Uuid, sqlx::Error> {
    let env: serde_json::Map<String, Value> = spec.env.iter().map(|(k, v)| (k.clone(), json!(v))).collect();
    let mut tx = db.begin().await?;
    let (id,): (Uuid,) = sqlx::query_as(
        "INSERT INTO plus_batch_runs (user_id, user_email, kind, title, script, file_path, file_size, file_sha256, mode, stop_on_fail, timeout_secs, env, release_id) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13) RETURNING id",
    )
    .bind(by.0)
    .bind(by.1)
    .bind(spec.kind)
    .bind(&spec.title)
    .bind(&spec.script)
    .bind(&spec.file_path)
    .bind(spec.file_size)
    .bind(&spec.file_sha256)
    .bind(if spec.serial { "serial" } else { "parallel" })
    .bind(spec.stop_on_fail)
    .bind(spec.timeout_secs)
    .bind(Value::Object(env))
    .bind(spec.release)
    .fetch_one(&mut *tx)
    .await?;
    for (seq, (server, name)) in nodes.iter().enumerate() {
        sqlx::query("INSERT INTO plus_batch_results (run_id, seq, server_id, server_name) VALUES ($1, $2, $3, $4)").bind(id).bind(seq as i32).bind(server).bind(name).execute(&mut *tx).await?;
    }
    tx.commit().await?;
    Ok(id)
}

/// What one node's answer amounts to.
fn verdict(answer: &Result<Value, AgentError>) -> (&'static str, Option<i32>, String, i64) {
    match answer {
        Ok(v) => {
            let code = v["code"].as_i64().unwrap_or(1) as i32;
            let status = match (v["ok"].as_bool() == Some(true), code) {
                (true, _) => "ok",
                _ if v["stopped"].as_bool() == Some(true) => "stopped",
                (false, 124) => "timeout",
                _ => "fail",
            };
            (status, Some(code), v["output"].as_str().unwrap_or("").to_string(), v["ms"].as_i64().unwrap_or(0))
        }
        Err(AgentError::NotFound(_)) | Err(AgentError::Status(404, _)) => ("unreachable", None, "这台节点的代理程序太旧，还不会批量执行，请先升级节点".into(), 0),
        Err(AgentError::Status(400, body)) => {
            let said = serde_json::from_str::<Value>(body).ok().and_then(|v| v["error"].as_str().map(str::to_string)).unwrap_or_else(|| body.clone());
            ("fail", None, said, 0)
        }
        Err(e) => ("unreachable", None, format!("连不上节点或节点没有答复：{e}"), 0),
    }
}

/// The whole run in one word, from how its nodes ended.
pub fn overall(statuses: &[String]) -> &'static str {
    let ok = statuses.iter().filter(|s| s.as_str() == "ok").count();
    match (ok, statuses.len()) {
        (_, 0) => "fail",
        (n, all) if n == all => "ok",
        (0, _) => "fail",
        _ => "partial",
    }
}

struct Loaded {
    run: Uuid,
    kind: String,
    script: String,
    file_path: String,
    serial: bool,
    stop_on_fail: bool,
    secs: u64,
    env: serde_json::Map<String, Value>,
    file: Option<FilePart>,
}

async fn one(db: &sqlx::PgPool, agents: &AgentRegistry, job: &Loaded, server: Uuid, name: &str) -> bool {
    let _ = sqlx::query("UPDATE plus_batch_results SET status = 'running' WHERE run_id = $1 AND server_id = $2").bind(job.run).bind(server).execute(db).await;
    let answer = match agents.for_server(server).await {
        Err(e) => Err(e),
        Ok(agent) => match (&job.file, job.kind.as_str()) {
            (Some(f), "file") => agent.post_long("/plus/exec/file", Some(json!({ "path": job.file_path, "content": f.content, "mode": f.mode, "owner": f.owner })), 60).await,
            _ => {
                let mut env = job.env.clone();
                env.insert("BATCH_NODE".into(), json!(name));
                agent.post_long("/plus/exec", Some(json!({ "script": job.script, "timeout_secs": job.secs, "env": env, "key": key(job.run, server) })), job.secs + 20).await
            }
        },
    };
    let (status, code, output, ms) = verdict(&answer);
    let _ = sqlx::query("UPDATE plus_batch_results SET status = $3, exit_code = $4, output = $5, ms = $6, finished_at = NOW() WHERE run_id = $1 AND server_id = $2")
        .bind(job.run)
        .bind(server)
        .bind(status)
        .bind(code)
        .bind(&output)
        .bind(ms)
        .execute(db)
        .await;
    status == "ok"
}

/// Works through a recorded run and returns how it ended as a whole.
pub async fn execute(db: sqlx::PgPool, agents: AgentRegistry, run: Uuid, file: Option<FilePart>) -> &'static str {
    let live = Arc::new(Listed::new(run));
    let row: Option<(String, String, String, String, bool, i32, Value)> = sqlx::query_as("SELECT kind, script, file_path, mode, stop_on_fail, timeout_secs, env FROM plus_batch_runs WHERE id = $1").bind(run).fetch_optional(&db).await.unwrap_or(None);
    let Some((kind, script, file_path, mode, stop_on_fail, secs, env)) = row else {
        return "fail";
    };
    let job = Arc::new(Loaded { run, kind, script, file_path, serial: mode == "serial", stop_on_fail, secs: secs.max(1) as u64, env: env.as_object().cloned().unwrap_or_default(), file });
    let nodes: Vec<(Uuid, String)> = sqlx::query_as("SELECT server_id, server_name FROM plus_batch_results WHERE run_id = $1 ORDER BY seq").bind(run).fetch_all(&db).await.unwrap_or_default();
    if job.serial {
        let mut stopped = false;
        for (server, name) in &nodes {
            if live.stopped() {
                break;
            } else if stopped {
                let _ = sqlx::query("UPDATE plus_batch_results SET status = 'skipped', output = '前面的节点失败了，这台没有执行', finished_at = NOW() WHERE run_id = $1 AND server_id = $2").bind(run).bind(server).execute(&db).await;
            } else if !one(&db, &agents, &job, *server, name).await && job.stop_on_fail {
                stopped = true;
            }
        }
    } else {
        let gate = Arc::new(tokio::sync::Semaphore::new(AT_ONCE));
        let mut set = tokio::task::JoinSet::new();
        for (server, name) in nodes {
            let (db, agents, job, gate, live) = (db.clone(), agents.clone(), job.clone(), gate.clone(), live.clone());
            set.spawn(async move {
                let _slot = gate.acquire().await;
                !live.stopped() && one(&db, &agents, &job, server, &name).await
            });
        }
        while set.join_next().await.is_some() {}
    }
    if live.stopped() {
        let _ = sqlx::query("UPDATE plus_batch_results SET status = 'skipped', output = '已停止，这台没有执行', finished_at = NOW() WHERE run_id = $1 AND status = 'pending'").bind(run).execute(&db).await;
    }
    // A node whose task died without writing its line is not left "running".
    let _ = sqlx::query("UPDATE plus_batch_results SET status = 'interrupted', output = '没有执行完', finished_at = NOW() WHERE run_id = $1 AND status IN ('pending', 'running')").bind(run).execute(&db).await;
    let statuses: Vec<(String,)> = sqlx::query_as("SELECT status FROM plus_batch_results WHERE run_id = $1").bind(run).fetch_all(&db).await.unwrap_or_default();
    let status = match overall(&statuses.into_iter().map(|s| s.0).collect::<Vec<_>>()) {
        "ok" => "ok",
        _ if live.stopped() => "stopped",
        other => other,
    };
    let _ = sqlx::query("UPDATE plus_batch_runs SET status = $2, finished_at = NOW() WHERE id = $1").bind(run).bind(status).execute(&db).await;
    status
}

/// The nodes named, as `(id, name)` in the order given; an error names the first that does not exist.
pub async fn nodes_named(db: &sqlx::PgPool, ids: &[Uuid]) -> Result<Vec<(Uuid, String)>, String> {
    let known: Vec<(Uuid, String)> = sqlx::query_as("SELECT id, name FROM servers WHERE id = ANY($1)").bind(ids).fetch_all(db).await.map_err(|e| e.to_string())?;
    let mut out = Vec::new();
    for id in ids {
        match known.iter().find(|k| k.0 == *id) {
            Some(k) if !out.contains(k) => out.push(k.clone()),
            Some(_) => {}
            None => return Err(format!("没有这个节点：{id}")),
        }
    }
    Ok(out)
}

/// The nodes among `ids` that the panel still has, in order. A node removed from
/// the panel does not keep the others from being worked on.
pub async fn nodes_left(db: &sqlx::PgPool, ids: &[Uuid]) -> Result<Vec<(Uuid, String)>, sqlx::Error> {
    let known: Vec<(Uuid, String)> = sqlx::query_as("SELECT id, name FROM servers WHERE id = ANY($1)").bind(ids).fetch_all(db).await?;
    let mut out: Vec<(Uuid, String)> = Vec::new();
    for id in ids {
        if let Some(k) = known.iter().find(|k| k.0 == *id && !out.contains(k)) {
            out.push(k.clone());
        }
    }
    Ok(out)
}

pub async fn running(db: &sqlx::PgPool) -> i64 {
    sqlx::query_scalar("SELECT COUNT(*) FROM plus_batch_runs WHERE finished_at IS NULL").fetch_one(db).await.unwrap_or(0)
}

#[derive(Deserialize)]
struct FileBody {
    path: String,
    /// Base64.
    content: String,
    #[serde(default)]
    mode: String,
    #[serde(default)]
    owner: String,
}

#[derive(Deserialize)]
struct RunBody {
    kind: String,
    #[serde(default)]
    title: String,
    #[serde(default)]
    script: String,
    servers: Vec<Uuid>,
    #[serde(default)]
    mode: String,
    #[serde(default = "yes")]
    stop_on_fail: bool,
    #[serde(default)]
    timeout_secs: i32,
    #[serde(default)]
    file: Option<FileBody>,
}

fn yes() -> bool {
    true
}

/// The first line of a script, short enough for a list.
fn headline(script: &str) -> String {
    let line = script.lines().map(str::trim).find(|l| !l.is_empty() && !l.starts_with('#')).unwrap_or("");
    let short: String = line.chars().take(60).collect();
    if short.len() < line.len() { format!("{short}…") } else { short }
}

async fn start(State(state): State<AppState>, AdminUser(claims): AdminUser, Json(body): Json<RunBody>) -> R {
    if body.servers.is_empty() || body.servers.len() > NODES_MAX {
        return Err(err(StatusCode::BAD_REQUEST, "至少选一台节点，一次最多 200 台"));
    }
    let nodes = nodes_named(&state.db, &body.servers).await.map_err(|e| err(StatusCode::BAD_REQUEST, &e))?;
    let secs = if body.timeout_secs == 0 { 60 } else { body.timeout_secs };
    if !(5..=1800).contains(&secs) {
        return Err(err(StatusCode::BAD_REQUEST, "超时应在 5 到 1800 秒之间；更久的活放到计划任务里"));
    }
    if body.title.chars().count() > 100 {
        return Err(err(StatusCode::BAD_REQUEST, "标题最多 100 个字"));
    }
    let (spec, file) = match body.kind.as_str() {
        "command" => {
            if body.script.trim().is_empty() || body.script.len() > SCRIPT_MAX {
                return Err(err(StatusCode::BAD_REQUEST, "命令不能为空，最多 20000 个字符"));
            }
            let title = if body.title.trim().is_empty() { headline(&body.script) } else { body.title.trim().to_string() };
            (Spec { kind: "command", title, script: body.script.clone(), file_path: String::new(), file_size: 0, file_sha256: String::new(), serial: body.mode == "serial", stop_on_fail: body.stop_on_fail, timeout_secs: secs, env: Vec::new(), release: None }, None)
        }
        "file" => {
            let Some(f) = body.file else {
                return Err(err(StatusCode::BAD_REQUEST, "没有选文件"));
            };
            let path = f.path.trim().to_string();
            if !path.starts_with('/') || path.ends_with('/') || path.len() > 500 {
                return Err(err(StatusCode::BAD_REQUEST, "目标路径要写完整，从 / 开始，并且是一个文件"));
            }
            let bytes = base64::engine::general_purpose::STANDARD.decode(f.content.trim()).map_err(|_| err(StatusCode::BAD_REQUEST, "文件内容不是有效的 base64"))?;
            if bytes.len() > FILE_MAX {
                return Err(err(StatusCode::BAD_REQUEST, "文件超过 1 MB；大文件请放到节点能下载的地方，用批量命令让节点自己取"));
            }
            let sha = hex::encode(Sha256::digest(&bytes));
            let title = if body.title.trim().is_empty() { format!("分发 {path}") } else { body.title.trim().to_string() };
            (
                Spec { kind: "file", title, script: String::new(), file_path: path, file_size: bytes.len() as i64, file_sha256: sha, serial: body.mode == "serial", stop_on_fail: body.stop_on_fail, timeout_secs: 60, env: Vec::new(), release: None },
                Some(FilePart { content: f.content.trim().to_string(), mode: f.mode, owner: f.owner }),
            )
        }
        _ => return Err(err(StatusCode::BAD_REQUEST, "类型只能是 command 或 file")),
    };
    if running(&state.db).await >= RUNNING_MAX {
        return Err(err(StatusCode::TOO_MANY_REQUESTS, "已经有 5 个批量任务在执行，等它们结束再发"));
    }
    let id = create(&state.db, (Some(claims.sub), &claims.email), &spec, &nodes).await.map_err(|e| internal_error("batch", e))?;
    super::audit(&state, &claims, None, if spec.kind == "file" { "plus.batch.file" } else { "plus.batch.run" }, "batch", &format!("{}（{} 台）", spec.title, nodes.len())).await;
    let _ = sqlx::query("DELETE FROM plus_batch_runs WHERE release_id IS NULL AND id IN (SELECT id FROM plus_batch_runs WHERE release_id IS NULL ORDER BY created_at DESC OFFSET $1)").bind(KEEP).execute(&state.db).await;
    let (db, agents) = (state.db.clone(), state.agents.clone());
    tokio::spawn(async move {
        execute(db, agents, id, file).await;
    });
    Ok(Json(json!({ "id": id })))
}

#[derive(Deserialize)]
struct ListQuery {
    #[serde(default)]
    release: Option<Uuid>,
}

async fn list(State(state): State<AppState>, AdminUser(_): AdminUser, Query(q): Query<ListQuery>) -> R {
    let rows: Vec<(Uuid, String, String, String, String, String, chrono::DateTime<chrono::Utc>, Option<chrono::DateTime<chrono::Utc>>, i64, i64)> = sqlx::query_as(
        "SELECT r.id, r.user_email, r.kind, r.title, r.mode, r.status, r.created_at, r.finished_at, \
         (SELECT COUNT(*) FROM plus_batch_results x WHERE x.run_id = r.id), (SELECT COUNT(*) FROM plus_batch_results x WHERE x.run_id = r.id AND x.status = 'ok') \
         FROM plus_batch_runs r WHERE ($1::uuid IS NULL AND r.release_id IS NULL) OR r.release_id = $1 ORDER BY r.created_at DESC LIMIT 50",
    )
    .bind(q.release)
    .fetch_all(&state.db)
    .await
    .map_err(|e| internal_error("batch", e))?;
    let runs: Vec<Value> = rows.into_iter().map(|(id, by, kind, title, mode, status, at, done, nodes, ok)| json!({ "id": id, "by": by, "kind": kind, "title": title, "mode": mode, "status": status, "created_at": at, "finished_at": done, "nodes": nodes, "ok": ok })).collect();
    Ok(Json(json!({ "runs": runs })))
}

#[derive(Deserialize)]
struct ShowQuery {
    /// The nodes (by `seq`, comma separated) whose final output the caller has:
    /// while a run is watched, only what is new is sent.
    #[serde(default)]
    have: String,
}

async fn show(State(state): State<AppState>, AdminUser(_): AdminUser, Path(id): Path<Uuid>, Query(q): Query<ShowQuery>) -> R {
    let have: Vec<i32> = q.have.split(',').filter_map(|s| s.parse().ok()).take(NODES_MAX).collect();
    let run: Option<(String, String, String, String, String, i64, String, String, bool, i32, String, chrono::DateTime<chrono::Utc>, Option<chrono::DateTime<chrono::Utc>>)> =
        sqlx::query_as("SELECT user_email, kind, title, script, file_path, file_size, file_sha256, mode, stop_on_fail, timeout_secs, status, created_at, finished_at FROM plus_batch_runs WHERE id = $1").bind(id).fetch_optional(&state.db).await.map_err(|e| internal_error("batch", e))?;
    let Some((by, kind, title, script, file_path, file_size, sha, mode, stop, secs, status, at, done)) = run else {
        return Err(err(StatusCode::NOT_FOUND, "没有这条记录"));
    };
    let rows: Vec<(i32, Uuid, String, String, Option<i32>, Option<String>, i64, Option<chrono::DateTime<chrono::Utc>>)> =
        sqlx::query_as("SELECT seq, server_id, server_name, status, exit_code, CASE WHEN finished_at IS NOT NULL AND seq = ANY($2) THEN NULL ELSE output END, ms, finished_at FROM plus_batch_results WHERE run_id = $1 ORDER BY seq").bind(id).bind(&have).fetch_all(&state.db).await.map_err(|e| internal_error("batch", e))?;
    let results: Vec<Value> = rows.into_iter().map(|(seq, server, name, status, code, output, ms, done)| json!({ "seq": seq, "server_id": server, "name": name, "status": status, "exit_code": code, "output": output, "ms": ms, "finished_at": done })).collect();
    Ok(Json(json!({ "id": id, "by": by, "kind": kind, "title": title, "script": script, "file_path": file_path, "file_size": file_size, "file_sha256": sha, "mode": mode, "stop_on_fail": stop, "timeout_secs": secs, "status": status, "created_at": at, "finished_at": done, "results": results })))
}

/// The same command again, for the nodes it did not succeed on.
async fn retry(State(state): State<AppState>, AdminUser(claims): AdminUser, Path(id): Path<Uuid>) -> R {
    let run: Option<(String, String, String, String, bool, i32, Option<chrono::DateTime<chrono::Utc>>, Option<Uuid>)> = sqlx::query_as("SELECT kind, title, script, mode, stop_on_fail, timeout_secs, finished_at, release_id FROM plus_batch_runs WHERE id = $1").bind(id).fetch_optional(&state.db).await.map_err(|e| internal_error("batch", e))?;
    let Some((kind, title, script, mode, stop, secs, done, release)) = run else {
        return Err(err(StatusCode::NOT_FOUND, "没有这条记录"));
    };
    if release.is_some() {
        return Err(err(StatusCode::BAD_REQUEST, "这是一次发布的记录，请在应用发布里补发"));
    }
    if kind != "command" {
        return Err(err(StatusCode::BAD_REQUEST, "文件的内容没有保存在面板里，请重新选文件分发"));
    }
    if done.is_none() {
        return Err(err(StatusCode::CONFLICT, "这一批还没有执行完"));
    }
    let failed: Vec<(Uuid,)> = sqlx::query_as("SELECT server_id FROM plus_batch_results WHERE run_id = $1 AND status <> 'ok' ORDER BY seq").bind(id).fetch_all(&state.db).await.map_err(|e| internal_error("batch", e))?;
    if failed.is_empty() {
        return Err(err(StatusCode::BAD_REQUEST, "这一批全部成功了，没有要重试的节点"));
    }
    let nodes = nodes_left(&state.db, &failed.into_iter().map(|f| f.0).collect::<Vec<_>>()).await.map_err(|e| internal_error("batch", e))?;
    if nodes.is_empty() {
        return Err(err(StatusCode::BAD_REQUEST, "没有成功的节点都已经从面板删除了"));
    }
    if running(&state.db).await >= RUNNING_MAX {
        return Err(err(StatusCode::TOO_MANY_REQUESTS, "已经有 5 个批量任务在执行，等它们结束再发"));
    }
    let title = if title.starts_with("重试：") { title } else { format!("重试：{title}") };
    let spec = Spec { kind: "command", title, script, file_path: String::new(), file_size: 0, file_sha256: String::new(), serial: mode == "serial", stop_on_fail: stop, timeout_secs: secs, env: Vec::new(), release: None };
    let new = create(&state.db, (Some(claims.sub), &claims.email), &spec, &nodes).await.map_err(|e| internal_error("batch", e))?;
    super::audit(&state, &claims, None, "plus.batch.run", "batch", &format!("{}（{} 台）", spec.title, nodes.len())).await;
    let (db, agents) = (state.db.clone(), state.agents.clone());
    tokio::spawn(async move {
        execute(db, agents, new, None).await;
    });
    Ok(Json(json!({ "id": new })))
}

async fn stop_run(State(state): State<AppState>, AdminUser(claims): AdminUser, Path(id): Path<Uuid>) -> R {
    let title: Option<String> = sqlx::query_scalar("SELECT title FROM plus_batch_runs WHERE id = $1").bind(id).fetch_optional(&state.db).await.map_err(|e| internal_error("batch", e))?;
    let title = title.ok_or_else(|| err(StatusCode::NOT_FOUND, "没有这条记录"))?;
    if !stop(&state.db, &state.agents, id).await {
        return Err(err(StatusCode::CONFLICT, "这一批已经执行完了"));
    }
    super::audit(&state, &claims, None, "plus.batch.stop", "batch", &title).await;
    Ok(Json(json!({ "ok": true })))
}

/// Every node, for the picker: an administrator works on all of them.
async fn nodes(State(state): State<AppState>, AdminUser(_): AdminUser) -> R {
    let rows: Vec<(Uuid, String, bool, String)> = sqlx::query_as("SELECT id, name, is_local, status FROM servers ORDER BY is_local DESC, name").fetch_all(&state.db).await.map_err(|e| internal_error("batch", e))?;
    Ok(Json(json!({ "nodes": rows.into_iter().map(|(id, name, local, status)| json!({ "id": id, "name": name, "is_local": local, "status": status })).collect::<Vec<_>>() })))
}

#[derive(Deserialize)]
struct TemplateBody {
    name: String,
    script: String,
}

async fn templates(State(state): State<AppState>, AdminUser(_): AdminUser) -> R {
    let rows: Vec<(Uuid, String, String)> = sqlx::query_as("SELECT id, name, script FROM plus_batch_templates ORDER BY name").fetch_all(&state.db).await.map_err(|e| internal_error("batch", e))?;
    Ok(Json(json!({ "templates": rows.into_iter().map(|(id, name, script)| json!({ "id": id, "name": name, "script": script })).collect::<Vec<_>>() })))
}

async fn template_save(State(state): State<AppState>, AdminUser(claims): AdminUser, Json(body): Json<TemplateBody>) -> R {
    let name = body.name.trim();
    if name.is_empty() || name.chars().count() > 60 || body.script.trim().is_empty() || body.script.len() > SCRIPT_MAX {
        return Err(err(StatusCode::BAD_REQUEST, "模板要有名字（最多 60 个字）和命令"));
    }
    // Saved under the same name: the newer text replaces the older.
    sqlx::query("INSERT INTO plus_batch_templates (name, script) VALUES ($1, $2) ON CONFLICT (name) DO UPDATE SET script = EXCLUDED.script").bind(name).bind(&body.script).execute(&state.db).await.map_err(|e| internal_error("batch", e))?;
    super::audit(&state, &claims, None, "plus.batch.template", "batch", name).await;
    Ok(Json(json!({ "ok": true })))
}

async fn template_remove(State(state): State<AppState>, AdminUser(claims): AdminUser, Path(id): Path<Uuid>) -> R {
    let gone: Option<(String,)> = sqlx::query_as("DELETE FROM plus_batch_templates WHERE id = $1 RETURNING name").bind(id).fetch_optional(&state.db).await.map_err(|e| internal_error("batch", e))?;
    let Some((name,)) = gone else {
        return Err(err(StatusCode::NOT_FOUND, "没有这个模板"));
    };
    super::audit(&state, &claims, None, "plus.batch.template.delete", "batch", &name).await;
    Ok(Json(json!({ "ok": true })))
}

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/plus/batch/nodes", get(nodes))
        .route("/api/plus/batch/runs", get(list).post(start).layer(axum::extract::DefaultBodyLimit::max(2 * 1024 * 1024)))
        .route("/api/plus/batch/runs/{id}", get(show))
        .route("/api/plus/batch/runs/{id}/retry", post(retry))
        .route("/api/plus/batch/runs/{id}/stop", post(stop_run))
        .route("/api/plus/batch/templates", get(templates).post(template_save))
        .route("/api/plus/batch/templates/{id}", delete(template_remove))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_run_is_fine_only_when_every_node_is() {
        let s = |list: &[&str]| list.iter().map(|x| x.to_string()).collect::<Vec<_>>();
        assert_eq!(overall(&s(&["ok", "ok"])), "ok");
        assert_eq!(overall(&s(&["ok", "fail", "skipped"])), "partial");
        assert_eq!(overall(&s(&["timeout", "unreachable"])), "fail");
        assert_eq!(overall(&[]), "fail");
    }

    #[test]
    fn a_node_answer_becomes_a_status_and_an_old_agent_is_named_as_such() {
        assert_eq!(verdict(&Ok(json!({ "ok": true, "code": 0, "output": "done", "ms": 12 }))), ("ok", Some(0), "done".to_string(), 12));
        assert_eq!(verdict(&Ok(json!({ "ok": false, "code": 2, "output": "no such unit", "ms": 3 }))).0, "fail");
        assert_eq!(verdict(&Ok(json!({ "ok": false, "code": 124, "output": "", "ms": 60000 }))).0, "timeout");
        assert_eq!(verdict(&Ok(json!({ "ok": false, "code": 130, "stopped": true, "output": "已停止", "ms": 900 }))).0, "stopped");
        let old = verdict(&Err(AgentError::Status(404, String::new())));
        assert!(old.0 == "unreachable" && old.2.contains("太旧"));
        let refused = verdict(&Err(AgentError::Status(400, r#"{"error":"变量名 PATH 不能用"}"#.into())));
        assert_eq!((refused.0, refused.2.as_str()), ("fail", "变量名 PATH 不能用"));
        assert_eq!(verdict(&Err(AgentError::Connection("refused".into()))).0, "unreachable");
    }

    #[test]
    fn a_batch_without_a_title_is_listed_by_its_first_real_line() {
        assert_eq!(headline("# reload\n\n  systemctl reload nginx\nsleep 1"), "systemctl reload nginx");
        assert!(headline(&"x".repeat(200)).ends_with('…'));
        assert_eq!(headline("# only a comment"), "");
    }
}
