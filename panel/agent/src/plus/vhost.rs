//! Per-site nginx additions the upstream templates cannot express: rewrite
//! rules pasted from another panel, PATH_INFO, legacy PHP, reverse proxies to
//! other hosts, light firewall rules and free-form snippets.
//!
//! Upstream renders every vhost through `render_site_config_with`. The fork
//! calls [`decorate`] on that result, and [`apply`] does the same thing to the
//! file already on disk when only the plus settings change. Both go through
//! [`apply_to_text`], which is idempotent: everything it adds sits between
//! marker lines, and every template line it switches off is kept as a comment,
//! so [`strip`] gives back exactly what upstream rendered.

use std::collections::HashSet;

use axum::{
    extract::Path,
    http::StatusCode,
    routing::{get, post},
    Json, Router,
};
use serde::{Deserialize, Serialize};

use super::ngx::{self, Kind};
use super::{err, ApiErr};
use crate::routes::{is_valid_domain, AppState};
use crate::services::nginx as upstream;

pub const BEGIN: &str = "# >>> dpplus:begin";
pub const END: &str = "# <<< dpplus:end";
const OFF: &str = "#dpplus-off#";
const MAX_SNIPPET: usize = 64 * 1024;

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(default)]
pub struct PhpOpts {
    pub memory_limit: String,
    pub upload_max_mb: u32,
    pub max_execution_time: u32,
    pub max_children: u32,
    pub open_basedir: bool,
    pub display_errors: bool,
    /// `None` keeps the built-in list; `Some("")` disables nothing.
    pub disable_functions: Option<String>,
}

impl Default for PhpOpts {
    fn default() -> Self {
        Self {
            memory_limit: "256M".into(),
            upload_max_mb: 50,
            max_execution_time: 300,
            max_children: 10,
            open_basedir: true,
            display_errors: false,
            disable_functions: None,
        }
    }
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(default)]
pub struct ProxyRule {
    pub name: String,
    /// `/`, `/api/`, `^~ /static/`, `~ ^/(a|b)/` ...
    pub path: String,
    /// `http(s)://host[:port][/path]`
    pub target: String,
    /// Empty sends the visitor's Host; `$proxy_host` sends the target's.
    pub host: String,
    pub websocket: bool,
    pub sni: bool,
    pub cache_minutes: u32,
    pub sub_filters: Vec<(String, String)>,
    pub connect_timeout: u32,
    pub read_timeout: u32,
    pub extra: String,
    pub enabled: bool,
}

impl Default for ProxyRule {
    fn default() -> Self {
        Self {
            name: String::new(),
            path: "/".into(),
            target: String::new(),
            host: String::new(),
            websocket: true,
            sni: true,
            cache_minutes: 0,
            sub_filters: Vec::new(),
            connect_timeout: 30,
            read_timeout: 300,
            extra: String::new(),
            enabled: true,
        }
    }
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Default)]
#[serde(default)]
pub struct Waf {
    pub enabled: bool,
    /// Requests per second per address; 0 turns the limit off.
    pub cc_rate: u32,
    pub cc_burst: u32,
    pub ip_white: Vec<String>,
    pub ip_black: Vec<String>,
    /// Case-insensitive regular expressions.
    pub ua_black: Vec<String>,
    pub uri_black: Vec<String>,
    /// Directories under the document root where PHP must never run.
    pub no_php_dirs: Vec<String>,
    pub hotlink_exts: Vec<String>,
    pub hotlink_allow: Vec<String>,
    pub hotlink_allow_empty: bool,
    /// Visitors from everywhere, whatever the shared region rule says.
    pub no_region: bool,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Default)]
#[serde(default)]
pub struct VhostPlus {
    pub rewrite: String,
    /// Name of the preset the rules came from. Shown in the UI, not interpreted.
    pub rewrite_preset: String,
    pub http_snippet: String,
    pub server_tail: String,
    pub pathinfo: bool,
    /// Empty follows the panel's own PHP; `7.4` and the like run in a container.
    pub php_version: String,
    pub php: PhpOpts,
    pub root: String,
    pub index: String,
    pub proxies: Vec<ProxyRule>,
    pub waf: Waf,
    /// No PHP under wp-content/uploads. Apart from `waf`, so that it works with
    /// the site firewall off.
    pub uploads_no_php: bool,
    /// Log requests that take at least this many seconds; 0 turns it off.
    pub slow_secs: u32,
}

const CACHE_STATUS: &str = "add_header X-Cache-Status $upstream_cache_status;";
pub const SLOW_LOG: &str = "/var/log/nginx/dpplus-slow.log";
/// Seconds, and what `$request_time` looks like from there on.
const SLOW: [(u32, &str); 5] = [(1, "^(?:[1-9]|\\d\\d+)\\."), (2, "^(?:[2-9]|\\d\\d+)\\."), (3, "^(?:[3-9]|\\d\\d+)\\."), (5, "^(?:[5-9]|\\d\\d+)\\."), (10, "^\\d\\d+\\.")];
const UPLOADS_RULE: &str = "location ~* ^/wp-content/uploads/.*\\.(?:php\\d?|phtml|pht|phar)(?:/|$) { return 403; }";

impl VhostPlus {
    pub fn is_noop(&self) -> bool {
        self.rewrite.trim().is_empty()
            && self.http_snippet.trim().is_empty()
            && self.server_tail.trim().is_empty()
            && !self.pathinfo
            && self.php_version.is_empty()
            && self.root.is_empty()
            && self.index.is_empty()
            && !self.proxies.iter().any(|p| p.enabled)
            && !self.waf.enabled
            && !self.uploads_no_php
            && self.slow_secs == 0
    }
}

/// The site's name where only letters, digits and `_` will do: nginx variables
/// and zones, a PHP pool and its socket.
///
/// `dev-api.example.com` and `dev.api.example.com` must not come out the same, or
/// one site gets the other's; and nginx refuses to start over a variable of more
/// than 46 characters. A name that is short and has no hyphen stays as it reads.
pub fn slug(domain: &str) -> String {
    use sha2::{Digest, Sha256};
    let plain = old_slug(domain);
    if plain.len() <= 30 && !domain.contains('-') {
        return plain;
    }
    let sum = Sha256::digest(domain.to_ascii_lowercase().as_bytes());
    let tail: String = sum.iter().take(4).map(|b| format!("{b:02x}")).collect();
    format!("{}_x{tail}", &plain[..plain.len().min(20)])
}

/// What [`slug`] gave before it told such names apart. Pools are still found under it.
pub fn old_slug(domain: &str) -> String {
    domain
        .to_ascii_lowercase()
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '_' })
        .collect()
}

fn cfg_dir() -> String {
    format!("{}/vhost", super::ETC)
}

fn cfg_path(domain: &str) -> String {
    format!("{}/{domain}.json", cfg_dir())
}

pub fn load(domain: &str) -> Option<VhostPlus> {
    let raw = std::fs::read_to_string(cfg_path(domain)).ok()?;
    match serde_json::from_str(&raw) {
        Ok(c) => Some(c),
        Err(e) => {
            tracing::error!("plus: unreadable vhost settings for {domain}: {e}");
            None
        }
    }
}

/// Settings that say nothing are not kept: the site counts as never set up.
fn save(domain: &str, cfg: &VhostPlus) -> Result<(), String> {
    if *cfg == VhostPlus::default() {
        return match std::fs::remove_file(cfg_path(domain)) {
            Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(e.to_string()),
            _ => Ok(()),
        };
    }
    let body = serde_json::to_string_pretty(cfg).map_err(|e| e.to_string())?;
    super::write_atomic(&cfg_path(domain), body.as_bytes(), 0o600)
}

// ── Validation ──────────────────────────────────────────────────────────────

fn check_snippet(what: &str, text: &str) -> Result<(), String> {
    if text.len() > MAX_SNIPPET {
        return Err(format!("{what}超过 64KB 上限"));
    }
    if text.contains('\0') {
        return Err(format!("{what}含有非法字符"));
    }
    if text.contains("dpplus:begin") || text.contains("dpplus:end") || text.contains(OFF) {
        return Err(format!("{what}不能包含面板自身的标记行"));
    }
    ngx::scan(text).map_err(|e| format!("{what}的括号或引号不完整：{e}"))?;
    Ok(())
}

