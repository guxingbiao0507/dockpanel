//! Workers: scripts in the Cloudflare Workers format, run on this node by the
//! bundled runtime container (`assets/workers-runtime`, workerd underneath),
//! and optionally published to a real Cloudflare account with the same code.
//!
//! The runtime reads one `manifest.json`; this module owns that file, the
//! sources under `workers/{name}/versions/{n}`, and one nginx file per worker
//! that routes its domains to the runtime. A deploy the runtime refuses is
//! rolled back, so a failed deploy changes nothing.

use std::collections::BTreeMap;

use axum::{
    extract::{Path, Query},
    http::StatusCode,
    routing::{get, post, put},
    Json, Router,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use super::{err, run, ApiErr};
use crate::routes::{is_valid_server_alias, AppState};
use crate::services::nginx as upstream;

pub const IMAGE: &str = "dpplus/workers-runtime:0.2.0";
const CONTAINER: &str = "dpplus-workers";
const DATA_PORT: u16 = 28787;
const CONTROL_PORT: u16 = 28788;
const KEEP: usize = 10;
/// The account the runtime runs as inside its container.
const RUNTIME: (u32, u32) = (1000, 1000);

const ASSETS: [(&str, &str); 6] = [
    ("server.mjs", include_str!("assets/workers-runtime/server.mjs")),
    ("cf-deploy.mjs", include_str!("assets/workers-runtime/cf-deploy.mjs")),
    ("package.json", include_str!("assets/workers-runtime/package.json")),
    ("package-lock.json", include_str!("assets/workers-runtime/package-lock.json")),
    ("Dockerfile", include_str!("assets/workers-runtime/Dockerfile")),
    (".dockerignore", include_str!("assets/workers-runtime/.dockerignore")),
];

#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
#[serde(default)]
pub struct DurableObject {
    pub name: String,
    pub class_name: String,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(default)]
pub struct Worker {
    pub name: String,
    pub domains: Vec<String>,
    pub code: String,
    /// `js` or `ts`.
    pub lang: String,
    pub enabled: bool,
    pub compatibility_date: String,
    pub compatibility_flags: Vec<String>,
    pub vars: BTreeMap<String, String>,
    pub kv: Vec<String>,
    pub d1: Vec<String>,
    pub r2: Vec<String>,
    pub durable_objects: Vec<DurableObject>,
    pub crons: Vec<String>,
    /// Days of the week in `crons` are numbered 0–7 from Sunday, as they were here
    /// at first, and not 1–7 as on Cloudflare. Kept for workers from that time.
    pub classic_weekdays: bool,
    pub ssl_cert: String,
    pub ssl_key: String,
    pub force_https: bool,
}

impl Default for Worker {
    fn default() -> Self {
        Self {
            name: String::new(), domains: Vec::new(), code: String::new(), lang: "js".into(), enabled: true,
            compatibility_date: "2026-01-01".into(), compatibility_flags: Vec::new(), vars: BTreeMap::new(),
            kv: Vec::new(), d1: Vec::new(), r2: Vec::new(), durable_objects: Vec::new(), crons: Vec::new(),
            classic_weekdays: false, ssl_cert: String::new(), ssl_key: String::new(), force_https: false,
        }
    }
}

fn data() -> String {
    format!("{}/workers", super::VAR)
}
/// The runtime's directory holds scripts, their secrets, their stored data and
/// their logs. Only the runtime itself has any business in there.
pub fn lock_down() {
    use std::os::unix::fs::PermissionsExt;
    let d = data();
    if !std::path::Path::new(&d).is_dir() {
        return;
    }
    let done = std::os::unix::fs::chown(&d, Some(RUNTIME.0), Some(RUNTIME.1)).and_then(|_| std::fs::set_permissions(&d, std::fs::Permissions::from_mode(0o700)));
    if let Err(e) = done {
        tracing::warn!("plus: {d} is still open to other accounts: {e}");
    }
}
/// A file for the runtime to read, and nobody else.
fn write_private(path: &str, bytes: &[u8]) -> Result<(), String> {
    super::write_atomic_as(path, bytes, 0o600, Some(RUNTIME))
}
fn etc() -> String {
    format!("{}/workers", super::ETC)
}
fn def_file(name: &str) -> String {
    format!("{}/{name}.json", etc())
}
fn conf_file(name: &str) -> String {
    format!("/etc/nginx/conf.d/dpplus-worker-{name}.conf")
}
fn valid_name(n: &str) -> bool {
    (1..=40).contains(&n.len())
        && n.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-')
        && n.starts_with(|c: char| c.is_ascii_lowercase() || c.is_ascii_digit())
        && !n.ends_with('-')
}
fn ident(s: &str) -> bool {
    (1..=64).contains(&s.len()) && s.chars().all(|c| c.is_ascii_alphanumeric() || c == '_') && !s.starts_with(|c: char| c.is_ascii_digit())
}

pub fn validate(w: &Worker) -> Result<(), String> {
    if !valid_name(&w.name) {
        return Err("名称只能用小写字母、数字和连字符".into());
    }
    if w.domains.len() > 50 {
        return Err("域名太多".into());
    }
    for d in &w.domains {
        if !is_valid_server_alias(d) {
            return Err(format!("域名不合法：{d}"));
        }
    }
    if w.code.trim().is_empty() {
        return Err("请填写脚本代码".into());
    }
    if w.code.len() > 2 * 1024 * 1024 {
        return Err("脚本超过 2MB".into());
    }
    if w.lang != "js" && w.lang != "ts" {
        return Err("语言只能是 js 或 ts".into());
    }
    let d = w.compatibility_date.as_bytes();
    if !(d.len() == 10 && d[4] == b'-' && d[7] == b'-' && d.iter().enumerate().all(|(i, c)| i == 4 || i == 7 || c.is_ascii_digit())) {
        return Err("兼容日期需要是 YYYY-MM-DD".into());
    }
    if w.compatibility_flags.iter().any(|f| f.is_empty() || !f.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '_')) {
        return Err("兼容标志不合法".into());
    }
    let mut seen = std::collections::BTreeSet::new();
    let names = w.vars.keys().chain(&w.kv).chain(&w.d1).chain(&w.r2).chain(w.durable_objects.iter().map(|d| &d.name));
    for b in names {
        if !ident(b) {
            return Err(format!("绑定名不合法：{b}（只能用字母、数字、下划线）"));
        }
        if !seen.insert(b.clone()) {
            return Err(format!("绑定名重复：{b}"));
        }
    }
    if w.vars.len() > 200 || w.vars.values().any(|v| v.len() > 64 * 1024) {
        return Err("变量太多或太长".into());
    }
    if w.durable_objects.iter().any(|d| !ident(&d.class_name)) {
        return Err("Durable Object 的类名不合法".into());
    }
    for c in &w.crons {
        if c.split_whitespace().count() != 5 || c.len() > 100 || c.chars().any(|ch| !(ch.is_ascii_alphanumeric() || " */,-#".contains(ch))) {
            return Err(format!("定时表达式需要是 5 段的 cron：{c}"));
        }
        if !w.classic_weekdays && weekday_numbers(c).iter().any(|n| !(1..=7).contains(n)) {
            return Err(format!("星期的写法和 Cloudflare 一致，从 1（周日）到 7（周六），也可以写 SUN 到 SAT：{c}"));
        }
    }
    let (c, k) = (w.ssl_cert.trim(), w.ssl_key.trim());
    if c.is_empty() != k.is_empty() || (!c.is_empty() && !(c.contains("-----BEGIN CERTIFICATE") && k.contains("PRIVATE KEY-----"))) {
        return Err("证书和私钥需要同时填写，且为 PEM 格式".into());
    }
    if w.force_https && c.is_empty() {
        return Err("强制 HTTPS 需要先填写证书".into());
    }
    Ok(())
}

