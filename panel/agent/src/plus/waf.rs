//! The Nginx firewall as a whole: rules shared by every site whose firewall is
//! on, the master switch, and what was stopped.
//!
//! The shared rules live in one nginx file and set variables that the sites'
//! own firewall lines (see `vhost::render_waf`) read. Blocking an address is
//! therefore one small file and one reload, however many sites there are, and a
//! rule nginx refuses never reaches it.
//!
//! Only the request line, the User-Agent and the address are looked at. The
//! body of a POST is not.

use std::collections::HashMap;

use axum::{
    extract::{Path, Query},
    http::StatusCode,
    routing::{get, post, put},
    Json, Router,
};
use serde::{Deserialize, Serialize};

use super::vhost::{self, check_regex_fragment, is_ip_or_cidr};
use super::{err, ApiErr};
use crate::routes::{is_valid_domain, AppState};
use crate::services::nginx as upstream;

const CONF: &str = "/etc/nginx/conf.d/dpplus-waf.conf";
/// Which addresses are in the listed regions. Tens of thousands of lines at
/// times, and only there while the region rule is on.
const REGION: &str = "/etc/nginx/conf.d/dpplus-region.conf";
pub const LOG: &str = "/var/log/nginx/dpplus-waf.log";

#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Default)]
#[serde(rename_all = "lowercase")]
pub enum RegionMode {
    #[default]
    Off,
    /// Only visitors from the listed regions.
    Allow,
    /// Everybody but them.
    Deny,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(default)]
pub struct Global {
    /// Off: no site's firewall stops anything, whatever its own switch says.
    pub enabled: bool,
    pub sqli: bool,
    pub xss: bool,
    pub traversal: bool,
    pub sensitive: bool,
    pub scanner: bool,
    pub ip_white: Vec<String>,
    pub ip_black: Vec<String>,
    pub ua_black: Vec<String>,
    pub uri_black: Vec<String>,
    /// Beginnings of paths that no URL or UA rule applies to.
    pub uri_white: Vec<String>,
    /// Raise an alert once this many requests were stopped within
    /// [`ALERT_MINUTES`]. 0: never.
    pub alert_hits: u32,
    pub region_mode: RegionMode,
    /// See [`super::geo::is_region`].
    pub region_list: Vec<String>,
}

const ALERT_MINUTES: i64 = 10;

impl Default for Global {
    fn default() -> Self {
        Self {
            enabled: true,
            sqli: false,
            xss: false,
            traversal: false,
            sensitive: false,
            scanner: false,
            ip_white: Vec::new(),
            ip_black: Vec::new(),
            ua_black: Vec::new(),
            uri_black: Vec::new(),
            uri_white: Vec::new(),
            alert_hits: 500,
            region_mode: RegionMode::Off,
            region_list: Vec::new(),
        }
    }
}

// Matched against the request line as it was sent, so both the plain and the
// percent-encoded spelling are listed. `S` stands for a separator between words.
const SQLI: &str = "unionS(?:allS)?(?:distinctS)?select(?:S|\\(|%28)|information_schema|(?:sleep|benchmark|extractvalue|updatexml|load_file)(?:\\(|%28)|intoS(?:out|dump)file|(?:'|%27|\\)|%29)S?(?:or|and)S[^&]*(?:=|%3d)";
const SEP: &str = "(?:%20|%09|%0a|%0d|\\+|/\\*[^&]*\\*/)+";
const XSS: &str = "(?:<|%3c)(?:/|%2f)?(?:script|iframe|object|embed)|(?:<|%3c)[^&]*on(?:error|load|click|focus|mouseover|toggle)(?:%20|\\+)*(?:=|%3d)|javascript(?::|%3a)[^&]*(?:\\(|%28)";
const TRAVERSAL: &str = "(?:(?:\\.|%2e){2}(?:/|%2f|%5c)){2}|(?:/|%2f)etc(?:/|%2f)(?:passwd|shadow)|(?:php|phar|expect)(?::|%3a)(?:/|%2f){2}|%00";
const SENSITIVE: &str = "/\\.(?:git|svn|hg|env|aws|ssh|htpasswd|htaccess|ds_store)(?:[/.?]|$)|^[^?]*\\.(?:sql|bak|swp|old)(?:\\?|$)|^[^?]*wp-config\\.php[^?]";
const SCANNER: &str = "sqlmap|nikto|nmap|masscan|zgrab|acunetix|nessus|openvas|wpscan|dirbuster|gobuster|feroxbuster|nuclei|netsparker|hydra";