pub fn is_ip_or_cidr(s: &str) -> bool {
    let (ip, mask) = match s.split_once('/') {
        Some((i, m)) => (i, Some(m)),
        None => (s, None),
    };
    let Ok(addr) = ip.parse::<std::net::IpAddr>() else {
        return false;
    };
    match mask {
        None => true,
        Some(m) => m
            .parse::<u8>()
            .is_ok_and(|n| n <= if addr.is_ipv4() { 32 } else { 128 }),
    }
}

pub fn check_regex_fragment(what: &str, s: &str) -> Result<(), String> {
    if s.is_empty() || s.len() > 300 {
        return Err(format!("{what}每条规则长度需在 1～300 字符之间"));
    }
    if s.chars().any(|c| c == '"' || c.is_control()) {
        return Err(format!("{what}不能包含双引号或控制字符：{s}"));
    }
    Ok(())
}

fn is_host_like(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 253
        && s.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | ':' | '[' | ']' | '_'))
}

/// `(scheme, authority, rest)` of a proxy target, or why it is not acceptable.
fn split_target(target: &str) -> Result<(&str, &str, &str), String> {
    let (scheme, rest) = target
        .split_once("://")
        .ok_or_else(|| "目标地址必须以 http:// 或 https:// 开头".to_string())?;
    if scheme != "http" && scheme != "https" {
        return Err("目标地址必须以 http:// 或 https:// 开头".into());
    }
    let (authority, path) = match rest.find('/') {
        Some(p) => (&rest[..p], &rest[p..]),
        None => (rest, ""),
    };
    if !is_host_like(authority) {
        return Err(format!("目标地址的主机部分不合法：{authority}"));
    }
    if path.chars().any(|c| c.is_whitespace() || matches!(c, ';' | '{' | '}' | '"' | '\'' | '$' | '\\')) {
        return Err("目标地址的路径含有不允许的字符".into());
    }
    Ok((scheme, authority, path))
}

fn check_location_path(path: &str) -> Result<(), String> {
    let p = path.trim();
    if p.is_empty() || p.len() > 300 {
        return Err("代理路径不能为空".into());
    }
    if p.chars().any(|c| c.is_control() || matches!(c, ';' | '{' | '}' | '"' | '\'')) {
        return Err(format!("代理路径含有不允许的字符：{p}"));
    }
    let words: Vec<&str> = p.split_whitespace().collect();
    match words.as_slice() {
        [one] if one.starts_with('/') || one.starts_with('@') => Ok(()),
        [m, _] if matches!(*m, "=" | "~" | "~*" | "^~") => Ok(()),
        _ => Err(format!("代理路径格式不正确：{p}（示例：/、/api/、^~ /static/）")),
    }
}

pub fn validate(domain: &str, cfg: &VhostPlus) -> Result<(), String> {
    check_snippet("伪静态规则", &cfg.rewrite)?;
    check_snippet("http 级自定义配置", &cfg.http_snippet)?;
    check_snippet("自定义配置", &cfg.server_tail)?;
    if cfg.rewrite_preset.len() > 64 {
        return Err("预设名称过长".into());
    }

    if !cfg.php_version.is_empty() && !super::php::VERSIONS.contains(&cfg.php_version.as_str()) {
        return Err(format!("不支持的 PHP 版本：{}", cfg.php_version));
    }
    let p = &cfg.php;
    if !p.memory_limit.chars().all(|c| c.is_ascii_alphanumeric()) || p.memory_limit.is_empty() || p.memory_limit.len() > 8 {
        return Err("memory_limit 格式不正确（示例：256M）".into());
    }
    if !(1..=4096).contains(&p.upload_max_mb) || !(1..=86400).contains(&p.max_execution_time) || !(1..=200).contains(&p.max_children) {
        return Err("PHP 参数超出允许范围".into());
    }
    if let Some(df) = &p.disable_functions {
        if !df.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == ',') {
            return Err("disable_functions 只能是用逗号分隔的函数名".into());
        }
    }

    if !cfg.root.is_empty() {
        let base = format!("/var/www/{domain}");
        let ok = (cfg.root == base || cfg.root.starts_with(&format!("{base}/")))
            && !cfg.root.split('/').any(|s| s == "..")
            && cfg.root.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '/' | '.' | '_' | '-'));
        if !ok {
            return Err(format!("运行目录必须位于 {base} 之内"));
        }
    }
    if !cfg.index.is_empty() {
        let ok = cfg.index.len() <= 200
            && cfg
                .index
                .split_whitespace()
                .all(|w| w.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-')));
        if !ok {
            return Err("默认文档只能是用空格分隔的文件名".into());
        }
    }

    if cfg.proxies.len() > 50 {
        return Err("反向代理规则最多 50 条".into());
    }
    let mut seen: HashSet<String> = HashSet::new();
    for r in cfg.proxies.iter().filter(|r| r.enabled) {
        check_location_path(&r.path)?;
        let norm = r.path.split_whitespace().collect::<Vec<_>>().join(" ");
        if !seen.insert(norm.clone()) {
            return Err(format!("反向代理路径重复：{norm}"));
        }
        split_target(&r.target)?;
        if !(r.host.is_empty() || r.host == "$host" || r.host == "$proxy_host" || is_host_like(&r.host)) {
            return Err(format!("发送的 Host 不合法：{}", r.host));
        }
        if r.name.len() > 64 || r.name.chars().any(|c| c.is_control()) {
            return Err("代理名称不合法".into());
        }
        if r.cache_minutes > 525_600 || !(1..=600).contains(&r.connect_timeout) || !(1..=86_400).contains(&r.read_timeout) {
            return Err("代理的缓存或超时参数超出允许范围".into());
        }
        for (a, b) in &r.sub_filters {
            if a.is_empty() || a.len() > 500 || b.len() > 500 || format!("{a}{b}").chars().any(|c| c == '\'' || c == '\\' || c.is_control()) {
                return Err("内容替换规则不能为空，也不能包含单引号、反斜杠或换行".into());
            }
        }
        check_snippet("代理的附加配置", &r.extra)?;
    }

    if !SLOW.iter().any(|(n, _)| *n == cfg.slow_secs) && cfg.slow_secs != 0 {
        return Err("慢请求的时间只能是 1、2、3、5 或 10 秒".into());
    }

    let w = &cfg.waf;
    if w.cc_rate > 100_000 || w.cc_burst > 1_000_000 {
        return Err("访问频率限制超出允许范围".into());
    }
    if w.ip_white.len() + w.ip_black.len() > 5000 {
        return Err("IP 名单最多 5000 条".into());
    }
    for ip in w.ip_white.iter().chain(&w.ip_black) {
        if !is_ip_or_cidr(ip) {
            return Err(format!("不是合法的 IP 或网段：{ip}"));
        }
    }
    if w.ua_black.len() + w.uri_black.len() > 500 {
        return Err("UA 与 URL 规则合计最多 500 条".into());
    }
    for r in &w.ua_black {
        check_regex_fragment("UA 规则", r)?;
    }
    for r in &w.uri_black {
        check_regex_fragment("URL 规则", r)?;
    }
    for d in &w.no_php_dirs {
        let ok = !d.is_empty()
            && d.len() <= 100
            && !d.split('/').any(|s| s == "..")
            && d.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '/' | '_' | '-' | '.'));
        if !ok {
            return Err(format!("目录名不合法：{d}"));
        }
    }
    for e in &w.hotlink_exts {
        if e.is_empty() || e.len() > 10 || !e.chars().all(|c| c.is_ascii_alphanumeric()) {
            return Err(format!("扩展名不合法：{e}"));
        }
    }
    for d in &w.hotlink_allow {
        if d.is_empty() || d.len() > 253 || !d.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '*')) {
            return Err(format!("防盗链允许的域名不合法：{d}"));
        }
    }
    Ok(())
}

// ── Rendering ───────────────────────────────────────────────────────────────

/// Undo everything [`apply_to_text`] did.
pub fn strip(text: &str) -> Result<String, String> {
    let mut out = String::with_capacity(text.len());
    let mut skipping = false;
    for line in text.split_inclusive('\n') {
        let t = line.trim_start();
        if skipping {
            if t.starts_with(END) {
                skipping = false;
            }
            continue;
        }
        if t.starts_with(BEGIN) {
            skipping = true;
            continue;
        }
        if let Some(rest) = line.strip_prefix(OFF) {
            out.push_str(rest.strip_prefix(' ').unwrap_or(rest));
            continue;
        }
        out.push_str(line);
    }
    if skipping {
        return Err("站点配置里的 plus 标记不完整（缺少结束行）".into());
    }
    Ok(out)
}

