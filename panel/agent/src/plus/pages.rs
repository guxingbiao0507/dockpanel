//! Pages: publish a static site from a zip or a Git repository, keep every
//! deployment, and switch between them atomically.
//!
//! A project lives in `/var/www/_dpplus_pages/{id}`: `deployments/{n}` hold the
//! published trees and `current` is a symlink to the live one, so going live or
//! rolling back is one `rename`. `_redirects` and `_headers` files in the
//! published tree are honoured in the subset most projects use.

use std::os::unix::fs::PermissionsExt;

use axum::{
    extract::{DefaultBodyLimit, Path},
    http::StatusCode,
    routing::{get, post, put},
    Json, Router,
};
use base64::Engine;
use serde::{Deserialize, Serialize};

use super::{err, run, ApiErr};
use crate::routes::{is_valid_server_alias, AppState};
use crate::services::nginx as upstream;

const ROOT: &str = "/var/www/_dpplus_pages";
const MAX_ZIP: usize = 96 * 1024 * 1024;
const KEEP: usize = 10;

#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
#[serde(default)]
pub struct Project {
    pub id: String,
    pub name: String,
    pub domains: Vec<String>,
    /// Serve `/index.html` for paths that match no file (single-page apps).
    pub spa: bool,
    pub ssl_cert: String,
    pub ssl_key: String,
    pub force_https: bool,
    pub git_url: String,
    pub git_branch: String,
    /// Run inside a Node container before publishing; empty publishes as is.
    pub build_command: String,
    /// Directory to publish, relative to the repository (or the zip) root.
    pub output_dir: String,
    pub node_image: String,
}

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
pub struct Deployment {
    pub n: u64,
    pub at_ms: i64,
    pub source: String,
    pub files: u64,
    pub bytes: u64,
    pub note: String,
}

fn dir(id: &str) -> String {
    format!("{ROOT}/{id}")
}
fn def_file(id: &str) -> String {
    format!("{}/pages/{id}.json", super::ETC)
}
fn conf_file(id: &str) -> String {
    format!("/etc/nginx/conf.d/dpplus-pages-{id}.conf")
}
fn valid_id(id: &str) -> bool {
    (6..=40).contains(&id.len()) && id.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit())
}
fn safe_rel(p: &str) -> bool {
    p.len() <= 200 && !p.starts_with('/') && !p.split('/').any(|s| s == "..") && p.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '/' | '.' | '_' | '-'))
}

fn validate(p: &Project) -> Result<(), String> {
    if !valid_id(&p.id) {
        return Err("编号不合法".into());
    }
    if p.name.trim().is_empty() || p.name.len() > 100 || p.name.chars().any(|c| c.is_control()) {
        return Err("请填写项目名称".into());
    }
    if p.domains.is_empty() || p.domains.len() > 50 {
        return Err("至少需要一个域名".into());
    }
    for d in &p.domains {
        if !is_valid_server_alias(d) {
            return Err(format!("域名不合法：{d}"));
        }
    }
    let (c, k) = (p.ssl_cert.trim(), p.ssl_key.trim());
    if c.is_empty() != k.is_empty() || (!c.is_empty() && !(c.contains("-----BEGIN CERTIFICATE") && k.contains("PRIVATE KEY-----"))) {
        return Err("证书和私钥需要同时填写，且为 PEM 格式".into());
    }
    if p.force_https && c.is_empty() {
        return Err("强制 HTTPS 需要先填写证书".into());
    }
    if !p.git_url.is_empty() {
        let ok = (p.git_url.starts_with("https://") || p.git_url.starts_with("http://"))
            && p.git_url.len() <= 500
            && !p.git_url.chars().any(|c| c.is_whitespace() || c.is_control() || matches!(c, '\'' | '"' | '`' | '$' | ';' | '\\'));
        if !ok {
            return Err("仓库地址需要是 http(s):// 开头的 Git 地址".into());
        }
    }
    if !p.git_branch.is_empty() && (p.git_branch.starts_with('-') || !p.git_branch.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '/' | '.' | '_' | '-'))) {
        return Err("分支名不合法".into());
    }
    if !safe_rel(&p.output_dir) {
        return Err("输出目录需要是仓库内的相对路径（如 dist）".into());
    }
    if p.build_command.len() > 2000 || p.build_command.contains('\0') {
        return Err("构建命令过长".into());
    }
    if !p.node_image.is_empty() && (p.node_image.starts_with('-') || !p.node_image.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_' | '/' | ':'))) {
        return Err("构建镜像名不合法".into());
    }
    Ok(())
}