fn path() -> String {
    format!("{}/waf.json", super::ETC)
}

/// The stored settings, or why they cannot be read. Nothing is written over a
/// file that does not parse.
fn load() -> Result<Global, String> {
    match std::fs::read_to_string(path()) {
        Ok(raw) => serde_json::from_str(&raw).map_err(|e| format!("防火墙的全局设置文件损坏，没有做任何改动：{e}")),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Global::default()),
        Err(e) => Err(format!("读取防火墙的全局设置失败：{e}")),
    }
}

fn save(g: &Global) -> Result<(), String> {
    let body = serde_json::to_string_pretty(g).map_err(|e| e.to_string())?;
    super::write_atomic(&path(), body.as_bytes(), 0o600)
}

/// A range so wide that listing it would shut out, or let in, everybody.
fn too_wide(s: &str) -> bool {
    let Some((ip, mask)) = s.split_once('/') else { return false };
    let least = if ip.contains(':') { 16 } else { 8 };
    mask.parse::<u8>().is_ok_and(|m| m < least)
}

fn validate(g: &Global) -> Result<(), String> {
    if g.ip_white.len() + g.ip_black.len() > 20_000 {
        return Err("全局 IP 名单最多 20000 条".into());
    }
    for ip in g.ip_white.iter().chain(&g.ip_black) {
        if !is_ip_or_cidr(ip) {
            return Err(format!("不是合法的 IP 或网段：{ip}"));
        }
        if too_wide(ip) {
            return Err(format!("网段范围太大，会影响几乎所有访客：{ip}"));
        }
    }
    if let Some(k) = g.region_list.iter().find(|k| !super::geo::is_region(k)) {
        return Err(format!("没有这个地区：{k}"));
    }
    if g.region_mode != RegionMode::Off && g.region_list.is_empty() {
        return Err("开启地区限制时至少要选一个地区".into());
    }
    if g.alert_hits != 0 && !(20..=20_000).contains(&g.alert_hits) {
        return Err("攻击告警的次数应为 20 到 20000，0 表示不告警".into());
    }
    if g.ua_black.len() + g.uri_black.len() + g.uri_white.len() > 500 {
        return Err("UA 与 URL 规则合计最多 500 条".into());
    }
    for r in &g.ua_black {
        check_regex_fragment("UA 规则", r)?;
    }
    for r in &g.uri_black {
        check_regex_fragment("URL 规则", r)?;
    }
    for p in &g.uri_white {
        let ok = p.starts_with('/') && p.len() > 1 && p.len() <= 200 && p.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '/' | '_' | '-' | '.' | '~'));
        if !ok {
            return Err(format!("URL 白名单要以 / 开头，只能包含字母、数字和 / _ - . ~，并且不能是单独的 /：{p}"));
        }
    }
    Ok(())
}

/// Requests that no region rule turns away: from inside, from this panel's own
/// nodes, and certificate checks, which come from all over the world.
fn region_rule(g: &Global, own: &[String]) -> String {
    let blocked = match g.region_mode {
        RegionMode::Off => return "map $uri $dpp_region { default 0; }\n".into(),
        RegionMode::Allow => "00",
        RegionMode::Deny => "10",
    };
    let mut s = String::from("geo $dpp_lan {\n    default 0;\n");
    let inside = ["10.0.0.0/8", "100.64.0.0/10", "127.0.0.0/8", "169.254.0.0/16", "172.16.0.0/12", "192.168.0.0/16", "::1/128", "fc00::/7", "fe80::/10"];
    for net in inside.into_iter().chain(own.iter().map(String::as_str)).collect::<std::collections::BTreeSet<_>>() {
        s.push_str(&format!("    {net} 1;\n"));
    }
    s.push_str(&format!("}}\nmap \"$dpp_in$dpp_lan:$uri\" $dpp_region {{\n    default 0;\n    \"~^{blocked}:(?!/\\.well-known/acme-challenge/)\" 1;\n}}\n"));
    s
}

