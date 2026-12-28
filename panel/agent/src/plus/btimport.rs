//! Node-side half of the BaoTa import: read a bundle written by
//! `scripts/plus/bt-export.py`, hand its text parts to the panel, unpack a
//! site's files, and stage a database dump where the panel's own importer
//! looks. Creating sites and databases stays with the panel; nothing here
//! writes a vhost.
//!
//! The bundle is data from another machine. Every path taken from its manifest
//! is resolved inside the bundle directory and refused otherwise.

use std::os::unix::fs::MetadataExt;
use std::path::{Path as FsPath, PathBuf};

use axum::{http::StatusCode, routing::post, Json, Router};
use serde::Deserialize;
use serde_json::{json, Value};

use super::{err, run, ApiErr};
use crate::routes::{is_valid_domain, AppState};

const DUMP_DIR: &str = "/var/backups/dockpanel/databases";
/// Where bundles are expected: readable by the sandboxed agent, not served by nginx.
pub const INBOX: &str = "/var/backups/dockpanel/bt-import";
const MAX_MANIFEST: u64 = 32 * 1024 * 1024;
const MAX_TEXT: u64 = 1024 * 1024;

/// The bundle directory: absolute, existing, and not inside a web root.
fn bundle_dir(dir: &str) -> Result<PathBuf, String> {
    let ok = dir.starts_with('/') && dir.len() <= 400 && !dir.split('/').any(|s| s == "..") && !dir.chars().any(|c| c.is_control());
    if !ok {
        return Err("迁移包目录需要是绝对路径".into());
    }
    if ["/root", "/home", "/tmp", "/var/tmp", "/run/user"].iter().any(|h| dir == *h || dir.starts_with(&format!("{h}/"))) {
        return Err(format!("面板的代理程序出于安全隔离看不到 /root、/home 和 /tmp，请把迁移包移到 {INBOX}/ 下再读取"));
    }
    let p = std::fs::canonicalize(dir).map_err(|_| format!("目录不存在：{dir}"))?;
    if !p.is_dir() {
        return Err(format!("不是目录：{dir}"));
    }
    if p.starts_with("/var/www") || p.starts_with("/www/wwwroot") {
        return Err(format!("迁移包不能放在网站目录里（会被外部下载到），请移到 {INBOX}/ 下"));
    }
    if !p.join("manifest.json").is_file() {
        return Err("目录里没有 manifest.json，这不是 bt-export.py 导出的迁移包".into());
    }
    Ok(p)
}

/// A path the manifest names, resolved inside the bundle and nowhere else.
fn inside(base: &FsPath, rel: &str) -> Result<PathBuf, String> {
    if rel.is_empty() || rel.starts_with('/') || rel.split('/').any(|s| s == "..") || rel.chars().any(|c| c.is_control()) {
        return Err(format!("迁移包里的路径不合法：{rel}"));
    }
    let p = std::fs::canonicalize(base.join(rel)).map_err(|_| format!("迁移包里缺少文件：{rel}"))?;
    if !p.starts_with(base) {
        return Err(format!("迁移包里的路径指向包外：{rel}"));
    }
    Ok(p)
}

fn manifest(base: &FsPath) -> Result<Value, String> {
    let f = base.join("manifest.json");
    if std::fs::metadata(&f).map(|m| m.len()).unwrap_or(0) > MAX_MANIFEST {
        return Err("manifest.json 过大".into());
    }
    let v: Value = serde_json::from_str(&std::fs::read_to_string(&f).map_err(|e| format!("读取 manifest.json 失败：{e}"))?).map_err(|e| format!("manifest.json 不是合法的 JSON：{e}"))?;
    if v["schema_version"] != 1 {
        return Err(format!("不支持的迁移包版本：{}（本面板支持 1）", v["schema_version"]));
    }
    Ok(v)
}

fn text(base: &FsPath, rel: Option<&str>) -> Result<String, String> {
    let Some(rel) = rel.filter(|r| !r.is_empty()) else { return Ok(String::new()) };
    let p = inside(base, rel)?;
    if std::fs::metadata(&p).map(|m| m.len()).unwrap_or(0) > MAX_TEXT {
        return Err(format!("文件过大：{rel}"));
    }
    std::fs::read_to_string(&p).map_err(|e| format!("读取 {rel} 失败：{e}"))
}

fn find<'a>(m: &'a Value, list: &str, key: &str, want: &str) -> Option<&'a Value> {
    m[list].as_array()?.iter().find(|x| x[key].as_str() == Some(want) || x[key].to_string() == want)
}

