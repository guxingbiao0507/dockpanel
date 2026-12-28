//! Website traffic reports, made from the access logs nginx writes anyway.
//!
//! Nothing is added to a site for this. Every minute, and whenever a report is
//! opened, the lines added since the last time are read and folded into one
//! small file per site and day. How far a log has been read is kept in the same
//! file as what was counted from it, so the two cannot disagree.
//!
//! Visitors and addresses are counted with a HyperLogLog sketch: exact for small
//! numbers, within a percent or two for large ones, and days can be added up
//! without counting anybody twice.

use std::collections::{BTreeMap, HashMap};
use std::io::{Read, Seek, SeekFrom};
use std::os::unix::fs::MetadataExt;

use axum::{
    extract::{Path, Query},
    http::StatusCode,
    routing::get,
    Json, Router,
};
use serde::{Deserialize, Serialize};
use sha2::Digest;

use super::waf::Hit;
use super::{err, ApiErr};
use crate::routes::{is_valid_domain, AppState};

pub const DIR: &str = "/var/lib/dockpanel/plus/monitor";
const LOGS: &str = "/var/log/nginx";
/// The firewall's hits are kept like a site's, under a name no site can have.
const WAF: &str = "_waf";
/// Of a log met for the first time, only this much of the end is read.
const FIRST: u64 = 64 * 1024 * 1024;
const CHUNK: u64 = 8 * 1024 * 1024;
const TOP: usize = 2000;

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(default)]
pub struct Settings {
    pub enabled: bool,
    pub keep_days: u32,
    /// Addresses that are not counted, such as an uptime checker's.
    pub exclude_ips: Vec<String>,
}

impl Default for Settings {
    fn default() -> Self {
        Self { enabled: true, keep_days: 90, exclude_ips: Vec::new() }
    }
}

fn settings_path() -> String {
    format!("{}/monitor.json", super::ETC)
}

fn settings() -> Settings {
    std::fs::read_to_string(settings_path()).ok().and_then(|t| serde_json::from_str(&t).ok()).unwrap_or_default()
}

// ── Counting ────────────────────────────────────────────────────────────────

const REGISTERS: usize = 1 << 14;

/// How many different things were seen.
#[derive(Serialize, Deserialize, Clone, Default, Debug)]
struct Distinct(BTreeMap<u16, u8>);

impl Distinct {
    fn add(&mut self, what: &str) {
        let d = sha2::Sha256::digest(what.as_bytes());
        let h = u64::from_be_bytes([d[0], d[1], d[2], d[3], d[4], d[5], d[6], d[7]]);
        let rank = ((h << 14) | (1 << 13)).leading_zeros() as u8 + 1;
        let r = self.0.entry((h >> 50) as u16).or_default();
        *r = (*r).max(rank);
    }

    fn merge(&mut self, o: &Self) {
        for (k, v) in &o.0 {
            let r = self.0.entry(*k).or_default();
            *r = (*r).max(*v);
        }
    }

    fn count(&self) -> u64 {
        let m = REGISTERS as f64;
        let empty = m - self.0.len() as f64;
        let sum: f64 = empty + self.0.values().map(|r| 2f64.powi(-i32::from(*r))).sum::<f64>();
        let e = 0.7213 / (1.0 + 1.079 / m) * m * m / sum;
        let e = if e <= 2.5 * m && empty > 0.0 { m * (m / empty).ln() } else { e };
        e.round() as u64
    }
}

/// Requests, page views and bytes of one address, path or hour.
#[derive(Serialize, Deserialize, Clone, Copy, Default, Debug)]
#[serde(default)]
struct Sum {
    r: u64,
    p: u64,
    b: u64,
    /// Requests by crawlers, and answers of 400 and up. Hours only.
    s: u64,
    e: u64,
}

impl Sum {
    fn plus(&mut self, o: &Self) {
        self.r += o.r;
        self.p += o.p;
        self.b += o.b;
        self.s += o.s;
        self.e += o.e;
    }
}

#[derive(Serialize, Deserialize, Clone, Copy, Default, Debug, PartialEq)]
struct Pos {
    ino: u64,
    off: u64,
}

type Counts = BTreeMap<String, u64>;

#[derive(Serialize, Deserialize, Clone, Default, Debug)]
#[serde(default)]
struct Day {
    pos: Pos,
    hours: BTreeMap<u8, Sum>,
    visitors: Distinct,
    addresses: Distinct,
    status: Counts,
    clients: Counts,
    devices: Counts,
    spiders: Counts,
    refs: Counts,
    /// Page views, or hits of the firewall, by [`super::geo::Place::region`].
    regions: Counts,
    ips: HashMap<String, Sum>,
    uris: HashMap<String, Sum>,
}

/// A [`Day`] without its long lists, for adding up many of them.
#[derive(Deserialize, Default)]
#[serde(default)]
struct Brief {
    hours: BTreeMap<u8, Sum>,
    visitors: Distinct,
    addresses: Distinct,
}

/// Drop the rarest once there are too many. A path that is among the first in
/// the end is never among the rarest for long.
fn trim<V: Copy>(m: &mut HashMap<String, V>, by: impl Fn(&V) -> u64) {
    if m.len() > TOP * 2 {
        let mut all: Vec<(String, V)> = m.drain().collect();
        all.sort_by_key(|(_, v)| std::cmp::Reverse(by(v)));
        all.truncate(TOP);
        m.extend(all);
    }
}