/// The numbers that stand for days in the last field of a cron expression.
fn weekday_numbers(cron: &str) -> Vec<u32> {
    let field = cron.split_whitespace().nth(4).unwrap_or("");
    let days = field.split(',').filter_map(|p| p.split('/').next()).flat_map(|p| p.split('-'));
    days.filter_map(|d| d.split('#').next()?.trim_end_matches(['L', 'l']).parse().ok()).collect()
}

/// A stored definition. One from before Cloudflare's numbering was adopted goes
/// on running on the days it always ran.
fn stored(text: &str) -> Option<Worker> {
    let v: Value = serde_json::from_str(text).ok()?;
    let old = v.get("classic_weekdays").is_none();
    let mut w: Worker = serde_json::from_value(v).ok()?;
    if old {
        w.classic_weekdays = w.crons.iter().any(|c| !weekday_numbers(c).is_empty());
    }
    Some(w)
}

fn load(name: &str) -> Option<Worker> {
    stored(&std::fs::read_to_string(def_file(name)).ok()?)
}

fn all() -> Vec<Worker> {
    let mut v: Vec<Worker> = std::fs::read_dir(etc())
        .map(|rd| rd.flatten().filter_map(|e| e.file_name().to_string_lossy().strip_suffix(".json").map(str::to_string)).filter_map(|n| load(&n)).collect())
        .unwrap_or_default();
    v.sort_by(|a, b| a.name.cmp(&b.name));
    v
}

fn manifest_entry(w: &Worker) -> Value {
    json!({
        "name": w.name,
        "enabled": w.enabled,
        "entry": format!("/data/workers/{}/current/index.{}", w.name, w.lang),
        "bundle": true,
        "compatibility_date": w.compatibility_date,
        "compatibility_flags": w.compatibility_flags,
        "vars": w.vars,
        "kv": w.kv, "d1": w.d1, "r2": w.r2,
        "durable_objects": w.durable_objects,
        "crons": w.crons,
        "classic_weekdays": w.classic_weekdays,
    })
}

fn write_manifest(workers: &[Worker]) -> Result<(), String> {
    let m = json!({ "port": 8787, "control_port": 8788, "workers": workers.iter().map(manifest_entry).collect::<Vec<_>>() });
    write_private(&format!("{}/manifest.json", data()), serde_json::to_string_pretty(&m).unwrap_or_default().as_bytes())
}