#[derive(Deserialize)]
struct DirBody {
    dir: String,
}

/// The manifest, with every secret removed and each file checked for presence.
async fn inspect(Json(b): Json<DirBody>) -> Result<Json<Value>, ApiErr> {
    let bad = |e: String| err(StatusCode::BAD_REQUEST, &e);
    let base = bundle_dir(&b.dir).map_err(bad)?;
    let mut m = manifest(&base).map_err(bad)?;
    let exists = |rel: &Value| rel.as_str().map(|r| inside(&base, r).is_ok()).unwrap_or(false);
    if let Some(sites) = m["sites"].as_array_mut() {
        for s in sites {
            let files = exists(&s["bundle"]["files_archive"]);
            let key = exists(&s["bundle"]["ssl_privkey"]);
            let cert = exists(&s["bundle"]["ssl_fullchain"]);
            s["_has"] = json!({ "files": files, "cert": cert, "key": key });
            if let Some(o) = s.as_object_mut() {
                o.remove("project_config");
            }
        }
    }
    for list in ["databases", "ftps"] {
        if let Some(rows) = m[list].as_array_mut() {
            for r in rows {
                let has = exists(&r["dump"]);
                let had_password = r["password"].is_string();
                r["password"] = Value::Null;
                r["_has"] = json!({ "dump": has, "password": had_password });
            }
        }
    }
    Ok(Json(json!({ "dir": base, "manifest": m })))
}

#[derive(Deserialize)]
struct SiteBody {
    dir: String,
    site: String,
    #[serde(default)]
    domain: String,
}

/// The text parts of one site: rewrite rules, certificate and key.
async fn site_parts(Json(b): Json<SiteBody>) -> Result<Json<Value>, ApiErr> {
    let bad = |e: String| err(StatusCode::BAD_REQUEST, &e);
    let base = bundle_dir(&b.dir).map_err(bad)?;
    let m = manifest(&base).map_err(bad)?;
    let s = find(&m, "sites", "name", &b.site).ok_or_else(|| err(StatusCode::NOT_FOUND, "迁移包里没有这个站点"))?;
    let bundle = &s["bundle"];
    Ok(Json(json!({
        "rewrite": text(&base, bundle["rewrite"].as_str()).map_err(bad)?,
        "certificate": text(&base, bundle["ssl_fullchain"].as_str()).map_err(bad)?,
        "private_key": text(&base, bundle["ssl_privkey"].as_str()).map_err(bad)?,
    })))
}

/// The first name in a `.tar.gz`; empty when it cannot be read.
async fn first_member(archive: &str) -> String {
    use tokio::io::AsyncBufReadExt;
    let mut cmd = crate::safe_cmd::safe_command("tar");
    cmd.args(["-tzf", archive]).stdout(std::process::Stdio::piped()).stderr(std::process::Stdio::null()).kill_on_drop(true);
    let Ok(mut child) = cmd.spawn() else { return String::new() };
    let mut line = String::new();
    if let Some(out) = child.stdout.take() {
        let _ = tokio::time::timeout(std::time::Duration::from_secs(60), tokio::io::BufReader::new(out).read_line(&mut line)).await;
    }
    let _ = child.kill().await;
    line.trim_end().to_string()
}

/// BaoTa's button packs a site as `./…`, its scheduled backup as `<folder>/…`.
/// tar was given that one folder, so it is always the first member.
fn wrapped_in(first: &str, folder: &str) -> bool {
    !folder.is_empty() && folder != "." && first == format!("{folder}/")
}

/// A `.user.ini` without BaoTa's `open_basedir`, or `None` when it has none.
/// The setting names directories of the old server; PHP would refuse every file
/// of the site here.
fn without_basedir(text: &str) -> Option<String> {
    let theirs = |l: &&str| l.split('=').next().is_some_and(|k| k.trim().eq_ignore_ascii_case("open_basedir"));
    text.lines().any(|l| theirs(&l)).then(|| text.lines().filter(|l| !theirs(l)).map(|l| format!("{l}\n")).collect())
}