fn indent(text: &str, out: &mut Vec<String>) {
    for l in text.trim_matches('\n').lines() {
        let l = l.trim_end();
        out.push(if l.is_empty() { String::new() } else { format!("    {l}") });
    }
}

fn quote_list(items: &[String]) -> String {
    items.iter().map(|s| regex_escape_dir(s)).collect::<Vec<_>>().join("|")
}

fn regex_escape_dir(s: &str) -> String {
    s.trim_matches('/').replace('.', "\\.")
}

struct Parts {
    http: Vec<String>,
    head: Vec<String>,
    php: Vec<String>,
    tail: Vec<String>,
}

fn render_waf(domain: &str, w: &Waf, has_limit_req_status: bool, p: &mut Parts) {
    if !w.enabled {
        return;
    }
    let s = slug(domain);
    let geo = |name: &str, items: &[String]| {
        let mut l = format!("geo $dpp_{name}_{s} {{ default 0;");
        for ip in items {
            l.push_str(&format!(" {ip} 1;"));
        }
        l.push_str(" }");
        l
    };
    p.http.push(geo("w", &w.ip_white));
    p.http.push(geo("b", &w.ip_black));
    // Variables without the site in their name are set for all sites, see `waf`.
    p.http.push(format!("map \"$dpp_b_{s}$dpp_gb\" $dpp_ip_{s} {{ default 0; \"~1\" 1; }}"));
    p.http.push(format!("map \"$dpp_w_{s}$dpp_gw$dpp_on\" $dpp_let_{s} {{ default 1; \"001\" 0; }}"));
    let rule_map = |name: &str, var: &str, items: &[String]| {
        let mut l = format!("map \"{var}\" $dpp_{name}_{s} {{ default 0;");
        for r in items {
            l.push_str(&format!(" \"~*(?:{r})\" 1;"));
        }
        l.push_str(" }");
        l
    };
    p.http.push(rule_map("ua", "$http_user_agent", &w.ua_black));
    p.http.push(rule_map("uri", "$request_uri", &w.uri_black));
    p.http.push(format!(
        "log_format dpp_waf_{s} '$time_iso8601\\t$remote_addr\\t$host\\t$request_method\\t$request_uri\\t$status\\t$dpp_reason\\t$http_user_agent\\t{domain}';"
    ));
    p.http.push(format!("map \"$dpp_reason:$status\" $dpp_log_{s} {{ default 0; \"~^[a-z]\" 1; \"~:429$\" 1; }}"));
    if !w.hotlink_exts.is_empty() {
        p.http.push(format!("map \"$uri\" $dpp_hl_{s} {{ default 0; \"~*\\.(?:{})$\" 1; }}", w.hotlink_exts.join("|")));
    }
    if w.cc_rate > 0 {
        p.http.push(format!("map $dpp_let_{s} $dpp_cck_{s} {{ default \"\"; 0 $binary_remote_addr; }}"));
        p.http.push(format!("limit_req_zone $dpp_cck_{s} zone=dpp_cc_{s}:10m rate={}r/s;", w.cc_rate));
    }

    p.head.push("    set $dpp_reason \"\";".into());
    p.head.push("    if ($dpp_gua) { set $dpp_reason $dpp_gua; }".into());
    p.head.push("    if ($dpp_guri) { set $dpp_reason $dpp_guri; }".into());
    p.head.push(format!("    if ($dpp_ua_{s}) {{ set $dpp_reason \"ua\"; }}"));
    p.head.push(format!("    if ($dpp_uri_{s}) {{ set $dpp_reason \"uri\"; }}"));
    if !w.no_region {
        p.head.push("    if ($dpp_region) { set $dpp_reason \"region\"; }".into());
    }
    p.head.push("    if ($dpp_guw) { set $dpp_reason \"\"; }".into());
    p.head.push(format!("    if ($dpp_ip_{s}) {{ set $dpp_reason \"ip\"; }}"));
    if !w.hotlink_exts.is_empty() {
        // Not in a location of its own: that would take these files away from the
        // reverse proxy or the rewrite rules that produce them.
        let mut refs = String::from(if w.hotlink_allow_empty { "none blocked server_names" } else { "server_names" });
        for d in &w.hotlink_allow {
            refs.push(' ');
            refs.push_str(d);
        }
        p.head.push(format!("    valid_referers {refs};"));
        p.head.push(format!("    set $dpp_hot \"$dpp_hl_{s}:$invalid_referer\";"));
        p.head.push("    if ($dpp_hot = \"1:1\") { set $dpp_reason \"hotlink\"; }".into());
    }
    // An address let through, or the firewall switched off as a whole.
    p.head.push(format!("    if ($dpp_let_{s}) {{ set $dpp_reason \"\"; }}"));
    p.head.push("    if ($dpp_reason) { return 403; }".into());
    if w.cc_rate > 0 {
        let burst = if w.cc_burst == 0 { w.cc_rate * 2 } else { w.cc_burst };
        p.head.push(format!("    limit_req zone=dpp_cc_{s} burst={burst} nodelay;"));
        if !has_limit_req_status {
            p.head.push("    limit_req_status 429;".into());
        }
    }
    p.head.push(format!("    access_log /var/log/nginx/dpplus-waf.log dpp_waf_{s} if=$dpp_log_{s};"));
    if !w.no_php_dirs.is_empty() {
        p.head.push(format!(
            "    location ~* ^/(?:{})/.*\\.(?:php\\d?|phtml|pht|phar)(?:/|$) {{ set $dpp_reason \"php-dir\"; return 403; }}",
            quote_list(&w.no_php_dirs)
        ));
    }
}

fn render_slow(domain: &str, secs: u32, p: &mut Parts) {
    let Some((_, re)) = SLOW.iter().find(|(n, _)| *n == secs) else { return };
    let s = slug(domain);
    p.http.push(format!("map $request_time $dpp_slow_{s} {{ default 0; \"~{re}\" 1; }}"));
    p.http.push(format!(
        "log_format dpp_slow_{s} '$time_iso8601\\t$remote_addr\\t$host\\t$request_method\\t$request_uri\\t$status\\t$request_time\\t$upstream_response_time\\t{domain}';"
    ));
    p.head.push(format!("    access_log {SLOW_LOG} dpp_slow_{s} if=$dpp_slow_{s};"));
}

