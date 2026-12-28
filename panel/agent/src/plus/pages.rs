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
/// `:splat` in `to` receives what it matched. A 200 rule is a rewrite. Also
/// returns the numbers of the lines that were left out.
fn redirects(text: &str) -> (String, Vec<usize>) {
    let (mut out, mut skipped) = (String::new(), Vec::new());
    for (i, line) in text.lines().enumerate().map(|(i, l)| (i, l.trim())).filter(|(_, l)| !l.is_empty() && !l.starts_with('#')).take(500) {
        let f: Vec<&str> = line.split_whitespace().collect();
        if f.len() < 2 || !f[0].starts_with('/') || !clean(f[0]) || !clean(f[1]) {
            skipped.push(i + 1);
            continue;
        }
        let code: u16 = f.get(2).and_then(|c| c.trim_end_matches('!').parse().ok()).unwrap_or(302);
        if ![200, 301, 302, 303, 307, 308].contains(&code) {
            skipped.push(i + 1);
            continue;
        }
        let to = f[1];
        if !(to.starts_with('/') || to.starts_with("https://") || to.starts_with("http://")) {
            skipped.push(i + 1);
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
            } else if !target.starts_with('/') {
                skipped.push(i + 1);
            }
        } else {
            out.push_str(&format!("    {loc} {{ return {code} {target}; }}\n"));
        }
    }
    (out, skipped)
}

/// A path line followed by indented `Name: value` lines.
///
/// `/*` applies to the whole site, so its headers go on the server itself: a
/// `location ^~ /` would collide with the project's own `location /`. nginx drops
/// those for a location that sets any header of its own, so each path repeats
/// them, except the ones it sets differently. A path that says how long to cache
/// it is freed from the default. In a single-page app a path that is no file is a
/// route of the app here too, unless it is named like an asset. Also returns the numbers of the lines that were
/// left out.
fn headers(text: &str, spa: bool) -> (String, Vec<usize>) {
    type Set = Vec<(String, String)>;
    let mut skipped = Vec::new();
    let mut site: Set = Vec::new();
    let mut paths: Vec<(String, Set)> = Vec::new();
    // Where the lines being read belong: nowhere, the site, or the last path.
    let mut open: Option<bool> = None;
    for (i, line) in text.lines().enumerate().take(2000) {
        if line.trim().is_empty() || line.trim_start().starts_with('#') {
            continue;
        }
        if !line.starts_with([' ', '\t']) {
            let path = line.trim();
            open = None;
            if !path.starts_with('/') || !clean(path) {
                skipped.push(i + 1);
                continue;
            }
            open = Some(path == "/*");
            if path != "/*" {
                paths.push((path.to_string(), Vec::new()));
            }
        } else if let Some(site_wide) = open {
            let Some((name, value)) = line.trim().split_once(':') else {
                skipped.push(i + 1);
                continue;
            };
            let (name, value) = (name.trim(), value.trim());
            let ok = !name.is_empty()
                && name.chars().all(|c| c.is_ascii_alphanumeric() || c == '-')
                && value.len() <= 2000
                && !value.chars().any(|c| c.is_control() || matches!(c, '"' | '\\' | '$' | '{' | '}'));
            if !ok {
                skipped.push(i + 1);
                continue;
            }
            let to = if site_wide { Some(&mut site) } else { paths.last_mut().map(|p| &mut p.1) };
            if let Some(to) = to {
                to.push((name.to_string(), value.to_string()));
            }
        }
    }
    let mut out: String = site.iter().map(|(n, v)| format!("    add_header {n} \"{v}\" always;\n")).collect();
    for (path, own) in &paths {
        let loc = match path.strip_suffix('*') {
            Some(prefix) => format!("location ^~ {prefix}"),
            None => format!("location = {path}"),
        };
        let prefix = path.ends_with('*');
        // The fallback is not the last word of `try_files`: that one is looked up
        // as a request of its own and would lose these headers. The same goes for
        // the directory index behind `/`.
        let files = match () {
            _ if path == "/" => "/index.html /index.htm",
            _ if spa && (prefix || !path.rsplit('/').next().is_some_and(|f| f.contains('.'))) => "$uri $uri/ $uri.html /index.html",
            _ => "$uri $uri/ $uri.html",
        };
        out.push_str(&format!("    {loc} {{\n        try_files {files} =404;\n"));
        if spa && prefix {
            out.push_str(&format!("        location ~* \\.{KINDS}$ {{\n            try_files $uri =404;\n        }}\n"));
        }
        let all: Vec<&(String, String)> = site.iter().filter(|(n, _)| !own.iter().any(|(o, _)| o.eq_ignore_ascii_case(n))).chain(own).collect();
        if all.iter().any(|(n, _)| sets_caching(n)) {
            out.push_str("        expires off;\n");
        }
        for (n, v) in all {
            out.push_str(&format!("        add_header {n} \"{v}\" always;\n"));
        }
        out.push_str("    }\n");
    }
    (out, skipped)
}

