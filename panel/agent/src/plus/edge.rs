//! Edge sites: a load balancer or a caching CDN front for origins that live on
//! other machines. The panel deploys one definition to any number of nodes, so
//! every node answers for the same names with the same behaviour.
//!
//! Each edge site is one file, `/etc/nginx/conf.d/dpplus-edge-{id}.conf`, wholly
//! owned by this module and independent of upstream's per-site vhosts. Open
//! source nginx only notices a dead backend when a visitor's request fails, so
//! a small probe loop here marks backends `down` (and back) ahead of traffic.

use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};

use axum::{
    extract::Path,
    http::StatusCode,
    routing::{get, post, put},
    Json, Router,
};
use serde::{Deserialize, Serialize};

use super::{err, ApiErr};
use crate::routes::{is_valid_server_alias, AppState};
use crate::services::nginx as upstream;

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(default)]
pub struct Backend {
    /// `host:port`, `host`, or `[v6]:port`.
    pub addr: String,
    pub weight: u32,
    pub backup: bool,
    pub enabled: bool,
}

impl Default for Backend {
    fn default() -> Self {
        Self { addr: String::new(), weight: 1, backup: false, enabled: true }
    }
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(default)]
pub struct Health {
    pub enabled: bool,
    pub path: String,
    pub interval_secs: u64,
    pub timeout_secs: u64,
    /// Consecutive failures before a backend is taken out; one success returns it.
    pub fails: u32,
}

impl Default for Health {
    fn default() -> Self {
        Self { enabled: true, path: "/".into(), interval_secs: 10, timeout_secs: 5, fails: 3 }
    }
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Default)]
#[serde(default)]
pub struct CacheRule {
    /// File extensions (`jpg png css`) — or, when empty, `prefix` applies.
    pub exts: Vec<String>,
    pub prefix: String,
    /// 0 means "never cache what matches".
    pub minutes: u32,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(default)]
pub struct Cache {
    pub enabled: bool,
    pub default_minutes: u32,
    pub rules: Vec<CacheRule>,
    pub ignore_query: bool,
    pub max_size_gb: u32,
    /// Cache even when the origin sends Set-Cookie / Cache-Control: private.
    pub force: bool,
}

impl Default for Cache {
    fn default() -> Self {
        Self { enabled: false, default_minutes: 0, rules: Vec::new(), ignore_query: false, max_size_gb: 10, force: false }
    }
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(default)]
pub struct Edge {
    pub id: String,
    pub name: String,
    /// `lb` or `cdn`; the difference is only which defaults the panel offers.
    pub kind: String,
    pub domains: Vec<String>,
    pub backends: Vec<Backend>,
    /// `round_robin`, `least_conn`, `ip_hash` or `uri_hash`.
    pub algorithm: String,
    pub scheme: String,
    /// Host sent to the origin; empty sends the visitor's.
    pub host_header: String,
    pub ssl_cert: String,
    pub ssl_key: String,
    pub force_https: bool,
    pub websocket: bool,
    pub health: Health,
    pub cache: Cache,
    pub extra: String,
    /// Fingerprint of the definition as the panel sent it, so the panel can tell
    /// a node that missed an update.
    pub rev: String,
}

impl Default for Edge {
    fn default() -> Self {
        Self {
            id: String::new(),
            name: String::new(),
            kind: "lb".into(),
            domains: Vec::new(),
            backends: Vec::new(),
            algorithm: "round_robin".into(),
            scheme: "http".into(),
            host_header: String::new(),
            ssl_cert: String::new(),
            ssl_key: String::new(),
            force_https: false,
            websocket: true,
            health: Health::default(),
            cache: Cache::default(),
            extra: String::new(),
            rev: String::new(),
        }
    }
}

fn etc_dir() -> String {
    format!("{}/edge", super::ETC)
}
fn def_file(id: &str) -> String {
    format!("{}/{id}.json", etc_dir())
}
fn conf_file(id: &str) -> String {
    format!("/etc/nginx/conf.d/dpplus-edge-{id}.conf")
}
fn cache_dir(id: &str) -> String {
    format!("{}/cache/edge_{id}", super::VAR)
}
fn log_file(id: &str) -> String {
    format!("/var/log/nginx/dpplus-edge-{id}.log")
}

fn valid_id(id: &str) -> bool {
    (6..=40).contains(&id.len()) && id.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit())
}

fn valid_addr(a: &str) -> bool {
    !a.is_empty()
        && a.len() <= 255
        && a.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | ':' | '[' | ']' | '_'))
        && !a.starts_with('-')
}

/// `addr` with its port. nginx takes 80 for an upstream without one, also when
/// it then speaks HTTPS to it.
fn with_port(addr: &str, scheme: &str) -> String {
    let after = addr.rfind(']').map_or(0, |i| i + 1);
    if addr[after..].contains(':') {
        addr.to_string()
    } else {
        format!("{addr}:{}", if scheme == "https" { 443 } else { 80 })
    }
}

/// Every backend this node sends traffic to, as `host:port`.
pub fn backend_addrs() -> std::collections::BTreeSet<String> {
    all().iter().flat_map(|e| e.backends.iter().filter(|b| b.enabled).map(|b| with_port(&b.addr, &e.scheme))).collect()
}

/// Host names this site's requests go to.
fn names_in(e: &Edge) -> impl Iterator<Item = String> + '_ {
    e.backends.iter().filter(|b| b.enabled).filter_map(|b| super::names::host_of(&b.addr))
}

pub fn names() -> std::collections::BTreeSet<String> {
    all().iter().flat_map(|e| names_in(e).collect::<Vec<_>>()).collect()
}

