//! Pull from a running BaoTa panel over its API and write the same bundle
//! `scripts/plus/bt-export.py` writes, so the importer has one input format.
//!
//! What is asked of the source panel:
//!   - configuration is only read (lists, file bodies, certificate);
//!   - site files and database dumps come from backups the panel already has;
//!   - a new backup is made on the source only when the caller asks for it, with
//!     the panel's own "backup" action, and it stays in the panel's backup list.
//!
//! The API key is used for the length of the pull and never written anywhere.

use axum::{
    extract::Path,
    http::StatusCode,
    routing::{get, post},
    Json, Router,
};
use serde::Deserialize;
use serde_json::{json, Value};
use std::path::{Path as FsPath, PathBuf};
use std::sync::Mutex;
use tokio::io::AsyncWriteExt;

use super::btimport::INBOX;
use super::{err, run, write_atomic, ApiErr};
use crate::routes::AppState;

/// MD5, which BaoTa's request signature is built on. Not used for anything else.
pub fn md5_hex(input: &[u8]) -> String {
    const S: [u32; 64] = [
        7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 6, 10,
        15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21,
    ];
    let k: Vec<u32> = (0..64).map(|i| ((i as f64 + 1.0).sin().abs() * 4294967296.0) as u32).collect();
    let (mut a0, mut b0, mut c0, mut d0) = (0x67452301u32, 0xefcdab89u32, 0x98badcfeu32, 0x10325476u32);
    let mut msg = input.to_vec();
    msg.push(0x80);
    while msg.len() % 64 != 56 {
        msg.push(0);
    }
    msg.extend_from_slice(&(input.len() as u64).wrapping_mul(8).to_le_bytes());
    for chunk in msg.chunks(64) {
        let m: Vec<u32> = chunk.chunks(4).map(|w| u32::from_le_bytes([w[0], w[1], w[2], w[3]])).collect();
        let (mut a, mut b, mut c, mut d) = (a0, b0, c0, d0);
        for i in 0..64 {
            let (f, g) = match i / 16 {
                0 => ((b & c) | (!b & d), i),
                1 => ((d & b) | (!d & c), (5 * i + 1) % 16),
                2 => (b ^ c ^ d, (3 * i + 5) % 16),
                _ => (c ^ (b | !d), (7 * i) % 16),
            };
            let x = f.wrapping_add(a).wrapping_add(k[i]).wrapping_add(m[g]);
            a = d;
            d = c;
            c = b;
            b = b.wrapping_add(x.rotate_left(S[i]));
        }
        a0 = a0.wrapping_add(a);
        b0 = b0.wrapping_add(b);
        c0 = c0.wrapping_add(c);
        d0 = d0.wrapping_add(d);
    }
    let mut out = Vec::with_capacity(16);
    for v in [a0, b0, c0, d0] {
        out.extend_from_slice(&v.to_le_bytes());
    }
    hex::encode(out)
}

/// `request_token` for a given time: md5(time + md5(key)).
pub fn sign(time: &str, key: &str) -> String {
    md5_hex(format!("{time}{}", md5_hex(key.trim().as_bytes())).as_bytes())
}

/// Scheme, host and port of the panel address; any path (such as the panel's
/// security entrance) is dropped, since the API does not live under it.
pub fn base_url(raw: &str) -> Result<String, String> {
    let u = reqwest::Url::parse(raw.trim()).map_err(|_| "面板地址不合法，应形如 https://1.2.3.4:8888".to_string())?;
    if !matches!(u.scheme(), "http" | "https") {
        return Err("面板地址需要以 http:// 或 https:// 开头".into());
    }
    let host = u.host_str().ok_or("面板地址里没有主机名")?;
    Ok(match u.port() {
        Some(p) => format!("{}://{host}:{p}", u.scheme()),
        None => format!("{}://{host}", u.scheme()),
    })
}

/// A name from the source panel that is safe to use as a file name here.
fn safe_name(s: &str) -> bool {
    !s.is_empty() && s.len() <= 128 && !s.starts_with('.') && s.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))
}

/// BaoTa's schedule fields as a cron expression, or `None` when it has none.
pub fn cron_expr(kind: &str, where1: &Value, hour: &Value, minute: &Value) -> Option<String> {
    let int = |v: &Value| v.as_i64().or_else(|| v.as_str().and_then(|s| s.trim().parse().ok()));
    let (w1, h, m) = (int(where1), int(hour).unwrap_or(0), int(minute).unwrap_or(0));
    if !(0..24).contains(&h) || !(0..60).contains(&m) {
        return None;
    }
    match (kind, w1) {
        ("day", _) => Some(format!("{m} {h} * * *")),
        ("day-n", Some(n)) if (1..=31).contains(&n) => Some(format!("{m} {h} */{n} * *")),
        ("hour", _) => Some(format!("{m} * * * *")),
        ("hour-n", Some(n)) if (1..=23).contains(&n) => Some(format!("{m} */{n} * * *")),
        ("minute-n", Some(n)) if (1..=59).contains(&n) => Some(format!("*/{n} * * * *")),
        ("week", Some(n)) if (0..=7).contains(&n) => Some(format!("{m} {h} * * {}", n % 7)),
        ("month", Some(n)) if (1..=31).contains(&n) => Some(format!("{m} {h} {n} * *")),
        _ => None,
    }
}

