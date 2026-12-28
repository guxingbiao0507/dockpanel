//! The visitor's address behind this fleet's own CDN and load-balancer nodes.
//!
//! A site reached through an edge node sees that node as the visitor: the
//! firewall's rate limit then counts everybody as one, and one blocked address
//! blocks the whole node. The panel tells every node which addresses its own
//! edge nodes send from, and nginx takes the visitor's address from `X-Real-IP`
//! for those peers only. The edge always overwrites that header, and anybody
//! else who sends one is ignored.

use std::collections::BTreeSet;
use std::net::IpAddr;

use axum::{http::StatusCode, routing::get, Json, Router};
use serde::Deserialize;

use super::{err, ApiErr};
use crate::routes::AppState;

const CONF: &str = "/etc/nginx/conf.d/dpplus-realip.conf";

/// Single addresses only, and never one that stands for "anybody" or this host.
fn usable(ip: &IpAddr) -> bool {
    !(ip.is_loopback() || ip.is_unspecified() || ip.is_multicast())
}

fn render(ips: &BTreeSet<IpAddr>) -> String {
    let mut s = String::from("# DockPanel Plus — managed by the panel, do not edit. The panel's own CDN / load-balancer nodes.\n");
    for ip in ips {
        s.push_str(&format!("set_real_ip_from {ip};\n"));
    }
    s.push_str("real_ip_header X-Real-IP;\n");
    s
}

pub fn trusted() -> BTreeSet<IpAddr> {
    let text = std::fs::read_to_string(CONF).unwrap_or_default();
    text.lines().filter_map(|l| l.strip_prefix("set_real_ip_from ")?.strip_suffix(';')?.parse().ok()).collect()
}

/// Whether visitors of the sites here arrive through this address.
pub fn is_own_node(ip: &IpAddr) -> bool {
    trusted().contains(ip)
}

/// The local address the kernel picks to reach `to`. Nothing is sent.
fn source_for(to: std::net::SocketAddr) -> Option<IpAddr> {
    let s = std::net::UdpSocket::bind(if to.is_ipv4() { "0.0.0.0:0" } else { "[::]:0" }).ok()?;
    s.connect(to).ok()?;
    s.local_addr().ok().map(|a| a.ip()).filter(usable)
}

/// GET /plus/realip — the addresses this node's edge sites reach their backends
/// from, and the ones it trusts now.
async fn show() -> Json<serde_json::Value> {
    let mut sources = BTreeSet::new();
    // Names stand for the addresses nginx was given: with DNS down, the sites
    // behind this node are still to be told where their visitors come from.
    for addr in super::edge::backend_addrs().iter().flat_map(|a| super::names::sockets(a, 80)) {
        let found = tokio::time::timeout(std::time::Duration::from_secs(3), tokio::net::lookup_host(addr)).await;
        if let Ok(Ok(list)) = found {
            sources.extend(list.filter_map(source_for));
        }
    }
    Json(serde_json::json!({ "sources": sources, "trusted": trusted() }))
}

#[derive(Deserialize)]
struct Body {
    trusted: Vec<String>,
}

fn parse(list: &[String]) -> Result<BTreeSet<IpAddr>, String> {
    if list.len() > 1000 {
        return Err("节点地址太多".into());
    }
    list.iter().map(|s| s.parse::<IpAddr>().ok().filter(usable).ok_or_else(|| format!("不是可用的节点地址：{s}"))).collect()
}

/// PUT /plus/realip — replace the trusted addresses; an empty list removes the file.
async fn put(Json(b): Json<Body>) -> Result<Json<serde_json::Value>, ApiErr> {
    use crate::services::nginx as upstream;
    let want = parse(&b.trusted).map_err(|e| err(StatusCode::BAD_REQUEST, &e))?;
    let _guard = crate::site_lock::lock_site("dpplus-edge").await;
    if want.is_empty() {
        if std::fs::remove_file(CONF).is_ok() {
            let _ = upstream::reload().await;
        }
    } else {
        // Refused, and put back as it was, when the server's own configuration
        // already takes visitors' addresses from somewhere: that one wins.
        let none = super::CertPair::put("", "", "", "").map_err(|e| err(StatusCode::UNPROCESSABLE_ENTITY, &e))?;
        super::install_nginx(CONF, &render(&want), &none).await.map_err(|e| err(StatusCode::UNPROCESSABLE_ENTITY, &e))?;
    }
    // These are never turned away for where they are.
    super::waf::refresh().await;
    Ok(Json(serde_json::json!({ "ok": true, "trusted": want })))
}

pub fn router() -> Router<AppState> {
    Router::new().route("/plus/realip", get(show).put(put))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_single_real_addresses_can_be_trusted() {
        let ok = parse(&["203.0.113.7".into(), "10.0.0.5".into(), "2001:db8::1".into(), "10.0.0.5".into()]).unwrap();
        let conf = render(&ok);
        crate::plus::ngx::scan(&conf).expect("balanced");
        assert_eq!(conf.matches("set_real_ip_from ").count(), 3);
        assert!(conf.contains("set_real_ip_from 203.0.113.7;\n") && conf.ends_with("real_ip_header X-Real-IP;\n"));
        for bad in ["0.0.0.0/0", "10.0.0.0/8", "0.0.0.0", "::", "127.0.0.1", "::1", "224.0.0.1", "unix:", "1.2.3.4; } server {", ""] {
            assert!(parse(&[bad.to_string()]).is_err(), "{bad}");
        }
    }
}
