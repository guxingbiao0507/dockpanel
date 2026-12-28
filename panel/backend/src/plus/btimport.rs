//! Import from BaoTa: turn a bundle written by `scripts/plus/bt-export.py`
//! into sites, databases and scheduled tasks here.
//!
//! Sites and databases are created through the panel's own handlers, so every
//! rule they enforce (ownership, limits, naming, the rate limit on new sites)
//! applies to an import exactly as it does to a click. This module only decides
//! what to ask for and reports each step.

use axum::{
    extract::{Path, State},
    http::{HeaderMap, StatusCode},
    routing::post,
    Json, Router,
};
use serde_json::{json, Value};
use uuid::Uuid;

use super::{audit, pass, R};
use crate::auth::{AdminUser, AuthUser, Claims, ServerScope};
use crate::error::ApiError;
use crate::routes::{databases, sites};
use crate::services::agent::{AgentError, AgentHandle};
use crate::AppState;

/// A little more than the node allows a dump (`DB_RESTORE_SECS` there).
const DB_LOAD_SECS: u64 = 3700;

const NATIVE_PHP: &[&str] = &["8.1", "8.2", "8.3", "8.4", "8.5"];
const LEGACY_PHP: &[&str] = &["5.6", "7.0", "7.1", "7.2", "7.3", "7.4", "8.0"];

fn why(e: ApiError) -> String {
    e.1 .0.get("error").and_then(|m| m.as_str()).unwrap_or("未知错误").to_string()
}

fn valid_domain(d: &str) -> bool {
    d.len() <= 253
        && d.contains('.')
        && d.split('.').all(|l| !l.is_empty() && l.len() <= 63 && l.chars().all(|c| c.is_ascii_alphanumeric() || c == '-') && !l.starts_with('-') && !l.ends_with('-'))
}

/// `74` → `7.4`, `82` → `8.2`. Anything else is not a version.
fn php_dotted(v: &str) -> Option<String> {
    let b = v.as_bytes();
    (b.len() == 2 && b.iter().all(u8::is_ascii_digit)).then(|| format!("{}.{}", b[0] as char, b[1] as char))
}

/// `http://127.0.0.1:3000` → 3000, only for a bare local target.
fn local_port(target: &str) -> Option<i32> {
    let rest = target.strip_prefix("http://")?;
    let (host, port) = rest.trim_end_matches('/').split_once(':')?;
    (matches!(host, "127.0.0.1" | "localhost") && !port.contains('/')).then(|| port.parse().ok()).flatten()
}

/// What importing one BaoTa site will ask this panel for.
pub fn plan(site: &Value) -> Value {
    let mut notes: Vec<String> = Vec::new();
    let mut blockers: Vec<String> = Vec::new();
    let names: Vec<String> = site["domains"]
        .as_array()
        .map(|a| a.iter().filter(|d| matches!(d["port"].as_i64(), Some(80) | Some(443) | None)).filter_map(|d| d["name"].as_str()).map(|s| s.trim().to_ascii_lowercase()).collect())
        .unwrap_or_default();
    let own = site["name"].as_str().unwrap_or("").trim().to_ascii_lowercase();
    let domain = std::iter::once(own.clone()).chain(names.iter().cloned()).find(|d| valid_domain(d)).unwrap_or_default();
    if domain.is_empty() {
        blockers.push("站点没有可用的域名（站点名和绑定域名都不是合法域名）".into());
    }
    let mut aliases: Vec<String> = Vec::new();
    for n in names {
        let plain = n.strip_prefix("*.").unwrap_or(&n);
        if n != domain && valid_domain(plain) && !aliases.contains(&n) {
            aliases.push(n);
        }
    }

    let kind = site["project_type"].as_str().unwrap_or("PHP").to_ascii_lowercase();
    let proxies = site["proxies"].as_array().cloned().unwrap_or_default();
    let (mut runtime, mut php, mut legacy, mut port) = ("static".to_string(), Value::Null, String::new(), Value::Null);
    // A site whose whole traffic goes to a local process is a proxy site here.
    let whole_local = proxies.iter().filter(|p| p["enabled"] != false).find_map(|p| {
        let path = p["path"].as_str().unwrap_or("").trim();
        (path == "/" || path == "^~ /").then(|| p["target"].as_str().and_then(local_port)).flatten()
    });
    match kind.as_str() {
        "php" => match site["php_version"].as_str() {
            Some("00") | None => {}
            Some(v) => match php_dotted(v) {
                Some(d) if NATIVE_PHP.contains(&d.as_str()) => {
                    runtime = "php".into();
                    php = json!(d);
                }
                Some(d) if LEGACY_PHP.contains(&d.as_str()) => {
                    runtime = "php".into();
                    php = json!("8.3");
                    notes.push(format!("PHP {d} 由「旧版 PHP」容器提供，首次使用会自动安装"));
                    legacy = d;
                }
                _ => {
                    runtime = "php".into();
                    php = json!("8.3");
                    notes.push(format!("宝塔里的 PHP 版本「{v}」无法识别，先按 8.3 创建，请导入后核对"));
                }
            },
        },
        "html" => {}
        _ => {
            if whole_local.is_none() && kind != "proxy" {
                notes.push(format!("{} 项目：这里先建成静态站点，运行环境需要另行部署", site["project_type"].as_str().unwrap_or("其他")));
            }
        }
    }
    if let Some(p) = whole_local {
        runtime = "proxy".into();
        php = Value::Null;
        legacy.clear();
        port = json!(p);
        notes.push(format!("整站转发到本机 {p} 端口：后端进程不会随站点迁移，可用「进程守护」重新拉起"));
    }

    // Every other proxy becomes a rule of the site additions.
    let mut rules: Vec<Value> = Vec::new();
    for p in proxies.iter().filter(|p| p["enabled"] != false) {
        let path = p["path"].as_str().unwrap_or("").trim().to_string();
        let target = p["target"].as_str().unwrap_or("").trim().to_string();
        if whole_local.is_some() && (path == "/" || path == "^~ /") {
            continue;
        }
        if path.is_empty() || !(target.starts_with("http://") || target.starts_with("https://")) {
            notes.push(format!("反向代理「{}」无法自动转换，请对照迁移包里的 proxy 配置手工添加", p["name"].as_str().unwrap_or("")));
            continue;
        }
        let host = match p["host_header"].as_str() {
            Some("$host") | None => String::new(),
            Some(h) => h.to_string(),
        };
        let subs: Vec<Value> = p["sub_filters"].as_array().map(|a| a.iter().map(|s| json!([s["from"], s["to"]])).collect()).unwrap_or_default();
        rules.push(json!({
            "name": p["name"].as_str().unwrap_or("proxy").chars().filter(|c| !c.is_control()).take(60).collect::<String>(),
            "path": path, "target": target, "host": host, "websocket": p["websocket"] == true,
            "sni": target.starts_with("https://"), "sub_filters": subs, "enabled": true,
        }));
        if p["cache"] == true || p["advanced"] == true {
            notes.push(format!("反向代理「{}」在宝塔里开了缓存或高级配置，这部分没有迁移", p["name"].as_str().unwrap_or("")));
        }
    }

    let ports: Vec<String> = site["domains"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|d| Some((d["name"].as_str()?, d["port"].as_i64().filter(|p| !matches!(p, 80 | 443))?)))
        .map(|(n, p)| format!("{n}:{p}"))
        .collect();
    if !ports.is_empty() {
        notes.push(format!("这些端口绑定没有迁移：{}。这里的站点只用 80 和 443", ports.join("、")));
    }
    if let Some(e) = site["bundle"]["files_error"].as_str() {
        notes.push(format!("站点文件没有拉取成功：{e}"));
    }
    notes.extend(site["pull_notes"].as_array().into_iter().flatten().filter_map(|n| n.as_str()).map(str::to_string));
    if site["compat"]["apache_htaccess"] == true {
        notes.push("源站是 Apache，.htaccess 规则需要手工改写成 nginx 伪静态".into());
    }
    for (flag, text) in [("redirects", "重定向规则没有迁移，请对照迁移包里的 redirect 配置重新设置"), ("dir_auth", "目录密码保护没有迁移"), ("bindings", "子目录绑定没有迁移")] {
        if site[flag].as_array().is_some_and(|a| !a.is_empty()) {
            notes.push(text.into());
        }
    }
    if site["hotlink"]["enabled"] == true {
        notes.push("防盗链没有迁移，可在「站点增强 → 防火墙」里重新开启".into());
    }
    if site["status"] == "stopped" {
        notes.push("这个站点在宝塔里是停用状态".into());
    }
    let has = &site["_has"];
    if site["ssl"]["enabled"] == true && !(has["cert"] == true && has["key"] == true) {
        notes.push("证书私钥不在迁移包里（导出时未加 --with-secrets），导入后需要重新签发或上传证书".into());
    }
    json!({
        "domain": domain, "aliases": aliases, "runtime": runtime, "php_version": php, "legacy_php": legacy, "proxy_port": port,
        "proxies": rules, "rewrite": site["rewrite"]["present"] == true && site["compat"]["apache_htaccess"] != true,
        "ssl": has["cert"] == true && has["key"] == true, "files": has["files"] == true,
        "notes": notes, "blockers": blockers,
    })
}

