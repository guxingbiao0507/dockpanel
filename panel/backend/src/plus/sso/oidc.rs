//! OpenID Connect, and OAuth 2.0 providers that only have a "who am I" address.

use std::collections::HashMap;
use std::sync::{LazyLock, Mutex};
use std::time::{Duration, Instant};

use base64::Engine;
use jsonwebtoken::{jwk::JwkSet, Algorithm, DecodingKey, Validation};
use serde::Deserialize;
use serde_json::{Map, Value};
use sha2::Digest;
use uuid::Uuid;

use super::{check_url, Config, Identity, Kind, Provider, Trip};

pub const WELL_KNOWN: &str = "/.well-known/openid-configuration";
const KEEP: Duration = Duration::from_secs(600);

/// What providers publish about themselves, for ten minutes.
static CACHE: LazyLock<Mutex<HashMap<(Uuid, String), (Instant, String)>>> = LazyLock::new(Default::default);

pub fn forget(id: Uuid) {
    CACHE.lock().unwrap_or_else(|e| e.into_inner()).retain(|k, _| k.0 != id);
}

/// For requests that carry a secret: never sent on to anywhere else.
pub fn client(cfg: &Config) -> Result<reqwest::Client, String> {
    client_with(cfg, reqwest::redirect::Policy::none())
}

/// For what a provider publishes. authentik's metadata address, for one, points
/// on to another page of the same site.
fn reader(cfg: &Config) -> Result<reqwest::Client, String> {
    client_with(cfg, reqwest::redirect::Policy::custom(|a| {
        let near = a.previous().len() <= 3 && a.previous().first().is_some_and(|from| from.origin() == a.url().origin());
        if near { a.follow() } else { a.stop() }
    }))
}

fn client_with(cfg: &Config, policy: reqwest::redirect::Policy) -> Result<reqwest::Client, String> {
    let mut b = reqwest::Client::builder().timeout(Duration::from_secs(15)).connect_timeout(Duration::from_secs(8)).redirect(policy).user_agent("DockPanel");
    if !cfg.ca_pem.trim().is_empty() {
        for c in super::roots(&cfg.ca_pem)? {
            b = b.add_root_certificate(reqwest::Certificate::from_der(c.as_ref()).map_err(|_| "CA 证书不可用")?);
        }
    }
    b.build().map_err(|e| e.to_string())
}

/// The answer's status and body, which is never longer than a megabyte.
async fn read(what: &str, req: reqwest::RequestBuilder) -> Result<(u16, String), String> {
    let mut r = req.send().await.map_err(|e| {
        // reqwest keeps the reason (a refused certificate, say) in the source.
        let mut why = String::new();
        let mut src = std::error::Error::source(&e);
        while let Some(s) = src {
            why = s.to_string();
            src = s.source();
        }
        format!("连不上{what}：{}", if why.is_empty() { e.without_url().to_string() } else { why })
    })?;
    let code = r.status().as_u16();
    if (300..400).contains(&code) {
        return Err(format!("{what}要求跳转到别处，请直接填写最终的地址"));
    }
    let mut body = Vec::new();
    while let Some(part) = r.chunk().await.map_err(|e| format!("读取{what}失败：{}", e.without_url()))? {
        body.extend_from_slice(&part);
        if body.len() > 1 << 20 {
            return Err(format!("{what}返回的内容太大"));
        }
    }
    Ok((code, String::from_utf8_lossy(&body).into_owned()))
}

pub async fn fetch(p: &Provider, what: &str, url: &str, fresh: bool) -> Result<String, String> {
    check_url(what, url, &p.cfg)?;
    let key = (p.id, url.to_string());
    if !fresh {
        if let Some((at, body)) = CACHE.lock().unwrap_or_else(|e| e.into_inner()).get(&key) {
            if at.elapsed() < KEEP {
                return Ok(body.clone());
            }
        }
    }
    let (code, body) = read(what, reader(&p.cfg)?.get(url)).await?;
    if code != 200 {
        return Err(format!("{what}返回了 {code}，请检查地址"));
    }
    CACHE.lock().unwrap_or_else(|e| e.into_inner()).insert(key, (Instant::now(), body.clone()));
    Ok(body)
}

