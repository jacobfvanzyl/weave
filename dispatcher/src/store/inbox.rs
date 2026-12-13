//! Outstanding human requests. Reconciliation on reconnect only closes missing requests on
//! that Host. Re-observing an existing request preserves both the item ID and first seen time.

use rusqlite::Connection;
use rusqlite::OptionalExtension;
use rusqlite::Row;
use rusqlite::params;
use weave_host_protocol::dispatcher::InboxItem;
use weave_host_protocol::pending::PendingChangedNotification;
use weave_host_protocol::pending::PendingSummary;

use super::Store;
use super::failed;
use super::from_sql;
use super::json;
use super::random_id;
use super::to_sql;

const KEEP_CLOSED_MS: u64 = 14 * 24 * 60 * 60 * 1000;

impl Store {
    pub(crate) fn inbox_snapshot(
        &self,
        host: &str,
        requests: &[PendingSummary],
        now: u64,
    ) -> Result<(), String> {
        let mut connection = self.lock();
        let transaction = connection.transaction().map_err(failed)?;
        let ids: Vec<_> = requests.iter().map(|request| &request.pending_id).collect();
        let ids = serde_json::to_string(&ids).map_err(|error| error.to_string())?;
        transaction
            .execute(
                "UPDATE inbox_items SET resolved_at = ?1
             WHERE host_id = ?2 AND resolved_at IS NULL
               AND pending_id NOT IN (SELECT value FROM json_each(?3))",
                params![to_sql(now), host, ids],
            )
            .map_err(failed)?;
        for request in requests {
            record(&transaction, host, request)?;
        }
        transaction
            .execute(
                "DELETE FROM inbox_items WHERE resolved_at < ?1",
                [to_sql(now.saturating_sub(KEEP_CLOSED_MS))],
            )
            .map_err(failed)?;
        transaction.commit().map_err(failed)
    }

    pub(crate) fn inbox_change(
        &self,
        host: &str,
        change: &PendingChangedNotification,
        now: u64,
    ) -> Result<bool, String> {
        let connection = self.lock();
        let Some(resolution) = change.resolution else {
            return record(&connection, host, &change.request);
        };
        let outcome = serde_json::to_string(&resolution).map_err(|error| error.to_string())?;
        connection
            .execute(
                "UPDATE inbox_items SET resolved_at = ?1, resolution = ?2
             WHERE host_id = ?3 AND pending_id = ?4 AND resolved_at IS NULL",
                params![to_sql(now), outcome, host, change.request.pending_id],
            )
            .map(|n| n != 0)
            .map_err(failed)
    }

    pub(crate) fn inbox(&self) -> Result<Vec<InboxItem>, String> {
        let connection = self.lock();
        let mut statement = connection
            .prepare(
                "SELECT id, host_id, request, seen_at, resolved_at, resolution FROM inbox_items
             WHERE resolved_at IS NULL ORDER BY created_at DESC, id",
            )
            .map_err(failed)?;
        statement
            .query_map([], item)
            .map_err(failed)?
            .collect::<Result<_, _>>()
            .map_err(failed)
    }

    pub(crate) fn inbox_item(&self, id: &str) -> Result<Option<InboxItem>, String> {
        self.lock().query_row(
            "SELECT id, host_id, request, seen_at, resolved_at, resolution FROM inbox_items WHERE id = ?1",
            [id], item,
        ).optional().map_err(failed)
    }

    pub(crate) fn mark_inbox_seen(&self, id: &str, now: u64) -> Result<bool, String> {
        self.lock()
            .execute(
                "UPDATE inbox_items SET seen_at = ?1
             WHERE id = ?2 AND seen_at IS NULL AND resolved_at IS NULL",
                params![to_sql(now), id],
            )
            .map(|n| n != 0)
            .map_err(failed)
    }
}

fn record(connection: &Connection, host: &str, request: &PendingSummary) -> Result<bool, String> {
    let body = serde_json::to_string(request).map_err(|error| error.to_string())?;
    connection
        .execute(
            "INSERT INTO inbox_items (id, host_id, pending_id, request, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5) ON CONFLICT (host_id, pending_id) DO NOTHING",
            params![
                format!("i-{}", random_id()),
                host,
                request.pending_id,
                body,
                to_sql(request.created_at)
            ],
        )
        .map(|n| n != 0)
        .map_err(failed)
}

fn item(row: &Row<'_>) -> rusqlite::Result<InboxItem> {
    Ok(InboxItem {
        id: row.get(0)?,
        host_id: row.get(1)?,
        request: json(2, &row.get::<_, String>(2)?)?,
        live: false,
        seen_at: row.get::<_, Option<i64>>(3)?.map(from_sql),
        resolved_at: row.get::<_, Option<i64>>(4)?.map(from_sql),
        resolution: row
            .get::<_, Option<String>>(5)?
            .map(|s| json(5, &s))
            .transpose()?,
    })
}
