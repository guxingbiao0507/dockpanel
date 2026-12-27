//! Keeps three unattended upstream paths from destroying data they do not own:
//!
//! - injecting vault secrets replaced a site's whole `.env`;
//! - a failed site deploy restored the newest *recorded* backup, which can be
//!   weeks old, because the one taken right before the deploy is never recorded;
//! - deleting a mail domain deleted every DNS record of the same name, the
//!   website's own included.
//!
//! Upstream files only call in here; see the hook list in UPSTREAM-SYNC.md.

use std::collections::BTreeMap;

use serde_json::{json, Value};

use axum::http::StatusCode;

use crate::error::ApiError;
use crate::services::agent::{AgentError, AgentHandle};

// ── .env ────────────────────────────────────────────────────────────────

/// `PUT /nginx/env/{domain}` for secrets: changes the variables in `body.vars`
/// and leaves the rest of the file as it is. A file that cannot be read is not
/// written either.
pub async fn put_env(agent: &AgentHandle, path: &str, body: Value) -> Result<Value, AgentError> {
    let text = |v: &Value, k: &str| v.get(k).and_then(Value::as_str).map(str::to_string);
    let vars: Vec<(String, String)> = body
        .get("vars")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|v| Some((text(v, "key")?, text(v, "value")?)))
        .collect();
    let current = agent.get(path).await?;
    let raw = text(&current, "raw").ok_or_else(|| AgentError::Parse("the node did not return the current .env; it was left alone".into()))?;
    agent.put(path, json!({ "raw": merge_env(&raw, &vars) })).await
}

/// The variable a line assigns: (text before the name, name, text after `=`).
fn assignment(line: &str) -> Option<(&str, &str, &str)> {
    let (left, value) = line.split_once('=')?;
    let name = left.trim_end();
    let name = name.rsplit(char::is_whitespace).next()?;
    let start = left.find(name)?;
    let prefix = &left[..start];
    let valid = !name.is_empty() && !prefix.contains('#') && matches!(prefix.trim(), "" | "export");
    valid.then_some((prefix, name, value))
}

/// Whether a value starts a quote it does not close on the same line.
fn open_quote(value: &str) -> Option<char> {
    let q = value.trim_start().chars().next().filter(|c| matches!(c, '"' | '\''))?;
    let rest = &value.trim_start()[1..];
    (!closes(rest, q)).then_some(q)
}

fn closes(text: &str, quote: char) -> bool {
    let mut escaped = false;
    for c in text.chars() {
        match c {
            _ if escaped => escaped = false,
            '\\' if quote == '"' => escaped = true,
            c if c == quote => return true,
            _ => {}
        }
    }
    false
}

fn quoted(value: &str) -> String {
    let plain = |c: char| c.is_ascii_alphanumeric() || "_-./:@%+,=".contains(c);
    if value.chars().all(plain) {
        value.to_string()
    } else if !value.contains(['\'', '\n', '\r']) {
        format!("'{value}'")
    } else {
        let mut out = String::from("\"");
        for c in value.chars() {
            match c {
                '\n' => out.push_str("\\n"),
                '\r' => out.push_str("\\r"),
                '"' | '\\' | '$' => out.extend(['\\', c]),
                c => out.push(c),
            }
        }
        out + "\""
    }
}