/// The site, and its dead backends, with names replaced by what `at` says they
/// stand for: nginx is not to look anything up itself (see `names`).
fn placed(e: &Edge, down: &[String], at: &dyn Fn(&str, u16) -> Vec<String>) -> (Edge, Vec<String>) {
    let port = if e.scheme == "https" { 443 } else { 80 };
    let mut out = e.clone();
    out.backends.clear();
    let mut dead = Vec::new();
    for b in &e.backends {
        for addr in at(&b.addr, port) {
            if down.contains(&b.addr) {
                dead.push(addr.clone());
            }
            out.backends.push(Backend { addr, ..b.clone() });
        }
    }
    (out, dead)
}

fn is_pem(s: &str, what: &str) -> bool {
    s.len() < 64 * 1024 && s.contains(&format!("-----BEGIN {what}")) || (what == "PRIVATE KEY" && s.len() < 64 * 1024 && s.contains("PRIVATE KEY-----"))
}

pub fn validate(e: &Edge) -> Result<(), String> {
    if !valid_id(&e.id) {
        return Err("编号不合法".into());
    }
    if e.name.len() > 100 || e.name.chars().any(|c| c.is_control()) {
        return Err("名称过长或含有非法字符".into());
    }
    if e.domains.is_empty() || e.domains.len() > 100 {
        return Err("至少需要一个域名".into());
    }
    for d in &e.domains {
        if !is_valid_server_alias(d) {
            return Err(format!("域名不合法：{d}"));
        }
    }
    if !e.backends.iter().any(|b| b.enabled && !b.backup) {
        return Err("至少需要一个启用的（非备用）源站/后端".into());
    }
    if e.backends.len() > 200 {
        return Err("后端数量过多".into());
    }
    for b in &e.backends {
        if !valid_addr(&b.addr) {
            return Err(format!("后端地址不合法：{}（示例：10.0.0.2:8080）", b.addr));
        }
        if !(1..=1000).contains(&b.weight) {
            return Err("权重需在 1～1000 之间".into());
        }
    }
    if !["round_robin", "least_conn", "ip_hash", "uri_hash"].contains(&e.algorithm.as_str()) {
        return Err("不支持的调度算法".into());
    }
    if e.algorithm == "ip_hash" && e.backends.iter().any(|b| b.backup) {
        return Err("按来源 IP 调度时不能设置备用后端（nginx 的限制）".into());
    }
    if e.scheme != "http" && e.scheme != "https" {
        return Err("回源协议只能是 http 或 https".into());
    }
    if !(e.host_header.is_empty() || is_valid_server_alias(&e.host_header)) {
        return Err("回源 Host 不合法".into());
    }
    let (c, k) = (e.ssl_cert.trim(), e.ssl_key.trim());
    if c.is_empty() != k.is_empty() {
        return Err("证书和私钥需要同时填写".into());
    }
    if !c.is_empty() && !(is_pem(c, "CERTIFICATE") && is_pem(k, "PRIVATE KEY")) {
        return Err("证书或私钥不是 PEM 格式".into());
    }
    if e.force_https && c.is_empty() {
        return Err("强制 HTTPS 需要先填写证书".into());
    }
    let h = &e.health;
    if !h.path.starts_with('/') || h.path.len() > 500 || h.path.chars().any(|c| c.is_whitespace() || c.is_control()) {
        return Err("健康检查路径需以 / 开头".into());
    }
    if !(2..=3600).contains(&h.interval_secs) || !(1..=60).contains(&h.timeout_secs) || !(1..=20).contains(&h.fails) {
        return Err("健康检查参数超出允许范围".into());
    }
    if !(1..=2000).contains(&e.cache.max_size_gb) || e.cache.default_minutes > 525_600 || e.cache.rules.len() > 100 {
        return Err("缓存参数超出允许范围".into());
    }
    for r in &e.cache.rules {
        if r.minutes > 525_600 {
            return Err("缓存时间过长".into());
        }
        if r.exts.is_empty() {
            if !r.prefix.starts_with('/') || r.prefix.chars().any(|c| c.is_whitespace() || matches!(c, ';' | '{' | '}' | '"' | '\'' | '$' | '\\')) {
                return Err(format!("缓存规则的路径不合法：{}", r.prefix));
            }
        } else if r.exts.iter().any(|x| x.is_empty() || x.len() > 10 || !x.chars().all(|c| c.is_ascii_alphanumeric())) {
            return Err("缓存规则的扩展名只能是字母和数字".into());
        }
    }
    if e.extra.len() > 16 * 1024 || e.extra.contains('\0') {
        return Err("附加配置过长".into());
    }
    super::ngx::scan(&e.extra).map_err(|x| format!("附加配置的括号或引号不完整：{x}"))?;
    Ok(())
}

fn bind_ip() -> String {
    // Same probe as upstream's templates, so an edge site listens on the very
    // socket the ordinary sites do and name-based matching works across both.
    std::net::UdpSocket::bind("0.0.0.0:0")
        .and_then(|s| s.connect("8.8.8.8:53").and_then(|_| s.local_addr()))
        .map(|a| a.ip().to_string())
        .ok()
        .filter(|ip| ip != "127.0.0.1")
        .unwrap_or_default()
}

