//! Cached responses that nothing uses any more: of a site that was deleted or
//! renamed, or whose caching was switched off. nginx leaves such a directory
//! alone for ever, and it can hold gigabytes.
//!
//! What counts is nginx's own configuration, not ours: a directory is kept for
//! as long as any file nginx reads still names it.

use std::path::Path;
use std::time::Duration;

const CONF_DIRS: [&str; 2] = ["/etc/nginx/sites-enabled", "/etc/nginx/conf.d"];

fn root() -> String {
    format!("{}/cache", super::VAR)
}

/// Only what this module's siblings create.
fn ours(name: &str) -> bool {
    (name.starts_with("px_") || name.starts_with("edge_")) && name.chars().all(|c| c.is_ascii_alphanumeric() || c == '_')
}

/// Whether some nginx file still has `dir` as a cache. A directory of files that
/// cannot be read counts as "yes".
fn in_use(dir: &str, conf_dirs: &[&str]) -> bool {
    let line = format!("proxy_cache_path {dir} ");
    for d in conf_dirs {
        let rd = match std::fs::read_dir(d) {
            Ok(rd) => rd,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
            Err(_) => return true,
        };
        for e in rd.flatten() {
            match std::fs::read(e.path()) {
                Ok(b) if String::from_utf8_lossy(&b).contains(&line) => return true,
                Err(x) if !matches!(x.kind(), std::io::ErrorKind::NotFound | std::io::ErrorKind::IsADirectory) => return true,
                _ => {}
            }
        }
    }
    false
}

fn sweep_in(root: &str, conf_dirs: &[&str]) -> Vec<String> {
    let mut gone = Vec::new();
    let Ok(rd) = std::fs::read_dir(root) else { return gone };
    for e in rd.flatten() {
        let name = e.file_name().to_string_lossy().to_string();
        // `file_type` does not follow a symlink, and neither does `remove_dir_all`.
        if !ours(&name) || !e.file_type().is_ok_and(|t| t.is_dir()) || in_use(&format!("{root}/{name}"), conf_dirs) {
            continue;
        }
        if std::fs::remove_dir_all(Path::new(root).join(&name)).is_ok() {
            gone.push(name);
        }
    }
    gone
}

async fn sweep() {
    let gone = tokio::task::spawn_blocking(|| sweep_in(&root(), &CONF_DIRS)).await.unwrap_or_default();
    if !gone.is_empty() {
        tracing::info!("plus: removed cached responses nothing uses any more: {}", gone.join(", "));
    }
}

/// Clean up shortly after a configuration changed, when nginx's previous workers
/// have let go of the directory. Without a runtime there is only the loop.
pub fn sweep_soon() {
    if let Ok(rt) = tokio::runtime::Handle::try_current() {
        rt.spawn(async {
            tokio::time::sleep(Duration::from_secs(10)).await;
            sweep().await;
        });
    }
}

/// The same once an hour, for whatever a restart got in the way of.
pub async fn sweep_loop() {
    tokio::time::sleep(Duration::from_secs(60)).await;
    loop {
        sweep().await;
        tokio::time::sleep(Duration::from_secs(3600)).await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_unused_directories_of_ours_are_removed() {
        let base = std::env::temp_dir().join(format!("dpplus-caches-{}", std::process::id()));
        let (root, conf) = (base.join("cache"), base.join("conf"));
        for d in ["px_a_com", "px_a_com_cn", "edge_live01", "edge_gone01", "someone_elses"] {
            std::fs::create_dir_all(root.join(d).join("0/1")).unwrap();
        }
        std::fs::create_dir_all(&conf).unwrap();
        let (root, conf) = (root.to_str().unwrap(), conf.to_str().unwrap());
        std::fs::write(format!("{conf}/a.conf"), format!("proxy_cache_path {root}/px_a_com_cn levels=1:2;\nproxy_cache_path {root}/edge_live01 levels=1:2;\n")).unwrap();
        let mut gone = sweep_in(root, &[conf, "/nonexistent-dpplus"]);
        gone.sort();
        assert_eq!(gone, ["edge_gone01", "px_a_com"]);
        for d in ["px_a_com_cn", "edge_live01", "someone_elses"] {
            assert!(Path::new(root).join(d).is_dir(), "{d}");
        }
        std::fs::remove_dir_all(&base).unwrap();
    }
}
