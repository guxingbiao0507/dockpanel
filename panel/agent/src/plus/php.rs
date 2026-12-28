//! PHP versions the host no longer packages (5.6 – 8.0), run as one php-fpm
//! container per version.
//!
//! The container uses the host network and mounts `/var/www` at the same path,
//! so a site behaves as it did on a host install: `127.0.0.1` is the host's
//! loopback and `SCRIPT_FILENAME` needs no translation. Every site gets its own
//! pool, running as the numeric owner of the site directory, on a unix socket
//! nginx reaches through a directory only root and the web server may enter.

use std::collections::HashMap;
use std::os::unix::fs::{MetadataExt, PermissionsExt};
use std::sync::{Mutex, OnceLock};

use axum::{
    extract::Path,
    http::StatusCode,
    routing::{get, post},
    Json, Router,
};

use super::vhost::{old_slug, slug, PhpOpts};
use super::{err, run, ApiErr};
use crate::routes::AppState;

pub const VERSIONS: &[&str] = &["5.6", "7.0", "7.1", "7.2", "7.3", "7.4", "8.0"];
const BASE: &str = "/var/lib/dockpanel/plus/php";

/// What BT ships as its default, minus the functions common CMSes need.
const DISABLED: &str = "passthru,exec,system,chroot,chgrp,chown,shell_exec,popen,proc_open,pcntl_exec,ini_alter,ini_restore,dl,openlog,syslog,readlink,symlink,popepassthru,pcntl_alarm,pcntl_fork,pcntl_waitpid,pcntl_wait,pcntl_wifexited,pcntl_wifstopped,pcntl_wifsignaled,pcntl_wifcontinued,pcntl_wexitstatus,pcntl_wtermsig,pcntl_wstopsig,pcntl_signal,pcntl_signal_dispatch,pcntl_get_last_error,pcntl_strerror,pcntl_sigprocmask,pcntl_sigwaitinfo,pcntl_sigtimedwait,pcntl_getpriority,pcntl_setpriority,imap_open,apache_setenv";

fn vdir(ver: &str) -> String {
    format!("{BASE}/{ver}")
}
fn run_dir(ver: &str) -> String {
    format!("{BASE}/{ver}/run")
}
fn pool_dir(ver: &str) -> String {
    format!("{BASE}/{ver}/pool.d")
}
fn pool_file(ver: &str, domain: &str) -> String {
    format!("{}/{}.conf", pool_dir(ver), slug(domain))
}
fn socket_file(ver: &str, domain: &str) -> String {
    format!("{}/{}.sock", run_dir(ver), slug(domain))
}
pub fn socket_uri(ver: &str, domain: &str) -> String {
    format!("unix:{}", socket_file(ver, domain))
}
fn container(ver: &str) -> String {
    format!("dpplus-php{}", ver.replace('.', ""))
}

/// The image for a version: `images.json` in the base directory overrides the
/// built-in choice, so an operator can point a version at a private build.
pub fn image_for(ver: &str) -> String {
    if let Ok(raw) = std::fs::read_to_string(format!("{BASE}/images.json")) {
        if let Ok(map) = serde_json::from_str::<HashMap<String, String>>(&raw) {
            if let Some(i) = map.get(ver) {
                if is_image_ref(i) {
                    return i.clone();
                }
            }
        }
    }
    format!("chialab/php:{ver}-fpm")
}

fn is_image_ref(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 200
        && !s.starts_with('-')
        && s.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_' | '/' | ':' | '@'))
}

fn web_gid() -> u32 {
    let user = std::fs::read_to_string("/etc/nginx/nginx.conf")
        .ok()
        .and_then(|c| {
            c.lines().find_map(|l| {
                l.trim()
                    .strip_prefix("user ")
                    .map(|r| r.trim_end_matches(';').split_whitespace().next().unwrap_or("").to_string())
            })
        })
        .filter(|u| !u.is_empty())
        .unwrap_or_else(|| "www-data".to_string());
    std::fs::read_to_string("/etc/passwd")
        .ok()
        .and_then(|p| {
            p.lines().find_map(|l| {
                let f: Vec<&str> = l.split(':').collect();
                (f.len() > 3 && f[0] == user).then(|| f[3].parse::<u32>().ok()).flatten()
            })
        })
        .unwrap_or(33)
}

fn timezone() -> String {
    std::fs::read_to_string("/etc/timezone")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty() && s.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '/' | '_' | '-' | '+')))
        .unwrap_or_else(|| "UTC".to_string())
}