fn token() -> String {
    let path = format!("{}/.token", etc());
    if let Ok(t) = std::fs::read_to_string(&path) {
        if t.trim().len() >= 32 {
            return t.trim().to_string();
        }
    }
    let mut bytes = [0u8; 24];
    let _ = std::fs::File::open("/dev/urandom").and_then(|mut f| std::io::Read::read_exact(&mut f, &mut bytes));
    let t: String = bytes.iter().map(|b| format!("{b:02x}")).collect();
    let _ = super::write_atomic(&path, t.as_bytes(), 0o600);
    t
}

async fn control(method: reqwest::Method, path: &str, body: Option<Value>, timeout: u64) -> Result<Value, String> {
    let client = reqwest::Client::builder().timeout(std::time::Duration::from_secs(timeout)).build().map_err(|e| e.to_string())?;
    let mut req = client.request(method, format!("http://127.0.0.1:{CONTROL_PORT}{path}")).bearer_auth(token());
    if let Some(b) = body {
        req = req.json(&b);
    }
    let resp = req.send().await.map_err(|_| "Workers 运行时没有响应，请确认它已安装并在运行".to_string())?;
    let status = resp.status();
    let v: Value = resp.json().await.unwrap_or(Value::Null);
    if !status.is_success() {
        return Err(v.get("error").and_then(|e| e.as_str()).map(str::to_string).unwrap_or_else(|| format!("运行时返回 {status}")));
    }
    Ok(v)
}

/// The container's state and the image it was made from; empty when there is none.
async fn container_state() -> (String, String) {
    let out = run("docker", &["inspect", "-f", "{{.State.Status}} {{.Config.Image}}", CONTAINER], 20).await.unwrap_or_default();
    out.trim().split_once(' ').map(|(s, i)| (s.to_string(), i.to_string())).unwrap_or_default()
}

/// Replace a runtime that an earlier version of the agent installed. It goes on
/// serving while the new image is built, and stays when that fails.
pub async fn upgrade_runtime() {
    let (_, from) = container_state().await;
    if from.is_empty() || from == IMAGE {
        return;
    }
    tracing::info!("plus: updating the Workers runtime from {from}");
    let done = match build_image().await {
        Ok(()) => {
            let _guard = crate::site_lock::lock_site("dpplus-workers").await;
            match write_manifest(&all()) {
                Ok(()) => install_runtime().await,
                e => e,
            }
        }
        e => e,
    };
    if let Err(e) = done {
        tracing::error!("plus: the Workers runtime was not updated: {e}");
    }
}

/// Bring the runtime back when it was stopped or removed: every worker answers
/// 502 without it, and nobody is told.
pub async fn keep_running_loop() {
    let mut give_up_until: Option<std::time::Instant> = None;
    loop {
        tokio::time::sleep(std::time::Duration::from_secs(30)).await;
        if all().is_empty() || give_up_until.is_some_and(|t| t > std::time::Instant::now()) {
            continue;
        }
        let done = match container_state().await.0.as_str() {
            "exited" | "created" => {
                let _guard = crate::site_lock::lock_site("dpplus-workers").await;
                run("docker", &["start", CONTAINER], 60).await.map(|_| ())
            }
            "" if super::container_gone(CONTAINER).await => bring_back().await,
            _ => continue,
        };
        match done {
            Ok(()) => tracing::warn!("plus: the Workers runtime was down and has been started again"),
            Err(e) => {
                tracing::error!("plus: the Workers runtime is down and could not be started: {e}");
                give_up_until = Some(std::time::Instant::now() + std::time::Duration::from_secs(600));
            }
        }
    }
}

async fn bring_back() -> Result<(), String> {
    // May take minutes; saving a worker need not wait for it.
    build_image().await?;
    let _guard = crate::site_lock::lock_site("dpplus-workers").await;
    // Installed by hand in the meantime.
    if container_state().await.0 == "running" {
        return Ok(());
    }
    install_runtime().await
}

async fn runtime_state() -> Value {
    let image = run("docker", &["image", "inspect", "-f", "{{.Id}}", IMAGE], 20).await.is_ok();
    let (container, from) = container_state().await;
    let status = if container == "running" { control(reqwest::Method::GET, "/status", None, 10).await.ok() } else { None };
    json!({ "image": image, "container": container, "outdated": !from.is_empty() && from != IMAGE, "ready": status.is_some(), "status": status })
}

async fn build_image() -> Result<(), String> {
    if run("docker", &["image", "inspect", "-f", "{{.Id}}", IMAGE], 20).await.is_ok() {
        return Ok(());
    }
    let ctx = format!("{}/workers-build", super::VAR);
    std::fs::create_dir_all(&ctx).map_err(|e| e.to_string())?;
    for (name, text) in ASSETS {
        super::write_atomic(&format!("{ctx}/{name}"), text.as_bytes(), 0o644)?;
    }
    let built = run("docker", &["build", "-t", IMAGE, &ctx], 3000).await;
    built.map(|_| ()).map_err(|e| format!("构建运行时镜像失败：\n{}", e.chars().rev().take(3000).collect::<String>().chars().rev().collect::<String>()))
}