/// `own`: addresses of this server and of the panel's own nodes. `None`: the
/// file with the regions is missing, and nginx would not start with a rule that
/// needs it.
fn render(g: &Global, own: Option<&[String]>) -> String {
    let mut s = String::from("# DockPanel Plus — managed by the panel, do not edit. Firewall rules shared by all sites.\n");
    s.push_str(&format!("geo $dpp_on {{ default {}; }}\n", u8::from(g.enabled)));
    for (var, items) in [("dpp_gw", &g.ip_white), ("dpp_gb", &g.ip_black)] {
        s.push_str(&format!("geo ${var} {{\n    default 0;\n"));
        // nginx only warns about a network listed twice, but on every test.
        for ip in items.iter().collect::<std::collections::BTreeSet<_>>() {
            s.push_str(&format!("    {ip} 1;\n"));
        }
        s.push_str("}\n");
    }
    let mut uri: Vec<(String, &str)> = Vec::new();
    for (on, rule, why) in [(g.sqli, SQLI.replace('S', SEP), "sqli"), (g.xss, XSS.into(), "xss"), (g.traversal, TRAVERSAL.into(), "traversal"), (g.sensitive, SENSITIVE.into(), "sensitive")] {
        if on {
            uri.push((rule, why));
        }
    }
    uri.extend(g.uri_black.iter().map(|r| (r.clone(), "uri")));
    let mut ua: Vec<(String, &str)> = Vec::new();
    if g.scanner {
        ua.push((SCANNER.into(), "scanner"));
    }
    ua.extend(g.ua_black.iter().map(|r| (r.clone(), "ua")));
    for (src, var, rules) in [("$request_uri", "dpp_guri", uri), ("$http_user_agent", "dpp_gua", ua)] {
        s.push_str(&format!("map {src} ${var} {{\n    default \"\";\n"));
        for (r, why) in rules {
            s.push_str(&format!("    \"~*(?:{r})\" {why};\n"));
        }
        s.push_str("}\n");
    }
    s.push_str(&match own {
        Some(own) => region_rule(g, own),
        None => region_rule(&Global::default(), &[]),
    });
    s.push_str("map $uri $dpp_guw {\n    default 0;\n");
    for p in &g.uri_white {
        s.push_str(&format!("    \"~^{}\" 1;\n", p.replace('.', "\\.")));
    }
    s.push_str("}\n");
    s
}

static CHANGING: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

/// This server's addresses and those of the nodes in front of it.
async fn own() -> Vec<String> {
    let here = super::run("hostname", &["-I"], 10).await.unwrap_or_default();
    let here = here.split_whitespace().filter(|a| a.parse::<std::net::IpAddr>().is_ok()).map(str::to_string);
    super::realip::trusted().iter().map(|a| a.to_string()).chain(here).collect()
}

fn has_regions() -> bool {
    std::path::Path::new(REGION).exists()
}

async fn install(g: &Global) -> Result<(), String> {
    let own = if g.region_mode != RegionMode::Off && has_regions() { Some(own().await) } else { None };
    super::install_nginx(CONF, &render(g, own.as_deref()), &super::CertPair::put("", "", "", "")?).await
}

/// Write down which addresses the listed regions have.
async fn install_regions(g: &Global) -> Result<(), String> {
    let keys = g.region_list.clone();
    let text = tokio::task::spawn_blocking(move || super::geo::render(&keys)).await.map_err(|e| e.to_string())??;
    super::install_nginx(REGION, &text, &super::CertPair::put("", "", "", "")?).await
}