/// Rewrite rules that are only comments or blank lines are no rules.
fn has_rules(text: &str) -> bool {
    text.lines().any(|l| !l.trim().is_empty() && !l.trim_start().starts_with('#'))
}

struct Bt {
    base: String,
    key: String,
    http: reqwest::Client,
}

impl Bt {
    fn new(url: &str, key: &str, insecure: bool) -> Result<Self, String> {
        let key = key.trim();
        if key.len() < 8 || key.len() > 128 || key.chars().any(|c| c.is_control() || c.is_whitespace()) {
            return Err("API 密钥格式不对（在宝塔「面板设置 → API 接口」里查看）".into());
        }
        let http = reqwest::Client::builder()
            .danger_accept_invalid_certs(insecure)
            .connect_timeout(std::time::Duration::from_secs(10))
            .build()
            .map_err(|e| e.to_string())?;
        Ok(Self { base: base_url(url)?, key: key.to_string(), http })
    }

    fn auth(&self) -> [(String, String); 2] {
        let t = chrono::Utc::now().timestamp().to_string();
        let token = sign(&t, &self.key);
        [("request_time".into(), t), ("request_token".into(), token)]
    }

    fn explain(&self, e: reqwest::Error) -> String {
        if e.is_timeout() {
            "连接宝塔超时".into()
        } else if e.is_connect() {
            let tls = format!("{e:?}").to_ascii_lowercase();
            if tls.contains("certificate") || tls.contains("invalidcertificate") {
                "宝塔面板用的是自签名证书，请勾选「跳过证书校验」后重试".into()
            } else {
                format!("连不上 {}，请检查地址、端口和防火墙", self.base)
            }
        } else {
            format!("请求宝塔失败：{}", e.without_url())
        }
    }

    /// One API call. A refusal of the key or of this node's IP is an error; any
    /// other answer is returned as it came, since `status: false` is also how
    /// the panel says "there is none".
    async fn call(&self, path: &str, action: &str, params: &[(&str, &str)], timeout: u64) -> Result<Value, String> {
        let mut form: Vec<(String, String)> = params.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect();
        form.extend(self.auth());
        let resp = self
            .http
            .post(format!("{}{path}?action={action}", self.base))
            .timeout(std::time::Duration::from_secs(timeout))
            .form(&form)
            .send()
            .await
            .map_err(|e| self.explain(e))?;
        let text = resp.text().await.map_err(|e| self.explain(e))?;
        let v: Value = serde_json::from_str(&text).map_err(|_| "对方返回的不是接口数据：请确认地址是宝塔面板，并且已在「面板设置 → API 接口」里开启 API".to_string())?;
        if v["status"] == false {
            let msg = v["msg"].as_str().unwrap_or("");
            if msg.contains("IP校验失败") {
                return Err(format!("{msg}。请把这个 IP 加到宝塔「API 接口」的 IP 白名单里"));
            }
            if msg.contains("密钥校验失败") || msg.contains("验证失败") {
                return Err(format!("宝塔拒绝了这个 API 密钥：{msg}"));
            }
        }
        Ok(v)
    }

    /// Rows of a panel table, whichever of the two shapes the panel answers in.
    async fn rows(&self, params: &[(&str, &str)]) -> Result<Vec<Value>, String> {
        let v = self.call("/data", "getData", params, 60).await?;
        if let Some(a) = v.as_array().or_else(|| v["data"].as_array()) {
            return Ok(a.clone());
        }
        Err(format!("读取 {} 失败：{}", params.iter().find(|p| p.0 == "table").map(|p| p.1).unwrap_or(""), v["msg"].as_str().unwrap_or("返回内容无法识别")))
    }

    /// A text file on the source, or `None` when it is missing or unreadable.
    async fn file_body(&self, path: &str) -> Option<String> {
        let v = self.call("/files", "GetFileBody", &[("path", path)], 60).await.ok()?;
        (v["status"] != false).then(|| v["data"].as_str().map(str::to_string)).flatten()
    }

    /// Stream a file from the source to `to`. The panel answers a failed
    /// download with JSON, which must not be mistaken for the file.
    async fn download(&self, remote: &str, to: &FsPath) -> Result<u64, String> {
        let mut q: Vec<(String, String)> = vec![("filename".into(), remote.to_string())];
        q.extend(self.auth());
        let mut resp = self.http.get(format!("{}/download", self.base)).query(&q).timeout(std::time::Duration::from_secs(6 * 3600)).send().await.map_err(|e| self.explain(e))?;
        let json = resp.headers().get("content-type").and_then(|v| v.to_str().ok()).is_some_and(|c| c.contains("json") || c.contains("text/html"));
        if !resp.status().is_success() || json {
            let body = resp.text().await.unwrap_or_default();
            let msg = serde_json::from_str::<Value>(&body).ok().and_then(|v| v["msg"].as_str().map(str::to_string)).unwrap_or_else(|| "宝塔没有给出这个文件".into());
            return Err(format!("下载 {remote} 失败：{msg}"));
        }
        let mut f = tokio::fs::OpenOptions::new().write(true).create_new(true).mode(0o600).open(to).await.map_err(|e| e.to_string())?;
        let mut n = 0u64;
        while let Some(chunk) = resp.chunk().await.map_err(|e| format!("下载 {remote} 中断：{}", self.explain(e)))? {
            f.write_all(&chunk).await.map_err(|e| format!("写入失败（磁盘满了？）：{e}"))?;
            n += chunk.len() as u64;
        }
        f.flush().await.map_err(|e| e.to_string())?;
        if n == 0 {
            return Err(format!("下载 {remote} 得到的是空文件"));
        }
        Ok(n)
    }