fn default_ini() -> String {
    format!(
        "; DockPanel Plus: settings shared by every site on this PHP version.\n\
         date.timezone = {}\n\
         expose_php = Off\n\
         short_open_tag = On\n\
         cgi.fix_pathinfo = 1\n\
         max_input_vars = 3000\n\
         post_max_size = 64M\n\
         upload_max_filesize = 64M\n\
         max_execution_time = 300\n\
         error_reporting = E_ALL & ~E_NOTICE & ~E_DEPRECATED & ~E_STRICT\n\
         log_errors = On\n\
         session.gc_maxlifetime = 1440\n",
        timezone()
    )
}

/// Directories and the files php-fpm needs before it can start at all.
fn ensure_layout(ver: &str) -> Result<(), String> {
    let run = run_dir(ver);
    for d in [vdir(ver), pool_dir(ver), run.clone()] {
        std::fs::create_dir_all(&d).map_err(|e| format!("创建目录 {d} 失败：{e}"))?;
    }
    // Sockets inside are world-connectable so that no user or group NAME has to
    // exist in the image; this directory is what keeps other accounts out.
    std::os::unix::fs::chown(&run, Some(0), Some(web_gid())).map_err(|e| format!("设置 {run} 属主失败：{e}"))?;
    std::fs::set_permissions(&run, std::fs::Permissions::from_mode(0o750)).map_err(|e| e.to_string())?;

    let main = format!(
        "[global]\nerror_log = /proc/self/fd/2\nlog_level = notice\ndaemonize = no\ninclude = {}/*.conf\n",
        pool_dir(ver)
    );
    super::write_if_changed(&format!("{}/php-fpm.conf", vdir(ver)), main.as_bytes(), 0o644)?;
    let idle = format!(
        "; Keeps php-fpm running when no site uses this version.\n[dpplus_idle]\nuser = 65534\ngroup = 65534\nlisten = {run}/_idle.sock\nlisten.mode = 0600\npm = ondemand\npm.max_children = 1\n"
    );
    super::write_if_changed(&format!("{}/000-idle.conf", pool_dir(ver)), idle.as_bytes(), 0o644)?;
    let ini = format!("{}/zz-dpplus.ini", vdir(ver));
    if !std::path::Path::new(&ini).exists() {
        super::write_atomic(&ini, default_ini().as_bytes(), 0o644)?;
    }
    Ok(())
}

fn render_pool(ver: &str, domain: &str, uid: u32, gid: u32, o: &PhpOpts) -> String {
    let site = format!("/var/www/{domain}");
    let tmp = format!("{site}/.dpplus-tmp");
    let mut s = format!(
        "; domain={domain}\n[{name}]\nuser = {uid}\ngroup = {gid}\nlisten = {sock}\nlisten.mode = 0666\nlisten.backlog = 511\n\
         pm = ondemand\npm.max_children = {children}\npm.process_idle_timeout = 60s\npm.max_requests = 500\n\
         request_terminate_timeout = {term}s\ncatch_workers_output = yes\nclear_env = no\n\
         php_admin_value[upload_tmp_dir] = {tmp}\nphp_admin_value[session.save_path] = {tmp}\nphp_admin_value[sys_temp_dir] = {tmp}\n\
         php_admin_value[error_log] = {tmp}/php-error.log\nphp_admin_flag[log_errors] = on\n\
         php_admin_value[memory_limit] = {mem}\nphp_admin_value[upload_max_filesize] = {up}M\nphp_admin_value[post_max_size] = {up}M\n\
         php_admin_value[max_execution_time] = {exec}\nphp_flag[display_errors] = {disp}\n",
        name = slug(domain),
        sock = socket_file(ver, domain),
        children = o.max_children,
        term = o.max_execution_time + 30,
        mem = o.memory_limit,
        up = o.upload_max_mb,
        exec = o.max_execution_time,
        disp = if o.display_errors { "on" } else { "off" },
    );
    if o.open_basedir {
        s.push_str(&format!("php_admin_value[open_basedir] = {site}/:/tmp/\n"));
    }
    let disabled = o.disable_functions.as_deref().unwrap_or(DISABLED);
    if !disabled.is_empty() {
        s.push_str(&format!("php_admin_value[disable_functions] = {disabled}\n"));
    }
    s
}

