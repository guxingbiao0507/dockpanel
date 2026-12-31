//! DockPanel Plus: everything this fork adds on the agent side.
//!
//! Upstream moves fast, so the fork keeps its own code in this module and
//! reaches into upstream files only through a handful of one-line hooks (see
//! `docs/plus/UPSTREAM-SYNC.md`). Routes live under `/plus/...` and state under
//! [`ETC`] and [`VAR`], both inside paths the agent's sandbox already allows.

pub mod btapi;
pub mod btimport;
pub mod caches;
pub mod cron;
pub mod domains;
pub mod edge;
pub mod geo;
pub mod guard;
pub mod dbconf;
pub mod disks;
pub mod probe;
pub mod exec;
pub mod offsite;
pub mod own;
pub mod monitor;
pub mod names;
pub mod ngx;
mod panelweb;
pub mod pages;
pub mod panelpin;
pub mod php;
pub mod predeploy;
pub mod realip;
pub mod risk;
pub mod token;
pub mod vhost;
pub mod waf;
pub mod workers;
pub mod wp;

use std::io::{Read, Seek, SeekFrom};
use std::os::unix::fs::OpenOptionsExt;

use axum::{http::StatusCode, routing::get, Json, Router};

use crate::routes::AppState;

/// A terminal nobody types in and nothing is printed in ends after this long.
const TERM_IDLE: std::time::Duration = std::time::Duration::from_secs(30 * 60);
/// Output alone keeps a terminal open this long after the last key: long enough
/// for an import or an upgrade that was started and left to run, not for a
/// `top` somebody walked away from to hold a root shell open all day.
const TERM_UNATTENDED: std::time::Duration = std::time::Duration::from_secs(4 * 3600);
/// However busy, no terminal outlives this.
const TERM_MAX: std::time::Duration = std::time::Duration::from_secs(8 * 3600);
/// What the terminal says when one of the three ran out.
pub const TERM_ENDED: &str = "\r\n\x1b[1;33m● 终端已断开：30 分钟没有输入和输出，或 4 小时没有按键，或已连接满 8 小时。重新连接即可继续。\x1b[0m\r\n\x1b[33m  Session ended: idle for 30 minutes, no key for 4 hours, or open for 8 hours. Reconnect to continue.\x1b[0m\r\n";

/// Upstream ends every terminal thirty minutes after it was opened, in the
/// middle of whatever runs in it: an upgrade or a database import started
/// there dies with the shell. Here the thirty minutes count from the last key
/// or the last output; output without a key counts for [`TERM_UNATTENDED`]; and
/// [`TERM_MAX`] is the end in any case.
pub fn term_alive(deadline: &mut tokio::time::Instant, started: std::time::Instant, last_key: &mut std::time::Instant, key: bool) {
    if key {
        *last_key = std::time::Instant::now();
    }
    let left = TERM_IDLE.min(TERM_MAX.saturating_sub(started.elapsed())).min(TERM_UNATTENDED.saturating_sub(last_key.elapsed()));
    *deadline = tokio::time::Instant::now() + left;
}

pub const VERSION: &str = "0.1.0";
pub const ETC: &str = "/etc/dockpanel/plus";
pub const VAR: &str = "/var/lib/dockpanel/plus";
/// What scheduled tasks and guarded processes print.
pub const LOGS: &str = "/var/log/dpplus";

/// How long a MySQL dump may take to load. Upstream's ten minutes is less than a
/// large shop needs when it is moved over.
pub const DB_RESTORE_SECS: u64 = 3600;

/// What this program calls itself: the Plus release it was built as
/// (`2.273.4-plus.1`, set by `scripts/plus/release/build.sh`), or upstream's
/// version when it was built by hand. Two Plus releases can share an upstream
/// version, so the crate's own version cannot tell whether an update landed.
pub fn running() -> &'static str {
    match option_env!("DPPLUS_VERSION") {
        Some(v) if !v.is_empty() => v,
        _ => env!("CARGO_PKG_VERSION"),
    }
}

/// `v2.273.4-plus.1`, with or without the `v`. It ends up in a download path.
pub fn is_release(v: &str) -> bool {
    let num = |s: &str| !s.is_empty() && s.len() <= 9 && s.bytes().all(|b| b.is_ascii_digit());
    let v = v.strip_prefix('v').unwrap_or(v);
    v.split_once("-plus.").is_some_and(|(core, n)| num(n) && core.split('.').count() == 3 && core.split('.').all(num))
}