/// `files`: the location holds static files only, so a login says nothing about
/// what is in them.
fn proxy_block(e: &Edge, minutes: Option<u32>, files: bool, pad: &str) -> String {
    let id = &e.id;
    let host = if e.host_header.is_empty() { "$host" } else { e.host_header.as_str() };
    let mut s = String::new();
    let mut l = |line: &str| {
        s.push_str(pad);
        s.push_str(line);
        s.push('\n');
    };
    l(&format!("proxy_pass {}://dpp_edge_{id};", e.scheme));
    l("proxy_http_version 1.1;");
    l(&format!("proxy_set_header Host {host};"));
    l("proxy_set_header X-Real-IP $remote_addr;");
    l("proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;");
    l("proxy_set_header X-Forwarded-Proto $scheme;");
    if e.websocket {
        l("proxy_set_header Upgrade $http_upgrade;");
        l(&format!("proxy_set_header Connection $dpp_conn_{id};"));
    } else {
        l("proxy_set_header Connection \"\";");
    }
    if e.scheme == "https" {
        l("proxy_ssl_server_name on;");
        l(&format!("proxy_ssl_name {};", if e.host_header.is_empty() { "$host" } else { host }));
    }
    l("proxy_connect_timeout 10s;");
    l("proxy_read_timeout 300s;");
    l("proxy_next_upstream error timeout http_502 http_503 http_504;");
    l("proxy_next_upstream_tries 3;");
    match minutes {
        Some(m) if e.cache.enabled && m > 0 => {
            l(&format!("proxy_cache dpp_edge_{id};"));
            // Forced caching does not look at `Vary`, so a compressed answer needs a
            // place of its own, and the origin may only use what everybody else
            // who is sent there understands too.
            let enc = if e.cache.force { format!("#$dpp_enc_{id}") } else { String::new() };
            l(&format!("proxy_cache_key $scheme$host{}{enc};", if e.cache.ignore_query { "$uri" } else { "$request_uri" }));
            l(&format!("proxy_cache_valid 200 206 301 302 {m}m;"));
            l("proxy_cache_valid 404 1m;");
            l("proxy_cache_use_stale error timeout updating http_500 http_502 http_503 http_504;");
            l("proxy_cache_background_update on;");
            l("proxy_cache_lock on;");
            // An answer to somebody who signed in is theirs, not everybody's.
            let personal = if files { "$http_upgrade $http_authorization".to_string() } else { format!("$http_upgrade $http_authorization $dpp_login_{id}") };
            l(&format!("proxy_cache_bypass {personal};"));
            l(&format!("proxy_no_cache {personal};"));
            if e.cache.force {
                l(&format!("proxy_set_header Accept-Encoding $dpp_enc_{id};"));
                l("proxy_ignore_headers Cache-Control Expires Set-Cookie Vary;");
                l("proxy_hide_header Set-Cookie;");
            }
            l("add_header X-Cache-Status $upstream_cache_status always;");
        }
        _ => {}
    }
    s
}

/// The nginx configuration of one edge site. `down` holds the backends the
/// probe has taken out.
pub fn render(e: &Edge, down: &[String], ip: &str) -> String {
    let id = &e.id;
    let ssl = !e.ssl_cert.trim().is_empty();
    let mut s = format!("# DockPanel Plus edge site {id} — managed by the panel, do not edit.\n");
    if e.websocket {
        s.push_str(&format!("map $http_upgrade $dpp_conn_{id} {{ default upgrade; '' ''; }}\n"));
    }
    s.push_str(&format!("upstream dpp_edge_{id} {{\n"));
    match e.algorithm.as_str() {
        "least_conn" => s.push_str("    least_conn;\n"),
        "ip_hash" => s.push_str("    ip_hash;\n"),
        "uri_hash" => s.push_str("    hash $request_uri consistent;\n"),
        _ => {}
    }
    let live: Vec<&Backend> = e.backends.iter().filter(|b| b.enabled).collect();
    // Never take the last backends out: with nothing left nginx refuses every
    // request, which is worse than trying a backend the probe distrusts.
    let all_down = live.iter().filter(|b| !b.backup).all(|b| down.contains(&b.addr));
    for b in &live {
        let mut line = format!("    server {} weight={} max_fails=3 fail_timeout=10s", if e.scheme == "https" { with_port(&b.addr, &e.scheme) } else { b.addr.clone() }, b.weight);
        if b.backup {
            line.push_str(" backup");
        }
        if !all_down && down.contains(&b.addr) {
            line.push_str(" down");
        }
        s.push_str(&line);
        s.push_str(";\n");
    }
    s.push_str("    keepalive 32;\n}\n");
    if e.cache.enabled {
        s.push_str(&format!(
            "proxy_cache_path {} levels=1:2 keys_zone=dpp_edge_{id}:32m max_size={}g inactive=30d use_temp_path=off;\n",
            cache_dir(id),
            e.cache.max_size_gb
        ));
        s.push_str(&super::login_map(&format!("dpp_login_{id}")));
        s.push('\n');
        if e.cache.force {
            s.push_str(&format!("map $http_accept_encoding $dpp_enc_{id} {{ default ''; ~*gzip gzip; }}\n"));
        }
    }
    s.push_str(&format!(
        "log_format dpp_edge_{id} '$time_iso8601\\t$remote_addr\\t$host\\t$request_method\\t$request_uri\\t$status\\t$body_bytes_sent\\t$upstream_cache_status\\t$upstream_addr\\t$request_time';\n"
    ));
    let names = e.domains.join(" ");
    let acme = "    location ^~ /.well-known/acme-challenge/ {\n        root /var/www/acme;\n        try_files $uri =404;\n    }\n";
    if ssl && e.force_https {
        s.push_str(&format!("server {{\n{}    server_name {names};\n{acme}    location / {{\n        return 301 https://$host$request_uri;\n    }}\n}}\n", super::listen(80, false, ip)));
    }
    s.push_str("server {\n");
    if !(ssl && e.force_https) {
        s.push_str(&super::listen(80, false, ip));
    }
    if ssl {
        s.push_str(&super::listen(443, true, ip));
        s.push_str(&format!("    ssl_certificate {}/{id}.crt;\n    ssl_certificate_key {}/{id}.key;\n", etc_dir(), etc_dir()));
    }
    s.push_str(&format!("    server_name {names};\n    access_log {} dpp_edge_{id};\n    client_max_body_size 1024m;\n", log_file(id)));
    s.push_str(acme);
    if e.cache.enabled {
        for r in &e.cache.rules {
            let head = if r.exts.is_empty() { format!("    location ^~ {} {{\n", r.prefix) } else { format!("    location ~* \\.(?:{})$ {{\n", r.exts.join("|")) };
            s.push_str(&head);
            s.push_str(&proxy_block(e, Some(r.minutes), !r.exts.is_empty(), "        "));
            s.push_str("    }\n");
        }
    }
    s.push_str("    location / {\n");
    s.push_str(&proxy_block(e, Some(e.cache.default_minutes), false, "        "));
    s.push_str("    }\n");
    for l in e.extra.trim_matches('\n').lines() {
        if !l.trim().is_empty() {
            s.push_str(&format!("    {}\n", l.trim_end()));
        }
    }
    s.push_str("}\n");
    s
}