fn render_proxies(domain: &str, cfg: &VhostPlus, p: &mut Parts) {
    let s = slug(domain);
    let active: Vec<&ProxyRule> = cfg.proxies.iter().filter(|r| r.enabled).collect();
    if active.iter().any(|r| r.cache_minutes > 0) {
        // On the server, where it is empty and not sent for anything else: a
        // location with a header of its own loses the site's security headers.
        p.head.push(format!("    {CACHE_STATUS}"));
        p.http.push(format!(
            "proxy_cache_path {}/cache/px_{s} levels=1:2 keys_zone=dpp_px_{s}:10m max_size=1g inactive=7d use_temp_path=off;",
            super::VAR
        ));
        p.http.push(super::login_map(&format!("dpp_login_{s}")));
    }
    for (i, r) in active.into_iter().enumerate() {
        let Ok((scheme, authority, rest)) = split_target(&r.target) else { continue };
        let path = r.path.split_whitespace().collect::<Vec<_>>().join(" ");
        let mut host = if r.host.is_empty() { "$host" } else { r.host.as_str() };
        // A name is replaced by its addresses, see `names`.
        let to = super::names::sockets(authority, if scheme == "https" { 443 } else { 80 });
        let named = to != [authority];
        if named {
            let servers: Vec<String> = to.iter().map(|a| format!("server {a};")).collect();
            p.http.push(format!("upstream dpp_up_{s}_{i} {{ {} }} # {authority}", servers.join(" ")));
            if host == "$proxy_host" {
                host = authority;
            }
        }
        if !r.name.is_empty() {
            p.head.push(format!("    # {}", r.name.replace(['\n', '\r'], " ")));
        }
        p.head.push(format!("    location {path} {{"));
        if named {
            p.head.push(format!("        proxy_pass {scheme}://dpp_up_{s}_{i}{rest};"));
            // What nginx does by itself when the target's name is in `proxy_pass`.
            if !r.extra.contains("proxy_redirect") {
                let loc = path.split(' ').next_back().unwrap_or("/");
                p.head.push(if rest.is_empty() { format!("        proxy_redirect {scheme}://{authority}/ /;") } else { format!("        proxy_redirect {} {loc};", r.target) });
            }
        } else {
            p.head.push(format!("        proxy_pass {};", r.target));
        }
        p.head.push("        proxy_http_version 1.1;".into());
        p.head.push(format!("        proxy_set_header Host {host};"));
        p.head.push("        proxy_set_header X-Real-IP $remote_addr;".into());
        p.head.push("        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;".into());
        p.head.push("        proxy_set_header X-Forwarded-Proto $scheme;".into());
        if r.websocket {
            p.head.push("        proxy_set_header Upgrade $http_upgrade;".into());
            p.head.push("        proxy_set_header Connection $http_connection;".into());
        } else {
            p.head.push("        proxy_set_header Connection \"\";".into());
        }
        if scheme == "https" && r.sni {
            let name = authority.rsplit_once(':').map(|(h, _)| h).unwrap_or(authority);
            p.head.push("        proxy_ssl_server_name on;".into());
            p.head.push(format!("        proxy_ssl_name {};", if is_host_like(&r.host) { r.host.as_str() } else { name }));
        }
        p.head.push(format!("        proxy_connect_timeout {}s;", r.connect_timeout));
        p.head.push(format!("        proxy_read_timeout {}s;", r.read_timeout));
        p.head.push(format!("        proxy_send_timeout {}s;", r.read_timeout));
        if r.cache_minutes > 0 {
            p.head.push(format!("        proxy_cache dpp_px_{s};"));
            p.head.push("        proxy_cache_key $scheme$host$request_uri;".into());
            p.head.push(format!("        proxy_cache_valid 200 301 302 {}m;", r.cache_minutes));
            p.head.push("        proxy_cache_use_stale error timeout updating http_500 http_502 http_503 http_504;".into());
            p.head.push("        proxy_cache_lock on;".into());
            p.head.push(format!("        proxy_cache_bypass $http_authorization $dpp_login_{s};"));
            p.head.push(format!("        proxy_no_cache $http_authorization $dpp_login_{s};"));
            if r.extra.contains("add_header") {
                p.head.push(format!("        {CACHE_STATUS}"));
            }
        }
        if !r.sub_filters.is_empty() {
            p.head.push("        proxy_set_header Accept-Encoding \"\";".into());
            p.head.push("        sub_filter_once off;".into());
            for (a, b) in &r.sub_filters {
                p.head.push(format!("        sub_filter '{a}' '{b}';"));
            }
        }
        for l in r.extra.trim_matches('\n').lines() {
            if !l.trim().is_empty() {
                p.head.push(format!("        {}", l.trim_end()));
            }
        }
        p.head.push("    }".into());
    }
}

fn render_php(cfg: &VhostPlus, socket: &str, p: &mut Parts) {
    if cfg.pathinfo {
        p.php.push("    location ~ [^/]\\.php(/|$) {".into());
        p.php.push("        fastcgi_split_path_info ^(.+?\\.php)(/.*)$;".into());
        p.php.push("        set $dpp_path_info $fastcgi_path_info;".into());
        p.php.push("        try_files $fastcgi_script_name =404;".into());
    } else {
        p.php.push("    location ~ \\.php$ {".into());
        p.php.push("        try_files $uri =404;".into());
    }
    p.php.push(format!("        fastcgi_pass {socket};"));
    p.php.push("        fastcgi_index index.php;".into());
    p.php.push("        include fastcgi_params;".into());
    p.php.push("        fastcgi_param SCRIPT_FILENAME $document_root$fastcgi_script_name;".into());
    if cfg.pathinfo {
        p.php.push("        fastcgi_param PATH_INFO $dpp_path_info;".into());
    }
    p.php.push("        fastcgi_buffers 16 16k;".into());
    p.php.push("        fastcgi_buffer_size 32k;".into());
    p.php.push("        fastcgi_hide_header X-Powered-By;".into());
    p.php.push(format!("        fastcgi_read_timeout {}s;", cfg.php.max_execution_time.max(60)));
    p.php.push("    }".into());
}

fn region(tag: &str, lines: &[String], pad: &str) -> String {
    let mut s = format!("{pad}{BEGIN} {tag} (由 DockPanel Plus 管理，请在面板中修改)\n");
    for l in lines {
        s.push_str(l);
        s.push('\n');
    }
    s.push_str(&format!("{pad}{END}\n"));
    s
}

/// What the upstream template says about the site, read from undecorated text.
#[derive(Serialize, Default, Debug)]
pub struct TemplateFacts {
    pub ssl: bool,
    pub root: String,
    pub index: String,
    pub php_socket: Option<String>,
    pub locations: Vec<String>,
}

fn pick_main(nodes: &[ngx::Node], domain: &str) -> Option<usize> {
    let servers: Vec<usize> = ngx::children(nodes, None)
        .into_iter()
        .filter(|&i| nodes[i].kind == Kind::Block && nodes[i].name() == "server")
        .collect();
    let log = format!("/var/log/nginx/{domain}.access.log");
    let has = |i: usize, f: &dyn Fn(&ngx::Node) -> bool| ngx::children(nodes, Some(i)).iter().any(|&c| f(&nodes[c]));
    servers
        .iter()
        .copied()
        .find(|&i| has(i, &|n| n.name() == "access_log" && n.arg(0) == log))
        .or_else(|| servers.iter().copied().find(|&i| has(i, &|n| n.name() == "listen" && n.words.iter().any(|w| w == "ssl"))))
        .or_else(|| servers.last().copied())
}

pub fn template_facts(domain: &str, base: &str) -> TemplateFacts {
    let mut f = TemplateFacts::default();
    let Ok(nodes) = ngx::scan(base) else { return f };
    let Some(main) = pick_main(&nodes, domain) else { return f };
    for k in ngx::children(&nodes, Some(main)) {
        let n = &nodes[k];
        match (n.kind, n.name()) {
            (Kind::Stmt, "listen") if n.words.iter().any(|w| w == "ssl") => f.ssl = true,
            (Kind::Stmt, "root") => f.root = n.arg(0).to_string(),
            (Kind::Stmt, "index") => f.index = n.words[1..].join(" "),
            (Kind::Block, "location") => {
                f.locations.push(n.words[1..].join(" "));
                for c in ngx::children(&nodes, Some(k)) {
                    if nodes[c].name() == "fastcgi_pass" {
                        f.php_socket = Some(nodes[c].arg(0).to_string());
                    }
                }
            }
            _ => {}
        }
    }
    f
}

/// An nginx size in whole megabytes; `None` for 0, which means no limit.
fn body_mb(v: &str) -> Option<u64> {
    let v = v.to_ascii_lowercase();
    let n: u64 = v.trim_end_matches(['k', 'm', 'g']).parse().ok()?;
    let bytes = n.checked_mul(match v.as_bytes().last()? { b'k' => 1 << 10, b'm' => 1 << 20, b'g' => 1 << 30, _ => 1 })?;
    (n > 0).then_some(bytes >> 20)
}

