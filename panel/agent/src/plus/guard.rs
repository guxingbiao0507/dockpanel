//! Process guard: keep a command running (a Jar, a Node app, a queue worker…)
//! and bring it back when it dies. Each one is a systemd service
//! `dpplus-guard-{id}`; its output goes to `/var/log/dpplus/guard/{id}.log`.

use axum::{
    extract::{Path, Query},
    http::StatusCode,
    routing::{get, post, put},
    Json, Router,
};
use serde::{Deserialize, Serialize};

use super::{err, run, ApiErr};
use crate::routes::AppState;

const UNIT_DIR: &str = "/etc/systemd/system";
const LOG_DIR: &str = "/var/log/dpplus/guard";

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(default)]
pub struct Guard {
    pub id: String,
    pub name: String,
    /// Run through `/bin/bash -c`, so pipes and `&&` behave as typed.
    pub command: String,
    pub cwd: String,
    pub user: String,
    /// `KEY=value` lines.
    pub env: Vec<String>,
    pub enabled: bool,
    /// Seconds to wait before starting it again after it exits.
    pub restart_secs: u32,
    /// Stop restarting after this many failures in ten minutes (0 = never give up).
    pub max_restarts: u32,
    /// 0 = no limit.
    pub memory_mb: u32,
}

impl Default for Guard {
    fn default() -> Self {
        Self { id: String::new(), name: String::new(), command: String::new(), cwd: String::new(), user: "root".into(), env: Vec::new(), enabled: true, restart_secs: 3, max_restarts: 0, memory_mb: 0 }
    }
}

fn def_file(id: &str) -> String {
    format!("{}/guard/{id}.json", super::ETC)
}
/// The variables, readable by root alone: a unit file, and what `systemctl show`
/// tells about it, can be read by every account on the machine.
fn env_file(id: &str) -> String {
    format!("{}/guard/{id}.env", super::ETC)
}
fn unit(id: &str) -> String {
    format!("dpplus-guard-{id}.service")
}
fn log_file(id: &str) -> String {
    format!("{LOG_DIR}/{id}.log")
}
fn valid_id(id: &str) -> bool {
    (6..=40).contains(&id.len()) && id.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit())
}
fn user_exists(user: &str) -> bool {
    std::fs::read_to_string("/etc/passwd").map(|p| p.lines().any(|l| l.split(':').next() == Some(user))).unwrap_or(false)
}

fn validate(g: &Guard) -> Result<(), String> {
    if !valid_id(&g.id) {
        return Err("编号不合法".into());
    }
    if g.name.trim().is_empty() || g.name.len() > 100 || g.name.chars().any(|c| c.is_control()) {
        return Err("请填写名称".into());
    }
    let cmd = g.command.trim();
    if cmd.is_empty() || cmd.len() > 4000 || cmd.chars().any(|c| c == '\0' || c == '\n' || c == '\r') {
        return Err("请填写启动命令（单行）".into());
    }
    if !g.cwd.is_empty() && !(g.cwd.starts_with('/') && !g.cwd.contains("..") && !g.cwd.chars().any(|c| c.is_control() || c == '"' || c == '\\') && std::path::Path::new(&g.cwd).is_dir()) {
        return Err(format!("运行目录不存在：{}", g.cwd));
    }
    if !g.user.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '.')) || g.user.is_empty() || !user_exists(&g.user) {
        return Err(format!("系统里没有这个用户：{}", g.user));
    }
    if g.env.len() > 100 {
        return Err("环境变量太多".into());
    }
    for e in &g.env {
        let Some((k, v)) = e.split_once('=') else { return Err(format!("环境变量需要是 KEY=value 的形式：{e}")) };
        let key_ok = !k.is_empty() && k.chars().all(|c| c.is_ascii_alphanumeric() || c == '_') && !k.starts_with(|c: char| c.is_ascii_digit());
        if !key_ok || v.len() > 4000 || v.chars().any(|c| c.is_control()) {
            return Err(format!("环境变量不合法：{k}"));
        }
    }
    if !(1..=3600).contains(&g.restart_secs) {
        return Err("重启间隔需在 1 – 3600 秒之间".into());
    }
    Ok(())
}