fn load(id: &str) -> Option<Project> {
    serde_json::from_str(&std::fs::read_to_string(def_file(id)).ok()?).ok()
}

fn deployments(id: &str) -> Vec<Deployment> {
    let text = std::fs::read_to_string(format!("{}/deployments.jsonl", dir(id))).unwrap_or_default();
    let mut v: Vec<Deployment> = text.lines().filter_map(|l| serde_json::from_str(l).ok()).collect();
    v.retain(|d| std::path::Path::new(&format!("{}/deployments/{}", dir(id), d.n)).is_dir());
    v
}

fn current(id: &str) -> Option<u64> {
    std::fs::read_link(format!("{}/current", dir(id))).ok()?.file_name()?.to_str()?.parse().ok()
}

// ── `_redirects` and `_headers` ─────────────────────────────────────────────

fn clean(s: &str) -> bool {
    !s.is_empty() && s.len() <= 1000 && !s.chars().any(|c| c.is_control() || c.is_whitespace() || matches!(c, ';' | '{' | '}' | '"' | '\'' | '\\' | '$'))
}

/// `from to [status]` per line. `*` at the end of `from` is a prefix match and
/// `:splat` in `to` receives what it matched. A 200 rule is a rewrite.
fn redirects(text: &str) -> String {
    let mut out = String::new();
    for line in text.lines().map(str::trim).filter(|l| !l.is_empty() && !l.starts_with('#')).take(500) {
        let f: Vec<&str> = line.split_whitespace().collect();
        if f.len() < 2 || !f[0].starts_with('/') || !clean(f[0]) || !clean(f[1]) {
            continue;
        }
        let code: u16 = f.get(2).and_then(|c| c.trim_end_matches('!').parse().ok()).unwrap_or(302);
        if ![200, 301, 302, 303, 307, 308].contains(&code) {
            continue;
        }
        let to = f[1];
        if !(to.starts_with('/') || to.starts_with("https://") || to.starts_with("http://")) {
            continue;
        }
        let (loc, target) = match f[0].strip_suffix('*') {
            Some(prefix) => {
                let re: String = prefix.chars().map(|c| if c.is_ascii_alphanumeric() || c == '/' || c == '-' || c == '_' { c.to_string() } else { format!("\\{c}") }).collect();
                (format!("location ~ ^{re}(.*)$"), to.replace(":splat", "$1"))
            }
            None => (format!("location = {}", f[0]), to.to_string()),
        };
        if code == 200 {
            // Never a `rewrite … last`: a target under its own prefix would match this
            // block again and again until nginx gives up with a 500. Files that exist
            // win, like on Netlify and Cloudflare.
            let target = target.split(['?', '#']).next().unwrap_or("").to_string();
            let target = if target.ends_with('/') { format!("{target}index.html") } else { target };
            if target.starts_with('/') && !(f[0] == "/*" && target == "/index.html") {
                out.push_str(&format!("    {loc} {{ try_files $uri $uri/index.html {target} =404; }}\n"));
            }
        } else {
            out.push_str(&format!("    {loc} {{ return {code} {target}; }}\n"));
        }
    }
    out
}

