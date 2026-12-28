//! Single sign-on through the operator's own identity provider (authentik,
//! Keycloak, Azure AD, a directory server...): OpenID Connect, plain OAuth 2.0,
//! SAML 2.0 and LDAP. Upstream's Google/GitHub/GitLab buttons stay as they are.
//!
//! Each protocol ends in an [`Identity`]; everything after that, i.e. which
//! account it opens and whether it may, is decided once, in [`enter`]. An
//! identity opens the account it is linked to. Nothing else about it is taken
//! as proof of owning an existing account, unless the operator said that this
//! provider's e-mail addresses may be, and never for an administrator.

mod ldap;
mod oidc;
mod saml;

use std::time::Instant;

use axum::{
    extract::{DefaultBodyLimit, FromRequestParts, Path, Query, State},
    http::{header, request::Parts, HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    routing::{delete, get, post, put},
    Form, Json, Router,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use uuid::Uuid;

use super::{audit, R};
use crate::auth::{AdminUser, AuthUser, Claims};
use crate::error::{err, internal_error, ApiError};
use crate::models::User;
use crate::routes::auth as door;
use crate::services::{activity, secrets_crypto, security_hardening};
use crate::AppState;

pub const DDL: &str = "CREATE TABLE IF NOT EXISTS plus_sso_providers (
    id UUID PRIMARY KEY, slug TEXT NOT NULL UNIQUE, kind TEXT NOT NULL, name TEXT NOT NULL,
    enabled BOOLEAN NOT NULL DEFAULT TRUE, config JSONB NOT NULL, secret TEXT NOT NULL DEFAULT '',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW())";

/// `how`: "email" (matched), "create" (the account was made for it), "claim" (the
/// same, but nobody vouches for the address) or "self"
/// (the owner of the account linked it while signed in).
pub const DDL_LINKS: &str = "CREATE TABLE IF NOT EXISTS plus_sso_links (
    id UUID PRIMARY KEY, provider_id UUID NOT NULL REFERENCES plus_sso_providers(id) ON DELETE CASCADE,
    subject TEXT NOT NULL, user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    how TEXT NOT NULL, email TEXT, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), last_login TIMESTAMPTZ,
    UNIQUE (provider_id, subject), UNIQUE (provider_id, user_id))";

#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
enum Kind {
    Oidc,
    Oauth2,
    Saml,
    Ldap,
}

#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq, Default)]
#[serde(rename_all = "lowercase")]
enum Match {
    #[default]
    Off,
    /// Only addresses the provider says it verified.
    Verified,
    /// All of them: the operator vouches for the provider.
    Any,
}

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
#[serde(default)]
struct Config {
    // OpenID Connect and OAuth 2.0
    issuer: String,
    auth_url: String,
    token_url: String,
    userinfo_url: String,
    client_id: String,
    scopes: String,
    // SAML
    metadata_url: String,
    metadata_xml: String,
    sign_requests: bool,
    // LDAP
    url: String,
    starttls: bool,
    bind_dn: String,
    base_dn: String,
    user_filter: String,
    // How to reach it
    ca_pem: String,
    allow_http: bool,
    // Where things are in the answer
    attr_id: String,
    attr_email: String,
    attr_groups: String,
    // Who gets in, and as what
    match_email: Match,
    create: bool,
    allow_groups: Vec<String>,
    admin_groups: Vec<String>,
    role: String,
    sync_role: bool,
}

#[derive(Serialize, Deserialize, Clone, Default)]
#[serde(default)]
struct Secret {
    /// The client secret, or the password of the LDAP search account.
    password: String,
    saml_key: String,
    saml_cert: String,
}

#[derive(Clone)]
struct Provider {
    id: Uuid,
    slug: String,
    kind: Kind,
    name: String,
    enabled: bool,
    cfg: Config,
    secret: Secret,
}

/// Who the provider says this is.
#[derive(Clone, Debug, Default, PartialEq)]
struct Identity {
    /// What the provider calls them for good.
    subject: String,
    email: Option<String>,
    email_verified: bool,
    groups: Vec<String>,
}

type Row = (Uuid, String, String, String, bool, Value, String);
const COLS: &str = "id, slug, kind, name, enabled, config, secret";

fn from_row(state: &AppState, r: Row) -> Option<Provider> {
    let secret = if r.6.is_empty() {
        Secret::default()
    } else {
        let plain = secrets_crypto::decrypt_credential(&r.6, &state.config.jwt_secret).ok()?;
        serde_json::from_str(&plain).ok()?
    };
    let kind = serde_json::from_value(Value::String(r.2)).ok()?;
    Some(Provider { id: r.0, slug: r.1, kind, name: r.3, enabled: r.4, cfg: serde_json::from_value(r.5).ok()?, secret })
}

async fn all(state: &AppState) -> Result<Vec<Provider>, ApiError> {
    let rows: Vec<Row> = sqlx::query_as(&format!("SELECT {COLS} FROM plus_sso_providers ORDER BY created_at"))
        .fetch_all(&state.db)
        .await
        .map_err(|e| internal_error("sso providers", e))?;
    Ok(rows.into_iter().filter_map(|r| from_row(state, r)).collect())
}

async fn by_slug(state: &AppState, slug: &str) -> Result<Provider, String> {
    let row: Option<Row> = sqlx::query_as(&format!("SELECT {COLS} FROM plus_sso_providers WHERE slug = $1 AND enabled"))
        .bind(slug)
        .fetch_optional(&state.db)
        .await
        .map_err(|_| "数据库暂时不可用".to_string())?;
    let p = row.ok_or("没有这个登录方式，或者它已停用")?;
    from_row(state, p).ok_or_else(|| "这个登录方式的设置读不出来，请管理员重新保存一次".into())
}

/// The address people open the panel at: what the provider sends them back to.
async fn base(state: &AppState) -> Result<String, String> {
    let set: Option<(String,)> = sqlx::query_as("SELECT value FROM settings WHERE key = 'base_url'").fetch_optional(&state.db).await.unwrap_or(None);
    let url = set.map(|s| s.0).filter(|s| !s.trim().is_empty()).unwrap_or_else(|| state.config.base_url.clone());
    let url = url.trim().trim_end_matches('/').to_string();
    if url.is_empty() {
        return Err("还没有设置「面板地址」，单点登录不知道该跳回哪里".into());
    }
    Ok(url)
}