/// One request, from nginx's `combined` format.
#[derive(Debug, PartialEq)]
struct Req<'a> {
    ip: &'a str,
    /// As logged: `28/Dec/2026:03:35:00 +0000`.
    time: &'a str,
    method: &'a str,
    uri: &'a str,
    status: u16,
    bytes: u64,
    referer: &'a str,
    ua: &'a str,
}

impl<'a> Req<'a> {
    fn parse(line: &'a str) -> Option<Self> {
        let (ip, rest) = line.split_once(' ')?;
        let (_, rest) = rest.split_once('[')?;
        let (time, rest) = rest.split_once("] \"")?;
        // nginx writes a quote inside a value as \x22, so these end the value.
        let (request, rest) = rest.split_once("\" ")?;
        let (nums, rest) = rest.split_once(" \"")?;
        let (status, bytes) = nums.split_once(' ')?;
        let (referer, rest) = rest.split_once("\" \"")?;
        let ua = rest.trim_end().strip_suffix('"')?;
        let mut w = request.split(' ');
        let (method, uri) = (w.next().unwrap_or(""), w.next().unwrap_or(""));
        Some(Self { ip, time, method, uri, status: status.parse().ok()?, bytes: bytes.parse().ok()?, referer, ua })
    }

    /// `2026-12-28` and the hour, in the server's own time.
    fn when(&self) -> Option<(String, u8)> {
        let t = self.time;
        if !t.is_ascii() || t.len() < 20 {
            return None;
        }
        const M: [&str; 12] = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
        let m = M.iter().position(|m| *m == &t[3..6])? + 1;
        let day = format!("{}-{m:02}-{}", &t[7..11], &t[0..2]);
        chrono::NaiveDate::parse_from_str(&day, "%Y-%m-%d").ok()?;
        Some((day, t[12..14].parse().ok().filter(|h| *h < 24)?))
    }

    fn at(&self) -> Option<i64> {
        chrono::DateTime::parse_from_str(self.time, "%d/%b/%Y:%H:%M:%S %z").ok().map(|t| t.timestamp())
    }

    fn path(&self) -> &'a str {
        self.uri.split('?').next().unwrap_or("")
    }

    /// A page somebody looked at: not a file that belongs to one, not a crawler.
    fn is_page(&self) -> bool {
        const FILES: [&str; 34] = [
            "css", "js", "mjs", "map", "json", "xml", "txt", "png", "jpg", "jpeg", "gif", "webp", "avif", "svg", "ico", "bmp", "woff", "woff2", "ttf", "otf", "eot", "mp3", "mp4", "webm", "m3u8", "ts", "pdf", "zip", "gz", "rar",
            "7z", "apk", "exe", "wasm",
        ];
        let name = self.path().rsplit('/').next().unwrap_or("");
        let file = name.rsplit_once('.').is_some_and(|(_, e)| FILES.iter().any(|x| x.eq_ignore_ascii_case(e)));
        self.method == "GET" && matches!(self.status, 200 | 304) && !file && spider(self.ua).is_none() && client(self.ua) != TOOL
    }
}

/// By the name a crawler gives itself, which anybody can claim.
fn spider(ua: &str) -> Option<&'static str> {
    const S: [(&str, &str); 25] = [
        ("baiduspider", "百度"),
        ("googlebot", "谷歌"),
        ("google-inspectiontool", "谷歌"),
        ("adsbot-google", "谷歌"),
        ("bingbot", "必应"),
        ("360spider", "360"),
        ("sogou web spider", "搜狗"),
        ("sogou spider", "搜狗"),
        ("yisouspider", "神马"),
        ("bytespider", "头条"),
        ("yandexbot", "Yandex"),
        ("applebot", "Apple"),
        ("petalbot", "华为"),
        ("gptbot", "OpenAI"),
        ("oai-searchbot", "OpenAI"),
        ("chatgpt-user", "OpenAI"),
        ("claudebot", "Claude"),
        ("claude-user", "Claude"),
        ("perplexitybot", "Perplexity"),
        ("ahrefsbot", "Ahrefs"),
        ("semrushbot", "Semrush"),
        ("mj12bot", "MJ12"),
        ("amazonbot", "Amazon"),
        ("facebookexternalhit", "Facebook"),
        ("dotbot", "DotBot"),
    ];
    let l = ua.to_ascii_lowercase();
    S.iter().find(|(k, _)| l.contains(k)).map(|(_, n)| *n).or_else(|| ["bot/", "bot;", "spider", "crawler"].iter().any(|k| l.contains(k)).then_some("其他蜘蛛"))
}

const TOOL: &str = "工具/脚本";