/// A path line followed by indented `Name: value` lines.
///
/// `/*` applies to the whole site, so its headers go on the server itself: a
/// `location ^~ /` would collide with the project's own `location /`.
fn headers(text: &str) -> String {
    let mut out = String::new();
    let mut open = false;
    let mut site_wide = false;
    for line in text.lines().take(2000) {
        if line.trim().is_empty() || line.trim_start().starts_with('#') {
            continue;
        }
        if !line.starts_with([' ', '\t']) {
            if open {
                out.push_str("    }\n");
                open = false;
            }
            site_wide = false;
            let path = line.trim();
            if !path.starts_with('/') || !clean(path) {
                continue;
            }
            if path == "/*" {
                site_wide = true;
                continue;
            }
            let loc = match path.strip_suffix('*') {
                Some(prefix) => format!("location ^~ {prefix}"),
                None => format!("location = {path}"),
            };
            out.push_str(&format!("    {loc} {{\n        try_files $uri $uri/ $uri.html =404;\n"));
            open = true;
        } else if open || site_wide {
            let Some((name, value)) = line.trim().split_once(':') else { continue };
            let (name, value) = (name.trim(), value.trim());
            let ok = !name.is_empty()
                && name.chars().all(|c| c.is_ascii_alphanumeric() || c == '-')
                && value.len() <= 2000
                && !value.chars().any(|c| c.is_control() || matches!(c, '"' | '\\' | '$' | '{' | '}'));
            if ok {
                let pad = if site_wide { "    " } else { "        " };
                out.push_str(&format!("{pad}add_header {name} \"{value}\" always;\n"));
            }
        }
    }
    if open {
        out.push_str("    }\n");
    }
    out
}

fn bind_ip() -> String {
    std::net::UdpSocket::bind("0.0.0.0:0")
        .and_then(|s| s.connect("8.8.8.8:53").and_then(|_| s.local_addr()))
        .map(|a| a.ip().to_string())
        .ok()
        .filter(|ip| ip != "127.0.0.1")
        .unwrap_or_default()
}

fn render(p: &Project, ip: &str, extra: &str) -> String {
    let id = &p.id;
    let ssl = !p.ssl_cert.trim().is_empty();
    let listen = |port: u16, tls: bool| {
        let t = if tls { " ssl" } else { "" };
        let first = if ip.is_empty() { format!("    listen {port}{t};\n") } else { format!("    listen {ip}:{port}{t};\n") };
        format!("{first}    listen [::]:{port}{t};\n")
    };
    let names = p.domains.join(" ");
    let acme = "    location ^~ /.well-known/acme-challenge/ {\n        root /var/www/acme;\n        try_files $uri =404;\n    }\n";
    let mut s = format!("# DockPanel Plus Pages project {id} — managed by the panel, do not edit.\n");
    if ssl && p.force_https {
        s.push_str(&format!("server {{\n{}    server_name {names};\n{acme}    location / {{\n        return 301 https://$host$request_uri;\n    }}\n}}\n", listen(80, false)));
    }
    s.push_str("server {\n");
    if !(ssl && p.force_https) {
        s.push_str(&listen(80, false));
    }
    if ssl {
        s.push_str(&listen(443, true));
        s.push_str(&format!("    ssl_certificate {0}/pages/{id}.crt;\n    ssl_certificate_key {0}/pages/{id}.key;\n", super::ETC));
    }
    s.push_str(&format!(
        "    server_name {names};\n    root {}/current;\n    index index.html index.htm;\n    access_log /var/log/nginx/dpplus-pages-{id}.log;\n    error_page 404 /404.html;\n    gzip on;\n    gzip_types text/plain text/css application/javascript application/json image/svg+xml;\n",
        dir(id)
    ));
    s.push_str(acme);
    s.push_str("    location ~ /\\.(?!well-known) { return 404; }\n    location ~ ^/_(?:redirects|headers)$ { return 404; }\n");
    s.push_str(extra);
    s.push_str("    location ~* \\.(?:css|js|mjs|png|jpe?g|gif|webp|avif|svg|ico|woff2?|ttf|mp4|webm)$ {\n        expires 7d;\n        try_files $uri =404;\n    }\n");
    let fallback = if p.spa { "/index.html" } else { "=404" };
    s.push_str(&format!("    location / {{\n        try_files $uri $uri/ $uri.html {fallback};\n    }}\n}}\n"));
    s
}