/// The site's own directory for uploads and sessions.
///
/// It lies in a directory the site can write to, so the site can put a link in
/// its place. Following one would hand whatever it points at to the site: it is
/// opened without following, and what was opened is what changes hands.
fn private_tmp(site: &std::path::Path, uid: u32, gid: u32) -> Result<(), String> {
    use std::os::fd::{AsRawFd, FromRawFd};
    let name = c".dpplus-tmp";
    let fail = |e: std::io::Error| format!("无法准备 {}/.dpplus-tmp：{e}", site.display());
    let dir = std::fs::File::open(site).map_err(fail)?;
    // SAFETY: `dir` is open, `name` is NUL-terminated, and the new descriptor is owned here.
    let d = unsafe {
        if libc::mkdirat(dir.as_raw_fd(), name.as_ptr(), 0o700) != 0 {
            let e = std::io::Error::last_os_error();
            if e.kind() != std::io::ErrorKind::AlreadyExists {
                return Err(fail(e));
            }
        }
        let fd = libc::openat(dir.as_raw_fd(), name.as_ptr(), libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC);
        if fd < 0 {
            return Err(format!("{}/.dpplus-tmp 不是普通目录（可能是一个链接），为安全起见没有继续。请先把它删除再重试", site.display()));
        }
        std::fs::File::from_raw_fd(fd)
    };
    std::os::unix::fs::fchown(&d, Some(uid), Some(gid)).and_then(|_| d.set_permissions(std::fs::Permissions::from_mode(0o700))).map_err(fail)
}

/// PHP appends to a site's error log for ever. Over `max` bytes, keep the last
/// `keep` of them.
///
/// The directory belongs to the site, so whatever lies there may be a trap for a
/// process running as root: every step is taken without following a link, and
/// the file must be a plain one of the site's own.
fn trim_site_log(site: &std::path::Path, max: u64, keep: u64) -> std::io::Result<bool> {
    use std::io::{Read, Seek, SeekFrom, Write};
    use std::os::fd::{AsRawFd, FromRawFd};
    use std::os::unix::fs::OpenOptionsExt;
    let dir = std::fs::OpenOptions::new().read(true).custom_flags(libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC).open(site)?;
    let owner = dir.metadata()?.uid();
    let below = |at: &std::fs::File, name: &std::ffi::CStr, flags: i32| {
        // SAFETY: `at` is open, `name` is NUL-terminated, and the new descriptor is owned here.
        let fd = unsafe { libc::openat(at.as_raw_fd(), name.as_ptr(), flags | libc::O_NOFOLLOW | libc::O_CLOEXEC | libc::O_NONBLOCK) };
        if fd < 0 { Err(std::io::Error::last_os_error()) } else { Ok(unsafe { std::fs::File::from_raw_fd(fd) }) }
    };
    let tmp = below(&dir, c".dpplus-tmp", libc::O_RDONLY | libc::O_DIRECTORY)?;
    let mut f = below(&tmp, c"php-error.log", libc::O_RDWR)?;
    let m = f.metadata()?;
    if !m.is_file() || m.nlink() != 1 || m.uid() != owner || m.len() <= max {
        return Ok(false);
    }
    f.seek(SeekFrom::Start(m.len() - keep.min(m.len())))?;
    let mut tail = Vec::new();
    (&mut f).take(keep).read_to_end(&mut tail)?;
    let from = tail.iter().position(|c| *c == b'\n').map_or(0, |i| i + 1);
    // In place: php-fpm keeps the file open.
    f.set_len(0)?;
    f.seek(SeekFrom::Start(0))?;
    f.write_all(&tail[from..])?;
    Ok(true)
}

pub fn trim_logs() {
    let mut sites: Vec<String> = VERSIONS.iter().flat_map(|v| pools_of(v)).collect();
    sites.dedup();
    for d in sites.iter().filter(|d| crate::routes::is_valid_domain(d)) {
        let _ = trim_site_log(&std::path::Path::new("/var/www").join(d), 20 * 1024 * 1024, 2 * 1024 * 1024);
    }
}

async fn container_state(ver: &str) -> Option<String> {
    run("docker", &["inspect", "-f", "{{.State.Status}}", &container(ver)], 20)
        .await
        .ok()
        .map(|s| s.trim().to_string())
}

async fn image_present(image: &str) -> bool {
    run("docker", &["image", "inspect", "-f", "{{.Id}}", image], 20).await.is_ok()
}

fn progress() -> &'static Mutex<HashMap<String, String>> {
    static P: OnceLock<Mutex<HashMap<String, String>>> = OnceLock::new();
    P.get_or_init(|| Mutex::new(HashMap::new()))
}

fn set_progress(ver: &str, text: &str) {
    if let Ok(mut p) = progress().lock() {
        p.insert(ver.to_string(), text.to_string());
    }
}

