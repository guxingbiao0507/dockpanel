//! Adding a node to a panel that has no domain name.
//!
//! Such a panel answers with a certificate it signed itself. A node checks the
//! panel's certificate like any other client, so it could never report in and
//! stayed "pending". The command that adds the node now names the panel's public
//! key: the download of the installer and every report after it are accepted from
//! that key and from no other. Nothing is told to skip the check.
//!
//! The same command can be had again for a node that already exists ([`rejoin`]):
//! deleting it to add it anew would take its sites, databases and backups off the
//! panel's records with it.

use std::net::IpAddr;

use axum::{
    extract::{Path, State},
    http::{HeaderMap, StatusCode},
    routing::post,
    Json, Router,
};
use base64::Engine;
use serde_json::json;
use sha2::{Digest, Sha256};
use uuid::Uuid;

use super::{audit, R};
use crate::auth::AdminUser;
use crate::error::{err, internal_error};
use crate::services::secrets_crypto::decrypt_credential_or_legacy;
use crate::AppState;

const CERT: &str = "/etc/dockpanel/ssl/panel.crt";

/// The address in `https://host:port`, and its host when that is an IP.
fn parse(url: &str) -> Option<Option<IpAddr>> {
    let rest = url.strip_prefix("https://")?;
    // It ends up in a shell command.
    if rest.is_empty() || rest.len() > 260 || !rest.bytes().all(|b| b.is_ascii_alphanumeric() || b".:-[]".contains(&b)) {
        return None;
    }
    let host = match rest.strip_prefix('[') {
        Some(r) => r.split(']').next().unwrap_or(""),
        None => rest.split(':').next().unwrap_or(""),
    };
    Some(host.parse().ok())
}

/// Where the administrator is using the panel right now, when nodes can use it too.
pub fn address(headers: &HeaderMap) -> Option<String> {
    let origin = headers.get("origin")?.to_str().ok()?;
    match parse(origin)? {
        Some(ip) if ip.is_loopback() || ip.is_unspecified() => None,
        None if origin.starts_with("https://localhost") => None,
        _ => Some(origin.to_string()),
    }
}

/// `sha256//…` over the public key in a PEM from `openssl x509 -pubkey`: the form
/// `curl --pinnedpubkey` takes.
fn pin_of(public_key_pem: &str) -> Option<String> {
    let b64 = &base64::engine::general_purpose::STANDARD;
    let body = public_key_pem.split_once("-----BEGIN PUBLIC KEY-----")?.1.split_once("-----END PUBLIC KEY-----")?.0;
    let der = b64.decode(body.split_whitespace().collect::<String>()).ok().filter(|d| !d.is_empty())?;
    Some(format!("sha256//{}", b64.encode(Sha256::digest(&der))))
}

async fn panel_pin() -> Option<String> {
    let out = tokio::time::timeout(
        std::time::Duration::from_secs(10),
        tokio::process::Command::new("openssl").args(["x509", "-in", CERT, "-noout", "-pubkey"]).kill_on_drop(true).output(),
    ).await.ok()?.ok()?;
    pin_of(&String::from_utf8_lossy(&out.stdout))
}

fn with_pin(script: &str, pin: &str) -> String {
    script
        .replace("curl -sSL ", &format!("curl -kfsSL --pinnedpubkey '{pin}' "))
        .replace("--token ", &format!("--panel-pin '{pin}' \\\n  --token "))
}

/// The add-a-node command, with the panel's key in it when the panel is reached by
/// IP. By name, it has a certificate everybody can check.
pub async fn finish(script: String, panel_url: Option<&str>) -> String {
    if panel_url.is_some_and(|u| !matches!(parse(u), Some(Some(_)))) {
        return script;
    }
    match panel_pin().await {
        Some(pin) => with_pin(&script, &pin),
        None => script,
    }
}