/// Both files, in the order in which each step leaves nginx with a configuration
/// that works: the regions before the rule that needs them, and gone after it.
async fn install_all(g: &Global) -> Result<(), String> {
    if g.region_mode != RegionMode::Off {
        install_regions(g).await?;
    }
    install(g).await?;
    if g.region_mode == RegionMode::Off {
        let _ = std::fs::remove_file(REGION);
    }
    Ok(())
}

/// The sites' firewall lines name the variables this file sets: nginx would not
/// start without it.
pub fn ensure() {
    if !std::path::Path::new(CONF).exists() {
        let g = load().unwrap_or_default();
        if let Err(e) = super::write_atomic(CONF, render(&g, has_regions().then_some(&[])).as_bytes(), 0o644) {
            tracing::error!("plus: the shared firewall rules could not be written: {e}");
        }
    }
}

/// Bring the file up to what this version renders.
pub async fn refresh() {
    let _g = CHANGING.lock().await;
    ensure();
    match load() {
        Ok(g) => {
            if let Err(e) = install_all(&g).await {
                tracing::warn!("plus: could not refresh the shared firewall rules: {e}");
                // Without the regions everything else still holds.
                if let Err(e) = install(&g).await {
                    tracing::warn!("plus: could not refresh the shared firewall rules: {e}");
                }
            }
        }
        Err(e) => tracing::error!("plus: {e}"),
    }
}

async fn change(f: impl FnOnce(&mut Global) -> Result<(), String>) -> Result<Global, ApiErr> {
    let bad = |e: String| err(StatusCode::UNPROCESSABLE_ENTITY, &e);
    let _g = CHANGING.lock().await;
    let old = load().map_err(bad)?;
    let mut new = old.clone();
    f(&mut new).map_err(|e| err(StatusCode::BAD_REQUEST, &e))?;
    validate(&new).map_err(|e| err(StatusCode::BAD_REQUEST, &e))?;
    let on = new.region_mode != RegionMode::Off;
    let regions = (old.region_mode, &old.region_list) != (new.region_mode, &new.region_list) || (on && super::geo::newer_than(REGION));
    let done = if regions { install_all(&new).await } else { install(&new).await };
    if let Err(e) = done.and_then(|()| save(&new)) {
        let _ = if regions { install_all(&old).await } else { install(&old).await };
        return Err(bad(e));
    }
    Ok(new)
}

// ── HTTP API ────────────────────────────────────────────────────────────────

/// Sites on this node, with what matters of their own firewall settings.
fn sites() -> Vec<serde_json::Value> {
    let mut names: Vec<String> = std::fs::read_dir(upstream::sites_dir())
        .map(|rd| rd.flatten().filter_map(|e| e.file_name().to_string_lossy().strip_suffix(".conf").map(str::to_string)).filter(|d| is_valid_domain(d)).collect())
        .unwrap_or_default();
    names.sort();
    names
        .into_iter()
        .map(|d| {
            let c = vhost::load(&d).unwrap_or_default();
            serde_json::json!({ "domain": d, "enabled": c.waf.enabled, "cc_rate": c.waf.cc_rate, "cc_burst": c.waf.cc_burst, "slow_secs": c.slow_secs, "region": !c.waf.no_region })
        })
        .collect()
}

async fn show() -> Result<Json<serde_json::Value>, ApiErr> {
    let g = load().map_err(|e| err(StatusCode::UNPROCESSABLE_ENTITY, &e))?;
    Ok(Json(serde_json::json!({ "global": g, "sites": sites() })))
}

async fn store(Json(g): Json<Global>) -> Result<Json<serde_json::Value>, ApiErr> {
    let g = change(|cur| {
        *cur = g;
        Ok(())
    })
    .await?;
    Ok(Json(serde_json::json!({ "ok": true, "global": g })))
}

#[derive(Deserialize)]
struct Ip {
    ip: String,
}

