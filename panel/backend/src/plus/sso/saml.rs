//! SAML 2.0. Parsing, signatures, decryption and conditions are all `samael`'s;
//! this file only connects it to the panel.

use std::collections::HashMap;
use std::sync::{LazyLock, Mutex};
use std::time::{Duration, Instant};

use base64::Engine;
use samael::prelude::*;

use super::{oidc, random, Config, Departure, Identity, Provider};

/// Accepted answers waiting for the browser that asked: ticket → who, the
/// request it answers, since when. See [`super::acs`].
static KEPT: LazyLock<Mutex<HashMap<String, (uuid::Uuid, Identity, String, Instant)>>> = LazyLock::new(Default::default);
/// Assertions that were used, until they expire by themselves.
static USED: LazyLock<Mutex<HashMap<String, i64>>> = LazyLock::new(Default::default);

const EMAIL: [&str; 4] = ["http://schemas.xmlsoap.org/ws/2005/05/identity/claims/emailaddress", "email", "mail", "urn:oid:0.9.2342.19200300.100.1.3"];
const GROUPS: [&str; 5] = ["http://schemas.xmlsoap.org/claims/Group", "http://schemas.microsoft.com/ws/2008/06/identity/claims/groups", "groups", "memberOf", "Group"];

pub fn new_key() -> Result<(String, String), String> {
    let fail = |e: CryptoError| format!("生成 SAML 密钥失败：{e}");
    let params = CertificateParams::new("DockPanel SSO", 3650);
    let c = SigningCredentials::generate_self_signed(KeySpec::Rsa2048, &params).map_err(fail)?;
    Ok((c.private_key().to_pkcs8_pem().map_err(fail)?.to_string(), c.certificate().to_pem().map_err(fail)?))
}

fn parse(xml: &str) -> Result<EntityDescriptor, String> {
    EntityDescriptor::from_xml(xml).map_err(|e| format!("IdP 元数据读不懂：{e}"))
}

pub fn check_metadata(xml: &str) -> Result<(), String> {
    let d = parse(xml)?;
    ServiceProvider::builder("https://check.invalid", "https://check.invalid/acs").build_with_idp(d).map(|_| ()).map_err(|e| format!("IdP 元数据不可用：{e}"))
}

fn ours(p: &Provider, base: &str) -> Result<ServiceProviderBuilder, String> {
    let fail = |e: CryptoError| format!("面板的 SAML 密钥不可用：{e}");
    let creds = SigningCredentials::new(PrivateKey::from_pem(p.secret.saml_key.as_bytes()).map_err(fail)?, Certificate::from_pem(p.secret.saml_cert.as_bytes()).map_err(fail)?).map_err(fail)?;
    let own = format!("{base}/api/plus/sso/{}", p.slug);
    Ok(ServiceProvider::builder(format!("{own}/metadata"), format!("{own}/acs"))
        .decryption(DecryptionConfig::from_credentials(&creds).map_err(|e| e.to_string())?)
        .signing_credentials(creds)
        .authn_requests_signed(p.cfg.sign_requests)
        .metadata_valid_duration(SignedDuration::from_hours(24 * 3650)))
}

async fn sp(p: &Provider, base: &str, fresh: bool) -> Result<ServiceProvider, String> {
    let xml = if p.cfg.metadata_xml.trim().is_empty() { oidc::fetch(p, "IdP 元数据地址", &p.cfg.metadata_url, fresh).await? } else { p.cfg.metadata_xml.clone() };
    ours(p, base)?.build_with_idp(parse(&xml)?).map_err(|e| format!("IdP 元数据不可用：{e}"))
}

pub fn metadata(p: &Provider, base: &str) -> Result<String, String> {
    if p.kind != super::Kind::Saml {
        return Err("这个登录方式不是 SAML".into());
    }
    let c = ours(p, base)?.build_config().map_err(|e| e.to_string())?;
    c.metadata().map_err(|e| e.to_string())?.to_xml_document().map_err(|e| e.to_string())
}

/// Where to go, and the ID of the request that the answer has to name.
pub async fn start(p: &Provider, base: &str, relay: &str) -> Result<(Departure, String), String> {
    let sp = sp(p, base, false).await?;
    let fail = |e: SpError| format!("生成 SAML 请求失败：{e}");
    if let Some(url) = sp.idp_sso_url(Binding::HttpRedirect) {
        let req = sp.make_authn_request(url).map_err(fail)?;
        return Ok((Departure::To(sp.redirect_authn_request(&req, relay).map_err(fail)?.to_string()), req.id.clone()));
    }
    let url = sp.idp_sso_url(Binding::HttpPost).ok_or("IdP 元数据里没有可用的登录地址")?;
    let req = sp.make_authn_request(url).map_err(fail)?;
    Ok((Departure::Page(sp.post_authn_request(&req, relay).map_err(fail)?.to_html_form()), req.id.clone()))
}