/// Native PHP versions installed on the node, or `None` when it could not say.
async fn installed_php(agent: &crate::services::agent::AgentHandle) -> Option<Vec<String>> {
    let v = agent.get("/php/versions").await.ok()?;
    Some(v["versions"].as_array()?.iter().filter(|x| x["installed"] == true).filter_map(|x| x["version"].as_str().map(str::to_string)).collect())
}

/// Fit a plan to the PHP versions the node really has. A site on a legacy PHP
/// only needs some native version underneath; a site on a native version needs
/// exactly that one, and says so before anything is created.
pub fn fit_php(p: &mut Value, installed: &[String]) {
    if p["runtime"] != "php" {
        return;
    }
    let want = p["php_version"].as_str().unwrap_or("").to_string();
    if installed.iter().any(|v| *v == want) {
        return;
    }
    let legacy = !p["legacy_php"].as_str().unwrap_or("").is_empty();
    match (legacy, installed.last()) {
        (true, Some(base)) => p["php_version"] = json!(base),
        _ => {
            if let Some(b) = p["blockers"].as_array_mut() {
                b.push(json!(format!("本节点还没有安装 PHP {want}：请先在任一 PHP 站点的「PHP 版本」里安装它，再导入这个站点")));
            }
        }
    }
}

async fn agent_inspect(agent: &crate::services::agent::AgentHandle, dir: &str) -> Result<Value, ApiError> {
    agent.post("/plus/bt/inspect", Some(json!({ "dir": dir }))).await.map_err(|e| pass("宝塔导入", e))
}

fn dir_of(body: &Value) -> Result<String, ApiError> {
    body["dir"].as_str().map(str::trim).filter(|d| !d.is_empty()).map(str::to_string).ok_or_else(|| crate::error::err(StatusCode::BAD_REQUEST, "请填写迁移包所在目录"))
}

/// POST /api/plus/bt/inspect — read a bundle and say what importing it would do.
async fn inspect(State(state): State<AppState>, AdminUser(claims): AdminUser, ServerScope(server_id, agent): ServerScope, Json(body): Json<Value>) -> R {
    let mut out = agent_inspect(&agent, &dir_of(&body)?).await?;
    let existing: Vec<(String,)> = sqlx::query_as("SELECT domain FROM sites WHERE server_id = $1").bind(server_id).fetch_all(&state.db).await.unwrap_or_default();
    let existing: Vec<String> = existing.into_iter().map(|d| d.0).collect();
    let php = installed_php(&agent).await;
    if let Some(list) = out["manifest"]["sites"].as_array_mut() {
        for s in list {
            let mut p = plan(s);
            if let Some(v) = &php {
                fit_php(&mut p, v);
            }
            p["exists"] = json!(existing.iter().any(|d| Some(d.as_str()) == p["domain"].as_str()));
            s["_plan"] = p;
        }
    }
    let limit: Option<(String,)> = sqlx::query_as("SELECT value FROM settings WHERE key = 'security_site_rate_limit'").fetch_optional(&state.db).await.ok().flatten();
    let recent: (i64,) = sqlx::query_as("SELECT COUNT(*) FROM sites WHERE user_id = $1 AND created_at > NOW() - INTERVAL '1 hour'").bind(claims.sub).fetch_one(&state.db).await.unwrap_or((0,));
    out["site_rate_limit"] = json!({ "per_hour": limit.and_then(|l| l.0.trim().parse::<i64>().ok()), "used": recent.0 });
    Ok(Json(out))
}

