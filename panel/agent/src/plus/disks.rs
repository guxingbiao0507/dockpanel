//! Every filesystem that can fill up, not only `/`.
//!
//! Upstream's system info, its metrics and its disk alert look at the root
//! filesystem. A server with a separate data disk (`/data`, `/www`, a volume
//! under `/var/lib/docker`) runs out of space there first, and nothing said so.

use axum::{routing::get, Json, Router};
use serde::Serialize;

use crate::routes::AppState;

#[derive(Serialize, Debug, PartialEq)]
pub struct Disk {
    pub mount: String,
    pub fs: String,
    pub total_gb: f64,
    pub used_gb: f64,
    pub pct: f64,
}

/// Filesystems that hold data of their own, and network ones that fill up too.
const REAL: &[&str] = &["ext2", "ext3", "ext4", "xfs", "btrfs", "zfs", "f2fs", "jfs", "reiserfs", "vfat", "exfat", "ntfs", "ntfs3", "fuseblk", "nfs", "nfs4", "cifs", "ceph", "glusterfs", "overlay"];

fn gb(bytes: u64) -> f64 {
    (bytes as f64 / 1_073_741_824.0 * 10.0).round() / 10.0
}

/// One line per device out of `(device, mount, fs, total, available)`: the same
/// device mounted twice (a bind mount, a container's view) counts once, at its
/// shortest path; what the system mounts for itself is left out.
pub fn pick(mounts: &[(String, String, String, u64, u64)]) -> Vec<Disk> {
    let skip = |m: &str| ["/boot", "/snap", "/run", "/dev", "/proc", "/sys", "/etc", "/var/lib/docker/", "/var/lib/containers/", "/var/lib/kubelet/"].iter().any(|p| m == *p || m.starts_with(&format!("{}/", p.trim_end_matches('/'))));
    let mut kept: Vec<&(String, String, String, u64, u64)> = mounts
        .iter()
        .filter(|(_, mount, fs, total, _)| *total > 0 && REAL.contains(&fs.as_str()) && !skip(mount) && (fs != "overlay" || mount == "/"))
        .collect();
    kept.sort_by_key(|m| m.1.len());
    let mut seen: Vec<&str> = Vec::new();
    let mut out = Vec::new();
    for (device, mount, fs, total, available) in kept {
        if seen.contains(&device.as_str()) {
            continue;
        }
        seen.push(device);
        let used = total.saturating_sub(*available);
        out.push(Disk { mount: mount.clone(), fs: fs.clone(), total_gb: gb(*total), used_gb: gb(used), pct: (used as f64 / *total as f64 * 1000.0).round() / 10.0 });
    }
    out.truncate(40);
    out
}

async fn list() -> Json<serde_json::Value> {
    let disks = tokio::task::spawn_blocking(|| {
        let all: Vec<(String, String, String, u64, u64)> = sysinfo::Disks::new_with_refreshed_list()
            .ok()
            .map(|disks| disks.iter().filter(|d| d.mount_point().is_dir()).map(|d| (d.name().to_string_lossy().into_owned(), d.mount_point().to_string_lossy().into_owned(), d.file_system().to_string_lossy().into_owned(), d.total_space(), d.available_space())).collect())
            .unwrap_or_default();
        pick(&all)
    })
    .await
    .unwrap_or_default();
    Json(serde_json::json!({ "disks": disks }))
}

pub fn router() -> Router<AppState> {
    Router::new().route("/plus/disks", get(list))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_data_disk_is_listed_and_the_systems_own_mounts_are_not() {
        const G: u64 = 1_073_741_824;
        let m = |d: &str, p: &str, f: &str, t: u64, a: u64| (d.to_string(), p.to_string(), f.to_string(), t * G, a * G);
        let list = pick(&[
            m("/dev/vda1", "/", "ext4", 40, 30),
            m("/dev/vdb1", "/data", "xfs", 500, 25),
            // The same disk seen again under another path, and Docker's own mounts.
            m("/dev/vdb1", "/data/www/site/files", "xfs", 500, 25),
            m("overlay", "/var/lib/docker/overlay2/abc/merged", "overlay", 40, 30),
            m("/dev/vda15", "/boot/efi", "vfat", 1, 1),
            m("tmpfs", "/run", "tmpfs", 2, 2),
            m("nas:/vol", "/mnt/nas", "nfs4", 2000, 1900),
            m("/dev/loop3", "/snap/core/1", "squashfs", 1, 0),
            // A container sees single files of its host's disk as mounts.
            m("/dev/sdc", "/etc/hosts", "ext4", 1000, 700),
        ]);
        assert_eq!(list.iter().map(|d| d.mount.as_str()).collect::<Vec<_>>(), ["/", "/data", "/mnt/nas"]);
        assert_eq!((list[1].total_gb, list[1].used_gb, list[1].pct), (500.0, 475.0, 95.0));
        // A container's root is an overlay: that one counts.
        assert_eq!(pick(&[m("overlay", "/", "overlay", 100, 60)])[0].pct, 40.0);
    }
}
