//! "No PHP in the uploads directory" for WordPress. Upstream writes an
//! `.htaccess`, which nginx never reads, and then reports the site as hardened.
//! Here the rule goes into the site's nginx configuration, and the check looks
//! for it there.

use super::vhost;
use crate::services::wp_vulnerability::{HardenResult, SecurityCheck};

const NAME: &str = "block-php-uploads";

pub fn check(domain: &str, mut checks: Vec<SecurityCheck>) -> Vec<SecurityCheck> {
    for c in checks.iter_mut().filter(|c| c.name == NAME) {
        c.status = if vhost::uploads_locked(domain) { "pass" } else { "fail" }.into();
    }
    checks
}

/// Runs after upstream's fixes, once they have let go of the site's lock.
pub async fn harden(domain: &str, mut results: Vec<HardenResult>) -> Vec<HardenResult> {
    for r in results.iter_mut().filter(|r| r.name == NAME && r.applied) {
        if let Err(e) = vhost::lock_uploads(domain).await {
            r.applied = false;
            r.message = e;
        }
    }
    results
}