async fn ban(Json(b): Json<Ip>) -> Result<Json<serde_json::Value>, ApiErr> {
    let ip = b.ip.trim().to_string();
    change(|g| {
        let addr = ip.parse::<std::net::IpAddr>().ok();
        if addr.is_some_and(|a| a.is_loopback() || a.is_unspecified()) {
            return Err("不能封禁本机地址".into());
        }
        if addr.is_some_and(|a| super::realip::is_own_node(&a)) {
            return Err("这是本面板自己的负载均衡/CDN 节点，封禁它会挡住经它而来的所有访客".into());
        }
        if g.ip_white.contains(&ip) {
            return Err("这个地址在全局白名单里，请先从白名单移除".into());
        }
        if !g.ip_black.contains(&ip) {
            g.ip_black.push(ip.clone());
        }
        Ok(())
    })
    .await?;
    let (on, off): (Vec<_>, Vec<_>) = sites().into_iter().partition(|s| s["enabled"] == true);
    let names = |v: Vec<serde_json::Value>| v.into_iter().map(|s| s["domain"].clone()).collect::<Vec<_>>();
    Ok(Json(serde_json::json!({ "ok": true, "covered": names(on), "uncovered": names(off) })))
}

async fn unban(Json(b): Json<Ip>) -> Result<Json<serde_json::Value>, ApiErr> {
    change(|g| {
        g.ip_black.retain(|x| x != b.ip.trim());
        Ok(())
    })
    .await?;
    Ok(Json(serde_json::json!({ "ok": true })))
}

#[derive(Deserialize)]
struct SiteSwitch {
    enabled: Option<bool>,
    cc_rate: Option<u32>,
    cc_burst: Option<u32>,
    slow_secs: Option<u32>,
    region: Option<bool>,
}

/// The switches of one site, leaving every other setting of it as it is.
async fn site(Path(domain): Path<String>, Json(b): Json<SiteSwitch>) -> Result<Json<serde_json::Value>, ApiErr> {
    if !is_valid_domain(&domain) {
        return Err(err(StatusCode::BAD_REQUEST, "域名不合法"));
    }
    vhost::change(&domain, |c| {
        c.waf.enabled = b.enabled.unwrap_or(c.waf.enabled);
        c.waf.cc_rate = b.cc_rate.unwrap_or(c.waf.cc_rate);
        c.waf.cc_burst = b.cc_burst.unwrap_or(c.waf.cc_burst);
        c.waf.no_region = b.region.map_or(c.waf.no_region, |r| !r);
        c.slow_secs = b.slow_secs.unwrap_or(c.slow_secs);
    })
    .await
    .map_err(|e| err(StatusCode::UNPROCESSABLE_ENTITY, &e))?;
    Ok(Json(serde_json::json!({ "ok": true })))
}

#[derive(Deserialize)]
struct LogQuery {
    domain: Option<String>,
    reason: Option<String>,
    q: Option<String>,
    limit: Option<usize>,
}

async fn log(Query(q): Query<LogQuery>) -> Json<serde_json::Value> {
    let limit = q.limit.unwrap_or(200).min(2000);
    let text = super::tail_file(LOG, 4 * 1024 * 1024);
    let want = q.q.as_deref().unwrap_or("").trim().to_lowercase();
    let mut rows = Vec::new();
    for h in text.lines().rev().filter_map(Hit::parse) {
        if q.domain.as_deref().is_some_and(|d| !d.is_empty() && d != h.site && d != h.host)
            || q.reason.as_deref().is_some_and(|r| !r.is_empty() && r != h.reason)
            || !(want.is_empty() || [h.ip, h.host, h.uri, h.ua].iter().any(|f| f.to_lowercase().contains(&want)))
        {
            continue;
        }
        rows.push(serde_json::json!({
            "time": h.time, "ip": h.ip, "host": h.host, "site": h.site, "method": h.method, "uri": h.uri,
            "status": h.status, "reason": h.reason, "ua": h.ua,
        }));
        if rows.len() >= limit {
            break;
        }
    }
    super::geo::mark(&mut rows, "ip");
    Json(serde_json::json!({ "rows": rows }))
}

#[derive(Default)]
struct Recent {
    blocked: u64,
    /// The log reaches back further than was read: there were more than counted.
    more: bool,
    ips: HashMap<String, u64>,
    sites: HashMap<String, u64>,
    reasons: HashMap<String, u64>,
}