/// Whether `_redirects` holds the usual single-page-app line, `/* /index.html 200`.
fn is_spa(text: &str) -> bool {
    text.lines().any(|l| {
        let f: Vec<&str> = l.split_whitespace().collect();
        f.len() == 3 && f[0] == "/*" && matches!(f[1], "/index.html" | "/") && f[2] == "200"
    })
}

/// (Re)write the project's nginx file from its definition and its live tree.
async fn install(p: &Project) -> Result<(), String> {
    let _guard = crate::site_lock::lock_site("dpplus-edge").await;
    let live = format!("{}/current", dir(&p.id));
    let mut extra = String::new();
    let mut p = p.clone();
    if let Ok(t) = std::fs::read_to_string(format!("{live}/_redirects")) {
        extra.push_str(&redirects(&t));
        p.spa |= is_spa(&t);
    }
    if let Ok(t) = std::fs::read_to_string(format!("{live}/_headers")) {
        extra.push_str(&headers(&t));
    }
    let conf = conf_file(&p.id);
    let put = || super::CertPair::put(&format!("{}/pages/{}.crt", super::ETC, p.id), &format!("{}/pages/{}.key", super::ETC, p.id), &p.ssl_cert, &p.ssl_key);
    match super::install_nginx(&conf, &render(&p, &bind_ip(), &extra), &put()?).await {
        Ok(()) => Ok(()),
        // A `_redirects`/`_headers` line nginx dislikes must not block publishing.
        Err(first) if !extra.is_empty() => {
            super::install_nginx(&conf, &render(&p, &bind_ip(), ""), &put()?).await?;
            tracing::warn!("plus: pages {} published without its _redirects/_headers: {first}", p.id);
            Ok(())
        }
        Err(e) => Err(e),
    }
}

fn tree_size(d: &std::path::Path) -> (u64, u64) {
    let (mut files, mut bytes) = (0, 0);
    if let Ok(rd) = std::fs::read_dir(d) {
        for e in rd.flatten() {
            let Ok(ft) = e.file_type() else { continue };
            if ft.is_dir() {
                let (f, b) = tree_size(&e.path());
                files += f;
                bytes += b;
            } else if ft.is_file() {
                files += 1;
                bytes += e.metadata().map(|m| m.len()).unwrap_or(0);
            }
        }
    }
    (files, bytes)
}