/// What to tell the person when an image cannot be fetched: the registry's own
/// words, and the two ways out. Mirrors commonly refuse images they do not list.
fn pull_failed(image: &str, e: &str) -> String {
    let e: String = e.trim().trim_start_matches("Error response from daemon: ").chars().take(400).collect();
    format!("拉取镜像 {image} 失败：{e}。可以给这台服务器的 Docker 换一个能提供它的镜像加速地址，或在 {BASE}/images.json 里为这个版本指定别的镜像，然后重试")
}

/// Make sure the container for `ver` exists and php-fpm inside it is serving.
pub async fn ensure_container(ver: &str) -> Result<(), String> {
    if !VERSIONS.contains(&ver) {
        return Err(format!("不支持的 PHP 版本：{ver}"));
    }
    ensure_layout(ver)?;
    let name = container(ver);
    // Saving a site and the loop below may both find it missing.
    let _guard = crate::site_lock::lock_site(&format!("dpplus-php-{ver}")).await;
    match container_state(ver).await.as_deref() {
        Some("running") => return Ok(()),
        Some(_) => {
            run("docker", &["start", &name], 60)
                .await
                .map_err(|e| format!("启动 PHP {ver} 容器失败：{e}"))?;
        }
        None => {
            let image = image_for(ver);
            if !image_present(&image).await {
                set_progress(ver, "pulling");
                // Shorter than the panel waits, so that a stalled download is
                // reported as one instead of as a node that stopped answering.
                run("docker", &["pull", "-q", &image], 1500).await.map_err(|e| {
                    set_progress(ver, "error");
                    pull_failed(&image, &e)
                })?;
            }
            let dir = vdir(ver);
            let v_www = "/var/www:/var/www".to_string();
            let v_dir = format!("{dir}:{dir}");
            let v_ini = format!("{dir}/zz-dpplus.ini:/usr/local/etc/php/conf.d/zz-dpplus.ini:ro");
            let tz = format!("TZ={}", timezone());
            let conf = format!("{dir}/php-fpm.conf");
            run(
                "docker",
                &[
                    "run", "-d", "--name", &name, "--restart", "unless-stopped", "--network", "host",
                    "--label", "dpplus.role=php", "--log-opt", "max-size=10m", "--log-opt", "max-file=3",
                    "-e", &tz, "-v", &v_www, "-v", &v_dir, "-v", &v_ini,
                    "--entrypoint", "php-fpm", &image, "-F", "-y", &conf,
                ],
                120,
            )
            .await
            .map_err(|e| format!("创建 PHP {ver} 容器失败：{e}"))?;
        }
    }
    let idle = format!("{}/_idle.sock", run_dir(ver));
    for _ in 0..50 {
        if std::path::Path::new(&idle).exists() && container_state(ver).await.as_deref() == Some("running") {
            set_progress(ver, "ready");
            return Ok(());
        }
        tokio::time::sleep(std::time::Duration::from_millis(200)).await;
    }
    set_progress(ver, "error");
    let logs = run("docker", &["logs", "--tail", "20", &name], 20).await.unwrap_or_default();
    Err(format!("PHP {ver} 容器没有正常启动：\n{logs}"))
}

async fn reload(ver: &str) -> Result<(), String> {
    // Not `docker kill -s USR2`: Docker takes any signal it sends for a manual stop
    // and would then leave the container down after a reboot.
    run("docker", &["exec", &container(ver), "sh", "-c", "kill -USR2 1"], 30)
        .await
        .map(|_| ())
        .map_err(|e| format!("重载 PHP {ver} 失败：{e}"))
}

/// Whether the container is missing, and not just about to be installed.
async fn gone(ver: &str) -> bool {
    if progress().lock().ok().and_then(|p| p.get(ver).cloned()).as_deref() == Some("pulling") {
        return false;
    }
    super::container_gone(&container(ver)).await
}

/// Start the containers that sites depend on. Docker does not bring back one it
/// believes was stopped by hand, which every reload used to make it believe.
pub async fn keep_running_loop() {
    tokio::time::sleep(std::time::Duration::from_secs(5)).await;
    let mut give_up_until: HashMap<&str, std::time::Instant> = HashMap::new();
    loop {
        for ver in VERSIONS {
            if pools_of(ver).is_empty() {
                continue;
            }
            match container_state(ver).await.as_deref() {
                Some("exited" | "created") => {}
                // Removed, by a clean-up of Docker for example. It may take a download
                // to bring back, so not every minute.
                None if gone(ver).await && give_up_until.get(ver).is_none_or(|t| *t <= std::time::Instant::now()) => {
                    match ensure_container(ver).await {
                        Ok(()) => tracing::warn!("plus: the container of PHP {ver} was gone and has been created again"),
                        Err(e) => {
                            tracing::error!("plus: the container of PHP {ver} is gone and could not be created again: {e}");
                            give_up_until.insert(ver, std::time::Instant::now() + std::time::Duration::from_secs(1800));
                        }
                    }
                    continue;
                }
                _ => continue,
            }
            match run("docker", &["start", &container(ver)], 60).await {
                Ok(_) => tracing::warn!("plus: PHP {ver} was down and has been started again"),
                Err(e) => tracing::error!("plus: PHP {ver} is down and could not be started: {e}"),
            }
        }
        tokio::time::sleep(std::time::Duration::from_secs(60)).await;
    }
}