impl Recent {
    /// Count the lines not older than `since`, newest first. Returns whether an
    /// older one was met, that is, whether everything there is has been seen.
    fn add(&mut self, text: &str, since: chrono::DateTime<chrono::Utc>) -> bool {
        for h in text.lines().rev().filter_map(Hit::parse) {
            let Ok(at) = chrono::DateTime::parse_from_rfc3339(h.time) else { continue };
            if at < since {
                return true;
            }
            self.blocked += 1;
            for (m, k) in [(&mut self.ips, h.ip), (&mut self.sites, h.site), (&mut self.reasons, h.reason)] {
                *m.entry(k.to_string()).or_default() += 1;
            }
        }
        false
    }
}

fn top(m: HashMap<String, u64>) -> Vec<serde_json::Value> {
    let mut v: Vec<_> = m.into_iter().collect();
    v.sort_by(|a, b| b.1.cmp(&a.1).then(a.0.cmp(&b.0)));
    v.into_iter().take(5).map(|(name, count)| serde_json::json!({ "name": name, "count": count })).collect()
}

/// Whether the sites are under attack right now, for the panel to tell somebody.
/// `calm` only well below the limit: a number that hovers around it is one
/// attack, not one every five minutes.
async fn attack() -> Result<Json<serde_json::Value>, ApiErr> {
    const MOST: u64 = 8 * 1024 * 1024;
    let limit = u64::from(load().map_err(|e| err(StatusCode::UNPROCESSABLE_ENTITY, &e))?.alert_hits);
    let since = chrono::Utc::now() - chrono::Duration::minutes(ALERT_MINUTES);
    let mut r = Recent::default();
    // The log may have been rotated a minute ago.
    for file in [LOG.to_string(), format!("{LOG}.1")] {
        if limit == 0 || r.add(&super::tail_file(&file, MOST), since) {
            break;
        }
        if std::fs::metadata(&file).is_ok_and(|m| m.len() > MOST) {
            r.more = true;
            break;
        }
    }
    let mut ips = top(r.ips);
    super::geo::mark(&mut ips, "name");
    Ok(Json(serde_json::json!({
        "limit": limit, "minutes": ALERT_MINUTES, "blocked": r.blocked, "more": r.more,
        "attack": limit > 0 && (r.more || r.blocked >= limit), "calm": !r.more && r.blocked * 2 < limit,
        "ips": ips, "sites": top(r.sites), "reasons": top(r.reasons),
    })))
}

/// One line of the firewall's log.
pub struct Hit<'a> {
    pub time: &'a str,
    pub ip: &'a str,
    pub host: &'a str,
    pub method: &'a str,
    pub uri: &'a str,
    pub status: &'a str,
    pub reason: &'a str,
    pub ua: &'a str,
    pub site: &'a str,
}