#[derive(Deserialize, Clone)]
struct Discovery {
    issuer: String,
    authorization_endpoint: String,
    token_endpoint: String,
    jwks_uri: String,
    #[serde(default)]
    userinfo_endpoint: Option<String>,
    #[serde(default)]
    token_endpoint_auth_methods_supported: Vec<String>,
}

async fn discover(p: &Provider) -> Result<Discovery, String> {
    let body = fetch(p, "登录服务", &format!("{}{WELL_KNOWN}", p.cfg.issuer.trim_end_matches('/')), false).await?;
    let d: Discovery = serde_json::from_str(&body).map_err(|_| "这个地址返回的不是 OIDC 配置，请检查 Issuer 地址")?;
    if d.issuer.trim_end_matches('/') != p.cfg.issuer.trim_end_matches('/') {
        return Err(format!("登录服务自称是 {}，和填写的 Issuer 地址不一致", d.issuer));
    }
    for (what, url) in [("授权地址", Some(&d.authorization_endpoint)), ("令牌地址", Some(&d.token_endpoint)), ("公钥地址", Some(&d.jwks_uri)), ("用户信息地址", d.userinfo_endpoint.as_ref())] {
        if let Some(url) = url {
            check_url(what, url, &p.cfg)?;
        }
    }
    Ok(d)
}

fn back(p: &Provider, base: &str) -> String {
    format!("{base}/api/plus/sso/{}/callback", p.slug)
}

pub async fn start(p: &Provider, base: &str, t: &Trip) -> Result<String, String> {
    let to = if p.kind == Kind::Oidc { discover(p).await?.authorization_endpoint } else { p.cfg.auth_url.clone() };
    let mut u = url::Url::parse(&to).map_err(|_| "授权地址不合法")?;
    {
        let mut q = u.query_pairs_mut();
        q.append_pair("response_type", "code").append_pair("client_id", &p.cfg.client_id).append_pair("redirect_uri", &back(p, base)).append_pair("state", &t.state);
        q.append_pair("code_challenge", &base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(sha2::Sha256::digest(t.verifier.as_bytes()))).append_pair("code_challenge_method", "S256");
        if !p.cfg.scopes.trim().is_empty() {
            q.append_pair("scope", p.cfg.scopes.trim());
        }
        if p.kind == Kind::Oidc {
            q.append_pair("nonce", &t.nonce);
        }
    }
    Ok(u.into())
}

/// What the provider adds to our address when it sends the browser back.
#[derive(Deserialize, Default)]
pub struct Answer {
    code: Option<String>,
    state: Option<String>,
    iss: Option<String>,
    error: Option<String>,
}

/// Only the code of an error: its text can be written by anybody.
fn plain(code: &str) -> String {
    code.chars().filter(|c| c.is_ascii_alphanumeric() || *c == '_').take(40).collect()
}