/// For upstream's own buttons, which only knew the start-up setting. That one
/// still comes first here: its callback is what Google and the others have on file.
pub async fn panel_url(state: &AppState) -> String {
    if state.config.base_url.trim().is_empty() { base(state).await.unwrap_or_default() } else { state.config.base_url.clone() }
}

/// Accounts made here are noted as `sso-<slug>`. Pages that ask somebody to sign
/// in again send them to upstream's address for that name.
pub fn reauth(provider: &str) -> Option<Response> {
    let slug = provider.strip_prefix("sso-")?;
    let plain = !slug.is_empty() && slug.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-');
    plain.then(|| go(&format!("/api/plus/sso/{slug}/start"), &[]))
}

fn host_of(url: &str) -> Option<String> {
    url::Url::parse(url).ok()?.host_str().map(str::to_ascii_lowercase)
}

/// Whether the browser is at the panel's own address. nginx passes on the host
/// without its port.
fn at_home(headers: &HeaderMap, base: &str) -> bool {
    let here = headers.get(header::HOST).and_then(|h| h.to_str().ok()).and_then(|h| host_of(&format!("http://{h}")));
    here.is_some() && here == host_of(base)
}

/// A URL the panel itself fetches. What comes back decides who is let in, so
/// plain http has to be asked for.
fn check_url(what: &str, url: &str, cfg: &Config) -> Result<(), String> {
    let u = url::Url::parse(url).map_err(|_| format!("{what}不是完整的网址"))?;
    match u.scheme() {
        "https" => {}
        "http" if cfg.allow_http => {}
        "http" => return Err(format!("{what}用的是 http，途中可以被改成任何人的身份。只在内网测试时才勾选「允许不加密」")),
        _ => return Err(format!("{what}要以 https:// 开头")),
    }
    if u.host_str().is_none() || !u.username().is_empty() || u.password().is_some() {
        return Err(format!("{what}不合法"));
    }
    Ok(())
}

fn validate(slug: &str, name: &str, kind: Kind, c: &mut Config, s: &Secret) -> Result<(), String> {
    if slug.is_empty() || slug.len() > 32 || !slug.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-') {
        return Err("标识只能用小写字母、数字和短横线，最多 32 个字符".into());
    }
    if name.trim().is_empty() || name.chars().count() > 40 {
        return Err("名称不能为空，最多 40 个字".into());
    }
    let need = |v: &str, what: &str| if v.trim().is_empty() { Err(format!("请填写{what}")) } else { Ok(()) };
    match kind {
        Kind::Oidc => {
            // People paste either one.
            c.issuer = c.issuer.trim().trim_end_matches(oidc::WELL_KNOWN).to_string();
            need(&c.issuer, "Issuer 地址")?;
            need(&c.client_id, "Client ID")?;
            need(&s.password, "Client Secret")?;
            check_url("Issuer 地址", &c.issuer, c)?;
            if c.scopes.trim().is_empty() {
                c.scopes = "openid email profile".into();
            }
            if !c.scopes.split_whitespace().any(|s| s == "openid") {
                return Err("OIDC 的 Scopes 里必须有 openid".into());
            }
        }
        Kind::Oauth2 => {
            need(&c.client_id, "Client ID")?;
            need(&s.password, "Client Secret")?;
            for (what, url) in [("授权地址", &c.auth_url), ("令牌地址", &c.token_url), ("用户信息地址", &c.userinfo_url)] {
                need(url, what)?;
                check_url(what, url, c)?;
            }
            if c.attr_id.trim().is_empty() {
                return Err("请填写用户唯一标识字段，例如 id 或 sub".into());
            }
        }
        Kind::Saml => {
            if c.metadata_xml.trim().is_empty() {
                need(&c.metadata_url, "IdP 元数据地址，或者粘贴元数据内容")?;
                check_url("IdP 元数据地址", &c.metadata_url, c)?;
            } else {
                saml::check_metadata(&c.metadata_xml)?;
            }
        }
        Kind::Ldap => {
            need(&c.url, "LDAP 地址")?;
            need(&c.base_dn, "Base DN")?;
            if !c.url.starts_with("ldaps://") && !c.url.starts_with("ldap://") {
                return Err("LDAP 地址要以 ldaps:// 或 ldap:// 开头".into());
            }
            if c.url.starts_with("ldap://") && !c.starttls && !c.allow_http {
                return Err("ldap:// 会明文传送密码。请改用 ldaps://，或打开 StartTLS；只在内网测试时才勾选「允许不加密」".into());
            }
            if c.user_filter.trim().is_empty() {
                c.user_filter = ldap::FILTER.into();
            }
            if !c.user_filter.contains("{user}") {
                return Err("用户过滤条件里要有 {user}，它会换成登录时填的用户名".into());
            }
        }
    }
    if c.match_email == Match::Verified && matches!(kind, Kind::Saml | Kind::Ldap) {
        return Err("SAML 和 LDAP 不会说明邮箱有没有验证过，只能选「不匹配」或「信任这个服务的全部邮箱」".into());
    }
    if !c.ca_pem.trim().is_empty() {
        roots(&c.ca_pem)?;
    }
    if c.role.is_empty() {
        c.role = "user".into();
    }
    // The other roles come with quotas and owners that a group cannot express.
    if c.role != "user" && c.role != "client" {
        return Err("新账号的角色只能是普通用户或客户；管理员用「管理员组」指定".into());
    }
    for list in [&mut c.allow_groups, &mut c.admin_groups] {
        *list = list.iter().map(|g| g.trim().to_string()).filter(|g| !g.is_empty()).collect();
    }
    if c.sync_role && c.admin_groups.is_empty() {
        return Err("要按用户组更新角色，先填写管理员组".into());
    }
    Ok(())
}

/// The certificates of the operator's own authority.
fn roots(pem: &str) -> Result<Vec<rustls::pki_types::CertificateDer<'static>>, String> {
    use rustls::pki_types::pem::PemObject;
    let certs: Result<Vec<_>, _> = rustls::pki_types::CertificateDer::pem_slice_iter(pem.as_bytes()).collect();
    certs.ok().filter(|c| !c.is_empty()).ok_or_else(|| "CA 证书不是 PEM 格式".into())
}

fn in_any(groups: &[String], wanted: &[String]) -> bool {
    groups.iter().any(|g| wanted.contains(g))
}

// ── Between leaving for the provider and coming back ────────────────────────

