//! DockPanel Plus: everything this fork adds on the agent side.
//!
//! Upstream moves fast, so the fork keeps its own code in this module and
//! reaches into upstream files only through a handful of one-line hooks (see
//! `docs/plus/UPSTREAM-SYNC.md`). Routes live under `/plus/...` and state under
//! [`ETC`] and [`VAR`], both inside paths the agent's sandbox already allows.

pub mod btapi;
pub mod btimport;
pub mod cron;
pub mod edge;
pub mod guard;
pub mod dbconf;
pub mod offsite;
pub mod ngx;
pub mod pages;
pub mod php;
pub mod predeploy;
pub mod vhost;
pub mod workers;
pub mod wp;

use std::io::{Read, Seek, SeekFrom};
use std::os::unix::fs::OpenOptionsExt;

use axum::{http::StatusCode, routing::get, Json, Router};

use crate::routes::AppState;

pub const VERSION: &str = "0.1.0";
pub const ETC: &str = "/etc/dockpanel/plus";
pub const VAR: &str = "/var/lib/dockpanel/plus";

pub type ApiErr = (StatusCode, Json<serde_json::Value>);

pub fn err(status: StatusCode, msg: &str) -> ApiErr {
    (status, Json(serde_json::json!({ "error": msg })))
}

/// Run a command the way the rest of the agent does and give back its stdout,
/// or the reason it failed in one string.
pub async fn run(binary: &str, args: &[&str], timeout_secs: u64) -> Result<String, String> {
    let mut cmd = crate::safe_cmd::safe_command(binary);
    cmd.args(args).kill_on_drop(true);
    match tokio::time::timeout(std::time::Duration::from_secs(timeout_secs), cmd.output()).await {
        Err(_) => Err(format!("{binary} 超过 {timeout_secs} 秒没有结束")),
        Ok(Err(e)) => Err(format!("无法执行 {binary}：{e}")),
        Ok(Ok(o)) if o.status.success() => Ok(String::from_utf8_lossy(&o.stdout).into_owned()),
        Ok(Ok(o)) => {
            let stderr = String::from_utf8_lossy(&o.stderr);
            let text = if stderr.trim().is_empty() { String::from_utf8_lossy(&o.stdout).into_owned() } else { stderr.into_owned() };
            let text = text.trim();
            if text.is_empty() {
                Err(format!("{binary} 以状态 {} 退出", o.status.code().unwrap_or(-1)))
            } else {
                let tail: String = text.chars().rev().take(1500).collect::<Vec<_>>().into_iter().rev().collect();
                Err(tail)
            }
        }
    }
}

/// Write through a temporary file and a rename, creating parent directories.
pub fn write_atomic(path: &str, bytes: &[u8], mode: u32) -> Result<(), String> {
    use std::io::Write;
    let p = std::path::Path::new(path);
    if let Some(dir) = p.parent() {
        std::fs::create_dir_all(dir).map_err(|e| format!("创建目录 {} 失败：{e}", dir.display()))?;
    }
    let tmp = format!("{path}.dpplus-tmp");
    let _ = std::fs::remove_file(&tmp);
    let res = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(mode)
        .open(&tmp)
        .and_then(|mut f| f.write_all(bytes).and_then(|_| f.sync_all()))
        .and_then(|_| std::fs::rename(&tmp, path));
    res.map_err(|e| {
        let _ = std::fs::remove_file(&tmp);
        format!("写入 {path} 失败：{e}")
    })
}

/// [`write_atomic`], skipped when the file already holds `bytes`. Returns
/// whether anything changed.
pub fn write_if_changed(path: &str, bytes: &[u8], mode: u32) -> Result<bool, String> {
    if std::fs::read(path).is_ok_and(|cur| cur == bytes) {
        return Ok(false);
    }
    write_atomic(path, bytes, mode).map(|_| true)
}