pub async fn finish(p: &Provider, base: &str, q: &Answer, t: &Trip) -> Result<Identity, String> {
    if !matches!(p.kind, Kind::Oidc | Kind::Oauth2) {
        return Err("这个登录方式不使用这个地址".into());
    }
    if t.state.is_empty() || q.state.as_deref() != Some(t.state.as_str()) {
        return Err("这次登录已经过期，请重新登录".into());
    }
    if let Some(e) = &q.error {
        return Err(if e == "access_denied" { "登录服务拒绝了这次登录，或者你取消了授权".into() } else { format!("登录服务返回错误：{}", plain(e)) });
    }
    let code = q.code.as_deref().ok_or("登录服务没有返回授权码")?;
    let d = if p.kind == Kind::Oidc { Some(discover(p).await?) } else { None };
    if let (Some(d), Some(iss)) = (&d, &q.iss) {
        if iss.trim_end_matches('/') != d.issuer.trim_end_matches('/') {
            return Err("这个回答来自另一个登录服务".into());
        }
    }

    let (status, body) = exchange(p, base, d.as_ref(), code, &t.verifier).await?;
    let tokens: Value = serde_json::from_str(&body).map_err(|_| format!("令牌地址返回的不是 JSON（状态 {status}）"))?;
    if let Some(e) = tokens["error"].as_str() {
        return Err(match e {
            "invalid_client" => "登录服务不认 Client ID 或 Client Secret，请检查".into(),
            "invalid_grant" => "授权码已经用过或过期，请重新登录".into(),
            e => format!("换取令牌失败：{}", plain(e)),
        });
    }
    let access = tokens["access_token"].as_str().unwrap_or("");

    let claims = if let Some(d) = &d {
        let id = tokens["id_token"].as_str().ok_or("登录服务没有返回 ID Token，请确认 Scopes 里有 openid")?;
        let mut claims = verify(p, d, id, &t.nonce).await?;
        if let Some(url) = d.userinfo_endpoint.as_deref().filter(|_| !access.is_empty()) {
            merge(&mut claims, userinfo(p, url, access).await?)?;
        }
        claims
    } else {
        if access.is_empty() {
            return Err("登录服务没有返回访问令牌".into());
        }
        userinfo(p, &p.cfg.userinfo_url, access).await?
    };
    Ok(identity(p, &claims))
}

/// Hand in the code, together with proof that we are the application it is for.
async fn exchange(p: &Provider, base: &str, d: Option<&Discovery>, code: &str, verifier: &str) -> Result<(u16, String), String> {
    // OIDC says to assume `basic` when the provider does not name its methods.
    let (token_url, basic) = match d {
        Some(d) => (d.token_endpoint.as_str(), !d.token_endpoint_auth_methods_supported.iter().any(|m| m == "client_secret_post")),
        None => (p.cfg.token_url.as_str(), false),
    };
    let to = back(p, base);
    let mut form = vec![("grant_type", "authorization_code"), ("code", code), ("redirect_uri", to.as_str()), ("code_verifier", verifier)];
    let mut req = client(&p.cfg)?.post(token_url).header("Accept", "application/json");
    if basic {
        req = req.basic_auth(urlencoding::encode(&p.cfg.client_id), Some(urlencoding::encode(&p.secret.password)));
    } else {
        form.extend([("client_id", p.cfg.client_id.as_str()), ("client_secret", p.secret.password.as_str())]);
    }
    read("令牌地址", req.form(&form)).await
}

/// Hand in a code that cannot exist. "No such code" means that the client and
/// its secret were accepted; authentik calls a wrong callback a wrong client.
async fn knock(p: &Provider, base: &str, d: Option<&Discovery>) -> Result<String, String> {
    let (status, body) = exchange(p, base, d, "dockpanel-test", &"0".repeat(43)).await?;
    if status == 404 {
        return Err("令牌地址返回了 404，请检查".into());
    }
    match serde_json::from_str::<Value>(&body).ok().as_ref().and_then(|v| v["error"].as_str()) {
        Some("invalid_client") => Err(format!("登录服务不接受：请检查 Client ID、Client Secret，以及对方登记的回调地址是不是 {}", back(p, base))),
        Some("invalid_grant") => Ok("Client ID 和 Client Secret 正确".into()),
        _ => Ok(format!("令牌地址有响应（{status}），密钥对不对要在登录时才知道")),
    }
}

async fn userinfo(p: &Provider, url: &str, access: &str) -> Result<Map<String, Value>, String> {
    let (code, body) = read("用户信息地址", client(&p.cfg)?.get(url).bearer_auth(access).header("Accept", "application/json")).await?;
    if code != 200 {
        return Err(format!("用户信息地址返回了 {code}"));
    }
    serde_json::from_str(&body).map_err(|_| "用户信息不是 JSON".into())
}

/// Add what the ID token leaves out. An address and whether it is verified
/// belong together, so both come from the same place.
fn merge(claims: &mut Map<String, Value>, more: Map<String, Value>) -> Result<(), String> {
    if more.get("sub") != claims.get("sub") {
        return Err("用户信息和 ID Token 说的不是同一个人".into());
    }
    if !claims.contains_key("email") {
        claims.remove("email_verified");
    }
    let had_email = claims.contains_key("email");
    for (k, v) in more {
        if !(had_email && k == "email_verified") {
            claims.entry(k).or_insert(v);
        }
    }
    Ok(())
}

