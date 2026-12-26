//! Publishing DNS records without destroying the ones already there.
//!
//! PowerDNS replaces everything sharing a name and type, so a change has to be
//! built from what the zone holds. When that cannot be read, nothing is changed.

use axum::http::StatusCode;
use serde_json::{json, Value};

use super::safety::is_mail_record;
use crate::error::{err, ApiError};
use crate::services::prerequisites::DnsRecordHint;

/// The zone PowerDNS answered with, or an error when the answer is not a zone.
pub async fn read_zone(resp: reqwest::Response) -> Result<Value, ApiError> {
    zone_of(resp).await.map_err(|e| {
        tracing::warn!("PowerDNS: could not read the zone, nothing was changed: {e}");
        err(StatusCode::BAD_GATEWAY, "读不到这个域名现有的解析记录，为避免覆盖，没有做任何改动。请检查 PowerDNS 是否正常")
    })
}

async fn zone_of(resp: reqwest::Response) -> Result<Value, String> {
    let resp = resp.error_for_status().map_err(|e| e.to_string())?;
    let zone: Value = resp.json().await.map_err(|e| e.to_string())?;
    zone.get("rrsets").is_some_and(Value::is_array).then_some(zone).ok_or_else(|| "the answer holds no records".into())
}

struct Rec<'a> {
    kind: &'a str,
    name: &'a str,
    content: &'a str,
}

fn text<'a>(v: &'a Value, k: &str) -> &'a str {
    v.get(k).and_then(Value::as_str).unwrap_or("")
}

fn bare(content: &str) -> String {
    content.trim().trim_matches('"').to_ascii_lowercase()
}

/// `v=spf1` or `v=dmarc1`: a name can only have one of each.
fn policy(content: &str) -> Option<&'static str> {
    let c = bare(content);
    ["v=spf1", "v=dmarc1"].into_iter().find(|p| c.starts_with(p))
}

/// The existing record that has the place `new` would take. The website's
/// address, another mail service and a hand-written policy all outrank the
/// panel's suggestion; its own DKIM key is always published.
fn taken<'a>(new: &Rec, existing: &'a [Rec<'a>]) -> Option<&'a Rec<'a>> {
    let same = |r: &&Rec| r.name.trim_end_matches('.').eq_ignore_ascii_case(new.name.trim_end_matches('.'));
    existing.iter().filter(same).find(|r| match new.kind {
        "A" => matches!(r.kind, "A" | "AAAA" | "CNAME" | "ALIAS"),
        "MX" => matches!(r.kind, "MX" | "CNAME"),
        "TXT" => r.kind == "TXT" && policy(new.content).is_some() && policy(new.content) == policy(r.content),
        _ => false,
    })
}

fn report(domain: &str, new: &Rec, old: &Rec) {
    if bare(new.content).trim_end_matches('.') != bare(old.content).trim_end_matches('.') {
        tracing::warn!(
            "Auto-DNS (mail): {domain} already has a {} record at {} ({}); it was kept and the panel's own ({}) was not published",
            old.kind, new.name, old.content, new.content
        );
    }
}

/// The changes to send for a new mail domain, out of the `wanted` ones.
pub async fn pdns_mail_publish(url: &str, key: &str, zone: &str, domain: &str, wanted: Vec<Value>) -> Result<Vec<Value>, String> {
    let fail = |e: String| format!("could not read zone {zone}, no records were published: {e}");
    let resp = reqwest::Client::new()
        .get(format!("{url}/api/v1/servers/localhost/zones/{zone}"))
        .header("X-API-Key", key)
        .send()
        .await
        .map_err(|e| fail(e.to_string()))?;
    Ok(pdns_changes(&zone_of(resp).await.map_err(fail)?, domain, wanted))
}

fn pdns_changes(zone: &Value, domain: &str, wanted: Vec<Value>) -> Vec<Value> {
    let sets = zone.get("rrsets").and_then(Value::as_array).map_or(&[][..], Vec::as_slice);
    let records = |s: &'_ Value| s.get("records").and_then(Value::as_array).cloned().unwrap_or_default();
    // The panel's own SPF is replaced: the server's address may have changed.
    let own = |kind: &str, name: &str, r: &Value| policy(text(r, "content")) == Some("v=spf1") && is_mail_record(kind, name, text(r, "content"), domain);
    let mut out = Vec::new();
    for mut set in wanted {
        let (kind, name) = (text(&set, "type").to_string(), text(&set, "name").to_string());
        let mine = records(&set);
        let content = mine.first().map(|r| text(r, "content").to_string()).unwrap_or_default();
        let existing: Vec<Rec> = sets
            .iter()
            .flat_map(|s| s.get("records").and_then(Value::as_array).into_iter().flatten().map(move |r| (s, r)))
            .filter(|(s, r)| !own(text(s, "type"), text(s, "name"), r))
            .map(|(s, r)| Rec { kind: text(s, "type"), name: text(s, "name"), content: text(r, "content") })
            .collect();
        let new = Rec { kind: &kind, name: &name, content: &content };
        if let Some(old) = taken(&new, &existing) {
            report(domain, &new, old);
            continue;
        }
        // Unrelated TXT records at the same name are written back.
        if policy(&content).is_some() {
            if let Some(cur) = sets.iter().find(|s| text(s, "type") == kind && text(s, "name").eq_ignore_ascii_case(&name)) {
                let mut all: Vec<Value> = records(cur).into_iter().filter(|r| !own(&kind, &name, r)).collect();
                all.extend(mine);
                set["records"] = json!(all);
                if let Some(ttl) = cur.get("ttl") {
                    set["ttl"] = ttl.clone();
                }
            }
        }
        out.push(set);
    }
    out
}