/// Create or update the pool of `domain` on `ver` and wait until it answers.
pub async fn ensure_pool(ver: &str, domain: &str, opts: &PhpOpts) -> Result<(), String> {
    let site = format!("/var/www/{domain}");
    let meta = std::fs::metadata(&site).map_err(|_| format!("站点目录 {site} 不存在"))?;
    let (uid, gid) = (meta.uid(), meta.gid());
    if uid == 0 {
        return Err(format!("站点目录 {site} 的属主是 root，不能以 root 身份运行 PHP"));
    }
    ensure_layout(ver)?;
    private_tmp(std::path::Path::new(&site), uid, gid)?;

    let changed = super::write_if_changed(&pool_file(ver, domain), render_pool(ver, domain, uid, gid, opts).as_bytes(), 0o644)?;
    let was_running = container_state(ver).await.as_deref() == Some("running");
    ensure_container(ver).await?;
    let sock = socket_file(ver, domain);
    if was_running && (changed || !std::path::Path::new(&sock).exists()) {
        reload(ver).await?;
    }
    for _ in 0..50 {
        if std::path::Path::new(&sock).exists() {
            return Ok(());
        }
        tokio::time::sleep(std::time::Duration::from_millis(200)).await;
    }
    let logs = run("docker", &["logs", "--tail", "20", &container(ver)], 20).await.unwrap_or_default();
    Err(format!("PHP {ver} 没有为 {domain} 建立进程池：\n{logs}"))
}

/// The site a pool file belongs to.
fn owner_of(file: &str) -> Option<String> {
    std::fs::read_to_string(file).ok()?.lines().next()?.strip_prefix("; domain=").map(str::to_string)
}

/// Make sure `domain` has a pool of its own. Two sites used to share the file
/// when their names differed only in `-` and `.`, and the last one saved had it.
pub async fn settle(ver: &str, domain: &str, opts: &PhpOpts) -> Result<(), String> {
    if owner_of(&pool_file(ver, domain)).as_deref() == Some(domain) {
        return Ok(());
    }
    ensure_pool(ver, domain, opts).await
}

/// Drop a pool whose file is gone. php-fpm removes the socket itself when it
/// reloads. Taking it away from under a running one breaks whoever uses that name
/// next: php-fpm keeps the open socket and never puts the file back.
async fn let_go(ver: &str, socket: &str) {
    if container_state(ver).await.as_deref() == Some("running") {
        let _ = reload(ver).await;
    } else {
        let _ = std::fs::remove_file(socket);
    }
}

/// Remove the pool `domain` had under its old name, unless another site has it by now.
pub async fn drop_old_pool(ver: &str, domain: &str) {
    let old = old_slug(domain);
    if old == slug(domain) {
        return;
    }
    let file = format!("{}/{old}.conf", pool_dir(ver));
    if owner_of(&file).as_deref() != Some(domain) || std::fs::remove_file(&file).is_err() {
        return;
    }
    let_go(ver, &format!("{}/{old}.sock", run_dir(ver))).await;
}

pub async fn remove_pool(ver: &str, domain: &str) {
    drop_old_pool(ver, domain).await;
    if std::fs::remove_file(pool_file(ver, domain)).is_ok() {
        let_go(ver, &socket_file(ver, domain)).await;
    }
}

/// Synchronous half of [`remove_pool`], for upstream's delete path.
pub fn forget_pool(ver: &str, domain: &str) {
    if !VERSIONS.contains(&ver) {
        return;
    }
    let (ver, domain) = (ver.to_string(), domain.to_string());
    tokio::spawn(async move { remove_pool(&ver, &domain).await });
}