/// The command for a node that is already on record. It carries the token the node
/// has now, so asking for it disturbs nothing until it is run.
async fn rejoin(State(state): State<AppState>, AdminUser(claims): AdminUser, headers: HeaderMap, Path(id): Path<Uuid>) -> R {
    let (name, token, local): (String, String, bool) =
        sqlx::query_as("SELECT name, agent_token, is_local FROM servers WHERE id = $1 AND user_id = $2")
            .bind(id).bind(claims.sub).fetch_optional(&state.db).await
            .map_err(|e| internal_error("rejoin", e))?
            .ok_or_else(|| err(StatusCode::NOT_FOUND, "没有这个节点"))?;
    if local {
        return Err(err(StatusCode::BAD_REQUEST, "本机不需要接入命令"));
    }
    let token = decrypt_credential_or_legacy(&token, &state.config.jwt_secret);
    // It goes into a shell command. One that cannot be decrypted comes back as it is stored.
    if token.len() > 64 || token.is_empty() || !token.bytes().all(|b| b.is_ascii_hexdigit() || b == b'-') {
        return Err(err(StatusCode::CONFLICT, "这个节点的接入令牌读不出来，可能是面板的密钥换过"));
    }
    // A server that was reinstalled has a new certificate, which would be refused.
    // One that is reporting keeps its own: without it the panel could not reach it.
    let cleared = sqlx::query("UPDATE servers SET cert_fingerprint = NULL WHERE id = $1 AND status <> 'online' AND cert_fingerprint IS NOT NULL")
        .bind(id).execute(&state.db).await.map_err(|e| internal_error("rejoin", e))?;
    if cleared.rows_affected() > 0 {
        state.agents.invalidate(id).await;
    }
    let base = state.config.base_url.trim().trim_end_matches('/');
    let url = if base.is_empty() { address(&headers) } else { Some(base.to_string()) };
    let to = url.as_deref().unwrap_or("https://PANEL-ADDRESS");
    let script = format!("curl -sSL {to}/install-agent.sh | sudo bash -s -- \\\n  --panel-url {to} \\\n  --token {token} \\\n  --server-id {id}");
    audit(&state, &claims, Some(id), "plus.server.rejoin", "server", &name).await;
    Ok(Json(json!({ "name": name, "install_script": finish(script, url.as_deref()).await, "placeholder": url.is_none() })))
}

pub fn router() -> Router<AppState> {
    Router::new().route("/api/plus/servers/{id}/rejoin", post(rejoin))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_address_in_use_is_offered_only_when_a_node_could_use_it() {
        let a = |o: &str| {
            let mut h = HeaderMap::new();
            h.insert("origin", o.parse().unwrap());
            address(&h)
        };
        for good in ["https://10.0.0.5:8443", "https://panel.example.com", "https://[2001:db8::1]:8443"] {
            assert_eq!(a(good).as_deref(), Some(good));
        }
        for bad in ["null", "http://10.0.0.5", "https://", "https://127.0.0.1:18443", "https://localhost:8443", "https://[::1]:8443", "https://a.example/$(id)", "https://a.example';id;'", "https://a b"] {
            assert_eq!(a(bad), None, "{bad}");
        }
        assert_eq!(address(&HeaderMap::new()), None);
    }

    #[test]
    fn the_pin_is_the_one_curl_checks() {
        // openssl pkey -pubin -outform der | openssl dgst -sha256 -binary | base64
        let pem = "-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEAGb9ECWmEzf6FQbrBZ9w7lshQhqowtrbLDFw4rXAxZuE=\n-----END PUBLIC KEY-----\n";
        let pin = pin_of(pem).unwrap();
        assert!(pin.starts_with("sha256//") && pin.len() == 52, "{pin}");
        assert_eq!(pin_of(""), None);
        assert_eq!(pin_of("-----BEGIN PUBLIC KEY-----\n\n-----END PUBLIC KEY-----"), None);
    }

    #[tokio::test]
    async fn a_panel_with_a_name_is_checked_the_ordinary_way() {
        let s = "curl -sSL https://p.example/install-agent.sh | sudo bash -s -- \\\n  --panel-url https://p.example \\\n  --token t \\\n  --server-id i";
        assert_eq!(finish(s.into(), Some("https://p.example")).await, s);
        assert_eq!(finish(s.into(), Some("http://10.0.0.5")).await, s);
        let p = with_pin(s, "sha256//x=");
        assert!(p.starts_with("curl -kfsSL --pinnedpubkey 'sha256//x=' https://p.example/") && p.contains("--panel-pin 'sha256//x=' \\\n  --token t "), "{p}");
    }
}