/// Put the plus settings into a vhost. `text` may already be decorated.
pub fn apply_to_text(domain: &str, text: &str, cfg: &VhostPlus) -> Result<String, String> {
    let base = strip(text)?;
    if cfg.is_noop() {
        return Ok(base);
    }
    let nodes = ngx::scan(&base).map_err(|e| format!("站点配置无法解析：{e}"))?;
    let main = pick_main(&nodes, domain).ok_or_else(|| "站点配置里没有 server 块".to_string())?;

    // Locations the plus settings define themselves win over the template's.
    let mut user_keys: HashSet<(String, String)> = HashSet::new();
    for snippet in [&cfg.rewrite, &cfg.server_tail] {
        let sn = ngx::scan(snippet).map_err(|e| format!("自定义规则无法解析：{e}"))?;
        for i in ngx::children(&sn, None) {
            if let Some(k) = ngx::location_key(&sn[i].words) {
                user_keys.insert(k);
            }
        }
    }
    for r in cfg.proxies.iter().filter(|r| r.enabled) {
        let words: Vec<String> = std::iter::once("location".to_string())
            .chain(r.path.split_whitespace().map(str::to_string))
            .collect();
        if let Some(k) = ngx::location_key(&words) {
            user_keys.insert(k);
        }
    }

    let php_override = cfg.pathinfo || !cfg.php_version.is_empty();
    let want_index = if !cfg.index.is_empty() {
        Some(cfg.index.clone())
    } else if !cfg.php_version.is_empty() {
        Some("index.php index.html index.htm".to_string())
    } else {
        None
    };

    let mut off: Vec<(usize, usize)> = Vec::new();
    let mut acme: Option<String> = None;
    let mut tpl_php: Option<(String, usize)> = None;
    let mut has_limit_req_status = false;
    let mut raise_body = false;
    let mut first_location: Option<usize> = None;
    let mut tpl_index_has_php = false;
    let mut tpl_index_range: Option<(usize, usize)> = None;

    for k in ngx::children(&nodes, Some(main)) {
        let n = &nodes[k];
        let range = (ngx::line_start(&base, n.start), ngx::line_end(&base, n.end));
        match (n.kind, n.name()) {
            (Kind::Block, "location") => {
                first_location.get_or_insert(range.0);
                let key = ngx::location_key(&n.words);
                let is_php = key.as_ref().is_some_and(|(m, p)| m == "~" && p == "\\.php$");
                if is_php {
                    let socket = ngx::children(&nodes, Some(k))
                        .into_iter()
                        .find(|&c| nodes[c].name() == "fastcgi_pass")
                        .map(|c| nodes[c].arg(0).to_string());
                    if let Some(s) = socket {
                        tpl_php = Some((s, range.1));
                    }
                    if php_override || key.as_ref().is_some_and(|k| user_keys.contains(k)) {
                        off.push(range);
                    }
                    continue;
                }
                if key.as_ref().is_some_and(|(m, p)| m.is_empty() && p == "/.well-known/acme-challenge/") {
                    acme = Some(base[n.start..=n.end].replacen("location /.well-known", "location ^~ /.well-known", 1));
                    off.push(range);
                    continue;
                }
                if key.is_some_and(|k| user_keys.contains(&k)) {
                    off.push(range);
                }
            }
            (Kind::Stmt, "root") if !cfg.root.is_empty() => off.push(range),
            (Kind::Stmt, "index") => {
                tpl_index_has_php = n.words.iter().any(|w| w == "index.php");
                tpl_index_range = Some(range);
            }
            // What PHP is set to take must get past nginx first.
            (Kind::Stmt, "client_max_body_size") if !cfg.php_version.is_empty() && body_mb(n.arg(0)).is_some_and(|mb| mb < cfg.php.upload_max_mb as u64) => {
                off.push(range);
                raise_body = true;
            }
            (Kind::Stmt, "limit_req_status") => has_limit_req_status = true,
            _ => {}
        }
    }
    // Only replace the template's `index` when it would otherwise hide index.php.
    let want_index = match (&want_index, cfg.index.is_empty(), tpl_index_has_php) {
        (Some(_), true, true) => None,
        _ => want_index,
    };
    if want_index.is_some() {
        if let Some(r) = tpl_index_range {
            off.push(r);
        }
    }

    let mut parts = Parts { http: Vec::new(), head: Vec::new(), php: Vec::new(), tail: Vec::new() };
    if !cfg.root.is_empty() {
        parts.head.push(format!("    root {};", cfg.root));
    }
    if raise_body {
        parts.head.push(format!("    client_max_body_size {}m;", cfg.php.upload_max_mb));
    }
    if let Some(ix) = &want_index {
        parts.head.push(format!("    index {ix};"));
    }
    if let Some(a) = &acme {
        indent(a, &mut parts.head);
    }
    render_waf(domain, &cfg.waf, has_limit_req_status, &mut parts);
    render_slow(domain, cfg.slow_secs, &mut parts);
    if cfg.uploads_no_php {
        parts.head.push(format!("    {UPLOADS_RULE}"));
    }
    if !cfg.rewrite.trim().is_empty() {
        indent(&cfg.rewrite, &mut parts.head);
    }
    render_proxies(domain, cfg, &mut parts);
    if php_override {
        let socket = if cfg.php_version.is_empty() {
            tpl_php
                .as_ref()
                .map(|(s, _)| s.clone())
                .ok_or_else(|| "此站点没有启用 PHP，无法开启 PATH_INFO；请先选择 PHP 版本".to_string())?
        } else {
            super::php::socket_uri(&cfg.php_version, domain)
        };
        render_php(cfg, &socket, &mut parts);
    }
    if !cfg.http_snippet.trim().is_empty() {
        for l in cfg.http_snippet.trim_matches('\n').lines() {
            parts.http.push(l.trim_end().to_string());
        }
    }
    if !cfg.server_tail.trim().is_empty() {
        indent(&cfg.server_tail, &mut parts.tail);
    }

    let close_line = ngx::line_start(&base, nodes[main].end);
    let head_pos = first_location.unwrap_or(close_line);
    let php_pos = tpl_php.as_ref().map(|(_, end)| *end).unwrap_or(close_line);
    let mut inserts: Vec<(usize, String)> = Vec::new();
    if !parts.http.is_empty() {
        inserts.push((0, region("http", &parts.http, "")));
    }
    if !parts.head.is_empty() {
        inserts.push((head_pos, region("server", &parts.head, "    ")));
    }
    if !parts.php.is_empty() {
        inserts.push((php_pos, region("php", &parts.php, "    ")));
    }
    if !parts.tail.is_empty() {
        inserts.push((close_line, region("tail", &parts.tail, "    ")));
    }

    let mut out = String::with_capacity(base.len() + 4096);
    let mut pos = 0usize;
    for line in base.split_inclusive('\n') {
        for (at, body) in &inserts {
            if *at == pos {
                out.push_str(body);
            }
        }
        if off.iter().any(|(s, e)| pos >= *s && pos < *e) {
            out.push_str(OFF);
            out.push(' ');
        }
        out.push_str(line);
        pos += line.len();
    }
    if !out.ends_with('\n') {
        out.push('\n');
    }
    Ok(out)
}

/// Called by upstream's renderer: the freshly rendered vhost, with this site's
/// plus settings put back in. Never fails: a site with broken plus settings
/// must still be renderable, and `nginx -t` in the caller has the last word.
pub fn decorate(domain: &str, rendered: String) -> String {
    let Some(cfg) = load(domain) else { return rendered };
    if cfg.is_noop() {
        return rendered;
    }
    prepare_dirs(&cfg);
    match apply_to_text(domain, &rendered, &cfg) {
        Ok(t) => t,
        Err(e) => {
            tracing::error!("plus: could not re-apply the plus settings of {domain}: {e}");
            rendered
        }
    }
}

fn prepare_dirs(cfg: &VhostPlus) {
    if cfg.waf.enabled {
        super::waf::ensure();
    }
    if cfg.proxies.iter().any(|p| p.enabled && p.cache_minutes > 0) {
        let _ = std::fs::create_dir_all(format!("{}/cache", super::VAR));
    }
}

fn brief(stderr: &str) -> String {
    let lines: Vec<&str> = stderr
        .lines()
        .filter(|l| l.contains("[emerg]") || l.contains("[alert]") || l.contains("[crit]"))
        .collect();
    let text = if lines.is_empty() { stderr.trim().to_string() } else { lines.join("\n") };
    text.chars().take(2000).collect()
}

