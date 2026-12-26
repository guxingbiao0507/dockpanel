//! Which site backups the retention sweep may delete. Upstream counts every
//! backup of a site towards its schedule, so a schedule keeping 7 deletes the
//! ones made by hand, even while it is paused. Here each automatic backup is
//! recorded with what made it; one without a record is never deleted.

use sqlx::PgPool;
use uuid::Uuid;

/// `policy_id` is NULL for a site's own schedule.
pub const DDL: &str = "CREATE TABLE IF NOT EXISTS plus_backup_origin (
    backup_id UUID PRIMARY KEY REFERENCES backups(id) ON DELETE CASCADE,
    policy_id UUID
)";

/// Record a backup that was just made by a schedule or a policy.
pub async fn record(db: &PgPool, site_id: Uuid, filename: &str, policy_id: Option<Uuid>) {
    let done = sqlx::query(
        "INSERT INTO plus_backup_origin (backup_id, policy_id) \
         SELECT id, $3 FROM backups WHERE site_id = $1 AND filename = $2 ON CONFLICT DO NOTHING",
    )
    .bind(site_id)
    .bind(filename)
    .bind(policy_id)
    .execute(db)
    .await;
    if let Err(e) = done {
        tracing::warn!("plus: {filename} was not recorded as automatic and will not be cleaned up: {e}");
    }
}

/// Backups the site's own schedule made beyond the `keep` newest.
pub async fn schedule_excess(db: &PgPool, site_id: Uuid, keep: i32) -> Vec<(Uuid, String)> {
    sqlx::query_as(
        "SELECT b.id, b.filename FROM backups b JOIN plus_backup_origin o ON o.backup_id = b.id \
         WHERE b.site_id = $1 AND o.policy_id IS NULL ORDER BY b.created_at DESC OFFSET $2",
    )
    .bind(site_id)
    .bind(keep)
    .fetch_all(db)
    .await
    .unwrap_or_default()
}

/// Site backups beyond what each active policy keeps per site: (id, file, domain, server).
pub async fn policy_excess(db: &PgPool) -> Vec<(Uuid, String, String, Uuid)> {
    sqlx::query_as(
        "SELECT id, filename, domain, server_id FROM ( \
             SELECT b.id, b.filename, s.domain, s.server_id, p.retention_count, \
                    ROW_NUMBER() OVER (PARTITION BY o.policy_id, b.site_id ORDER BY b.created_at DESC) AS rn \
             FROM backups b JOIN plus_backup_origin o ON o.backup_id = b.id \
             JOIN backup_policies p ON p.id = o.policy_id JOIN sites s ON s.id = b.site_id \
             WHERE p.enabled AND p.retention_count > 0 \
         ) ranked WHERE rn > retention_count",
    )
    .fetch_all(db)
    .await
    .unwrap_or_default()
}