fn client(ua: &str) -> &'static str {
    // Most browsers name the ones they descend from too: the most particular first.
    const C: [(&str, &str); 21] = [
        ("micromessenger", "微信"),
        ("dingtalk", "钉钉"),
        ("qqbrowser", "QQ 浏览器"),
        ("ucbrowser", "UC 浏览器"),
        ("metasr", "搜狗浏览器"),
        ("360se", "360 浏览器"),
        ("360ee", "360 浏览器"),
        ("qihu", "360 浏览器"),
        ("miuibrowser", "小米浏览器"),
        ("huaweibrowser", "华为浏览器"),
        ("edg", "Edge"),
        ("opr/", "Opera"),
        ("firefox", "Firefox"),
        ("fxios", "Firefox"),
        ("msie", "IE"),
        ("trident", "IE"),
        ("headlesschrome", TOOL),
        ("crios", "Chrome"),
        ("chrome", "Chrome"),
        ("safari", "Safari"),
        ("mozilla", "其他浏览器"),
    ];
    let l = ua.to_ascii_lowercase();
    C.iter().find(|(k, _)| l.contains(k)).map_or(TOOL, |(_, n)| n)
}

impl Day {
    fn add(&mut self, hour: u8, q: &Req, site: &str) {
        let page = q.is_page();
        let bot = spider(q.ua);
        let one = Sum { r: 1, p: page.into(), b: q.bytes, s: bot.is_some().into(), e: (q.status >= 400).into() };
        self.hours.entry(hour).or_default().plus(&one);
        *self.status.entry(q.status.to_string()).or_default() += 1;
        self.ips.entry(q.ip.to_string()).or_default().plus(&one);
        self.uris.entry(q.path().chars().take(300).collect()).or_default().plus(&one);
        match bot {
            Some(b) => *self.spiders.entry(b.into()).or_default() += 1,
            None => *self.clients.entry(client(q.ua).into()).or_default() += 1,
        }
        if page {
            self.visitors.add(&format!("{}|{}", q.ip, q.ua));
            self.addresses.add(q.ip);
            let mobile = ["Mobile", "Android", "iPhone", "iPad"].iter().any(|k| q.ua.contains(k));
            *self.devices.entry(if mobile { "手机/平板" } else { "电脑" }.into()).or_default() += 1;
            if let Some(from) = source(q.referer, site) {
                let known = self.refs.contains_key(&from) || self.refs.len() < TOP;
                *self.refs.entry(if known { from } else { "其他来源".into() }).or_default() += 1;
            }
        }
        trim(&mut self.ips, |s| s.r);
        trim(&mut self.uris, |s| s.r);
    }

    /// A hit of the firewall: the reason is counted like a status, the site like
    /// a client.
    fn add_hit(&mut self, hour: u8, h: &Hit) {
        let one = Sum { r: 1, ..Default::default() };
        self.hours.entry(hour).or_default().plus(&one);
        *self.status.entry(h.reason.to_string()).or_default() += 1;
        *self.clients.entry(h.site.to_string()).or_default() += 1;
        self.addresses.add(h.ip);
        self.ips.entry(h.ip.to_string()).or_default().plus(&one);
        self.uris.entry(h.uri.split('?').next().unwrap_or("").chars().take(300).collect()).or_default().plus(&one);
        trim(&mut self.ips, |s| s.r);
        trim(&mut self.uris, |s| s.r);
    }

    fn merge(&mut self, o: &Self) {
        for (k, v) in &o.hours {
            self.hours.entry(*k).or_default().plus(v);
        }
        self.visitors.merge(&o.visitors);
        self.addresses.merge(&o.addresses);
        for (a, b) in [(&mut self.status, &o.status), (&mut self.clients, &o.clients), (&mut self.devices, &o.devices), (&mut self.spiders, &o.spiders), (&mut self.refs, &o.refs), (&mut self.regions, &o.regions)] {
            for (k, v) in b {
                *a.entry(k.clone()).or_default() += v;
            }
        }
        for (a, b) in [(&mut self.ips, &o.ips), (&mut self.uris, &o.uris)] {
            for (k, v) in b {
                a.entry(k.clone()).or_default().plus(v);
            }
        }
    }
}

/// The host a visitor came from; `None` when it is a page of the same site.
fn source(referer: &str, site: &str) -> Option<String> {
    if referer.is_empty() || referer == "-" {
        return Some("直接访问".into());
    }
    let host = referer.split_once("://").map_or(referer, |(_, r)| r).split(['/', '?', '#']).next().unwrap_or("").split(':').next().unwrap_or("").to_ascii_lowercase();
    let bare = |h: &str| h.strip_prefix("www.").unwrap_or(h).to_string();
    (!host.is_empty() && bare(&host) != bare(site)).then(|| host.chars().take(100).collect())
}

// ── Reading the logs ────────────────────────────────────────────────────────