/// In an `EnvironmentFile` nothing is expanded; inside quotes only `"` and `\\`
/// need a backslash.
fn env_text(g: &Guard) -> String {
    g.env.iter().filter_map(|e| e.split_once('=')).map(|(k, v)| format!("{k}=\"{}\"\n", v.replace('\\', "\\\\").replace('"', "\\\""))).collect()
}

/// Put the unit and its variables in place.
fn write_unit(g: &Guard) -> Result<(), String> {
    if g.env.is_empty() {
        let _ = std::fs::remove_file(env_file(&g.id));
    } else {
        super::write_atomic(&env_file(&g.id), env_text(g).as_bytes(), 0o600)?;
    }
    super::write_atomic(&format!("{UNIT_DIR}/{}", unit(&g.id)), unit_text(g).as_bytes(), 0o644)
}

/// Units written before the variables had a file of their own still carry them.
/// A running process is not touched: it has its variables already.
pub async fn move_env_out_of_units() {
    let mut moved = false;
    for g in all() {
        let old = std::fs::read_to_string(format!("{UNIT_DIR}/{}", unit(&g.id))).unwrap_or_default();
        if old.lines().any(|l| l.starts_with("Environment=")) {
            match write_unit(&g) {
                Ok(()) => moved = true,
                Err(e) => tracing::warn!("plus: the variables of guarded process {} are still in its unit file: {e}", g.id),
            }
        }
    }
    if moved {
        let _ = run("systemctl", &["daemon-reload"], 60).await;
    }
}

/// systemd unit files expand `%` and `$`; a quoted value needs `"` and `\` escaped.
fn quote(s: &str) -> String {
    format!("\"{}\"", s.replace('\\', "\\\\").replace('"', "\\\"").replace('%', "%%").replace('$', "$$"))
}

fn unit_text(g: &Guard) -> String {
    let mut s = format!("[Unit]\nDescription=DockPanel Plus guarded process {}\nAfter=network-online.target\n", g.id);
    if g.max_restarts > 0 {
        s.push_str(&format!("StartLimitIntervalSec=600\nStartLimitBurst={}\n", g.max_restarts));
    } else {
        s.push_str("StartLimitIntervalSec=0\n");
    }
    s.push_str(&format!("\n[Service]\nType=simple\nUser={}\n", g.user));
    if !g.cwd.is_empty() {
        s.push_str(&format!("WorkingDirectory={}\n", g.cwd));
    }
    if !g.env.is_empty() {
        s.push_str(&format!("EnvironmentFile={}\n", env_file(&g.id)));
    }
    s.push_str(&format!("ExecStart=/bin/bash -c {}\n", quote(g.command.trim())));
    s.push_str(&format!("Restart=always\nRestartSec={}\nKillMode=control-group\nTimeoutStopSec=30\n", g.restart_secs));
    if g.memory_mb > 0 {
        s.push_str(&format!("MemoryMax={}M\n", g.memory_mb));
    }
    s.push_str(&format!("StandardOutput=append:{0}\nStandardError=append:{0}\n\n[Install]\nWantedBy=multi-user.target\n", log_file(&g.id)));
    s
}

fn load(id: &str) -> Option<Guard> {
    serde_json::from_str(&std::fs::read_to_string(def_file(id)).ok()?).ok()
}

async fn props(id: &str) -> serde_json::Value {
    let out = run("systemctl", &["show", &unit(id), "-p", "ActiveState", "-p", "SubState", "-p", "MainPID", "-p", "NRestarts", "-p", "ActiveEnterTimestamp", "-p", "MemoryCurrent", "-p", "Result", "--no-pager"], 20)
        .await
        .unwrap_or_default();
    let get = |k: &str| out.lines().find_map(|l| l.strip_prefix(&format!("{k}="))).unwrap_or("").to_string();
    serde_json::json!({
        "active": get("ActiveState"), "sub": get("SubState"), "pid": get("MainPID").parse::<u64>().unwrap_or(0),
        "restarts": get("NRestarts").parse::<u64>().unwrap_or(0), "since": get("ActiveEnterTimestamp"),
        "memory_bytes": get("MemoryCurrent").parse::<u64>().unwrap_or(0), "result": get("Result"),
    })
}