/// Rewrite the vhost on disk with `cfg`, keeping it only if nginx accepts it.
pub async fn apply(domain: &str, cfg: &VhostPlus) -> Result<(), String> {
    let _guard = crate::site_lock::lock_site(domain).await;
    let target = upstream::vhost_target(domain);
    if !target.is_live() {
        return Err("站点当前处于停用状态，请先启用站点再修改这些设置".into());
    }
    let path = target.path().to_string();
    let prev = std::fs::read_to_string(&path).map_err(|e| format!("读取站点配置失败：{e}"))?;
    prepare_dirs(cfg);
    let next = apply_to_text(domain, &prev, cfg)?;
    if next == prev {
        return Ok(());
    }
    super::write_atomic(&path, next.as_bytes(), 0o644)?;
    let undo = |why: String| {
        upstream::restore_or_remove(&path, Some(&prev));
        why
    };
    match upstream::test_config().await {
        Ok(o) if o.success => {}
        Ok(o) => return Err(undo(format!("nginx 配置检查未通过，已恢复原配置：\n{}", brief(&o.stderr)))),
        Err(e) => return Err(undo(format!("无法运行 nginx -t，已恢复原配置：{e}"))),
    }
    if let Err(e) = upstream::reload().await {
        let msg = undo(format!("nginx 重载失败，已恢复原配置：{e}"));
        let _ = upstream::reload().await;
        return Err(msg);
    }
    super::caches::sweep_soon();
    Ok(())
}

/// Held from putting settings in place until they are saved, so that nothing in
/// between renders the previous ones again.
static CHANGING: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

fn configured() -> Vec<String> {
    std::fs::read_dir(cfg_dir())
        .map(|rd| rd.flatten().filter_map(|e| e.file_name().to_string_lossy().strip_suffix(".json").map(str::to_string)).filter(|d| is_valid_domain(d)).collect())
        .unwrap_or_default()
}

/// Render the live vhosts whose settings are among `which` again. Returns what
/// went wrong.
async fn again(which: impl Fn(&VhostPlus) -> bool) -> Vec<String> {
    let mut wrong = Vec::new();
    for domain in configured() {
        let _changing = CHANGING.lock().await;
        let Some(cfg) = load(&domain).filter(&which) else { continue };
        if upstream::vhost_target(&domain).is_live() {
            if let Err(e) = apply(&domain, &cfg).await {
                wrong.push(format!("{domain}: {e}"));
            }
        }
    }
    wrong
}

/// Bring every vhost, and the PHP pool it needs, up to what this version renders.
pub async fn refresh() {
    for domain in configured() {
        let _changing = CHANGING.lock().await;
        let Some(cfg) = load(&domain) else { continue };
        if let Err(e) = bring_up(&domain, &cfg).await {
            tracing::warn!("plus: could not refresh the vhost of {domain}: {e}");
        }
    }
}

async fn bring_up(domain: &str, cfg: &VhostPlus) -> Result<(), String> {
    let php = !cfg.php_version.is_empty();
    if php {
        // First: a vhost must not point at a socket nobody listens on.
        super::php::settle(&cfg.php_version, domain, &cfg.php).await?;
    }
    if upstream::vhost_target(domain).is_live() {
        apply(domain, cfg).await?;
    } else if slug(domain) != old_slug(domain) {
        // A site switched off comes back with the file it was put away with.
        let _guard = crate::site_lock::lock_site(domain).await;
        let target = upstream::vhost_target(domain);
        let prev = std::fs::read_to_string(target.path()).map_err(|e| format!("读取站点配置失败：{e}"))?;
        let next = apply_to_text(domain, &prev, cfg)?;
        if !target.is_live() && next != prev {
            super::write_atomic(target.path(), next.as_bytes(), 0o644)?;
        }
    }
    if php {
        super::php::drop_old_pool(&cfg.php_version, domain).await;
    }
    Ok(())
}

fn names_in(cfg: &VhostPlus) -> impl Iterator<Item = String> + '_ {
    cfg.proxies.iter().filter(|p| p.enabled).filter_map(|p| super::names::host_of(split_target(&p.target).ok()?.1))
}

/// Host names the reverse proxies pass requests to.
pub fn names() -> std::collections::BTreeSet<String> {
    configured().iter().filter_map(|d| load(d)).flat_map(|c| names_in(&c).collect::<Vec<_>>()).collect()
}

/// Put the current addresses of those names into the vhosts.
pub async fn follow() -> Vec<String> {
    again(|c| names_in(c).next().is_some()).await
}

/// Whether nginx refuses PHP under wp-content/uploads on this site, by the rule
/// of its own or by the firewall's list of directories.
pub fn uploads_locked(domain: &str) -> bool {
    let Ok(text) = std::fs::read_to_string(upstream::vhost_target(domain).path()) else { return false };
    if text.contains(UPLOADS_RULE) {
        return true;
    }
    let covers = |d: &String| matches!(d.trim_matches('/'), "wp-content" | "wp-content/uploads");
    load(domain).is_some_and(|c| c.waf.enabled && c.waf.no_php_dirs.iter().any(covers)) && text.contains("set $dpp_reason \"php-dir\"")
}

/// Turn that rule on, leaving every other setting of the site as it is.
pub async fn lock_uploads(domain: &str) -> Result<(), String> {
    change(domain, |c| c.uploads_no_php = true).await
}

/// Change some settings of a site and leave the others as they are.
pub async fn change(domain: &str, f: impl FnOnce(&mut VhostPlus)) -> Result<(), String> {
    let _changing = CHANGING.lock().await;
    let mut cfg = match load(domain) {
        Some(c) => c,
        None if std::path::Path::new(&cfg_path(domain)).exists() => return Err("站点的 Plus 设置文件损坏，没有做任何改动".into()),
        None => VhostPlus::default(),
    };
    f(&mut cfg);
    validate(domain, &cfg)?;
    super::names::learn(names_in(&cfg).collect()).await;
    apply(domain, &cfg).await?;
    save(domain, &cfg)
}

// ── Lifecycle hooks called from upstream code ───────────────────────────────

pub fn on_site_removed(domain: &str) {
    if !is_valid_domain(domain) {
        return;
    }
    if let Some(cfg) = load(domain) {
        if !cfg.php_version.is_empty() {
            super::php::forget_pool(&cfg.php_version, domain);
        }
    }
    let _ = std::fs::remove_file(cfg_path(domain));
    super::monitor::forget(domain);
    super::caches::sweep_soon();
}

/// Upstream's rename rewrites the old name into the new one across the vhost,
/// so the stored settings get the same treatment, and the vhost is then
/// regenerated from them: marker contents derived from the name (firewall
/// zones, the legacy PHP socket) would otherwise keep pointing at the old site.
pub fn on_site_renamed(old: &str, new: &str) {
    if !is_valid_domain(old) || !is_valid_domain(new) {
        return;
    }
    super::monitor::rename(old, new);
    let Ok(raw) = std::fs::read_to_string(cfg_path(old)) else { return };
    let Ok(cfg) = serde_json::from_str::<VhostPlus>(&raw.replace(old, new)) else {
        tracing::warn!("plus: the plus settings of {old} could not follow it to {new}");
        return;
    };
    if let Err(e) = save(new, &cfg) {
        tracing::warn!("plus: could not carry the plus settings from {old} to {new}: {e}");
        return;
    }
    let _ = std::fs::remove_file(cfg_path(old));
    let (old, new) = (old.to_string(), new.to_string());
    // Spawned, not awaited: the rename still holds both site locks.
    tokio::spawn(async move {
        if !cfg.php_version.is_empty() {
            super::php::remove_pool(&cfg.php_version, &old).await;
            if let Err(e) = super::php::ensure_pool(&cfg.php_version, &new, &cfg.php).await {
                tracing::error!("plus: PHP {} pool for {new} was not created after the rename: {e}", cfg.php_version);
            }
        }
        if let Err(e) = apply(&new, &cfg).await {
            tracing::error!("plus: could not re-apply the plus settings of {new} after the rename: {e}");
        }
    });
}

// ── HTTP API ────────────────────────────────────────────────────────────────

fn read_live(domain: &str) -> Result<(String, bool), ApiErr> {
    let target = upstream::vhost_target(domain);
    let text = std::fs::read_to_string(target.path())
        .map_err(|_| err(StatusCode::NOT_FOUND, "此服务器上没有这个站点的配置"))?;
    Ok((text, target.is_live()))
}

async fn get_vhost(Path(domain): Path<String>) -> Result<Json<serde_json::Value>, ApiErr> {
    if !is_valid_domain(&domain) {
        return Err(err(StatusCode::BAD_REQUEST, "域名不合法"));
    }
    let (text, live) = read_live(&domain)?;
    let stored = load(&domain);
    let base = strip(&text).unwrap_or_else(|_| text.clone());
    Ok(Json(serde_json::json!({
        "domain": domain,
        "exists": stored.is_some(),
        "config": stored.unwrap_or_default(),
        "live": live,
        "template": template_facts(&domain, &base),
        "conf": text,
    })))
}