/// The next lines of a log after `pos`, and where they end. Follows the log
/// through a rotation: what was written before it is read from `<log>.1` first.
fn next_lines(path: &str, pos: Pos) -> Option<(Vec<u8>, Pos)> {
    let read = |p: &str, ino: u64, off: u64| -> Option<(Vec<u8>, Pos)> {
        let mut f = std::fs::File::open(p).ok()?;
        f.seek(SeekFrom::Start(off)).ok()?;
        let mut buf = Vec::new();
        f.take(CHUNK).read_to_end(&mut buf).ok()?;
        match buf.iter().rposition(|b| *b == b'\n') {
            Some(i) => buf.truncate(i + 1),
            // One endless line: over it, or nothing after it is ever read.
            None if buf.len() as u64 == CHUNK => {}
            None => return None,
        }
        let off = off + buf.len() as u64;
        Some((buf, Pos { ino, off }))
    };
    let cur = std::fs::metadata(path).ok();
    if pos.ino != 0 && cur.as_ref().is_none_or(|m| m.ino() != pos.ino) {
        let old = format!("{path}.1");
        if std::fs::metadata(&old).is_ok_and(|m| m.ino() == pos.ino && m.len() > pos.off) {
            if let Some(got) = read(&old, pos.ino, pos.off) {
                return Some(got);
            }
        }
    }
    let cur = cur?;
    let off = if pos.ino == 0 {
        cur.len().saturating_sub(FIRST)
    } else if pos.ino == cur.ino() && pos.off <= cur.len() {
        pos.off
    } else {
        0
    };
    read(path, cur.ino(), off)
}

fn day_file(site: &str, day: &str) -> String {
    format!("{DIR}/{site}/{day}.json")
}

/// The days there are figures for, oldest first.
fn days_of(site: &str) -> Vec<String> {
    let mut v: Vec<String> = std::fs::read_dir(format!("{DIR}/{site}"))
        .map(|rd| rd.flatten().filter_map(|e| e.file_name().to_string_lossy().strip_suffix(".json").map(str::to_string)).filter(|d| is_day(d)).collect())
        .unwrap_or_default();
    v.sort();
    v
}

fn is_day(d: &str) -> bool {
    d.len() == 10 && chrono::NaiveDate::parse_from_str(d, "%Y-%m-%d").is_ok()
}

fn load_day(site: &str, day: &str) -> Day {
    std::fs::read(day_file(site, day)).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default()
}

/// Fold what was added to `log` into the days of `site`.
fn collect(site: &str, log: &str, keep_from: &str, exclude: &[String]) -> Result<(), String> {
    let mut latest = days_of(site).pop();
    let geo = super::geo::dbs();
    let mut places: HashMap<String, Option<String>> = HashMap::new();
    let mut place = |ip: &str| -> Option<String> {
        let db = geo.as_ref()?;
        if places.len() > 100_000 {
            places.clear();
        }
        places.entry(ip.to_string()).or_insert_with(|| db.find(ip).map(|p| p.region())).clone()
    };
    let mut pos = latest.as_deref().map(|d| load_day(site, d).pos).unwrap_or_default();
    while let Some((buf, next)) = next_lines(log, pos) {
        let mut days: BTreeMap<String, Day> = BTreeMap::new();
        for line in String::from_utf8_lossy(&buf).lines() {
            if site == WAF {
                let Some(h) = Hit::parse(line) else { continue };
                let (Some(day), Some(hour)) = (h.time.get(..10).filter(|d| is_day(d)), h.time.get(11..13).and_then(|h| h.parse().ok())) else { continue };
                if day >= keep_from {
                    let d = days.entry(day.to_string()).or_insert_with(|| load_day(site, day));
                    d.add_hit(hour, &h);
                    if let Some(r) = place(h.ip) {
                        *d.regions.entry(r).or_default() += 1;
                    }
                }
            } else {
                let Some(q) = Req::parse(line) else { continue };
                let Some((day, hour)) = q.when() else { continue };
                if day.as_str() >= keep_from && !exclude.iter().any(|x| x == q.ip) {
                    let d = days.entry(day.clone()).or_insert_with(|| load_day(site, &day));
                    d.add(hour, &q, site);
                    if let Some(r) = if q.is_page() { place(q.ip) } else { None } {
                        *d.regions.entry(r).or_default() += 1;
                    }
                }
            }
        }
        pos = next;
        // The newest day carries the position, and is written last.
        latest = latest.max(days.keys().next_back().cloned());
        let holder = latest.clone().unwrap_or_else(|| keep_from.to_string());
        days.entry(holder.clone()).or_insert_with(|| load_day(site, &holder)).pos = pos;
        latest = Some(holder);
        for (d, v) in &days {
            let body = serde_json::to_vec(v).map_err(|e| e.to_string())?;
            super::write_atomic(&day_file(site, d), &body, 0o600)?;
        }
    }
    Ok(())
}

fn sites_with_logs() -> Vec<String> {
    let mut v: Vec<String> = std::fs::read_dir(LOGS)
        .map(|rd| rd.flatten().filter_map(|e| e.file_name().to_string_lossy().strip_suffix(".access.log").map(str::to_string)).filter(|d| is_valid_domain(d)).collect())
        .unwrap_or_default();
    v.sort();
    v
}

fn today() -> chrono::NaiveDate {
    chrono::Local::now().date_naive()
}

static COLLECTING: std::sync::Mutex<()> = std::sync::Mutex::new(());

/// Bring the figures up to now; for one site, or for all and the firewall.
fn collect_now(only: Option<&str>) {
    let set = settings();
    if !set.enabled {
        return;
    }
    let _one = COLLECTING.lock().unwrap_or_else(|e| e.into_inner());
    let from = (today() - chrono::Days::new(u64::from(set.keep_days.max(1)) - 1)).to_string();
    let sites = match only {
        Some(s) => vec![s.to_string()],
        None => sites_with_logs().into_iter().chain([WAF.to_string()]).collect(),
    };
    for s in sites {
        let log = if s == WAF { super::waf::LOG.to_string() } else { format!("{LOGS}/{s}.access.log") };
        if let Err(e) = collect(&s, &log, &from, &set.exclude_ips) {
            tracing::warn!("plus: traffic of {s} could not be counted: {e}");
        }
    }
}