    /// The newest usable local backup of a site (`kind` 0) or database (1):
    async fn latest_backup(&self, kind: &str, id: &str) -> Result<Option<Backup>, String> {
        let rows = self.rows(&[("table", "backup"), ("search", id), ("type", kind), ("limit", "50"), ("p", "1")]).await?;
        let s = |v: &Value| v.as_str().map(str::to_string).unwrap_or_else(|| v.to_string());
        Ok(rows
            .iter()
            .filter(|r| (r["pid"].is_null() || s(&r["pid"]) == id) && (r["type"].is_null() || s(&r["type"]) == kind))
            // Backups kept only in cloud storage have a provider name or a `|` here.
            .filter(|r| r["filename"].as_str().is_some_and(|f| f.starts_with('/') && !f.contains('|')))
            .filter(|r| r["size"].as_u64().or_else(|| r["size"].as_str().and_then(|x| x.parse().ok())).unwrap_or(0) > 0)
            .max_by_key(|r| r["id"].as_i64().unwrap_or(0))
            .map(|r| Backup {
                file: r["filename"].as_str().unwrap_or("").to_string(),
                size: r["size"].as_u64().or_else(|| r["size"].as_str().and_then(|x| x.parse().ok())).unwrap_or(0),
                made: r["addtime"].as_str().and_then(|t| chrono::NaiveDateTime::parse_from_str(t.trim(), "%Y-%m-%d %H:%M:%S").ok()),
            }))
    }

    /// The backup to transfer, and what to say about it when it is not a recent
    /// one. The source makes a new one first if the caller allowed it.
    async fn backup(&self, kind: &str, id: &str, make: bool) -> Result<(Backup, Option<String>), String> {
        let have = self.latest_backup(kind, id).await?;
        let recent = have.as_ref().is_some_and(|b| b.recent(chrono::Local::now().naive_local()));
        match have {
            Some(b) if recent => Ok((b, None)),
            Some(b) if !make => {
                let note = format!("用的是宝塔上{}，之后的改动不在里面。要最新的数据，请先在宝塔里备份一次，或勾选「没有一天内的备份时让宝塔新建」，再重新拉取", b.dated());
                Ok((b, Some(note)))
            }
            None if !make => Err("宝塔上没有现成的本地备份（可以勾选「没有一天内的备份时让宝塔新建」，或先在宝塔里手动备份一次）".into()),
            have => match (self.make_backup(kind, id).await, have) {
                (Ok(b), _) => Ok((b, None)),
                (Err(e), Some(b)) => {
                    let note = format!("{e}。改用了宝塔上{}，之后的改动不在里面", b.dated());
                    Ok((b, Some(note)))
                }
                (Err(e), None) => Err(e),
            },
        }
    }

    async fn make_backup(&self, kind: &str, id: &str) -> Result<Backup, String> {
        let path = if kind == "0" { "/site" } else { "/database" };
        let v = self.call(path, "ToBackup", &[("id", id)], 4 * 3600).await?;
        if v["status"] == false {
            return Err(format!("宝塔新建备份失败：{}", v["msg"].as_str().unwrap_or("未知原因")));
        }
        self.latest_backup(kind, id).await?.ok_or_else(|| "宝塔说备份成功，但备份列表里找不到可下载的文件".to_string())
    }
}

/// A backup file on the source panel.
struct Backup {
    file: String,
    size: u64,
    /// By the source's own clock.
    made: Option<chrono::NaiveDateTime>,
}

impl Backup {
    /// Made within a day. The clocks may be in different time zones, which this
    /// is too coarse to care about.
    fn recent(&self, now: chrono::NaiveDateTime) -> bool {
        self.made.is_some_and(|m| now - m < chrono::Duration::hours(24))
    }

    fn dated(&self) -> String {
        self.made.map_or_else(|| "一份没有注明日期的备份".to_string(), |m| format!(" {} 的备份", m.format("%Y-%m-%d %H:%M")))
    }
}

/// Turn a downloaded site backup into `files.tar.gz`, rooted at the site directory.
async fn settle_site_archive(got: &FsPath, remote: &str, out: &FsPath) -> Result<(), String> {
    let (g, o) = (got.to_string_lossy().to_string(), out.to_string_lossy().to_string());
    if remote.ends_with(".tar.gz") || remote.ends_with(".tgz") {
        return std::fs::rename(got, out).map_err(|e| e.to_string());
    }
    if remote.ends_with(".zip") {
        let tmp = format!("{g}.d");
        std::fs::create_dir_all(&tmp).map_err(|e| e.to_string())?;
        // python's zipfile refuses absolute paths and `..` members on extraction.
        let r = async {
            run("python3", &["-I", "-c", super::pages::UNZIP, &g, &tmp], 3600).await.map_err(|e| format!("解压 zip 备份失败：{e}"))?;
            run("tar", &["-czf", &o, "-C", &tmp, "."], 3600).await.map_err(|e| format!("重新打包失败：{e}"))
        }
        .await;
        let _ = std::fs::remove_dir_all(&tmp);
        let _ = std::fs::remove_file(got);
        return r.map(|_| ());
    }
    let _ = std::fs::remove_file(got);
    Err(format!("不认识的站点备份格式：{}", remote.rsplit('/').next().unwrap_or("")))
}

