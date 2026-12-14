//! Outstanding human requests. Reconciliation on reconnect only closes missing requests on
//! that Host. Re-observing an existing request preserves both the item ID and first seen time.

use std::collections::HashMap;
use std::path::Path;

use rusqlite::Connection;
use rusqlite::OptionalExtension;
use rusqlite::Row;
use rusqlite::params;
use weave_host_protocol::dispatcher::InboxItem;
use weave_host_protocol::pending::PendingChangedNotification;
use weave_host_protocol::pending::PendingSummary;
use weave_host_protocol::pending::QuestionKind;
use weave_host_protocol::threads::ThreadId;
use weave_host_protocol::threads::ThreadListing;

use super::Store;
use super::failed;
use super::from_sql;
use super::json;
use super::random_id;
use super::to_sql;

const KEEP_CLOSED_MS: u64 = 14 * 24 * 60 * 60 * 1000;

impl Store {
    #[cfg(test)]
    pub(crate) fn inbox_snapshot(
        &self,
        host: &str,
        requests: &[PendingSummary],
        now: u64,
    ) -> Result<(), String> {
        self.sync_pending(host, requests, now, &HashMap::new())
    }

    pub(crate) fn sync_pending(
        &self,
        host: &str,
        requests: &[PendingSummary],
        now: u64,
        threads: &HashMap<ThreadId, ThreadListing>,
    ) -> Result<(), String> {
        let mut connection = self.lock();
        let transaction = connection.transaction().map_err(failed)?;
        let ids: Vec<_> = requests.iter().map(|request| &request.pending_id).collect();
        let ids = serde_json::to_string(&ids).map_err(|error| error.to_string())?;
        transaction
            .execute(
                "UPDATE inbox_items SET resolved_at = ?1
             WHERE host_id = ?2 AND resolved_at IS NULL AND pending_id IS NOT NULL
               AND pending_id NOT IN (SELECT value FROM json_each(?3))",
                params![to_sql(now), host, ids],
            )
            .map_err(failed)?;
        for request in requests {
            record(
                &transaction,
                host,
                request,
                threads.get(&request.thread_id).map(directory),
                now,
            )?;
        }
        transaction
            .execute(
                "DELETE FROM inbox_items WHERE resolved_at < ?1
                  AND (kind NOT IN ('authentication','outage','connector') OR source_key IS NULL)",
                [to_sql(now.saturating_sub(KEEP_CLOSED_MS))],
            )
            .map_err(failed)?;
        transaction.commit().map_err(failed)
    }

    #[cfg(test)]
    pub(crate) fn inbox_change(
        &self,
        host: &str,
        change: &PendingChangedNotification,
        now: u64,
    ) -> Result<bool, String> {
        self.change_pending(host, change, now, None)
    }

    pub(crate) fn change_pending(
        &self,
        host: &str,
        change: &PendingChangedNotification,
        now: u64,
        thread: Option<&ThreadListing>,
    ) -> Result<bool, String> {
        let mut connection = self.lock();
        let Some(resolution) = change.resolution else {
            let tx = connection.transaction().map_err(failed)?;
            let changed = record(&tx, host, &change.request, thread.map(directory), now)?;
            tx.commit().map_err(failed)?;
            return Ok(changed);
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
                "SELECT id, host_id, request, seen_at, resolved_at, resolution,
                 CASE WHEN mode='alerts' AND due<expires THEN due END FROM inbox_policy
             WHERE pending_id IS NOT NULL AND mode!='off' AND resolved_at IS NULL ORDER BY created_at DESC, id",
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
            "SELECT id, host_id, request, seen_at, resolved_at, resolution,
                 CASE WHEN mode='alerts' AND due<expires THEN due END FROM inbox_policy WHERE pending_id IS NOT NULL AND mode!='off' AND id = ?1",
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

pub(crate) fn directory(listing: &ThreadListing) -> &Path {
    listing
        .git
        .as_ref()
        .map_or(&listing.info.cwd, |git| &git.repo)
}

fn record(
    connection: &Connection,
    host: &str,
    request: &PendingSummary,
    directory: Option<&Path>,
    now: u64,
) -> Result<bool, String> {
    let (bot, project) =
        super::notifications::scopes(connection, host, &request.thread_id.0, directory)?;
    let kind = match request.kind {
        QuestionKind::Permission => "permission",
        QuestionKind::Elicitation => "question",
    };
    let body = serde_json::to_string(request).map_err(|error| error.to_string())?;
    let added = connection
        .execute(
            "INSERT INTO inbox_items
           (id, host_id, pending_id, request, created_at, kind, thread_id, project_id, bot_id)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
         ON CONFLICT (host_id, pending_id) DO NOTHING",
            params![
                format!("i-{}", random_id()),
                host,
                request.pending_id,
                body,
                to_sql(request.created_at),
                kind,
                request.thread_id.0.as_ref(),
                project,
                bot
            ],
        )
        .map_err(failed)?;
    if added > 0 {
        return Ok(true);
    }
    // A pre-migration item or an early event can lack its Project or Bot.
    // Reconcile just its routing on the next snapshot, preserving its identity.
    let changed = connection
        .execute(
            "UPDATE inbox_items SET bot_id=?3, project_id=CASE WHEN ?5 THEN ?4 ELSE project_id END
         WHERE host_id=?1 AND pending_id=?2 AND resolved_at IS NULL
           AND (bot_id IS NOT ?3 OR (?5 AND project_id IS NOT ?4))",
            params![host, request.pending_id, bot, project, directory.is_some()],
        )
        .map_err(failed)?;
    if changed > 0 {
        super::notifications::reschedule(connection, now)?;
    }
    Ok(changed > 0)
}

fn item(row: &Row<'_>) -> rusqlite::Result<InboxItem> {
    Ok(InboxItem {
        id: row.get(0)?,
        host_id: row.get(1)?,
        request: json(2, &row.get::<_, String>(2)?)?,
        live: false,
        alert_at: row.get::<_, Option<i64>>(6)?.map(from_sql),
        seen_at: row.get::<_, Option<i64>>(3)?.map(from_sql),
        resolved_at: row.get::<_, Option<i64>>(4)?.map(from_sql),
        resolution: row
            .get::<_, Option<String>>(5)?
            .map(|s| json(5, &s))
            .transpose()?,
    })
}
