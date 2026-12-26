//! The archive taken before every Git deploy. The panel does not list these, so
//! nothing would ever delete them: the last few are kept, older ones go. Only
//! archives recorded here are touched, never one made by hand or by a schedule.

use std::path::Path;
use std::sync::Mutex;

const KEEP: usize = 3;
/// Beside the archives, so it travels with them when the site is renamed. Holds
/// the time stamps only: a rename changes the site's name in the file names.
const INDEX: &str = ".pre-deploy";

/// Called by the create route for every new archive.
pub fn on_created(domain: &str, reason: &str, filename: &str) {
    if reason != "pre-deploy" {
        return;
    }
    let dir = Path::new("/var/backups/dockpanel").join(domain);
    if let Err(e) = keep_recent(&dir, domain, filename) {
        tracing::warn!("plus: old pre-deploy backups of {domain} were not cleaned up: {e}");
    }
}

fn is_stamp(s: &str) -> bool {
    s.len() == 15 && s.bytes().enumerate().all(|(i, b)| if i == 8 { b == b'-' } else { b.is_ascii_digit() })
}

fn keep_recent(dir: &Path, domain: &str, filename: &str) -> Result<(), String> {
    static LOCK: Mutex<()> = Mutex::new(());
    let _guard = LOCK.lock().unwrap_or_else(|e| e.into_inner());

    let stamp = filename
        .strip_prefix(domain)
        .and_then(|s| s.strip_prefix('-'))
        .and_then(|s| s.strip_suffix(".tar.gz"))
        .filter(|s| is_stamp(s))
        .ok_or_else(|| format!("unexpected archive name {filename}"))?;
    let index = dir.join(INDEX);
    let known = match std::fs::read_to_string(&index) {
        Ok(t) => t,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => String::new(),
        Err(e) => return Err(e.to_string()),
    };
    let mut stamps: Vec<&str> = known.lines().map(str::trim).filter(|s| is_stamp(s)).chain([stamp]).collect();
    stamps.sort_unstable();
    stamps.dedup();

    let old = stamps.len().saturating_sub(KEEP);
    let mut left = Vec::new();
    for (i, s) in stamps.iter().enumerate() {
        if i < old {
            match std::fs::remove_file(dir.join(format!("{domain}-{s}.tar.gz"))) {
                Ok(()) => continue,
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
                // Still there, so still ours to delete next time.
                Err(e) => tracing::warn!("plus: could not delete the pre-deploy backup {domain}-{s}: {e}"),
            }
        }
        left.push(*s);
    }
    super::write_atomic(&index.to_string_lossy(), (left.join("\n") + "\n").as_bytes(), 0o600)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_old_recorded_archives_are_deleted() {
        let dir = std::env::temp_dir().join(format!("dpplus-predeploy-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let name = |d: &str, n: u32| format!("{d}-20260101-00000{n}.tar.gz");
        // Number 0 was made by hand: older than all of them, and not recorded.
        for n in 0..6 {
            std::fs::write(dir.join(name("a.test", n)), "x").unwrap();
            if n > 0 {
                keep_recent(&dir, "a.test", &name("a.test", n)).unwrap();
            }
        }
        let left = |d: &str| (0..9).filter(|n| dir.join(name(d, *n)).exists()).collect::<Vec<_>>();
        assert_eq!(left("a.test"), [0, 3, 4, 5]);

        // After a rename the archives carry the new name.
        for n in [0, 3, 4, 5] {
            std::fs::rename(dir.join(name("a.test", n)), dir.join(name("b.test", n))).unwrap();
        }
        std::fs::write(dir.join(name("b.test", 6)), "x").unwrap();
        keep_recent(&dir, "b.test", &name("b.test", 6)).unwrap();
        assert_eq!(left("b.test"), [0, 4, 5, 6]);

        assert!(keep_recent(&dir, "b.test", "b.test-../x.tar.gz").is_err());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