/// Build the image if it is missing and (re)create the container.
async fn install_runtime() -> Result<(), String> {
    let d = data();
    for sub in ["workers", "build", "state", "logs"] {
        std::fs::create_dir_all(format!("{d}/{sub}")).map_err(|e| e.to_string())?;
    }
    lock_down();
    if !std::path::Path::new(&format!("{d}/manifest.json")).exists() {
        write_manifest(&all())?;
    }
    run("chown", &["-R", "1000:1000", &format!("{d}/build"), &format!("{d}/state"), &format!("{d}/logs")], 120).await?;
    build_image().await?;
    let _ = run("docker", &["rm", "-f", CONTAINER], 60).await;
    let tok = format!("DPPLUS_CONTROL_TOKEN={}", token());
    let vol = format!("{d}:/data");
    let (p1, p2) = (format!("127.0.0.1:{DATA_PORT}:8787"), format!("127.0.0.1:{CONTROL_PORT}:8788"));
    run(
        "docker",
        &["run", "-d", "--name", CONTAINER, "--restart", "unless-stopped", "--user", "1000:1000", "--memory", "2g", "-p", &p1, "-p", &p2, "-v", &vol, "-e", &tok, IMAGE],
        120,
    )
    .await
    .map_err(|e| format!("启动运行时失败：{e}"))?;
    for _ in 0..40 {
        tokio::time::sleep(std::time::Duration::from_millis(500)).await;
        if control(reqwest::Method::GET, "/status", None, 5).await.is_ok() {
            return Ok(());
        }
    }
    Err("运行时已启动但迟迟没有就绪，请查看运行时日志".into())
}

// ── nginx ───────────────────────────────────────────────────────────────────

fn bind_ip() -> String {
    std::net::UdpSocket::bind("0.0.0.0:0")
        .and_then(|s| s.connect("8.8.8.8:53").and_then(|_| s.local_addr()))
        .map(|a| a.ip().to_string())
        .ok()
        .filter(|ip| ip != "127.0.0.1")
        .unwrap_or_default()
}

fn render(w: &Worker, ip: &str) -> String {
    let n = &w.name;
    let var = n.replace('-', "_");
    let ssl = !w.ssl_cert.trim().is_empty();
    let listen = |port: u16, tls: bool| super::listen(port, tls, ip);
    let names = w.domains.join(" ");
    let acme = "    location ^~ /.well-known/acme-challenge/ {\n        root /var/www/acme;\n        try_files $uri =404;\n    }\n";
    let mut s = format!("# DockPanel Plus worker {n} — managed by the panel, do not edit.\nmap $http_upgrade $dpp_wk_conn_{var} {{ default upgrade; '' ''; }}\n");
    if ssl && w.force_https {
        s.push_str(&format!("server {{\n{}    server_name {names};\n{acme}    location / {{\n        return 301 https://$host$request_uri;\n    }}\n}}\n", listen(80, false)));
    }
    s.push_str("server {\n");
    if !(ssl && w.force_https) {
        s.push_str(&listen(80, false));
    }
    if ssl {
        s.push_str(&listen(443, true));
        s.push_str(&format!("    ssl_certificate {0}/{n}.crt;\n    ssl_certificate_key {0}/{n}.key;\n", etc()));
    }
    s.push_str(&format!("    server_name {names};\n    access_log /var/log/nginx/dpplus-worker-{n}.log;\n    client_max_body_size 100m;\n{acme}"));
    s.push_str(&format!(
        "    location / {{\n        proxy_pass http://127.0.0.1:{DATA_PORT};\n        proxy_http_version 1.1;\n        proxy_set_header Host $host;\n        proxy_set_header X-Dpplus-Worker {n};\n        proxy_set_header X-Forwarded-Proto $scheme;\n        proxy_set_header X-Real-IP $remote_addr;\n        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;\n        proxy_set_header Upgrade $http_upgrade;\n        proxy_set_header Connection $dpp_wk_conn_{var};\n        proxy_buffering off;\n        proxy_request_buffering off;\n        proxy_read_timeout 3600s;\n    }}\n}}\n"
    ));
    s
}

async fn install_conf(w: &Worker) -> Result<(), String> {
    let _guard = crate::site_lock::lock_site("dpplus-edge").await;
    let conf = conf_file(&w.name);
    let prev = std::fs::read_to_string(&conf).ok();
    if w.domains.is_empty() {
        if prev.is_some() {
            let _ = std::fs::remove_file(&conf);
            let _ = upstream::reload().await;
        }
        return Ok(());
    }
    let cert = super::CertPair::put(&format!("{}/{}.crt", etc(), w.name), &format!("{}/{}.key", etc(), w.name), &w.ssl_cert, &w.ssl_key)?;
    super::install_nginx(&conf, &render(w, &bind_ip()), &cert).await
}

// ── deploy ──────────────────────────────────────────────────────────────────