/// Turn a downloaded database backup into `<name>.sql.gz`.
async fn settle_dump(got: &FsPath, remote: &str, out: &FsPath) -> Result<(), String> {
    let g = got.to_string_lossy().to_string();
    if remote.ends_with(".sql.gz") {
        return std::fs::rename(got, out).map_err(|e| e.to_string());
    }
    let tmp = format!("{g}.d");
    std::fs::create_dir_all(&tmp).map_err(|e| e.to_string())?;
    let r = async {
        let sql = if remote.ends_with(".zip") {
            run("python3", &["-m", "zipfile", "-e", &g, &tmp], 3600).await.map_err(|e| format!("解压备份失败（加了密码的备份无法使用）：{e}"))?;
            let mut found: Vec<PathBuf> = Vec::new();
            let mut stack = vec![PathBuf::from(&tmp)];
            while let Some(d) = stack.pop() {
                for e in std::fs::read_dir(&d).map_err(|e| e.to_string())?.flatten() {
                    let p = e.path();
                    let meta = std::fs::symlink_metadata(&p).map_err(|e| e.to_string())?;
                    if meta.is_dir() {
                        stack.push(p);
                    } else if meta.is_file() && p.extension().is_some_and(|x| x == "sql") {
                        found.push(p);
                    }
                }
            }
            if found.len() != 1 {
                return Err(format!("备份里有 {} 个 .sql 文件；只支持整库导出成单个文件的备份", found.len()));
            }
            found.remove(0)
        } else if remote.ends_with(".sql") {
            let p = PathBuf::from(format!("{tmp}/dump.sql"));
            std::fs::rename(got, &p).map_err(|e| e.to_string())?;
            p
        } else {
            return Err(format!("不认识的数据库备份格式：{}", remote.rsplit('/').next().unwrap_or("")));
        };
        let s = sql.to_string_lossy().to_string();
        run("gzip", &["-f", &s], 3600).await.map_err(|e| format!("压缩失败：{e}"))?;
        std::fs::rename(format!("{s}.gz"), out).map_err(|e| e.to_string())
    }
    .await;
    let _ = std::fs::remove_dir_all(&tmp);
    let _ = std::fs::remove_file(got);
    r
}

#[derive(Deserialize)]
struct ConnBody {
    url: String,
    key: String,
    #[serde(default)]
    insecure: bool,
}

/// POST /plus/bt/api/test — check the address and key, and list what is there.
async fn test(Json(b): Json<ConnBody>) -> Result<Json<Value>, ApiErr> {
    let bad = |e: String| err(StatusCode::BAD_REQUEST, &e);
    let bt = Bt::new(&b.url, &b.key, b.insecure).map_err(bad)?;
    let sys = bt.call("/system", "GetSystemTotal", &[], 20).await.map_err(|e| err(StatusCode::UNPROCESSABLE_ENTITY, &e))?;
    let sites = bt.rows(&[("table", "sites"), ("limit", "1000"), ("p", "1")]).await.map_err(|e| err(StatusCode::UNPROCESSABLE_ENTITY, &e))?;
    let dbs = bt.rows(&[("table", "databases"), ("limit", "1000"), ("p", "1")]).await.unwrap_or_default();
    let names: Vec<Value> = sites.iter().filter_map(|s| s["name"].as_str()).map(|n| json!(n)).collect();
    Ok(Json(json!({ "ok": true, "base": bt.base, "panel_version": sys["version"], "os": sys["system"], "sites": names, "databases": dbs.len() })))
}

#[derive(Deserialize)]
struct PullBody {
    url: String,
    key: String,
    #[serde(default)]
    insecure: bool,
    /// Site names to pull; empty means all of them.
    #[serde(default)]
    sites: Vec<String>,
    #[serde(default)]
    with_files: bool,
    #[serde(default)]
    with_db: bool,
    /// Let the source panel make a backup when it has none.
    #[serde(default)]
    make_backups: bool,
}

/// Free bytes on the filesystem holding `path`.
fn free_bytes(path: &FsPath) -> Option<u64> {
    let c = std::ffi::CString::new(path.to_str()?).ok()?;
    let mut st: libc::statvfs = unsafe { std::mem::zeroed() };
    // SAFETY: `c` is a valid NUL-terminated path and `st` a writable statvfs.
    if unsafe { libc::statvfs(c.as_ptr(), &mut st) } != 0 {
        return None;
    }
    Some(st.f_bavail as u64 * st.f_frsize as u64)
}

/// Space kept free for the node itself, whatever is being pulled.
const RESERVE: u64 = 1024 * 1024 * 1024;

/// Whether a download of `size` bytes fits. A zip from an older BaoTa is
/// rewritten after the download, so both copies exist for a moment.
pub fn fits(free: u64, size: u64) -> Result<(), String> {
    let need = size.saturating_mul(2).saturating_add(RESERVE);
    if free >= need {
        return Ok(());
    }
    let gb = |n: u64| format!("{:.1} GB", n as f64 / 1073741824.0);
    Err(format!("磁盘空间不够：这个文件 {}，下载和转换需要约 {}（含给系统留的 1 GB），备份目录所在磁盘只剩 {}", gb(size), gb(need), gb(free)))
}

fn room(dir: &FsPath, size: u64) -> Result<(), String> {
    match free_bytes(dir) {
        Some(free) => fits(free, size),
        None => Ok(()),
    }
}

