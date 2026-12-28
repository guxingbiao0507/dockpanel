//! Off-site backups: keep a copy of everything under the panel's backup
//! directory on FTP/FTPS, Aliyun OSS (or any S3 service that wants the bucket as
//! a subdomain), a WebDAV share, or a NAS mounted on this node.
//!
//! This sits beside the panel's own S3/SFTP destinations rather than inside
//! them: whatever writes a backup under `/var/backups/dockpanel` — a schedule, a
//! click, a database dump — is picked up here on the next pass, uploaded once,
//! and removed from the remote after the destination's retention period.
//!
//! Transfers are done by curl with the credentials in a private `-K` file, so
//! they never appear in a process listing.

use axum::{
    extract::Path,
    http::StatusCode,
    routing::{get, post},
    Json, Router,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashSet};
use std::os::unix::fs::MetadataExt;
use std::path::{Path as FsPath, PathBuf};
use std::sync::Mutex;

use super::{err, run, write_atomic, ApiErr};
use crate::routes::AppState;

/// What gets copied off-site.
const SRC: &str = "/var/backups/dockpanel";
/// Where a NAS is expected to be mounted: writable by the sandboxed agent, and
/// not inside the directory being backed up.
pub const NAS_ROOT: &str = "/var/lib/dockpanel/nas";
/// A file still being written is left for the next pass.
const SETTLE_SECS: i64 = 120;
/// One PUT is the only upload used, and object stores cap it at 5 GB.
const MAX_OBJECT: u64 = 5 * 1024 * 1024 * 1024;
const KINDS: [&str; 4] = ["ftp", "oss", "webdav", "dir"];

fn defs_dir() -> String {
    format!("{}/offsite", super::ETC)
}
fn state_dir() -> String {
    format!("{}/offsite", super::VAR)
}

#[derive(Serialize, Deserialize, Clone, Default, Debug)]
#[serde(default)]
pub struct Dest {
    pub id: String,
    pub name: String,
    /// `ftp`, `oss`, `webdav` or `dir`.
    pub kind: String,
    pub enabled: bool,
    /// How often to look for new backups.
    pub every_minutes: u32,
    /// Remove remote copies this many days after upload; 0 keeps them.
    pub keep_days: u32,
    /// Directory (FTP, WebDAV, NAS) or key prefix (OSS) on the remote.
    pub path: String,
    // FTP
    pub host: String,
    pub port: u16,
    pub user: String,
    pub password: String,
    /// FTP over explicit TLS.
    pub tls: bool,
    /// Accept a certificate that cannot be verified (FTPS, WebDAV).
    pub insecure: bool,
    // WebDAV
    pub url: String,
    // OSS
    pub region: String,
    pub bucket: String,
    pub access_key: String,
    pub secret_key: String,
    /// Use Aliyun's internal endpoint (same-region ECS, no traffic fee).
    pub internal: bool,
    /// Another S3 service's endpoint, e.g. `cos.ap-shanghai.myqcloud.com`.
    pub endpoint: String,
    // NAS
    /// Refuse to write unless something is mounted there.
    pub require_mount: bool,
}

fn clean(s: &str) -> bool {
    !s.chars().any(|c| c.is_control())
}
/// Safe inside a quoted string of a curl config file.
fn quotable(s: &str) -> bool {
    clean(s) && !s.contains('"') && !s.contains('\\')
}
fn host_ok(h: &str) -> bool {
    !h.is_empty() && h.len() <= 253 && h.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | ':' | '[' | ']')) && !h.starts_with('-')
}
/// A relative path with ordinary segments: no `..`, nothing hidden, no controls.
fn rel_ok(p: &str) -> bool {
    !p.is_empty() && p.len() <= 1024 && clean(p) && !p.starts_with('/') && p.split('/').all(|s| !s.is_empty() && !s.starts_with('.') && s != "..")
}

pub fn validate(d: &mut Dest) -> Result<(), String> {
    d.name = d.name.trim().to_string();
    d.path = d.path.trim().trim_matches('/').to_string();
    if d.name.is_empty() || d.name.chars().count() > 60 || !clean(&d.name) {
        return Err("请填写名称（60 字以内）".into());
    }
    if !KINDS.contains(&d.kind.as_str()) {
        return Err("类型只能是 ftp、oss、webdav 或 dir".into());
    }
    if !d.path.is_empty() && !rel_ok(&d.path) {
        return Err("目录不合法：不能包含 ..、隐藏目录或控制字符".into());
    }
    d.every_minutes = d.every_minutes.clamp(10, 7 * 24 * 60);
    d.keep_days = d.keep_days.min(3650);
    match d.kind.as_str() {
        "ftp" => {
            d.host = d.host.trim().to_string();
            if !host_ok(&d.host) || d.host.contains(':') {
                return Err("FTP 主机名不合法".into());
            }
            if d.port == 0 {
                d.port = 21;
            }
            if d.user.is_empty() || d.user.contains(':') || !quotable(&d.user) || !quotable(&d.password) {
                return Err("FTP 用户名不能为空，用户名和密码里不能有引号、反斜杠；用户名里不能有冒号".into());
            }
        }
        "webdav" => {
            d.url = d.url.trim().trim_end_matches('/').to_string();
            let u = reqwest::Url::parse(&d.url).map_err(|_| "WebDAV 地址不合法，应形如 https://nas.example.com:5006/backup".to_string())?;
            if !matches!(u.scheme(), "http" | "https") || u.host_str().is_none() || !u.username().is_empty() || u.query().is_some() {
                return Err("WebDAV 地址需要是 http(s) 地址，账号密码请填在下面，不要写进地址".into());
            }
            if d.user.contains(':') || !quotable(&d.user) || !quotable(&d.password) {
                return Err("WebDAV 用户名和密码里不能有引号、反斜杠；用户名里不能有冒号".into());
            }
        }
        "oss" => {
            d.region = d.region.trim().trim_start_matches("oss-").to_string();
            d.bucket = d.bucket.trim().to_string();
            d.endpoint = d.endpoint.trim().trim_end_matches('/').to_string();
            let label = |s: &str| !s.is_empty() && s.len() <= 63 && s.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-') && !s.starts_with('-') && !s.ends_with('-');
            if !label(&d.region) {
                return Err("地域不合法，应形如 cn-hangzhou".into());
            }
            if d.bucket.len() < 3 || !label(&d.bucket) {
                return Err("Bucket 名称不合法（小写字母、数字、短横线，3–63 位）".into());
            }
            if !d.endpoint.is_empty() {
                let host = d.endpoint.strip_prefix("https://").or_else(|| d.endpoint.strip_prefix("http://")).unwrap_or(&d.endpoint);
                if !host_ok(host) || host.contains('/') {
                    return Err("自定义 Endpoint 只填域名，例如 cos.ap-shanghai.myqcloud.com".into());
                }
            }
            if d.access_key.is_empty() || d.access_key.contains(':') || !quotable(&d.access_key) || d.secret_key.is_empty() || !quotable(&d.secret_key) {
                return Err("AccessKey ID 和 Secret 不能为空，且不能包含引号、反斜杠或冒号".into());
            }
        }
        _ => {
            if d.path.is_empty() {
                return Err(format!("请填写 NAS 在 {NAS_ROOT}/ 下的挂载目录名"));
            }
        }
    }
    Ok(())
}