/// Take that setting out of every `.user.ini` below `dir`. Returns how many had it.
fn free_user_ini(dir: &FsPath) -> Result<usize, String> {
    let (mut n, mut stack) = (0, vec![dir.to_path_buf()]);
    while let Some(d) = stack.pop() {
        for e in std::fs::read_dir(&d).into_iter().flatten().flatten() {
            let (Ok(kind), path) = (e.file_type(), e.path()) else { continue };
            if kind.is_dir() {
                stack.push(path);
            } else if kind.is_file() && e.file_name() == ".user.ini" {
                let Some(rest) = std::fs::read(&path).ok().and_then(|b| without_basedir(&String::from_utf8_lossy(&b))) else { continue };
                let done = if rest.trim().is_empty() { std::fs::remove_file(&path).map_err(|e| e.to_string()) } else { super::write_atomic(&path.to_string_lossy(), rest.as_bytes(), 0o644) };
                done.map_err(|e| format!("无法修改 {}：{e}", path.display()))?;
                n += 1;
            }
        }
    }
    Ok(n)
}

/// Unpack a site's files into the site the panel has just created.
///
/// BaoTa's site directory holds the whole project and `run_path` names the web
/// root inside it; here the web root is always `{site}/public`. So a site whose
/// run path is `/` unpacks into `public`, and any other unpacks into the site
/// directory with `public` pointing at the run path.
async fn site_files(Json(b): Json<SiteBody>) -> Result<Json<Value>, ApiErr> {
    let bad = |e: String| err(StatusCode::BAD_REQUEST, &e);
    let fail = |e: String| err(StatusCode::UNPROCESSABLE_ENTITY, &e);
    if !is_valid_domain(&b.domain) {
        return Err(bad("目标域名不合法".into()));
    }
    let base = bundle_dir(&b.dir).map_err(bad)?;
    let m = manifest(&base).map_err(bad)?;
    let s = find(&m, "sites", "name", &b.site).ok_or_else(|| err(StatusCode::NOT_FOUND, "迁移包里没有这个站点"))?;
    let archive = inside(&base, s["bundle"]["files_archive"].as_str().unwrap_or("")).map_err(|_| bad("这个站点没有导出文件（导出时需要加 --with-files）".into()))?;
    let site_dir = format!("/var/www/{}", b.domain);
    let public = format!("{site_dir}/public");
    let meta = std::fs::metadata(&public).map_err(|_| fail(format!("目标站点目录不存在：{public}")))?;
    let owner = format!("{}:{}", meta.uid(), meta.gid());

    let run_path = s["run_path"].as_str().unwrap_or("/").trim_matches('/').to_string();
    if !run_path.is_empty() && (run_path.split('/').any(|p| p == ".." || p.is_empty()) || !run_path.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '/' | '.' | '_' | '-'))) {
        return Err(bad(format!("运行目录不合法：{run_path}")));
    }
    let _guard = crate::site_lock::lock_site(&b.domain).await;
    let dest = if run_path.is_empty() { public.clone() } else { site_dir.clone() };
    let archive = archive.to_string_lossy().to_string();
    // GNU tar refuses absolute names and `..` members, and holds back symlinks
    // that point outside until every regular file is in place.
    let mut args = vec!["-xzf", &archive, "-C", &dest, "--no-same-owner", "--no-same-permissions", "--delay-directory-restore"];
    let folder = s["path"].as_str().unwrap_or("").trim_end_matches('/').rsplit('/').next().unwrap_or("").to_string();
    if m["mode"] == "api" && wrapped_in(&first_member(&archive).await, &folder) {
        args.push("--strip-components=1");
    }
    run("tar", &args, 3600).await.map_err(|e| fail(format!("解压失败：{e}")))?;
    let mut notes: Vec<String> = Vec::new();
    let root = PathBuf::from(&dest);
    let freed = tokio::task::spawn_blocking(move || free_user_ini(&root)).await.map_err(|e| fail(e.to_string()))?.map_err(fail)?;
    if freed > 0 {
        notes.push("去掉了 .user.ini 里的 open_basedir：那是旧服务器的目录，留着的话网站打不开".into());
    }
    if !run_path.is_empty() && run_path != "public" {
        let target = format!("{site_dir}/{run_path}");
        if !FsPath::new(&target).is_dir() {
            return Err(fail(format!("文件已解压，但压缩包里没有运行目录 {run_path}")));
        }
        // The fresh site's `public` holds only the panel's placeholder page.
        let old = format!("{site_dir}/.public.before-import");
        let _ = std::fs::remove_dir_all(&old);
        std::fs::rename(&public, &old).map_err(|e| fail(e.to_string()))?;
        if let Err(e) = std::os::unix::fs::symlink(&run_path, &public) {
            let _ = std::fs::rename(&old, &public);
            return Err(fail(e.to_string()));
        }
        let _ = std::fs::remove_dir_all(&old);
        notes.push(format!("运行目录是 {run_path}，已让 public 指向它"));
    }
    if run_path.is_empty() {
        run("chown", &["-R", "-h", &owner, &public], 1800).await.map_err(|e| fail(format!("设置文件属主失败：{e}")))?;
    } else {
        // Everything landed in the site directory; give it to the site's user and
        // leave the directory itself as the panel made it.
        let top = std::fs::metadata(&site_dir).map(|m| format!("{}:{}", m.uid(), m.gid())).unwrap_or_else(|_| owner.clone());
        run("chown", &["-R", "-h", &owner, &site_dir], 1800).await.map_err(|e| fail(format!("设置文件属主失败：{e}")))?;
        let _ = run("chown", &["-h", &top, &site_dir], 30).await;
    }
    let stats = &s["bundle"]["files_stats"];
    Ok(Json(json!({ "ok": true, "files": stats["files"], "bytes": stats["bytes"], "note": notes.join("；") })))
}