/// The address the panel says this build's releases are at. Encrypted, except on this machine.
pub fn is_download_url(u: &str) -> bool {
    let host = u.strip_prefix("https://").or_else(|| u.strip_prefix("http://").filter(|r| ["127.0.0.1", "localhost"].contains(&r.split([':', '/']).next().unwrap_or(""))));
    host.is_some_and(|r| !r.is_empty() && u.len() <= 300 && u.bytes().all(|b| b.is_ascii_alphanumeric() || b".:/-_~".contains(&b)))
}

/// Only this fork's own releases, from the address the panel gives: with
/// upstream's program everything in this module is gone. The agent's own timer
/// has no address and is refused here.
pub fn may_self_update(target: &str, url: Option<&str>) -> Result<String, String> {
    match url {
        Some(u) if is_release(target) && is_download_url(u) => Ok(u.trim_end_matches('/').to_string()),
        Some(_) if is_release(target) => Err("下载地址不对：必须是 https".into()),
        _ => Err("这是 Plus 版的节点程序，只能升级到 Plus 版本，换成原版会让 Plus 功能全部消失，所以没有执行。请在面板的「面板更新」里升级".into()),
    }
}

/// Others may pass through this directory; what they may read in it does not change.
fn let_through(dir: &std::path::Path) -> std::io::Result<()> {
    use std::os::unix::fs::PermissionsExt;
    let mode = std::fs::metadata(dir)?.permissions().mode();
    if mode & 0o011 == 0o011 {
        return Ok(());
    }
    std::fs::set_permissions(dir, std::fs::Permissions::from_mode(mode | 0o011))
}

/// Is an updater still at work? The agent forgets the one that restarted it,
/// while that one is still checking the new program and may put the old one back.
pub async fn updater_running() -> bool {
    run("systemctl", &["list-units", "--plain", "--no-legend", "--state=active,activating", "dockpanel-agent-update-*"], 15).await.is_ok_and(|out| !out.trim().is_empty())
}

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

/// Whether there really is no container of that name, as opposed to a Docker that
/// does not answer.
pub async fn container_gone(name: &str) -> bool {
    run("docker", &["ps", "-a", "--format", "{{.Names}}"], 30).await.is_ok_and(|o| !o.lines().any(|l| l.trim() == name))
}

/// Write through a temporary file and a rename, creating parent directories.
pub fn write_atomic(path: &str, bytes: &[u8], mode: u32) -> Result<(), String> {
    write_atomic_as(path, bytes, mode, None)
}

