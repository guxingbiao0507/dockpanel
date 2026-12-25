//! Point an imported site's own configuration at the database the panel made
//! for it.
//!
//! A site moved from BaoTa still carries the old server's database settings in
//! its own files. The import knows both ends, so for the handful of layouts
//! that cover most PHP sites it can make the edit itself: WordPress, Laravel
//! and ThinkPHP `.env` files, ThinkPHP `database.php`, DedeCMS and Discuz.
//!
//! Two rules keep this from doing harm. A file is touched only when the
//! database it names today is the one being imported, so a second database or
//! an unrelated app in the same tree is left alone. And every file is copied,
//! before the edit, to a directory outside the web root that only root reads.

use std::path::{Path as FsPath, PathBuf};

use axum::{http::StatusCode, routing::post, Json, Router};
use serde::Deserialize;
use serde_json::{json, Value};

use super::{err, ApiErr};
use crate::routes::{is_valid_domain, AppState};

const KEPT: &str = "/var/lib/dockpanel/plus/bt-dbconf";
const MAX: u64 = 1024 * 1024;

#[derive(Deserialize, Clone)]
pub struct Conn {
    pub host: String,
    pub port: u16,
    pub name: String,
    pub user: String,
    pub password: String,
}

#[derive(Debug, PartialEq)]
pub enum Outcome {
    /// The new text and the settings that were replaced.
    Changed(String, Vec<String>),
    /// The file is of this kind but names another database.
    Other(String),
    /// Nothing in the file looks like this kind of configuration.
    NotThis,
}

#[derive(Clone, Copy, PartialEq)]
enum Role {
    Host,
    Port,
    HostPort,
    Name,
    User,
    Pass,
}

impl Role {
    fn value(self, c: &Conn) -> String {
        match self {
            Role::Host => c.host.clone(),
            Role::Port => c.port.to_string(),
            Role::HostPort => format!("{}:{}", c.host, c.port),
            Role::Name => c.name.clone(),
            Role::User => c.user.clone(),
            Role::Pass => c.password.clone(),
        }
    }
}

fn php_str(v: &str) -> String {
    format!("'{}'", v.replace('\\', "\\\\").replace('\'', "\\'"))
}

/// A quoted PHP string starting at or after `i` on the same line:
/// `(start, end, value)`.
fn php_literal(t: &str, mut i: usize) -> Option<(usize, usize, String)> {
    let b = t.as_bytes();
    while i < b.len() && (b[i] == b' ' || b[i] == b'\t') {
        i += 1;
    }
    let q = *b.get(i)?;
    if q != b'\'' && q != b'"' {
        return None;
    }
    let start = i;
    i += 1;
    let mut val = Vec::new();
    while i < b.len() {
        match b[i] {
            b'\\' if i + 1 < b.len() => {
                let n = b[i + 1];
                if n != q && n != b'\\' {
                    val.push(b'\\');
                }
                val.push(n);
                i += 2;
            }
            b'\n' => return None,
            c if c == q => return Some((start, i + 1, String::from_utf8(val).ok()?)),
            c => {
                val.push(c);
                i += 1;
            }
        }
    }
    None
}

/// The first live (not commented out) `anchor <sep> 'literal'`: where the
/// literal sits and what it holds.
fn find_setting(text: &str, anchors: &[String], sep: &str) -> Option<(usize, usize, String)> {
    for anchor in anchors {
        let mut from = 0;
        while let Some(p) = text[from..].find(anchor.as_str()) {
            let at = from + p;
            from = at + anchor.len();
            let line = text[..at].rfind('\n').map_or(0, |x| x + 1);
            let lead = text[line..at].trim_start();
            if lead.starts_with("//") || lead.starts_with('#') || lead.starts_with('*') || lead.starts_with("/*") {
                continue;
            }
            let rest = &text[from..];
            let i = from + (rest.len() - rest.trim_start_matches([' ', '\t']).len());
            if !text[i..].starts_with(sep) {
                continue;
            }
            if let Some(found) = php_literal(text, i + sep.len()) {
                return Some(found);
            }
        }
    }
    None
}