async fn put_vhost(
    Path(domain): Path<String>,
    Json(cfg): Json<VhostPlus>,
) -> Result<Json<serde_json::Value>, ApiErr> {
    if !is_valid_domain(&domain) {
        return Err(err(StatusCode::BAD_REQUEST, "域名不合法"));
    }
    validate(&domain, &cfg).map_err(|e| err(StatusCode::BAD_REQUEST, &e))?;
    read_live(&domain)?;
    let old = load(&domain).unwrap_or_default();

    if !cfg.php_version.is_empty() {
        if let Err(e) = super::php::ensure_pool(&cfg.php_version, &domain, &cfg.php).await {
            // The pool file is written before the container is started. Left behind,
            // it would list this site as a user of a PHP it does not run on.
            if old.php_version != cfg.php_version {
                super::php::remove_pool(&cfg.php_version, &domain).await;
            }
            // Not a 5xx: the panel replaces the text of those with a reference
            // number, and the reason (an image that cannot be fetched, a site
            // directory owned by root) is what the person needs to act on.
            return Err(err(StatusCode::UNPROCESSABLE_ENTITY, &e));
        }
    }
    super::names::learn(names_in(&cfg).collect()).await;
    let _changing = CHANGING.lock().await;
    if let Err(e) = apply(&domain, &cfg).await {
        // Leave the pools as they were before this request.
        if !cfg.php_version.is_empty() {
            if old.php_version == cfg.php_version {
                let _ = super::php::ensure_pool(&old.php_version, &domain, &old.php).await;
            } else {
                super::php::remove_pool(&cfg.php_version, &domain).await;
            }
        }
        return Err(err(StatusCode::UNPROCESSABLE_ENTITY, &e));
    }
    if !old.php_version.is_empty() && old.php_version != cfg.php_version {
        super::php::remove_pool(&old.php_version, &domain).await;
    }
    save(&domain, &cfg).map_err(|e| err(StatusCode::UNPROCESSABLE_ENTITY, &format!("保存设置失败：{e}")))?;
    Ok(Json(serde_json::json!({ "ok": true, "config": cfg })))
}

async fn preview_vhost(
    Path(domain): Path<String>,
    Json(cfg): Json<VhostPlus>,
) -> Result<Json<serde_json::Value>, ApiErr> {
    if !is_valid_domain(&domain) {
        return Err(err(StatusCode::BAD_REQUEST, "域名不合法"));
    }
    validate(&domain, &cfg).map_err(|e| err(StatusCode::BAD_REQUEST, &e))?;
    let (text, _) = read_live(&domain)?;
    let next = apply_to_text(&domain, &text, &cfg).map_err(|e| err(StatusCode::UNPROCESSABLE_ENTITY, &e))?;
    Ok(Json(serde_json::json!({ "conf": next })))
}