/// Symlinks could point a published tree at the host's files; drop them, and
/// make everything readable by the web server.
fn sanitize(d: &std::path::Path) {
    let Ok(rd) = std::fs::read_dir(d) else { return };
    let _ = std::fs::set_permissions(d, std::fs::Permissions::from_mode(0o755));
    for e in rd.flatten() {
        let Ok(ft) = e.file_type() else { continue };
        let p = e.path();
        if ft.is_symlink() {
            let _ = std::fs::remove_file(&p);
        } else if ft.is_dir() {
            sanitize(&p);
        } else if ft.is_file() {
            let _ = std::fs::set_permissions(&p, std::fs::Permissions::from_mode(0o644));
        } else {
            let _ = std::fs::remove_file(&p);
        }
    }
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct DeployBody {
    zip_b64: String,
    note: String,
}

async fn deploy_inner(p: &Project, body: DeployBody) -> Result<Deployment, String> {
    let base = dir(&p.id);
    let work = format!("{base}/.work");
    let _ = std::fs::remove_dir_all(&work);
    std::fs::create_dir_all(format!("{work}/src")).map_err(|e| format!("创建工作目录失败：{e}"))?;
    std::fs::create_dir_all(format!("{base}/deployments")).map_err(|e| e.to_string())?;
    let src = format!("{work}/src");
    let source;
    if !body.zip_b64.is_empty() {
        let bytes = base64::engine::general_purpose::STANDARD.decode(body.zip_b64.trim()).map_err(|_| "上传内容不是合法的 zip".to_string())?;
        if bytes.len() > MAX_ZIP {
            return Err("zip 超过 96MB 上限，请改用 Git 方式发布".into());
        }
        let zip = format!("{work}/upload.zip");
        std::fs::write(&zip, &bytes).map_err(|e| e.to_string())?;
        // python's zipfile refuses absolute paths and `..` members on extraction.
        run("python3", &["-m", "zipfile", "-e", &zip, &src], 300).await.map_err(|e| format!("解压失败：{e}"))?;
        source = "zip".to_string();
    } else if !p.git_url.is_empty() {
        let mut args = vec!["clone", "--depth", "1", "--single-branch"];
        if !p.git_branch.is_empty() {
            args.extend(["--branch", p.git_branch.as_str()]);
        }
        args.extend(["--", p.git_url.as_str(), src.as_str()]);
        let _ = std::fs::remove_dir(&src);
        run("git", &args, 600).await.map_err(|e| format!("拉取仓库失败：{e}"))?;
        let rev = run("git", &["-C", &src, "rev-parse", "--short", "HEAD"], 30).await.unwrap_or_default();
        source = format!("git {}", rev.trim());
        let _ = std::fs::remove_dir_all(format!("{src}/.git"));
    } else {
        return Err("请上传 zip，或先为项目填写 Git 仓库地址".into());
    }
    if !p.build_command.trim().is_empty() {
        let image = if p.node_image.is_empty() { "node:22-bookworm-slim" } else { p.node_image.as_str() };
        let mount = format!("{src}:/app");
        // Named, because giving up only ends the docker client, not the container.
        let name = format!("dpplus-build-{}", p.id);
        let _ = run("docker", &["rm", "-f", &name], 60).await;
        let built = run(
            "docker",
            &[
                "run", "--rm", "--name", &name, "--network", "host", "--memory", "2g", "--cpus", "2", "-v", &mount, "-w", "/app",
                "-e", "CI=true", "-e", "npm_config_registry=https://registry.npmmirror.com", image, "sh", "-c", p.build_command.trim(),
            ],
            1800,
        )
        .await;
        if let Err(e) = built {
            let _ = run("docker", &["rm", "-f", &name], 60).await;
            return Err(format!("构建失败：\n{e}"));
        }
    }
    let out = if p.output_dir.is_empty() { src.clone() } else { format!("{src}/{}", p.output_dir.trim_matches('/')) };
    let outp = std::path::Path::new(&out);
    if !outp.is_dir() || outp.canonicalize().map(|c| !c.starts_with(&src)).unwrap_or(true) {
        return Err(format!("没有找到输出目录：{}", if p.output_dir.is_empty() { "/" } else { &p.output_dir }));
    }
    // A zip made by compressing a folder has that folder as its only entry.
    let mut out = out;
    if !std::path::Path::new(&format!("{out}/index.html")).exists() {
        let subs: Vec<_> = std::fs::read_dir(&out).map(|rd| rd.flatten().map(|e| e.path()).collect()).unwrap_or_default();
        if subs.len() == 1 && subs[0].is_dir() && subs[0].join("index.html").exists() {
            out = subs[0].to_string_lossy().to_string();
        }
    }
    sanitize(std::path::Path::new(&out));
    let (files, bytes) = tree_size(std::path::Path::new(&out));
    if files == 0 {
        return Err("发布内容是空的".into());
    }
    let n = deployments(&p.id).iter().map(|d| d.n).max().unwrap_or(0) + 1;
    let dest = format!("{base}/deployments/{n}");
    std::fs::rename(&out, &dest).map_err(|e| format!("保存发布内容失败：{e}"))?;
    let _ = std::fs::remove_dir_all(&work);
    for d in [ROOT.to_string(), base.clone(), format!("{base}/deployments")] {
        let _ = std::fs::set_permissions(&d, std::fs::Permissions::from_mode(0o755));
    }
    let d = Deployment { n, at_ms: chrono::Utc::now().timestamp_millis(), source, files, bytes, note: body.note.chars().filter(|c| !c.is_control()).take(200).collect() };
    {
        use std::io::Write;
        let mut f = std::fs::OpenOptions::new().create(true).append(true).open(format!("{base}/deployments.jsonl")).map_err(|e| e.to_string())?;
        let _ = writeln!(f, "{}", serde_json::to_string(&d).unwrap_or_default());
    }
    go_live(p, n).await?;
    // Keep the newest few, and always the live one.
    let all = deployments(&p.id);
    if all.len() > KEEP {
        for old in &all[..all.len() - KEEP] {
            if Some(old.n) != current(&p.id) {
                let _ = std::fs::remove_dir_all(format!("{base}/deployments/{}", old.n));
            }
        }
    }
    Ok(d)
}

async fn go_live(p: &Project, n: u64) -> Result<(), String> {
    let base = dir(&p.id);
    if !std::path::Path::new(&format!("{base}/deployments/{n}")).is_dir() {
        return Err("这次发布的内容已被清理".into());
    }
    let prev = current(&p.id);
    let tmp = format!("{base}/.current.new");
    let _ = std::fs::remove_file(&tmp);
    std::os::unix::fs::symlink(format!("deployments/{n}"), &tmp).map_err(|e| e.to_string())?;
    std::fs::rename(&tmp, format!("{base}/current")).map_err(|e| e.to_string())?;
    if let Err(e) = install(p).await {
        // Put the previous tree back so a refused config never leaves a half state.
        if let Some(old) = prev {
            let _ = std::os::unix::fs::symlink(format!("deployments/{old}"), &tmp);
            let _ = std::fs::rename(&tmp, format!("{base}/current"));
        }
        return Err(e);
    }
    Ok(())
}

// ── HTTP API ────────────────────────────────────────────────────────────────

fn view(p: &Project) -> serde_json::Value {
    let mut deps = deployments(&p.id);
    deps.reverse();
    serde_json::json!({ "project": p, "current": current(&p.id), "deployments": deps, "installed": std::path::Path::new(&conf_file(&p.id)).exists() })
}

async fn list() -> Json<serde_json::Value> {
    let mut v: Vec<Project> = std::fs::read_dir(format!("{}/pages", super::ETC))
        .map(|rd| rd.flatten().filter_map(|e| e.file_name().to_string_lossy().strip_suffix(".json").map(str::to_string)).filter_map(|id| load(&id)).collect())
        .unwrap_or_default();
    v.sort_by(|a, b| a.name.cmp(&b.name));
    Json(serde_json::json!({ "projects": v.iter().map(view).collect::<Vec<_>>() }))
}

async fn upsert(Path(id): Path<String>, Json(mut p): Json<Project>) -> Result<Json<serde_json::Value>, ApiErr> {
    p.id = id;
    p.domains = p.domains.iter().map(|d| d.trim().to_ascii_lowercase()).filter(|d| !d.is_empty()).collect();
    validate(&p).map_err(|e| err(StatusCode::BAD_REQUEST, &e))?;
    std::fs::create_dir_all(format!("{}/deployments", dir(&p.id))).map_err(|e| err(StatusCode::INTERNAL_SERVER_ERROR, &e.to_string()))?;
    if current(&p.id).is_none() {
        // Something to serve before the first deployment, so the name answers.
        let d0 = format!("{}/deployments/0", dir(&p.id));
        let _ = std::fs::create_dir_all(&d0);
        let _ = std::fs::write(format!("{d0}/index.html"), "<!doctype html><meta charset=\"utf-8\"><title>Pages</title><p>项目已创建，等待第一次发布。</p>\n");
        sanitize(std::path::Path::new(&dir(&p.id)));
        let tmp = format!("{}/.current.new", dir(&p.id));
        let _ = std::os::unix::fs::symlink("deployments/0", &tmp);
        let _ = std::fs::rename(&tmp, format!("{}/current", dir(&p.id)));
    }
    install(&p).await.map_err(|e| err(StatusCode::UNPROCESSABLE_ENTITY, &e))?;
    let body = serde_json::to_string_pretty(&p).map_err(|e| err(StatusCode::INTERNAL_SERVER_ERROR, &e.to_string()))?;
    super::write_atomic(&def_file(&p.id), body.as_bytes(), 0o600).map_err(|e| err(StatusCode::INTERNAL_SERVER_ERROR, &e))?;
    Ok(Json(serde_json::json!({ "ok": true, "view": view(&p) })))
}

fn need(id: &str) -> Result<Project, ApiErr> {
    valid_id(id).then(|| load(id)).flatten().ok_or_else(|| err(StatusCode::NOT_FOUND, "此节点上没有这个项目"))
}

async fn deploy(Path(id): Path<String>, Json(body): Json<DeployBody>) -> Result<Json<serde_json::Value>, ApiErr> {
    let p = need(&id)?;
    let _guard = crate::site_lock::lock_site(&format!("dpplus-pages-{id}")).await;
    let d = deploy_inner(&p, body).await.map_err(|e| {
        let _ = std::fs::remove_dir_all(format!("{}/.work", dir(&p.id)));
        err(StatusCode::UNPROCESSABLE_ENTITY, &e)
    })?;
    Ok(Json(serde_json::json!({ "ok": true, "deployment": d })))
}

async fn rollback(Path((id, n)): Path<(String, u64)>) -> Result<Json<serde_json::Value>, ApiErr> {
    let p = need(&id)?;
    let _guard = crate::site_lock::lock_site(&format!("dpplus-pages-{id}")).await;
    go_live(&p, n).await.map_err(|e| err(StatusCode::UNPROCESSABLE_ENTITY, &e))?;
    Ok(Json(serde_json::json!({ "ok": true, "current": n })))
}

async fn remove(Path(id): Path<String>) -> Result<Json<serde_json::Value>, ApiErr> {
    if !valid_id(&id) {
        return Err(err(StatusCode::BAD_REQUEST, "编号不合法"));
    }
    let _guard = crate::site_lock::lock_site("dpplus-edge").await;
    let conf = conf_file(&id);
    let prev = std::fs::read_to_string(&conf).ok();
    if prev.is_some() {
        let _ = std::fs::remove_file(&conf);
        if !matches!(upstream::test_config().await, Ok(o) if o.success) {
            upstream::restore_or_remove(&conf, prev.as_deref());
            return Err(err(StatusCode::UNPROCESSABLE_ENTITY, "移除后 nginx 配置检查未通过，已恢复"));
        }
        let _ = upstream::reload().await;
    }
    for f in [def_file(&id), format!("{}/pages/{id}.crt", super::ETC), format!("{}/pages/{id}.key", super::ETC)] {
        let _ = std::fs::remove_file(f);
    }
    let _ = std::fs::remove_dir_all(dir(&id));
    Ok(Json(serde_json::json!({ "ok": true })))
}

/// Publish the live deployment to a Cloudflare Pages project of the same account.
async fn cf_deploy(Path(id): Path<String>, Json(b): Json<super::workers::CfBody>) -> Result<Json<serde_json::Value>, ApiErr> {
    let p = need(&id)?;
    super::workers::cf_creds(&b).map_err(|e| err(StatusCode::BAD_REQUEST, &e))?;
    let n = current(&p.id).filter(|n| *n > 0).ok_or_else(|| err(StatusCode::CONFLICT, "这个项目还没有发布过"))?;
    let project = b.project.trim().to_ascii_lowercase();
    if !(1..=58).contains(&project.len()) || !project.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-') || project.starts_with('-') || project.ends_with('-') {
        return Err(err(StatusCode::BAD_REQUEST, "Cloudflare Pages 项目名只能用小写字母、数字和连字符"));
    }
    let branch = if b.branch.trim().is_empty() { "main".to_string() } else { b.branch.trim().to_string() };
    if !branch.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '/' | '.' | '_' | '-')) || branch.starts_with('-') {
        return Err(err(StatusCode::BAD_REQUEST, "分支名不合法"));
    }
    let spec = serde_json::json!({ "project": project, "dir": "/data/src", "branch": branch, "create_if_missing": true });
    let mount = format!("{}/deployments/{n}", dir(&p.id));
    let out = super::workers::cf_run("pages", &spec, &mount, &b).await.map_err(|e| err(StatusCode::UNPROCESSABLE_ENTITY, &e))?;
    Ok(Json(out))
}

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/plus/pages", get(list))
        .route("/plus/pages/{id}", put(upsert).delete(remove))
        .route("/plus/pages/{id}/deploy", post(deploy).layer(DefaultBodyLimit::max(MAX_ZIP * 4 / 3 + 1024 * 1024)))
        .route("/plus/pages/{id}/rollback/{n}", post(rollback))
        .route("/plus/pages/{id}/cloudflare", post(cf_deploy))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn redirects_cover_exact_prefix_and_rewrite() {
        let r = redirects("# c\n/old /new 301\n/blog/* https://blog.example.com/:splat\n/app/* /index.html 200\n/x /y; evil 301\nnope /a\n/z ftp://x 301\n");
        assert!(r.contains("location = /old { return 301 /new; }"));
        assert!(r.contains("location ~ ^/blog/(.*)$ { return 302 https://blog.example.com/$1; }"));
        assert!(r.contains("location ~ ^/app/(.*)$ { try_files $uri $uri/index.html /index.html =404; }"));
        assert_eq!(r.lines().count(), 3, "{r}");
    }

    #[test]
    fn a_rewrite_never_points_back_at_itself() {
        // The line most single-page apps ship: handled as the SPA switch.
        assert!(is_spa("# spa\n/*   /index.html   200\n") && is_spa("/* / 200"));
        assert!(!is_spa("/* /index.html 302") && !is_spa("/app/* /index.html 200") && !is_spa(""));
        assert_eq!(redirects("/* /index.html 200\n"), "");
        let r = redirects("/docs/* /docs/ 200\n/one /two?x=1 200\n");
        assert!(!r.contains("rewrite"), "{r}");
        assert!(r.contains("try_files $uri $uri/index.html /docs/index.html =404;") && r.contains("location = /one { try_files $uri $uri/index.html /two =404; }"));
        crate::plus::ngx::scan(&r).expect("balanced");
    }

    #[test]
    fn headers_group_under_their_path() {
        let h = headers("/*\n  X-Site: 1\n/static/*\n  X-Frame-Options: DENY\n  Bad\"Name: x\n/a.js\n  Cache-Control: public, max-age=60\n  X: \"}; evil\n");
        assert!(h.starts_with("    add_header X-Site \"1\" always;\n") && !h.contains("location ^~ / {"));
        assert!(h.contains("location ^~ /static/ {") && h.contains("add_header X-Frame-Options \"DENY\" always;"));
        assert!(h.contains("location = /a.js {") && h.contains("add_header Cache-Control \"public, max-age=60\" always;"));
        assert!(!h.contains("evil") && !h.contains("Bad"));
        crate::plus::ngx::scan(&h).expect("balanced");
    }

    #[test]
    fn a_project_renders_and_bad_ones_are_refused() {
        let p = Project { id: "pages00001".into(), name: "docs".into(), domains: vec!["docs.example.com".into()], spa: true, ..Default::default() };
        validate(&p).unwrap();
        let c = render(&p, "", "");
        crate::plus::ngx::scan(&c).expect("balanced");
        assert!(c.contains("root /var/www/_dpplus_pages/pages00001/current;") && c.contains("try_files $uri $uri/ $uri.html /index.html;"));
        for bad in [
            Project { output_dir: "../etc".into(), ..p.clone() },
            Project { git_url: "file:///etc".into(), ..p.clone() },
            Project { git_url: "https://x/y.git; rm -rf /".into(), ..p.clone() },
            Project { git_branch: "--upload-pack=x".into(), ..p.clone() },
            Project { domains: vec![], ..p.clone() },
            Project { node_image: "--privileged".into(), ..p.clone() },
        ] {
            assert!(validate(&bad).is_err());
        }
    }
}