fn all() -> Vec<Guard> {
    let mut v: Vec<Guard> = std::fs::read_dir(format!("{}/guard", super::ETC))
        .map(|rd| rd.flatten().filter_map(|e| e.file_name().to_string_lossy().strip_suffix(".json").map(str::to_string)).filter_map(|id| load(&id)).collect())
        .unwrap_or_default();
    v.sort_by(|a, b| a.name.cmp(&b.name));
    v
}

async fn list() -> Json<serde_json::Value> {
    let mut out = Vec::new();
    for g in &all() {
        out.push(serde_json::json!({ "guard": g, "state": props(&g.id).await }));
    }
    Json(serde_json::json!({ "guards": out }))
}

async fn upsert(Path(id): Path<String>, Json(mut g): Json<Guard>) -> Result<Json<serde_json::Value>, ApiErr> {
    g.id = id;
    g.env = g.env.iter().map(|e| e.trim().to_string()).filter(|e| !e.is_empty()).collect();
    validate(&g).map_err(|e| err(StatusCode::BAD_REQUEST, &e))?;
    let fail = |e: String| err(StatusCode::UNPROCESSABLE_ENTITY, &e);
    super::private_dir(super::LOGS).and_then(|_| std::fs::create_dir_all(LOG_DIR)).map_err(|e| fail(e.to_string()))?;
    write_unit(&g).map_err(fail)?;
    super::write_atomic(&def_file(&g.id), serde_json::to_string_pretty(&g).unwrap_or_default().as_bytes(), 0o600).map_err(fail)?;
    run("systemctl", &["daemon-reload"], 60).await.map_err(fail)?;
    if g.enabled {
        run("systemctl", &["enable", &unit(&g.id)], 60).await.map_err(fail)?;
        // A process that used up its restarts is refused even a manual one until
        // the count is cleared, and saving a fixed command is just that moment.
        let _ = run("systemctl", &["reset-failed", &unit(&g.id)], 20).await;
        run("systemctl", &["restart", &unit(&g.id)], 90).await.map_err(|e| err(StatusCode::UNPROCESSABLE_ENTITY, &format!("启动失败：{e}")))?;
    } else {
        let _ = run("systemctl", &["disable", "--now", &unit(&g.id)], 90).await;
    }
    // A command that dies at once is still "started" for systemd; say so.
    tokio::time::sleep(std::time::Duration::from_millis(1500)).await;
    Ok(Json(serde_json::json!({ "ok": true, "state": props(&g.id).await })))
}

fn need(id: &str) -> Result<Guard, ApiErr> {
    valid_id(id).then(|| load(id)).flatten().ok_or_else(|| err(StatusCode::NOT_FOUND, "没有这个守护进程"))
}

async fn action(Path((id, what)): Path<(String, String)>) -> Result<Json<serde_json::Value>, ApiErr> {
    let g = need(&id)?;
    let verb = match what.as_str() {
        "start" | "stop" | "restart" => what.as_str(),
        _ => return Err(err(StatusCode::BAD_REQUEST, "不支持的操作")),
    };
    if verb != "stop" {
        let _ = run("systemctl", &["reset-failed", &unit(&g.id)], 20).await;
    }
    run("systemctl", &[verb, &unit(&g.id)], 90).await.map_err(|e| err(StatusCode::UNPROCESSABLE_ENTITY, &e))?;
    tokio::time::sleep(std::time::Duration::from_millis(800)).await;
    Ok(Json(serde_json::json!({ "ok": true, "state": props(&g.id).await })))
}

#[derive(Deserialize)]
struct LogQuery {
    #[serde(default)]
    bytes: Option<u64>,
}

async fn log(Path(id): Path<String>, Query(q): Query<LogQuery>) -> Result<Json<serde_json::Value>, ApiErr> {
    let g = need(&id)?;
    Ok(Json(serde_json::json!({ "log": super::tail_file(&log_file(&g.id), q.bytes.unwrap_or(64 * 1024).min(1024 * 1024)) })))
}