/// `raw` with `vars` set: an existing assignment is changed where it stands, a
/// new one goes at the end, everything else is kept byte for byte.
fn merge_env(raw: &str, vars: &[(String, String)]) -> String {
    // A later duplicate wins, as it would in the file.
    let vars: BTreeMap<&str, &str> = vars
        .iter()
        .filter(|(k, _)| !k.is_empty() && !k.contains(['=', '\n', '\r', '#']) && !k.contains(char::is_whitespace))
        .map(|(k, v)| (k.as_str(), v.as_str()))
        .collect();
    let mut seen = std::collections::BTreeSet::new();
    let lines: Vec<&str> = raw.split_inclusive('\n').collect();
    let mut out = String::with_capacity(raw.len());
    let mut i = 0;
    while i < lines.len() {
        let line = lines[i];
        let mut end = i + 1;
        let Some((prefix, name, value)) = assignment(line) else {
            out.push_str(line);
            i = end;
            continue;
        };
        // A quoted value may run over several lines; they belong to this variable.
        // A quote that is never closed is a stray character, not a long value.
        if let Some(q) = open_quote(value) {
            if let Some(n) = lines[end..].iter().position(|l| closes(l, q)) {
                end += n + 1;
            }
        }
        match vars.get(name) {
            Some(v) => {
                seen.insert(name);
                out.push_str(&format!("{prefix}{name}={}", quoted(v)));
                let last = lines[end - 1];
                out.push_str(if last.ends_with("\r\n") { "\r\n" } else if last.ends_with('\n') { "\n" } else { "" });
            }
            None => lines[i..end].iter().for_each(|l| out.push_str(l)),
        }
        i = end;
    }
    for (k, v) in vars.iter().filter(|(k, _)| !seen.contains(**k)) {
        if !out.is_empty() && !out.ends_with('\n') {
            out.push('\n');
        }
        out.push_str(&format!("{k}={}\n", quoted(v)));
    }
    out
}

// ── failed site deploy ──────────────────────────────────────────────────

/// The archive made right before this deploy, the only one a failed deploy may
/// be rolled back to. `None` (nothing is restored) when it was not made.
pub fn pre_deploy_backup(created: &Result<Value, AgentError>) -> Option<(String,)> {
    match created {
        Ok(v) => v.get("filename").and_then(Value::as_str).map(|f| (f.to_string(),)),
        Err(e) => {
            tracing::warn!("Pre-deploy backup failed, the site's files will not be rolled back: {e}");
            None
        }
    }
}

// ── DNS of a deleted mail domain ────────────────────────────────────────

/// Whether the panel itself published this record for the mail domain (see
/// `prerequisites::mail::mail_records`). The address record is never claimed:
/// it is as likely the website's, and a leftover one does no harm.
pub fn is_mail_record(kind: &str, name: &str, content: &str, domain: &str) -> bool {
    let name = name.trim_end_matches('.').to_ascii_lowercase();
    let domain = domain.trim_end_matches('.').to_ascii_lowercase();
    let text = content.trim().trim_matches('"').replace("\" \"", "");
    match kind {
        "MX" if name == domain => {
            text.split_whitespace().last().is_some_and(|h| h.trim_end_matches('.').eq_ignore_ascii_case(&domain))
        }
        "TXT" if name == domain => {
            let words: Vec<&str> = text.split_whitespace().collect();
            let ip = |w: &str| w.strip_prefix("ip4:").or(w.strip_prefix("ip6:")).is_some();
            match words.as_slice() {
                ["v=spf1", "a", "mx", addr, "~all" | "-all"] | ["v=spf1", addr, "~all" | "-all"] => ip(addr),
                _ => false,
            }
        }
        "TXT" if name == format!("_dmarc.{domain}") => {
            text.eq_ignore_ascii_case(&format!("v=DMARC1; p=quarantine; rua=mailto:postmaster@{domain}"))
        }
        // The selector is the panel's own, whatever key it carries.
        "TXT" => name.ends_with(&format!("._domainkey.{domain}")),
        _ => false,
    }
}

/// [`is_mail_record`] for a record as Cloudflare lists it.
pub fn is_cf_mail_record(record: &Value, domain: &str) -> bool {
    let s = |k: &str| record.get(k).and_then(Value::as_str).unwrap_or("");
    is_mail_record(s("type"), s("name"), s("content"), domain)
}

/// The PowerDNS change that removes only the panel's mail records. PowerDNS
/// deletes per name and type, so the zone is read first and the other records
/// sharing one are written back; an unreadable zone is left alone.
pub async fn pdns_mail_cleanup(url: &str, key: &str, zone: &str, domain: &str, dkim: &str) -> Result<Value, String> {
    let resp = reqwest::Client::new()
        .get(format!("{url}/api/v1/servers/localhost/zones/{zone}"))
        .header("X-API-Key", key)
        .send()
        .await
        .and_then(|r| r.error_for_status())
        .map_err(|e| format!("could not read zone {zone}, no records were deleted: {e}"))?;
    let zone: Value = resp.json().await.map_err(|e| format!("could not read zone {zone}, no records were deleted: {e}"))?;
    Ok(json!({ "rrsets": pdns_changes(&zone, domain, dkim) }))
}

