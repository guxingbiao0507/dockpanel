//! LDAP and Active Directory: find the person with the search account, then
//! prove the password by signing in to the directory as them.

use std::sync::Arc;
use std::time::Duration;

use ldap3::{ldap_escape, LdapConnAsync, LdapConnSettings, Scope, SearchEntry, SearchOptions};

use super::{Config, Identity, Provider};

pub const FILTER: &str = "(&(|(objectClass=person)(objectClass=user))(|(uid={user})(cn={user})(sAMAccountName={user})(mail={user})))";
/// Names that stay with a person when they are renamed or moved.
const IDS: [&str; 5] = ["entryUUID", "objectGUID", "ipaUniqueID", "nsUniqueId", "uid"];
const LIMIT: Duration = Duration::from_secs(10);

async fn connect(c: &Config) -> Result<ldap3::Ldap, String> {
    let mut s = LdapConnSettings::new().set_conn_timeout(LIMIT).set_starttls(c.starttls && c.url.starts_with("ldap://"));
    if !c.ca_pem.trim().is_empty() {
        let mut store = rustls::RootCertStore::empty();
        for cert in super::roots(&c.ca_pem)? {
            store.add(cert).map_err(|_| "CA 证书不可用")?;
        }
        s = s.set_config(Arc::new(rustls::ClientConfig::builder().with_root_certificates(store).with_no_client_auth()));
    }
    let (conn, ldap) = LdapConnAsync::with_settings(s, &c.url).await.map_err(|e| format!("连不上 LDAP 服务器：{e}"))?;
    tokio::spawn(async move {
        if let Err(e) = conn.drive().await {
            tracing::debug!("plus sso: the LDAP connection ended: {e}");
        }
    });
    Ok(ldap)
}

struct Found {
    dn: String,
    who: Identity,
}

/// The entry for a name. More than one is an error: guessing would sign in
/// somebody else.
async fn find(ldap: &mut ldap3::Ldap, p: &Provider, user: &str) -> Result<Option<Found>, String> {
    let c = &p.cfg;
    if !c.bind_dn.is_empty() {
        // A name without a password is an anonymous bind, which "succeeds".
        if p.secret.password.is_empty() {
            return Err("请填写查询账号的密码".into());
        }
        ldap.with_timeout(LIMIT).simple_bind(&c.bind_dn, &p.secret.password).await.and_then(|r| r.success()).map_err(|e| format!("LDAP 查询账号登录失败：{}", why(&e)))?;
    }
    let filter = c.user_filter.replace("{user}", &ldap_escape(user));
    let mut attrs = vec!["*".to_string()];
    attrs.extend(IDS.iter().map(|s| s.to_string()));
    attrs.extend([&c.attr_id, &c.attr_email, &c.attr_groups].into_iter().filter(|a| !a.is_empty()).cloned());
    attrs.push("memberOf".into());
    let ldap3::SearchResult(rows, end) = ldap
        .with_search_options(SearchOptions::new().sizelimit(2))
        .with_timeout(LIMIT)
        .search(&c.base_dn, Scope::Subtree, &filter, attrs)
        .await
        .map_err(|e| format!("LDAP 查询失败：{}", why(&e)))?;
    // A refused search comes back without entries, which is not "nobody of that
    // name". 4 is our own limit of two.
    if end.rc != 0 && end.rc != 4 {
        let e = ldap3::LdapError::LdapResult { result: end };
        return Err(format!("LDAP 查询失败，请检查 Base DN 和查询账号的权限：{}", why(&e)));
    }
    let mut rows: Vec<SearchEntry> = rows.into_iter().filter(|r| !r.is_ref() && !r.is_intermediate()).map(SearchEntry::construct).collect();
    match rows.len() {
        0 => Ok(None),
        1 => {
            let e = rows.remove(0);
            Ok(Some(Found { who: identity(c, &e)?, dn: e.dn }))
        }
        _ => Err("这个用户名在目录里对应不止一个人，请收紧用户过滤条件".into()),
    }
}

fn why(e: &ldap3::LdapError) -> String {
    match e {
        ldap3::LdapError::LdapResult { result } => match result.rc {
            32 => "没有这个 DN".into(),
            49 => "账号或密码不对".into(),
            50 => "权限不够".into(),
            rc => format!("错误 {rc}"),
        },
        e => e.to_string(),
    }
}