/// One row per site an import created, so the import can be taken back.
pub const DDL: &str = "CREATE TABLE IF NOT EXISTS plus_bt_imports (
    id UUID PRIMARY KEY,
    server_id UUID NOT NULL,
    site_id UUID NOT NULL,
    user_id UUID NOT NULL,
    domain TEXT NOT NULL,
    source TEXT NOT NULL,
    bundle TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    undone_at TIMESTAMPTZ
)";

struct Steps(Vec<Value>);
impl Steps {
    fn ok(&mut self, step: &str, detail: impl Into<String>) {
        self.0.push(json!({ "step": step, "ok": true, "detail": detail.into() }));
    }
    fn bad(&mut self, step: &str, detail: impl Into<String>) {
        self.0.push(json!({ "step": step, "ok": false, "detail": detail.into() }));
    }
    /// Something left for the person to do; not a failure of the import.
    fn note(&mut self, detail: impl Into<String>) {
        self.0.push(json!({ "step": "提示", "ok": true, "note": true, "detail": detail.into() }));
    }
}

/// The additions a site needs on top of the panel's vhost, in the order to try them.
fn vhost_parts(rewrite: &str, proxies: &[Value], legacy_php: &str) -> Vec<(String, Value)> {
    let mut out = Vec::new();
    if !rewrite.trim().is_empty() {
        out.push(("伪静态".to_string(), json!({ "rewrite": rewrite, "rewrite_preset": "宝塔导入" })));
    }
    if !proxies.is_empty() {
        out.push(("反向代理".to_string(), json!({ "proxies": proxies })));
    }
    if !legacy_php.is_empty() {
        out.push((format!("旧版 PHP {legacy_php}"), json!({ "php_version": legacy_php })));
    }
    out
}

fn with_part(base: &Value, part: &Value) -> Value {
    let mut out = base.clone();
    if let (Some(o), Some(p)) = (out.as_object_mut(), part.as_object()) {
        o.extend(p.clone());
    }
    out
}

/// A name the panel's database rules accept, as close to the original as possible.
fn db_name(orig: &str) -> String {
    let mut n: String = orig.chars().map(|c| if c.is_ascii_alphanumeric() || c == '_' { c.to_ascii_lowercase() } else { '_' }).take(32).collect();
    if !n.starts_with(|c: char| c.is_ascii_lowercase()) {
        n = format!("db_{n}").chars().take(32).collect();
    }
    n
}

/// POST /api/plus/bt/import-site — create one site from the bundle, with its
/// aliases, rewrite rules, proxies, certificate, files and chosen databases.
async fn import_site(State(state): State<AppState>, AdminUser(claims): AdminUser, ServerScope(server_id, agent): ServerScope, headers: HeaderMap, Json(body): Json<Value>) -> R {
    // A site of some size takes far longer than one request may: files alone can
    // be an hour, and every database comes on top.
    super::jobs::run(claims.sub, import_site_now(state, claims, server_id, agent, headers, body)).await
}