/// What survives an agent restart: enough to say how a pull ended.
fn record(j: &Job) {
    let tail: Vec<&String> = j.log.iter().rev().take(200).rev().collect();
    let _ = write_atomic(&format!("{}/.pull-job.json", j.dir), json!({ "id": j.id, "state": j.state, "log": tail, "dir": j.dir }).to_string().as_bytes(), 0o600);
}

struct Job {
    id: String,
    state: &'static str,
    log: Vec<String>,
    dir: String,
}

static JOB: Mutex<Option<Job>> = Mutex::new(None);

fn say(line: impl Into<String>) {
    if let Some(j) = JOB.lock().unwrap_or_else(|p| p.into_inner()).as_mut() {
        j.log.push(format!("{} {}", chrono::Local::now().format("%H:%M:%S"), line.into()));
        let n = j.log.len();
        if n > 2000 {
            j.log.drain(0..n - 2000);
        }
    }
}

fn s(v: &Value) -> String {
    v.as_str().map(str::to_string).unwrap_or_else(|| if v.is_null() { String::new() } else { v.to_string() })
}

async fn pull(bt: &Bt, b: &PullBody, dir: &FsPath) -> Result<(), String> {
    let mut warnings: Vec<String> = vec!["通过 API 拉取不包含：重定向、目录密码保护、防盗链、子目录绑定、FTP 账号，以及 Node / Java / Go / Python 项目。需要这些请改用导出脚本。".into()];
    let sys = bt.call("/system", "GetSystemTotal", &[], 20).await?;
    let conf = bt.call("/system", "GetConcifInfo", &[], 20).await.unwrap_or(Value::Null);
    let webserver = conf["webserver"].as_str().unwrap_or("nginx").to_string();
    say(format!("已连接：宝塔 {}，{}", s(&sys["version"]), webserver));

    let all = bt.rows(&[("table", "sites"), ("limit", "1000"), ("p", "1")]).await?;
    let wanted: Vec<&Value> = all.iter().filter(|x| b.sites.is_empty() || x["name"].as_str().is_some_and(|n| b.sites.iter().any(|w| w == n))).collect();
    // One read of the proxy table serves every site; nothing on the source changes.
    let proxy_table: Vec<Value> = bt.file_body("/www/server/panel/data/proxyfile.json").await.and_then(|t| serde_json::from_str(&t).ok()).unwrap_or_default();

    let mut sites: Vec<Value> = Vec::new();
    let mut site_ids: Vec<String> = Vec::new();
    for row in wanted {
        let (id, name, path) = (s(&row["id"]), s(&row["name"]), s(&row["path"]));
        if !safe_name(&name) {
            warnings.push(format!("站点「{name}」的名称不能用作目录名，已跳过"));
            continue;
        }
        say(format!("站点 {name}：读取配置"));
        let rel = format!("sites/{name}");
        let sdir = dir.join(&rel);
        std::fs::create_dir_all(&sdir).map_err(|e| e.to_string())?;
        let mut notes: Vec<String> = Vec::new();

        let domains: Vec<Value> = bt.rows(&[("table", "domain"), ("list", "True"), ("search", &id)]).await.unwrap_or_default().iter().map(|d| json!({ "name": d["name"], "port": d["port"].as_i64().or_else(|| d["port"].as_str().and_then(|p| p.parse().ok())).unwrap_or(80) })).collect();
        let php = bt.call("/site", "GetSitePHPVersion", &[("siteName", &name)], 30).await.ok().and_then(|v| v["phpversion"].as_str().map(str::to_string));
        let ini = bt.call("/site", "GetDirUserINI", &[("id", &id), ("path", &path)], 30).await.unwrap_or(Value::Null);
        let run_path = ini["runPath"]["runPath"].as_str().unwrap_or("/").to_string();

        let mut bundle = json!({ "dir": rel, "rewrite": null, "ssl_fullchain": null, "ssl_privkey": null, "files_archive": null, "files_stats": {} });
        let mut rewrite = false;
        if webserver == "nginx" {
            if let Some(text) = bt.file_body(&format!("/www/server/panel/vhost/rewrite/{name}.conf")).await.filter(|t| has_rules(t)) {
                write_atomic(&sdir.join("rewrite.conf").to_string_lossy(), text.as_bytes(), 0o600)?;
                bundle["rewrite"] = json!(format!("{rel}/rewrite.conf"));
                rewrite = true;
            }
        }

        let ssl = bt.call("/site", "GetSSL", &[("siteName", &name)], 30).await.unwrap_or(Value::Null);
        let (cert, key) = (ssl["csr"].as_str().unwrap_or(""), ssl["key"].as_str().unwrap_or(""));
        let ssl_on = ssl["status"] == true;
        if ssl_on && cert.contains("BEGIN CERTIFICATE") && key.contains("PRIVATE KEY") {
            write_atomic(&sdir.join("fullchain.pem").to_string_lossy(), cert.as_bytes(), 0o600)?;
            write_atomic(&sdir.join("privkey.pem").to_string_lossy(), key.as_bytes(), 0o600)?;
            bundle["ssl_fullchain"] = json!(format!("{rel}/fullchain.pem"));
            bundle["ssl_privkey"] = json!(format!("{rel}/privkey.pem"));
        }

        let proxies: Vec<Value> = proxy_table
            .iter()
            .filter(|p| p["sitename"].as_str() == Some(name.as_str()))
            .map(|p| {
                let subs: Vec<Value> = p["subfilter"].as_array().map(|a| a.iter().filter(|x| !s(&x["sub1"]).is_empty()).map(|x| json!({ "from": x["sub1"], "to": x["sub2"] })).collect()).unwrap_or_default();
                json!({
                    "name": p["proxyname"], "path": p["proxydir"], "target": p["proxysite"], "host_header": p["todomain"], "websocket": true,
                    "cache": p["cache"] == 1, "cache_time": p["cachetime"], "sub_filters": subs, "advanced": p["advanced"] == 1,
                    "enabled": p["type"] == 1, "source": "panel", "file": null,
                })
            })
            .collect();

        if b.with_files {
            say(format!("站点 {name}：准备站点文件"));
            match bt.backup("0", &id, b.make_backups).await {
                Ok((Backup { file: remote, size, .. }, old)) => {
                    if let Some(old) = old {
                        say(format!("站点 {name}：{old}"));
                        notes.push(format!("站点文件{old}"));
                    }
                    say(format!("站点 {name}：下载 {}（{} MB）", remote.rsplit('/').next().unwrap_or(""), size / 1048576));
                    let got = sdir.join("files.part");
                    let _ = std::fs::remove_file(&got);
                    let out = sdir.join("files.tar.gz");
                    match async {
                        room(dir, size)?;
                        let n = bt.download(&remote, &got).await?;
                        settle_site_archive(&got, &remote, &out).await.map(|_| n)
                    }
                    .await
                    {
                        Ok(n) => {
                            bundle["files_archive"] = json!(format!("{rel}/files.tar.gz"));
                            bundle["files_stats"] = json!({ "bytes": n, "from_backup": remote.rsplit('/').next().unwrap_or("") });
                        }
                        Err(e) => {
                            let _ = std::fs::remove_file(&got);
                            say(format!("站点 {name}：文件没有拉取成功：{e}"));
                            bundle["files_error"] = json!(e);
                        }
                    }
                }
                Err(e) => {
                    say(format!("站点 {name}：{e}"));
                    bundle["files_error"] = json!(e);
                }
            }
        }

        site_ids.push(id.clone());
        sites.push(json!({
            "id": row["id"], "name": name, "path": path, "run_path": run_path,
            "status": if s(&row["status"]) == "0" { "stopped" } else { "running" },
            "project_type": row["project_type"].as_str().unwrap_or("PHP"), "php_version": php,
            "domains": domains, "bindings": [], "redirects": [], "dir_auth": [], "hotlink": { "enabled": false },
            "ssl": { "enabled": ssl_on }, "rewrite": { "present": rewrite }, "proxies": proxies,
            "compat": { "apache_htaccess": webserver == "apache", "notes": notes }, "pull_notes": notes, "bundle": bundle,
        }));
    }

    let mut databases: Vec<Value> = Vec::new();
    std::fs::create_dir_all(dir.join("databases")).map_err(|e| e.to_string())?;
    for row in bt.rows(&[("table", "databases"), ("limit", "1000"), ("p", "1")]).await.unwrap_or_default() {
        let (id, name, pid) = (s(&row["id"]), s(&row["name"]), s(&row["pid"]));
        // With a chosen set of sites, only their databases are in scope.
        if !b.sites.is_empty() && !site_ids.contains(&pid) {
            continue;
        }
        let kind = row["type"].as_str().unwrap_or("MySQL").to_string();
        let remote_db = row["db_type"].as_i64().unwrap_or(0) != 0;
        let (mut dump, mut dump_error) = (Value::Null, Value::Null);
        let mut size = Value::Null;
        if b.with_db && kind.eq_ignore_ascii_case("mysql") && safe_name(&name) {
            say(format!("数据库 {name}：准备导出文件"));
            match bt.backup("1", &id, b.make_backups).await {
                Ok((Backup { file: remote, size: bytes, .. }, old)) => {
                    if let Some(old) = old {
                        say(format!("数据库 {name}：{old}"));
                        warnings.push(format!("数据库 {name} {old}"));
                    }
                    say(format!("数据库 {name}：下载 {}（{} MB）", remote.rsplit('/').next().unwrap_or(""), bytes / 1048576));
                    let got = dir.join(format!("databases/{name}.part"));
                    let _ = std::fs::remove_file(&got);
                    let out = dir.join(format!("databases/{name}.sql.gz"));
                    match async {
                        room(dir, bytes)?;
                        bt.download(&remote, &got).await?;
                        settle_dump(&got, &remote, &out).await
                    }
                    .await
                    {
                        Ok(()) => {
                            dump = json!(format!("databases/{name}.sql.gz"));
                            size = json!(bytes);
                        }
                        Err(e) => {
                            let _ = std::fs::remove_file(&got);
                            say(format!("数据库 {name}：没有拉取成功：{e}"));
                            warnings.push(format!("数据库 {name} 没有拉取成功：{e}"));
                            dump_error = json!(e);
                        }
                    }
                }
                Err(e) => {
                    say(format!("数据库 {name}：{e}"));
                    warnings.push(format!("数据库 {name} 没有拉取：{e}"));
                    dump_error = json!(e);
                }
            }
        }
        databases.push(json!({
            "id": row["id"], "site_id": if site_ids.contains(&pid) { row["pid"].clone() } else { Value::Null }, "name": name, "username": row["username"],
            "type": if kind.eq_ignore_ascii_case("mysql") { "MySQL".to_string() } else { kind }, "password": null, "password_state": "omitted",
            "access": row["accept"], "remote_server": if remote_db { json!("remote") } else { Value::Null }, "size_bytes": size, "dump": dump, "dump_error": dump_error,
        }));
    }

    say("读取计划任务");
    let cron_rows = bt.call("/crontab", "GetCrontab", &[], 60).await.ok().and_then(|v| v.as_array().or_else(|| v["data"].as_array()).cloned()).unwrap_or_default();
    let crons: Vec<Value> = cron_rows
        .iter()
        .map(|r| {
            json!({
                "id": r["id"], "name": r["name"], "type": r["sType"],
                "cron_expr": cron_expr(r["type"].as_str().unwrap_or(""), &r["where1"], &r["where_hour"], &r["where_minute"]),
                "status": if s(&r["status"]) == "0" { "disabled" } else { "enabled" },
                "script": r["sBody"], "url": r["urladdress"], "target": r["sName"], "backup_to": r["backupTo"], "keep": r["save"], "notes": [],
            })
        })
        .collect();

    let manifest = json!({
        "schema_version": 1, "tool_version": format!("api-{}", super::VERSION), "mode": "api", "secrets_included": false,
        "generated_at": chrono::Utc::now().format("%Y-%m-%dT%H:%M:%SZ").to_string(),
        "host": { "os": sys["system"], "panel_version": sys["version"], "webserver": webserver, "source": bt.base },
        "export": { "with_files": b.with_files, "with_db": b.with_db, "with_secrets": true },
        "sites": sites, "databases": databases, "crons": crons,
        "ftps": [], "plugins": [], "firewall": {}, "docker": {}, "warnings": warnings,
    });
    write_atomic(&dir.join("manifest.json").to_string_lossy(), &serde_json::to_vec_pretty(&manifest).map_err(|e| e.to_string())?, 0o600)?;
    say(format!("完成：{} 个站点、{} 个数据库、{} 个计划任务", manifest["sites"].as_array().map_or(0, Vec::len), manifest["databases"].as_array().map_or(0, Vec::len), manifest["crons"].as_array().map_or(0, Vec::len)));
    Ok(())
}