#[derive(Deserialize)]
struct DbBody {
    dir: String,
    database: String,
    /// The database the panel created for it.
    target: String,
}

/// Copy a dump to where the panel's importer reads dumps, under a fresh name.
async fn db_stage(Json(b): Json<DbBody>) -> Result<Json<Value>, ApiErr> {
    let bad = |e: String| err(StatusCode::BAD_REQUEST, &e);
    let ident = |s: &str| !s.is_empty() && s.len() <= 64 && s.chars().all(|c| c.is_ascii_alphanumeric() || c == '_');
    if !ident(&b.target) {
        return Err(bad("目标数据库名不合法".into()));
    }
    let base = bundle_dir(&b.dir).map_err(bad)?;
    let m = manifest(&base).map_err(bad)?;
    let d = find(&m, "databases", "name", &b.database).ok_or_else(|| err(StatusCode::NOT_FOUND, "迁移包里没有这个数据库"))?;
    let dump = inside(&base, d["dump"].as_str().unwrap_or("")).map_err(|_| bad("这个数据库没有导出文件（导出时需要加 --with-db）".into()))?;
    if !dump.to_string_lossy().ends_with(".sql.gz") {
        return Err(bad("导出文件不是 .sql.gz".into()));
    }
    let dir = format!("{DUMP_DIR}/{}", b.target);
    std::fs::create_dir_all(&dir).map_err(|e| err(StatusCode::UNPROCESSABLE_ENTITY, &e.to_string()))?;
    let name = format!("bt-import-{}.sql.gz", chrono::Utc::now().format("%Y%m%d-%H%M%S"));
    let to = format!("{dir}/{name}");
    std::fs::copy(&dump, &to).map_err(|e| err(StatusCode::UNPROCESSABLE_ENTITY, &format!("复制导出文件失败：{e}")))?;
    let _ = std::fs::set_permissions(&to, std::os::unix::fs::PermissionsExt::from_mode(0o600));
    Ok(Json(json!({ "ok": true, "filename": name, "bytes": std::fs::metadata(&to).map(|m| m.len()).unwrap_or(0) })))
}

/// The name `db_stage` gives its copies: `bt-import-YYYYMMDD-HHMMSS.sql.gz`.
pub fn is_staged_dump(name: &str) -> bool {
    name.strip_prefix("bt-import-").and_then(|r| r.strip_suffix(".sql.gz")).is_some_and(|mid| mid.len() == 15 && mid.bytes().enumerate().all(|(i, c)| if i == 8 { c == b'-' } else { c.is_ascii_digit() }))
}

#[derive(Deserialize)]
struct UnstageBody {
    target: String,
    filename: String,
}

/// Remove a staged dump once the import that needed it is over. Only a file
/// `db_stage` itself could have made is accepted.
async fn db_unstage(Json(b): Json<UnstageBody>) -> Result<Json<Value>, ApiErr> {
    let ident = |s: &str| !s.is_empty() && s.len() <= 64 && s.chars().all(|c| c.is_ascii_alphanumeric() || c == '_');
    if !ident(&b.target) || !is_staged_dump(&b.filename) {
        return Err(err(StatusCode::BAD_REQUEST, "不是导入时暂存的文件"));
    }
    let removed = std::fs::remove_file(format!("{DUMP_DIR}/{}/{}", b.target, b.filename)).is_ok();
    Ok(Json(json!({ "ok": true, "removed": removed })))
}