fn pdns_changes(zone: &Value, domain: &str, dkim: &str) -> Vec<Value> {
    let ours = [domain.to_string(), format!("_dmarc.{domain}"), format!("{dkim}._domainkey.{domain}")];
    let mut out = Vec::new();
    for set in zone.get("rrsets").and_then(Value::as_array).into_iter().flatten() {
        let s = |k: &str| set.get(k).and_then(Value::as_str).unwrap_or("");
        let (name, kind) = (s("name"), s("type"));
        if !ours.iter().any(|o| o.eq_ignore_ascii_case(name.trim_end_matches('.'))) {
            continue;
        }
        let records: &[Value] = set.get("records").and_then(Value::as_array).map_or(&[], Vec::as_slice);
        let keep: Vec<&Value> = records
            .iter()
            .filter(|r| !is_mail_record(kind, name, r.get("content").and_then(Value::as_str).unwrap_or(""), domain))
            .collect();
        if keep.len() == records.len() {
            continue;
        }
        out.push(if keep.is_empty() {
            json!({ "name": name, "type": kind, "changetype": "DELETE" })
        } else {
            json!({ "name": name, "type": kind, "changetype": "REPLACE", "ttl": set.get("ttl").cloned().unwrap_or(json!(300)), "records": keep })
        });
    }
    out
}

/// Whether whoever deletes a site was promised a backup first. Upstream deletes
/// even when that backup fails; the BaoTa-style page asks for this instead.
pub fn requires_backup(headers: &axum::http::HeaderMap) -> bool {
    headers.get("x-require-backup").is_some_and(|v| v == "1")
}