/// What this browser set out to do. Kept in a signed cookie, so that an answer
/// is only good in the browser that asked, and nothing piles up on the server.
#[derive(Serialize, Deserialize, Clone, Debug, Default)]
struct Trip {
    purpose: String,
    slug: String,
    state: String,
    nonce: String,
    verifier: String,
    /// The ID of the SAML request.
    request: String,
    /// The signed-in account to link, instead of signing in.
    link: Option<Uuid>,
    exp: usize,
}

const TRIP: &str = "dpp_sso";
/// Read and removed by the login page: a message, or the token of the second step.
const NEWS: &str = "dpp_sso_news";

fn random() -> String {
    use base64::Engine;
    use rand::RngCore;
    let mut b = [0u8; 32];
    rand::rng().fill_bytes(&mut b);
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(b)
}

fn cookie(headers: &HeaderMap, name: &str) -> Option<String> {
    let all = headers.get(header::COOKIE)?.to_str().ok()?;
    all.split(';').find_map(|c| c.trim().strip_prefix(name)?.strip_prefix('=').map(str::to_string))
}

fn seal(state: &AppState, headers: &HeaderMap, t: &Trip) -> Result<String, String> {
    let key = jsonwebtoken::EncodingKey::from_secret(state.config.jwt_secret.as_bytes());
    let v = jsonwebtoken::encode(&jsonwebtoken::Header::default(), t, &key).map_err(|e| e.to_string())?;
    Ok(format!("{TRIP}={v}; HttpOnly{}; SameSite=Lax; Path=/api/plus/sso; Max-Age=600", door::cookie_secure_flag(headers)))
}

fn unseal(secret: &str, headers: &HeaderMap, slug: &str) -> Result<Trip, String> {
    let gone = || "这次登录已经过期，或者不是从这个浏览器开始的，请重新登录".to_string();
    let v = cookie(headers, TRIP).ok_or_else(gone)?;
    let key = jsonwebtoken::DecodingKey::from_secret(secret.as_bytes());
    let t = jsonwebtoken::decode::<Trip>(&v, &key, &jsonwebtoken::Validation::new(jsonwebtoken::Algorithm::HS256)).map_err(|_| gone())?.claims;
    if t.purpose != "sso" || t.slug != slug {
        return Err(gone());
    }
    Ok(t)
}

fn go(to: &str, cookies: &[String]) -> Response {
    let mut r = Response::builder().status(StatusCode::SEE_OTHER).header(header::LOCATION, to).header(header::CACHE_CONTROL, "no-store");
    for c in cookies {
        r = r.header(header::SET_COOKIE, c);
    }
    r.body(axum::body::Body::empty()).map(IntoResponse::into_response).unwrap_or_else(|_| StatusCode::BAD_GATEWAY.into_response())
}

/// Back to a page of the panel with something to tell. In a cookie rather than
/// the address, which anybody could write a link with.
fn tell(headers: &HeaderMap, to: &str, news: Value) -> Response {
    let v = urlencoding::encode(&news.to_string()).into_owned();
    let secure = door::cookie_secure_flag(headers);
    go(to, &[format!("{NEWS}={v}{secure}; SameSite=Lax; Path=/; Max-Age=300"), format!("{TRIP}=; HttpOnly; Path=/api/plus/sso; Max-Age=0")])
}

/// Where to go, and the cookie to take along.
async fn depart(state: &AppState, headers: &HeaderMap, p: &Provider, base: &str, link: Option<Uuid>) -> Result<(Departure, String), String> {
    let exp = chrono::Utc::now().timestamp() as usize + 600;
    let mut t = Trip { purpose: "sso".into(), slug: p.slug.clone(), state: random(), nonce: random(), verifier: random(), link, exp, ..Default::default() };
    let to = match p.kind {
        Kind::Oidc | Kind::Oauth2 => Departure::To(oidc::start(p, base, &t).await?),
        Kind::Saml => {
            let (to, id) = saml::start(p, base, &t.state).await?;
            t.request = id;
            to
        }
        Kind::Ldap => return Err("LDAP 在登录页直接输入用户名和密码".into()),
    };
    let sealed = seal(state, headers, &t)?;
    Ok((to, sealed))
}

enum Departure {
    To(String),
    /// A page that posts itself, for providers that only take that.
    Page(String),
}

// ── Which account an identity opens ─────────────────────────────────────────

enum Entry {
    In { cookie: String, user: Box<User> },
    /// The account has two-step verification: the token for the second step.
    Second(String),
}

async fn record(state: &AppState, headers: &HeaderMap, user: Option<&User>, who: &str, what: &str, p: &Provider, detail: Option<&str>, severity: &str) {
    let ip = crate::routes::client_ip(headers);
    match user {
        Some(u) => activity::log_activity(&state.db, u.id, &u.email, what, Some("sso"), Some(&p.slug), detail, ip.as_deref(), None).await,
        None => activity::log_activity_system(&state.db, who, what, Some("sso"), Some(&p.slug), detail, ip.as_deref(), None).await,
    }
    security_hardening::audit_log(&state.db, what, Some(who), ip.as_deref(), Some("sso"), Some(&p.slug), detail, None, severity, None).await;
}

async fn user_by_id(state: &AppState, id: Uuid) -> Result<User, String> {
    let u: Option<User> = sqlx::query_as("SELECT * FROM users WHERE id = $1").bind(id).fetch_optional(&state.db).await.map_err(db)?;
    u.ok_or_else(|| "账号不存在".into())
}

fn db(e: sqlx::Error) -> String {
    tracing::error!("plus sso: {e}");
    "数据库暂时不可用，请稍后再试".into()
}

async fn add_link(state: &AppState, p: &Provider, i: &Identity, user: Uuid, how: &str) -> Result<(), String> {
    let done = sqlx::query("INSERT INTO plus_sso_links (id, provider_id, subject, user_id, how, email) VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT DO NOTHING")
        .bind(Uuid::new_v4())
        .bind(p.id)
        .bind(&i.subject)
        .bind(user)
        .bind(how)
        .bind(&i.email)
        .execute(&state.db)
        .await
        .map_err(db)?;
    if done.rows_affected() == 0 {
        return Err(format!("这个面板账号，或者这个{}身份，已经绑定过别的了。要换绑，先解除原来的", p.name));
    }
    Ok(())
}