// ── State ───────────────────────────────────────────────────────────────────

#[derive(Default, Clone, Serialize)]
struct Probe {
    fails: u32,
    down: bool,
    last_ms: i64,
    last_error: String,
}

fn probes() -> &'static Mutex<HashMap<String, HashMap<String, Probe>>> {
    static P: OnceLock<Mutex<HashMap<String, HashMap<String, Probe>>>> = OnceLock::new();
    P.get_or_init(|| Mutex::new(HashMap::new()))
}

fn down_list(id: &str) -> Vec<String> {
    probes()
        .lock()
        .map(|p| p.get(id).map(|m| m.iter().filter(|(_, v)| v.down).map(|(k, _)| k.clone()).collect()).unwrap_or_default())
        .unwrap_or_default()
}

/// Whether some backend is failing but has not reached the limit yet.
fn undecided(id: &str) -> bool {
    probes().lock().map(|p| p.get(id).is_some_and(|m| m.values().any(|v| v.fails > 0 && !v.down))).unwrap_or(false)
}

fn load(id: &str) -> Option<Edge> {
    serde_json::from_str(&std::fs::read_to_string(def_file(id)).ok()?).ok()
}

fn all() -> Vec<Edge> {
    let mut v: Vec<Edge> = std::fs::read_dir(etc_dir())
        .map(|rd| {
            rd.flatten()
                .filter_map(|x| x.file_name().to_string_lossy().strip_suffix(".json").map(str::to_string))
                .filter_map(|id| load(&id))
                .collect()
        })
        .unwrap_or_default();
    v.sort_by(|a, b| a.name.cmp(&b.name));
    v
}

/// Write the nginx file of `e`, keeping it only if nginx accepts it. The caller
/// holds the `dpplus-edge` lock.
async fn install(e: &Edge) -> Result<(), String> {
    let cert = super::CertPair::put(&format!("{}/{}.crt", etc_dir(), e.id), &format!("{}/{}.key", etc_dir(), e.id), &e.ssl_cert, &e.ssl_key)?;
    if e.cache.enabled {
        let _ = std::fs::create_dir_all(format!("{}/cache", super::VAR));
    }
    // Without health checks nothing would ever bring a backend back.
    let down = if e.health.enabled { down_list(&e.id) } else { Vec::new() };
    let (e, down) = placed(e, &down, &super::names::sockets);
    super::install_nginx(&conf_file(&e.id), &render(&e, &down, &bind_ip()), &cert).await
}

// ── Health probe ────────────────────────────────────────────────────────────

fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

/// Ask one backend the way a visitor's request would: by the site's name, which
/// an HTTPS origin needs to see in the handshake to pick the right certificate.
async fn probe_once(e: &Edge, b: &Backend) -> Result<(), String> {
    let limit = std::time::Duration::from_secs(e.health.timeout_secs);
    let host = if e.host_header.is_empty() { e.domains.first().cloned().unwrap_or_default() } else { e.host_header.clone() };
    let host = host.trim_start_matches("*.");
    let addr = with_port(&b.addr, &e.scheme);
    let port = addr.rsplit(':').next().unwrap_or("80");
    // The very addresses nginx uses; they stay good when a lookup fails.
    let known: Vec<std::net::SocketAddr> = super::names::sockets(&addr, 80).iter().filter_map(|a| a.parse().ok()).collect();
    let at: Vec<std::net::SocketAddr> = if !known.is_empty() {
        known
    } else {
        match tokio::time::timeout(limit, tokio::net::lookup_host(&addr)).await {
            Err(_) => return Err("超时".into()),
            Ok(Err(_)) => return Err("域名解析失败".into()),
            Ok(Ok(l)) => l.collect(),
        }
    };
    let client = reqwest::Client::builder()
        .danger_accept_invalid_certs(true)
        .redirect(reqwest::redirect::Policy::none())
        .no_proxy()
        .resolve_to_addrs(host, &at)
        .build()
        .map_err(|x| x.to_string())?;
    // A name that is itself an address is dialled as it stands, so go by the backend then.
    let to = if host.is_empty() || host.parse::<std::net::IpAddr>().is_ok() { addr.clone() } else { format!("{host}:{port}") };
    let res = client
        .get(format!("{}://{to}{}", e.scheme, e.health.path))
        .header("Host", host)
        .header("User-Agent", "DockPanel-Plus-HealthCheck")
        .timeout(limit)
        .send()
        .await
        .map_err(|x| {
            let s = x.to_string();
            if x.is_timeout() { "超时".to_string() } else if x.is_connect() { "连接失败".to_string() } else { s.chars().take(120).collect() }
        })?;
    let code = res.status().as_u16();
    if code < 500 { Ok(()) } else { Err(format!("HTTP {code}")) }
}

/// Probes under way at once, over all sites.
static PROBING: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(64);