async fn list_vhosts() -> Json<serde_json::Value> {
    let mut out = Vec::new();
    if let Ok(rd) = std::fs::read_dir(cfg_dir()) {
        for e in rd.flatten() {
            let name = e.file_name().to_string_lossy().to_string();
            let Some(domain) = name.strip_suffix(".json") else { continue };
            if let Some(c) = load(domain) {
                out.push(serde_json::json!({
                    "domain": domain,
                    "php_version": c.php_version,
                    "pathinfo": c.pathinfo,
                    "rewrite": !c.rewrite.trim().is_empty(),
                    "rewrite_preset": c.rewrite_preset,
                    "proxies": c.proxies.iter().filter(|p| p.enabled).count(),
                    "waf": c.waf.enabled,
                }));
            }
        }
    }
    Json(serde_json::json!({ "sites": out }))
}

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/plus/vhost", get(list_vhosts))
        .route("/plus/vhost/{domain}", get(get_vhost).put(put_vhost))
        .route("/plus/vhost/{domain}/preview", post(preview_vhost))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names_that_differ_only_in_a_hyphen_stay_apart() {
        // What was fine before keeps its name, and so its pool and cache.
        assert_eq!(slug("Shop.example.com"), "shop_example_com");
        assert_ne!(slug("dev-api.example.com"), slug("dev.api.example.com"));
        assert_ne!(slug("a-b.c-d.example.com"), slug("a-b-c.d.example.com"));
        assert_eq!(slug("Dev-API.example.com"), slug("dev-api.example.com"));
        // Longer variables than 46 characters and nginx does not start.
        for d in ["xn--fiqs8s.xn--fiqs8s.example.com", "a.very.long.name.of.a.site.somewhere.example.com", "dev-api.example.com"] {
            let s = slug(d);
            assert!("dpp_login_".len() + s.len() <= 46 && s.chars().all(|c| c.is_ascii_alphanumeric() || c == '_'), "{s}");
        }
    }
    use crate::routes::nginx::SiteConfig;
    use crate::services::nginx::{init_templates, render_site_config_with};

    fn site(runtime: &str, ssl: bool, preset: Option<&str>) -> String {
        let cfg: SiteConfig = serde_json::from_value(serde_json::json!({
            "runtime": runtime,
            "ssl": ssl,
            "ssl_cert": if ssl { Some("/etc/dockpanel/ssl/a.example.com/fullchain.pem") } else { None },
            "ssl_key": if ssl { Some("/etc/dockpanel/ssl/a.example.com/privkey.pem") } else { None },
            "php_socket": if runtime == "php" { Some("unix:/run/php/php8.3-fpm-a.sock") } else { None },
            "php_preset": preset,
            "proxy_port": if runtime == "proxy" { Some(3000) } else { None },
        }))
        .expect("site config");
        // `decorate` reads settings from disk; none exist for this name, so this
        // is exactly what upstream renders.
        render_site_config_with(&init_templates(), "a.example.com", &cfg, &[]).expect("render")
    }

    fn all_sites() -> Vec<(String, String)> {
        let mut v = Vec::new();
        for ssl in [false, true] {
            v.push((format!("static ssl={ssl}"), site("static", ssl, None)));
            v.push((format!("proxy ssl={ssl}"), site("proxy", ssl, None)));
            for p in ["generic", "laravel", "wordpress", "drupal", "joomla", "symfony", "codeigniter", "magento"] {
                v.push((format!("php/{p} ssl={ssl}"), site("php", ssl, Some(p))));
            }
        }
        v
    }

    fn thinkphp() -> VhostPlus {
        VhostPlus {
            rewrite: "location / {\n    if (!-e $request_filename) {\n        rewrite ^(.*)$ /index.php?s=$1 last;\n        break;\n    }\n}\n".into(),
            pathinfo: true,
            ..Default::default()
        }
    }

    #[test]
    fn nginx_takes_uploads_as_large_as_php_is_set_to() {
        let with = |mb: u32| VhostPlus { php_version: "7.4".into(), php: PhpOpts { upload_max_mb: mb, ..Default::default() }, ..Default::default() };
        let live = |t: &str| t.lines().filter(|l| l.trim_start().starts_with("client_max_body_size")).map(|l| l.trim().to_string()).collect::<Vec<_>>();
        for ssl in [false, true] {
            let base = site("php", ssl, None);
            let own = live(&base);
            let up = apply_to_text("a.example.com", &base, &with(200)).unwrap();
            assert_eq!(live(&up), ["client_max_body_size 200m;"]);
            assert_eq!(strip(&up).unwrap(), base);
            assert_eq!(live(&apply_to_text("a.example.com", &base, &with(10)).unwrap()), own, "never lowered");
        }
        assert_eq!((body_mb("64m"), body_mb("1g"), body_mb("512k"), body_mb("0")), (Some(64), Some(1024), Some(0), None));
    }

    #[test]
    fn strip_gives_back_exactly_what_upstream_rendered() {
        let mut full = thinkphp();
        full.http_snippet = "map $http_x_a $x_b { default 0; }".into();
        full.server_tail = "location = /ping { return 200 'ok'; }".into();
        full.waf = Waf {
            enabled: true,
            cc_rate: 20,
            ip_black: vec!["203.0.113.0/24".into()],
            ip_white: vec!["198.51.100.7".into()],
            ua_black: vec!["sqlmap|nikto".into()],
            uri_black: vec!["\\.(?:sql|bak)$".into()],
            no_php_dirs: vec!["uploads".into(), "static/img".into()],
            hotlink_exts: vec!["jpg".into(), "png".into()],
            hotlink_allow: vec!["*.example.com".into()],
            hotlink_allow_empty: true,
            ..Default::default()
        };
        full.uploads_no_php = true;
        full.proxies = vec![ProxyRule { path: "/api/".into(), target: "https://backend.example.net:8443".into(), cache_minutes: 5, ..Default::default() }];
        for (name, text) in all_sites() {
            let php = name.starts_with("php");
            let cfg = if php { full.clone() } else { VhostPlus { pathinfo: false, ..full.clone() } };
            validate("a.example.com", &cfg).unwrap_or_else(|e| panic!("{name}: {e}"));
            let once = apply_to_text("a.example.com", &text, &cfg).unwrap_or_else(|e| panic!("{name}: {e}"));
            assert_ne!(once, text, "{name}: nothing was applied");
            assert_eq!(strip(&once).unwrap(), text, "{name}: strip is not the inverse");
            let twice = apply_to_text("a.example.com", &once, &cfg).unwrap();
            assert_eq!(twice, once, "{name}: applying twice changed the result");
            ngx::scan(&once).unwrap_or_else(|e| panic!("{name}: result is unbalanced: {e}"));
            // Upstream appends includes before the last brace; that must stay the
            // serving block's own brace.
            assert_eq!(once.trim_end().chars().last(), Some('}'), "{name}");
        }
    }

    #[test]
    fn hotlinks_and_caching_leave_files_and_headers_to_whoever_serves_them() {
        let waf = Waf { enabled: true, hotlink_exts: vec!["jpg".into()], hotlink_allow: vec!["*.b.test".into()], ..Default::default() };
        let proxies = vec![ProxyRule { target: "http://127.0.0.1:3000".into(), cache_minutes: 5, ..Default::default() }];
        let out = apply_to_text("a.example.com", &site("php", false, None), &VhostPlus { waf, proxies: proxies.clone(), ..Default::default() }).unwrap();
        assert!(!out.contains("location ~* \\.(?:jpg)$") && out.contains("    valid_referers server_names *.b.test;\n"), "{out}");
        assert!(out.find("$dpp_hot = ").unwrap() < out.find("if ($dpp_reason)").unwrap());
        assert_eq!(out.matches(CACHE_STATUS).count(), 1);
        assert!(out.contains(&format!("\n    {CACHE_STATUS}")));
        let own = vec![ProxyRule { extra: "add_header X-Mine 1;".into(), ..proxies[0].clone() }];
        assert_eq!(apply_to_text("a.example.com", &site("php", false, None), &VhostPlus { proxies: own, ..Default::default() }).unwrap().matches(CACHE_STATUS).count(), 2);
    }

    #[test]
    fn a_user_location_replaces_the_templates_one() {
        for (name, text) in all_sites().into_iter().filter(|(n, _)| n.starts_with("php")) {
            let out = apply_to_text("a.example.com", &text, &thinkphp()).unwrap();
            let live: Vec<&str> = out.lines().filter(|l| !l.starts_with(OFF)).collect();
            let roots = live.iter().filter(|l| l.trim_start().starts_with("location / {")).count();
            // HTTPS vhosts keep the redirect block's own `location /`.
            let expected = if name.ends_with("ssl=true") { 2 } else { 1 };
            assert_eq!(roots, expected, "{name}: duplicate or missing `location /`");
            assert_eq!(live.iter().filter(|l| l.contains("location ~ \\.php$")).count(), 0, "{name}: template PHP block still live");
            assert_eq!(live.iter().filter(|l| l.contains("location ~ [^/]\\.php(/|$)")).count(), 1, "{name}");
            assert!(out.contains("fastcgi_pass unix:/run/php/php8.3-fpm-a.sock;"), "{name}: socket not carried over");
            assert!(out.contains("fastcgi_param PATH_INFO $dpp_path_info;"), "{name}");
        }
    }

    #[test]
    fn the_php_block_stays_where_the_templates_was() {
        // Presets deny PHP in some paths with regex locations placed BEFORE the
        // PHP handler. The replacement must not jump ahead of them.
        let text = site("php", false, Some("drupal"));
        let out = apply_to_text("a.example.com", &text, &VhostPlus { pathinfo: true, ..Default::default() }).unwrap();
        let deny = out.find("location ~ ^/sites/.*/files/.*\\.php$").expect("drupal deny");
        let php = out.find("location ~ [^/]\\.php(/|$)").expect("plus php");
        assert!(deny < php, "the PHP handler moved ahead of the preset's deny rule");
    }

    #[test]
    fn legacy_php_turns_a_static_site_into_a_php_site() {
        let text = site("static", false, None);
        let cfg = VhostPlus { php_version: "7.4".into(), ..Default::default() };
        let out = apply_to_text("a.example.com", &text, &cfg).unwrap();
        assert!(out.contains(&format!("fastcgi_pass {};", crate::plus::php::socket_uri("7.4", "a.example.com"))));
        assert!(out.lines().any(|l| l.trim() == "index index.php index.html index.htm;"));
        assert_eq!(strip(&out).unwrap(), text);
        // PATH_INFO alone has no PHP to talk to on a static site.
        assert!(apply_to_text("a.example.com", &text, &VhostPlus { pathinfo: true, ..Default::default() }).is_err());
    }

    #[test]
    fn an_empty_setting_removes_every_trace() {
        let text = site("php", true, Some("generic"));
        let on = apply_to_text("a.example.com", &text, &thinkphp()).unwrap();
        let off = apply_to_text("a.example.com", &on, &VhostPlus::default()).unwrap();
        assert_eq!(off, text);
    }

    #[test]
    fn upstreams_own_patchers_still_work_on_a_decorated_vhost() {
        use crate::services::nginx::{server_aliases_in, with_server_aliases};
        let text = site("php", true, Some("generic"));
        let on = apply_to_text("a.example.com", &text, &thinkphp()).unwrap();
        let aliased = with_server_aliases(&on, "a.example.com", &["www.a.example.com".to_string()]).expect("alias patch");
        assert_eq!(server_aliases_in(&aliased, "a.example.com"), vec!["www.a.example.com".to_string()]);
        // ...and the plus settings survive it, and can still be re-applied.
        let again = apply_to_text("a.example.com", &aliased, &thinkphp()).unwrap();
        assert_eq!(again, aliased);
    }

    #[test]
    fn bad_input_is_refused() {
        let d = "a.example.com";
        let bad = |c: VhostPlus| validate(d, &c).is_err();
        assert!(bad(VhostPlus { rewrite: "location / {".into(), ..Default::default() }));
        assert!(bad(VhostPlus { rewrite: "# >>> dpplus:begin x".into(), ..Default::default() }));
        assert!(bad(VhostPlus { root: "/var/www/other.example.com/public".into(), ..Default::default() }));
        assert!(bad(VhostPlus { root: "/var/www/a.example.com/../b".into(), ..Default::default() }));
        assert!(bad(VhostPlus { php_version: "4.4".into(), ..Default::default() }));
        assert!(bad(VhostPlus { index: "index.php; return 200".into(), ..Default::default() }));
        let px = |path: &str, target: &str| VhostPlus { proxies: vec![ProxyRule { path: path.into(), target: target.into(), ..Default::default() }], ..Default::default() };
        assert!(bad(px("/", "ftp://x.example.net")));
        assert!(bad(px("/", "http://x.example.net/a;b")));
        assert!(bad(px("/ { return 200; } location /x", "http://x.example.net")));
        assert!(!bad(px("^~ /static/", "http://10.0.0.2:8080/assets/")));
        let waf = |w: Waf| VhostPlus { waf: Waf { enabled: true, ..w }, ..Default::default() };
        assert!(bad(waf(Waf { ip_black: vec!["10.0.0.0/33".into()], ..Default::default() })));
        assert!(bad(waf(Waf { ua_black: vec!["a\"; } server {".into()], ..Default::default() })));
        assert!(bad(waf(Waf { no_php_dirs: vec!["../etc".into()], ..Default::default() })));
        assert!(!bad(waf(Waf { ip_black: vec!["2001:db8::/32".into()], ..Default::default() })));
    }
}
