//! Addresses behind the host names that traffic is passed on to.
//!
//! nginx looks a name up once, when it reads its configuration. A name that
//! does not resolve at that moment makes it refuse the whole configuration, so
//! that no site on the node comes up after a reboot; a name that later points
//! elsewhere is not noticed at all. So nginx is only ever given addresses, and
//! this module keeps them current. The last known ones are kept on disk and
//! stay in use for as long as nothing better is known.

use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::net::{IpAddr, SocketAddr};
use std::sync::{Mutex, OnceLock};
use std::time::Duration;

/// An address is dropped when no answer has held it for this long. Some names
/// give a different part of their addresses each time; those all stay.
const FORGET_SECS: i64 = 180;
const MAX_ADDRS: usize = 16;
/// A name nothing uses is forgotten after this long: used again much later, its
/// old addresses may be somebody else's.
const UNUSED_SECS: i64 = 86400;

/// Host name → address → when an answer last held it.
type Table = HashMap<String, BTreeMap<IpAddr, i64>>;

fn file() -> String {
    format!("{}/names.json", super::VAR)
}

fn table() -> &'static Mutex<Table> {
    static T: OnceLock<Mutex<Table>> = OnceLock::new();
    T.get_or_init(|| Mutex::new(std::fs::read(file()).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default()))
}

/// The name in `host`, `host:port`; `None` when it is an address already.
pub fn host_of(addr: &str) -> Option<String> {
    if addr.starts_with('[') || addr.matches(':').count() > 1 {
        return None;
    }
    let h = addr.split(':').next().unwrap_or("").to_ascii_lowercase();
    (!h.is_empty() && h.parse::<IpAddr>().is_err()).then_some(h)
}

/// The addresses to use for a name; empty when none has ever been found.
pub fn known(host: &str) -> Vec<IpAddr> {
    table().lock().ok().and_then(|t| t.get(host).map(|m| m.keys().take(MAX_ADDRS).copied().collect())).unwrap_or_default()
}

/// `authority` as nginx should be told it: one `address:port` for every address
/// of the name, or the text itself when there is nothing to put in its place.
pub fn sockets(authority: &str, port: u16) -> Vec<String> {
    let port = authority.rsplit_once(':').and_then(|(_, p)| p.parse().ok()).unwrap_or(port);
    let ips = host_of(authority).map(|h| known(&h)).unwrap_or_default();
    if ips.is_empty() { vec![authority.to_string()] } else { ips.into_iter().map(|ip| SocketAddr::new(ip, port).to_string()).collect() }
}

/// Take in one answer. Returns whether the addresses to use changed.
fn take_in(seen: &mut BTreeMap<IpAddr, i64>, answer: &[IpAddr], now: i64) -> bool {
    if answer.is_empty() {
        return false;
    }
    let before: Vec<IpAddr> = seen.keys().copied().collect();
    for ip in answer {
        seen.insert(*ip, now);
    }
    seen.retain(|_, at| now - *at < FORGET_SECS);
    !seen.keys().eq(before.iter())
}

/// Leave out addresses this host cannot reach anyway.
fn reachable(mut ips: Vec<IpAddr>, has_v6: bool) -> Vec<IpAddr> {
    if ips.iter().any(|i| i.is_ipv4()) {
        ips.retain(|i| i.is_ipv4() || (has_v6 && !i.is_loopback()));
    }
    ips
}

/// Look the names up and remember what they stand for.
pub async fn learn(hosts: BTreeSet<String>) {
    if hosts.is_empty() {
        return;
    }
    // Only picks a route, nothing is sent.
    let has_v6 = std::net::UdpSocket::bind("[::]:0").and_then(|s| s.connect("[2001:4860:4860::8888]:53")).is_ok();
    let mut set = tokio::task::JoinSet::new();
    for h in hosts {
        set.spawn(async move {
            let ips: Vec<IpAddr> = match tokio::time::timeout(Duration::from_secs(5), tokio::net::lookup_host((h.clone(), 0))).await {
                Ok(Ok(l)) => l.map(|a| a.ip()).collect(),
                _ => Vec::new(),
            };
            (h, ips)
        });
    }
    let mut changed = false;
    while let Some(r) = set.join_next().await {
        let Ok((h, ips)) = r else { continue };
        let ips = reachable(ips, has_v6);
        if ips.is_empty() {
            continue;
        }
        if let Ok(mut t) = table().lock() {
            changed |= take_in(t.entry(h).or_default(), &ips, chrono::Utc::now().timestamp());
        }
    }
    if changed {
        store();
    }
}