fn versions(name: &str) -> Vec<u64> {
    let mut v: Vec<u64> = std::fs::read_dir(format!("{}/workers/{name}/versions", data()))
        .map(|rd| rd.flatten().filter_map(|e| e.file_name().to_str()?.parse().ok()).collect())
        .unwrap_or_default();
    v.sort_unstable();
    v
}

fn current(name: &str) -> Option<u64> {
    std::fs::read_link(format!("{}/workers/{name}/current", data())).ok()?.file_name()?.to_str()?.parse().ok()
}

fn point(name: &str, n: u64) -> Result<(), String> {
    let base = format!("{}/workers/{name}", data());
    let tmp = format!("{base}/.current.new");
    let _ = std::fs::remove_file(&tmp);
    std::os::unix::fs::symlink(format!("versions/{n}"), &tmp).map_err(|e| e.to_string())?;
    std::fs::rename(&tmp, format!("{base}/current")).map_err(|e| e.to_string())
}

/// Reload the runtime and return this worker's `(state, error)`.
async fn reload_for(name: &str) -> Result<(String, String), String> {
    let r = control(reqwest::Method::POST, "/reload", Some(json!({ "force": [name] })), 120).await?;
    let me = r["results"].as_array().and_then(|a| a.iter().find(|x| x["name"] == name)).cloned().unwrap_or(Value::Null);
    Ok((me["state"].as_str().unwrap_or("").to_string(), me["error"].as_str().unwrap_or("").to_string()))
}

async fn deploy(w: &Worker) -> Result<Value, (StatusCode, String)> {
    let bad = |e: String| (StatusCode::UNPROCESSABLE_ENTITY, e);
    control(reqwest::Method::GET, "/healthz", None, 5).await.map_err(|e| (StatusCode::CONFLICT, e))?;
    if !w.classic_weekdays && w.crons.iter().any(|c| c.contains('#') || !weekday_numbers(c).is_empty()) {
        let (_, from) = container_state().await;
        if !from.is_empty() && from != IMAGE {
            return Err((StatusCode::CONFLICT, "Workers 运行时还是旧版本，会把定时规则里的星期算错一天。请先在页面上更新运行时".into()));
        }
    }
    let before = load(&w.name);
    let prev_version = current(&w.name);
    let n = versions(&w.name).last().copied().unwrap_or(0) + 1;
    let vdir = format!("{}/workers/{}/versions/{n}", data(), w.name);
    std::fs::create_dir_all(&vdir).map_err(|e| bad(e.to_string()))?;
    write_private(&format!("{vdir}/index.{}", w.lang), w.code.as_bytes()).map_err(bad)?;
    point(&w.name, n).map_err(bad)?;
    let mut list: Vec<Worker> = all().into_iter().filter(|x| x.name != w.name).collect();
    list.push(w.clone());
    write_manifest(&list).map_err(bad)?;

    let outcome = reload_for(&w.name).await;
    let failed = match &outcome {
        Ok((state, error)) if state == "error" => Some(error.clone()),
        Ok(_) => None,
        Err(e) => Some(e.clone()),
    };
    if let Some(why) = failed {
        // Put everything back so that a restart of the runtime does not pick up the broken version.
        let _ = std::fs::remove_dir_all(&vdir);
        list.retain(|x| x.name != w.name);
        match (&before, prev_version) {
            (Some(old), Some(pv)) => {
                let _ = point(&w.name, pv);
                list.push(old.clone());
            }
            _ => {
                let _ = std::fs::remove_dir_all(format!("{}/workers/{}", data(), w.name));
            }
        }
        let _ = write_manifest(&list);
        let _ = reload_for(&w.name).await;
        return Err((StatusCode::UNPROCESSABLE_ENTITY, format!("部署失败，线上版本未变：\n{why}")));
    }
    super::write_atomic(&def_file(&w.name), serde_json::to_string_pretty(w).unwrap_or_default().as_bytes(), 0o600).map_err(bad)?;
    let all_v = versions(&w.name);
    if all_v.len() > KEEP {
        for old in &all_v[..all_v.len() - KEEP] {
            let _ = std::fs::remove_dir_all(format!("{}/workers/{}/versions/{old}", data(), w.name));
        }
    }
    install_conf(w).await.map_err(|e| (StatusCode::UNPROCESSABLE_ENTITY, format!("脚本已部署，但域名配置失败：{e}")))?;
    Ok(json!({ "ok": true, "version": n, "state": outcome.map(|o| o.0).unwrap_or_default() }))
}

// ── Cloudflare ──────────────────────────────────────────────────────────────

#[derive(Deserialize, Default)]
#[serde(default)]
pub struct CfBody {
    pub api_token: String,
    pub account_id: String,
    /// Passed through to the deploy helper: `routes`, `workers_dev`, and the
    /// `kv` / `d1` / `r2` ids of the resources on the Cloudflare side.
    pub options: Value,
    /// Pages only.
    pub project: String,
    pub branch: String,
}