async fn import_site_now(state: AppState, claims: Claims, server_id: Uuid, agent: AgentHandle, headers: HeaderMap, body: Value) -> R {
    let dir = dir_of(&body)?;
    let name = body["site"].as_str().unwrap_or("").to_string();
    let with_files = body["with_files"] != false;
    let want_dbs: Vec<String> = body["databases"].as_array().map(|a| a.iter().filter_map(|x| x.as_str().map(str::to_string)).collect()).unwrap_or_default();
    let info = agent_inspect(&agent, &dir).await?;
    let manifest = &info["manifest"];
    let site = manifest["sites"].as_array().and_then(|a| a.iter().find(|s| s["name"].as_str() == Some(name.as_str()))).cloned().ok_or_else(|| crate::error::err(StatusCode::NOT_FOUND, "迁移包里没有这个站点"))?;
    let mut p = plan(&site);
    if let Some(v) = installed_php(&agent).await {
        fit_php(&mut p, &v);
    }
    let mut steps = Steps(Vec::new());
    if let Some(b) = p["blockers"].as_array().and_then(|a| a.first()).and_then(|b| b.as_str()) {
        steps.bad("创建站点", b);
        return Ok(Json(json!({ "ok": false, "steps": steps.0 })));
    }
    let domain = p["domain"].as_str().unwrap_or("").to_string();

    // 1. The site itself, through the panel's own handler.
    let req: sites::CreateSiteRequest = serde_json::from_value(json!({ "domain": domain, "runtime": p["runtime"], "php_version": p["php_version"], "proxy_port": p["proxy_port"] }))
        .map_err(|e| crate::error::err(StatusCode::INTERNAL_SERVER_ERROR, &e.to_string()))?;
    let created = sites::create(State(state.clone()), AuthUser(claims.clone()), ServerScope(server_id, agent.clone()), headers.clone(), Json(req)).await;
    let site_id: Uuid = match created {
        Ok((_, Json(s))) => {
            steps.ok("创建站点", format!("{domain}（{}）", p["runtime"].as_str().unwrap_or("")));
            s.id
        }
        Err(e) => {
            let (code, msg) = (e.0, why(e));
            steps.bad("创建站点", if code == StatusCode::TOO_MANY_REQUESTS { format!("{msg}。面板限制了每小时新建站点的数量，可在「安全」设置里调高后继续") } else { msg });
            return Ok(Json(json!({ "ok": false, "steps": steps.0 })));
        }
    };

    // From here on the import can be undone as a whole.
    let import_id = Uuid::new_v4();
    if let Err(e) = sqlx::query("INSERT INTO plus_bt_imports (id, server_id, site_id, user_id, domain, source, bundle) VALUES ($1, $2, $3, $4, $5, $6, $7)")
        .bind(import_id).bind(server_id).bind(site_id).bind(claims.sub).bind(&domain).bind(&name).bind(&dir).execute(&state.db).await
    {
        tracing::error!("plus: could not record the import of {domain}: {e}");
    }
    let rewrite_config = body["rewrite_db_config"] != false;
    let mut files_in_place = false;

    // 2. Extra domains.
    for alias in p["aliases"].as_array().into_iter().flatten().filter_map(|a| a.as_str()) {
        let b: sites::AddAliasBody = match serde_json::from_value(json!({ "alias": alias })) {
            Ok(b) => b,
            Err(_) => continue,
        };
        match sites::add_alias(State(state.clone()), AuthUser(claims.clone()), Path(site_id), headers.clone(), Json(b)).await {
            Ok(_) => steps.ok("附加域名", alias),
            Err(e) => steps.bad("附加域名", format!("{alias}：{}", why(e))),
        }
    }

    // 3. Rewrite rules, path proxies and legacy PHP. Added one at a time, keeping
    // what worked: an image that cannot be fetched must not cost the site its
    // rewrite rules. PHP comes last because it is the slow one.
    let parts = agent.post("/plus/bt/site-parts", Some(json!({ "dir": dir, "site": name }))).await.map_err(|e| pass("宝塔导入", e));
    let parts = match parts {
        Ok(v) => v,
        Err(e) => {
            steps.bad("读取站点配置", why(e));
            json!({})
        }
    };
    let rewrite = if p["rewrite"] == true { parts["rewrite"].as_str().unwrap_or("").to_string() } else { String::new() };
    let legacy = p["legacy_php"].as_str().unwrap_or("");
    let rules = p["proxies"].as_array().cloned().unwrap_or_default();
    let base_php = p["php_version"].as_str().unwrap_or("");
    let (mut vhost, mut applied, mut failed) = (json!({}), Vec::new(), Vec::new());
    for (what, part) in vhost_parts(&rewrite, &rules, legacy) {
        let next = with_part(&vhost, &part);
        match agent.put_long(&format!("/plus/vhost/{domain}"), next.clone(), 1800).await {
            Ok(_) => {
                vhost = next;
                applied.push(what);
            }
            Err(e) => {
                let mut msg = format!("{what} 没有生效：{}", why(pass("站点配置", e)));
                if part.get("php_version").is_some() {
                    msg.push_str(&format!("。站点暂时用 PHP {base_php} 运行；处理好之后，在站点设置的「PHP 版本」里选 PHP {legacy} 即可"));
                }
                failed.push(msg);
            }
        }
    }
    if !applied.is_empty() {
        steps.ok("站点配置", applied.join("、"));
    }
    for msg in failed {
        steps.bad("站点配置", msg);
    }

    // 4. Certificate.
    if p["ssl"] == true {
        let cert = json!({ "certificate": parts["certificate"], "private_key": parts["private_key"] });
        match sites::upload_ssl(State(state.clone()), AuthUser(claims.clone()), Path(site_id), headers.clone(), Json(cert)).await {
            Ok(_) => steps.ok("证书", "已安装迁移包里的证书"),
            Err(e) => steps.bad("证书", why(e)),
        }
    }

    // 5. Files.
    if with_files && p["files"] == true {
        match agent.post_long("/plus/bt/site-files", Some(json!({ "dir": dir, "site": name, "domain": domain })), 3900).await {
            Ok(v) => {
                let note = v["note"].as_str().unwrap_or("");
                let what = match (v["files"].as_u64(), v["bytes"].as_u64()) {
                    (Some(n), _) => format!("{n} 个文件"),
                    (None, Some(b)) => format!("已解压（压缩包 {:.1} MB）", b as f64 / 1048576.0),
                    _ => "已解压".to_string(),
                };
                steps.ok("站点文件", format!("{what}{}", if note.is_empty() { String::new() } else { format!("；{note}") }));
                files_in_place = true;
            }
            Err(e) => steps.bad("站点文件", why(pass("站点文件", e))),
        }
    } else if with_files {
        steps.bad("站点文件", match site["bundle"]["files_error"].as_str() {
            Some(e) => format!("没有导入：从宝塔拉取时就没有成功：{e}"),
            None if manifest["mode"] == "api" => "这次拉取没有包含站点文件（拉取时需要勾选「拉取站点文件」）".into(),
            None => "迁移包里没有这个站点的文件（导出时需要加 --with-files）".into(),
        });
    }

    // 6. Databases.
    for orig in &want_dbs {
        let row = manifest["databases"].as_array().and_then(|a| a.iter().find(|d| d["name"].as_str() == Some(orig.as_str())));
        let Some(row) = row else {
            steps.bad("数据库", format!("{orig}：迁移包里没有这个数据库"));
            continue;
        };
        if row["type"].as_str().unwrap_or("MySQL") != "MySQL" || row["_has"]["dump"] != true {
            steps.bad("数据库", match row["dump_error"].as_str() {
                Some(e) => format!("{orig}：没有导入：从宝塔拉取时就没有成功：{e}"),
                None => format!("{orig}：只能导入带导出文件的 MySQL 库"),
            });
            continue;
        }
        let target = db_name(orig);
        let req: databases::CreateDbRequest = match serde_json::from_value(json!({ "site_id": site_id, "name": target, "engine": "mysql" })) {
            Ok(r) => r,
            Err(e) => {
                steps.bad("数据库", format!("{orig}：{e}"));
                continue;
            }
        };
        let db = match databases::create(State(state.clone()), AuthUser(claims.clone()), Json(req)).await {
            Ok((_, Json(db))) => db,
            Err(e) => {
                steps.bad("数据库", format!("{orig}：创建失败：{}", why(e)));
                continue;
            }
        };
        let staged = agent.post_long("/plus/bt/db-stage", Some(json!({ "dir": dir, "database": orig, "target": target })), 1800).await;
        let filename = match staged {
            Ok(v) => v["filename"].as_str().unwrap_or("").to_string(),
            Err(e) => {
                steps.bad("数据库", format!("{orig}：库已创建，但准备导入文件失败：{}", why(pass("数据库", e))));
                continue;
            }
        };
        // Straight to the node, not through the panel's import handler: that one
        // gives up after 270 s, which a large dump outlasts.
        let secret = match databases::credentials(State(state.clone()), AuthUser(claims.clone()), Path(db.id)).await {
            Ok(Json(c)) => c["password"].as_str().unwrap_or("").to_string(),
            Err(e) => {
                steps.bad("数据库", format!("{orig}：库已创建，但读不到它的密码：{}", why(e)));
                continue;
            }
        };
        let load = json!({ "container_name": format!("dockpanel-db-{target}"), "db_type": "mysql", "user": target, "password": secret });
        // A fresh MySQL container needs a moment before it accepts logins.
        let mut last = String::new();
        let mut done = false;
        for attempt in 0..6 {
            if attempt > 0 {
                tokio::time::sleep(std::time::Duration::from_secs(10)).await;
            }
            let began = std::time::Instant::now();
            match agent.post_long(&format!("/db-backups/{target}/restore/{filename}"), Some(load.clone()), DB_LOAD_SECS).await {
                Ok(_) => {
                    done = true;
                    break;
                }
                Err(e) => {
                    last = match e {
                        AgentError::Status(_, body) => serde_json::from_str::<Value>(&body).ok().and_then(|v| v["error"].as_str().map(str::to_string)).unwrap_or(body),
                        other => other.to_string(),
                    };
                    // Not the slow start of a new container: loading it again would
                    // only repeat the failure, or run into a load still going on.
                    if began.elapsed().as_secs() > 60 {
                        break;
                    }
                }
            }
        }
        if done {
            // The staged copy has served its purpose; a failed import keeps it for a retry.
            let _ = agent.post("/plus/bt/db-unstage", Some(json!({ "target": target, "filename": filename }))).await;
            let port = db.port.map(|p| p.to_string()).unwrap_or_default();
            let renamed = if &target == orig { String::new() } else { format!("（新库名 {target}）") };
            steps.ok("数据库", format!("{orig}{renamed} 已导入。新的连接地址是 127.0.0.1:{port}，库名和用户名都是 {target}，密码在「数据库」页查看"));
            // 7. The site's own files still name the old server's database.
            let manual = "请手工把站点配置文件里的数据库地址、库名、用户名和密码改成新的";
            if !files_in_place {
                steps.note(format!("{orig}：这次没有导入站点文件，{manual}"));
            } else if !rewrite_config {
                steps.note(format!("{orig}：已按你的选择不改写配置文件，{manual}"));
            } else {
                let cred = databases::credentials(State(state.clone()), AuthUser(claims.clone()), Path(db.id)).await;
                let sent = match cred {
                    Ok(Json(c)) => agent.post("/plus/bt/db-config", Some(json!({ "domain": domain, "old_name": orig, "host": "127.0.0.1", "port": c["port"], "name": target, "user": c["username"], "password": c["password"] }))).await.map_err(|e| why(pass("数据库配置", e))),
                    Err(e) => Err(why(e)),
                };
                match sent {
                    Ok(v) => {
                        let list = |k: &str| v[k].as_array().cloned().unwrap_or_default();
                        for c in list("changed") {
                            steps.ok("数据库配置", format!("已改写 {}（{}）：{}。原文件保存在节点的 {}", c["file"].as_str().unwrap_or(""), c["kind"].as_str().unwrap_or(""), c["keys"].as_array().map(|a| a.iter().filter_map(|k| k.as_str()).collect::<Vec<_>>().join("、")).unwrap_or_default(), c["saved"].as_str().unwrap_or("")));
                        }
                        for c in list("skipped") {
                            steps.note(format!("{}：{}", c["file"].as_str().unwrap_or(""), c["why"].as_str().unwrap_or("")));
                        }
                        if list("changed").is_empty() {
                            steps.note(format!("{orig}：没有找到能自动改写的配置文件（支持 WordPress、Laravel / ThinkPHP 的 .env、ThinkPHP 的 database.php、DedeCMS、Discuz），{manual}"));
                        }
                    }
                    Err(e) => steps.note(format!("{orig}：自动改写配置文件没有成功（{e}），{manual}")),
                }
            }
        } else {
            steps.bad("数据库", format!("{orig}：库已创建，导入未完成：{last}。可在「数据库」页用文件 {filename} 重试"));
        }
    }

    for n in p["notes"].as_array().into_iter().flatten().filter_map(|n| n.as_str()) {
        steps.0.push(json!({ "step": "提示", "ok": true, "note": true, "detail": n }));
    }
    audit(&state, &claims, Some(server_id), "plus.bt.import_site", "site", &domain).await;
    let ok = steps.0.iter().all(|s| s["ok"] == true);
    Ok(Json(json!({ "ok": ok, "site_id": site_id, "import_id": import_id, "domain": domain, "steps": steps.0 })))
}