/// POST /plus/bt/api/pull — start pulling in the background.
async fn start(Json(b): Json<PullBody>) -> Result<Json<Value>, ApiErr> {
    let bt = Bt::new(&b.url, &b.key, b.insecure).map_err(|e| err(StatusCode::BAD_REQUEST, &e))?;
    if b.sites.len() > 1000 || b.sites.iter().any(|n| !safe_name(n)) {
        return Err(err(StatusCode::BAD_REQUEST, "站点名称不合法"));
    }
    let host: String = bt.base.split("://").nth(1).unwrap_or("bt").chars().map(|c| if c.is_ascii_alphanumeric() || c == '.' || c == '-' { c } else { '_' }).take(60).collect();
    let dir = format!("{INBOX}/api-{host}-{}", chrono::Local::now().format("%Y%m%d-%H%M%S"));
    let id = uuid::Uuid::new_v4().simple().to_string();
    {
        let mut j = JOB.lock().unwrap_or_else(|p| p.into_inner());
        if j.as_ref().is_some_and(|j| j.state == "running") {
            return Err(err(StatusCode::CONFLICT, "已有一个拉取任务在进行中"));
        }
        if let Some(free) = free_bytes(FsPath::new(INBOX)).or_else(|| free_bytes(FsPath::new("/var/backups"))) {
            fits(free, 0).map_err(|_| err(StatusCode::BAD_REQUEST, &format!("备份目录所在磁盘只剩 {:.1} GB，不足 1 GB，先腾出空间再拉取", free as f64 / 1073741824.0)))?;
        }
        std::fs::create_dir_all(&dir).map_err(|e| err(StatusCode::UNPROCESSABLE_ENTITY, &e.to_string()))?;
        let _ = std::fs::set_permissions(&dir, std::os::unix::fs::PermissionsExt::from_mode(0o700));
        let job = Job { id: id.clone(), state: "running", log: Vec::new(), dir: dir.clone() };
        record(&job);
        *j = Some(job);
    }
    tokio::spawn(async move {
        let r = pull(&bt, &b, FsPath::new(&dir)).await;
        if let Err(e) = &r {
            say(format!("失败：{e}"));
        }
        if let Some(j) = JOB.lock().unwrap_or_else(|p| p.into_inner()).as_mut() {
            j.state = if r.is_ok() { "done" } else { "failed" };
            record(j);
        }
    });
    Ok(Json(json!({ "ok": true, "job": id })))
}