pub enum Accepted {
    Kept(String),
    Unasked,
}

/// The request an answer claims to be for. Not trusted: `samael` wants to be
/// told, and [`collect`] compares the verified value with the browser's.
fn claimed(xml: &str) -> Option<String> {
    static RE: LazyLock<regex::Regex> = LazyLock::new(|| regex::Regex::new(r#"InResponseTo\s*=\s*["']([^"'<>&\s]{1,200})["']"#).expect("constant"));
    Some(RE.captures(xml)?[1].to_string())
}

pub async fn accept(p: &Provider, base: &str, response: &str) -> Result<Accepted, String> {
    if p.kind != super::Kind::Saml {
        return Err("这个登录方式不是 SAML".into());
    }
    let clean: String = response.split_whitespace().collect();
    let raw = base64::engine::general_purpose::STANDARD.decode(&clean).map_err(|_| "SAML 回答的格式不对")?;
    let claim = claimed(&String::from_utf8_lossy(&raw));
    let ids: Vec<&str> = claim.iter().map(String::as_str).collect();
    let sp = sp(p, base, false).await?;
    let v = sp.parse_post_response(&clean, ExpectedRequest::SpOrIdpInitiated { allowed_ids: &ids }).map_err(|e| {
        tracing::warn!("plus sso: a SAML answer for {} was refused: {e}", p.slug);
        format!("SAML 回答没有通过验证：{e}")
    })?;
    let Some(request) = v.in_response_to().map(str::to_string) else { return Ok(Accepted::Unasked) };

    let now = chrono::Utc::now().timestamp();
    {
        let mut used = USED.lock().unwrap_or_else(|e| e.into_inner());
        used.retain(|_, until| *until > now);
        if used.insert(format!("{}:{}", p.id, v.assertion_id()), v.replay_until().as_second() + 60).is_some() {
            return Err("这个 SAML 回答已经用过了，请重新登录".into());
        }
    }
    let one = |names: &[&str]| names.iter().find_map(|n| v.attribute(n)).map(|s| s.trim().to_string()).filter(|s| !s.is_empty());
    let who = identity(&p.cfg, v.subject_name_id(), v.subject_name_id_format(), one, |names| {
        names.iter().map(|n| v.attribute_values(n).map(|s| s.trim().to_string()).collect::<Vec<_>>()).find(|g| !g.is_empty()).unwrap_or_default()
    })?;
    let ticket = random();
    let mut kept = KEPT.lock().unwrap_or_else(|e| e.into_inner());
    kept.retain(|_, k| k.3.elapsed() < Duration::from_secs(120));
    kept.insert(ticket.clone(), (p.id, who, request, Instant::now()));
    Ok(Accepted::Kept(ticket))
}

fn identity(c: &Config, name_id: Option<&str>, format: Option<&str>, one: impl Fn(&[&str]) -> Option<String>, many: impl Fn(&[&str]) -> Vec<String>) -> Result<Identity, String> {
    let name_id = name_id.map(str::trim).filter(|s| !s.is_empty());
    let format = format.unwrap_or("");
    let subject = if c.attr_id.trim().is_empty() {
        if format.ends_with(":transient") {
            return Err("登录服务每次给的用户标识都不一样（transient）。请在对方改成固定的 NameID，或在这里指定唯一标识属性".into());
        }
        name_id.map(str::to_string)
    } else {
        one(&[c.attr_id.trim()])
    };
    let email = if c.attr_email.trim().is_empty() { one(&EMAIL) } else { one(&[c.attr_email.trim()]) };
    let email = email.or_else(|| name_id.filter(|n| format.ends_with(":emailAddress") && n.contains('@')).map(str::to_string));
    let groups = if c.attr_groups.trim().is_empty() { many(&GROUPS) } else { many(&[c.attr_groups.trim()]) };
    Ok(Identity { subject: subject.ok_or("SAML 回答里没有用户标识")?, email, email_verified: false, groups })
}

/// Hand an accepted answer to the browser whose request it names, once.
pub fn collect(p: &Provider, ticket: &str, request: &str) -> Result<Identity, String> {
    let k = KEPT.lock().unwrap_or_else(|e| e.into_inner()).remove(ticket);
    match k {
        Some((id, who, asked, at)) if id == p.id && !request.is_empty() && asked == request && at.elapsed() < Duration::from_secs(120) => Ok(who),
        _ => Err("这次登录已经过期，或者不是从这个浏览器开始的，请重新登录".into()),
    }
}

pub async fn probe(p: &Provider) -> Result<Vec<String>, String> {
    let sp = sp(p, "https://check.invalid", true).await?;
    let certs = sp.idp_signing_certs().map_err(|e| format!("IdP 的签名证书不可用：{e}"))?;
    if certs.is_empty() {
        return Err("IdP 元数据里没有签名证书，没法验证回答".into());
    }
    let mut out = vec![format!("IdP：{}", sp.idp_entity_id())];
    out.push(match (sp.idp_sso_url(Binding::HttpRedirect), sp.idp_sso_url(Binding::HttpPost)) {
        (Some(u), _) => format!("登录地址（跳转）：{u}"),
        (None, Some(u)) => format!("登录地址（表单）：{u}"),
        _ => return Err("IdP 元数据里没有可用的登录地址".into()),
    });
    for c in &certs {
        out.push(format!("签名证书有效期至 {}", &c.not_after().to_string()[..10]));
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    const PERSISTENT: &str = "urn:oasis:names:tc:SAML:2.0:nameid-format:persistent";
    const TRANSIENT: &str = "urn:oasis:names:tc:SAML:2.0:nameid-format:transient";
    const MAIL: &str = "urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress";

    #[test]
    fn who_an_assertion_is_about() {
        let attrs = |n: &[&str]| n.iter().find_map(|n| match *n { "email" => Some("a@b.c".to_string()), "uid" => Some("u7".to_string()), _ => None });
        let groups = |n: &[&str]| if n.contains(&"groups") { vec!["ops".to_string()] } else { vec![] };
        let none = |_: &[&str]| None;
        let i = identity(&Config::default(), Some("x1"), Some(PERSISTENT), attrs, groups).unwrap();
        assert_eq!(i, Identity { subject: "x1".into(), email: Some("a@b.c".into()), email_verified: false, groups: vec!["ops".into()] });
        assert!(identity(&Config::default(), Some("_r"), Some(TRANSIENT), attrs, groups).is_err(), "a new name every time links nobody");
        assert_eq!(identity(&Config { attr_id: "uid".into(), ..Default::default() }, Some("_r"), Some(TRANSIENT), attrs, groups).unwrap().subject, "u7");
        assert_eq!(identity(&Config::default(), Some("q@b.c"), Some(MAIL), none, groups).unwrap().email.as_deref(), Some("q@b.c"));
        assert!(identity(&Config { attr_id: "gone".into(), ..Default::default() }, Some("x"), None, none, groups).is_err());
    }

    #[test]
    fn an_answer_is_for_the_browser_that_asked_and_only_once() {
        let p = Provider { id: uuid::Uuid::new_v4(), slug: "s".into(), kind: super::super::Kind::Saml, name: "S".into(), enabled: true, cfg: Default::default(), secret: Default::default() };
        let put = |t: &str| KEPT.lock().unwrap().insert(t.into(), (p.id, Identity::default(), "req1".into(), Instant::now()));
        put("a");
        assert!(collect(&p, "a", "req2").is_err());
        assert!(collect(&p, "a", "req1").is_err(), "a wrong guess uses it up");
        put("b");
        assert!(collect(&p, "b", "req1").is_ok() && collect(&p, "b", "req1").is_err());
        put("c");
        assert!(collect(&p, "c", "").is_err());
    }

    #[test]
    fn our_own_metadata_is_complete() {
        let (saml_key, saml_cert) = new_key().unwrap();
        let p = Provider { id: uuid::Uuid::nil(), slug: "corp".into(), kind: super::super::Kind::Saml, name: "S".into(), enabled: true, cfg: Default::default(), secret: super::super::Secret { saml_key, saml_cert, ..Default::default() } };
        let xml = metadata(&p, "https://panel.example.com").unwrap();
        assert!(xml.contains("https://panel.example.com/api/plus/sso/corp/acs") && xml.contains("X509Certificate") && !xml.contains("PRIVATE"));
        assert_eq!(claimed("<Response InResponseTo=\"id-1\">").as_deref(), Some("id-1"));
    }
}