/// The same for Cloudflare, which would not overwrite but add a second record:
/// half the visitors sent to another machine, or two SPF records, which is none.
pub async fn cf_mail_publish(
    client: &reqwest::Client,
    headers: &reqwest::header::HeaderMap,
    zone_id: &str,
    domain: &str,
    wanted: &[DnsRecordHint],
) -> Result<Vec<DnsRecordHint>, String> {
    let mut found: Vec<Value> = Vec::new();
    let mut names: Vec<&str> = wanted.iter().map(|r| r.fqdn.as_str()).collect();
    names.sort_unstable();
    names.dedup();
    for name in names {
        let fail = |e: String| format!("could not read the records of {name}, nothing was published: {e}");
        let data: Value = client
            .get(format!("https://api.cloudflare.com/client/v4/zones/{zone_id}/dns_records?name={name}&per_page=100"))
            .headers(headers.clone())
            .send()
            .await
            .and_then(|r| r.error_for_status())
            .map_err(|e| fail(e.to_string()))?
            .json()
            .await
            .map_err(|e| fail(e.to_string()))?;
        let list = data.get("result").and_then(Value::as_array).ok_or_else(|| fail("the answer holds no records".into()))?;
        found.extend(list.iter().cloned());
    }
    Ok(cf_changes(&found, domain, wanted))
}

fn cf_changes(found: &[Value], domain: &str, wanted: &[DnsRecordHint]) -> Vec<DnsRecordHint> {
    let existing: Vec<Rec> = found.iter().map(|r| Rec { kind: text(r, "type"), name: text(r, "name"), content: text(r, "content") }).collect();
    let free = |r: &&DnsRecordHint| {
        let new = Rec { kind: &r.record_type, name: &r.fqdn, content: &r.value };
        taken(&new, &existing).map(|old| report(domain, &new, old)).is_none()
    };
    wanted.iter().filter(free).cloned().collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn set(name: &str, kind: &str, contents: &[&str]) -> Value {
        let records: Vec<Value> = contents.iter().map(|c| json!({ "content": c, "disabled": false })).collect();
        json!({ "name": name, "type": kind, "ttl": 77, "changetype": "REPLACE", "records": records })
    }

    const SPF: &str = "\"v=spf1 a mx ip4:192.0.2.9 ~all\"";

    fn wanted() -> Vec<Value> {
        vec![
            set("shop.test.", "A", &["192.0.2.9"]),
            set("shop.test.", "MX", &["10 shop.test."]),
            set("shop.test.", "TXT", &[SPF]),
            set("_dmarc.shop.test.", "TXT", &["\"v=DMARC1; p=quarantine; rua=mailto:postmaster@shop.test\""]),
            set("dockpanel._domainkey.shop.test.", "TXT", &["\"v=DKIM1; k=rsa; p=NEW\""]),
        ]
    }

    fn kinds(sets: &[Value]) -> Vec<(String, String)> {
        sets.iter().map(|s| (text(s, "name").to_string(), text(s, "type").to_string())).collect()
    }

    #[test]
    fn an_empty_zone_gets_the_whole_set() {
        assert_eq!(pdns_changes(&json!({ "rrsets": [] }), "shop.test", wanted()), wanted());
    }

    #[test]
    fn what_the_owner_published_is_kept() {
        let zone = json!({ "rrsets": [
            set("shop.test.", "A", &["198.51.100.1"]),
            set("shop.test.", "MX", &["1 mx.other.test."]),
            set("shop.test.", "TXT", &["\"v=spf1 include:other.test -all\"", "\"site-verification=x\""]),
            set("_dmarc.shop.test.", "TXT", &["\"v=DMARC1; p=reject\""]),
            set("dockpanel._domainkey.shop.test.", "TXT", &["\"v=DKIM1; k=rsa; p=OLD\""]),
        ] });
        let out = pdns_changes(&zone, "shop.test", wanted());
        assert_eq!(out, vec![wanted()[4].clone()]);
    }

    #[test]
    fn other_txt_records_survive_and_the_panels_old_spf_does_not() {
        let zone = json!({ "rrsets": [set("Shop.test.", "TXT", &["\"site-verification=x\"", "\"v=spf1 a mx ip4:203.0.113.5 ~all\""])] });
        let out = pdns_changes(&zone, "shop.test", wanted());
        assert_eq!(out.len(), 5);
        assert_eq!(out[2]["records"], json!([
            { "content": "\"site-verification=x\"", "disabled": false },
            { "content": SPF, "disabled": false },
        ]));
    }

    #[test]
    fn an_ipv6_or_alias_website_keeps_its_address() {
        for kind in ["AAAA", "CNAME", "ALIAS"] {
            let zone = json!({ "rrsets": [set("shop.test.", kind, &["x"])] });
            assert!(!kinds(&pdns_changes(&zone, "shop.test", wanted())).contains(&("shop.test.".into(), "A".into())), "{kind}");
        }
    }

    #[test]
    fn cloudflare_does_not_get_a_second_record() {
        let all = crate::services::prerequisites::mail::mail_records("shop.test", "dockpanel", Some("AAAA"), "192.0.2.9");
        assert_eq!(cf_changes(&[], "shop.test", &all).len(), 5);
        let found = [
            json!({ "type": "A", "name": "shop.test", "content": "198.51.100.1" }),
            json!({ "type": "TXT", "name": "shop.test", "content": "v=spf1 include:other.test -all" }),
        ];
        let left: Vec<String> = cf_changes(&found, "shop.test", &all).into_iter().map(|r| format!("{} {}", r.record_type, r.fqdn)).collect();
        assert_eq!(left, ["MX shop.test", "TXT _dmarc.shop.test", "TXT dockpanel._domainkey.shop.test"]);
    }
}