/// Probe the backends of one site together, then bring its file in line. `said`
/// is the error the last round ended with, so that it is logged once.
async fn health_round(e: Edge, said: Option<String>) -> Option<String> {
    let before = down_list(&e.id);
    let mut set = tokio::task::JoinSet::new();
    for b in e.backends.iter().filter(|b| b.enabled) {
        let (e, b) = (e.clone(), b.clone());
        set.spawn(async move {
            let _permit = PROBING.acquire().await;
            let r = probe_once(&e, &b).await;
            (b.addr, r)
        });
    }
    let mut results = Vec::new();
    while let Some(r) = set.join_next().await {
        results.extend(r.ok());
    }
    if let Ok(mut p) = probes().lock() {
        let m = p.entry(e.id.clone()).or_default();
        m.retain(|addr, _| e.backends.iter().any(|b| &b.addr == addr && b.enabled));
        for (addr, r) in results {
            let st = m.entry(addr).or_default();
            st.last_ms = now_ms();
            match r {
                Ok(()) => {
                    st.fails = 0;
                    st.down = false;
                    st.last_error.clear();
                }
                Err(why) => {
                    st.fails = st.fails.saturating_add(1);
                    st.last_error = why;
                    if st.fails >= e.health.fails {
                        st.down = true;
                    }
                }
            }
        }
    }
    let mut after = down_list(&e.id);
    let mut b4 = before;
    after.sort();
    b4.sort();
    if after != b4 {
        tracing::warn!("plus: edge site {} backends out of rotation: {:?}", e.id, after);
    } else if undecided(&e.id) {
        // Failing, but not often enough yet: leave the file as it is. After a
        // restart this keeps a dead backend out until it has been judged again.
        return said;
    }
    // Every round, not only on a change: the file may still say `down` from
    // before a restart, or an earlier attempt may have been refused.
    let _guard = crate::site_lock::lock_site("dpplus-edge").await;
    let now_saved = load(&e.id)?;
    match install(&now_saved).await {
        Ok(()) => None,
        Err(x) => {
            if said.as_deref() != Some(&x) {
                tracing::error!("plus: could not update edge site {} after a health change: {x}", e.id);
            }
            Some(x)
        }
    }
}

/// Probe every site when it is due; re-render the ones whose set of dead backends
/// changed. Each site's round is a task of its own: one origin that takes a
/// minute to time out must not keep the others from being looked at.
pub async fn health_loop() {
    let mut due: HashMap<String, i64> = HashMap::new();
    let mut said: HashMap<String, String> = HashMap::new();
    let mut busy: HashMap<String, tokio::task::JoinHandle<Option<String>>> = HashMap::new();
    loop {
        tokio::time::sleep(std::time::Duration::from_secs(2)).await;
        let edges = all();
        due.retain(|id, _| edges.iter().any(|e| &e.id == id));
        if let Ok(mut p) = probes().lock() {
            p.retain(|id, _| edges.iter().any(|e| &e.id == id && e.health.enabled));
        }
        let ready: Vec<String> = busy.iter().filter(|(_, t)| t.is_finished()).map(|(id, _)| id.clone()).collect();
        for id in ready {
            if let Some(t) = busy.remove(&id) {
                match t.await.ok().flatten() {
                    Some(x) => said.insert(id, x),
                    None => said.remove(&id),
                };
            }
        }
        for e in edges.iter().filter(|e| e.health.enabled) {
            let now = now_ms();
            if busy.contains_key(&e.id) || due.get(&e.id).is_some_and(|t| *t > now) {
                continue;
            }
            due.insert(e.id.clone(), now + e.health.interval_secs as i64 * 1000);
            busy.insert(e.id.clone(), tokio::spawn(health_round(e.clone(), said.get(&e.id).cloned())));
        }
    }
}

/// Sites without health checks are not looked at by the loop above: bring their
/// files up to what this version renders.
pub async fn refresh() {
    for e in all().into_iter().filter(|e| !e.health.enabled) {
        let _guard = crate::site_lock::lock_site("dpplus-edge").await;
        let Some(now) = load(&e.id) else { continue };
        if let Err(x) = install(&now).await {
            tracing::warn!("plus: could not refresh edge site {}: {x}", e.id);
        }
    }
}

/// Whether the probe knows enough about a site for its file to be written again.
fn judged(id: &str) -> bool {
    probes().lock().map(|p| p.contains_key(id)).unwrap_or(false) && !undecided(id)
}

/// Put the current addresses of the backends' names into the files. Returns what
/// went wrong.
pub async fn follow() -> Vec<String> {
    let mut wrong = Vec::new();
    for e in all().iter().filter(|e| names_in(e).next().is_some()) {
        let _guard = crate::site_lock::lock_site("dpplus-edge").await;
        let Some(now) = load(&e.id).filter(|n| !n.health.enabled || judged(&n.id)) else { continue };
        if let Err(x) = install(&now).await {
            wrong.push(format!("{}: {x}", e.name));
        }
    }
    wrong
}

// ── Cache purge and statistics ──────────────────────────────────────────────

/// Remove cached responses whose key starts with one of `prefixes`
/// (`httphost/path`, the shape of the cache key), or everything when `prefixes` is empty.
fn purge(id: &str, prefixes: &[String]) -> usize {
    fn walk(dir: &std::path::Path, prefixes: &[String], n: &mut usize) {
        let Ok(rd) = std::fs::read_dir(dir) else { return };
        for ent in rd.flatten() {
            let p = ent.path();
            if p.is_dir() {
                walk(&p, prefixes, n);
                continue;
            }
            let hit = prefixes.is_empty() || {
                use std::io::Read;
                let mut head = vec![0u8; 2048];
                let len = std::fs::File::open(&p).and_then(|mut f| f.read(&mut head)).unwrap_or(0);
                let head = String::from_utf8_lossy(&head[..len]);
                head.split("\nKEY: ").nth(1).and_then(|r| r.lines().next()).is_some_and(|key| prefixes.iter().any(|pre| key.starts_with(pre.as_str())))
            };
            if hit && std::fs::remove_file(&p).is_ok() {
                *n += 1;
            }
        }
    }
    let mut n = 0;
    walk(std::path::Path::new(&cache_dir(id)), prefixes, &mut n);
    n
}