/// Forget days older than the settings say. The newest day of a site stays: it
/// knows how far the log has been read.
fn prune() {
    let from = (today() - chrono::Days::new(u64::from(settings().keep_days.max(1)) - 1)).to_string();
    for e in std::fs::read_dir(DIR).into_iter().flatten().flatten() {
        let site = e.file_name().to_string_lossy().to_string();
        let mut days = days_of(&site);
        days.pop();
        for d in days.into_iter().filter(|d| *d < from) {
            let _ = std::fs::remove_file(day_file(&site, &d));
        }
    }
}

pub async fn collect_loop() {
    let mut n = 0u32;
    loop {
        let _ = tokio::task::spawn_blocking(move || {
            collect_now(None);
            if n % 60 == 0 {
                prune();
            }
        })
        .await;
        n = n.wrapping_add(1);
        tokio::time::sleep(std::time::Duration::from_secs(60)).await;
    }
}

/// The site is gone, and its log with it.
pub fn forget(domain: &str) {
    if is_valid_domain(domain) {
        let _one = COLLECTING.lock().unwrap_or_else(|e| e.into_inner());
        let _ = std::fs::remove_dir_all(format!("{DIR}/{domain}"));
    }
}

pub fn rename(old: &str, new: &str) {
    let _one = COLLECTING.lock().unwrap_or_else(|e| e.into_inner());
    let _ = std::fs::rename(format!("{DIR}/{old}"), format!("{DIR}/{new}"));
}

// ── Reports ─────────────────────────────────────────────────────────────────

#[derive(Deserialize)]
struct Range {
    from: Option<String>,
    to: Option<String>,
    /// Instead of two dates: so many days, up to so many days ago. What day it is
    /// is for the server to say, whose time the logs are in.
    days: Option<u32>,
    back: Option<u32>,
}

impl Range {
    /// Every day from the first to the last, and the same number before them.
    fn days(&self) -> Result<(Vec<String>, Vec<String>), ApiErr> {
        let bad = |m: &str| err(StatusCode::BAD_REQUEST, m);
        let parse = |s: &Option<String>| match s.as_deref() {
            None | Some("") => Ok(today()),
            Some(d) => chrono::NaiveDate::parse_from_str(d, "%Y-%m-%d").map_err(|_| bad("日期不合法")),
        };
        let (from, to) = match self.days {
            Some(n) => {
                let to = today() - chrono::Duration::days(i64::from(self.back.unwrap_or(0).min(3660)));
                (to - chrono::Duration::days(i64::from(n.clamp(1, 366)) - 1), to)
            }
            None => (parse(&self.from)?, parse(&self.to)?),
        };
        let n = (to - from).num_days() + 1;
        if !(1..=366).contains(&n) {
            return Err(bad("日期范围要在 1～366 天之间，并且开始日期不晚于结束日期"));
        }
        let list = |start: chrono::NaiveDate| start.iter_days().take(n as usize).map(|d| d.to_string()).collect::<Vec<_>>();
        Ok((list(from), list(from - chrono::Duration::days(n))))
    }
}

fn totals(days: &[Brief]) -> serde_json::Value {
    let (mut s, mut v, mut a) = (Sum::default(), Distinct::default(), Distinct::default());
    for d in days {
        d.hours.values().for_each(|h| s.plus(h));
        v.merge(&d.visitors);
        a.merge(&d.addresses);
    }
    serde_json::json!({ "requests": s.r, "pv": s.p, "uv": v.count(), "ip": a.count(), "bytes": s.b, "spider": s.s, "errors": s.e })
}

fn briefs(site: &str, days: &[String]) -> Vec<Brief> {
    days.iter().map(|d| std::fs::read(day_file(site, d)).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default()).collect()
}

fn hourly(d: &Brief) -> Vec<serde_json::Value> {
    (0..24u8)
        .map(|h| {
            let s = d.hours.get(&h).copied().unwrap_or_default();
            serde_json::json!({ "t": format!("{h:02}:00"), "requests": s.r, "pv": s.p, "bytes": s.b, "spider": s.s, "errors": s.e })
        })
        .collect()
}

/// How many of the 24 hours of a single day have begun, when that day is today.
fn begun(days: &[String]) -> Option<u32> {
    use chrono::Timelike;
    let now = chrono::Local::now();
    (days.len() == 1 && days[0] == now.date_naive().to_string()).then(|| now.hour() + 1)
}

/// By the hour for a single day, by the day for more.
fn series(names: &[String], days: &[Brief]) -> Vec<serde_json::Value> {
    if let [one] = days {
        return hourly(one);
    }
    names
        .iter()
        .zip(days)
        .map(|(n, d)| {
            let mut t = totals(std::slice::from_ref(d));
            t["t"] = n.as_str().into();
            t
        })
        .collect()
}