async fn verify(p: &Provider, d: &Discovery, token: &str, nonce: &str) -> Result<Map<String, Value>, String> {
    let head = jsonwebtoken::decode_header(token).map_err(|_| "ID Token 格式不对")?;
    let key = match head.alg {
        // Signed with the client secret: authentik does so without a signing key.
        Algorithm::HS256 | Algorithm::HS384 | Algorithm::HS512 => DecodingKey::from_secret(p.secret.password.as_bytes()),
        _ => match pick(&fetch(p, "公钥地址", &d.jwks_uri, false).await?, head.kid.as_deref()) {
            Some(k) => k,
            // Keys are rotated: look once more before giving up.
            None => pick(&fetch(p, "公钥地址", &d.jwks_uri, true).await?, head.kid.as_deref()).ok_or("ID Token 的签名公钥不在登录服务公布的列表里")?,
        },
    };
    check(token, &key, head.alg, &d.issuer, &p.cfg.client_id, nonce)
}

fn pick(jwks: &str, kid: Option<&str>) -> Option<DecodingKey> {
    let set: JwkSet = serde_json::from_str(jwks).ok()?;
    let usable = |k: &&jsonwebtoken::jwk::Jwk| k.common.public_key_use != Some(jsonwebtoken::jwk::PublicKeyUse::Encryption) && !matches!(k.algorithm, jsonwebtoken::jwk::AlgorithmParameters::OctetKey(_));
    let mut keys = set.keys.iter().filter(usable).filter(|k| kid.is_none() || k.common.key_id.as_deref() == kid);
    let first = keys.next()?;
    // Without a name only a single key is unambiguous.
    if kid.is_none() && keys.next().is_some() {
        return None;
    }
    DecodingKey::from_jwk(first).ok()
}

fn check(token: &str, key: &DecodingKey, alg: Algorithm, issuer: &str, client_id: &str, nonce: &str) -> Result<Map<String, Value>, String> {
    let mut v = Validation::new(alg);
    v.leeway = 60;
    v.validate_nbf = true;
    v.set_issuer(&[issuer]);
    v.set_audience(&[client_id]);
    v.set_required_spec_claims(&["exp", "iss", "aud", "sub"]);
    let claims = jsonwebtoken::decode::<Map<String, Value>>(token, key, &v)
        .map_err(|e| {
            use jsonwebtoken::errors::ErrorKind::*;
            match e.kind() {
                InvalidSignature => "ID Token 的签名不对".to_string(),
                ExpiredSignature | ImmatureSignature => "ID Token 已过期或还没生效，请检查两台服务器的时间".into(),
                InvalidAudience => "ID Token 不是发给这个面板的".into(),
                InvalidIssuer => "ID Token 不是这个登录服务签发的".into(),
                _ => "ID Token 验证失败".into(),
            }
        })?
        .claims;
    if claims.get("azp").and_then(Value::as_str).is_some_and(|a| a != client_id) {
        return Err("ID Token 不是发给这个面板的".into());
    }
    if nonce.is_empty() || claims.get("nonce").and_then(Value::as_str) != Some(nonce) {
        return Err("ID Token 不属于这次登录，请重新登录".into());
    }
    Ok(claims)
}

/// A field by name, or by path for providers that nest (`realm_access.roles`).
fn field<'a>(claims: &'a Map<String, Value>, name: &str) -> Option<&'a Value> {
    claims.get(name).or_else(|| {
        let mut parts = name.split('.');
        let mut v = claims.get(parts.next()?)?;
        for p in parts {
            v = v.get(p)?;
        }
        Some(v)
    })
}

fn text(v: &Value) -> Option<String> {
    match v {
        Value::String(s) if !s.trim().is_empty() => Some(s.trim().to_string()),
        Value::Number(n) => Some(n.to_string()),
        _ => None,
    }
}