fn stats(id: &str) -> serde_json::Value {
    let text = super::tail_file(&log_file(id), 8 * 1024 * 1024);
    let (mut total, mut bytes, mut hit, mut miss, mut s5, mut s4) = (0u64, 0u64, 0u64, 0u64, 0u64, 0u64);
    let mut by_up: HashMap<String, u64> = HashMap::new();
    let (mut first, mut last) = (String::new(), String::new());
    for line in text.lines() {
        let f: Vec<&str> = line.split('\t').collect();
        if f.len() < 10 {
            continue;
        }
        total += 1;
        if first.is_empty() {
            first = f[0].to_string();
        }
        last = f[0].to_string();
        bytes += f[6].parse::<u64>().unwrap_or(0);
        match f[7] {
            "HIT" | "STALE" | "UPDATING" | "REVALIDATED" => hit += 1,
            "MISS" | "EXPIRED" | "BYPASS" => miss += 1,
            _ => {}
        }
        match f[5].as_bytes().first() {
            Some(b'5') => s5 += 1,
            Some(b'4') => s4 += 1,
            _ => {}
        }
        if f[8] != "-" && !f[8].is_empty() {
            *by_up.entry(f[8].split(',').next_back().unwrap_or(f[8]).trim().to_string()).or_default() += 1;
        }
    }
    serde_json::json!({
        "requests": total, "bytes": bytes, "hit": hit, "miss": miss, "status_5xx": s5, "status_4xx": s4,
        "by_backend": by_up, "from": first, "to": last,
    })
}

fn dir_size(dir: &std::path::Path) -> u64 {
    std::fs::read_dir(dir)
        .map(|rd| rd.flatten().map(|e| if e.path().is_dir() { dir_size(&e.path()) } else { e.metadata().map(|m| m.len()).unwrap_or(0) }).sum())
        .unwrap_or(0)
}

/// How much a site has in its cache, not older than a minute. Counting walks
/// every file, so it runs once at a time and off the threads that answer
/// requests; what takes longer than a moment is told next time.
async fn cache_bytes(e: &Edge) -> Option<u64> {
    type Sizes = HashMap<String, (std::time::Instant, Option<u64>, bool)>;
    static SIZES: OnceLock<Mutex<Sizes>> = OnceLock::new();
    let sizes = || SIZES.get_or_init(|| Mutex::new(HashMap::new())).lock().ok();
    if !e.cache.enabled {
        return Some(0);
    }
    let id = e.id.clone();
    let last = {
        let mut s = sizes()?;
        let (at, last, busy) = s.get(&id).copied().unwrap_or((std::time::Instant::now(), None, false));
        if busy || (last.is_some() && at.elapsed().as_secs() < 60) {
            return last;
        }
        s.insert(id.clone(), (at, last, true));
        last
    };
    let count = tokio::spawn(async move {
        let dir = cache_dir(&id);
        let n = tokio::task::spawn_blocking(move || dir_size(std::path::Path::new(&dir))).await.ok();
        if let Some(mut s) = sizes() {
            s.insert(id, (std::time::Instant::now(), n, false));
        }
        n
    });
    match tokio::time::timeout(std::time::Duration::from_secs(3), count).await {
        Ok(n) => n.ok().flatten(),
        Err(_) => last,
    }
}

// ── HTTP API ────────────────────────────────────────────────────────────────