/// Rewrite a PHP file that keeps its settings as `anchor <sep> 'value'`.
fn rewrite_php(text: &str, sep: &str, settings: &[(Role, &str, Vec<String>)], old_name: &str, new: &Conn) -> Outcome {
    let Some((_, _, current)) = settings.iter().find(|s| s.0 == Role::Name).and_then(|s| find_setting(text, &s.2, sep)) else {
        return Outcome::NotThis;
    };
    if current != old_name {
        return Outcome::Other(current);
    }
    let (mut out, mut keys) = (text.to_string(), Vec::new());
    for (role, label, anchors) in settings {
        if let Some((s, e, _)) = find_setting(&out, anchors, sep) {
            out = format!("{}{}{}", &out[..s], php_str(&role.value(new)), &out[e..]);
            keys.push(label.to_string());
        }
    }
    Outcome::Changed(out, keys)
}

fn defines(name: &str) -> Vec<String> {
    ["define('{}'", "define( '{}'", "define(\"{}\"", "define( \"{}\""].iter().map(|f| f.replace("{}", name)).collect()
}

pub fn wordpress(text: &str, old_name: &str, new: &Conn) -> Outcome {
    let s = [
        (Role::Name, "DB_NAME", defines("DB_NAME")),
        (Role::User, "DB_USER", defines("DB_USER")),
        (Role::Pass, "DB_PASSWORD", defines("DB_PASSWORD")),
        (Role::HostPort, "DB_HOST", defines("DB_HOST")),
    ];
    rewrite_php(text, ",", &s, old_name, new)
}

fn keys(name: &str) -> Vec<String> {
    vec![format!("'{name}'"), format!("\"{name}\"")]
}

/// ThinkPHP's `database.php`, where the values are plain strings. A file that
/// reads them through `env()` is left to the `.env` rewriter.
pub fn thinkphp(text: &str, old_name: &str, new: &Conn) -> Outcome {
    let s = [
        (Role::Name, "database", keys("database")),
        (Role::Host, "hostname", keys("hostname")),
        (Role::User, "username", keys("username")),
        (Role::Pass, "password", keys("password")),
        (Role::Port, "hostport", keys("hostport")),
    ];
    rewrite_php(text, "=>", &s, old_name, new)
}

pub fn dedecms(text: &str, old_name: &str, new: &Conn) -> Outcome {
    let v = |n: &str| vec![format!("${n}")];
    let s = [(Role::Name, "cfg_dbname", v("cfg_dbname")), (Role::HostPort, "cfg_dbhost", v("cfg_dbhost")), (Role::User, "cfg_dbuser", v("cfg_dbuser")), (Role::Pass, "cfg_dbpwd", v("cfg_dbpwd"))];
    rewrite_php(text, "=", &s, old_name, new)
}

pub fn discuz(text: &str, old_name: &str, new: &Conn) -> Outcome {
    let v = |n: &str| vec![format!("$_config['db']['1']['{n}']"), format!("$_config['db'][1]['{n}']")];
    let s = [(Role::Name, "dbname", v("dbname")), (Role::HostPort, "dbhost", v("dbhost")), (Role::User, "dbuser", v("dbuser")), (Role::Pass, "dbpw", v("dbpw"))];
    rewrite_php(text, "=", &s, old_name, new)
}

fn env_value(v: &str) -> String {
    if !v.is_empty() && v.chars().all(|c| c.is_ascii_alphanumeric() || "_.:/@-".contains(c)) {
        v.to_string()
    } else {
        format!("\"{}\"", v.replace('\\', "\\\\").replace('"', "\\\""))
    }
}

fn env_role(key: &str) -> Option<Role> {
    Some(match key {
        "DB_DATABASE" | "DATABASE.DATABASE" => Role::Name,
        "DB_HOST" | "DATABASE.HOSTNAME" => Role::Host,
        "DB_PORT" | "DATABASE.HOSTPORT" => Role::Port,
        "DB_USERNAME" | "DATABASE.USERNAME" => Role::User,
        "DB_PASSWORD" | "DATABASE.PASSWORD" => Role::Pass,
        _ => return None,
    })
}