fn identity(c: &Config, e: &SearchEntry) -> Result<Identity, String> {
    // Directories differ in how they write the names of attributes.
    let get = |name: &str| -> Vec<String> {
        let text = e.attrs.iter().filter(|(k, _)| k.eq_ignore_ascii_case(name)).flat_map(|(_, v)| v.clone());
        let bin = e.bin_attrs.iter().filter(|(k, _)| k.eq_ignore_ascii_case(name)).flat_map(|(_, v)| v.iter().map(hex::encode));
        text.chain(bin).map(|s| s.trim().to_string()).filter(|s| !s.is_empty()).collect()
    };
    // The same 16 bytes can happen to be valid text for one person only: always
    // write this one as hex.
    let id = |name: &str| -> Option<String> {
        let v = get(name).into_iter().next()?;
        let text = name.eq_ignore_ascii_case("objectGUID") && e.attrs.keys().any(|k| k.eq_ignore_ascii_case(name));
        Some(if text { hex::encode(v) } else { v })
    };
    let subject = if c.attr_id.trim().is_empty() { IDS.iter().find_map(|n| id(n)) } else { id(c.attr_id.trim()) };
    let mut groups = Vec::new();
    for g in get(if c.attr_groups.trim().is_empty() { "memberOf" } else { c.attr_groups.trim() }) {
        // `cn=ops,ou=groups,dc=...` can be given in full or as `ops`.
        if let Some((_, short)) = g.split(',').next().and_then(|f| f.split_once('=')) {
            groups.push(short.trim().to_string());
        }
        groups.push(g);
    }
    Ok(Identity {
        subject: subject.ok_or("目录里没有可以用来认人的固定标识，请填写唯一标识属性")?,
        email: get(if c.attr_email.trim().is_empty() { "mail" } else { c.attr_email.trim() }).into_iter().next(),
        email_verified: false,
        groups,
    })
}

/// `None`: no such user, or not their password.
pub async fn login(p: &Provider, user: &str, password: &str) -> Result<Option<Identity>, String> {
    let user = user.trim();
    // An empty password would be an anonymous bind and "succeed".
    // authentik's directory still takes an escaped `*` as "anything", and nobody
    // is called that.
    if user.is_empty() || password.is_empty() || user.contains('*') || user.len() > 200 || password.len() > 1000 {
        return Ok(None);
    }
    let mut ldap = connect(&p.cfg).await?;
    let found = find(&mut ldap, p, user).await;
    let out = match found {
        Ok(Some(f)) if !f.dn.is_empty() => match ldap.with_timeout(LIMIT).simple_bind(&f.dn, password).await {
            Ok(r) if r.rc == 0 => Ok(Some(f.who)),
            // Wrong password, or an account the directory has closed.
            Ok(r) if [19, 49, 50, 53].contains(&r.rc) => Ok(None),
            Ok(r) => Err(format!("LDAP 登录失败：错误 {}", r.rc)),
            Err(e) => Err(format!("LDAP 登录失败：{}", why(&e))),
        },
        Ok(_) => Ok(None),
        Err(e) => Err(e),
    };
    let _ = ldap.unbind().await;
    out
}

pub async fn probe(p: &Provider, user: &str) -> Result<Vec<String>, String> {
    let mut ldap = connect(&p.cfg).await?;
    let found = find(&mut ldap, p, if user.is_empty() { "dockpanel-nobody" } else { user }).await;
    let _ = ldap.unbind().await;
    let found = found?;
    let mut out = vec!["已连接，查询账号可用".to_string()];
    if !user.is_empty() {
        let f = found.ok_or_else(|| format!("没有找到用户 {user}，请检查 Base DN 和用户过滤条件"))?;
        out.push(format!("找到：{}", f.dn));
        out.push(format!("唯一标识：{}", f.who.subject));
        out.push(format!("邮箱：{}", f.who.email.as_deref().unwrap_or("（没有）")));
        out.push(format!("用户组：{}", if f.who.groups.is_empty() { "（没有）".into() } else { f.who.groups.join("、") }));
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;

    #[test]
    fn what_a_directory_entry_says() {
        let e = SearchEntry {
            dn: "cn=a,dc=x".into(),
            attrs: HashMap::from([("MAIL".into(), vec!["a@b.c".into()]), ("memberOf".into(), vec!["cn=ops,ou=groups,dc=x".into()]), ("uid".into(), vec!["a".into()])]),
            bin_attrs: HashMap::from([("objectGUID".into(), vec![vec![0xffu8, 1]])]),
        };
        let i = identity(&Config::default(), &e).unwrap();
        assert_eq!((i.subject.as_str(), i.email.as_deref()), ("ff01", Some("a@b.c")));
        assert_eq!(i.groups, ["ops", "cn=ops,ou=groups,dc=x"]);
        assert!(identity(&Config { attr_id: "nope".into(), ..Default::default() }, &e).is_err());
    }

    #[tokio::test]
    async fn an_empty_password_never_reaches_the_directory() {
        let p = Provider { id: uuid::Uuid::nil(), slug: "l".into(), kind: super::super::Kind::Ldap, name: "L".into(), enabled: true, cfg: Default::default(), secret: Default::default() };
        assert_eq!(login(&p, "admin", "").await, Ok(None));
        assert_eq!(login(&p, " ", "x").await, Ok(None));
        assert_eq!(login(&p, "adm*", "x").await, Ok(None));
    }

    #[test]
    fn names_cannot_change_the_filter() {
        assert_eq!(FILTER.replace("{user}", &ldap_escape("*)(uid=*")).matches("(uid=").count(), 1);
    }
}