/// What a BaoTa scheduled task becomes here, or why it cannot be carried over.
pub fn cron_job(c: &Value) -> Result<Value, String> {
    let kind = c["type"].as_str().unwrap_or("");
    let name: String = c["name"].as_str().unwrap_or("宝塔任务").chars().filter(|ch| !ch.is_control()).take(80).collect();
    let expr = c["cron_expr"].as_str().ok_or("执行周期无法换算成 cron 表达式（例如按秒执行）")?;
    let enabled = c["status"] != "disabled";
    match kind {
        "toShell" => {
            let script = c["script"].as_str().unwrap_or("").trim();
            if script.is_empty() {
                return Err("脚本内容为空".into());
            }
            Ok(json!({ "name": name, "schedule": expr, "kind": "shell", "script": script, "user": "root", "enabled": enabled }))
        }
        "toUrl" => {
            let url = c["url"].as_str().unwrap_or("").trim();
            if !(url.starts_with("http://") || url.starts_with("https://")) {
                return Err("访问地址不是 http(s) 链接".into());
            }
            Ok(json!({ "name": name, "schedule": expr, "kind": "url", "url": url, "enabled": enabled }))
        }
        "site" | "database" | "path" => Err("这是宝塔内置的备份任务，请在「备份管理」里重新设置".into()),
        "logs" => Err("这是宝塔内置的日志切割任务，本面板自带日志轮转".into()),
        _ => Err(format!("任务类型 {kind} 依赖宝塔内置脚本，无法迁移")),
    }
}

/// Whether the node already has this task: the same thing done at the same times.
fn same_job(have: &Value, new: &Value) -> bool {
    let text = |v: &Value, k: &str| v[k].as_str().unwrap_or("").trim().to_string();
    ["name", "schedule", "kind", "script", "url"].iter().all(|k| text(have, k) == text(new, k))
}