fn tree_size(dir: &FsPath) -> (u64, u64) {
    let (mut bytes, mut files, mut stack) = (0u64, 0u64, vec![dir.to_path_buf()]);
    while let Some(d) = stack.pop() {
        for e in std::fs::read_dir(&d).into_iter().flatten().flatten() {
            match std::fs::symlink_metadata(e.path()) {
                Ok(m) if m.is_dir() => stack.push(e.path()),
                Ok(m) if m.is_file() => {
                    bytes += m.len();
                    files += 1;
                }
                _ => {}
            }
        }
    }
    (bytes, files)
}

/// GET /plus/bt/bundles — the bundles lying in the inbox, newest first.
async fn bundles() -> Json<Value> {
    let mut out: Vec<Value> = Vec::new();
    for e in std::fs::read_dir(INBOX).into_iter().flatten().flatten() {
        let (path, name) = (e.path(), e.file_name().to_string_lossy().to_string());
        let Ok(meta) = std::fs::symlink_metadata(&path) else { continue };
        if !meta.is_dir() || name.starts_with('.') {
            continue;
        }
        let m = manifest(&path).ok();
        let (bytes, files) = tree_size(&path);
        let count = |k: &str| m.as_ref().and_then(|m| m[k].as_array().map(Vec::len)).unwrap_or(0);
        out.push(json!({
            "name": name, "dir": path.to_string_lossy(), "bytes": bytes, "files": files,
            "modified": meta.mtime(),
            "valid": m.is_some(), "sites": count("sites"), "databases": count("databases"),
            "has_secrets": path.join("secrets").exists() || m.as_ref().is_some_and(|m| m["export"]["with_secrets"] == true),
        }));
    }
    out.sort_by_key(|b| std::cmp::Reverse(b["modified"].as_i64().unwrap_or(0)));
    Json(json!({ "inbox": INBOX, "bundles": out }))
}

#[derive(Deserialize)]
struct RemoveBody {
    name: String,
}

/// POST /plus/bt/bundles/remove — delete one bundle from the inbox. Takes a
/// bare directory name, never a path, and never follows a link out of the inbox.
async fn bundle_remove(Json(b): Json<RemoveBody>) -> Result<Json<Value>, ApiErr> {
    let n = b.name.as_str();
    if n.is_empty() || n.len() > 200 || n.starts_with('.') || !n.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_')) {
        return Err(err(StatusCode::BAD_REQUEST, "迁移包名称不合法"));
    }
    let path = FsPath::new(INBOX).join(n);
    match std::fs::symlink_metadata(&path) {
        Ok(m) if m.is_dir() => {}
        Ok(_) => return Err(err(StatusCode::BAD_REQUEST, "这不是一个迁移包目录")),
        Err(_) => return Err(err(StatusCode::NOT_FOUND, "没有这个迁移包")),
    }
    if path.canonicalize().ok().and_then(|p| p.parent().map(|x| x.to_path_buf())) != FsPath::new(INBOX).canonicalize().ok() {
        return Err(err(StatusCode::BAD_REQUEST, "迁移包不在收件目录里"));
    }
    let (bytes, _) = tree_size(&path);
    std::fs::remove_dir_all(&path).map_err(|e| err(StatusCode::BAD_REQUEST, &format!("删除失败：{e}")))?;
    Ok(Json(json!({ "ok": true, "freed": bytes })))
}

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/plus/bt/inspect", post(inspect))
        .route("/plus/bt/site-parts", post(site_parts))
        .route("/plus/bt/site-files", post(site_files))
        .route("/plus/bt/db-stage", post(db_stage))
        .route("/plus/bt/db-unstage", post(db_unstage))
        .route("/plus/bt/bundles", axum::routing::get(bundles))
        .route("/plus/bt/bundles/remove", post(bundle_remove))
}

#[cfg(test)]
mod tests {

