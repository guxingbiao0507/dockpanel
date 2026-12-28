//! Send the panel's own scripts and styles compressed. Upstream's panel vhost has
//! no `gzip_types`, so nginx only compresses HTML and the first visit loads the
//! whole bundle as it is. The vhost includes a directory for additions, so none
//! of its lines are touched.

const DIR: &str = "/etc/nginx/conf.d/dockpanel-panel.locations";
const CONF: &str = "/etc/nginx/conf.d/dockpanel-panel.locations/dpplus-gzip.conf";
const PANEL: [&str; 2] = ["/etc/nginx/sites-enabled/dockpanel-panel.conf", "/etc/nginx/conf.d/dockpanel-panel.conf"];

// Not JSON: the API answers hold secrets next to what a request sent, and the
// size of a compressed answer gives such things away.
const TEXT: &str = "# DockPanel Plus — managed by the panel, do not edit.
gzip on;
gzip_vary on;
gzip_comp_level 5;
gzip_min_length 1024;
gzip_types text/css text/javascript application/javascript image/svg+xml;
";

/// Whether this vhost reads the directory and says nothing about it itself.
fn wants(vhost: &str) -> bool {
    let lines = || vhost.lines().map(str::trim).filter(|l| !l.starts_with('#'));
    lines().any(|l| l.starts_with("include") && l.contains(DIR)) && !lines().any(|l| l.starts_with("gzip"))
}

pub async fn refresh() {
    if !PANEL.iter().filter_map(|p| std::fs::read_to_string(p).ok()).any(|t| wants(&t)) {
        return;
    }
    let done = match super::CertPair::put("", "", "", "") {
        Ok(none) => super::install_nginx(CONF, TEXT, &none).await,
        Err(e) => Err(e),
    };
    if let Err(e) = done {
        tracing::warn!("plus: the panel's pages are not compressed: {e}");
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_vhost_that_reads_the_directory_and_has_no_gzip_of_its_own() {
        let inc = format!("server {{\n    include {DIR}/*.conf;\n}}\n");
        assert!(wants(&inc));
        assert!(wants(&format!("# gzip on;\n{inc}")));
        assert!(!wants(&format!("gzip on;\n{inc}")));
        assert!(!wants("server { }"));
        assert!(!wants(&format!("# include {DIR}/*.conf;")));
    }
}