pub fn cf_creds(b: &CfBody) -> Result<(), String> {
    let ok = |s: &str, max: usize| !s.is_empty() && s.len() <= max && s.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-');
    if !ok(&b.api_token, 200) || !ok(&b.account_id, 64) {
        return Err("请填写 Cloudflare 的 API 令牌和账户 ID".into());
    }
    Ok(())
}

/// Run the deploy helper in a throwaway container. The credentials travel in
/// the child's environment, never on a command line or on disk.
pub async fn cf_run(kind: &str, spec: &Value, mount: &str, b: &CfBody) -> Result<Value, String> {
    cf_creds(b)?;
    let dir = format!("{}/cf-tmp/{}", super::VAR, uuid::Uuid::new_v4().simple());
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    write_private(&format!("{dir}/spec.json"), spec.to_string().as_bytes())?;
    let (m1, m2) = (format!("{mount}:/data/src:ro"), format!("{dir}:/data/deploy:ro"));
    // Named, because giving up only ends the docker client, not the container.
    let name = format!("dpplus-cf-{}", uuid::Uuid::new_v4().simple());
    let mut cmd = crate::safe_cmd::safe_command("docker");
    cmd.args(["run", "--rm", "--name", &name, "--network", "host", "-e", "CLOUDFLARE_API_TOKEN", "-e", "CLOUDFLARE_ACCOUNT_ID", "-v", &m1, "-v", &m2, IMAGE, "node", "/app/cf-deploy.mjs", kind, "/data/deploy/spec.json"])
        .env("CLOUDFLARE_API_TOKEN", &b.api_token)
        .env("CLOUDFLARE_ACCOUNT_ID", &b.account_id)
        .kill_on_drop(true);
    let out = tokio::time::timeout(std::time::Duration::from_secs(900), cmd.output()).await;
    if out.is_err() {
        let _ = run("docker", &["rm", "-f", &name], 60).await;
    }
    let _ = std::fs::remove_dir_all(&dir);
    let out = out.map_err(|_| "发布到 Cloudflare 超过 15 分钟没有完成，已经停止。可能已经传上去一部分，请到 Cloudflare 控制台核对".to_string())?.map_err(|e| format!("无法运行发布工具：{e}"))?;
    let line = String::from_utf8_lossy(&out.stdout).lines().rev().find(|l| l.trim_start().starts_with('{')).unwrap_or("").to_string();
    let v: Value = serde_json::from_str(&line).unwrap_or(Value::Null);
    if v["ok"] == true {
        return Ok(v);
    }
    let why = v["error"].as_str().map(str::to_string).unwrap_or_else(|| {
        let e = String::from_utf8_lossy(&out.stderr);
        if e.contains("No such image") || e.contains("Unable to find image") { "请先安装 Workers 运行时（发布工具在同一个镜像里）".to_string() } else { e.chars().rev().take(1500).collect::<String>().chars().rev().collect() }
    });
    Err(why.replace(&b.api_token, "***"))
}

async fn cf_deploy(Path(name): Path<String>, Json(b): Json<CfBody>) -> Result<Json<Value>, ApiErr> {
    let w = need(&name)?;
    cf_creds(&b).map_err(|e| err(StatusCode::BAD_REQUEST, &e))?;
    if w.classic_weekdays && w.crons.iter().any(|c| !weekday_numbers(c).is_empty()) {
        return Err(err(StatusCode::BAD_REQUEST, "这个 Worker 的定时规则沿用旧的星期算法（1 是周一），在 Cloudflare 上会差一天。请先编辑它，关掉「沿用旧的星期算法」并核对定时规则"));
    }
    let n = current(&w.name).ok_or_else(|| err(StatusCode::CONFLICT, "这个 Worker 还没有部署过"))?;
    let mut spec = json!({
        "name": w.name, "dir": "/data/src", "main": format!("index.{}", w.lang),
        "compatibility_date": w.compatibility_date, "compatibility_flags": w.compatibility_flags,
        "vars": w.vars, "crons": w.crons, "durable_objects": w.durable_objects, "workers_dev": true,
    });
    if let Some(o) = b.options.as_object() {
        for k in ["routes", "workers_dev", "kv", "d1", "r2"] {
            if let Some(v) = o.get(k) {
                spec[k] = v.clone();
            }
        }
    }
    for (kind, names) in [("kv", &w.kv), ("d1", &w.d1), ("r2", &w.r2)] {
        let given = spec[kind].as_array().map(|a| a.len()).unwrap_or(0);
        if given < names.len() {
            return Err(err(StatusCode::BAD_REQUEST, &format!("这个 Worker 用到了 {} 绑定（{}），发布到 Cloudflare 前需要在「高级选项」里填写它们在 Cloudflare 上对应的资源 ID", kind.to_uppercase(), names.join("、"))));
        }
    }
    let mount = format!("{}/workers/{}/versions/{n}", data(), w.name);
    let out = cf_run("worker", &spec, &mount, &b).await.map_err(|e| err(StatusCode::UNPROCESSABLE_ENTITY, &e))?;
    Ok(Json(out))
}

// ── HTTP API ────────────────────────────────────────────────────────────────