fn identity(p: &Provider, claims: &Map<String, Value>) -> Identity {
    let c = &p.cfg;
    let or = |a: &str, b: &'static str| if a.trim().is_empty() { b.to_string() } else { a.trim().to_string() };
    // In OIDC only `sub` is promised to stay the same person.
    let id = if p.kind == Kind::Oidc { "sub".to_string() } else { or(&c.attr_id, "id") };
    let groups = match field(claims, &or(&c.attr_groups, "groups")) {
        Some(Value::Array(a)) => a.iter().filter_map(text).collect(),
        Some(v) => text(v).into_iter().collect(),
        None => Vec::new(),
    };
    let mail = or(&c.attr_email, "email");
    Identity {
        subject: field(claims, &id).and_then(text).unwrap_or_default(),
        email: field(claims, &mail).and_then(text),
        // The flag speaks of `email` and of no other field.
        email_verified: mail == "email" && match claims.get("email_verified") {
            Some(Value::Bool(b)) => *b,
            Some(Value::String(s)) => s == "true",
            _ => false,
        },
        groups,
    }
}

pub async fn probe(p: &Provider, base: &str) -> Result<Vec<String>, String> {
    let d = discover(p).await?;
    let set: JwkSet = serde_json::from_str(&fetch(p, "公钥地址", &d.jwks_uri, true).await?).map_err(|_| "公钥地址返回的内容不对")?;
    let keys = if set.keys.is_empty() { "没有公布签名公钥：ID Token 会用 Client Secret 签名".into() } else { format!("签名公钥 {} 把", set.keys.len()) };
    let info = if d.userinfo_endpoint.is_some() { "有用户信息地址" } else { "没有用户信息地址，邮箱和用户组只从 ID Token 里取" };
    Ok(vec![format!("Issuer：{}", d.issuer), keys, info.into(), knock(p, base, Some(&d)).await?])
}

/// Nothing is published for plain OAuth 2.0: see whether the addresses answer.
pub async fn probe_plain(p: &Provider, base: &str) -> Result<Vec<String>, String> {
    let c = client(&p.cfg)?;
    let token = knock(p, base, None).await?;
    let (info, _) = read("用户信息地址", c.get(&p.cfg.userinfo_url)).await?;
    if info == 404 {
        return Err("用户信息地址返回了 404，请检查".into());
    }
    Ok(vec![token, format!("用户信息地址有响应（{info}）"), "其余的要在真正登录时才能验证".into()])
}

#[cfg(test)]
pub mod tests {
    use super::*;
    use serde_json::json;

    fn provider(kind: Kind, cfg: Config) -> Provider {
        Provider { id: Uuid::nil(), slug: "t".into(), kind, name: "T".into(), enabled: true, cfg, secret: Default::default() }
    }

    fn obj(v: Value) -> Map<String, Value> {
        v.as_object().unwrap().clone()
    }

    #[test]
    fn an_id_token_is_only_good_for_this_client_issuer_and_login() {
        let now = chrono::Utc::now().timestamp();
        let good = json!({ "iss": "https://idp/", "aud": "me", "sub": "u1", "nonce": "n", "exp": now + 60, "email": "a@b.c" });
        let sign = |c: &Value, key: &str| jsonwebtoken::encode(&jsonwebtoken::Header::default(), c, &jsonwebtoken::EncodingKey::from_secret(key.as_bytes())).unwrap();
        let ok = |t: &str| check(t, &DecodingKey::from_secret(b"s"), Algorithm::HS256, "https://idp/", "me", "n");
        assert_eq!(ok(&sign(&good, "s")).unwrap()["sub"], "u1");
        assert!(ok(&sign(&good, "other")).unwrap_err().contains("签名"));
        for (k, v) in [("iss", json!("https://evil/")), ("aud", json!("other")), ("nonce", json!("old")), ("exp", json!(now - 600)), ("azp", json!("other")), ("nonce", Value::Null)] {
            let mut bad = good.clone();
            bad[k] = v;
            assert!(ok(&sign(&bad, "s")).is_err(), "{k}");
        }
        assert!(check(&sign(&json!({ "iss": "https://idp/", "aud": "me", "sub": "u", "exp": now + 60 }), "s"), &DecodingKey::from_secret(b"s"), Algorithm::HS256, "https://idp/", "me", "").is_err(), "an empty nonce matches nothing");
    }