/// [`write_atomic`] for a file that belongs to another account. It is that
/// account's from the moment it appears under its name.
pub fn write_atomic_as(path: &str, bytes: &[u8], mode: u32, owner: Option<(u32, u32)>) -> Result<(), String> {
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
        .and_then(|mut f| {
            f.write_all(bytes)?;
            if let Some((uid, gid)) = owner {
                std::os::unix::fs::fchown(&f, Some(uid), Some(gid))?;
            }
            f.sync_all()
        })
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

/// A certificate and key put in place for a trial. nginx only sees them on a
/// reload, so a change here needs one even when the config text is the same.
pub struct CertPair {
    files: Vec<(String, u32, Option<Vec<u8>>)>,
    pub changed: bool,
}

impl CertPair {
    /// Write the pair (an empty certificate leaves the files alone).
    pub fn put(crt: &str, key: &str, cert_pem: &str, key_pem: &str) -> Result<Self, String> {
        let mut me = Self { files: Vec::new(), changed: false };
        if cert_pem.trim().is_empty() {
            return Ok(me);
        }
        for (path, pem, mode) in [(crt, cert_pem, 0o644), (key, key_pem, 0o600)] {
            me.files.push((path.to_string(), mode, std::fs::read(path).ok()));
            match write_if_changed(path, format!("{}\n", pem.trim()).as_bytes(), mode) {
                Ok(c) => me.changed |= c,
                Err(e) => {
                    me.undo();
                    return Err(e);
                }
            }
        }
        Ok(me)
    }

    /// Put back what was there before.
    pub fn undo(&self) {
        for (path, mode, old) in &self.files {
            match old {
                Some(b) => {
                    let _ = write_if_changed(path, b, *mode);
                }
                None => {
                    let _ = std::fs::remove_file(path);
                }
            }
        }
    }
}

/// Put an nginx file and its certificate in place, keeping them only if nginx
/// accepts both and reloads. The error is nginx's own, already cut to size.
pub async fn install_nginx(conf: &str, text: &str, cert: &CertPair) -> Result<(), String> {
    use crate::services::nginx as upstream;
    let prev = std::fs::read_to_string(conf).ok();
    if prev.as_deref() == Some(text) && !cert.changed {
        return Ok(());
    }
    let undo = || {
        upstream::restore_or_remove(conf, prev.as_deref());
        cert.undo();
    };
    if let Err(e) = write_atomic(conf, text.as_bytes(), 0o644) {
        undo();
        return Err(e);
    }
    let refused = match upstream::test_config().await {
        Ok(o) if o.success => None,
        Ok(o) => {
            let lines: Vec<&str> = o.stderr.lines().filter(|l| l.contains("[emerg]") || l.contains("[alert]")).collect();
            let t = if lines.is_empty() { o.stderr.trim().to_string() } else { lines.join("\n") };
            Some(format!("nginx 配置检查未通过，未做任何改动：\n{}", t.chars().take(2000).collect::<String>()))
        }
        Err(e) => Some(format!("无法运行 nginx -t：{e}")),
    };
    if let Some(why) = refused {
        undo();
        return Err(why);
    }
    if let Err(e) = upstream::reload().await {
        undo();
        let _ = upstream::reload().await;
        return Err(format!("nginx 重载失败，已恢复：{e}"));
    }
    Ok(())
}

/// A directory only root can enter.
pub fn private_dir(path: &str) -> std::io::Result<()> {
    std::fs::create_dir_all(path)?;
    std::fs::set_permissions(path, std::os::unix::fs::PermissionsExt::from_mode(0o700))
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

/// An nginx `map` that sets `var` to 1 for a request that carries a login or
/// session cookie, unless it is for a static file. What such a visitor is shown
/// may be theirs alone, so it is neither stored in a shared cache nor answered
/// from one.
pub fn login_map(var: &str) -> String {
    format!(
        "map \"$uri|$http_cookie\" ${var} {{ default 0; \"~*^[^|]*\\.(?:css|js|mjs|map|png|jpe?g|gif|webp|avif|svg|ico|bmp|woff2?|ttf|otf|eot|mp3|mp4|webm)\\|\" 0; \"~*[|;] *[^=;|]*(?:sess|sid|login|logged|auth|token|jwt|remember)[^=;]*=\" 1; }}"
    )
}

/// How this host's nginx is told to speak HTTP/2.
#[derive(Clone, Copy, PartialEq, Debug)]
enum Http2 {
    No,
    /// `listen … http2`, before 1.25.1.
    Listen,
    /// `http2 on;`
    Directive,
}

/// Read from the output of `nginx -V`.
fn http2_of(v: &str) -> Http2 {
    if !v.contains("--with-http_v2_module") {
        return Http2::No;
    }
    let text = v.split("nginx/").nth(1).and_then(|r| r.split(|c: char| !(c.is_ascii_digit() || c == '.')).next()).unwrap_or("");
    let n: Vec<u32> = text.split('.').filter_map(|x| x.parse().ok()).collect();
    if n.as_slice() >= [1, 25, 1].as_slice() { Http2::Directive } else { Http2::Listen }
}

fn http2() -> Http2 {
    static H: std::sync::OnceLock<Http2> = std::sync::OnceLock::new();
    *H.get_or_init(|| {
        if cfg!(test) {
            return Http2::No;
        }
        let out = std::process::Command::new("nginx").arg("-V").env("PATH", "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin").output();
        out.map(|o| http2_of(&String::from_utf8_lossy(&o.stderr))).unwrap_or(Http2::No)
    })
}

/// The `listen` lines of a server, on the address the ordinary sites use.
pub fn listen(port: u16, ssl: bool, ip: &str) -> String {
    listen_with(port, ssl, ip, if ssl { http2() } else { Http2::No })
}

fn listen_with(port: u16, ssl: bool, ip: &str, h2: Http2) -> String {
    let tail = match (ssl, h2) {
        (false, _) => "",
        (true, Http2::Listen) => " ssl http2",
        (true, _) => " ssl",
    };
    let at = if ip.is_empty() { String::new() } else { format!("{ip}:") };
    let on = if ssl && h2 == Http2::Directive { "    http2 on;\n" } else { "" };
    format!("    listen {at}{port}{tail};\n    listen [::]:{port}{tail};\n{on}")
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
        "features": ["vhost", "php-legacy", "cron", "edge", "pages", "guard", "workers", "bt-import", "bt-api", "offsite", "waf", "monitor"],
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
        .merge(realip::router())
        .merge(waf::router())
        .merge(geo::router())
        .merge(monitor::router())
        .merge(risk::router())
        .merge(disks::router())
        .merge(probe::router())
        .merge(exec::router())
}

/// Background work started with the daemon.
pub async fn startup() {
    for d in [ETC, VAR] {
        if let Err(e) = std::fs::create_dir_all(d) {
            tracing::warn!("plus: cannot create {d}: {e}");
        }
    }
    // An updater from before this was fixed left the directory above closed to nginx.
    if let Some(up) = std::path::Path::new(VAR).parent() {
        if let Err(e) = let_through(up) {
            tracing::warn!("plus: {} is still closed to nginx: {e}", up.display());
        }
    }
    // What tasks and guarded processes print may hold anything, and the last lines
    // of it are kept with their results: no business of the sites' accounts.
    for d in [LOGS.to_string(), format!("{VAR}/cron"), format!("{VAR}/offsite"), monitor::DIR.to_string()] {
        if let Err(e) = private_dir(&d) {
            tracing::warn!("plus: {d} is still open to other accounts: {e}");
        }
    }
    // Where BaoTa bundles are dropped: private, and outside every web root.
    if std::fs::create_dir_all(btimport::INBOX).is_ok() {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(btimport::INBOX, std::fs::Permissions::from_mode(0o700));
    }
    workers::lock_down();
    tokio::spawn(guard::move_env_out_of_units());
    tokio::spawn(cron::watch_loop());
    tokio::spawn(async {
        workers::upgrade_runtime().await;
        workers::keep_running_loop().await;
    });
    tokio::spawn(caches::sweep_loop());
    tokio::spawn(async {
        // What an earlier version rendered, rendered again: an update of the
        // agent reaches sites that nobody saves or publishes.
        tokio::time::sleep(std::time::Duration::from_secs(20)).await;
        panelweb::refresh().await;
        waf::refresh().await;
        edge::refresh().await;
        pages::refresh().await;
        vhost::refresh().await;
    });
    tokio::spawn(monitor::collect_loop());
    tokio::spawn(names::watch_loop());
    tokio::spawn(edge::health_loop());
    tokio::spawn(guard::log_trim_loop());
    tokio::spawn(php::keep_running_loop());
    // Where a NAS gets mounted for off-site backups.
    let _ = std::fs::create_dir_all(offsite::NAS_ROOT);
    tokio::spawn(offsite::sync_loop());
    tracing::info!("DockPanel Plus {VERSION} ready");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn a_terminal_in_use_is_not_cut_off_and_none_lives_for_ever() {
        let secs = std::time::Duration::from_secs;
        let left = |d: tokio::time::Instant| d - tokio::time::Instant::now();
        let (mut deadline, mut key) = (tokio::time::Instant::now(), std::time::Instant::now());
        // Just opened and something happened: thirty minutes from now.
        term_alive(&mut deadline, std::time::Instant::now(), &mut key, true);
        assert!(left(deadline) > secs(29 * 60) && left(deadline) <= TERM_IDLE + secs(1));
        let ago = |d: std::time::Duration| std::time::Instant::now().checked_sub(d);
        // Open for almost eight hours: only what is left of the eight.
        if let Some(long_ago) = ago(TERM_MAX - secs(120)) {
            term_alive(&mut deadline, long_ago, &mut key, true);
            assert!(left(deadline) <= secs(120));
        }
        // Output keeps coming but nobody touched a key for almost four hours:
        // what is left of the four, and a key gives the thirty minutes back.
        if let (Some(opened), Some(typed)) = (ago(secs(5 * 3600)), ago(TERM_UNATTENDED - secs(60))) {
            let mut key = typed;
            term_alive(&mut deadline, opened, &mut key, false);
            assert!(left(deadline) <= secs(60));
            term_alive(&mut deadline, opened, &mut key, true);
            assert!(left(deadline) > secs(29 * 60));
        }
    }

    #[test]
    fn this_agent_only_moves_to_this_forks_releases_from_an_encrypted_address() {
        let (v, u) = ("v2.273.4-plus.2", "https://a.example/dl/");
        assert_eq!(may_self_update(v, Some(u)).unwrap(), "https://a.example/dl");
        assert!(may_self_update("2.273.4-plus.2", Some("http://127.0.0.1:8099")).is_ok());
        // No address is what the agent's own timer has.
        assert!(may_self_update(v, None).unwrap_err().contains("Plus 功能全部消失"));
        for bad in ["v9.9.9", "v9.9.9-rc.1", "", "v1.2.3-plus.", "v1.2.3-plus.1/../x", "v1.2-plus.1", "v1.2.3-plus.1 x"] {
            assert!(may_self_update(bad, Some(u)).is_err(), "{bad}");
        }
        for bad in ["", "https://", "http://a.example/dl", "http://localhost@a.example", "https://a.example/x y", "https://a.example/$(id)", "https://a.example/\"x"] {
            assert!(may_self_update(v, Some(bad)).is_err(), "{bad}");
        }
    }

    #[test]
    fn a_directory_an_updater_closed_can_be_passed_through_again_but_not_listed() {
        use std::os::unix::fs::PermissionsExt;
        let dir = std::env::temp_dir().join(format!("dpplus-through-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        for (was, want) in [(0o700, 0o711), (0o750, 0o751), (0o755, 0o755)] {
            std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(was)).unwrap();
            let_through(&dir).unwrap();
            assert_eq!(std::fs::metadata(&dir).unwrap().permissions().mode() & 0o777, want);
        }
        std::fs::remove_dir(&dir).unwrap();
    }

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
    fn a_new_certificate_counts_as_a_change_and_can_be_taken_back() {
        let dir = std::env::temp_dir().join(format!("dpplus-cert-{}", std::process::id()));
        let (crt, key) = (dir.join("a.crt"), dir.join("a.key"));
        let (crt, key) = (crt.to_str().unwrap(), key.to_str().unwrap());
        assert!(!CertPair::put(crt, key, "", "").unwrap().changed);
        let first = CertPair::put(crt, key, "CERT A", "KEY A").unwrap();
        assert!(first.changed);
        assert!(!CertPair::put(crt, key, "CERT A\n", "KEY A").unwrap().changed);
        let second = CertPair::put(crt, key, "CERT B", "KEY A").unwrap();
        assert!(second.changed);
        second.undo();
        assert_eq!(std::fs::read_to_string(crt).unwrap(), "CERT A\n");
        first.undo();
        assert!(!std::path::Path::new(crt).exists() && !std::path::Path::new(key).exists());
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn the_login_map_is_complete_and_puts_files_first() {
        // What nginx makes of the patterns is checked by the node test t4_edge.
        let m = login_map("dpp_login_x");
        crate::plus::ngx::scan(&m).expect("balanced");
        assert!(m.starts_with("map \"$uri|$http_cookie\" $dpp_login_x { default 0; "));
        assert!(m.find("css|js").unwrap() < m.find("sess|sid").unwrap());
    }

    #[test]
    fn http2_is_asked_for_the_way_this_nginx_knows() {
        let v = |n: &str| format!("nginx version: nginx/{n} (Ubuntu)\nconfigure arguments: --with-http_ssl_module --with-http_v2_module");
        assert_eq!(http2_of(&v("1.24.0")), Http2::Listen);
        assert_eq!(http2_of(&v("1.25.0")), Http2::Listen);
        for n in ["1.25.1", "1.26.0", "1.30", "2.0.0"] {
            assert_eq!(http2_of(&v(n)), Http2::Directive, "{n}");
        }
        assert_eq!(http2_of("nginx version: nginx/1.28.0\nconfigure arguments: --with-http_ssl_module"), Http2::No);
        assert_eq!(listen_with(443, true, "10.0.0.5", Http2::Listen), "    listen 10.0.0.5:443 ssl http2;\n    listen [::]:443 ssl http2;\n");
        assert_eq!(listen_with(443, true, "", Http2::Directive), "    listen 443 ssl;\n    listen [::]:443 ssl;\n    http2 on;\n");
        assert_eq!(listen_with(80, false, "", Http2::Listen), "    listen 80;\n    listen [::]:80;\n");
    }

    #[test]
    fn only_plus_flags_are_claimed() {
        assert_eq!(oneshot(&["--print-unit".to_string()]), None);
        assert_eq!(oneshot(&[]), None);
        assert_eq!(oneshot(&["--plus-cron-run".to_string()]), Some(2));
    }
}