/// One `.env` line as `(full key, where the value starts)`, given the section
/// it sits in. Laravel has no sections; ThinkPHP puts these under `[DATABASE]`.
fn env_line(line: &str, section: &str) -> Option<(String, usize)> {
    let t = line.trim_start();
    if t.starts_with('#') || t.starts_with(';') || t.starts_with('[') {
        return None;
    }
    let eq = line.find('=')?;
    let key = line[..eq].trim().trim_start_matches("export ").trim().to_ascii_uppercase();
    if key.is_empty() || !key.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '.') {
        return None;
    }
    let after = &line[eq + 1..];
    let start = eq + 1 + (after.len() - after.trim_start_matches([' ', '\t']).len());
    Some((if section.is_empty() || key.contains('.') { key } else { format!("{section}.{key}") }, start))
}

fn env_unquote(v: &str) -> String {
    let v = v.trim();
    let v = v.split(" #").next().unwrap_or(v).trim();
    if v.len() >= 2 && ((v.starts_with('"') && v.ends_with('"')) || (v.starts_with('\'') && v.ends_with('\''))) {
        v[1..v.len() - 1].replace("\\\"", "\"").replace("\\\\", "\\")
    } else {
        v.to_string()
    }
}

pub fn dotenv(text: &str, old_name: &str, new: &Conn) -> Outcome {
    let walk = |f: &mut dyn FnMut(&str, Option<(Role, usize)>)| {
        let mut section = String::new();
        for line in text.split_inclusive('\n') {
            let t = line.trim();
            if t.starts_with('[') && t.ends_with(']') {
                section = t[1..t.len() - 1].trim().to_ascii_uppercase();
            }
            f(line, env_line(line, &section).and_then(|(k, at)| env_role(&k).map(|r| (r, at))));
        }
    };
    let mut current: Option<String> = None;
    walk(&mut |line, hit| {
        if current.is_none() {
            if let Some((Role::Name, at)) = hit {
                current = Some(env_unquote(&line[at..]));
            }
        }
    });
    let Some(current) = current else { return Outcome::NotThis };
    if current != old_name {
        return Outcome::Other(current);
    }
    let (mut out, mut keys) = (String::with_capacity(text.len() + 64), Vec::new());
    walk(&mut |line, hit| match hit {
        Some((role, at)) => {
            let nl = if line.ends_with("\r\n") { "\r\n" } else if line.ends_with('\n') { "\n" } else { "" };
            out.push_str(&line[..at]);
            out.push_str(&env_value(&role.value(new)));
            out.push_str(nl);
            keys.push(line[..line.find('=').unwrap_or(0)].trim().to_string());
        }
        None => out.push_str(line),
    });
    Outcome::Changed(out, keys)
}

/// The file as text the rewriters can search. A file that is not UTF-8 (old
/// DedeCMS and Discuz configs are GBK) is read one byte per character, so every
/// byte the rewriters do not touch comes back out exactly as it went in.
///
/// That is safe here because the rewriters only match ASCII: the quotes, `=`,
/// `$` and comment markers they look for never occur as part of a GBK or Big5
/// character. A backslash can, but only matters inside the value being replaced,
/// and a value with such a character in it is not a database name we would match.
pub fn as_text(raw: &[u8]) -> (String, bool) {
    match std::str::from_utf8(raw) {
        Ok(t) => (t.to_string(), false),
        Err(_) => (raw.iter().map(|&b| b as char).collect(), true),
    }
}

pub fn to_bytes(text: &str, bytewise: bool) -> Vec<u8> {
    if bytewise {
        text.chars().map(|c| c as u32 as u8).collect()
    } else {
        text.as_bytes().to_vec()
    }
}

fn ascii_only(c: &Conn) -> bool {
    c.password.is_ascii()
}

type Rewriter = fn(&str, &str, &Conn) -> Outcome;