fn need(name: &str) -> Result<Worker, ApiErr> {
    valid_name(name).then(|| load(name)).flatten().ok_or_else(|| err(StatusCode::NOT_FOUND, "此节点上没有这个 Worker"))
}

async fn list() -> Json<Value> {
    let rt = runtime_state().await;
    let states = rt["status"]["workers"].as_array().cloned().unwrap_or_default();
    let workers: Vec<Value> = all()
        .iter()
        .map(|w| {
            let st = states.iter().find(|s| s["name"] == w.name.as_str()).cloned().unwrap_or(Value::Null);
            json!({ "worker": w, "version": current(&w.name), "versions": versions(&w.name), "state": st["state"], "error": st["error"], "serving": st["serving"], "last_scheduled": st["last_scheduled"] })
        })
        .collect();
    Json(json!({ "runtime": { "image": rt["image"], "container": rt["container"], "ready": rt["ready"], "outdated": rt["outdated"], "versions": rt["status"]["runtime"] }, "workers": workers }))
}

async fn runtime_install() -> Result<Json<Value>, ApiErr> {
    let _guard = crate::site_lock::lock_site("dpplus-workers").await;
    install_runtime().await.map_err(|e| err(StatusCode::UNPROCESSABLE_ENTITY, &e))?;
    Ok(Json(json!({ "ok": true })))
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct SaveQuery {
    /// Meant as a new worker: one that has the name already is not replaced.
    new: Option<u8>,
}

async fn upsert(Path(name): Path<String>, Query(q): Query<SaveQuery>, Json(mut w): Json<Worker>) -> Result<Json<Value>, ApiErr> {
    w.name = name;
    w.domains = w.domains.iter().map(|d| d.trim().to_ascii_lowercase()).filter(|d| !d.is_empty()).collect();
    w.crons = w.crons.iter().map(|c| c.trim().to_string()).filter(|c| !c.is_empty()).collect();
    validate(&w).map_err(|e| err(StatusCode::BAD_REQUEST, &e))?;
    let _guard = crate::site_lock::lock_site("dpplus-workers").await;
    if q.new.is_some() && std::path::Path::new(&def_file(&w.name)).exists() {
        return Err(err(StatusCode::CONFLICT, &format!("已经有一个叫 {} 的 Worker，请换个名称，或者直接编辑它", w.name)));
    }
    let before = load(&w.name).map(|o| o.domains).unwrap_or_default();
    super::domains::claim(&w.domains, &before, &conf_file(&w.name))?;
    deploy(&w).await.map(Json).map_err(|(code, e)| err(code, &e))
}

/// The code of a version and the language it was written in, which need not be
/// today's.
fn version_code(dir: &str) -> Option<(String, String)> {
    ["js", "ts"].iter().find_map(|l| Some((std::fs::read_to_string(format!("{dir}/index.{l}")).ok()?, l.to_string())))
}

async fn rollback(Path((name, n)): Path<(String, u64)>) -> Result<Json<Value>, ApiErr> {
    let _guard = crate::site_lock::lock_site("dpplus-workers").await;
    let mut w = need(&name)?;
    (w.code, w.lang) = version_code(&format!("{}/workers/{}/versions/{n}", data(), w.name)).ok_or_else(|| err(StatusCode::NOT_FOUND, "这个版本已被清理"))?;
    deploy(&w).await.map(Json).map_err(|(code, e)| err(code, &e))
}

async fn remove(Path(name): Path<String>) -> Result<Json<Value>, ApiErr> {
    let w = need(&name)?;
    let _guard = crate::site_lock::lock_site("dpplus-workers").await;
    install_conf(&Worker { domains: Vec::new(), ..w.clone() }).await.map_err(|e| err(StatusCode::UNPROCESSABLE_ENTITY, &e))?;
    for f in [def_file(&w.name), format!("{}/{}.crt", etc(), w.name), format!("{}/{}.key", etc(), w.name)] {
        let _ = std::fs::remove_file(f);
    }
    let _ = write_manifest(&all());
    let _ = control(reqwest::Method::POST, "/reload", None, 120).await;
    // The runtime keeps a removed worker's data; removing the worker here means removing it all.
    let d = data();
    for p in [format!("{d}/workers/{}", w.name), format!("{d}/state/{}", w.name)] {
        if std::fs::remove_dir_all(&p).is_err() && std::path::Path::new(&p).exists() {
            let _ = run("docker", &["exec", "-u", "0", CONTAINER, "rm", "-rf", &p.replacen(&d, "/data", 1)], 60).await;
        }
    }
    for suffix in ["log", "log.1"] {
        let _ = std::fs::remove_file(format!("{d}/logs/{}.{suffix}", w.name));
    }
    Ok(Json(json!({ "ok": true })))
}

#[derive(Deserialize)]
struct LogQuery {
    #[serde(default)]
    tail: Option<u32>,
}

async fn logs(Path(name): Path<String>, Query(q): Query<LogQuery>) -> Result<Json<Value>, ApiErr> {
    let target = if name == "_runtime" { String::new() } else { need(&name)?.name };
    let path = format!("/logs?worker={target}&tail={}", q.tail.unwrap_or(200).min(1000));
    let path = if target.is_empty() { path.replace("worker=&", "") } else { path };
    control(reqwest::Method::GET, &path, None, 15).await.map(Json).map_err(|e| err(StatusCode::CONFLICT, &e))
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct CronBody {
    cron: String,
}

async fn trigger(Path(name): Path<String>, Json(b): Json<CronBody>) -> Result<Json<Value>, ApiErr> {
    let w = need(&name)?;
    let cron = if b.cron.is_empty() { w.crons.first().cloned().unwrap_or_else(|| "* * * * *".into()) } else { b.cron };
    control(reqwest::Method::POST, "/scheduled", Some(json!({ "worker": w.name, "cron": cron })), 120).await.map(Json).map_err(|e| err(StatusCode::UNPROCESSABLE_ENTITY, &e))
}

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/plus/workers", get(list))
        .route("/plus/workers-runtime/install", post(runtime_install))
        .route("/plus/workers/{name}", put(upsert).delete(remove).layer(axum::extract::DefaultBodyLimit::max(5 * 1024 * 1024)))
        .route("/plus/workers/{name}/logs", get(logs))
        .route("/plus/workers/{name}/trigger", post(trigger))
        .route("/plus/workers/{name}/cloudflare", post(cf_deploy))
        .route("/plus/workers/{name}/rollback/{n}", post(rollback))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample() -> Worker {
        Worker { name: "hello-api".into(), domains: vec!["api.example.com".into()], code: "export default { fetch() { return new Response('hi') } }".into(), kv: vec!["CACHE".into()], crons: vec!["*/5 * * * *".into()], ..Default::default() }
    }

    #[test]
    fn days_of_the_week_are_cloudflares_except_for_older_workers() {
        assert_eq!(weekday_numbers("0 2 * * 1,3-5/2,fri,6L,2#1"), [1, 3, 5, 6, 2]);
        assert!(weekday_numbers("*/5 1 2 3 *").is_empty() && weekday_numbers("0 2 * * mon-fri").is_empty());
        let with = |cron: &str, classic: bool| Worker { crons: vec![cron.into()], classic_weekdays: classic, ..sample() };
        assert!(validate(&with("0 2 * * 1#2", false)).is_ok() && validate(&with("0 18 LW * 6L", false)).is_ok());
        assert!(validate(&with("0 2 * * 0", false)).unwrap_err().contains("1（周日）"));
        assert!(validate(&with("0 2 * * 0", true)).is_ok());

        // Stored before there was a choice.
        let old = |cron: &str| {
            let mut v = serde_json::to_value(with(cron, false)).unwrap();
            v.as_object_mut().unwrap().remove("classic_weekdays");
            stored(&v.to_string()).unwrap().classic_weekdays
        };
        assert!(old("0 2 * * 1") && !old("0 2 * * mon") && !old("*/5 * * * *"));
        assert!(!stored(&serde_json::to_string(&with("0 2 * * 1", false)).unwrap()).unwrap().classic_weekdays);
    }

    #[test]
    fn manifest_entry_matches_the_runtime_contract() {
        let m = manifest_entry(&sample());
        assert_eq!(m["entry"], "/data/workers/hello-api/current/index.js");
        assert_eq!(m["kv"][0], "CACHE");
        assert_eq!(m["bundle"], true);
    }

    #[test]
    fn nginx_file_routes_by_header_and_is_balanced() {
        let c = render(&sample(), "10.0.0.5");
        crate::plus::ngx::scan(&c).expect("balanced");
        assert!(c.contains("proxy_set_header X-Dpplus-Worker hello-api;") && c.contains("listen 10.0.0.5:80;"));
        assert!(c.contains("map $http_upgrade $dpp_wk_conn_hello_api") && c.contains("proxy_pass http://127.0.0.1:28787;"));
    }

    #[test]
    fn bad_workers_are_refused() {
        validate(&sample()).unwrap();
        for bad in [
            Worker { name: "Bad_Name".into(), ..sample() },
            Worker { name: "../x".into(), ..sample() },
            Worker { code: " ".into(), ..sample() },
            Worker { lang: "sh".into(), ..sample() },
            Worker { kv: vec!["CACHE".into(), "CACHE".into()], ..sample() },
            Worker { d1: vec!["1DB".into()], ..sample() },
            Worker { crons: vec!["* * *".into()], ..sample() },
            Worker { crons: vec!["* * * * *; rm".into()], ..sample() },
            Worker { compatibility_date: "2026/01/01".into(), ..sample() },
            Worker { domains: vec!["bad domain;".into()], ..sample() },
        ] {
            assert!(validate(&bad).is_err(), "{bad:?}");
        }
    }

    #[test]
    fn cloudflare_credentials_must_look_like_credentials() {
        assert!(cf_creds(&CfBody { api_token: "abc_DEF-123".into(), account_id: "0123abcd".into(), ..Default::default() }).is_ok());
        assert!(cf_creds(&CfBody { api_token: "a b".into(), account_id: "x".into(), ..Default::default() }).is_err());
        assert!(cf_creds(&CfBody::default()).is_err());
    }
}