fn top(m: &HashMap<String, Sum>) -> Vec<serde_json::Value> {
    let mut v: Vec<_> = m.iter().collect();
    v.sort_by(|a, b| b.1.r.cmp(&a.1.r).then(a.0.cmp(b.0)));
    v.into_iter().take(100).map(|(k, s)| serde_json::json!({ "name": k, "requests": s.r, "pv": s.p, "bytes": s.b, "errors": s.e })).collect()
}

fn ranked(m: &Counts) -> Vec<serde_json::Value> {
    let mut v: Vec<_> = m.iter().collect();
    v.sort_by(|a, b| b.1.cmp(a.1).then(a.0.cmp(b.0)));
    v.into_iter().take(100).map(|(k, n)| serde_json::json!({ "name": k, "count": n })).collect()
}

/// The busiest addresses, and where they are from.
fn top_ips(m: &HashMap<String, Sum>) -> Vec<serde_json::Value> {
    let mut v = top(m);
    super::geo::mark(&mut v, "name");
    v
}

/// Different visitors in the last ten minutes, requests a second in the last one.
fn live(site: &str) -> (usize, f64) {
    let text = super::tail_file(&format!("{LOGS}/{site}.access.log"), 1024 * 1024);
    let now = chrono::Utc::now().timestamp();
    let (mut who, mut last) = (std::collections::HashSet::new(), 0u32);
    for q in text.lines().rev().filter_map(Req::parse) {
        let Some(age) = q.at().map(|t| now - t) else { continue };
        if age > 600 {
            break;
        }
        last += u32::from(age < 60);
        if q.is_page() {
            who.insert((q.ip, q.ua));
        }
    }
    (who.len(), f64::from((f64::from(last) / 6.0).round() as u32) / 10.0)
}

fn known_site(domain: &str) -> Result<(), ApiErr> {
    if is_valid_domain(domain) { Ok(()) } else { Err(err(StatusCode::BAD_REQUEST, "域名不合法")) }
}

/// Reading and adding up files is not for the threads that answer requests.
async fn blocking<T: Send + 'static>(f: impl FnOnce() -> T + Send + 'static) -> Result<T, ApiErr> {
    tokio::task::spawn_blocking(f).await.map_err(|_| err(StatusCode::INTERNAL_SERVER_ERROR, "统计时出错"))
}

async fn overview(Query(r): Query<Range>) -> Result<Json<serde_json::Value>, ApiErr> {
    let (days, _) = r.days()?;
    blocking(move || {
        collect_now(None);
        let (mut rows, mut all) = (Vec::new(), Vec::new());
        for s in sites_with_logs() {
            let b = briefs(&s, &days);
            let mut row = totals(&b);
            row["qps"] = live(&s).1.into();
            row["slow_secs"] = super::vhost::load(&s).map_or(0, |c| c.slow_secs).into();
            row["domain"] = s.into();
            rows.push(row);
            all.extend(b);
        }
        Json(serde_json::json!({ "from": days.first(), "to": days.last(), "totals": totals(&all), "sites": rows, "settings": settings() }))
    })
    .await
}

async fn site(Path(domain): Path<String>, Query(r): Query<Range>) -> Result<Json<serde_json::Value>, ApiErr> {
    known_site(&domain)?;
    let (days, before) = r.days()?;
    blocking(move || {
        collect_now(Some(&domain));
        let mut sum = Day::default();
        let mut by_day = Vec::new();
        for d in &days {
            let one = load_day(&domain, d);
            if days.len() > 1 && !one.hours.is_empty() {
                by_day.push(serde_json::json!({ "day": d, "status": one.status, "clients": one.clients, "spiders": one.spiders }));
            }
            sum.merge(&one);
        }
        let (now, prev) = (briefs(&domain, &days), briefs(&domain, &before));
        let (active, qps) = live(&domain);
        Json(serde_json::json!({
            "from": days.first(), "to": days.last(), "begun": begun(&days), "totals": totals(&now), "prev": totals(&prev),
            "series": series(&days, &now), "prev_series": series(&before, &prev),
            "days": by_day, "status": ranked(&sum.status), "clients": ranked(&sum.clients), "devices": ranked(&sum.devices),
            "spiders": ranked(&sum.spiders), "refs": ranked(&sum.refs), "regions": ranked(&sum.regions), "geo": super::geo::dbs().is_some(), "ips": top_ips(&sum.ips), "uris": top(&sum.uris),
            "active": active, "qps": qps, "slow_secs": super::vhost::load(&domain).map_or(0, |c| c.slow_secs), "settings": settings(),
        }))
    })
    .await
}