fn pools_of(ver: &str) -> Vec<String> {
    let mut out = Vec::new();
    if let Ok(rd) = std::fs::read_dir(pool_dir(ver)) {
        for e in rd.flatten() {
            if let Ok(body) = std::fs::read_to_string(e.path()) {
                if let Some(d) = body.lines().next().and_then(|l| l.strip_prefix("; domain=")) {
                    out.push(d.to_string());
                }
            }
        }
    }
    out.sort();
    out
}

// ── HTTP API ────────────────────────────────────────────────────────────────

fn known(ver: &str) -> Result<(), ApiErr> {
    if VERSIONS.contains(&ver) {
        Ok(())
    } else {
        Err(err(StatusCode::BAD_REQUEST, "不支持的 PHP 版本"))
    }
}

async fn list() -> Json<serde_json::Value> {
    // Two questions to Docker for each version: all at once, not one by one.
    let asked: Vec<_> = VERSIONS
        .iter()
        .map(|ver| {
            tokio::spawn(async move {
                let image = image_for(ver);
                let (state, present) = tokio::join!(container_state(ver), image_present(&image));
                serde_json::json!({
                    "version": ver,
                    "image": image,
                    "image_present": present,
                    "container": container(ver),
                    "state": state.unwrap_or_else(|| "absent".into()),
                    "progress": progress().lock().ok().and_then(|p| p.get(*ver).cloned()),
                    "sites": pools_of(ver),
                })
            })
        })
        .collect();
    let mut out = Vec::new();
    for one in asked {
        out.extend(one.await.ok());
    }
    Json(serde_json::json!({ "versions": out }))
}

async fn install(Path(ver): Path<String>) -> Result<Json<serde_json::Value>, ApiErr> {
    known(&ver)?;
    if progress().lock().ok().and_then(|p| p.get(&ver).cloned()).as_deref() == Some("pulling") {
        return Ok(Json(serde_json::json!({ "ok": true, "progress": "pulling" })));
    }
    set_progress(&ver, "pulling");
    tokio::spawn(async move {
        if let Err(e) = ensure_container(&ver).await {
            tracing::error!("plus: PHP {ver} install failed: {e}");
            set_progress(&ver, &format!("error: {e}"));
        }
    });
    Ok(Json(serde_json::json!({ "ok": true, "progress": "pulling" })))
}

async fn restart(Path(ver): Path<String>) -> Result<Json<serde_json::Value>, ApiErr> {
    known(&ver)?;
    run("docker", &["restart", "-t", "10", &container(&ver)], 90)
        .await
        .map_err(|e| err(StatusCode::UNPROCESSABLE_ENTITY, &format!("重启失败：{e}")))?;
    Ok(Json(serde_json::json!({ "ok": true })))
}

async fn uninstall(Path(ver): Path<String>) -> Result<Json<serde_json::Value>, ApiErr> {
    known(&ver)?;
    let sites = pools_of(&ver);
    if !sites.is_empty() {
        return Err(err(
            StatusCode::CONFLICT,
            &format!("还有 {} 个站点在使用 PHP {ver}：{}", sites.len(), sites.join("、")),
        ));
    }
    if container_state(&ver).await.is_some() {
        run("docker", &["rm", "-f", &container(&ver)], 60)
            .await
            .map_err(|e| err(StatusCode::UNPROCESSABLE_ENTITY, &format!("移除容器失败：{e}")))?;
    }
    if let Ok(mut p) = progress().lock() {
        p.remove(&ver);
    }
    Ok(Json(serde_json::json!({ "ok": true })))
}

async fn info(Path(ver): Path<String>) -> Result<Json<serde_json::Value>, ApiErr> {
    known(&ver)?;
    let name = container(&ver);
    let version = run("docker", &["exec", &name, "php", "-r", "echo PHP_VERSION;"], 30)
        .await
        .map_err(|e| err(StatusCode::CONFLICT, &format!("PHP {ver} 未在运行：{e}")))?;
    let modules = run("docker", &["exec", &name, "php", "-m"], 30).await.unwrap_or_default();
    let modules: Vec<&str> = modules.lines().map(str::trim).filter(|l| !l.is_empty() && !l.starts_with('[')).collect();
    Ok(Json(serde_json::json!({ "version": version.trim(), "modules": modules })))
}

async fn get_ini(Path(ver): Path<String>) -> Result<Json<serde_json::Value>, ApiErr> {
    known(&ver)?;
    let text = std::fs::read_to_string(format!("{}/zz-dpplus.ini", vdir(&ver))).unwrap_or_else(|_| default_ini());
    Ok(Json(serde_json::json!({ "ini": text })))
}

#[derive(serde::Deserialize)]
struct IniBody {
    ini: String,
}