/// The e-mail rule, kept apart from the database so that it can be tested.
fn may_match(cfg: &Config, i: &Identity) -> bool {
    match cfg.match_email {
        Match::Off => false,
        Match::Verified => i.email_verified,
        Match::Any => true,
    }
}

fn role_for(cfg: &Config, i: &Identity) -> String {
    if in_any(&i.groups, &cfg.admin_groups) { "admin".into() } else { cfg.role.clone() }
}

async fn resolve(state: &AppState, headers: &HeaderMap, p: &Provider, i: &Identity) -> Result<User, String> {
    let linked: Option<(Uuid,)> = sqlx::query_as("SELECT user_id FROM plus_sso_links WHERE provider_id = $1 AND subject = $2")
        .bind(p.id)
        .bind(&i.subject)
        .fetch_optional(&state.db)
        .await
        .map_err(db)?;
    if let Some((id,)) = linked {
        return user_by_id(state, id).await;
    }

    let email = i.email.as_deref().filter(|e| e.contains('@')).ok_or("登录服务没有返回邮箱，不能建立或匹配面板账号。请检查邮箱字段的设置")?;
    let same: Vec<User> = sqlx::query_as("SELECT * FROM users WHERE LOWER(email) = LOWER($1)").bind(email).fetch_all(&state.db).await.map_err(db)?;
    if let Some(u) = same.first() {
        // An unverified address may have been registered by somebody else, who
        // knows its password and would then share the account.
        if same.len() > 1 || !may_match(&p.cfg, i) || u.role == "admin" || !u.email_verified {
            return Err(format!("面板里已有 {email} 这个账号，但还没有和{}绑定。请先用原来的方式登录，在账号设置里绑定一次", p.name));
        }
        add_link(state, p, i, u.id, "email").await?;
        record(state, headers, Some(u), &u.email, "auth.sso_link", p, Some("email"), "info").await;
        return Ok(u.clone());
    }

    if !p.cfg.create {
        return Err("面板里没有对应的账号，也没有开启自动创建。请联系管理员".into());
    }
    let pending = security_hardening::get_setting_bool(&state.db, "security_approval_required", false).await;
    // Somebody may have named an address that is not theirs. Then its owner, on
    // setting a password by mail, must not go on sharing the account.
    let sure = may_match(&p.cfg, i) || i.email_verified;
    // `oauth_provider` keeps upstream's own buttons, which adopt accounts that
    // have neither a password nor a provider, away from this one.
    let user: User = sqlx::query_as(
        "INSERT INTO users (email, password_hash, role, email_verified, oauth_provider, oauth_id, approved) VALUES ($1, '', $2, $6, $3, $4, $5) RETURNING *",
    )
    .bind(email)
    .bind(role_for(&p.cfg, i))
    .bind(format!("sso-{}", p.slug))
    .bind(&i.subject)
    .bind(!pending)
    .bind(sure)
    .fetch_one(&state.db)
    .await
    .map_err(|e| if e.to_string().contains("duplicate key") { "这个邮箱刚刚被注册了，请重试".into() } else { db(e) })?;
    if let Err(e) = add_link(state, p, i, user.id, if sure { "create" } else { "claim" }).await {
        let _ = sqlx::query("DELETE FROM users WHERE id = $1").bind(user.id).execute(&state.db).await;
        return Err(e);
    }
    record(state, headers, Some(&user), &user.email, "auth.sso_register", p, Some(&user.role), "info").await;
    Ok(user)
}

/// Follow the groups. Same rules as the user editor: never the last
/// administrator, and a change ends the sessions that carry the old role.
async fn follow_groups(state: &AppState, headers: &HeaderMap, p: &Provider, i: &Identity, user: User) -> Result<User, String> {
    let role = role_for(&p.cfg, i);
    if !p.cfg.sync_role || role == user.role || !["admin", "user", "client"].contains(&user.role.as_str()) {
        return Ok(user);
    }
    let done = sqlx::query(
        "UPDATE users SET role = $1, reseller_id = CASE WHEN $1 = 'admin' THEN NULL ELSE reseller_id END, updated_at = NOW()
         WHERE id = $2 AND ($1 = 'admin' OR role <> 'admin' OR (SELECT COUNT(*) FROM users WHERE role = 'admin') > 1)",
    )
    .bind(&role)
    .bind(user.id)
    .execute(&state.db)
    .await
    .map_err(db)?;
    if done.rows_affected() == 0 {
        tracing::warn!("plus sso: {} is the last administrator and keeps the role", user.email);
        return Ok(user);
    }
    door::revoke_all_user_sessions(state, user.id).await;
    crate::routes::crons::resync_all(&state.db, &state.agents).await;
    record(state, headers, Some(&user), &user.email, "auth.sso_role", p, Some(&format!("{} -> {role}", user.role)), "warning").await;
    user_by_id(state, user.id).await
}

/// Let somebody in, with the same conditions as every other door.
async fn enter(state: &AppState, headers: &HeaderMap, p: &Provider, i: &Identity) -> Result<Entry, String> {
    let r = enter_inner(state, headers, p, i).await;
    if let Err(e) = &r {
        record(state, headers, None, i.email.as_deref().unwrap_or(&i.subject), "auth.sso_denied", p, Some(e), "warning").await;
    }
    r
}

fn admitted(p: &Provider, i: &Identity) -> Result<(), String> {
    if i.subject.trim().is_empty() || i.subject.len() > 500 {
        return Err("登录服务没有返回可用的用户标识".into());
    }
    if !p.cfg.allow_groups.is_empty() && !in_any(&i.groups, &p.cfg.allow_groups) {
        return Err("你的账号不在允许登录面板的用户组里".into());
    }
    Ok(())
}