/// What the firewall stopped, beside all requests of the sites.
async fn waf_report(Query(r): Query<Range>) -> Result<Json<serde_json::Value>, ApiErr> {
    let (days, _) = r.days()?;
    blocking(move || {
        collect_now(None);
        let mut sum = Day::default();
        days.iter().for_each(|d| sum.merge(&load_day(WAF, d)));
        let hits = briefs(WAF, &days);
        let sites: Vec<Vec<Brief>> = sites_with_logs().iter().map(|s| briefs(s, &days)).collect();
        // All sites together, day by day.
        let all: Vec<Brief> = (0..days.len())
            .map(|i| {
                let mut b = Brief::default();
                for h in sites.iter().flat_map(|s| &s[i].hours) {
                    b.hours.entry(*h.0).or_default().plus(h.1);
                }
                b
            })
            .collect();
        let count = |v: &[Brief]| v.iter().flat_map(|d| d.hours.values()).map(|h| h.r).sum::<u64>();
        Json(serde_json::json!({
            "from": days.first(), "to": days.last(), "begun": begun(&days), "requests": count(&all), "blocked": count(&hits), "addresses": sum.addresses.count(),
            "series": series(&days, &all), "blocked_series": series(&days, &hits),
            "reasons": ranked(&sum.status), "sites": ranked(&sum.clients), "regions": ranked(&sum.regions), "geo": super::geo::dbs().is_some(), "ips": top_ips(&sum.ips), "uris": top(&sum.uris),
            "counting": settings().enabled,
        }))
    })
    .await
}

#[derive(Deserialize)]
struct LogQuery {
    kind: Option<String>,
    q: Option<String>,
    limit: Option<usize>,
}

/// The latest requests of a site, as logged.
async fn log(Path(domain): Path<String>, Query(q): Query<LogQuery>) -> Result<Json<serde_json::Value>, ApiErr> {
    known_site(&domain)?;
    let limit = q.limit.unwrap_or(200).min(1000);
    let want = q.q.unwrap_or_default().trim().to_lowercase();
    let kind = q.kind.unwrap_or_default();
    blocking(move || {
        let hit = |f: &[&str]| want.is_empty() || f.iter().any(|x| x.to_lowercase().contains(&want));
        let mut rows: Vec<serde_json::Value> = if kind == "slow" {
            let text = super::tail_file(super::vhost::SLOW_LOG, 4 * 1024 * 1024);
            text.lines()
                .rev()
                .filter_map(|l| {
                    let f: Vec<&str> = l.split('\t').collect();
                    (f.len() >= 9 && f[8] == domain && hit(&[f[1], f[4]])).then(|| serde_json::json!({ "time": f[0], "ip": f[1], "method": f[3], "uri": f[4], "status": f[5], "secs": f[6], "upstream": f[7] }))
                })
                .take(limit)
                .collect()
        } else {
            let text = super::tail_file(&format!("{LOGS}/{domain}.access.log"), 4 * 1024 * 1024);
            text.lines()
                .rev()
                .filter_map(Req::parse)
                .filter(|r| match kind.as_str() {
                    "error" => r.status >= 400,
                    "spider" => spider(r.ua).is_some(),
                    _ => true,
                })
                .filter(|r| hit(&[r.ip, r.uri, r.ua, r.referer]))
                .take(limit)
                .map(|r| serde_json::json!({ "time": r.time, "ip": r.ip, "method": r.method, "uri": r.uri, "status": r.status.to_string(), "bytes": r.bytes, "referer": r.referer, "ua": r.ua, "spider": spider(r.ua) }))
                .collect()
        };
        super::geo::mark(&mut rows, "ip");
        Json(serde_json::json!({ "rows": rows }))
    })
    .await
}

async fn settings_put(Json(mut s): Json<Settings>) -> Result<Json<serde_json::Value>, ApiErr> {
    let bad = |m: &str| err(StatusCode::BAD_REQUEST, m);
    if !(1..=366).contains(&s.keep_days) {
        return Err(bad("数据保留天数要在 1～366 之间"));
    }
    s.exclude_ips.retain(|i| !i.trim().is_empty());
    if s.exclude_ips.len() > 500 || s.exclude_ips.iter().any(|i| i.parse::<std::net::IpAddr>().is_err()) {
        return Err(bad("不统计的 IP 每行填一个地址（不支持网段），最多 500 个"));
    }
    let body = serde_json::to_string_pretty(&s).unwrap_or_default();
    super::write_atomic(&settings_path(), body.as_bytes(), 0o600).map_err(|e| err(StatusCode::UNPROCESSABLE_ENTITY, &e))?;
    Ok(Json(serde_json::json!({ "ok": true, "settings": s })))
}

async fn settings_get() -> Json<Settings> {
    Json(settings())
}

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/plus/monitor", get(overview))
        .route("/plus/monitor/settings", get(settings_get).put(settings_put))
        .route("/plus/monitor/site/{domain}", get(site))
        .route("/plus/monitor/site/{domain}/log", get(log))
        .route("/plus/waf/report", get(waf_report))
}

#[cfg(test)]
mod tests {
    use super::*;

    const CHROME: &str = "Mozilla/5.0 (Windows NT 10.0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36";

    fn line(ip: &str, uri: &str, status: u16, referer: &str, ua: &str) -> String {
        format!("{ip} - - [28/Dec/2026:03:35:00 +0000] \"GET {uri} HTTP/1.1\" {status} 120 \"{referer}\" \"{ua}\"")
    }

    #[test]
    fn a_combined_line_is_taken_apart() {
        let l = line("1.2.3.4", "/a?b=1", 200, "-", CHROME);
        let q = Req::parse(&l).unwrap();
        assert_eq!((q.ip, q.method, q.uri, q.path(), q.status, q.bytes), ("1.2.3.4", "GET", "/a?b=1", "/a", 200, 120));
        assert_eq!(q.when(), Some(("2026-12-28".into(), 3)));
        assert_eq!(q.at(), Some(1798428900));
        // What a port scanner sends has no method and path at all.
        let l = "1.2.3.4 - - [28/Dec/2026:03:35:00 +0000] \"\\x16\\x03\\x01\" 400 157 \"-\" \"-\"";
        assert_eq!(Req::parse(l).map(|q| (q.status, q.uri)), Some((400, "")));
        assert!(Req::parse("half a li").is_none());
    }

