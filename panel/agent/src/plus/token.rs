//! Keeping a rotated token.
//!
//! A node added by `install-agent.sh` has its token in agent.env twice: once for
//! the panel's calls to it, once for its own reports. Upstream's rotation writes
//! only `agent.token`, which that file overrules at the next start. So the reports
//! went on with the old token and were refused, and a restart brought the old
//! token, the one that may have leaked, back into force.

use std::io::Write;
use std::os::unix::fs::OpenOptionsExt;
use std::path::Path;
use std::sync::RwLock;

const ENV: &str = "/etc/dockpanel/agent.env";
const NAMES: [&str; 2] = ["AGENT_TOKEN", "DOCKPANEL_SERVER_TOKEN"];

/// The token since the last rotation; none until there is one.
static NOW: RwLock<Option<String>> = RwLock::new(None);

fn with_token(env: &str, token: &str) -> String {
    env.lines().map(|l| match l.split_once('=') {
        Some((k, _)) if NAMES.contains(&k.trim()) => format!("{}={token}\n", k.trim()),
        _ => format!("{l}\n"),
    }).collect()
}

fn rewrite(path: &Path, token: &str) -> std::io::Result<()> {
    let old = match std::fs::read_to_string(path) {
        Ok(s) => s,
        // The panel's own machine has no such file.
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(e) => return Err(e),
    };
    let tmp = path.with_extension("env.new");
    let _ = std::fs::remove_file(&tmp);
    let mut f = std::fs::OpenOptions::new().write(true).create_new(true).mode(0o600).open(&tmp)?;
    f.write_all(with_token(&old, token).as_bytes())?;
    f.sync_all()?;
    std::fs::rename(&tmp, path)
}

/// Make `token` the one this node starts with and reports with from now on.
pub fn keep(token: &str) -> std::io::Result<()> {
    rewrite(Path::new(ENV), token)?;
    *NOW.write().unwrap_or_else(|e| e.into_inner()) = Some(token.to_string());
    Ok(())
}

/// The token to report with, given the one this process started with.
pub fn current(started_with: &str) -> String {
    NOW.read().unwrap_or_else(|e| e.into_inner()).clone().unwrap_or_else(|| started_with.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn both_copies_change_and_nothing_else_does() {
        let env = "AGENT_TOKEN=old\nAGENT_LISTEN_TCP=0.0.0.0:9443\nDOCKPANEL_SERVER_TOKEN=old\n# AGENT_TOKEN is above\nDOCKPANEL_PANEL_PIN=sha256//a=\n";
        assert_eq!(with_token(env, "new"), env.replace("=old", "=new"));
    }

    #[test]
    fn the_file_stays_private_and_a_machine_without_one_is_left_alone() {
        use std::os::unix::fs::PermissionsExt;
        let d = std::env::temp_dir().join(format!("dpplus-token-{}", std::process::id()));
        std::fs::create_dir_all(&d).unwrap();
        let f = d.join("agent.env");
        assert!(rewrite(&f, "new").is_ok() && !f.exists());
        std::fs::write(&f, "AGENT_TOKEN=old").unwrap();
        rewrite(&f, "new").unwrap();
        assert_eq!(std::fs::read_to_string(&f).unwrap(), "AGENT_TOKEN=new\n");
        assert_eq!(std::fs::metadata(&f).unwrap().permissions().mode() & 0o777, 0o600);
        assert_eq!(std::fs::read_dir(&d).unwrap().count(), 1);
        std::fs::remove_dir_all(&d).unwrap();
    }
}