    #[test]
    fn only_a_scheduled_backup_is_wrapped_in_its_folder() {
        assert!(super::wrapped_in("shop.example.com/", "shop.example.com"));
        assert!(!super::wrapped_in("./", "shop.example.com") && !super::wrapped_in("static/", "shop.example.com"));
        assert!(!super::wrapped_in("shop.example.com", "shop.example.com") && !super::wrapped_in("/", "") && !super::wrapped_in("./", "."));
    }
    #[test]
    fn only_names_the_stager_makes_count_as_staged_dumps() {
        assert!(super::is_staged_dump("bt-import-20261225-071400.sql.gz"));
        for bad in ["bt-import-.sql.gz", "bt-import-20261225-0714.sql.gz", "bt-import-2026122a-071400.sql.gz", "nightly-20261225-071400.sql.gz", "bt-import-20261225-071400.sql", "../bt-import-20261225-071400.sql.gz"] {
            assert!(!super::is_staged_dump(bad), "{bad}");
        }
    }

    use super::*;

    fn tmp(name: &str) -> PathBuf {
        // Not the system temp directory: bundles under /tmp are refused by design.
        let d = std::path::Path::new("/dev/shm").join(format!("dpplus-bt-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(d.join("sites/a")).unwrap();
        std::fs::canonicalize(d).unwrap()
    }

    #[test]
    fn the_old_servers_basedir_is_taken_out_of_user_ini() {
        assert_eq!(without_basedir("open_basedir=/www/wwwroot/a/:/tmp/").as_deref(), Some(""));
        assert_eq!(without_basedir("memory_limit=1G\r\n Open_Basedir = /www/wwwroot/a/\n").as_deref(), Some("memory_limit=1G\n"));
        assert!(without_basedir("; open_basedir=/x\nmemory_limit=1G").is_none());
        let base = tmp("userini");
        std::fs::write(base.join(".user.ini"), "open_basedir=/www/wwwroot/a/:/tmp/").unwrap();
        std::fs::write(base.join("sites/a/.user.ini"), "open_basedir=/www/x\nmax_execution_time=60\n").unwrap();
        std::fs::write(base.join("keep.ini"), "open_basedir=/www/x\n").unwrap();
        std::os::unix::fs::symlink(base.join("keep.ini"), base.join("sites/.user.ini")).unwrap();
        assert_eq!(free_user_ini(&base), Ok(2));
        assert!(!base.join(".user.ini").exists());
        assert_eq!(std::fs::read_to_string(base.join("sites/a/.user.ini")).unwrap(), "max_execution_time=60\n");
        assert_eq!(std::fs::read_to_string(base.join("keep.ini")).unwrap(), "open_basedir=/www/x\n");
        let _ = std::fs::remove_dir_all(base);
    }

    #[test]
    fn manifest_paths_cannot_leave_the_bundle() {
        let base = tmp("paths");
        std::fs::write(base.join("sites/a/rewrite.conf"), "rewrite ^/a /b;").unwrap();
        std::os::unix::fs::symlink("/etc/passwd", base.join("sites/a/leak")).unwrap();
        assert!(inside(&base, "sites/a/rewrite.conf").is_ok());
        for bad in ["/etc/passwd", "../x", "sites/../../etc/passwd", "sites/a/leak", "sites/a/missing", ""] {
            assert!(inside(&base, bad).is_err(), "{bad}");
        }
        assert_eq!(text(&base, Some("sites/a/rewrite.conf")).unwrap(), "rewrite ^/a /b;");
        assert_eq!(text(&base, None).unwrap(), "");
        let _ = std::fs::remove_dir_all(base);
    }

    #[test]
    fn a_bundle_needs_a_version_one_manifest_outside_web_roots() {
        let base = tmp("manifest");
        let dir = base.to_string_lossy().to_string();
        assert!(bundle_dir(&dir).unwrap_err().contains("manifest.json"));
        std::fs::write(base.join("manifest.json"), r#"{"schema_version":2}"#).unwrap();
        assert!(manifest(&bundle_dir(&dir).unwrap()).unwrap_err().contains("不支持"));
        std::fs::write(base.join("manifest.json"), r#"{"schema_version":1,"sites":[{"name":"a.com","id":7}]}"#).unwrap();
        let m = manifest(&bundle_dir(&dir).unwrap()).unwrap();
        assert!(find(&m, "sites", "name", "a.com").is_some() && find(&m, "sites", "id", "7").is_some() && find(&m, "sites", "name", "b.com").is_none());
        assert!(bundle_dir("/root/bt-bundle").unwrap_err().contains(INBOX) && bundle_dir("/tmp/x").unwrap_err().contains(INBOX));
        assert!(bundle_dir("relative/dir").is_err() && bundle_dir("/var/www/x").is_err() && bundle_dir("/root/../etc").is_err());
        let _ = std::fs::remove_dir_all(base);
    }
}