async fn remove(Path(id): Path<String>) -> Result<Json<serde_json::Value>, ApiErr> {
    let g = need(&id)?;
    let _ = run("systemctl", &["disable", "--now", &unit(&g.id)], 90).await;
    for f in [format!("{UNIT_DIR}/{}", unit(&g.id)), def_file(&g.id), env_file(&g.id), log_file(&g.id), format!("{}.1", log_file(&g.id))] {
        let _ = std::fs::remove_file(f);
    }
    let _ = run("systemctl", &["daemon-reload"], 60).await;
    let _ = run("systemctl", &["reset-failed", &unit(&g.id)], 20).await;
    Ok(Json(serde_json::json!({ "ok": true })))
}

/// Keep each log under 20 MB: copy the tail aside and truncate in place, which
/// is safe while the service holds the file open in append mode.
pub async fn log_trim_loop() {
    loop {
        tokio::time::sleep(std::time::Duration::from_secs(600)).await;
        let _ = tokio::task::spawn_blocking(super::php::trim_logs).await;
        let Ok(rd) = std::fs::read_dir(LOG_DIR) else { continue };
        for e in rd.flatten() {
            let p = e.path();
            if p.extension().and_then(|x| x.to_str()) != Some("log") || e.metadata().map(|m| m.len()).unwrap_or(0) < 20 * 1024 * 1024 {
                continue;
            }
            let Some(path) = p.to_str() else { continue };
            let tail = super::tail_file(path, 2 * 1024 * 1024);
            let _ = std::fs::write(format!("{path}.1"), tail);
            let _ = std::fs::OpenOptions::new().write(true).truncate(true).open(&p);
        }
    }
}

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/plus/guard", get(list))
        .route("/plus/guard/{id}", put(upsert).delete(remove))
        .route("/plus/guard/{id}/log", get(log))
        .route("/plus/guard/{id}/{action}", post(action))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample() -> Guard {
        Guard { id: "guard00001".into(), name: "api".into(), command: "java -jar app.jar --port=$PORT 100%".into(), env: vec!["PORT=8080".into(), "MSG=a \"b\"".into()], ..Default::default() }
    }

    #[test]
    fn unit_escapes_what_systemd_would_expand() {
        let u = unit_text(&sample());
        assert!(u.contains("ExecStart=/bin/bash -c \"java -jar app.jar --port=$$PORT 100%%\"\n"), "{u}");
        assert!(u.contains("EnvironmentFile=/etc/dockpanel/plus/guard/guard00001.env\n"));
        assert!(!u.contains("8080") && !u.contains("MSG"), "a variable is in the world-readable unit: {u}");
        assert!(!unit_text(&Guard { env: vec![], ..sample() }).contains("Environment"));
        assert!(u.contains("Restart=always") && u.contains("StartLimitIntervalSec=0") && !u.contains("MemoryMax"));
        let limited = unit_text(&Guard { max_restarts: 5, memory_mb: 512, ..sample() });
        assert!(limited.contains("StartLimitBurst=5") && limited.contains("MemoryMax=512M"));
    }

    #[test]
    fn variables_are_quoted_for_an_environment_file() {
        let g = Guard { env: vec!["A=a \"b\" c\\d".into(), "B=100% $HOME #x".into(), "C=x=y".into(), "D=".into()], ..sample() };
        assert_eq!(env_text(&g), "A=\"a \\\"b\\\" c\\\\d\"\nB=\"100% $HOME #x\"\nC=\"x=y\"\nD=\"\"\n");
    }

    #[test]
    fn bad_definitions_are_refused() {
        validate(&sample()).unwrap();
        for bad in [
            Guard { command: "a\nExecStartPre=/bin/evil".into(), ..sample() },
            Guard { command: " ".into(), ..sample() },
            Guard { user: "nosuchuser_dpplus".into(), ..sample() },
            Guard { user: "root\nUser=x".into(), ..sample() },
            Guard { cwd: "/nonexistent-dpplus".into(), ..sample() },
            Guard { env: vec!["1BAD=x".into()], ..sample() },
            Guard { env: vec!["A=b\nExecStart=x".into()], ..sample() },
            Guard { restart_secs: 0, ..sample() },
            Guard { id: "../x".into(), ..sample() },
        ] {
            assert!(validate(&bad).is_err(), "{bad:?}");
        }
    }
}