/// POST /api/plus/bt/import-cron — recreate one shell or URL task.
async fn import_cron(State(state): State<AppState>, AdminUser(claims): AdminUser, ServerScope(server_id, agent): ServerScope, Json(body): Json<Value>) -> R {
    let info = agent_inspect(&agent, &dir_of(&body)?).await?;
    let id = body["id"].to_string();
    let c = info["manifest"]["crons"].as_array().and_then(|a| a.iter().find(|c| c["id"].to_string() == id)).cloned().ok_or_else(|| crate::error::err(StatusCode::NOT_FOUND, "迁移包里没有这个计划任务"))?;
    let job = match cron_job(&c) {
        Ok(j) => j,
        Err(e) => return Ok(Json(json!({ "ok": false, "detail": e }))),
    };
    // Asked for again after a reload of the page, it would run twice from then on.
    let have = agent.get("/plus/cron").await.map_err(|e| pass("计划任务", e))?;
    if have["jobs"].as_array().is_some_and(|a| a.iter().any(|x| same_job(&x["job"], &job))) {
        return Ok(Json(json!({ "ok": true, "detail": "已经有一个一样的任务，没有重复创建" })));
    }
    let new_id = Uuid::new_v4().simple().to_string()[..16].to_string();
    let touches_bt = job["script"].as_str().is_some_and(|s| s.contains("/www/"));
    match agent.put(&format!("/plus/cron/{new_id}"), job.clone()).await {
        Ok(_) => {
            audit(&state, &claims, Some(server_id), "plus.bt.import_cron", "cron", job["name"].as_str().unwrap_or("")).await;
            let detail = if touches_bt { "已创建。脚本里引用了 /www/ 下的宝塔路径，请改成新的站点路径（/var/www/域名/public）" } else { "已创建" };
            Ok(Json(json!({ "ok": true, "detail": detail })))
        }
        Err(e) => Ok(Json(json!({ "ok": false, "detail": why(pass("计划任务", e)) }))),
    }
}

/// The connection to a BaoTa panel, as the page sends it. The key is passed on
/// to the node for this one request and is neither stored nor logged.
fn conn(body: &Value) -> Result<Value, ApiError> {
    let url = body["url"].as_str().map(str::trim).filter(|u| !u.is_empty()).ok_or_else(|| crate::error::err(StatusCode::BAD_REQUEST, "请填写宝塔面板地址"))?;
    let key = body["key"].as_str().map(str::trim).filter(|k| !k.is_empty()).ok_or_else(|| crate::error::err(StatusCode::BAD_REQUEST, "请填写宝塔 API 密钥"))?;
    Ok(json!({ "url": url, "key": key, "insecure": body["insecure"] == true }))
}

/// POST /api/plus/bt/api/test — check a BaoTa panel's address and API key.
async fn api_test(AdminUser(_): AdminUser, ServerScope(_, agent): ServerScope, Json(body): Json<Value>) -> R {
    Ok(Json(agent.post_long("/plus/bt/api/test", Some(conn(&body)?), 90).await.map_err(|e| pass("宝塔 API", e))?))
}

/// POST /api/plus/bt/api/pull — start pulling a bundle from a BaoTa panel.
async fn api_pull(State(state): State<AppState>, AdminUser(claims): AdminUser, ServerScope(server_id, agent): ServerScope, Json(body): Json<Value>) -> R {
    let mut req = conn(&body)?;
    for flag in ["with_files", "with_db", "make_backups"] {
        req[flag] = json!(body[flag] == true);
    }
    req["sites"] = json!(body["sites"].as_array().cloned().unwrap_or_default());
    let out = agent.post("/plus/bt/api/pull", Some(req.clone())).await.map_err(|e| pass("宝塔 API", e))?;
    audit(&state, &claims, Some(server_id), "plus.bt.api_pull", "bt", req["url"].as_str().unwrap_or("")).await;
    Ok(Json(out))
}

/// GET /api/plus/bt/api/pull/{job} — progress of a pull.
async fn api_status(AdminUser(_): AdminUser, ServerScope(_, agent): ServerScope, Path(job): Path<String>) -> R {
    Ok(Json(agent.get(&format!("/plus/bt/api/pull/{}", super::seg(&job)?)).await.map_err(|e| pass("宝塔 API", e))?))
}

/// GET /api/plus/bt/imports — imports on this node that can still be undone.
async fn imports(State(state): State<AppState>, AdminUser(claims): AdminUser, ServerScope(server_id, _): ServerScope) -> R {
    let rows: Vec<(Uuid, Uuid, String, String, chrono::DateTime<chrono::Utc>, i64, Uuid, Option<String>)> = sqlx::query_as(
        "SELECT i.id, i.site_id, i.domain, i.bundle, i.created_at, (SELECT COUNT(*) FROM databases d WHERE d.site_id = i.site_id), \
                i.user_id, (SELECT u.email FROM users u WHERE u.id = i.user_id) \
         FROM plus_bt_imports i JOIN sites s ON s.id = i.site_id AND s.domain = i.domain \
         WHERE i.server_id = $1 AND i.undone_at IS NULL ORDER BY i.created_at DESC LIMIT 200",
    )
    .bind(server_id)
    .fetch_all(&state.db)
    .await
    .map_err(|e| crate::error::err(StatusCode::INTERNAL_SERVER_ERROR, &e.to_string()))?;
    // The site belongs to the account that imported it, so only that account can undo.
    let list: Vec<Value> = rows
        .into_iter()
        .map(|(id, site_id, domain, bundle, at, dbs, by, email)| json!({ "id": id, "site_id": site_id, "domain": domain, "bundle": bundle, "created_at": at, "databases": dbs, "mine": by == claims.sub, "by": email.unwrap_or_else(|| "已删除的账号".into()) }))
        .collect();
    Ok(Json(json!({ "imports": list })))
}