/// Files a page asks for; one that is missing is missing, not a route.
const KINDS: &str = "(?:css|js|mjs|png|jpe?g|gif|webp|avif|svg|ico|woff2?|ttf|mp4|webm)";

fn sets_caching(header: &str) -> bool {
    header.eq_ignore_ascii_case("cache-control") || header.eq_ignore_ascii_case("expires")
}

/// Whether `/*` in a rendered `_headers` decides about caching for the whole site.
fn caches_site_wide(rendered: &str) -> bool {
    rendered.lines().filter_map(|l| l.strip_prefix("    add_header ")).any(|l| l.split(' ').next().is_some_and(sets_caching))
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
    let listen = |port: u16, tls: bool| super::listen(port, tls, ip);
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
    // Browsers ask each time whether a file changed (a 304 when it did not):
    // published files keep their names, and a copy kept for days would mix an old
    // stylesheet with a new page. `expires`, unlike `add_header`, leaves the
    // headers of `_headers` in force.
    let ours = !caches_site_wide(extra);
    if ours {
        s.push_str("    expires -1;\n");
    }
    s.push_str(acme);
    s.push_str("    location ~ /\\.(?!well-known) { return 404; }\n    location ~ ^/_(?:redirects|headers)$ { return 404; }\n");
    s.push_str(extra);
    if ours {
        // A name with a hash of the content in it: another content has another name.
        s.push_str(&format!("    location ~* \"[.-](?=[a-f]*[0-9])(?=[0-9]*[a-f])[0-9a-f]{{8,}}(?:\\.chunk)?\\.{KINDS}$\" {{\n        expires 1y;\n        try_files $uri =404;\n    }}\n"));
    }
    s.push_str(&format!("    location ~* \\.{KINDS}$ {{\n        try_files $uri =404;\n    }}\n"));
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

fn left_out(file: &str, lines: &[usize]) -> Option<String> {
    if lines.is_empty() {
        return None;
    }
    let shown: Vec<String> = lines.iter().take(10).map(|n| n.to_string()).collect();
    Some(format!("{file} 里有 {} 行的写法不支持，没有生效：第 {} 行{}", lines.len(), shown.join("、"), if lines.len() > 10 { "等" } else { "" }))
}

/// (Re)write the project's nginx file from its definition and its live tree.
/// Returns what the person should know about although the site is up.
async fn install(p: &Project) -> Result<Option<String>, String> {
    let _guard = crate::site_lock::lock_site("dpplus-edge").await;
    let live = format!("{}/current", dir(&p.id));
    let mut p = p.clone();
    let mut notes: Vec<String> = Vec::new();
    let (mut moves, mut heads) = (String::new(), String::new());
    if let Ok(t) = std::fs::read(format!("{live}/_redirects")) {
        let t = String::from_utf8_lossy(&t);
        let (rules, skipped) = redirects(&t);
        moves = rules;
        notes.extend(left_out("_redirects", &skipped));
        p.spa |= is_spa(&t);
    }
    if let Ok(t) = std::fs::read(format!("{live}/_headers")) {
        let (rules, skipped) = headers(&String::from_utf8_lossy(&t), p.spa);
        heads = rules;
        notes.extend(left_out("_headers", &skipped));
    }
    let conf = conf_file(&p.id);
    let put = || super::CertPair::put(&format!("{}/pages/{}.crt", super::ETC, p.id), &format!("{}/pages/{}.key", super::ETC, p.id), &p.ssl_cert, &p.ssl_key);
    // A line nginx dislikes must not block publishing: go without the file it is
    // in, and only without both when neither will do.
    let tries = [
        (format!("{moves}{heads}"), ""),
        (moves.clone(), "_headers"),
        (heads.clone(), "_redirects"),
        (String::new(), "_redirects 和 _headers"),
    ];
    let mut first: Option<String> = None;
    for (i, (extra, without)) in tries.iter().enumerate() {
        // Leaving out a file that has nothing in it changes nothing.
        if i > 0 && (i == 1 && heads.is_empty() || i == 2 && moves.is_empty() || i == 3 && (heads.is_empty() || moves.is_empty())) {
            continue;
        }
        match super::install_nginx(&conf, &render(&p, &bind_ip(), extra), &put()?).await {
            Ok(()) => {
                if let Some(why) = first {
                    tracing::warn!("plus: pages {} published without its {without}: {why}", p.id);
                    let why = why.replace("nginx 配置检查未通过，未做任何改动：\n", "");
                    notes.push(format!("网站已上线，但 {without} 整个没有生效，nginx 不接受其中的写法：{}", why.chars().take(500).collect::<String>()));
                }
                return Ok((!notes.is_empty()).then(|| notes.join("\n")));
            }
            Err(e) => {
                first.get_or_insert(e);
            }
        }
    }
    Err(first.unwrap_or_default())
}

/// Bring every project's nginx file up to what this version renders.
pub async fn refresh() {
    let ids: Vec<String> = std::fs::read_dir(format!("{}/pages", super::ETC))
        .map(|rd| rd.flatten().filter_map(|e| e.file_name().to_string_lossy().strip_suffix(".json").map(str::to_string)).collect())
        .unwrap_or_default();
    for id in &ids {
        let _settings = settings_lock(id).await;
        let Some(p) = load(id) else { continue };
        if let Err(e) = install(&p).await {
            tracing::warn!("plus: could not refresh pages {}: {e}", p.id);
        }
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

/// Unpack a zip. python's zipfile refuses absolute paths and `..` members. Names
/// that are not marked as UTF-8 are in whatever code page the person's Windows
/// uses, which python takes for cp437: here that is UTF-8 without the mark, or GBK.
pub(super) const UNZIP: &str = "
import sys, zipfile
z = zipfile.ZipFile(sys.argv[1])
for i in z.infolist():
    if not i.flag_bits & 0x800 and not i.filename.isascii():
        raw = i.filename.encode('cp437', 'replace')
        for enc in ('utf-8', 'gb18030'):
            try:
                i.filename = raw.decode(enc)
                break
            except UnicodeDecodeError:
                pass
    z.extract(i, sys.argv[2])
";

/// The network builds run in: a way out, but neither this host's own services
/// nor the containers of its sites.
const BUILD_NET: &str = "dpplus-build";

async fn build_network() -> Result<(), String> {
    if run("docker", &["network", "inspect", "-f", "{{.Id}}", BUILD_NET], 30).await.is_ok() {
        return Ok(());
    }
    match run("docker", &["network", "create", BUILD_NET], 60).await {
        Ok(_) => Ok(()),
        // Another build may have been quicker.
        Err(e) => run("docker", &["network", "inspect", "-f", "{{.Id}}", BUILD_NET], 30).await.map(|_| ()).map_err(|_| format!("无法建立构建用的网络：{e}")),
    }
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct DeployBody {
    zip_b64: String,
    note: String,
}

async fn deploy_inner(p: &Project, body: DeployBody) -> Result<(Deployment, Option<String>), String> {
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
        run("python3", &["-I", "-c", UNZIP, &zip, &src], 300).await.map_err(|e| format!("解压失败：{e}"))?;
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
        build_network().await?;
        let built = run(
            "docker",
            &[
                "run", "--rm", "--name", &name, "--network", BUILD_NET, "--pids-limit", "2048", "--memory", "2g", "--cpus", "2", "-v", &mount, "-w", "/app",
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
    let warning = go_live(&p.id, n).await?;
    // Keep the newest few, and always the live one.
    let all = deployments(&p.id);
    if all.len() > KEEP {
        for old in &all[..all.len() - KEEP] {
            if Some(old.n) != current(&p.id) {
                let _ = std::fs::remove_dir_all(format!("{base}/deployments/{}", old.n));
            }
        }
    }
    Ok((d, warning))
}

/// Held while a project's settings and its nginx file change together. A build
/// takes minutes and is not covered by it, or saving would have to wait that long.
async fn settings_lock(id: &str) -> tokio::sync::OwnedMutexGuard<()> {
    crate::site_lock::lock_site(&format!("dpplus-pages-settings-{id}")).await
}

async fn go_live(id: &str, n: u64) -> Result<Option<String>, String> {
    // The settings as they are now: they may have changed while this was built.
    let _settings = settings_lock(id).await;
    let p = &load(id).ok_or("这个项目已经被删除，没有上线")?;
    let base = dir(&p.id);
    if !std::path::Path::new(&format!("{base}/deployments/{n}")).is_dir() {
        return Err("这次发布的内容已被清理".into());
    }
    let prev = current(&p.id);
    let tmp = format!("{base}/.current.new");
    let _ = std::fs::remove_file(&tmp);
    std::os::unix::fs::symlink(format!("deployments/{n}"), &tmp).map_err(|e| e.to_string())?;
    std::fs::rename(&tmp, format!("{base}/current")).map_err(|e| e.to_string())?;
    let done = install(p).await;
    if done.is_err() {
        // Put the previous tree back so a refused config never leaves a half state.
        if let Some(old) = prev {
            let _ = std::os::unix::fs::symlink(format!("deployments/{old}"), &tmp);
            let _ = std::fs::rename(&tmp, format!("{base}/current"));
        }
    }
    done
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
    let _settings = settings_lock(&p.id).await;
    let before = load(&p.id).map(|o| o.domains).unwrap_or_default();
    super::domains::claim(&p.domains, &before, &conf_file(&p.id))?;
    std::fs::create_dir_all(format!("{}/deployments", dir(&p.id))).map_err(|e| err(StatusCode::UNPROCESSABLE_ENTITY, &e.to_string()))?;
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
    let warning = install(&p).await.map_err(|e| err(StatusCode::UNPROCESSABLE_ENTITY, &e))?;
    let body = serde_json::to_string_pretty(&p).map_err(|e| err(StatusCode::UNPROCESSABLE_ENTITY, &e.to_string()))?;
    super::write_atomic(&def_file(&p.id), body.as_bytes(), 0o600).map_err(|e| err(StatusCode::UNPROCESSABLE_ENTITY, &e))?;
    Ok(Json(serde_json::json!({ "ok": true, "view": view(&p), "warning": warning })))
}

fn need(id: &str) -> Result<Project, ApiErr> {
    valid_id(id).then(|| load(id)).flatten().ok_or_else(|| err(StatusCode::NOT_FOUND, "此节点上没有这个项目"))
}

async fn deploy(Path(id): Path<String>, Json(body): Json<DeployBody>) -> Result<Json<serde_json::Value>, ApiErr> {
    need(&id)?;
    let _guard = crate::site_lock::lock_site(&format!("dpplus-pages-{id}")).await;
    let p = need(&id)?;
    let (d, warning) = deploy_inner(&p, body).await.map_err(|e| {
        let _ = std::fs::remove_dir_all(format!("{}/.work", dir(&p.id)));
        err(StatusCode::UNPROCESSABLE_ENTITY, &e)
    })?;
    Ok(Json(serde_json::json!({ "ok": true, "deployment": d, "warning": warning })))
}

async fn rollback(Path((id, n)): Path<(String, u64)>) -> Result<Json<serde_json::Value>, ApiErr> {
    let p = need(&id)?;
    let _guard = crate::site_lock::lock_site(&format!("dpplus-pages-{id}")).await;
    let warning = go_live(&p.id, n).await.map_err(|e| err(StatusCode::UNPROCESSABLE_ENTITY, &e))?;
    Ok(Json(serde_json::json!({ "ok": true, "current": n, "warning": warning })))
}

async fn remove(Path(id): Path<String>) -> Result<Json<serde_json::Value>, ApiErr> {
    if !valid_id(&id) {
        return Err(err(StatusCode::BAD_REQUEST, "编号不合法"));
    }
    let _settings = settings_lock(&id).await;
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
        let (r, skipped) = redirects("# c\n/old /new 301\n/blog/* https://blog.example.com/:splat\n/app/* /index.html 200\n/x /y; evil 301\nnope /a\n/z ftp://x 301\n");
        assert_eq!(skipped, [5, 6, 7]);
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
        assert_eq!(redirects("/* /index.html 200\n"), (String::new(), vec![]));
        let (r, _) = redirects("/docs/* /docs/ 200\n/one /two?x=1 200\n");
        assert!(!r.contains("rewrite"), "{r}");
        assert!(r.contains("try_files $uri $uri/index.html /docs/index.html =404;") && r.contains("location = /one { try_files $uri $uri/index.html /two =404; }"));
        crate::plus::ngx::scan(&r).expect("balanced");
    }

    #[test]
    fn paths_with_headers_answer_like_the_rest_of_the_site() {
        let text = "/\n  X-Home: 1\n/app/*\n  X-A: 1\n/login\n  X-L: 1\n/a.js\n  X-J: 1\n";
        let (h, _) = headers(text, true);
        assert!(h.contains("location = / {\n        try_files /index.html /index.htm =404;\n        add_header X-Home"), "{h}");
        assert!(h.contains("location ^~ /app/ {\n        try_files $uri $uri/ $uri.html /index.html =404;\n        location ~* "));
        assert!(h.contains("location = /login {\n        try_files $uri $uri/ $uri.html /index.html =404;\n"));
        assert!(h.contains("location = /a.js {\n        try_files $uri $uri/ $uri.html =404;\n"));
        assert!(!headers(text, false).0.contains("$uri.html /index.html"));
        crate::plus::ngx::scan(&h).expect("balanced");
    }

    #[test]
    fn headers_group_under_their_path() {
        let (h, skipped) = headers("/*\n  X-Site: 1\n/static/*\n  X-Frame-Options: DENY\n  Bad\"Name: x\n/a.js\n  Cache-Control: public, max-age=60\n  X: \"}; evil\n", false);
        assert_eq!(skipped, [5, 8]);
        // This file says itself how long to keep it; the rest stays with the default.
        assert_eq!(h.matches("expires off;").count(), 1);
        assert!(!caches_site_wide(&h) && caches_site_wide(&headers("/*\n  cache-control: max-age=9\n", false).0));
        assert!(h.starts_with("    add_header X-Site \"1\" always;\n") && !h.contains("location ^~ / {"));
        assert!(h.contains("location ^~ /static/ {") && h.contains("add_header X-Frame-Options \"DENY\" always;"));
        assert!(h.contains("location = /a.js {") && h.contains("add_header Cache-Control \"public, max-age=60\" always;"));
        assert!(!h.contains("evil") && !h.contains("Bad"));
        assert_eq!(h.matches("add_header X-Site \"1\" always;").count(), 3, "every path repeats what holds for the whole site");
        let (own, _) = headers("/a/*\n  x-frame-options: SAMEORIGIN\n/*\n  X-Frame-Options: DENY\n", false);
        assert_eq!((own.matches("DENY").count(), own.matches("SAMEORIGIN").count()), (1, 1), "{own}");
        crate::plus::ngx::scan(&h).expect("balanced");
    }

    #[test]
    fn a_new_version_is_seen_at_once() {
        let p = Project { id: "pages00001".into(), name: "docs".into(), domains: vec!["docs.example.com".into()], ..Default::default() };
        let c = render(&p, "", "");
        crate::plus::ngx::scan(&c).expect("balanced");
        assert!(c.contains("\n    expires -1;\n") && !c.contains("7d"));
        assert!(c.find("expires 1y;").unwrap() < c.find("location ~* \\.(?:css").unwrap(), "the first matching pattern wins");
        let own = render(&p, "", &headers("/*\n  Cache-Control: public, max-age=60\n", false).0);
        assert!(!own.contains("expires"), "{own}");
        assert!(left_out("_headers", &[]).is_none() && left_out("_headers", &[3, 9]).unwrap().contains("第 3、9 行"));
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