/// GET /plus/bt/api/pull/{job} — progress of a pull.
async fn status(Path(job): Path<String>) -> Result<Json<Value>, ApiErr> {
    let j = JOB.lock().unwrap_or_else(|p| p.into_inner());
    match j.as_ref().filter(|j| j.id == job) {
        Some(j) => Ok(Json(json!({ "state": j.state, "log": j.log, "dir": j.dir }))),
        None => {
            // Not in memory: the agent was restarted since. The record in the bundle says how far it got.
            for e in std::fs::read_dir(INBOX).into_iter().flatten().flatten() {
                let Ok(text) = std::fs::read_to_string(e.path().join(".pull-job.json")) else { continue };
                let Ok(mut v) = serde_json::from_str::<Value>(&text) else { continue };
                if v["id"].as_str() != Some(job.as_str()) {
                    continue;
                }
                if v["state"] == "running" {
                    v["state"] = json!("failed");
                    if let Some(log) = v["log"].as_array_mut() {
                        log.push(json!("代理程序在拉取途中重启了，任务已中断。已下载的部分留在迁移包目录里，请重新拉取。"));
                    }
                }
                return Ok(Json(json!({ "state": v["state"], "log": v["log"], "dir": v["dir"] })));
            }
            Err(err(StatusCode::NOT_FOUND, "没有这个拉取任务"))
        }
    }
}