    #[test]
    fn pages_visitors_and_crawlers_are_told_apart() {
        let mut d = Day::default();
        for l in [
            line("1.1.1.1", "/", 200, "-", CHROME),
            line("1.1.1.1", "/app.js", 200, "https://a.com/", CHROME),
            line("1.1.1.1", "/about", 200, "https://www.a.com/", CHROME),
            line("2.2.2.2", "/", 200, "https://www.baidu.com/s?wd=x", CHROME),
            line("3.3.3.3", "/", 200, "-", "Mozilla/5.0 (compatible; Baiduspider/2.0; +http://www.baidu.com/search/spider.html)"),
            line("4.4.4.4", "/", 200, "-", "curl/8.5.0"),
            line("2.2.2.2", "/none", 404, "-", CHROME),
        ] {
            d.add(3, &Req::parse(&l).unwrap(), "a.com");
        }
        let h = d.hours[&3];
        assert_eq!((h.r, h.p, h.s, h.e), (7, 3, 1, 1));
        assert_eq!((d.visitors.count(), d.addresses.count()), (2, 2));
        assert_eq!(d.refs, Counts::from([("直接访问".into(), 1), ("www.baidu.com".into(), 1)]));
        assert_eq!(d.spiders, Counts::from([("百度".into(), 1)]));
        assert_eq!(d.clients["Chrome"], 5);
        assert_eq!(d.uris["/"].r, 4);
    }

    #[test]
    fn different_things_are_counted_closely_and_never_twice() {
        let (mut a, mut b) = (Distinct::default(), Distinct::default());
        (0..60_000).for_each(|i| a.add(&i.to_string()));
        (30_000..90_000).for_each(|i| b.add(&i.to_string()));
        a.merge(&b);
        assert!((86_000..94_000).contains(&a.count()), "{}", a.count());
        let mut few = Distinct::default();
        (0..50).chain(0..50).for_each(|i| few.add(&i.to_string()));
        assert_eq!(few.count(), 50);
        assert_eq!(Distinct::default().count(), 0);
    }

    #[test]
    fn a_log_is_followed_through_rotation_and_half_written_lines() {
        let dir = std::env::temp_dir().join(format!("dpplus-mon-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let p = dir.join("x.log").to_str().unwrap().to_string();
        let text = |r: &Option<(Vec<u8>, Pos)>| r.as_ref().map(|(b, _)| String::from_utf8(b.clone()).unwrap());
        assert!(next_lines(&p, Pos::default()).is_none());
        std::fs::write(&p, "one\ntwo\nthr").unwrap();
        let r = next_lines(&p, Pos::default());
        assert_eq!(text(&r).unwrap(), "one\ntwo\n");
        let pos = r.unwrap().1;
        assert!(next_lines(&p, pos).is_none(), "the third line is not finished");
        use std::io::Write;
        std::fs::OpenOptions::new().append(true).open(&p).unwrap().write_all(b"ee\n").unwrap();
        std::fs::rename(&p, format!("{p}.1")).unwrap();
        std::fs::write(&p, "four\n").unwrap();
        let r = next_lines(&p, pos);
        assert_eq!(text(&r).unwrap(), "three\n");
        let r = next_lines(&p, r.unwrap().1);
        assert_eq!(text(&r).unwrap(), "four\n");
        let pos = r.unwrap().1;
        assert!(next_lines(&p, pos).is_none());
        // Emptied in place.
        std::fs::write(&p, "5\n").unwrap();
        assert_eq!(text(&next_lines(&p, pos)).unwrap(), "5\n");
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn a_range_comes_with_the_one_before_it() {
        let r = |a: &str, b: &str| Range { from: Some(a.into()), to: Some(b.into()), days: None, back: None }.days();
        let (now, before) = r("2026-03-01", "2026-03-02").unwrap();
        assert_eq!((now, before), (vec!["2026-03-01".into(), "2026-03-02".into()], vec!["2026-02-27".to_string(), "2026-02-28".to_string()]));
        let week = Range { from: None, to: None, days: Some(7), back: Some(1) }.days().unwrap().0;
        assert_eq!((week.len(), week[6].clone()), (7, (today() - chrono::Days::new(1)).to_string()));
        assert!(r("2026-03-02", "2026-03-01").is_err());
        assert!(r("2020-01-01", "2026-03-01").is_err());
        assert!(r("../../etc", "2026-03-01").is_err());
    }

    #[test]
    fn the_long_lists_stay_short_and_keep_the_busiest() {
        let mut m: HashMap<String, u64> = (0..=(TOP as u64 * 2)).map(|i| (i.to_string(), i)).collect();
        trim(&mut m, |v| *v);
        assert_eq!(m.len(), TOP);
        assert!(m.contains_key(&(TOP * 2).to_string()) && !m.contains_key("5"));
    }
}