/// The answer when the promised backup failed: nothing has been deleted yet.
pub fn kept_without_backup(domain: &str, why: &str) -> ApiError {
    tracing::warn!("plus: {domain} was not deleted, its backup failed: {why}");
    let why: String = why.chars().take(300).collect();
    (StatusCode::CONFLICT, axum::Json(serde_json::json!({ "error": format!("删除前的备份没有成功，站点没有删除：{why}"), "code": "backup_failed" })))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn merge(raw: &str, vars: &[(&str, &str)]) -> String {
        let vars: Vec<_> = vars.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect();
        merge_env(raw, &vars)
    }

    #[test]
    fn handwritten_variables_and_comments_survive() {
        let raw = "# 手写\nAPP_NAME=shop\n\nDB_PASS=old # x\nexport TOKEN = a\nMODE=prod";
        assert_eq!(
            merge(raw, &[("DB_PASS", "new"), ("TOKEN", "b"), ("ADDED", "1")]),
            "# 手写\nAPP_NAME=shop\n\nDB_PASS=new\nexport TOKEN=b\nMODE=prod\nADDED=1\n"
        );
    }

    #[test]
    fn nothing_to_set_changes_nothing() {
        for raw in ["", "A=1", "A=1\r\nB='x\ny'\r\n", "#A=1\n", "junk\n=3\n"] {
            assert_eq!(merge(raw, &[]), raw);
        }
    }

    #[test]
    fn commented_out_and_similar_names_are_left_alone() {
        assert_eq!(merge("#KEY=1\nKEY2=2\nMY_KEY=3\n", &[("KEY", "9")]), "#KEY=1\nKEY2=2\nMY_KEY=3\nKEY=9\n");
    }

    #[test]
    fn a_value_over_several_lines_is_one_variable() {
        let raw = "CERT=\"-----BEGIN\nKEY=inside\nEND\"\nKEY=1\n";
        assert_eq!(merge(raw, &[("KEY", "2")]), "CERT=\"-----BEGIN\nKEY=inside\nEND\"\nKEY=2\n");
        assert_eq!(merge(raw, &[("CERT", "x")]), "CERT=x\nKEY=1\n");
        // 没有收尾的引号只当普通字符，不能把后面的变量吞掉
        assert_eq!(merge("A=\"oops\nB=2\n", &[("A", "1")]), "A=1\nB=2\n");
    }

    #[test]
    fn duplicates_all_change_and_line_endings_stay() {
        assert_eq!(merge("K=1\r\nK=2\r\n", &[("K", "3")]), "K=3\r\nK=3\r\n");
    }

    #[test]
    fn values_cannot_start_another_line() {
        assert_eq!(merge("", &[("A", "x\nB=1")]), "A=\"x\\nB=1\"\n");
        assert_eq!(merge("", &[("A", "a b$c#d\"")]), "A='a b$c#d\"'\n");
        assert_eq!(merge("", &[("A", "it's $5")]), "A=\"it's \\$5\"\n");
        assert_eq!(merge("", &[("A\nB", "1"), ("C D", "1"), ("", "1")]), "");
    }

    #[test]
    fn only_the_backup_of_this_deploy_is_restored() {
        assert_eq!(pre_deploy_backup(&Ok(json!({ "filename": "a-1.tar.gz" }))), Some(("a-1.tar.gz".into(),)));
        assert_eq!(pre_deploy_backup(&Ok(json!({}))), None);
        assert_eq!(pre_deploy_backup(&Err(AgentError::Status(500, "disk full".into()))), None);
    }

    /// Every record the panel publishes, except the address, is recognised.
    #[test]
    fn published_records_are_ours() {
        let set = crate::services::prerequisites::mail::mail_records("shop.test", "dockpanel", Some("AAAA"), "192.0.2.7");
        for r in &set {
            assert_eq!(is_mail_record(&r.record_type, &r.fqdn, &r.value, "shop.test"), r.record_type != "A", "{} {}", r.record_type, r.fqdn);
        }
        assert_eq!(set.len(), 5);
    }

    #[test]
    fn the_websites_own_records_are_not_ours() {
        for (kind, name, content) in [
            ("A", "shop.test", "192.0.2.7"),
            ("AAAA", "shop.test", "2001:db8::1"),
            ("CNAME", "shop.test", "x.example"),
            ("TXT", "shop.test", "google-site-verification=abc"),
            ("TXT", "shop.test", "v=spf1 a mx ip4:192.0.2.7 include:sendgrid.net ~all"),
            ("MX", "shop.test", "1 aspmx.l.google.com"),
            ("TXT", "_dmarc.shop.test", "v=DMARC1; p=reject"),
            ("CNAME", "dockpanel._domainkey.shop.test", "x.example"),
            ("MX", "sub.shop.test", "10 shop.test"),
        ] {
            assert!(!is_mail_record(kind, name, content, "shop.test"), "{kind} {name} {content}");
        }
    }

    #[test]
    fn powerdns_keeps_what_shares_a_name() {
        let zone = json!({ "rrsets": [
            { "name": "shop.test.", "type": "SOA", "ttl": 60, "records": [{ "content": "x", "disabled": false }] },
            { "name": "shop.test.", "type": "A", "ttl": 60, "records": [{ "content": "192.0.2.7", "disabled": false }] },
            { "name": "shop.test.", "type": "MX", "ttl": 300, "records": [{ "content": "10 shop.test.", "disabled": false }] },
            { "name": "shop.test.", "type": "TXT", "ttl": 77, "records": [
                { "content": "\"v=spf1 a mx ip4:192.0.2.7 ~all\"", "disabled": false },
                { "content": "\"site-verification=abc\"", "disabled": false } ] },
            { "name": "www.shop.test.", "type": "TXT", "ttl": 60, "records": [{ "content": "\"v=spf1 a mx ip4:1.1.1.1 ~all\"", "disabled": false }] },
            { "name": "dockpanel._domainkey.shop.test.", "type": "TXT", "ttl": 300, "records": [{ "content": "\"v=DKIM1; p=AA\" \"BB\"", "disabled": false }] },
        ] });
        assert_eq!(json!(pdns_changes(&zone, "shop.test", "dockpanel")), json!([
            { "name": "shop.test.", "type": "MX", "changetype": "DELETE" },
            { "name": "shop.test.", "type": "TXT", "changetype": "REPLACE", "ttl": 77, "records": [{ "content": "\"site-verification=abc\"", "disabled": false }] },
            { "name": "dockpanel._domainkey.shop.test.", "type": "TXT", "changetype": "DELETE" },
        ]));
    }
}
