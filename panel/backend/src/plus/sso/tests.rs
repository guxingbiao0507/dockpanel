use super::*;

fn oidc() -> (Config, Secret) {
    (Config { issuer: "https://sso.example.com/o/panel/.well-known/openid-configuration".into(), client_id: "c".into(), ..Default::default() }, Secret { password: "s".into(), ..Default::default() })
}

#[test]
fn settings_are_checked_and_completed() {
    let (mut c, s) = oidc();
    validate("corp", "公司", Kind::Oidc, &mut c, &s).unwrap();
    assert_eq!((c.issuer.as_str(), c.scopes.as_str(), c.role.as_str()), ("https://sso.example.com/o/panel", "openid email profile", "user"));
    let bad = |f: &dyn Fn(&mut Config)| {
        let (mut c, s) = oidc();
        f(&mut c);
        validate("corp", "公司", Kind::Oidc, &mut c, &s).unwrap_err()
    };
    assert!(bad(&|c| c.issuer = "http://sso.lan".into()).contains("http"));
    assert!(bad(&|c| c.role = "admin".into()).contains("管理员组"));
    assert!(bad(&|c| c.sync_role = true).contains("管理员组"));
    assert!(bad(&|c| c.scopes = "email".into()).contains("openid"));
    assert!(bad(&|c| c.ca_pem = "nope".into()).contains("CA"));
    for slug in ["", "A", "a/b", "a b", "../x"] {
        let (mut c, s) = oidc();
        assert!(validate(slug, "n", Kind::Oidc, &mut c, &s).is_err(), "{slug}");
    }
    let ldap = |url: &str, m| Config { url: url.into(), base_dn: "dc=x".into(), match_email: m, ..Default::default() };
    assert!(validate("l", "L", Kind::Ldap, &mut ldap("ldap://d", Match::Off), &s).unwrap_err().contains("明文"));
    assert!(validate("l", "L", Kind::Ldap, &mut ldap("ldaps://d", Match::Verified), &s).is_err());
    validate("l", "L", Kind::Ldap, &mut ldap("ldaps://d", Match::Any), &s).unwrap();
}

#[test]
fn only_a_trusted_address_opens_an_existing_account() {
    let who = |v| Identity { email: Some("a@b.c".into()), email_verified: v, ..Default::default() };
    let cfg = |m| Config { match_email: m, ..Default::default() };
    assert!(!may_match(&cfg(Match::Off), &who(true)));
    assert!(may_match(&cfg(Match::Verified), &who(true)) && !may_match(&cfg(Match::Verified), &who(false)));
    assert!(may_match(&cfg(Match::Any), &who(false)));
}

#[test]
fn groups_decide_the_role() {
    let c = Config { role: "user".into(), admin_groups: vec!["ops".into()], ..Default::default() };
    let who = |g: &str| Identity { groups: vec![g.into()], ..Default::default() };
    assert_eq!((role_for(&c, &who("ops")).as_str(), role_for(&c, &who("Ops")).as_str()), ("admin", "user"));
}

#[test]
fn a_trip_belongs_to_one_provider_and_expires() {
    let now = chrono::Utc::now().timestamp() as usize;
    let headers = |t: &Trip, key: &str| {
        let v = jsonwebtoken::encode(&jsonwebtoken::Header::default(), t, &jsonwebtoken::EncodingKey::from_secret(key.as_bytes())).unwrap();
        let mut h = HeaderMap::new();
        h.insert(header::COOKIE, format!("token=x; dpp_sso_news=y; {TRIP}={v}").parse().unwrap());
        h
    };
    let t = Trip { purpose: "sso".into(), slug: "a".into(), state: "s".into(), exp: now + 60, ..Default::default() };
    assert_eq!(unseal("k", &headers(&t, "k"), "a").unwrap().state, "s");
    assert!(unseal("k", &headers(&t, "k"), "b").is_err());
    assert!(unseal("k", &headers(&t, "other"), "a").is_err());
    assert!(unseal("k", &headers(&Trip { exp: now - 600, ..t.clone() }, "k"), "a").is_err());
    assert!(unseal("k", &headers(&Trip { purpose: "2fa".into(), ..t }, "k"), "a").is_err());
    assert!(unseal("k", &HeaderMap::new(), "a").is_err());
}

#[test]
fn the_panel_knows_its_own_address() {
    let mut h = HeaderMap::new();
    h.insert(header::HOST, "Panel.example.com:8443".parse().unwrap());
    assert!(at_home(&h, "https://panel.example.com:8443") && !at_home(&h, "https://other.example.com"));
}