impl<'a> Hit<'a> {
    pub fn parse(line: &'a str) -> Option<Self> {
        let f: Vec<&str> = line.split('\t').collect();
        if f.len() < 8 {
            return None;
        }
        // Lines written before the site was logged have the host name only.
        let site = f.get(8).copied().unwrap_or(f[2]);
        Some(Self { time: f[0], ip: f[1], host: f[2], method: f[3], uri: f[4], status: f[5], reason: if f[6].is_empty() { "cc" } else { f[6] }, ua: f[7], site })
    }
}

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/plus/waf", get(show).put(store))
        .route("/plus/waf/ban", post(ban))
        .route("/plus/waf/unban", post(unban))
        .route("/plus/waf/site/{domain}", put(site))
        .route("/plus/waf/log", get(log))
        .route("/plus/waf/attack", get(attack))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_shared_file_always_sets_every_variable_the_sites_read() {
        let all = Global { sqli: true, xss: true, traversal: true, sensitive: true, scanner: true, ip_black: vec!["1.2.3.4".into(), "1.2.3.4".into()], uri_white: vec!["/api/v1.0".into()], uri_black: vec!["/old$".into()], ..Default::default() };
        for g in [Global::default(), all.clone()] {
            let t = render(&g, Some(&["203.0.113.9".into()]));
            crate::plus::ngx::scan(&t).expect("balanced");
            for v in ["$dpp_on {", "$dpp_gw {", "$dpp_gb {", "$dpp_guri {", "$dpp_gua {", "$dpp_guw {", "$dpp_region {"] {
                assert_eq!(t.matches(v).count(), 1, "{v}\n{t}");
            }
        }
        for (mode, blocked) in [(RegionMode::Allow, "\"~^00:"), (RegionMode::Deny, "\"~^10:")] {
            let g = Global { region_mode: mode, region_list: vec!["CN".into()], ..Default::default() };
            assert!(validate(&g).is_ok());
            let t = render(&g, Some(&["203.0.113.9".into(), "10.0.0.0/8".into()]));
            crate::plus::ngx::scan(&t).expect("balanced");
            assert!(t.contains(blocked) && t.contains("    203.0.113.9 1;\n"), "{t}");
            assert_eq!(t.matches("10.0.0.0/8 1;").count(), 1);
            assert!(!render(&g, None).contains("$dpp_in"), "nothing refers to a file that is not there");
        }
        assert!(validate(&Global { region_mode: RegionMode::Allow, ..Default::default() }).is_err());
        assert!(validate(&Global { region_list: vec!["XX".into()], ..Default::default() }).is_err());
        let t = render(&all, None);
        assert_eq!(t.matches("1.2.3.4 1;").count(), 1);
        assert!(t.contains("\"~^/api/v1\\.0\" 1;"));
        assert!(!t.contains("unionS"), "every separator is spelled out");
        assert!(render(&Global { enabled: false, ..Default::default() }, None).contains("$dpp_on { default 0; }"));
    }

    #[test]
    fn settings_that_would_shut_everybody_out_are_refused() {
        let with = |ip: &str| validate(&Global { ip_black: vec![ip.into()], ..Default::default() });
        assert!(with("0.0.0.0/0").is_err());
        assert!(with("::/0").is_err());
        assert!(with("10.0.0.0/8").is_ok());
        assert!(with("not-an-ip").is_err());
        for p in ["/", "api", "/a b", "/x\"y"] {
            assert!(validate(&Global { uri_white: vec![p.into()], ..Default::default() }).is_err(), "{p}");
        }
    }

    #[test]
    fn only_what_was_stopped_lately_counts_as_an_attack() {
        let now = chrono::Utc::now();
        let line = |ago: i64, ip: &str| format!("{}\t{ip}\ta.com\tGET\t/x\t403\tsqli\tUA\ta.com\n", (now - chrono::Duration::minutes(ago)).to_rfc3339());
        let since = now - chrono::Duration::minutes(ALERT_MINUTES);
        let mut r = Recent::default();
        assert!(r.add(&[line(30, "9.9.9.9"), line(9, "1.1.1.1"), line(2, "2.2.2.2"), line(1, "2.2.2.2")].concat(), since));
        assert_eq!((r.blocked, r.sites["a.com"], r.ips.contains_key("9.9.9.9")), (3, 3, false));
        assert_eq!(top(r.ips)[0]["name"], "2.2.2.2");
        let mut r = Recent::default();
        assert!(!r.add(&line(1, "1.1.1.1"), since), "nothing older: the rotated log may hold more");
        for (n, ok) in [(0, true), (19, false), (20, true), (20_001, false)] {
            assert_eq!(validate(&Global { alert_hits: n, ..Default::default() }).is_ok(), ok, "{n}");
        }
    }

    #[test]
    fn log_lines_with_and_without_the_site_are_read() {
        let h = Hit::parse("t\t1.1.1.1\twww.a.com\tGET\t/x\t403\tsqli\tUA\ta.com").unwrap();
        assert_eq!((h.site, h.reason), ("a.com", "sqli"));
        let h = Hit::parse("t\t1.1.1.1\ta.com\tGET\t/x\t429\t\tUA").unwrap();
        assert_eq!((h.site, h.reason), ("a.com", "cc"));
        assert!(Hit::parse("half a li").is_none());
    }
}