pub fn router() -> Router<AppState> {
    Router::new().route("/plus/bt/api/test", post(test)).route("/plus/bt/api/pull", post(start)).route("/plus/bt/api/pull/{job}", get(status))
}

#[cfg(test)]
mod tests {
    #[test]
    fn a_download_needs_twice_its_size_plus_the_reserve() {
        let gb = 1024 * 1024 * 1024u64;
        assert!(super::fits(3 * gb, gb).is_ok());
        assert!(super::fits(3 * gb - 1, gb).is_err());
        assert!(super::fits(gb, 0).is_ok());
        assert!(super::fits(gb - 1, 0).is_err());
        assert!(super::fits(2 * gb, gb).unwrap_err().contains("只剩 2.0 GB"));
    }

    use super::*;

    #[test]
    fn md5_matches_the_reference_vectors() {
        assert_eq!(md5_hex(b""), "d41d8cd98f00b204e9800998ecf8427e");
        assert_eq!(md5_hex(b"abc"), "900150983cd24fb0d6963f7d28e17f72");
        assert_eq!(md5_hex(b"The quick brown fox jumps over the lazy dog"), "9e107d9d372bb6826bd81d3542a419d6");
        // Longer than one block, and exactly at the padding boundary.
        assert_eq!(md5_hex(b"12345678901234567890123456789012345678901234567890123456789012345678901234567890"), "57edf4a22be3c955ac49da2e2107b67a");
        assert_eq!(md5_hex(&[b'a'; 56]), "3b0c8ac703f828b04c6c197006d17218");
    }

    #[test]
    fn the_signature_is_md5_of_time_and_hashed_key() {
        assert_eq!(sign("1700000000", " test-key-123 "), md5_hex(format!("1700000000{}", md5_hex(b"test-key-123")).as_bytes()));
    }

    #[test]
    fn panel_addresses_lose_their_path_and_must_be_http() {
        assert_eq!(base_url(" https://1.2.3.4:8888/abc123/ ").unwrap(), "https://1.2.3.4:8888");
        assert_eq!(base_url("http://bt.example.com").unwrap(), "http://bt.example.com");
        assert!(base_url("ftp://x").is_err() && base_url("1.2.3.4:8888").is_err() && base_url("file:///etc/passwd").is_err());
    }

    #[test]
    fn schedules_convert_like_the_export_script() {
        let n = |x: i64| json!(x);
        assert_eq!(cron_expr("day", &Value::Null, &n(2), &n(30)).as_deref(), Some("30 2 * * *"));
        assert_eq!(cron_expr("day-n", &json!("3"), &n(1), &n(0)).as_deref(), Some("0 1 */3 * *"));
        assert_eq!(cron_expr("hour", &Value::Null, &Value::Null, &n(15)).as_deref(), Some("15 * * * *"));
        assert_eq!(cron_expr("hour-n", &n(6), &Value::Null, &n(5)).as_deref(), Some("5 */6 * * *"));
        assert_eq!(cron_expr("minute-n", &n(10), &Value::Null, &Value::Null).as_deref(), Some("*/10 * * * *"));
        assert_eq!(cron_expr("week", &n(7), &n(4), &n(0)).as_deref(), Some("0 4 * * 0"));
        assert_eq!(cron_expr("month", &n(15), &n(4), &n(0)).as_deref(), Some("0 4 15 * *"));
        assert!(cron_expr("second-n", &n(5), &Value::Null, &Value::Null).is_none());
        assert!(cron_expr("day", &Value::Null, &n(99), &n(0)).is_none() && cron_expr("minute-n", &n(0), &Value::Null, &Value::Null).is_none());
    }

    #[test]
    fn an_old_backup_is_told_from_a_recent_one() {
        let at = |s: &str| chrono::NaiveDateTime::parse_from_str(s, "%Y-%m-%d %H:%M:%S").ok();
        let b = |s: &str| Backup { file: "/x".into(), size: 1, made: at(s) };
        let now = at("2026-12-28 12:00:00").unwrap();
        assert!(b("2026-12-28 03:00:00").recent(now) && b("2026-12-28 15:00:00").recent(now));
        assert!(!b("2026-12-27 11:00:00").recent(now) && !b("").recent(now));
        assert!(b("2026-05-01 03:00:00").dated().contains("2026-05-01 03:00") && b("").dated().contains("没有注明日期"));
    }

    #[test]
    fn names_and_rules_are_judged_before_use() {
        assert!(safe_name("shop.example.com") && safe_name("db_1"));
        assert!(!safe_name("../x") && !safe_name(".hidden") && !safe_name("a/b") && !safe_name("") && !safe_name("中文站"));
        assert!(has_rules("# note\nlocation / { }\n") && !has_rules("# only a comment\n\n"));
        assert!(Bt::new("https://1.2.3.4:8888", "short", false).is_err() && Bt::new("https://1.2.3.4:8888", "has space in key", false).is_err());
    }
}