fn status_of(e: &Edge, cache_bytes: Option<u64>) -> serde_json::Value {
    let health = probes().lock().ok().and_then(|p| p.get(&e.id).cloned()).unwrap_or_default();
    serde_json::json!({
        "id": e.id, "name": e.name, "kind": e.kind, "domains": e.domains,
        "installed": std::path::Path::new(&conf_file(&e.id)).exists(),
        "rev": e.rev,
        "health": health,
        "cache_bytes": cache_bytes,
    })
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct ListQuery {
    /// Without the size of the caches; the panel asks like this every minute.
    brief: Option<u8>,
}

async fn list(axum::extract::Query(q): axum::extract::Query<ListQuery>) -> Json<serde_json::Value> {
    let mut out = Vec::new();
    for e in all() {
        let bytes = if q.brief.is_some() { None } else { cache_bytes(&e).await };
        out.push(status_of(&e, bytes));
    }
    Json(serde_json::json!({ "edges": out }))
}

async fn upsert(Path(id): Path<String>, Json(mut e): Json<Edge>) -> Result<Json<serde_json::Value>, ApiErr> {
    e.id = id;
    e.domains = e.domains.iter().map(|d| d.trim().to_ascii_lowercase()).filter(|d| !d.is_empty()).collect();
    validate(&e).map_err(|x| err(StatusCode::BAD_REQUEST, &x))?;
    super::names::learn(names_in(&e).collect()).await;
    // Held until the definition is saved, so that a health round in between does
    // not put the previous one back.
    let _guard = crate::site_lock::lock_site("dpplus-edge").await;
    let before = load(&e.id).map(|o| o.domains).unwrap_or_default();
    super::domains::claim(&e.domains, &before, &conf_file(&e.id))?;
    install(&e).await.map_err(|x| err(StatusCode::UNPROCESSABLE_ENTITY, &x))?;
    let body = serde_json::to_string_pretty(&e).map_err(|x| err(StatusCode::UNPROCESSABLE_ENTITY, &x.to_string()))?;
    super::write_atomic(&def_file(&e.id), body.as_bytes(), 0o600).map_err(|x| err(StatusCode::UNPROCESSABLE_ENTITY, &x))?;
    // Caching may just have been switched off.
    super::caches::sweep_soon();
    Ok(Json(serde_json::json!({ "ok": true, "status": status_of(&e, None) })))
}

async fn remove(Path(id): Path<String>) -> Result<Json<serde_json::Value>, ApiErr> {
    if !valid_id(&id) {
        return Err(err(StatusCode::BAD_REQUEST, "编号不合法"));
    }
    let _guard = crate::site_lock::lock_site("dpplus-edge").await;
    let conf = conf_file(&id);
    let prev = std::fs::read_to_string(&conf).ok();
    let existed = prev.is_some() || std::path::Path::new(&def_file(&id)).exists();
    if prev.is_some() {
        let _ = std::fs::remove_file(&conf);
        let ok = matches!(upstream::test_config().await, Ok(o) if o.success);
        if !ok {
            upstream::restore_or_remove(&conf, prev.as_deref());
            return Err(err(StatusCode::UNPROCESSABLE_ENTITY, "移除后 nginx 配置检查未通过，已恢复"));
        }
        let _ = upstream::reload().await;
    }
    for f in [def_file(&id), format!("{}/{id}.crt", etc_dir()), format!("{}/{id}.key", etc_dir())] {
        let _ = std::fs::remove_file(f);
    }
    let _ = std::fs::remove_dir_all(cache_dir(&id));
    Ok(Json(serde_json::json!({ "ok": true, "existed": existed })))
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct PurgeBody {
    /// Full URLs or URL prefixes; empty purges everything.
    urls: Vec<String>,
}

async fn purge_route(Path(id): Path<String>, Json(b): Json<PurgeBody>) -> Result<Json<serde_json::Value>, ApiErr> {
    let e = (valid_id(&id)).then(|| load(&id)).flatten().ok_or_else(|| err(StatusCode::NOT_FOUND, "此节点上没有这个站点"))?;
    let mut prefixes = Vec::new();
    for u in b.urls.iter().map(|u| u.trim()).filter(|u| !u.is_empty()) {
        if !(u.starts_with("http://") || u.starts_with("https://")) || u.len() > 2000 {
            return Err(err(StatusCode::BAD_REQUEST, &format!("需要完整的 URL：{u}")));
        }
        // Both schemes: the cache key carries the scheme the visitor used.
        let rest = u.split_once("://").map(|(_, r)| r).unwrap_or(u);
        let rest = if rest.contains('/') { rest.to_string() } else { format!("{rest}/") };
        // The key is `$scheme$host$request_uri`: no "://" between scheme and host.
        prefixes.push(format!("http{rest}"));
        prefixes.push(format!("https{rest}"));
    }
    let id2 = e.id.clone();
    let removed = tokio::task::spawn_blocking(move || purge(&id2, &prefixes)).await.unwrap_or(0);
    Ok(Json(serde_json::json!({ "ok": true, "removed": removed })))
}

async fn stats_route(Path(id): Path<String>) -> Result<Json<serde_json::Value>, ApiErr> {
    let e = (valid_id(&id)).then(|| load(&id)).flatten().ok_or_else(|| err(StatusCode::NOT_FOUND, "此节点上没有这个站点"))?;
    let id2 = e.id.clone();
    let s = tokio::task::spawn_blocking(move || stats(&id2)).await.unwrap_or_default();
    Ok(Json(serde_json::json!({ "stats": s, "status": status_of(&e, cache_bytes(&e).await) })))
}

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/plus/edge", get(list))
        .route("/plus/edge/{id}", put(upsert).delete(remove))
        .route("/plus/edge/{id}/purge", post(purge_route))
        .route("/plus/edge/{id}/stats", get(stats_route))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample() -> Edge {
        Edge {
            id: "edge000001".into(),
            name: "shop".into(),
            domains: vec!["shop.example.com".into(), "*.shop.example.com".into()],
            backends: vec![
                Backend { addr: "10.0.0.2:8080".into(), weight: 3, ..Default::default() },
                Backend { addr: "10.0.0.3:8080".into(), ..Default::default() },
                Backend { addr: "10.0.0.9:8080".into(), backup: true, ..Default::default() },
            ],
            ..Default::default()
        }
    }

    #[test]
    fn a_load_balancer_renders_balanced_and_complete() {
        let e = sample();
        validate(&e).unwrap();
        let c = render(&e, &["10.0.0.3:8080".to_string()], "192.0.2.1");
        crate::plus::ngx::scan(&c).expect("balanced");
        assert!(c.contains("server 10.0.0.2:8080 weight=3 max_fails=3 fail_timeout=10s;"));
        assert!(c.contains("server 10.0.0.3:8080 weight=1 max_fails=3 fail_timeout=10s down;"));
        assert!(c.contains("server 10.0.0.9:8080 weight=1 max_fails=3 fail_timeout=10s backup;"));
        assert!(c.contains("listen 192.0.2.1:80;") && c.contains("server_name shop.example.com *.shop.example.com;"));
        assert!(!c.contains("proxy_cache_path") && !c.contains("ssl_certificate"));
    }

    #[test]
    fn the_last_backends_are_never_all_taken_out() {
        let e = sample();
        let c = render(&e, &["10.0.0.2:8080".to_string(), "10.0.0.3:8080".to_string()], "");
        assert!(!c.contains(" down;"), "every primary backend was marked down");
        assert!(c.contains("    listen 80;\n"));
    }

    #[test]
    fn a_cdn_caches_by_rule_and_redirects_to_https() {
        let mut e = sample();
        e.kind = "cdn".into();
        e.scheme = "https".into();
        e.host_header = "origin.example.net".into();
        e.ssl_cert = "-----BEGIN CERTIFICATE-----\nx\n-----END CERTIFICATE-----".into();
        e.ssl_key = "-----BEGIN PRIVATE KEY-----\nx\n-----END PRIVATE KEY-----".into();
        e.force_https = true;
        e.cache = Cache { enabled: true, default_minutes: 0, rules: vec![CacheRule { exts: vec!["jpg".into(), "css".into()], minutes: 1440, ..Default::default() }, CacheRule { prefix: "/static/".into(), minutes: 60, ..Default::default() }], ..Default::default() };
        validate(&e).unwrap();
        let c = render(&e, &[], "");
        crate::plus::ngx::scan(&c).expect("balanced");
        assert!(c.contains("location ~* \\.(?:jpg|css)$ {") && c.contains("proxy_cache_valid 200 206 301 302 1440m;"));
        assert!(c.contains("location ^~ /static/ {") && c.contains("proxy_cache_valid 200 206 301 302 60m;"));
        assert!(c.contains("return 301 https://$host$request_uri;") && c.contains("listen 443 ssl;"));
        assert!(c.contains("proxy_set_header Host origin.example.net;") && c.contains("proxy_ssl_name origin.example.net;"));
        // The catch-all is not cached when its lifetime is 0.
        let tail = c.rsplit("location / {").next().unwrap();
        assert!(!tail.contains("proxy_cache "));
    }

    #[test]
    fn answers_to_somebody_signed_in_are_never_shared() {
        let mut e = sample();
        e.cache = Cache { enabled: true, default_minutes: 10, rules: vec![CacheRule { exts: vec!["jpg".into()], minutes: 60, ..Default::default() }], force: true, ..Default::default() };
        let c = render(&e, &[], "");
        crate::plus::ngx::scan(&c).expect("balanced");
        assert!(c.contains("$dpp_login_edge000001 { default 0;"));
        let blocks: Vec<&str> = c.split("    location ").filter(|b| b.contains("proxy_cache ")).collect();
        assert_eq!(blocks.len(), 2);
        for b in &blocks {
            assert!(b.contains("proxy_cache_bypass $http_upgrade $http_authorization") && b.contains("proxy_no_cache $http_upgrade $http_authorization"), "{b}");
            // Pictures are the same for everybody, pages are not.
            assert_eq!(b.contains("$dpp_login_"), b.starts_with("/ {"), "{b}");
        }
    }

    #[test]
    fn nginx_is_given_addresses_and_never_names() {
        let mut e = sample();
        e.scheme = "https".into();
        e.backends[1].addr = "origin.example.com".into();
        let at = |a: &str, port: u16| if a.starts_with("origin") { vec![format!("192.0.2.7:{port}"), format!("[2001:db8::7]:{port}")] } else { vec![a.to_string()] };
        let (p, dead) = placed(&e, &["origin.example.com".to_string()], &at);
        let c = render(&p, &dead, "");
        assert!(!c.contains("server origin."), "{c}");
        assert!(c.contains("server 192.0.2.7:443 weight=1 max_fails=3 fail_timeout=10s down;") && c.contains("server [2001:db8::7]:443 weight=1 max_fails=3 fail_timeout=10s down;"));
        assert!(c.contains("server 10.0.0.2:8080 weight=3 max_fails=3 fail_timeout=10s;"));
        assert_eq!(names_in(&e).collect::<Vec<_>>(), ["origin.example.com"]);
    }

    #[test]
    fn a_forced_cache_keeps_compressed_answers_apart() {
        let mut e = sample();
        e.cache = Cache { enabled: true, default_minutes: 10, force: true, ..Default::default() };
        let c = render(&e, &[], "");
        crate::plus::ngx::scan(&c).expect("balanced");
        assert!(c.contains("proxy_cache_key $scheme$host$request_uri#$dpp_enc_edge000001;") && c.contains("proxy_set_header Accept-Encoding $dpp_enc_edge000001;"));
        e.cache.force = false;
        let c = render(&e, &[], "");
        assert!(c.contains("proxy_cache_key $scheme$host$request_uri;") && !c.contains("dpp_enc"));
    }

    #[test]
    fn an_address_without_a_port_gets_the_one_of_its_protocol() {
        for (a, s, want) in [("10.0.0.2", "https", "10.0.0.2:443"), ("o.example.com", "http", "o.example.com:80"), ("10.0.0.2:8080", "https", "10.0.0.2:8080"), ("[2001:db8::1]", "https", "[2001:db8::1]:443"), ("[2001:db8::1]:81", "http", "[2001:db8::1]:81")] {
            assert_eq!(with_port(a, s), want);
        }
        let mut e = sample();
        e.scheme = "https".into();
        e.backends[0].addr = "10.0.0.2".into();
        assert!(render(&e, &[], "").contains("server 10.0.0.2:443 weight=3"));
    }

    #[test]
    fn bad_definitions_are_refused() {
        let ok = sample();
        let bad = |f: &dyn Fn(&mut Edge)| {
            let mut e = ok.clone();
            f(&mut e);
            validate(&e).is_err()
        };
        assert!(bad(&|e| e.domains = vec!["a b.com; }".into()]));
        assert!(bad(&|e| e.backends = vec![]));
        assert!(bad(&|e| e.backends[0].addr = "10.0.0.2:80; } server {".into()));
        assert!(bad(&|e| e.algorithm = "ip_hash".into()));
        assert!(bad(&|e| e.force_https = true));
        assert!(bad(&|e| e.ssl_cert = "nonsense".into()));
        assert!(bad(&|e| e.id = "../x".into()));
        assert!(bad(&|e| e.extra = "location /x {".into()));
        assert!(bad(&|e| e.health.path = "x".into()));
    }
}