/// The last `max` bytes of a file as text, starting at a line boundary.
pub fn tail_file(path: &str, max: u64) -> String {
    let Ok(mut f) = std::fs::File::open(path) else { return String::new() };
    let len = f.metadata().map(|m| m.len()).unwrap_or(0);
    let cut = len > max;
    if cut {
        let _ = f.seek(SeekFrom::Start(len - max));
    }
    let mut buf = Vec::new();
    let _ = f.take(max).read_to_end(&mut buf);
    let text = String::from_utf8_lossy(&buf).into_owned();
    if cut {
        text.split_once('\n').map(|(_, rest)| rest.to_string()).unwrap_or(text)
    } else {
        text
    }
}

/// `--plus-*` command-line modes. `Some(code)` means the flag was handled and
/// the process should exit with it; `None` means it is not one of ours.
pub fn oneshot(argv: &[String]) -> Option<i32> {
    match argv.first().map(String::as_str) {
        Some("--plus-cron-run") => Some(match argv.get(1) {
            Some(id) => cron::run_oneshot(id),
            None => {
                eprintln!("usage: dockpanel-agent --plus-cron-run <task-id>");
                2
            }
        }),
        Some("--plus-version") => {
            println!("{VERSION}");
            Some(0)
        }
        _ => None,
    }
}

async fn info() -> Json<serde_json::Value> {
    Json(serde_json::json!({
        "plus": VERSION,
        "agent": env!("CARGO_PKG_VERSION"),
        "features": ["vhost", "php-legacy", "cron", "edge", "pages", "guard", "workers", "bt-import", "bt-api", "offsite"],
    }))
}

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/plus/info", get(info))
        .merge(vhost::router())
        .merge(php::router())
        .merge(cron::router())
        .merge(edge::router())
        .merge(pages::router())
        .merge(guard::router())
        .merge(workers::router())
        .merge(btimport::router())
        .merge(btapi::router())
        .merge(offsite::router())
        .merge(dbconf::router())
}

/// Background work started with the daemon.
pub async fn startup() {
    for d in [ETC, VAR] {
        if let Err(e) = std::fs::create_dir_all(d) {
            tracing::warn!("plus: cannot create {d}: {e}");
        }
    }
    // Where BaoTa bundles are dropped: private, and outside every web root.
    if std::fs::create_dir_all(btimport::INBOX).is_ok() {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(btimport::INBOX, std::fs::Permissions::from_mode(0o700));
    }
    tokio::spawn(edge::health_loop());
    tokio::spawn(guard::log_trim_loop());
    // Where a NAS gets mounted for off-site backups.
    let _ = std::fs::create_dir_all(offsite::NAS_ROOT);
    tokio::spawn(offsite::sync_loop());
    tracing::info!("DockPanel Plus {VERSION} ready");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tail_starts_on_a_line_boundary() {
        let dir = std::env::temp_dir().join(format!("dpplus-tail-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let p = dir.join("t.log");
        std::fs::write(&p, "first line\nsecond line\nthird\n").unwrap();
        assert_eq!(tail_file(p.to_str().unwrap(), 1000), "first line\nsecond line\nthird\n");
        assert_eq!(tail_file(p.to_str().unwrap(), 12), "third\n");
        assert_eq!(tail_file("/nonexistent/x", 10), "");
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn atomic_write_replaces_and_reports_changes() {
        let dir = std::env::temp_dir().join(format!("dpplus-write-{}", std::process::id()));
        let p = dir.join("deep/er/file.conf");
        let p = p.to_str().unwrap();
        assert!(write_if_changed(p, b"one", 0o600).unwrap());
        assert!(!write_if_changed(p, b"one", 0o600).unwrap());
        assert!(write_if_changed(p, b"two", 0o600).unwrap());
        assert_eq!(std::fs::read(p).unwrap(), b"two");
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn only_plus_flags_are_claimed() {
        assert_eq!(oneshot(&["--print-unit".to_string()]), None);
        assert_eq!(oneshot(&[]), None);
        assert_eq!(oneshot(&["--plus-cron-run".to_string()]), Some(2));
    }
}