fn store() {
    let body = table().lock().ok().and_then(|t| serde_json::to_vec(&*t).ok());
    if let Some(Err(e)) = body.map(|b| super::write_atomic(&file(), &b, 0o600)) {
        tracing::warn!("plus: {e}");
    }
}

/// Drop names that are not in use any more. Returns whether there were any.
fn forget(t: &mut Table, used: &BTreeSet<String>, now: i64) -> bool {
    let before = t.len();
    t.retain(|h, m| used.contains(h) || m.values().any(|at| now - *at < UNUSED_SECS));
    t.len() != before
}

/// Keep the addresses, and the nginx files that hold them, current.
pub async fn watch_loop() {
    tokio::time::sleep(Duration::from_secs(5)).await;
    let mut said = String::new();
    loop {
        let mut hosts = super::edge::names();
        hosts.extend(super::vhost::names());
        if table().lock().is_ok_and(|mut t| forget(&mut t, &hosts, chrono::Utc::now().timestamp())) {
            store();
        }
        if !hosts.is_empty() {
            learn(hosts).await;
            let mut wrong = super::edge::follow().await;
            wrong.extend(super::vhost::follow().await);
            let wrong = wrong.join("\n");
            if wrong != said && !wrong.is_empty() {
                tracing::error!("plus: could not bring nginx up to date with the addresses of its backends: {wrong}");
            }
            said = wrong;
        }
        tokio::time::sleep(Duration::from_secs(30)).await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ip(s: &str) -> IpAddr {
        s.parse().unwrap()
    }

    #[test]
    fn a_moved_name_is_followed_and_a_failed_lookup_changes_nothing() {
        let mut seen = BTreeMap::new();
        assert!(take_in(&mut seen, &[ip("192.0.2.1")], 1000));
        assert!(!take_in(&mut seen, &[ip("192.0.2.1")], 1030));
        assert!(!take_in(&mut seen, &[], 9_000_000), "DNS is down: keep what is known");
        // Moved: the new address counts at once, the old one goes a little later.
        assert!(take_in(&mut seen, &[ip("192.0.2.2")], 1060));
        assert_eq!(seen.len(), 2);
        assert!(!take_in(&mut seen, &[ip("192.0.2.2")], 1090));
        assert!(take_in(&mut seen, &[ip("192.0.2.2")], 1030 + FORGET_SECS));
        assert_eq!(seen.keys().copied().collect::<Vec<_>>(), [ip("192.0.2.2")]);
    }

    #[test]
    fn a_name_that_answers_in_turns_settles() {
        let mut seen = BTreeMap::new();
        let pool = [ip("192.0.2.1"), ip("192.0.2.2"), ip("192.0.2.3")];
        let changes = (0..30).filter(|i| take_in(&mut seen, &[pool[i % 3]], 1000 + *i as i64 * 30)).count();
        assert_eq!(changes, 3);
    }

    #[test]
    fn a_name_nothing_uses_is_forgotten_in_time() {
        let at = |t: i64| BTreeMap::from([(ip("192.0.2.1"), t)]);
        let mut t = Table::from([("used.test".into(), at(1)), ("gone.test".into(), at(1)), ("just-saved.test".into(), at(UNUSED_SECS))]);
        let used = BTreeSet::from(["used.test".to_string()]);
        assert!(forget(&mut t, &used, UNUSED_SECS + 5) && !t.contains_key("gone.test"));
        assert!(t.contains_key("used.test"), "DNS may have been down for days");
        assert!(t.contains_key("just-saved.test") && !forget(&mut t, &used, UNUSED_SECS + 5));
    }

    #[test]
    fn names_are_told_from_addresses() {
        assert_eq!(host_of("Origin.example.com:8080").as_deref(), Some("origin.example.com"));
        assert_eq!(host_of("app").as_deref(), Some("app"));
        for a in ["10.0.0.2", "10.0.0.2:80", "[2001:db8::1]:80", "2001:db8::1", ""] {
            assert_eq!(host_of(a), None, "{a}");
        }
        assert_eq!(sockets("10.0.0.2:81", 80), ["10.0.0.2:81"]);
        assert_eq!(sockets("never-looked-up.example.com", 80), ["never-looked-up.example.com"]);
        assert_eq!(reachable(vec![ip("::1"), ip("127.0.0.1"), ip("2001:db8::1")], true), [ip("127.0.0.1"), ip("2001:db8::1")]);
        assert_eq!(reachable(vec![ip("127.0.0.1"), ip("2001:db8::1")], false), [ip("127.0.0.1")]);
    }
}
