//! One name, one owner on a node. Two nginx servers with the same `server_name`
//! are no error for nginx: it warns, serves the file it read first and never
//! looks at the other. Pages, Workers and edge sites are read before ordinary
//! sites, so one saved with a name already in use would take that site offline
//! without a word.

use axum::http::StatusCode;

use super::{err, ApiErr};

const CONF_DIRS: [&str; 2] = ["/etc/nginx/sites-enabled", "/etc/nginx/conf.d"];

/// Every name in the `server_name` lines of an nginx file.
fn names(text: &str) -> Vec<String> {
    let live: String = text.lines().filter(|l| !l.trim_start().starts_with('#')).flat_map(|l| [l, "\n"]).collect();
    let mut out = Vec::new();
    for (at, word) in live.match_indices("server_name") {
        let rest = &live[at + word.len()..];
        // Not the end of `proxy_ssl_server_name` nor the variable `$server_name`.
        let starts = live[..at].chars().next_back().is_none_or(|c| c.is_whitespace() || matches!(c, ';' | '{' | '}'));
        if starts && rest.starts_with(char::is_whitespace) {
            out.extend(rest.split(';').next().unwrap_or("").split_whitespace().map(|n| n.trim_matches(['"', '\'']).to_ascii_lowercase()));
        }
    }
    out
}

/// What a person knows an nginx file as.
fn owner(file: &str, name_of: &dyn Fn(&str, &str) -> Option<String>) -> String {
    let stem = file.strip_suffix(".conf").unwrap_or(file);
    let named = |kind: &str, id: &str| name_of(kind, id).unwrap_or_else(|| id.to_string());
    if let Some(id) = stem.strip_prefix("dpplus-pages-") {
        format!("Pages 项目「{}」", named("pages", id))
    } else if let Some(id) = stem.strip_prefix("dpplus-edge-") {
        format!("负载均衡 / CDN 站点「{}」", named("edge", id))
    } else if let Some(id) = stem.strip_prefix("dpplus-worker-") {
        format!("Worker「{id}」")
    } else if stem == "dockpanel-panel" {
        "面板自己".to_string()
    } else if crate::routes::is_valid_domain(stem) {
        format!("网站 {stem}")
    } else {
        format!("nginx 配置文件 {file}")
    }
}

/// The first of `wanted` that a file other than `own` answers to, and that file.
fn holder(wanted: &[String], own: &str, dirs: &[&str]) -> Option<(String, String)> {
    let mut files: Vec<std::path::PathBuf> = dirs.iter().filter_map(|d| std::fs::read_dir(d).ok()).flat_map(|rd| rd.flatten().map(|e| e.path())).collect();
    files.sort();
    files.into_iter().filter(|p| p.as_path() != std::path::Path::new(own)).find_map(|p| {
        let there = names(&String::from_utf8_lossy(&std::fs::read(&p).ok()?));
        let hit = wanted.iter().find(|w| there.contains(w))?;
        Some((hit.clone(), p.file_name()?.to_string_lossy().to_string()))
    })
}

fn sentence(name: &str, file: &str) -> String {
    let stored = |kind: &str, id: &str| {
        let v: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(format!("{}/{kind}/{id}.json", super::ETC)).ok()?).ok()?;
        v["name"].as_str().filter(|n| !n.is_empty()).map(str::to_string)
    };
    format!("域名 {name} 在这台服务器上已经被{}使用，两边会互相顶替。请换一个域名，或者先从那边去掉它", owner(file, &stored))
}

/// Refuse names that something else on this node serves. Those in `before`, which
/// the thing being saved has already, pass: they are not what is being changed.
pub fn claim(domains: &[String], before: &[String], own_conf: &str) -> Result<(), ApiErr> {
    let new: Vec<String> = domains.iter().filter(|d| !before.contains(d)).cloned().collect();
    match holder(&new, own_conf, &CONF_DIRS) {
        Some((name, file)) => Err(err(StatusCode::CONFLICT, &sentence(&name, &file))),
        None => Ok(()),
    }
}

/// The same for an ordinary site's new name; only what this fork adds counts,
/// the rest is upstream's to judge.
pub fn plus_holds(domain: &str) -> Option<String> {
    let want = [domain.to_ascii_lowercase()];
    let (name, file) = holder(&want, "", &CONF_DIRS[1..])?;
    file.starts_with("dpplus-").then(|| sentence(&name, &file))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names_come_from_live_server_name_lines_only() {
        let t = "# server_name old.test;\nserver { listen 80; server_name A.test\n  *.b.test \"c.test\"; proxy_ssl_server_name on; proxy_set_header Host $server_name; }\n#dpplus-off#    server_name off.test;\n";
        assert_eq!(names(t), ["a.test", "*.b.test", "c.test"]);
    }

    #[test]
    fn a_name_in_use_is_found_with_its_owner_and_ones_own_file_does_not_count() {
        let d = std::env::temp_dir().join(format!("dpplus-domains-{}", std::process::id()));
        std::fs::create_dir_all(&d).unwrap();
        let dir = d.to_str().unwrap();
        std::fs::write(d.join("shop.test.conf"), "server { server_name shop.test www.shop.test; }").unwrap();
        std::fs::write(d.join("dpplus-pages-p1.conf"), "server { server_name docs.test; }").unwrap();
        let find = |n: &str, own: &str| holder(&["free.test".to_string(), n.to_string()], own, &[dir, "/nonexistent-dpplus"]);
        assert_eq!(find("www.shop.test", ""), Some(("www.shop.test".into(), "shop.test.conf".into())));
        assert_eq!(find("docs.test", ""), Some(("docs.test".into(), "dpplus-pages-p1.conf".into())));
        assert_eq!(find("docs.test", &format!("{dir}/dpplus-pages-p1.conf")), None);
        assert_eq!(find("hop.test", ""), None);
        std::fs::remove_dir_all(&d).unwrap();
        let name = |_: &str, id: &str| (id == "p1").then(|| "文档".to_string());
        assert_eq!(owner("dpplus-pages-p1.conf", &name), "Pages 项目「文档」");
        assert_eq!(owner("dpplus-edge-x9.conf", &name), "负载均衡 / CDN 站点「x9」");
        assert_eq!(owner("shop.test.conf", &name), "网站 shop.test");
    }
}