async fn enter_inner(state: &AppState, headers: &HeaderMap, p: &Provider, i: &Identity) -> Result<Entry, String> {
    admitted(p, i)?;
    let user = resolve(state, headers, p, i).await?;
    if user.role == "suspended" {
        return Err("账号已被停用".into());
    }
    let approved: Option<(bool,)> = sqlx::query_as("SELECT COALESCE(approved, TRUE) FROM users WHERE id = $1").bind(user.id).fetch_optional(&state.db).await.map_err(db)?;
    if !approved.is_some_and(|a| a.0) {
        return Err("账号正在等待管理员批准".into());
    }
    let user = follow_groups(state, headers, p, i, user).await?;
    if user.role != "admin" && security_hardening::is_locked_down(&state.db).await {
        return Err("面板处于锁定状态，暂时只有管理员能登录".into());
    }
    let _ = sqlx::query("UPDATE plus_sso_links SET last_login = NOW(), email = $3 WHERE provider_id = $1 AND subject = $2").bind(p.id).bind(&i.subject).bind(&i.email).execute(&state.db).await;

    if user.totp_enabled {
        let claims = json!({ "sub": user.id, "purpose": "2fa", "exp": chrono::Utc::now().timestamp() + 300 });
        let key = jsonwebtoken::EncodingKey::from_secret(state.config.jwt_secret.as_bytes());
        let token = jsonwebtoken::encode(&jsonwebtoken::Header::default(), &claims, &key).map_err(|e| e.to_string())?;
        return Ok(Entry::Second(token));
    }
    let (_, cookie, jti) = door::issue_session_pub(state, &user, headers).map_err(|_| "签发登录凭证失败".to_string())?;
    let agent = headers.get(header::USER_AGENT).and_then(|v| v.to_str().ok());
    // Without its row a session could not be revoked.
    sqlx::query("INSERT INTO user_sessions (user_id, jti, ip_address, user_agent) VALUES ($1, $2, $3, $4)")
        .bind(user.id)
        .bind(&jti)
        .bind(crate::routes::client_ip(headers))
        .bind(agent)
        .execute(&state.db)
        .await
        .map_err(db)?;
    record(state, headers, Some(&user), &user.email, "auth.sso_login", p, None, "info").await;
    Ok(Entry::In { cookie, user: Box::new(user) })
}

/// Back from the provider: sign in, or link to the account that is signed in.
async fn arrive(state: &AppState, parts: &mut Parts, p: &Provider, t: &Trip, i: Identity) -> Response {
    let headers = parts.headers.clone();
    if let Some(owner) = t.link {
        let signed_in = AuthUser::from_request_parts(parts, state).await.ok().map(|u| u.0.sub);
        let done = if signed_in != Some(owner) { Err("登录状态已经变了，请重新登录后再绑定".into()) } else { link(state, &headers, p, &i, owner).await };
        return match done {
            Ok(()) => tell(&headers, "/account", json!({ "ok": format!("已绑定{}，以后可以用它登录。", p.name) })),
            Err(e) => tell(&headers, "/account", json!({ "error": e })),
        };
    }
    match enter(state, &headers, p, &i).await {
        Ok(Entry::In { cookie, .. }) => go("/", &[cookie, format!("{TRIP}=; HttpOnly; Path=/api/plus/sso; Max-Age=0")]),
        Ok(Entry::Second(token)) => tell(&headers, "/login", json!({ "twofa": token })),
        Err(e) => tell(&headers, "/login", json!({ "error": e })),
    }
}

async fn link(state: &AppState, headers: &HeaderMap, p: &Provider, i: &Identity, owner: Uuid) -> Result<(), String> {
    admitted(p, i)?;
    let user = user_by_id(state, owner).await?;
    add_link(state, p, i, owner, "self").await?;
    record(state, headers, Some(&user), &user.email, "auth.sso_link", p, Some("self"), "warning").await;
    Ok(())
}

// ── Public routes ───────────────────────────────────────────────────────────

/// What the login page shows.
async fn offered(State(state): State<AppState>) -> R {
    let list: Vec<Value> = all(&state).await?.into_iter().filter(|p| p.enabled).map(|p| json!({ "slug": p.slug, "name": p.name, "kind": p.kind })).collect();
    Ok(Json(json!({ "providers": list })))
}

async fn start(State(state): State<AppState>, Path(slug): Path<String>, headers: HeaderMap) -> Response {
    let r = async {
        let base = base(&state).await?;
        let p = by_slug(&state, &slug).await?;
        // The cookie has to be where the answer comes back to.
        if !at_home(&headers, &base) {
            return Ok(go(&format!("{base}/api/plus/sso/{}/start", p.slug), &[]));
        }
        let (to, cookie) = depart(&state, &headers, &p, &base, None).await?;
        Ok::<_, String>(match to {
            Departure::To(url) => go(&url, &[cookie]),
            Departure::Page(html) => ([(header::SET_COOKIE, cookie), (header::CONTENT_TYPE, "text/html; charset=utf-8".into()), (header::CACHE_CONTROL, "no-store".into())], html).into_response(),
        })
    };
    r.await.unwrap_or_else(|e| tell(&headers, "/login", json!({ "error": e })))
}

fn refused(e: ApiError) -> String {
    let msg = e.1 .0["error"].as_str().unwrap_or("").to_string();
    if msg.contains("whitelist") { "你的 IP 不在允许访问面板的名单里".into() } else { msg }
}

async fn callback(State(state): State<AppState>, Path(slug): Path<String>, Query(q): Query<oidc::Answer>, mut parts: Parts) -> Response {
    let headers = parts.headers.clone();
    let r = async {
        door::enforce_panel_ip_allowlist(&state.db, &headers).await.map_err(refused)?;
        let t = unseal(&state.config.jwt_secret, &headers, &slug)?;
        let p = by_slug(&state, &slug).await?;
        let i = oidc::finish(&p, &base(&state).await?, &q, &t).await?;
        Ok::<_, String>((p, t, i))
    };
    match r.await {
        Ok((p, t, i)) => arrive(&state, &mut parts, &p, &t, i).await,
        Err(e) => tell(&headers, "/login", json!({ "error": e })),
    }
}

#[derive(Deserialize)]
struct SamlForm {
    #[serde(rename = "SAMLResponse")]
    response: String,
}

/// The provider's page posts here from its own site, and browsers leave our
/// cookies out of that. So the answer is checked, put aside, and picked up by
/// the request that follows, which does carry them.
async fn acs(State(state): State<AppState>, Path(slug): Path<String>, headers: HeaderMap, Form(f): Form<SamlForm>) -> Response {
    let r = async {
        let p = by_slug(&state, &slug).await?;
        saml::accept(&p, &base(&state).await?, &f.response).await
    };
    match r.await {
        Ok(saml::Accepted::Kept(ticket)) => go(&format!("/api/plus/sso/{slug}/finish?t={ticket}"), &[]),
        // Started from the provider's own menu: ask it again, properly.
        Ok(saml::Accepted::Unasked) => go(&format!("/api/plus/sso/{slug}/start"), &[]),
        Err(e) => tell(&headers, "/login", json!({ "error": e })),
    }
}

#[derive(Deserialize)]
struct Ticket {
    t: String,
}