/// Where each kind of site keeps its database settings, relative to the web root.
const CANDIDATES: [(&str, &str, Rewriter); 7] = [
    ("wp-config.php", "WordPress", wordpress),
    (".env", "Laravel / ThinkPHP 的 .env", dotenv),
    ("../.env", "Laravel / ThinkPHP 的 .env", dotenv),
    ("config/database.php", "ThinkPHP", thinkphp),
    ("application/database.php", "ThinkPHP 5", thinkphp),
    ("data/common.inc.php", "DedeCMS", dedecms),
    ("config/config_global.php", "Discuz", discuz),
];

fn valid(c: &Conn) -> Result<(), String> {
    let ident = |s: &str| !s.is_empty() && s.len() <= 64 && s.chars().all(|c| c.is_ascii_alphanumeric() || c == '_');
    let host = !c.host.is_empty() && c.host.len() <= 253 && c.host.chars().all(|c| c.is_ascii_alphanumeric() || c == '.' || c == '-');
    if !ident(&c.name) || !ident(&c.user) || !host || c.port == 0 {
        return Err("数据库连接信息不合法".into());
    }
    if c.password.is_empty() || c.password.len() > 256 || c.password.chars().any(|ch| ch.is_control()) {
        return Err("数据库密码不合法".into());
    }
    Ok(())
}

#[derive(Deserialize)]
struct Body {
    domain: String,
    /// The database name the site's files use today (its name on the old server).
    old_name: String,
    #[serde(flatten)]
    new: Conn,
}

fn kept_dir(domain: &str) -> String {
    format!("{KEPT}/{domain}")
}

/// POST /plus/bt/db-config — rewrite the settings of one imported database in
/// the site's own files.
async fn apply(Json(b): Json<Body>) -> Result<Json<Value>, ApiErr> {
    let bad = |e: &str| err(StatusCode::BAD_REQUEST, e);
    if !is_valid_domain(&b.domain) {
        return Err(bad("域名不合法"));
    }
    valid(&b.new).map_err(|e| bad(&e))?;
    if b.old_name.is_empty() || b.old_name.len() > 64 {
        return Err(bad("原数据库名不合法"));
    }
    let site = PathBuf::from(format!("/var/www/{}", b.domain));
    let Ok(site_real) = site.canonicalize() else { return Err(err(StatusCode::NOT_FOUND, "站点目录不存在")) };
    let web = site.join("public");
    let stamp = chrono::Utc::now().format("%Y%m%d-%H%M%S").to_string();
    let keep = format!("{}/{stamp}", kept_dir(&b.domain));
    let (mut changed, mut skipped, mut seen): (Vec<Value>, Vec<Value>, Vec<PathBuf>) = (Vec::new(), Vec::new(), Vec::new());

    for (rel, kind, rewrite) in CANDIDATES {
        let path = web.join(rel);
        // A real file inside the site, reached without following a link out of it.
        let Ok(meta) = std::fs::symlink_metadata(&path) else { continue };
        let Ok(real) = path.canonicalize() else { continue };
        if !meta.is_file() || !real.starts_with(&site_real) || seen.contains(&real) {
            continue;
        }
        seen.push(real.clone());
        let shown = real.strip_prefix(&site_real).map(|p| p.to_string_lossy().to_string()).unwrap_or_default();
        if meta.len() > MAX {
            skipped.push(json!({ "file": shown, "kind": kind, "why": "文件超过 1 MB，没有处理" }));
            continue;
        }
        let Ok(raw) = std::fs::read(&real) else {
            skipped.push(json!({ "file": shown, "kind": kind, "why": "读不了这个文件，没有处理" }));
            continue;
        };
        if raw.contains(&0) {
            skipped.push(json!({ "file": shown, "kind": kind, "why": "不是文本文件，没有处理" }));
            continue;
        }
        let (text, bytewise) = as_text(&raw);
        if bytewise && !ascii_only(&b.new) {
            skipped.push(json!({ "file": shown, "kind": kind, "why": "文件不是 UTF-8 编码（多半是 GBK），而新的数据库密码里有非英文字符，无法安全写入，没有改动" }));
            continue;
        }
        match rewrite(&text, &b.old_name, &b.new) {
            Outcome::NotThis => {}
            Outcome::Other(name) => {
                let name = if name.is_ascii() { name } else if bytewise { "名字不是英文".to_string() } else { name };
                skipped.push(json!({ "file": shown, "kind": kind, "why": format!("里面配置的是另一个数据库（{name}），没有改动") }))
            }
            Outcome::Changed(new_text, keys) => {
                let saved = format!("{keep}/{}", shown.replace('/', "__"));
                let kept = std::fs::create_dir_all(&keep)
                    .and_then(|_| std::fs::set_permissions(kept_dir(&b.domain), std::os::unix::fs::PermissionsExt::from_mode(0o700)))
                    .and_then(|_| std::fs::set_permissions(&keep, std::os::unix::fs::PermissionsExt::from_mode(0o700)))
                    .and_then(|_| std::fs::write(&saved, &raw))
                    .and_then(|_| std::fs::set_permissions(&saved, std::os::unix::fs::PermissionsExt::from_mode(0o600)));
                if let Err(e) = kept {
                    skipped.push(json!({ "file": shown, "kind": kind, "why": format!("无法先保存原文件（{e}），没有改动") }));
                    continue;
                }
                // Writing in place keeps the file's owner and mode.
                match std::fs::write(&real, to_bytes(&new_text, bytewise)) {
                    Ok(()) => changed.push(json!({ "file": shown, "kind": kind, "keys": keys, "saved": saved })),
                    Err(e) => skipped.push(json!({ "file": shown, "kind": kind, "why": format!("写入失败：{e}") })),
                }
            }
        }
    }
    Ok(Json(json!({ "ok": true, "changed": changed, "skipped": skipped })))
}