/// POST /api/plus/bt/imports/{id}/undo — take an import back: delete the site
/// it created, which takes the site's files, databases and certificate with it.
async fn undo(State(state): State<AppState>, AdminUser(claims): AdminUser, ServerScope(server_id, agent): ServerScope, headers: HeaderMap, Path(id): Path<Uuid>) -> R {
    let row: Option<(Uuid, String, Uuid, Option<String>)> = sqlx::query_as("SELECT i.site_id, i.domain, i.user_id, (SELECT u.email FROM users u WHERE u.id = i.user_id) FROM plus_bt_imports i WHERE i.id = $1 AND i.server_id = $2 AND i.undone_at IS NULL")
        .bind(id).bind(server_id).fetch_optional(&state.db).await.map_err(|e| crate::error::err(StatusCode::INTERNAL_SERVER_ERROR, &e.to_string()))?;
    let Some((site_id, domain, by, by_email)) = row else { return Err(crate::error::err(StatusCode::NOT_FOUND, "没有这条导入记录，或者它已经撤销过了")) };
    if by != claims.sub {
        let who = by_email.map(|e| format!("账号 {e}")).unwrap_or_else(|| "一个已删除的账号".into());
        return Err(crate::error::err(StatusCode::FORBIDDEN, &format!("这次导入是{who}做的，站点 {domain} 归该账号所有，请用该账号撤销，或在「站点」页处理")));
    }
    // Only the very site the import made: same id, still the same domain.
    let still: Option<(String,)> = sqlx::query_as("SELECT domain FROM sites WHERE id = $1 AND server_id = $2").bind(site_id).bind(server_id).fetch_optional(&state.db).await.unwrap_or(None);
    let mark = || sqlx::query("UPDATE plus_bt_imports SET undone_at = NOW() WHERE id = $1").bind(id).execute(&state.db);
    match still {
        None => {
            let _ = mark().await;
            return Ok(Json(json!({ "ok": true, "detail": format!("站点 {domain} 已经不在了，记录已清除") })));
        }
        Some((now,)) if now != domain => return Err(crate::error::err(StatusCode::CONFLICT, &format!("这个站点导入后已改名为 {now}，不再自动撤销；需要的话请在「站点」页手动删除"))),
        Some(_) => {}
    }
    let _ = sites::remove(State(state.clone()), AuthUser(claims.clone()), headers, Path(site_id)).await.map_err(|e| crate::error::err(e.0, &format!("删除站点没有成功：{}", why(e))))?;
    let _ = agent.post("/plus/bt/db-config/forget", Some(json!({ "domain": domain }))).await;
    let _ = mark().await;
    audit(&state, &claims, Some(server_id), "plus.bt.undo_import", "site", &domain).await;
    Ok(Json(json!({ "ok": true, "detail": format!("已撤销：站点 {domain} 及其文件、数据库、证书已删除") })))
}

/// GET /api/plus/bt/bundles — migration bundles lying on the node.
async fn bundles(AdminUser(_): AdminUser, ServerScope(_, agent): ServerScope) -> R {
    Ok(Json(agent.get("/plus/bt/bundles").await.map_err(|e| pass("迁移包", e))?))
}

/// POST /api/plus/bt/bundles/remove — delete one bundle from the node.
async fn bundle_remove(State(state): State<AppState>, AdminUser(claims): AdminUser, ServerScope(server_id, agent): ServerScope, Json(body): Json<Value>) -> R {
    let name = body["name"].as_str().unwrap_or("").to_string();
    let out = agent.post("/plus/bt/bundles/remove", Some(json!({ "name": name }))).await.map_err(|e| pass("迁移包", e))?;
    audit(&state, &claims, Some(server_id), "plus.bt.bundle_remove", "bundle", &name).await;
    Ok(Json(out))
}

/// GET /api/plus/bt/kept-configs — sites whose original config files (with the
/// old server's database password in them) are still saved on the node.
async fn kept_configs(AdminUser(_): AdminUser, ServerScope(_, agent): ServerScope) -> R {
    agent.get("/plus/bt/db-config/kept").await.map(Json).map_err(|e| pass("数据库配置", e))
}