/// php-fpm only warns about an ini file it cannot read to the end, drops the rest
/// of it and calls the test a success. PHP's own parser says whether it is whole.
const INI_CHECK: &str = "php -n -d display_errors=stderr -d log_errors=0 -r 'exit(parse_ini_file($argv[1]) === false ? 1 : 0);' \"$1\" && php-fpm -t -y \"$2\"";

async fn put_ini(Path(ver): Path<String>, Json(body): Json<IniBody>) -> Result<Json<serde_json::Value>, ApiErr> {
    known(&ver)?;
    if body.ini.len() > 32 * 1024 || body.ini.contains('\0') {
        return Err(err(StatusCode::BAD_REQUEST, "配置内容过长或含有非法字符"));
    }
    ensure_layout(&ver).map_err(|e| err(StatusCode::UNPROCESSABLE_ENTITY, &e))?;
    let path = format!("{}/zz-dpplus.ini", vdir(&ver));
    let prev = std::fs::read_to_string(&path).ok();
    // In place, not through a rename: the container has this very file mounted and
    // would go on reading the old one.
    let write = |text: &str| std::fs::write(&path, text).map_err(|e| err(StatusCode::UNPROCESSABLE_ENTITY, &format!("写入 {path} 失败：{e}")));
    write(&body.ini)?;
    let conf = format!("{}/php-fpm.conf", vdir(&ver));
    let mut checked = true;
    if container_state(&ver).await.as_deref() != Some("running") {
        // Nothing runs that could look at it: a container just for that, when the
        // image is here. A bad line would otherwise show when a site needs PHP.
        let (image, dir) = (image_for(&ver), vdir(&ver));
        checked = image_present(&image).await;
        if checked {
            let v_dir = format!("{dir}:{dir}:ro");
            let scan = format!("PHP_INI_SCAN_DIR=:{dir}");
            let look = run("docker", &["run", "--rm", "--network", "none", "-e", &scan, "-v", "/var/www:/var/www:ro", "-v", &v_dir, "--entrypoint", "sh", &image, "-c", INI_CHECK, "check", &path, &conf], 90).await;
            if let Err(e) = look {
                if let Some(p) = prev {
                    let _ = write(&p);
                }
                return Err(err(StatusCode::UNPROCESSABLE_ENTITY, &format!("PHP 不接受这份配置，已恢复原内容：{e}")));
            }
        }
    } else {
        // A bad ini line makes php-fpm refuse to reload: check before trusting it.
        let scan = format!("PHP_INI_SCAN_DIR=:{}", vdir(&ver));
        let check = run("docker", &["exec", "-e", &scan, &container(&ver), "sh", "-c", INI_CHECK, "check", &path, &conf], 30).await;
        if let Err(e) = check {
            if let Some(p) = prev {
                let _ = write(&p);
            }
            return Err(err(StatusCode::UNPROCESSABLE_ENTITY, &format!("PHP 不接受这份配置，已恢复原内容：{e}")));
        }
        // A file replaced by an earlier version of this code is no longer the one
        // the container sees; only a restart mounts the current one.
        let seen = run("docker", &["exec", &container(&ver), "cat", "/usr/local/etc/php/conf.d/zz-dpplus.ini"], 20).await.unwrap_or_default();
        if seen == body.ini {
            reload(&ver).await.map_err(|e| err(StatusCode::UNPROCESSABLE_ENTITY, &e))?;
        } else {
            run("docker", &["restart", "-t", "10", &container(&ver)], 90).await.map_err(|e| err(StatusCode::UNPROCESSABLE_ENTITY, &format!("重启 PHP {ver} 失败：{e}")))?;
        }
    }
    Ok(Json(serde_json::json!({ "ok": true, "checked": checked })))
}

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/plus/php/legacy", get(list))
        .route("/plus/php/legacy/{ver}/install", post(install))
        .route("/plus/php/legacy/{ver}/restart", post(restart))
        .route("/plus/php/legacy/{ver}/info", get(info))
        .route("/plus/php/legacy/{ver}/ini", get(get_ini).put(put_ini))
        .route("/plus/php/legacy/{ver}", axum::routing::delete(uninstall))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_link_in_place_of_the_temporary_directory_is_not_followed() {
        let base = std::env::temp_dir().join(format!("dpplus-ptmp-{}", std::process::id()));
        let (site, other) = (base.join("site"), base.join("other"));
        std::fs::create_dir_all(&site).unwrap();
        std::fs::create_dir_all(&other).unwrap();
        std::fs::set_permissions(&other, std::fs::Permissions::from_mode(0o755)).unwrap();
        let me = std::fs::metadata(&site).unwrap();
        std::os::unix::fs::symlink(&other, site.join(".dpplus-tmp")).unwrap();
        assert!(private_tmp(&site, me.uid(), me.gid()).unwrap_err().contains("链接"));
        assert_eq!(std::fs::metadata(&other).unwrap().mode() & 0o777, 0o755);
        std::fs::remove_file(site.join(".dpplus-tmp")).unwrap();
        for _ in 0..2 {
            private_tmp(&site, me.uid(), me.gid()).unwrap();
        }
        assert_eq!(std::fs::metadata(site.join(".dpplus-tmp")).unwrap().mode() & 0o777, 0o700);
        std::fs::remove_dir_all(&base).unwrap();
    }

    #[test]
    fn a_pool_runs_as_the_site_owner_inside_its_own_tree() {
        let p = render_pool("7.4", "shop.example.com", 30001, 33, &PhpOpts::default());
        assert!(p.starts_with("; domain=shop.example.com\n[shop_example_com]\n"));
        assert!(p.contains("\nuser = 30001\ngroup = 33\n"));
        assert!(p.contains("listen = /var/lib/dockpanel/plus/php/7.4/run/shop_example_com.sock\n"));
        assert!(p.contains("php_admin_value[open_basedir] = /var/www/shop.example.com/:/tmp/\n"));
        assert!(p.contains("php_admin_value[disable_functions] = passthru,exec,"));
        // A name that differs only in a hyphen is another site.
        assert_ne!(socket_file("7.4", "dev-api.example.com"), socket_file("7.4", "dev.api.example.com"));
        let open = PhpOpts { open_basedir: false, disable_functions: Some(String::new()), ..Default::default() };
        let p = render_pool("7.4", "shop.example.com", 30001, 33, &open);
        assert!(!p.contains("open_basedir") && !p.contains("disable_functions"));
    }

    #[test]
    fn a_failed_pull_names_the_image_the_reason_and_a_way_out() {
        let m = pull_failed("chialab/php:7.4-fpm", "Error response from daemon: not in the allowlist\n");
        assert!(m.contains("chialab/php:7.4-fpm") && m.contains("失败：not in the allowlist。") && m.contains("images.json"), "{m}");
        assert!(pull_failed("a", &"长".repeat(5000)).chars().count() < 600);
    }

    #[test]
    fn a_sites_error_log_is_cut_and_a_trap_is_left_alone() {
        let base = std::env::temp_dir().join(format!("dpplus-phplog-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let tmp = base.join("site/.dpplus-tmp");
        std::fs::create_dir_all(&tmp).unwrap();
        let (site, log) = (base.join("site"), tmp.join("php-error.log"));
        let text: String = (0..1000).map(|i| format!("line {i}\n")).collect();
        std::fs::write(&log, &text).unwrap();
        assert!(!trim_site_log(&site, 100_000, 100).unwrap());
        assert!(trim_site_log(&site, 5000, 100).unwrap());
        let left = std::fs::read_to_string(&log).unwrap();
        assert!(left.len() <= 100 && left.starts_with("line ") && left.ends_with("line 999\n"), "{left}");

        // Links, to the file or on the way to it, reach nothing.
        let victim = base.join("victim");
        std::fs::write(&victim, &text).unwrap();
        std::fs::remove_file(&log).unwrap();
        std::os::unix::fs::symlink(&victim, &log).unwrap();
        assert!(trim_site_log(&site, 10, 5).is_err());
        std::fs::remove_file(&log).unwrap();
        std::fs::hard_link(&victim, &log).unwrap();
        assert!(!trim_site_log(&site, 10, 5).unwrap());
        std::fs::remove_dir_all(&tmp).unwrap();
        std::fs::create_dir_all(base.join("other")).unwrap();
        std::fs::write(base.join("other/php-error.log"), &text).unwrap();
        std::os::unix::fs::symlink(base.join("other"), &tmp).unwrap();
        assert!(trim_site_log(&site, 10, 5).is_err());
        assert_eq!(std::fs::read_to_string(&victim).unwrap(), text);
        assert_eq!(std::fs::read_to_string(base.join("other/php-error.log")).unwrap(), text);
        std::fs::remove_dir_all(&base).unwrap();
    }

    #[test]
    fn image_references_cannot_smuggle_options() {
        assert!(is_image_ref("chialab/php:7.4-fpm"));
        assert!(is_image_ref("registry.example.com:5000/team/php@sha256:abc"));
        assert!(!is_image_ref("--privileged"));
        assert!(!is_image_ref("php:7.4 -v /:/host"));
    }
}