async fn finish(State(state): State<AppState>, Path(slug): Path<String>, Query(q): Query<Ticket>, mut parts: Parts) -> Response {
    let headers = parts.headers.clone();
    let r = async {
        door::enforce_panel_ip_allowlist(&state.db, &headers).await.map_err(refused)?;
        let t = unseal(&state.config.jwt_secret, &headers, &slug)?;
        let p = by_slug(&state, &slug).await?;
        let i = saml::collect(&p, &q.t, &t.request)?;
        Ok::<_, String>((p, t, i))
    };
    match r.await {
        Ok((p, t, i)) => arrive(&state, &mut parts, &p, &t, i).await,
        Err(e) => tell(&headers, "/login", json!({ "error": e })),
    }
}

/// What to enter at the provider's side. Holds nothing secret.
async fn metadata(State(state): State<AppState>, Path(slug): Path<String>) -> Response {
    let r = async {
        let p = by_slug(&state, &slug).await?;
        saml::metadata(&p, &base(&state).await?)
    };
    match r.await {
        Ok(xml) => ([(header::CONTENT_TYPE, "application/samlmetadata+xml")], xml).into_response(),
        Err(e) => err(StatusCode::NOT_FOUND, &e).into_response(),
    }
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct Credentials {
    username: String,
    password: String,
    /// Only for linking: that this is really the owner of the account.
    #[serde(flatten)]
    proof: door::EnrolmentProof,
}

/// Look somebody up in the directory with their password. Shares the login
/// page's limit of five failures in a quarter of an hour.
async fn directory(state: &AppState, headers: &HeaderMap, p: &Provider, c: &Credentials) -> Result<Identity, ApiError> {
    let ip = headers.get("x-real-ip").and_then(|v| v.to_str().ok()).map_or_else(|| "unknown".to_string(), |s| s.trim().to_string());
    {
        let mut tries = state.login_attempts.lock().unwrap_or_else(|e| e.into_inner());
        let mine = tries.entry(ip.clone()).or_default();
        mine.retain(|t| t.elapsed().as_secs() < 900);
        if mine.len() >= 5 {
            return Err(err(StatusCode::TOO_MANY_REQUESTS, "登录失败次数太多，请 15 分钟后再试"));
        }
        // Counted before the answer is known, so that a burst cannot slip by.
        mine.push(Instant::now());
    }
    match ldap::login(p, &c.username, &c.password).await {
        Ok(Some(i)) => {
            state.login_attempts.lock().unwrap_or_else(|e| e.into_inner()).remove(&ip);
            Ok(i)
        }
        Ok(None) => {
            let who: String = c.username.chars().take(120).collect();
            record(state, headers, None, &who, "auth.login_failed", p, None, "warning").await;
            Err(err(StatusCode::UNAUTHORIZED, "用户名或密码不正确"))
        }
        Err(e) => {
            // The directory's fault, not theirs.
            if let Some(mine) = state.login_attempts.lock().unwrap_or_else(|e| e.into_inner()).get_mut(&ip) {
                mine.pop();
            }
            Err(err(StatusCode::BAD_GATEWAY, &e))
        }
    }
}

async fn login(State(state): State<AppState>, Path(slug): Path<String>, headers: HeaderMap, Json(c): Json<Credentials>) -> Result<Response, ApiError> {
    door::enforce_panel_ip_allowlist(&state.db, &headers).await?;
    let p = by_slug(&state, &slug).await.map_err(|e| err(StatusCode::NOT_FOUND, &e))?;
    if p.kind != Kind::Ldap {
        return Err(err(StatusCode::BAD_REQUEST, "这个登录方式不用在这里输入密码"));
    }
    let i = directory(&state, &headers, &p, &c).await?;
    match enter(&state, &headers, &p, &i).await.map_err(|e| err(StatusCode::FORBIDDEN, &e))? {
        Entry::In { cookie, user } => Ok(([(header::SET_COOKIE, cookie)], Json(json!({ "user": { "id": user.id, "email": user.email, "role": user.role } }))).into_response()),
        Entry::Second(token) => Ok(Json(json!({ "requires_2fa": true, "temp_token": token })).into_response()),
    }
}

// ── For everybody who is signed in: their own links ─────────────────────────

async fn my_links(State(state): State<AppState>, AuthUser(claims): AuthUser) -> R {
    let mine: Vec<(Uuid, Option<String>, chrono::DateTime<chrono::Utc>, Option<chrono::DateTime<chrono::Utc>>)> =
        sqlx::query_as("SELECT provider_id, email, created_at, last_login FROM plus_sso_links WHERE user_id = $1").bind(claims.sub).fetch_all(&state.db).await.map_err(|e| internal_error("sso links", e))?;
    let list: Vec<Value> = all(&state)
        .await?
        .into_iter()
        .filter(|p| p.enabled || mine.iter().any(|m| m.0 == p.id))
        .map(|p| {
            let l = mine.iter().find(|m| m.0 == p.id);
            json!({ "slug": p.slug, "name": p.name, "kind": p.kind, "enabled": p.enabled, "linked": l.map(|l| json!({ "email": l.1, "since": l.2, "last_login": l.3 })) })
        })
        .collect();
    Ok(Json(json!({ "providers": list })))
}

/// A link is one more way into the account, so adding one asks for proof, the
/// same as adding a passkey does.
async fn link_start(State(state): State<AppState>, AuthUser(claims): AuthUser, headers: HeaderMap, Path(slug): Path<String>, Json(c): Json<Credentials>) -> Result<Response, ApiError> {
    if claims.key_id.is_some() {
        return Err(err(StatusCode::FORBIDDEN, "请在浏览器里登录后绑定"));
    }
    let bad = |e: String| err(StatusCode::BAD_REQUEST, &e);
    let user = user_by_id(&state, claims.sub).await.map_err(bad)?;
    door::require_enrolment_proof(&state, &claims, &user, &c.proof).await?;
    let p = by_slug(&state, &slug).await.map_err(bad)?;
    if p.kind == Kind::Ldap {
        let i = directory(&state, &headers, &p, &c).await?;
        link(&state, &headers, &p, &i, user.id).await.map_err(bad)?;
        return Ok(Json(json!({ "ok": true })).into_response());
    }
    let base = base(&state).await.map_err(bad)?;
    if !at_home(&headers, &base) {
        return Err(bad(format!("请先用 {base} 这个地址打开面板，再绑定")));
    }
    let (to, cookie) = depart(&state, &headers, &p, &base, Some(user.id)).await.map_err(bad)?;
    let out = match to {
        Departure::To(url) => json!({ "url": url }),
        Departure::Page(html) => json!({ "html": html }),
    };
    Ok(([(header::SET_COOKIE, cookie)], Json(out)).into_response())
}

async fn unlink_mine(State(state): State<AppState>, AuthUser(claims): AuthUser, headers: HeaderMap, Path(slug): Path<String>) -> R {
    let bad = |e: String| err(StatusCode::BAD_REQUEST, &e);
    let user = user_by_id(&state, claims.sub).await.map_err(bad)?;
    if user.password_hash.is_empty() {
        return Err(bad("这个账号没有密码，解除后就进不来了。先用「忘记密码」设一个，再来解除".into()));
    }
    let gone: Option<(Uuid,)> = sqlx::query_as("DELETE FROM plus_sso_links l USING plus_sso_providers p WHERE p.id = l.provider_id AND p.slug = $1 AND l.user_id = $2 RETURNING p.id")
        .bind(&slug)
        .bind(claims.sub)
        .fetch_optional(&state.db)
        .await
        .map_err(|e| internal_error("sso unlink", e))?;
    if gone.is_none() {
        return Err(err(StatusCode::NOT_FOUND, "没有绑定过"));
    }
    let ip = crate::routes::client_ip(&headers);
    activity::log_activity(&state.db, user.id, &user.email, "auth.sso_unlink", Some("sso"), Some(&slug), None, ip.as_deref(), claims.key_id).await;
    Ok(Json(json!({ "ok": true })))
}

/// Links the owner added go when their password is reset or changed, like
/// passkeys do: whoever had the old password may have added them.
pub async fn forget_added(db: &sqlx::PgPool, user: Uuid) {
    let _ = sqlx::query("DELETE FROM plus_sso_links WHERE user_id = $1 AND how IN ('self', 'claim')").bind(user).execute(db).await;
}

// ── Settings, for administrators ────────────────────────────────────────────

#[derive(Deserialize)]
struct Save {
    slug: String,
    kind: Kind,
    name: String,
    #[serde(default = "yes")]
    enabled: bool,
    #[serde(default)]
    config: Config,
    /// Left out to keep the stored one.
    #[serde(default)]
    secret: Option<String>,
}

fn yes() -> bool {
    true
}

async fn config(State(state): State<AppState>, AdminUser(_): AdminUser) -> R {
    let base = base(&state).await.unwrap_or_default();
    let counts: Vec<(Uuid, i64)> = sqlx::query_as("SELECT provider_id, COUNT(*) FROM plus_sso_links GROUP BY 1").fetch_all(&state.db).await.map_err(|e| internal_error("sso links", e))?;
    let rows: Vec<Row> = sqlx::query_as(&format!("SELECT {COLS} FROM plus_sso_providers ORDER BY created_at")).fetch_all(&state.db).await.map_err(|e| internal_error("sso providers", e))?;
    let list: Vec<Value> = rows
        .into_iter()
        .map(|r| {
            let links = counts.iter().find(|c| c.0 == r.0).map_or(0, |c| c.1);
            let plain = json!({ "id": r.0, "slug": r.1, "kind": r.2, "name": r.3, "enabled": r.4, "config": r.5, "links": links });
            let has = from_row(&state, r).map(|p| !p.secret.password.is_empty());
            let mut plain = plain;
            plain["has_secret"] = json!(has.unwrap_or(false));
            plain["unreadable"] = json!(has.is_none());
            plain
        })
        .collect();
    Ok(Json(json!({ "base_url": base, "providers": list })))
}

async fn store(state: &AppState, claims: &Claims, id: Option<Uuid>, b: Save) -> R {
    let bad = |e: String| err(StatusCode::BAD_REQUEST, &e);
    let mut old = None;
    let mut old_enabled = false;
    if let Some(id) = id {
        let row: Option<Row> = sqlx::query_as(&format!("SELECT {COLS} FROM plus_sso_providers WHERE id = $1")).bind(id).fetch_optional(&state.db).await.map_err(|e| internal_error("sso provider", e))?;
        let row = row.ok_or_else(|| err(StatusCode::NOT_FOUND, "没有这个登录方式"))?;
        if row.1 != b.slug || Some(b.kind) != serde_json::from_value(Value::String(row.2.clone())).ok() {
            return Err(bad("标识和类型建好后不能改：对方登记的回调地址里有它".into()));
        }
        old_enabled = row.4;
        old = from_row(state, row);
    }
    let mut cfg = b.config;
    let mut secret = old.as_ref().map(|o| o.secret.clone()).unwrap_or_default();
    let new_secret = b.secret.filter(|s| !s.is_empty());
    let renewed = new_secret.is_some();
    if let Some(s) = new_secret {
        secret.password = s;
    }
    validate(&b.slug, &b.name, b.kind, &mut cfg, &secret).map_err(bad)?;
    // The stored secret goes only where it was meant to go. Compared after the
    // check has tidied the addresses.
    if let Some(o) = old.as_ref().filter(|o| !renewed && !o.secret.password.is_empty()) {
        let place = |c: &Config| [c.issuer.clone(), c.token_url.clone(), c.url.clone()];
        if place(&o.cfg) != place(&cfg) {
            return Err(bad("服务地址改了，请重新填写密钥或密码".into()));
        }
    }
    if b.kind == Kind::Saml && secret.saml_key.is_empty() {
        (secret.saml_key, secret.saml_cert) = tokio::task::spawn_blocking(saml::new_key).await.map_err(|e| internal_error("sso key", e))?.map_err(bad)?;
    }
    let sealed = secrets_crypto::encrypt_credential(&serde_json::to_string(&secret).unwrap_or_default(), &state.config.jwt_secret).map_err(|e| internal_error("sso secret", e))?;
    let new_id = id.unwrap_or_else(Uuid::new_v4);
    let kind = json!(b.kind).as_str().unwrap_or("").to_string();
    let done = sqlx::query(
        "INSERT INTO plus_sso_providers (id, slug, kind, name, enabled, config, secret) VALUES ($1, $2, $3, $4, $5, $6, $7)
         ON CONFLICT (id) DO UPDATE SET name = $4, enabled = $5, config = $6, secret = $7",
    )
    .bind(new_id)
    .bind(&b.slug)
    .bind(kind)
    .bind(b.name.trim())
    .bind(b.enabled)
    .bind(json!(cfg))
    .bind(sealed)
    .execute(&state.db)
    .await;
    if let Err(e) = done {
        return Err(if e.to_string().contains("duplicate key") { bad("这个标识已经用过了".into()) } else { internal_error("sso provider", e) });
    }
    oidc::forget(new_id);
    if old_enabled && !b.enabled {
        sign_out(state, claims, new_id).await?;
    }
    audit(state, claims, None, "plus.sso.save", "sso", &b.slug).await;
    Ok(Json(json!({ "ok": true, "id": new_id })))
}

async fn create(State(state): State<AppState>, AdminUser(claims): AdminUser, Json(b): Json<Save>) -> R {
    store(&state, &claims, None, b).await
}

async fn update(State(state): State<AppState>, AdminUser(claims): AdminUser, Path(id): Path<Uuid>, Json(b): Json<Save>) -> R {
    store(&state, &claims, Some(id), b).await
}

/// A way in that is closed closes behind those who came through it. Not for the
/// administrator who is doing this.
async fn sign_out(state: &AppState, claims: &Claims, provider: Uuid) -> Result<(), ApiError> {
    let linked: Vec<(Uuid,)> = sqlx::query_as("SELECT user_id FROM plus_sso_links WHERE provider_id = $1 AND user_id <> $2").bind(provider).bind(claims.sub).fetch_all(&state.db).await.map_err(|e| internal_error("sso links", e))?;
    for (user,) in linked {
        door::revoke_all_user_sessions(state, user).await;
    }
    Ok(())
}

async fn remove(State(state): State<AppState>, AdminUser(claims): AdminUser, Path(id): Path<Uuid>) -> R {
    sign_out(&state, &claims, id).await?;
    let gone: Option<(String,)> = sqlx::query_as("DELETE FROM plus_sso_providers WHERE id = $1 RETURNING slug").bind(id).fetch_optional(&state.db).await.map_err(|e| internal_error("sso provider", e))?;
    let (slug,) = gone.ok_or_else(|| err(StatusCode::NOT_FOUND, "没有这个登录方式"))?;
    audit(&state, &claims, None, "plus.sso.remove", "sso", &slug).await;
    Ok(Json(json!({ "ok": true })))
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct Probe {
    /// LDAP: also look this user up.
    user: String,
}

/// Reach the provider and say what was found, without signing anybody in.
async fn test(State(state): State<AppState>, AdminUser(_): AdminUser, Path(id): Path<Uuid>, Json(b): Json<Probe>) -> R {
    let row: Option<Row> = sqlx::query_as(&format!("SELECT {COLS} FROM plus_sso_providers WHERE id = $1")).bind(id).fetch_optional(&state.db).await.map_err(|e| internal_error("sso provider", e))?;
    let p = row.and_then(|r| from_row(&state, r)).ok_or_else(|| err(StatusCode::NOT_FOUND, "没有这个登录方式"))?;
    let base = base(&state).await.map_err(|e| err(StatusCode::BAD_REQUEST, &e))?;
    oidc::forget(p.id);
    let found = match p.kind {
        Kind::Oidc => oidc::probe(&p, &base).await,
        Kind::Oauth2 => oidc::probe_plain(&p, &base).await,
        Kind::Saml => saml::probe(&p).await,
        Kind::Ldap => ldap::probe(&p, b.user.trim()).await,
    };
    found.map(|lines| Json(json!({ "ok": true, "found": lines }))).map_err(|e| err(StatusCode::BAD_GATEWAY, &e))
}

type LinkRow = (Uuid, String, String, String, Option<String>, String, chrono::DateTime<chrono::Utc>, Option<chrono::DateTime<chrono::Utc>>);

async fn links(State(state): State<AppState>, AdminUser(_): AdminUser, Path(id): Path<Uuid>) -> R {
    let rows: Vec<LinkRow> = sqlx::query_as(
        "SELECT l.id, u.email, u.role, l.subject, l.email, l.how, l.created_at, l.last_login FROM plus_sso_links l JOIN users u ON u.id = l.user_id WHERE l.provider_id = $1 ORDER BY u.email LIMIT 1000",
    )
    .bind(id)
    .fetch_all(&state.db)
    .await
    .map_err(|e| internal_error("sso links", e))?;
    let rows: Vec<Value> = rows.into_iter().map(|r| json!({ "id": r.0, "user": r.1, "role": r.2, "subject": r.3, "email": r.4, "how": r.5, "since": r.6, "last_login": r.7 })).collect();
    Ok(Json(json!({ "links": rows })))
}

async fn unlink(State(state): State<AppState>, AdminUser(claims): AdminUser, Path(id): Path<Uuid>) -> R {
    let gone: Option<(Uuid,)> = sqlx::query_as("DELETE FROM plus_sso_links WHERE id = $1 RETURNING user_id").bind(id).fetch_optional(&state.db).await.map_err(|e| internal_error("sso links", e))?;
    let (user,) = gone.ok_or_else(|| err(StatusCode::NOT_FOUND, "没有这条绑定"))?;
    // Whoever came in through it is out as well.
    door::revoke_all_user_sessions(&state, user).await;
    audit(&state, &claims, None, "plus.sso.unlink", "sso", &user.to_string()).await;
    Ok(Json(json!({ "ok": true })))
}

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/plus/sso", get(offered))
        .route("/api/plus/sso/{slug}/start", get(start))
        .route("/api/plus/sso/{slug}/callback", get(callback))
        .route("/api/plus/sso/{slug}/acs", post(acs).layer(DefaultBodyLimit::max(512 * 1024)))
        .route("/api/plus/sso/{slug}/finish", get(finish))
        .route("/api/plus/sso/{slug}/metadata", get(metadata))
        .route("/api/plus/sso/{slug}/login", post(login))
        .route("/api/plus/sso/{slug}/link", post(link_start).delete(unlink_mine))
        .route("/api/plus/sso-mine", get(my_links))
        .route("/api/plus/sso-config", get(config).post(create))
        .route("/api/plus/sso-config/{id}", put(update).delete(remove))
        .route("/api/plus/sso-config/{id}/test", post(test))
        .route("/api/plus/sso-config/{id}/links", get(links))
        .route("/api/plus/sso-link/{id}", delete(unlink))
}

#[cfg(test)]
mod tests;