/// POST /api/plus/bt/kept-configs/remove — delete one site's saved originals.
async fn kept_remove(State(state): State<AppState>, AdminUser(claims): AdminUser, ServerScope(server_id, agent): ServerScope, Json(body): Json<Value>) -> R {
    let domain = body["domain"].as_str().unwrap_or("").to_string();
    let out = agent.post("/plus/bt/db-config/forget", Some(json!({ "domain": domain }))).await.map_err(|e| pass("数据库配置", e))?;
    audit(&state, &claims, Some(server_id), "plus.bt.kept_remove", "site", &domain).await;
    Ok(Json(out))
}

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/plus/bt/bundles", axum::routing::get(bundles))
        .route("/api/plus/bt/kept-configs", axum::routing::get(kept_configs))
        .route("/api/plus/bt/kept-configs/remove", post(kept_remove))
        .route("/api/plus/bt/imports", axum::routing::get(imports))
        .route("/api/plus/bt/imports/{id}/undo", post(undo))
        .route("/api/plus/bt/bundles/remove", post(bundle_remove))
        .route("/api/plus/bt/api/test", post(api_test))
        .route("/api/plus/bt/api/pull", post(api_pull))
        .route("/api/plus/bt/api/pull/{job}", axum::routing::get(api_status))
        .route("/api/plus/bt/inspect", post(inspect))
        .route("/api/plus/bt/import-site", post(import_site))
        .route("/api/plus/bt/import-cron", post(import_cron))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_part_that_fails_does_not_take_the_others_with_it() {
        let parts = vhost_parts("rewrite ^ /index.php;", &[json!({ "name": "api" })], "7.4");
        assert_eq!(parts.iter().map(|(w, _)| w.as_str()).collect::<Vec<_>>(), ["伪静态", "反向代理", "旧版 PHP 7.4"]);
        // The proxies were refused: PHP is still tried, with the rules and without them.
        let kept = with_part(&with_part(&json!({}), &parts[0].1), &parts[2].1);
        assert_eq!(kept, json!({ "rewrite": "rewrite ^ /index.php;", "rewrite_preset": "宝塔导入", "php_version": "7.4" }));
        assert!(vhost_parts(" \n", &[], "").is_empty());
    }

    #[test]
    fn a_legacy_php_site_keeps_its_version_rules_and_domains() {
        let p = plan(&json!({
            "name": "Shop.Example.com", "project_type": "PHP", "php_version": "74",
            "domains": [{ "name": "shop.example.com", "port": 80 }, { "name": "www.shop.example.com", "port": 80 }, { "name": "odd.example.com", "port": 8080 }],
            "rewrite": { "present": true }, "ssl": { "enabled": true }, "_has": { "cert": true, "key": false, "files": true },
            "proxies": [{ "name": "api", "path": "/api", "target": "https://api.example.net", "host_header": "$host", "websocket": true, "enabled": true }],
        }));
        assert_eq!(p["domain"], "shop.example.com");
        assert_eq!(p["aliases"], json!(["www.shop.example.com"]));
        assert_eq!((p["runtime"].as_str(), p["php_version"].as_str(), p["legacy_php"].as_str()), (Some("php"), Some("8.3"), Some("7.4")));
        assert_eq!(p["proxies"][0]["host"], "");
        assert!(p["notes"].to_string().contains("odd.example.com:8080") && !p["notes"].to_string().contains("example.com:80。"));
        assert_eq!(p["proxies"][0]["sni"], true);
        assert!(p["rewrite"] == true && p["ssl"] == false && p["files"] == true);
        assert!(p["notes"].to_string().contains("--with-secrets"));
    }

    #[test]
    fn runtimes_follow_what_the_site_really_is() {
        let php82 = plan(&json!({ "name": "a.example.com", "project_type": "PHP", "php_version": "82" }));
        assert_eq!((php82["runtime"].as_str(), php82["php_version"].as_str(), php82["legacy_php"].as_str()), (Some("php"), Some("8.2"), Some("")));
        let stat = plan(&json!({ "name": "b.example.com", "project_type": "PHP", "php_version": "00" }));
        assert_eq!(stat["runtime"], "static");
        let node = plan(&json!({ "name": "c.example.com", "project_type": "Node", "proxies": [{ "name": "vhost:/", "path": "/", "target": "http://127.0.0.1:3000", "enabled": true }] }));
        assert_eq!((node["runtime"].as_str(), node["proxy_port"].as_i64()), (Some("proxy"), Some(3000)));
        assert!(node["proxies"].as_array().unwrap().is_empty());
        let remote = plan(&json!({ "name": "d.example.com", "project_type": "proxy", "proxies": [{ "name": "all", "path": "/", "target": "http://10.0.0.9:8080", "enabled": true }] }));
        assert_eq!(remote["runtime"], "static");
        assert_eq!(remote["proxies"][0]["target"], "http://10.0.0.9:8080");
        assert!(!plan(&json!({ "name": "not a domain", "domains": [] }))["blockers"].as_array().unwrap().is_empty());
        let apache = plan(&json!({ "name": "e.example.com", "rewrite": { "present": true }, "compat": { "apache_htaccess": true } }));
        assert_eq!(apache["rewrite"], false);
    }

    #[test]
    fn plans_are_fitted_to_the_php_the_node_has() {
        let have = vec!["8.3".to_string(), "8.4".to_string()];
        let mut same = plan(&json!({ "name": "a.example.com", "project_type": "PHP", "php_version": "83" }));
        fit_php(&mut same, &have);
        assert!(same["blockers"].as_array().unwrap().is_empty());
        let mut missing = plan(&json!({ "name": "a.example.com", "project_type": "PHP", "php_version": "82" }));
        fit_php(&mut missing, &have);
        assert!(missing["blockers"][0].as_str().unwrap().contains("PHP 8.2"));
        // A legacy site rides on whatever native version exists.
        let mut legacy = plan(&json!({ "name": "a.example.com", "project_type": "PHP", "php_version": "56" }));
        fit_php(&mut legacy, &["8.4".to_string()]);
        assert_eq!((legacy["php_version"].as_str(), legacy["legacy_php"].as_str()), (Some("8.4"), Some("5.6")));
        assert!(legacy["blockers"].as_array().unwrap().is_empty());
        fit_php(&mut legacy, &[]);
        assert!(!legacy["blockers"].as_array().unwrap().is_empty() || legacy["php_version"] == "8.4");
        let mut stat = plan(&json!({ "name": "a.example.com", "project_type": "html" }));
        fit_php(&mut stat, &[]);
        assert!(stat["blockers"].as_array().unwrap().is_empty());
    }

    #[test]
    fn only_shell_and_url_tasks_carry_over() {
        let sh = cron_job(&json!({ "type": "toShell", "name": "清理", "cron_expr": "30 2 * * *", "script": "echo hi", "status": "enabled" })).unwrap();
        assert_eq!((sh["kind"].as_str(), sh["schedule"].as_str(), sh["enabled"].as_bool()), (Some("shell"), Some("30 2 * * *"), Some(true)));
        let url = cron_job(&json!({ "type": "toUrl", "cron_expr": "*/5 * * * *", "url": "https://example.com/cron", "status": "disabled" })).unwrap();
        assert_eq!((url["kind"].as_str(), url["enabled"].as_bool()), (Some("url"), Some(false)));
        assert!(cron_job(&json!({ "type": "toShell", "cron_expr": null, "script": "x" })).is_err());
        assert!(cron_job(&json!({ "type": "database", "cron_expr": "0 3 * * *" })).unwrap_err().contains("备份管理"));
        assert!(cron_job(&json!({ "type": "toUrl", "cron_expr": "0 3 * * *", "url": "ftp://x" })).is_err());
    }

    #[test]
    fn what_went_wrong_while_pulling_is_part_of_the_plan() {
        let p = plan(&json!({ "name": "a.example.com", "bundle": { "files_error": "磁盘空间不够" }, "pull_notes": ["站点文件用的是旧备份"] }));
        let n = p["notes"].to_string();
        assert!(n.contains("没有拉取成功：磁盘空间不够") && n.contains("用的是旧备份"));
    }

    #[test]
    fn the_same_task_is_recognised() {
        let new = cron_job(&json!({ "type": "toShell", "name": "清理", "cron_expr": "30 2 * * *", "script": "echo hi" })).unwrap();
        assert!(same_job(&json!({ "id": "x", "name": "清理", "schedule": "30 2 * * *", "kind": "shell", "script": "echo hi\n", "url": "", "enabled": false }), &new));
        for (k, v) in [("schedule", "30 3 * * *"), ("script", "echo ho"), ("name", "别的")] {
            let mut other = new.clone();
            other[k] = json!(v);
            assert!(!same_job(&other, &new), "{k}");
        }
    }

    #[test]
    fn names_and_versions_are_normalised() {
        assert_eq!(db_name("Shop-DB.v2"), "shop_db_v2");
        assert_eq!(db_name("9lives"), "db_9lives");
        assert_eq!(php_dotted("74").as_deref(), Some("7.4"));
        assert!(php_dotted("other").is_none() && php_dotted("7").is_none());
        assert_eq!(local_port("http://127.0.0.1:3000/"), Some(3000));
        assert!(local_port("http://127.0.0.1:3000/api").is_none() && local_port("http://10.0.0.1:80").is_none());
    }
}