/// Percent-encode a path, keeping `/` between segments.
fn enc(path: &str) -> String {
    let mut out = String::with_capacity(path.len());
    for b in path.bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-' | b'~' | b'/') {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

fn join(base: &str, rel: &str) -> String {
    if base.is_empty() {
        rel.to_string()
    } else {
        format!("{base}/{rel}")
    }
}

/// The URL of an object: the bucket is always a subdomain, which is the only
/// form Aliyun OSS accepts.
pub fn oss_url(d: &Dest, rel: &str) -> String {
    let key = enc(&join(&d.path, rel));
    if d.endpoint.is_empty() {
        return format!("https://{}.s3.oss-{}{}.aliyuncs.com/{key}", d.bucket, d.region, if d.internal { "-internal" } else { "" });
    }
    let (scheme, host) = match d.endpoint.strip_prefix("http://") {
        Some(h) => ("http", h),
        None => ("https", d.endpoint.strip_prefix("https://").unwrap_or(&d.endpoint)),
    };
    format!("{scheme}://{}.{host}/{key}", d.bucket)
}

/// A curl config file holding `user:password`, removed when dropped.
struct Cred(String);
impl Cred {
    fn new(user: &str, password: &str) -> Result<Self, String> {
        if !quotable(user) || !quotable(password) {
            return Err("账号或密码里有不能使用的字符".into());
        }
        std::fs::create_dir_all(state_dir()).map_err(|e| e.to_string())?;
        let path = format!("{}/.cred-{}", state_dir(), uuid::Uuid::new_v4().simple());
        write_atomic(&path, format!("user = \"{user}:{password}\"\n").as_bytes(), 0o600)?;
        Ok(Self(path))
    }
}
impl Drop for Cred {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}

/// Run curl and return `(http status, body)`; a transport failure is an error.
async fn http(args: Vec<String>, timeout: u64) -> Result<(u16, String), String> {
    let mut full: Vec<String> = ["--silent", "--show-error", "--connect-timeout", "20", "-w", "\n%{http_code}"].iter().map(|s| s.to_string()).collect();
    full.extend(args);
    let refs: Vec<&str> = full.iter().map(String::as_str).collect();
    let out = run("curl", &refs, timeout).await?;
    let (body, code) = out.rsplit_once('\n').unwrap_or(("", out.as_str()));
    Ok((code.trim().parse().map_err(|_| "没有收到 HTTP 状态".to_string())?, body.trim().to_string()))
}

/// The reason inside an S3/WebDAV error body, shortened.
fn reason(code: u16, body: &str) -> String {
    let tag = |t: &str| body.split_once(&format!("<{t}>")).and_then(|(_, r)| r.split_once(&format!("</{t}>"))).map(|(v, _)| v.trim().to_string());
    match (tag("Code"), tag("Message")) {
        (Some(c), Some(m)) => format!("HTTP {code} {c}：{m}"),
        _ => format!("HTTP {code} {}", body.chars().take(200).collect::<String>()),
    }
}

fn ftp_args(d: &Dest, cred: &Cred) -> Vec<String> {
    let mut a: Vec<String> = ["--silent", "--show-error", "--connect-timeout", "20", "-K", &cred.0].iter().map(|s| s.to_string()).collect();
    if d.tls {
        a.push("--ssl-reqd".into());
    }
    if d.insecure {
        a.push("-k".into());
    }
    a
}
fn ftp_url(d: &Dest, rel: &str) -> String {
    format!("ftp://{}:{}/{}", d.host, d.port, enc(&join(&d.path, rel)))
}
async fn curl(args: Vec<String>, timeout: u64) -> Result<String, String> {
    let refs: Vec<&str> = args.iter().map(String::as_str).collect();
    run("curl", &refs, timeout).await
}

/// The mounted directory of a NAS destination, checked every time it is used.
fn nas_base(d: &Dest) -> Result<PathBuf, String> {
    let base = FsPath::new(NAS_ROOT).join(&d.path);
    let real = std::fs::canonicalize(&base).map_err(|_| format!("目录不存在：{}（先把 NAS 挂载到这里）", base.display()))?;
    if !real.starts_with(NAS_ROOT) || !real.is_dir() {
        return Err(format!("NAS 目录必须在 {NAS_ROOT}/ 之下"));
    }
    if d.require_mount {
        // Something mounted there has a different device than the directory above
        // the mount root. Without this, an unmounted NAS silently fills the local disk.
        let top = real.strip_prefix(NAS_ROOT).ok().and_then(|r| r.components().next()).map(|c| FsPath::new(NAS_ROOT).join(c)).unwrap_or_else(|| real.clone());
        let (here, above) = (std::fs::metadata(&top).map_err(|e| e.to_string())?.dev(), std::fs::metadata(NAS_ROOT).map_err(|e| e.to_string())?.dev());
        if here == above {
            return Err(format!("{} 现在没有挂载任何东西（NAS 掉线了？），为避免写满本机磁盘，已停止", top.display()));
        }
    }
    Ok(real)
}

/// The curl arguments every object-store request carries. OSS takes V4
/// signatures only with the payload declared unsigned, on every method.
fn oss_sign(d: &Dest) -> Vec<String> {
    vec!["--aws-sigv4".to_string(), format!("aws:amz:{}:s3", d.region), "-H".to_string(), "x-amz-content-sha256: UNSIGNED-PAYLOAD".to_string()]
}

/// Upload one file. `made` remembers WebDAV folders already created in this run.
async fn put(d: &Dest, local: &FsPath, rel: &str, made: &mut HashSet<String>) -> Result<(), String> {
    let l = local.to_string_lossy().to_string();
    let size = std::fs::metadata(local).map_err(|e| e.to_string())?.len();
    let timeout = 600 + size / (256 * 1024); // allow for links as slow as 256 KB/s
    match d.kind.as_str() {
        "ftp" => {
            let cred = Cred::new(&d.user, &d.password)?;
            let mut a = ftp_args(d, &cred);
            a.extend(["--ftp-create-dirs".into(), "-T".into(), l, ftp_url(d, rel)]);
            curl(a, timeout).await.map(|_| ()).map_err(|e| format!("FTP 上传失败：{e}"))
        }
        "webdav" => {
            let cred = Cred::new(&d.user, &d.password)?;
            let base = |extra: &[&str]| -> Vec<String> {
                let mut a: Vec<String> = vec!["-K".into(), cred.0.clone()];
                if d.insecure {
                    a.push("-k".into());
                }
                a.extend(extra.iter().map(|s| s.to_string()));
                a
            };
            // Folders are made one level at a time; "already there" is fine.
            let full = join(&d.path, rel);
            let parts: Vec<&str> = full.split('/').collect();
            let mut dir = String::new();
            for seg in &parts[..parts.len() - 1] {
                dir = join(&dir, seg);
                if made.insert(dir.clone()) {
                    let _ = http(base(&["-X", "MKCOL", &format!("{}/{}/", d.url, enc(&dir))]), 60).await;
                }
            }
            let (code, body) = http(base(&["-T", &l, &format!("{}/{}", d.url, enc(&full))]), timeout).await.map_err(|e| format!("WebDAV 上传失败：{e}"))?;
            if (200..300).contains(&code) {
                Ok(())
            } else {
                Err(format!("WebDAV 上传失败：{}", reason(code, &body)))
            }
        }
        "oss" => {
            if size > MAX_OBJECT {
                return Err("文件超过 5 GB，对象存储单次上传放不下".into());
            }
            let cred = Cred::new(&d.access_key, &d.secret_key)?;
            let (code, body) = http(
                vec![
                    "--aws-sigv4".into(),
                    format!("aws:amz:{}:s3", d.region),
                    "-K".into(),
                    cred.0.clone(),
                    // OSS takes V4 signatures only with an unsigned payload, and no chunked encoding.
                    "-H".into(),
                    "x-amz-content-sha256: UNSIGNED-PAYLOAD".into(),
                    "-H".into(),
                    "Content-Type: application/octet-stream".into(),
                    "-T".into(),
                    l,
                    oss_url(d, rel),
                ],
                timeout,
            )
            .await
            .map_err(|e| format!("上传失败：{e}"))?;
            if (200..300).contains(&code) {
                Ok(())
            } else {
                Err(format!("上传失败：{}", reason(code, &body)))
            }
        }
        _ => {
            let to = nas_base(d)?.join(rel);
            if let Some(p) = to.parent() {
                std::fs::create_dir_all(p).map_err(|e| format!("无法在 NAS 上建目录：{e}"))?;
            }
            let part = to.with_extension("dpplus-part");
            let (from, part2, to2) = (local.to_path_buf(), part.clone(), to.clone());
            tokio::task::spawn_blocking(move || std::fs::copy(&from, &part2).and_then(|_| std::fs::rename(&part2, &to2)))
                .await
                .map_err(|e| e.to_string())?
                .map_err(|e| {
                    let _ = std::fs::remove_file(&part);
                    format!("写入 NAS 失败：{e}")
                })
        }
    }
}

/// Remove one remote file; one that is already gone counts as removed.
async fn del(d: &Dest, rel: &str) -> Result<(), String> {
    match d.kind.as_str() {
        "ftp" => {
            let cred = Cred::new(&d.user, &d.password)?;
            let mut a = ftp_args(d, &cred);
            a.extend(["--list-only".into(), "-Q".into(), format!("DELE {}", join(&d.path, rel)), format!("ftp://{}:{}/", d.host, d.port)]);
            match curl(a, 120).await {
                Ok(_) => Ok(()),
                // 550 answers both "no such file" and "you may not": ask whether it is still there.
                Err(e) if e.contains("550") => {
                    let mut h = ftp_args(d, &cred);
                    h.extend(["--head".into(), ftp_url(d, rel)]);
                    match curl(h, 60).await {
                        Ok(_) => Err(format!("FTP 服务器拒绝删除（这个账号没有删除权限？）：{e}")),
                        Err(g) if g.contains("550") || g.contains("(78)") || g.contains("(19)") => Ok(()),
                        Err(g) => Err(format!("FTP 删除失败：{e}；确认文件是否还在时又出错：{g}")),
                    }
                }
                Err(e) => Err(format!("FTP 删除失败：{e}")),
            }
        }
        "webdav" | "oss" => {
            let (cred, mut a) = if d.kind == "oss" {
                (Cred::new(&d.access_key, &d.secret_key)?, oss_sign(d))
            } else {
                (Cred::new(&d.user, &d.password)?, if d.insecure { vec!["-k".to_string()] } else { Vec::new() })
            };
            let url = if d.kind == "oss" { oss_url(d, rel) } else { format!("{}/{}", d.url, enc(&join(&d.path, rel))) };
            a.extend(["-K".into(), cred.0.clone(), "-X".into(), "DELETE".into(), url]);
            let (code, body) = http(a, 120).await.map_err(|e| format!("删除失败：{e}"))?;
            if (200..300).contains(&code) || code == 404 {
                Ok(())
            } else {
                Err(format!("删除失败：{}", reason(code, &body)))
            }
        }
        _ => match std::fs::remove_file(nas_base(d)?.join(rel)) {
            Ok(()) => Ok(()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(e) => Err(format!("从 NAS 删除失败：{e}")),
        },
    }
}

/// A download in progress. Removed when it is dropped, also when the request it
/// belongs to is cut off half way.
struct Part(PathBuf);

impl Part {
    /// Under a name of its own: two backups can differ in their last extension only.
    fn beside(local: &FsPath) -> Self {
        Self(PathBuf::from(format!("{}.{}.dpplus-part", local.display(), &uuid::Uuid::new_v4().simple().to_string()[..8])))
    }
}

impl Drop for Part {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}

/// Bring one remote file back to `local`, which must not exist yet.
async fn fetch(d: &Dest, rel: &str, local: &FsPath) -> Result<(), String> {
    let part = Part::beside(local);
    let p = part.0.to_string_lossy().to_string();
    let r: Result<(), String> = match d.kind.as_str() {
        "ftp" => {
            let cred = Cred::new(&d.user, &d.password)?;
            let mut a = ftp_args(d, &cred);
            a.extend(["-o".into(), p.clone(), ftp_url(d, rel)]);
            curl(a, 6 * 3600).await.map(|_| ()).map_err(|e| format!("FTP 下载失败：{e}"))
        }
        "webdav" | "oss" => {
            let (cred, mut a) = if d.kind == "oss" {
                (Cred::new(&d.access_key, &d.secret_key)?, oss_sign(d))
            } else {
                (Cred::new(&d.user, &d.password)?, if d.insecure { vec!["-k".to_string()] } else { Vec::new() })
            };
            let url = if d.kind == "oss" { oss_url(d, rel) } else { format!("{}/{}", d.url, enc(&join(&d.path, rel))) };
            a.extend(["-K".into(), cred.0.clone(), "-o".into(), p.clone(), url]);
            match http(a, 6 * 3600).await {
                Ok((code, _)) if (200..300).contains(&code) => Ok(()),
                Ok((code, _)) => Err(format!("下载失败：HTTP {code}")),
                Err(e) => Err(format!("下载失败：{e}")),
            }
        }
        _ => {
            let from = nas_base(d)?.join(rel);
            tokio::fs::copy(&from, &part.0).await.map(|_| ()).map_err(|e| format!("从 NAS 读取失败：{e}"))
        }
    };
    r?;
    // Not a rename: something may have appeared under that name in the meantime.
    std::fs::hard_link(&part.0, local).map_err(|e| if e.kind() == std::io::ErrorKind::AlreadyExists { "本机已经有这个文件，不会覆盖".to_string() } else { format!("保存取回的文件失败：{e}") })
}

#[derive(Serialize, Deserialize, Clone, Default)]
#[serde(default)]
struct Sent {
    size: u64,
    mtime: i64,
    uploaded_at: i64,
    /// Removed from the remote by retention; kept so it is not uploaded again.
    expired: bool,
}

#[derive(Serialize, Deserialize, Default)]
#[serde(default)]
struct State {
    /// Where these files were sent to, see [`place`].
    place: String,
    files: BTreeMap<String, Sent>,
    /// Files the remote would not take, and how often it was tried.
    refused: BTreeMap<String, u32>,
    last_run: i64,
    last_ok: i64,
    last_error: String,
    last_summary: String,
}

/// What decides where an uploaded file ends up. Not the way there: a password,
/// TLS or the provider's internal address may change without moving anything.
fn place(d: &Dest) -> String {
    let parts: Vec<&str> = match d.kind.as_str() {
        "ftp" => return format!("ftp {}:{} {} {}", d.host.to_ascii_lowercase(), d.port, d.user, d.path),
        "webdav" => vec!["webdav", &d.url, &d.user, &d.path],
        "oss" => vec!["oss", &d.region, &d.bucket, &d.endpoint, &d.path],
        _ => vec!["dir", &d.path],
    };
    parts.join(" ")
}

/// The record as it applies to `d` today: files sent somewhere else are not there.
fn settled(mut st: State, d: &Dest) -> State {
    let now = place(d);
    if !st.place.is_empty() && st.place != now {
        st = State::default();
    }
    st.place = now;
    st
}

fn read_state(id: &str) -> State {
    std::fs::read(format!("{}/{id}.json", state_dir())).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default()
}
fn load_state(d: &Dest) -> State {
    settled(read_state(&d.id), d)
}
fn save_state(id: &str, s: &State) {
    if let Ok(b) = serde_json::to_vec(s) {
        let _ = std::fs::create_dir_all(state_dir());
        let _ = write_atomic(&format!("{}/{id}.json", state_dir()), &b, 0o600);
    }
}

fn id_ok(id: &str) -> bool {
    (6..=32).contains(&id.len()) && id.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit())
}
fn load(id: &str) -> Option<Dest> {
    if !id_ok(id) {
        return None;
    }
    std::fs::read(format!("{}/{id}.json", defs_dir())).ok().and_then(|b| serde_json::from_slice(&b).ok())
}
fn all() -> Vec<Dest> {
    let mut v: Vec<Dest> = std::fs::read_dir(defs_dir())
        .map(|d| d.flatten().filter_map(|e| e.file_name().to_str().and_then(|n| n.strip_suffix(".json")).and_then(load)).collect())
        .unwrap_or_default();
    v.sort_by(|a, b| a.name.cmp(&b.name));
    v
}

/// Backup files that have finished being written: `(relative path, size, mtime)`.
pub fn scan(root: &FsPath, now: i64) -> Vec<(String, u64, i64)> {
    let mut out = Vec::new();
    let mut stack = vec![root.to_path_buf()];
    while let Some(dir) = stack.pop() {
        let Ok(rd) = std::fs::read_dir(&dir) else { continue };
        for e in rd.flatten() {
            let (path, name) = (e.path(), e.file_name().to_string_lossy().to_string());
            // Hidden entries are work in progress; the BaoTa inbox is not a backup, and
            // neither is a dump staged for an import that is still under way.
            if name.starts_with('.') || (dir == root && name == "bt-import") || name.ends_with(".dpplus-part") || super::btimport::is_staged_dump(&name) {
                continue;
            }
            let Ok(m) = std::fs::symlink_metadata(&path) else { continue };
            if m.is_dir() {
                stack.push(path);
            } else if m.is_file() && m.len() > 0 && now - m.mtime() >= SETTLE_SECS {
                if let Some(rel) = path.strip_prefix(root).ok().and_then(|r| r.to_str()).filter(|r| rel_ok(r)) {
                    out.push((rel.to_string(), m.len(), m.mtime()));
                }
            }
        }
    }
    out.sort();
    out
}

/// What a backup is a backup of: its path without the time it was made. Only a
/// run of digits that reads as a date counts, so that `db1` and `db2` stay apart.
fn series(rel: &str) -> String {
    let b = rel.strip_suffix(".enc").unwrap_or(rel).as_bytes();
    let digits = |at: usize| b[at.min(b.len())..].iter().take_while(|c| c.is_ascii_digit()).count();
    let num = |at: usize, n: usize| b[at..at + n].iter().fold(0u32, |a, c| a * 10 + (c - b'0') as u32);
    let date = |y: u32, m: u32, d: u32| (1990..2200).contains(&y) && (1..=12).contains(&m) && (1..=31).contains(&d);
    let sep = |at: usize| b.get(at).is_some_and(|c| matches!(c, b'-' | b'_' | b'.' | b'T' | b' '));
    let (mut out, mut i) = (Vec::with_capacity(b.len()), 0);
    while i < b.len() {
        let n = digits(i);
        if n == 0 {
            out.push(b[i]);
            i += 1;
            continue;
        }
        let compact = matches!(n, 8 | 12 | 14) && date(num(i, 4), num(i + 4, 2), num(i + 6, 2));
        let dashed = n == 4 && sep(i + 4) && digits(i + 5) == 2 && sep(i + 7) && digits(i + 8) == 2 && date(num(i, 4), num(i + 5, 2), num(i + 8, 2));
        if !(compact || dashed) {
            out.extend_from_slice(&b[i..i + n]);
            i += n;
            continue;
        }
        out.push(b'#');
        i += if dashed { 10 } else { n };
        // The time of day, written together or in pairs.
        if n != 12 && n != 14 && sep(i) {
            if matches!(digits(i + 1), 4 | 6) {
                i += 1 + digits(i + 1);
            } else {
                while sep(i) && digits(i + 1) == 2 {
                    i += 3;
                }
            }
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// Which uploaded files have outlived the retention period. The newest copy of
/// every site, database and volume stays however old it is: when backups stop
/// being made, age alone would remove the last one there is.
fn due(files: &BTreeMap<String, Sent>, keep_days: u32, now: i64) -> Vec<String> {
    if keep_days == 0 {
        return Vec::new();
    }
    let mut newest: BTreeMap<String, (i64, &String)> = BTreeMap::new();
    for (rel, s) in files.iter().filter(|(_, s)| !s.expired) {
        let at = (s.mtime, rel);
        newest.entry(series(rel)).and_modify(|n| *n = (*n).max(at)).or_insert(at);
    }
    files
        .iter()
        .filter(|(rel, s)| !s.expired && now - s.uploaded_at > keep_days as i64 * 86400 && newest.get(&series(rel)).is_none_or(|n| n.1 != *rel))
        .map(|(k, _)| k.clone())
        .collect()
}

static RUNNING: Mutex<BTreeMap<String, String>> = Mutex::new(BTreeMap::new());

fn progress(id: &str, text: Option<String>) {
    let mut r = RUNNING.lock().unwrap_or_else(|p| p.into_inner());
    match text {
        Some(t) => {
            r.insert(id.to_string(), t);
        }
        None => {
            r.remove(id);
        }
    }
}

/// Clears the mark of a running pass, however the pass ends.
struct Busy(String);
impl Drop for Busy {
    fn drop(&mut self) {
        progress(&self.0, None);
    }
}

/// Files that keep being refused go last, the most often refused at the very end:
/// whatever is wrong with them, everything else gets its turn first.
fn in_turn(todo: &mut [(String, u64, i64)], refused: &BTreeMap<String, u32>) {
    todo.sort_by_key(|(rel, _, _)| refused.get(rel).copied().unwrap_or(0));
}

/// Whether the remote takes anything at all just now.
async fn takes_files(d: &Dest) -> bool {
    let local = format!("{}/.test-{}", state_dir(), uuid::Uuid::new_v4().simple());
    if write_atomic(&local, b"ok", 0o600).is_err() {
        return false;
    }
    let ok = put(d, FsPath::new(&local), "dpplus-check.txt", &mut HashSet::new()).await.is_ok();
    let _ = std::fs::remove_file(&local);
    if ok {
        let _ = del(d, "dpplus-check.txt").await;
    }
    ok
}

/// So many files may fail in one pass: each may be gigabytes sent for nothing.
const MAX_REFUSED: u32 = 20;

/// One pass for one destination: upload what is new, expire what is old.
async fn sync(d: &Dest) {
    {
        let mut r = RUNNING.lock().unwrap_or_else(|p| p.into_inner());
        if r.contains_key(&d.id) {
            return;
        }
        r.insert(d.id.clone(), "正在检查…".into());
    }
    let _busy = Busy(d.id.clone());
    let now = chrono::Utc::now().timestamp();
    let mut st = load_state(d);
    st.last_run = now;
    let (mut sent, mut bytes, mut failed, mut removed) = (0u32, 0u64, 0u32, 0u32);
    let (mut refused, mut down) = (0u32, false);
    let mut error = String::new();
    let mut too_big: Vec<String> = Vec::new();
    let mut made = HashSet::new();
    let mut todo: Vec<(String, u64, i64)> = scan(FsPath::new(SRC), now).into_iter().filter(|(rel, size, mtime)| st.files.get(rel).is_none_or(|s| s.size != *size || s.mtime != *mtime)).collect();
    in_turn(&mut todo, &st.refused);
    let total = todo.len();
    for (i, (rel, size, mtime)) in todo.into_iter().enumerate() {
        // Trouble with one file says nothing about the remote, so it must not count
        // towards giving up: the same few files would block everything after them.
        if !FsPath::new(SRC).join(&rel).exists() {
            continue;
        }
        if d.kind == "oss" && size > MAX_OBJECT {
            too_big.push(rel);
            continue;
        }
        progress(&d.id, Some(format!("上传 {}/{}：{rel}", i + 1, total)));
        match put(d, &FsPath::new(SRC).join(&rel), &rel, &mut made).await {
            Ok(()) => {
                st.refused.remove(&rel);
                st.files.insert(rel, Sent { size, mtime, uploaded_at: chrono::Utc::now().timestamp(), expired: false });
                sent += 1;
                bytes += size;
                failed = 0;
                if sent % 20 == 0 {
                    save_state(&d.id, &st);
                }
            }
            Err(e) => {
                if error.is_empty() {
                    error = format!("{rel}：{e}");
                }
                *st.refused.entry(rel).or_default() += 1;
                (failed, refused) = (failed + 1, refused + 1);
                if failed >= 3 {
                    // Down, or is it these files? A quota or a rule about names or
                    // sizes stops some of them and must not keep back the rest.
                    if !takes_files(d).await {
                        down = true;
                        break;
                    }
                    failed = 0;
                }
                if refused >= MAX_REFUSED {
                    break;
                }
            }
        }
    }
    if refused > 1 && !down {
        let rest = if refused >= MAX_REFUSED { "这一轮先停下，下一轮从没试过的接着传" } else { "其余照常，下次会再试" };
        error = format!("{refused} 个文件传不上去，{rest}。第一个是 {error}");
    }
    if !down {
        let mut kept = 0;
        for rel in due(&st.files, d.keep_days, now) {
            progress(&d.id, Some(format!("清理过期：{rel}")));
            match del(d, &rel).await {
                Ok(()) => {
                    if let Some(s) = st.files.get_mut(&rel) {
                        s.expired = true;
                    }
                    removed += 1;
                }
                Err(e) => {
                    if error.is_empty() {
                        error = format!("{rel}：{e}");
                    }
                    kept += 1;
                    if kept >= 3 {
                        break;
                    }
                }
            }
        }
    }
    // Forget expired entries whose local file is gone too: nothing would re-upload them.
    st.files.retain(|rel, s| !s.expired || FsPath::new(SRC).join(rel).exists());
    st.refused.retain(|rel, _| FsPath::new(SRC).join(rel).exists());
    st.last_summary = format!("上传 {sent} 个文件（{:.1} MB），清理过期 {removed} 个", bytes as f64 / 1048576.0);
    if error.is_empty() && !too_big.is_empty() {
        error = format!("{} 个文件超过 5 GB，对象存储单次上传放不下，已跳过（其余照常）：{}", too_big.len(), too_big.iter().take(5).cloned().collect::<Vec<_>>().join("、"));
    }
    st.last_error = error;
    if st.last_error.is_empty() {
        st.last_ok = now;
    }
    save_state(&d.id, &st);
}

/// Background loop: run each enabled destination when its interval has passed.
/// Each on its own, so that a slow one does not keep the others waiting.
pub async fn sync_loop() {
    tokio::time::sleep(std::time::Duration::from_secs(90)).await;
    loop {
        for d in all().into_iter().filter(|d| d.enabled) {
            if chrono::Utc::now().timestamp() - load_state(&d).last_run >= d.every_minutes as i64 * 60 {
                tokio::spawn(async move { sync(&d).await });
            }
        }
        tokio::time::sleep(std::time::Duration::from_secs(300)).await;
    }
}

/// A destination as the panel may see it: secrets are replaced by a flag.
fn public(d: &Dest) -> Value {
    let mut v = serde_json::to_value(d).unwrap_or_default();
    for k in ["password", "secret_key"] {
        v[format!("has_{k}")] = json!(!v[k].as_str().unwrap_or("").is_empty());
        v[k] = json!("");
    }
    let st = load_state(d);
    let live: Vec<&Sent> = st.files.values().filter(|s| !s.expired).collect();
    v["state"] = json!({
        "last_run": st.last_run, "last_ok": st.last_ok, "last_error": st.last_error, "last_summary": st.last_summary,
        "files": live.len(), "bytes": live.iter().map(|s| s.size).sum::<u64>(),
        "running": RUNNING.lock().unwrap_or_else(|p| p.into_inner()).get(&d.id).cloned(),
    });
    v
}

async fn list() -> Json<Value> {
    Json(json!({ "destinations": all().iter().map(public).collect::<Vec<_>>(), "source": SRC, "nas_root": NAS_ROOT }))
}

fn bad(e: String) -> ApiErr {
    err(StatusCode::BAD_REQUEST, &e)
}
fn need(id: &str) -> Result<Dest, ApiErr> {
    load(id).ok_or_else(|| err(StatusCode::NOT_FOUND, "没有这个备份目的地"))
}

/// PUT /plus/offsite/{id} — create (`new`) or change a destination. A secret
/// left empty keeps the stored one.
async fn save(Path(id): Path<String>, Json(mut d): Json<Dest>) -> Result<Json<Value>, ApiErr> {
    let old = if id == "new" { None } else { Some(need(&id)?) };
    d.id = old.as_ref().map(|o| o.id.clone()).unwrap_or_else(|| uuid::Uuid::new_v4().simple().to_string()[..12].to_string());
    if let Some(o) = &old {
        if d.password.is_empty() {
            d.password = o.password.clone();
        }
        if d.secret_key.is_empty() {
            d.secret_key = o.secret_key.clone();
        }
    }
    validate(&mut d).map_err(bad)?;
    let mut moved = false;
    if let Some(o) = &old {
        moved = place(o) != place(&d);
        let st = read_state(&o.id);
        if moved && st.place.is_empty() && !st.files.is_empty() {
            // Written before places were recorded: these files went to the old one.
            save_state(&o.id, &settled(st, o));
        }
    }
    std::fs::create_dir_all(defs_dir()).map_err(|e| err(StatusCode::UNPROCESSABLE_ENTITY, &e.to_string()))?;
    let _ = std::fs::set_permissions(defs_dir(), std::os::unix::fs::PermissionsExt::from_mode(0o700));
    write_atomic(&format!("{}/{}.json", defs_dir(), d.id), &serde_json::to_vec_pretty(&d).unwrap_or_default(), 0o600).map_err(|e| err(StatusCode::UNPROCESSABLE_ENTITY, &e))?;
    Ok(Json(json!({ "ok": true, "moved": moved, "destination": public(&d) })))
}

/// DELETE /plus/offsite/{id} — forget a destination. What is already on the
/// remote stays there.
async fn remove(Path(id): Path<String>) -> Result<Json<Value>, ApiErr> {
    let d = need(&id)?;
    if RUNNING.lock().unwrap_or_else(|p| p.into_inner()).contains_key(&d.id) {
        return Err(err(StatusCode::CONFLICT, "正在同步，稍后再删"));
    }
    let _ = std::fs::remove_file(format!("{}/{}.json", defs_dir(), d.id));
    let _ = std::fs::remove_file(format!("{}/{}.json", state_dir(), d.id));
    Ok(Json(json!({ "ok": true })))
}

/// POST /plus/offsite/{id}/test — write, read back and remove a small file.
async fn test(Path(id): Path<String>) -> Result<Json<Value>, ApiErr> {
    let d = need(&id)?;
    let fail = |e: String| err(StatusCode::UNPROCESSABLE_ENTITY, &e);
    std::fs::create_dir_all(state_dir()).map_err(|e| fail(e.to_string()))?;
    let stamp = uuid::Uuid::new_v4().simple().to_string();
    let local = format!("{}/.test-{stamp}", state_dir());
    let back = format!("{}/.test-{stamp}-back", state_dir());
    let rel = format!("dpplus-test-{}.txt", &stamp[..8]);
    write_atomic(&local, stamp.as_bytes(), 0o600).map_err(fail)?;
    let r = async {
        put(&d, FsPath::new(&local), &rel, &mut HashSet::new()).await?;
        fetch(&d, &rel, FsPath::new(&back)).await.map_err(|e| format!("能写入，但读不回来：{e}"))?;
        if std::fs::read(&back).ok().as_deref() != Some(stamp.as_bytes()) {
            return Err("读回来的内容和写入的不一致".to_string());
        }
        del(&d, &rel).await.map_err(|e| format!("能写入和读取，但删除失败（保留天数将无法生效）：{e}"))
    }
    .await;
    let _ = std::fs::remove_file(&local);
    let _ = std::fs::remove_file(&back);
    r.map_err(fail)?;
    Ok(Json(json!({ "ok": true, "detail": "写入、读取、删除都正常" })))
}

/// POST /plus/offsite/{id}/run — start a pass now.
async fn run_now(Path(id): Path<String>) -> Result<Json<Value>, ApiErr> {
    let d = need(&id)?;
    if RUNNING.lock().unwrap_or_else(|p| p.into_inner()).contains_key(&d.id) {
        return Err(err(StatusCode::CONFLICT, "已经在同步了"));
    }
    tokio::spawn(async move { sync(&d).await });
    Ok(Json(json!({ "ok": true })))
}

/// GET /plus/offsite/{id}/files — what has been uploaded, newest first.
async fn files(Path(id): Path<String>) -> Result<Json<Value>, ApiErr> {
    let d = need(&id)?;
    let st = load_state(&d);
    let mut rows: Vec<(&String, &Sent)> = st.files.iter().collect();
    rows.sort_by(|a, b| b.1.uploaded_at.cmp(&a.1.uploaded_at));
    let out: Vec<Value> = rows
        .into_iter()
        .take(1000)
        .map(|(rel, s)| json!({ "path": rel, "size": s.size, "uploaded_at": s.uploaded_at, "expired": s.expired, "local": FsPath::new(SRC).join(rel).exists() }))
        .collect();
    Ok(Json(json!({ "files": out, "total": st.files.len() })))
}

#[derive(Deserialize)]
struct FetchBody {
    path: String,
}

/// POST /plus/offsite/{id}/fetch — bring an uploaded backup back to where it
/// was, when the local copy is gone. An existing file is never overwritten.
async fn fetch_back(Path(id): Path<String>, Json(b): Json<FetchBody>) -> Result<Json<Value>, ApiErr> {
    let d = need(&id)?;
    let st = load_state(&d);
    if !rel_ok(&b.path) || !st.files.get(&b.path).is_some_and(|s| !s.expired) {
        return Err(err(StatusCode::NOT_FOUND, "远端没有这个文件的记录（可能已过期清理）"));
    }
    let local = FsPath::new(SRC).join(&b.path);
    if local.exists() {
        return Err(err(StatusCode::CONFLICT, "本机已经有这个文件，不会覆盖"));
    }
    if let Some(p) = local.parent() {
        std::fs::create_dir_all(p).map_err(|e| err(StatusCode::UNPROCESSABLE_ENTITY, &e.to_string()))?;
    }
    fetch(&d, &b.path, &local).await.map_err(|e| err(StatusCode::UNPROCESSABLE_ENTITY, &e))?;
    // Keep the recorded time, so the returned file is not seen as a new backup.
    if let Some(s) = st.files.get(&b.path) {
        let _ = run("touch", &["-d", &format!("@{}", s.mtime), &local.to_string_lossy()], 30).await;
    }
    Ok(Json(json!({ "ok": true, "path": local.to_string_lossy() })))
}

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/plus/offsite", get(list))
        .route("/plus/offsite/{id}", axum::routing::put(save).delete(remove))
        .route("/plus/offsite/{id}/test", post(test))
        .route("/plus/offsite/{id}/run", post(run_now))
        .route("/plus/offsite/{id}/files", get(files))
        .route("/plus/offsite/{id}/fetch", post(fetch_back))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn oss() -> Dest {
        Dest { name: "阿里云".into(), kind: "oss".into(), region: "oss-cn-hangzhou".into(), bucket: "my-backups".into(), access_key: "AK".into(), secret_key: "SK/+=".into(), ..Default::default() }
    }

    #[test]
    fn oss_addresses_put_the_bucket_in_the_host() {
        let mut d = oss();
        d.path = "/node1/".into();
        validate(&mut d).unwrap();
        assert_eq!((d.region.as_str(), d.path.as_str()), ("cn-hangzhou", "node1"));
        assert_eq!(oss_url(&d, "db/a b.sql.gz"), "https://my-backups.s3.oss-cn-hangzhou.aliyuncs.com/node1/db/a%20b.sql.gz");
        d.internal = true;
        assert!(oss_url(&d, "x").starts_with("https://my-backups.s3.oss-cn-hangzhou-internal.aliyuncs.com/"));
        d.endpoint = "cos.ap-shanghai.myqcloud.com".into();
        assert_eq!(oss_url(&d, "x"), "https://my-backups.cos.ap-shanghai.myqcloud.com/node1/x");
        d.endpoint = "http://s3.localhost:9000".into();
        assert_eq!(oss_url(&d, "x"), "http://my-backups.s3.localhost:9000/node1/x");
    }

    #[test]
    fn destinations_are_checked_before_they_are_saved() {
        let mut d = oss();
        d.secret_key = "a\"\nurl = \"http://evil".into();
        assert!(validate(&mut d).is_err());
        let mut d = oss();
        d.bucket = "Bad_Bucket".into();
        assert!(validate(&mut d).is_err());
        let mut d = oss();
        d.endpoint = "evil.example.com/path".into();
        assert!(validate(&mut d).is_err());
        let mut f = Dest { name: "ftp".into(), kind: "ftp".into(), host: "ftp.example.com".into(), user: "u".into(), password: "p".into(), path: "a/../b".into(), ..Default::default() };
        assert!(validate(&mut f).is_err());
        f.path = "backups/node1".into();
        validate(&mut f).unwrap();
        assert_eq!((f.port, f.every_minutes), (21, 10));
        f.user = "a:b".into();
        assert!(validate(&mut f).is_err());
        let mut w = Dest { name: "nas".into(), kind: "webdav".into(), url: "https://u:p@nas.example.com/dav".into(), ..Default::default() };
        assert!(validate(&mut w).is_err());
        w.url = "https://nas.example.com:5006/backup/".into();
        validate(&mut w).unwrap();
        assert_eq!(w.url, "https://nas.example.com:5006/backup");
        assert!(validate(&mut Dest { name: "x".into(), kind: "smb".into(), ..Default::default() }).is_err());
        assert!(validate(&mut Dest { name: "x".into(), kind: "dir".into(), ..Default::default() }).is_err());
    }

    #[test]
    fn files_the_remote_refuses_wait_behind_the_others() {
        let f = |n: &str| (n.to_string(), 1, 1);
        let mut todo = vec![f("a"), f("b"), f("c"), f("d")];
        in_turn(&mut todo, &BTreeMap::from([("a".to_string(), 5), ("b".to_string(), 1)]));
        assert_eq!(todo.iter().map(|t| t.0.as_str()).collect::<Vec<_>>(), ["c", "d", "b", "a"]);
        // A record written before this was kept is still read.
        assert!(serde_json::from_str::<State>(r#"{"files":{}}"#).unwrap().refused.is_empty());
    }

    #[test]
    fn only_finished_ordinary_backups_are_picked_up() {
        let root = std::path::Path::new("/dev/shm").join(format!("dpplus-offsite-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        for d in ["site.example.com", "databases/shop", ".staging", "bt-import/bundle"] {
            std::fs::create_dir_all(root.join(d)).unwrap();
        }
        for f in ["site.example.com/a.tar.gz", "databases/shop/b.sql.gz", ".staging/c.tmp", "bt-import/bundle/manifest.json", "site.example.com/.hidden", "top.sql.gz"] {
            std::fs::write(root.join(f), b"data").unwrap();
        }
        std::fs::write(root.join("empty.gz"), b"").unwrap();
        let now = chrono::Utc::now().timestamp();
        assert!(scan(&root, now).is_empty(), "files written a moment ago are left alone");
        let found: Vec<String> = scan(&root, now + 600).into_iter().map(|f| f.0).collect();
        assert_eq!(found, vec!["databases/shop/b.sql.gz", "site.example.com/a.tar.gz", "top.sql.gz"]);
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn retention_expires_only_what_is_old_and_still_remote() {
        let mut files = BTreeMap::new();
        let day = 86400;
        let sent = |at: i64, expired: bool| Sent { uploaded_at: at, mtime: at, expired, ..Default::default() };
        files.insert("a/a-20260101-000000.tar.gz".to_string(), sent(1000, false));
        files.insert("a/a-20260110-000000.tar.gz".to_string(), sent(1000 + 9 * day, false));
        files.insert("a/a-20251231-000000.tar.gz".to_string(), sent(900, true));
        assert_eq!(due(&files, 7, 1000 + 10 * day), vec!["a/a-20260101-000000.tar.gz"]);
        assert!(due(&files, 0, 1000 + 1000 * day).is_empty());
        assert!(due(&files, 30, 1000 + 10 * day).is_empty());
    }

    #[test]
    fn the_newest_copy_of_everything_outlives_retention() {
        let mut files = BTreeMap::new();
        for (i, rel) in ["a.com/a.com-20260101-030000.tar.gz", "a.com/a.com-20260102-030000.tar.gz", "databases/db1/db1-20260101-030000.sql.gz", "volumes/app/app-data1-20260101-030000.tar.gz", "volumes/app/app-data2-20260101-030000.tar.gz"].iter().enumerate() {
            files.insert(rel.to_string(), Sent { uploaded_at: 1000, mtime: 1000 + i as i64, ..Default::default() });
        }
        // Backups stopped long ago: only what has a newer copy goes.
        let far = 1000 + 1000 * 86400;
        assert_eq!(due(&files, 7, far), vec!["a.com/a.com-20260101-030000.tar.gz"]);
        // The newest one is no use when it is no longer there.
        files.get_mut("a.com/a.com-20260102-030000.tar.gz").unwrap().expired = true;
        assert!(due(&files, 7, far).is_empty());
    }

    #[test]
    fn files_sent_somewhere_else_do_not_count_as_sent() {
        let sent = |d: &Dest| settled(State { files: [("a.gz".to_string(), Sent::default())].into(), last_run: 5, ..Default::default() }, d);
        let d = oss();
        // From before places were recorded: taken to be where the settings say.
        let st = sent(&d);
        assert!(st.files.len() == 1 && !st.place.is_empty());
        for same in [Dest { secret_key: "new".into(), internal: true, keep_days: 9, name: "x".into(), ..d.clone() }, d.clone()] {
            assert_eq!(settled(sent(&d), &same).files.len(), 1);
        }
        for other in [Dest { path: "b".into(), ..d.clone() }, Dest { bucket: "other".into(), ..d.clone() }, Dest { region: "cn-beijing".into(), ..d.clone() }] {
            let st = settled(sent(&d), &other);
            assert!(st.files.is_empty() && st.last_run == 0 && st.place == place(&other));
        }
    }

    #[test]
    fn a_series_is_the_name_without_its_date() {
        let same = |a: &str, b: &str| series(a) == series(b);
        assert!(same("d/shop-20260101-030000.tar.gz", "d/shop-20261231-235959.tar.gz"));
        assert!(same("dockpanel-db-20261226_080422.sql.gz", "dockpanel-db-20261227_023853.sql.gz"));
        assert!(same("x-2026-01-01_03-00-00.zip", "x-2026-02-01_04-10-00.zip") && same("x-20260101030000.gz", "x-20260202040000.gz"));
        assert!(same("a-20260101-030000.sql.gz", "a-20260102-030000.sql.gz.enc"), "encryption may be switched on in between");
        for (a, b) in [("db1-20260101-030000.gz", "db2-20260101-030000.gz"), ("n-12345678.gz", "n-87654321.gz"), ("v1.gz", "v2.gz"), ("a/x-20260101.gz", "b/x-20260101.gz"), ("中文1.gz", "中文2.gz"), ("2026.gz", "2027.gz"), ("x-2026-1.gz", "x-2027-1.gz")] {
            assert!(!same(a, b), "{a} {b}");
        }
    }

    #[test]
    fn a_download_that_is_cut_off_leaves_nothing() {
        let local = std::env::temp_dir().join(format!("dpplus-part-{}.tar.gz", std::process::id()));
        let part = Part::beside(&local);
        assert!(part.0.to_str().unwrap().ends_with(".dpplus-part") && part.0 != Part::beside(&local).0);
        std::fs::write(&part.0, b"half").unwrap();
        let p = part.0.clone();
        drop(part);
        assert!(!p.exists());
    }

    #[test]
    fn paths_and_error_bodies_are_handled_plainly() {
        assert_eq!(enc("备份/a+b.gz"), "%E5%A4%87%E4%BB%BD/a%2Bb.gz");
        assert!(rel_ok("a/b.tar.gz") && !rel_ok("../a") && !rel_ok("/a") && !rel_ok("a//b") && !rel_ok("a/.b") && !rel_ok(""));
        assert_eq!(reason(403, "<Error><Code>SignatureDoesNotMatch</Code><Message>bad sig</Message></Error>"), "HTTP 403 SignatureDoesNotMatch：bad sig");
        assert!(id_ok("abc123def456") && !id_ok("../x") && !id_ok("ab"));
    }
}
