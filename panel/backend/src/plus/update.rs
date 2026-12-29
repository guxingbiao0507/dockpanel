//! The panel's own update, which this build must not run: the releases it would
//! download are upstream's, and installing one removes everything Plus adds.

use axum::http::StatusCode;

use crate::error::{err, ApiError};

const WHY: &str = "当前是 Plus 版，不能在面板里更新：这里能下载到的只有原版程序，换上后 Plus 功能会全部消失。请在服务器上执行 bash /opt/dockpanel/scripts/update.sh，做法见 docs/plus/README.md 的「怎么更新」";

/// Refuse an update of the panel or of its nodes.
pub fn refuse() -> Result<(), ApiError> {
    Err(err(StatusCode::CONFLICT, WHY))
}

/// The version agents are told to move to: none, for the same reason.
pub fn agent_target(_upstream: String) -> Option<String> {
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn neither_the_panel_nor_its_nodes_move_to_an_upstream_release() {
        let (code, body) = refuse().unwrap_err();
        assert_eq!(code, StatusCode::CONFLICT);
        assert!(body.0["error"].as_str().unwrap().contains("Plus 功能会全部消失"));
        assert_eq!(agent_target("v9.9.9".into()), None);
    }
}