#[derive(Deserialize)]
struct ForgetBody {
    domain: String,
}

/// POST /plus/bt/db-config/forget — drop the saved originals of a site that is
/// gone. They hold the old server's database password.
async fn forget(Json(b): Json<ForgetBody>) -> Result<Json<Value>, ApiErr> {
    if !is_valid_domain(&b.domain) {
        return Err(err(StatusCode::BAD_REQUEST, "域名不合法"));
    }
    let dir = kept_dir(&b.domain);
    let had = FsPath::new(&dir).is_dir();
    if had {
        std::fs::remove_dir_all(&dir).map_err(|e| err(StatusCode::BAD_REQUEST, &format!("清理失败：{e}")))?;
    }
    Ok(Json(json!({ "ok": true, "removed": had })))
}

/// GET /plus/bt/db-config/kept — which sites have saved originals on this node.
async fn kept() -> Json<Value> {
    let mut list = Vec::new();
    for site in std::fs::read_dir(KEPT).into_iter().flatten().flatten() {
        let Some(domain) = site.file_name().to_str().map(str::to_string) else { continue };
        // Only real directories named like a site; nothing reached through a link.
        if !is_valid_domain(&domain) || !site.file_type().map(|t| t.is_dir()).unwrap_or(false) {
            continue;
        }
        let (mut files, mut bytes, mut newest) = (0u64, 0u64, 0i64);
        for run in std::fs::read_dir(site.path()).into_iter().flatten().flatten() {
            if !run.file_type().map(|t| t.is_dir()).unwrap_or(false) {
                continue;
            }
            for f in std::fs::read_dir(run.path()).into_iter().flatten().flatten() {
                if let Ok(m) = f.metadata() {
                    if m.is_file() {
                        files += 1;
                        bytes += m.len();
                        newest = newest.max(std::os::unix::fs::MetadataExt::mtime(&m));
                    }
                }
            }
        }
        list.push(json!({ "domain": domain, "files": files, "bytes": bytes, "saved_at": newest, "dir": kept_dir(&domain) }));
    }
    list.sort_by(|a, b| a["domain"].as_str().cmp(&b["domain"].as_str()));
    Json(json!({ "kept": list }))
}

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/plus/bt/db-config", post(apply))
        .route("/plus/bt/db-config/kept", axum::routing::get(kept))
        .route("/plus/bt/db-config/forget", post(forget))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn new() -> Conn {
        Conn { host: "127.0.0.1".into(), port: 33071, name: "shop_new".into(), user: "shop_new".into(), password: "p'w\\d".into() }
    }
    fn changed(o: Outcome) -> (String, Vec<String>) {
        match o {
            Outcome::Changed(t, k) => (t, k),
            other => panic!("expected a change, got {other:?}"),
        }
    }

    #[test]
    fn wordpress_defines_are_replaced_whatever_their_spacing_and_quotes() {
        let src = "<?php\n// define('DB_NAME', 'commented');\ndefine( 'DB_NAME', 'shop' );\ndefine(\"DB_USER\", \"olduser\");\ndefine('DB_PASSWORD','old\\'pw');\ndefine( 'DB_HOST', 'localhost' );\n$table_prefix = 'wp_';\n";
        let (t, k) = changed(wordpress(src, "shop", &new()));
        assert!(t.contains("define( 'DB_NAME', 'shop_new' );") && t.contains("define(\"DB_USER\", 'shop_new');"), "{t}");
        assert!(t.contains("define('DB_PASSWORD','p\\'w\\\\d');") && t.contains("define( 'DB_HOST', '127.0.0.1:33071' );"), "{t}");
        assert!(t.contains("// define('DB_NAME', 'commented');") && t.contains("$table_prefix = 'wp_';"));
        assert_eq!(k, ["DB_NAME", "DB_USER", "DB_PASSWORD", "DB_HOST"]);
    }

    #[test]
    fn a_file_naming_another_database_is_left_alone() {
        assert_eq!(wordpress("<?php define('DB_NAME', 'blog');", "shop", &new()), Outcome::Other("blog".into()));
        assert_eq!(wordpress("<?php echo 1;", "shop", &new()), Outcome::NotThis);
        assert_eq!(dotenv("DB_DATABASE=blog\n", "shop", &new()), Outcome::Other("blog".into()));
        assert_eq!(dotenv("APP_KEY=x\n", "shop", &new()), Outcome::NotThis);
    }

    #[test]
    fn a_laravel_env_keeps_everything_but_the_database_lines() {
        let src = "APP_NAME=Shop\r\nDB_CONNECTION=mysql\r\nDB_HOST=10.0.0.5\r\nDB_PORT=3306\r\nDB_DATABASE=\"shop\"\r\nDB_USERNAME=root\r\n# DB_PASSWORD=old\r\nDB_PASSWORD=secret # prod\r\nREDIS_HOST=127.0.0.1";
        let (t, k) = changed(dotenv(src, "shop", &new()));
        assert_eq!(t, "APP_NAME=Shop\r\nDB_CONNECTION=mysql\r\nDB_HOST=127.0.0.1\r\nDB_PORT=33071\r\nDB_DATABASE=shop_new\r\nDB_USERNAME=shop_new\r\n# DB_PASSWORD=old\r\nDB_PASSWORD=\"p'w\\\\d\"\r\nREDIS_HOST=127.0.0.1");
        assert_eq!(k.len(), 5);
    }

    #[test]
    fn a_thinkphp_env_is_read_by_section() {
        let src = "APP_DEBUG = false\n\n[DATABASE]\nTYPE = mysql\nHOSTNAME = 127.0.0.1\nDATABASE = shop\nUSERNAME = shop\nPASSWORD = old\nHOSTPORT = 3306\n\n[LANG]\ndefault_lang = zh-cn\n";
        let (t, _) = changed(dotenv(src, "shop", &new()));
        assert!(t.contains("HOSTNAME = 127.0.0.1\nDATABASE = shop_new\nUSERNAME = shop_new\nPASSWORD = \"p'w\\\\d\"\nHOSTPORT = 33071\n"), "{t}");
        assert!(t.contains("TYPE = mysql") && t.contains("default_lang = zh-cn"));
        // A key of the same name outside the section is not a database setting.
        assert_eq!(dotenv("[CACHE]\nDATABASE = shop\n", "shop", &new()), Outcome::NotThis);
    }

    #[test]
    fn thinkphp_arrays_are_rewritten_only_where_the_value_is_a_plain_string() {
        let src = "<?php\nreturn [\n    'type'     => 'mysql',\n    'hostname' => '10.0.0.5',\n    'database' => 'shop',\n    'username' => 'root',\n    'password' => 'old',\n    'hostport' => '3306',\n    'prefix'   => 'tp_',\n];\n";
        let (t, k) = changed(thinkphp(src, "shop", &new()));
        assert!(t.contains("'hostname' => '127.0.0.1'") && t.contains("'database' => 'shop_new'") && t.contains("'hostport' => '33071'") && t.contains("'prefix'   => 'tp_'"), "{t}");
        assert_eq!(k.len(), 5);
        assert_eq!(thinkphp("<?php return ['database' => env('database.database', 'shop')];", "shop", &new()), Outcome::NotThis);
    }

    #[test]
    fn dedecms_and_discuz_take_host_and_port_together() {
        let (t, _) = changed(dedecms("<?php\n$cfg_dbhost = 'localhost';\n$cfg_dbname = 'shop';\n$cfg_dbuser = 'u';\n$cfg_dbpwd = 'p';\n$cfg_dbprefix = 'dede_';\n", "shop", &new()));
        assert!(t.contains("$cfg_dbhost = '127.0.0.1:33071';") && t.contains("$cfg_dbname = 'shop_new';") && t.contains("$cfg_dbprefix = 'dede_';"), "{t}");
        let (t, _) = changed(discuz("<?php\n$_config['db']['1']['dbhost'] = 'localhost';\n$_config['db']['1']['dbuser'] = 'u';\n$_config['db']['1']['dbpw'] = 'p';\n$_config['db']['1']['dbname'] = 'shop';\n$_config['db']['1']['tablepre'] = 'pre_';\n", "shop", &new()));
        assert!(t.contains("['dbhost'] = '127.0.0.1:33071';") && t.contains("['dbname'] = 'shop_new';") && t.contains("['tablepre'] = 'pre_';"), "{t}");
    }

    #[test]
    fn a_gbk_file_keeps_every_byte_the_rewrite_does_not_touch() {
        // "数据库" in GBK, then a character whose second byte is a backslash (0x5C).
        let mut raw = b"<?php\n// ".to_vec();
        raw.extend_from_slice(&[0xCA, 0xFD, 0xBE, 0xDD, 0xBF, 0xE2, 0x95, 0x5C]);
        raw.extend_from_slice(b"\n$cfg_dbhost = 'localhost';\n$cfg_dbname = 'shop';\n$cfg_dbuser = 'u';\n$cfg_dbpwd = 'p';\n$cfg_db_language = 'gbk';\n");
        let (text, bytewise) = as_text(&raw);
        assert!(bytewise);
        assert_eq!(to_bytes(&text, bytewise), raw, "reading and writing back changes nothing");
        let new = Conn { password: "n3w-Pass".into(), ..new() };
        let (t, k) = changed(dedecms(&text, "shop", &new));
        assert_eq!(k.len(), 4);
        let out = to_bytes(&t, bytewise);
        let mut want = b"<?php\n// ".to_vec();
        want.extend_from_slice(&[0xCA, 0xFD, 0xBE, 0xDD, 0xBF, 0xE2, 0x95, 0x5C]);
        want.extend_from_slice(b"\n$cfg_dbhost = '127.0.0.1:33071';\n$cfg_dbname = 'shop_new';\n$cfg_dbuser = 'shop_new';\n$cfg_dbpwd = 'n3w-Pass';\n$cfg_db_language = 'gbk';\n");
        assert_eq!(out, want);
        // UTF-8 goes through untouched as well, Chinese comments included.
        let (text, bytewise) = as_text("// 数据库\n".as_bytes());
        assert!(!bytewise);
        assert_eq!(to_bytes(&text, bytewise), "// 数据库\n".as_bytes());
    }

    #[test]
    fn connection_details_are_checked_before_they_reach_a_file() {
        assert!(valid(&new()).is_ok());
        for bad in [Conn { name: "a;b".into(), ..new() }, Conn { host: "a b".into(), ..new() }, Conn { password: "a\nb".into(), ..new() }, Conn { port: 0, ..new() }, Conn { password: String::new(), ..new() }] {
            assert!(valid(&bad).is_err());
        }
    }
}