    #[tokio::test]
    async fn published_pages_may_move_within_their_own_site_only() {
        use axum::{response::Redirect, routing::get, Router};
        let _ = rustls::crypto::aws_lc_rs::default_provider().install_default();
        let serve = |r: Router| async {
            let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let at = format!("http://{}", l.local_addr().unwrap());
            tokio::spawn(async move { axum::serve(l, r).await });
            at
        };
        let other = serve(Router::new().route("/real", get(|| async { "elsewhere" }))).await;
        let away = format!("{other}/real");
        let home = serve(Router::new().route("/real", get(|| async { "here" })).route("/near", get(|| async { Redirect::to("/real") })).route("/loop", get(|| async { Redirect::to("/loop") })).route("/away", get(move || async move { Redirect::to(&away) }))).await;
        let p = provider(Kind::Saml, Config { allow_http: true, ..Default::default() });
        assert_eq!(fetch(&p, "x", &format!("{home}/near"), true).await.unwrap(), "here");
        assert!(fetch(&p, "x", &format!("{home}/away"), true).await.is_err());
        assert!(fetch(&p, "x", &format!("{home}/loop"), true).await.is_err());
        assert_eq!(client(&p.cfg).unwrap().get(format!("{home}/near")).send().await.unwrap().status(), 303);
    }

    #[test]
    fn a_shared_secret_cannot_be_published_as_a_key() {
        let oct = json!({ "keys": [{ "kty": "oct", "kid": "a", "k": "c2VjcmV0" }] }).to_string();
        assert!(pick(&oct, Some("a")).is_none());
    }

    #[test]
    fn fields_are_found_by_name_and_by_path() {
        let c = obj(json!({ "sub": "s", "id": 42, "realm_access": { "roles": ["a", "b"] }, "http://x.y/groups": "ops", "mail": " a@b.c ", "email_verified": "true" }));
        let i = identity(&provider(Kind::Oauth2, Config { attr_groups: "realm_access.roles".into(), attr_email: "mail".into(), ..Default::default() }), &c);
        assert_eq!(i, Identity { subject: "42".into(), email: Some("a@b.c".into()), email_verified: false, groups: vec!["a".into(), "b".into()] });
        let i = identity(&provider(Kind::Oidc, Config { attr_groups: "http://x.y/groups".into(), attr_id: "id".into(), ..Default::default() }), &c);
        assert_eq!((i.subject.as_str(), i.groups), ("s", vec!["ops".to_string()]), "OIDC always goes by sub");
    }

    #[test]
    fn only_the_standard_address_can_be_verified() {
        let c = obj(json!({ "sub": "1", "email": "me@x.test", "email_verified": true, "upn": "boss@x.test" }));
        assert!(identity(&provider(Kind::Oidc, Config::default()), &c).email_verified);
        let i = identity(&provider(Kind::Oidc, Config { attr_email: "upn".into(), ..Default::default() }), &c);
        assert_eq!((i.email.as_deref(), i.email_verified), (Some("boss@x.test"), false));
    }

    #[test]
    fn userinfo_cannot_vouch_for_the_address_in_the_token() {
        let mut c = obj(json!({ "sub": "s", "email": "admin@x" }));
        merge(&mut c, obj(json!({ "sub": "s", "email": "me@x", "email_verified": true, "groups": ["g"] }))).unwrap();
        assert_eq!((c.get("email_verified"), &c["email"], &c["groups"]), (None, &json!("admin@x"), &json!(["g"])));
        let mut c = obj(json!({ "sub": "s", "email_verified": true }));
        merge(&mut c, obj(json!({ "sub": "s", "email": "me@x" }))).unwrap();
        assert!(!c.contains_key("email_verified"));
        assert!(merge(&mut c, obj(json!({ "sub": "other" }))).is_err());
    }
}
