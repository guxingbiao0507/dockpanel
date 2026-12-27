//! Who owns what the file manager writes.
//!
//! The agent runs as root and saves by renaming a new file over the old one, so
//! a saved file used to become `root 0644`: the site could no longer write its
//! own config, and a private one turned world-readable.

use crate::services::files::{self, SitePath, WriteAs};

fn owner(domain: &str) -> Option<(u32, u32)> {
    crate::services::site_user::of(domain).map(|u| u.ids())
}

/// Save a file, keeping its owner and mode; a new one belongs to the site's user.
pub async fn write(domain: &str, target: &SitePath, content: &str) -> Result<(), String> {
    files::write_file_as(target, content, WriteAs::Keep { new_owner: owner(domain) }).await
}

/// Give a file or folder that was just created to the site's user.
pub fn adopt(domain: &str, target: &SitePath) {
    if let Some(ids) = owner(domain) {
        if let Err(e) = target.give_to(ids) {
            tracing::warn!("plus: could not hand {} to the site's user: {e}", target.path().display());
        }
    }
}
