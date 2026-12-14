//! Dispatcher notices never participate in Host pending snapshots. Dismissal is
//! shared, and a recovered health condition can start a new episode.
use std::path::Path;

use rusqlite::Connection;
use rusqlite::OptionalExtension as _;
use rusqlite::Row;
use rusqlite::params;
use weave_host_protocol::dispatcher::InboxNotice;
use weave_host_protocol::dispatcher::NotificationKind;
use weave_host_protocol::dispatcher::NotificationPreference;

use super::Store;
use super::failed;
use super::from_sql;
use super::json;
use super::random_id;
use super::to_sql;

/// Only use the joined Host's location and the Dispatcher's own Bot records.
/// Directory Projects can nest. A worktree belongs to its primary repository.
pub(super) fn scopes(
    db: &Connection,
    host: &str,
    thread: &str,
    directory: Option<&Path>,
) -> Result<(Option<String>, Option<String>), String> {
    let bot = db
        .query_row(
            "SELECT id FROM bots b WHERE host_id=?1 AND (thread_id=?2 OR EXISTS
          (SELECT 1 FROM bot_threads WHERE bot_id=b.id AND thread_id=?2) OR EXISTS
          (SELECT 1 FROM bot_new_threads WHERE bot_id=b.id AND thread_id=?2))",
            params![host, thread],
            |r| r.get(0),
        )
        .optional()
        .map_err(failed)?;
    let directory = directory.and_then(Path::to_str);
    let project = db
        .query_row(
            "SELECT project_id FROM project_locations WHERE host_id=?1
           AND (path=?2 OR instr(?2, rtrim(path,'/') || '/')=1)
           ORDER BY length(path) DESC LIMIT 1",
            params![host, directory],
            |r| r.get(0),
        )
        .optional()
        .map_err(failed)?;
    Ok((bot, project))
}

/// Re-evaluate unfinished jobs atomically. Preserve accepted generations, retry
/// backoff and the fence on any request which has already gone out.
pub(super) fn reschedule(db: &Connection, now: u64) -> Result<(), String> {
    db.execute_batch(
        "DELETE FROM push_deliveries WHERE finished=0 AND attempts=0
           AND NOT EXISTS (SELECT 1 FROM push_pending p WHERE p.item=push_deliveries.item);
         UPDATE push_deliveries SET finished=1 WHERE finished=0 AND attempts>0
           AND NOT EXISTS (SELECT 1 FROM push_pending p WHERE p.item=push_deliveries.item);
         UPDATE push_deliveries AS d SET due=CASE WHEN d.attempts=0 THEN p.due ELSE max(d.due,p.due) END,
           lease=CASE WHEN d.attempts=0 THEN NULL ELSE d.lease END
           FROM push_pending p WHERE d.item=p.item AND d.finished=0;").map_err(failed)?;
    db.execute(
        "INSERT OR IGNORE INTO push_deliveries(item,generation,due,expires)
        SELECT item,generation,max(due,blocked_until),expires FROM push_pending,push_registrations
        WHERE expires>?1",
        [to_sql(now)],
    )
    .map_err(failed)?;
    Ok(())
}

const NOTICE: &str = "SELECT id, json_quote(kind), host_id, thread_id, subject,
  created_at, seen_at, resolved_at, CASE WHEN mode='alerts' AND due<expires THEN due END
  FROM inbox_policy WHERE pending_id IS NULL AND mode!='off'";

fn read(row: &Row<'_>) -> rusqlite::Result<InboxNotice> {
    Ok(InboxNotice {
        id: row.get(0)?,
        kind: json(1, &row.get::<_, String>(1)?)?,
        host_id: row.get(2)?,
        thread_id: row.get::<_, Option<String>>(3)?.map(Into::into),
        subject: row.get(4)?,
        created_at: from_sql(row.get(5)?),
        seen_at: row.get::<_, Option<i64>>(6)?.map(from_sql),
        resolved_at: row.get::<_, Option<i64>>(7)?.map(from_sql),
        alert_at: row.get::<_, Option<i64>>(8)?.map(from_sql),
        reason: None,
    })
}

pub(crate) struct Origin<'a> {
    pub host: &'a str,
    pub thread: &'a str,
    pub directory: &'a Path,
}

impl Store {
    pub(crate) fn preferences(&self) -> Result<Vec<NotificationPreference>, String> {
        self.lock()
            .prepare(
                "SELECT scope,json_quote(kind),json_quote(mode),grace
          FROM notification_preferences ORDER BY scope,kind",
            )
            .map_err(failed)?
            .query_map([], |r| {
                Ok(NotificationPreference {
                    scope: r.get(0)?,
                    kind: json(1, &r.get::<_, String>(1)?)?,
                    mode: json(2, &r.get::<_, String>(2)?)?,
                    grace_seconds: r.get(3)?,
                })
            })
            .map_err(failed)?
            .collect::<Result<_, _>>()
            .map_err(failed)
    }

    pub(crate) fn set_preference(
        &self,
        rule: &NotificationPreference,
        now: u64,
    ) -> Result<(), String> {
        if rule.grace_seconds.is_some_and(|seconds| seconds > 1800) {
            return Err("Choose an alert delay from 0 to 1800 seconds.".into());
        }
        let mut db = self.lock();
        let tx = db.transaction().map_err(failed)?;
        if rule.scope != "global" {
            if matches!(
                rule.kind,
                NotificationKind::Authentication
                    | NotificationKind::Outage
                    | NotificationKind::Connector
            ) {
                return Err("This notification category has only a global setting.".into());
            }
            let known = tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM bots WHERE id=?1 UNION ALL SELECT 1 FROM projects WHERE id=?1)",
                [&rule.scope],
                |r| r.get::<_,bool>(0),
            ).map_err(failed)?;
            if !known {
                return Err("Unknown notification scope.".into());
            }
        }
        let kind = serde_json::to_string(&rule.kind).map_err(|e| e.to_string())?;
        let mode = serde_json::to_string(&rule.mode).map_err(|e| e.to_string())?;
        if rule.mode.is_none() && rule.grace_seconds.is_none() {
            tx.execute(
                "DELETE FROM notification_preferences WHERE scope=?1 AND kind=json_extract(?2,'$')",
                params![rule.scope, kind],
            )
            .map_err(failed)?;
        } else {
            tx.execute(
                "INSERT OR REPLACE INTO notification_preferences(scope,kind,mode,grace)
                VALUES(?1,json_extract(?2,'$'),json_extract(?3,'$'),?4)",
                params![rule.scope, kind, mode, rule.grace_seconds],
            )
            .map_err(failed)?;
        }
        reschedule(&tx, now)?;
        tx.commit().map_err(failed)
    }

    pub(crate) fn notices(&self) -> Result<Vec<InboxNotice>, String> {
        self.lock()
            .prepare(&format!(
                "{NOTICE} AND resolved_at IS NULL ORDER BY created_at DESC,id"
            ))
            .map_err(failed)?
            .query_map([], read)
            .map_err(failed)?
            .collect::<Result<_, _>>()
            .map_err(failed)
    }

    pub(crate) fn notice(&self, id: &str) -> Result<Option<InboxNotice>, String> {
        let db = self.lock();
        let mut notice = db
            .query_row(&format!("{NOTICE} AND id=?1"), [id], read)
            .optional()
            .map_err(failed)?;
        if let Some(item) = &mut notice
            && item.resolved_at.is_none()
        {
            item.reason = db
                .query_row("SELECT reason FROM inbox_items WHERE id=?1", [id], |r| {
                    r.get(0)
                })
                .map_err(failed)?;
        }
        Ok(notice)
    }

    pub(crate) fn dismiss(&self, id: &str, now: u64) -> Result<bool, String> {
        self.lock()
            .execute(
                "UPDATE inbox_items SET resolved_at=?2, reason=NULL
            WHERE id=?1 AND pending_id IS NULL AND resolved_at IS NULL",
                params![id, to_sql(now)],
            )
            .map(|n| n != 0)
            .map_err(failed)
    }

    /// The idempotency key belongs to this Host and thread. A retry consumes
    /// no budget, even after dismissal, a lost response or a restart.
    pub(crate) fn thread_notice(
        &self,
        origin: Origin<'_>,
        kind: NotificationKind,
        key: &str,
        reason: Option<&str>,
        now: u64,
    ) -> Result<(String, bool), String> {
        let mut db = self.lock();
        let tx = db.transaction().map_err(failed)?;
        let source = serde_json::to_string(&(kind, origin.host, origin.thread, key))
            .map_err(|e| e.to_string())?;
        if let Some(id) = tx
            .query_row(
                "SELECT id FROM inbox_items WHERE source_key=?1",
                [&source],
                |r| r.get(0),
            )
            .optional()
            .map_err(failed)?
        {
            return Ok((id, false));
        }
        let (bot, project) = scopes(&tx, origin.host, origin.thread, Some(origin.directory))?;
        if kind == NotificationKind::Review {
            let count: i64 = tx
                .query_row(
                    "SELECT count(*) FROM inbox_items WHERE kind='review' AND created_at>?1
                AND ((?2 IS NOT NULL AND bot_id=?2) OR (host_id=?3 AND thread_id=?4))",
                    params![
                        to_sql(now).saturating_sub(600_000),
                        bot,
                        origin.host,
                        origin.thread
                    ],
                    |r| r.get(0),
                )
                .map_err(failed)?;
            if count >= 3 {
                return Err("Review limit reached. Wait before requesting another review.".into());
            }
        }
        let id = format!("i-{}", random_id());
        let name = match kind {
            NotificationKind::Review => "review",
            NotificationKind::Failure => "failure",
            _ => return Err("Unknown thread notice.".into()),
        };
        tx.execute("INSERT INTO inbox_items(id,host_id,thread_id,kind,source_key,reason,created_at,bot_id,project_id)
            VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9)",params![id,origin.host,origin.thread,name,source,reason,to_sql(now),bot,project]).map_err(failed)?;
        // Muted work must not be replayed as new when the person opts in.
        tx.execute(
            "UPDATE inbox_items SET resolved_at=?2,reason=NULL WHERE id=?1 AND
            EXISTS (SELECT 1 FROM inbox_policy WHERE id=?1 AND mode='off')",
            params![id, to_sql(now)],
        )
        .map_err(failed)?;
        tx.commit().map_err(failed)?;
        Ok((id, true))
    }
}

impl Store {
    /// Retain the first observation of an outage across Dispatcher restarts.
    /// Clearing the source key on recovery starts a new episode next time.
    pub(crate) fn health(&self, connected: &[&str], now: u64) -> Result<bool, String> {
        let mut db = self.lock();
        let tx = db.transaction().map_err(failed)?;
        let connected = serde_json::to_string(connected).map_err(|e| e.to_string())?;
        tx.execute(
            "DELETE FROM offline_since WHERE host_id IN (SELECT value FROM json_each(?1))",
            [&connected],
        )
        .map_err(failed)?;
        tx.execute(
            "INSERT OR IGNORE INTO offline_since SELECT host_id,?1 FROM hosts
            WHERE host_id NOT IN (SELECT value FROM json_each(?2))",
            params![to_sql(now), connected],
        )
        .map_err(failed)?;
        let mut changed=tx.execute("UPDATE inbox_items SET source_key=NULL,resolved_at=coalesce(resolved_at,?1)
            WHERE source_key IS NOT NULL AND (
               (kind='outage' AND host_id NOT IN (SELECT host_id FROM offline_since)) OR
               (kind='authentication' AND subject NOT IN (SELECT name FROM credentials WHERE expires_at<=?1)))",
            [to_sql(now)]).map_err(failed)?;
        changed += tx
            .execute(
                "INSERT OR IGNORE INTO inbox_items(id,kind,host_id,source_key,created_at)
            SELECT 'i-'||lower(hex(randomblob(16))),'outage',host_id,'offline:'||host_id,?1
            FROM offline_since WHERE since+300000<=?1",
                [to_sql(now)],
            )
            .map_err(failed)?;
        changed += tx
            .execute(
                "INSERT OR IGNORE INTO inbox_items(id,kind,subject,source_key,created_at)
            SELECT 'i-'||lower(hex(randomblob(16))),'authentication',name,'expired:'||name,?1
            FROM credentials WHERE expires_at<=?1",
                [to_sql(now)],
            )
            .map_err(failed)?;
        tx.commit().map_err(failed)?;
        Ok(changed > 0)
    }

    pub(crate) fn connector_health(
        &self,
        name: &str,
        healthy: bool,
        now: u64,
    ) -> Result<bool, String> {
        let db = self.lock();
        let sql = if healthy {
            "UPDATE inbox_items SET source_key=NULL,resolved_at=coalesce(resolved_at,?1) WHERE source_key='connector:'||?2"
        } else {
            "INSERT OR IGNORE INTO inbox_items(id,created_at,kind,subject,source_key)
                VALUES('i-'||lower(hex(randomblob(16))),?1,'connector',?2,'connector:'||?2)"
        };
        db.execute(sql, params![to_sql(now), name])
            .map(|n| n != 0)
            .map_err(failed)
    }
}

impl Store {
    pub(crate) fn wants_failures(&self, origin: &Origin<'_>) -> Result<bool, String> {
        let db = self.lock();
        if !db.query_row(
            "SELECT EXISTS(SELECT 1 FROM notification_preferences WHERE kind='failure' AND mode IN ('alerts','inbox'))",
            [],
            |r| r.get::<_,bool>(0),
        ).map_err(failed)? {
            return Ok(false);
        }
        let (bot, project) = scopes(&db, origin.host, origin.thread, Some(origin.directory))?;
        db.query_row(
            "SELECT coalesce((SELECT mode FROM notification_preferences
             WHERE kind='failure' AND mode IS NOT NULL AND scope IN (?1,?2,'global')
             ORDER BY CASE scope WHEN ?1 THEN 1 WHEN ?2 THEN 2 ELSE 3 END LIMIT 1),'off') != 'off'",
            params![bot, project],
            |r| r.get(0),
        )
        .map_err(failed)
    }
    pub(crate) fn watched_turn(&self, host: &str, thread: &str) -> Result<Option<String>, String> {
        self.lock()
            .query_row(
                "SELECT turn_id FROM watched_turns WHERE host_id=?1 AND thread_id=?2",
                params![host, thread],
                |r| r.get(0),
            )
            .optional()
            .map_err(failed)
    }

    pub(crate) fn watched_turns(&self, host: &str) -> Result<Vec<(String, String)>, String> {
        self.lock()
            .prepare("SELECT thread_id,turn_id FROM watched_turns WHERE host_id=?1")
            .map_err(failed)?
            .query_map([host], |r| Ok((r.get(0)?, r.get(1)?)))
            .map_err(failed)?
            .collect::<Result<_, _>>()
            .map_err(failed)
    }

    pub(crate) fn track_turn(
        &self,
        host: &str,
        thread: &str,
        turn: Option<&str>,
    ) -> Result<(), String> {
        let db = self.lock();
        match turn {
            Some(id) => db.execute(
                "INSERT OR REPLACE INTO watched_turns VALUES(?1,?2,?3)",
                params![host, thread, id],
            ),
            None => db.execute(
                "DELETE FROM watched_turns WHERE host_id=?1 AND thread_id=?2",
                params![host, thread],
            ),
        }
        .map(|_| ())
        .map_err(failed)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::MIGRATIONS;
    use crate::store::push::Outcome;
    use weave_host_protocol::dispatcher::NotificationKind::*;
    use weave_host_protocol::dispatcher::NotificationMode;
    use weave_host_protocol::dispatcher::NotificationMode::*;

    const START: u64 = 1_000_000;

    fn rule(
        scope: &str,
        kind: NotificationKind,
        mode: Option<NotificationMode>,
        grace_seconds: Option<u32>,
    ) -> NotificationPreference {
        NotificationPreference {
            scope: scope.into(),
            kind,
            mode,
            grace_seconds,
        }
    }

    fn origin(thread: &str) -> Origin<'_> {
        Origin {
            host: "h",
            thread,
            directory: Path::new("/work/odin/subdir"),
        }
    }

    fn seed(store: &Store) {
        store.seed_push();
        store.lock().execute_batch(
            "INSERT INTO projects(id,name,kind,created_at,updated_at) VALUES('p-1','work','directory',0,0),('p-2','odin','directory',0,0);
             INSERT INTO project_locations(project_id,host_id,path,added_at) VALUES('p-1','h','/work',0),('p-2','h','/work/odin',0);
             INSERT INTO bots(id,name,agent_id,host_id,home,policy,zone,pause_after,thread_id,new_thread_considered,created_at,updated_at)
              VALUES('b-1','odin','fake','h','/work/odin','{}','UTC',0,'one',0,0,0);
             INSERT INTO bot_threads VALUES('b-1','old',NULL,0,1);
             INSERT INTO push_registrations VALUES ('d','weave','sandbox','00','gen',0,0);"
        ).expect("seed");
    }

    #[test]
    fn each_field_inherits_and_pending_jobs_follow_edits() -> Result<(), String> {
        let dir = tempfile::tempdir().expect("temp");
        let db = Store::open(&dir.path().join("db"))?;
        seed(&db);
        assert!(
            db.set_preference(&rule("missing", Review, Some(Off), None), START)
                .is_err()
        );
        assert!(
            db.set_preference(&rule("global", Review, None, Some(1801)), START)
                .is_err()
        );
        db.set_preference(&rule("global", Review, Some(Off), Some(90)), START)?;
        db.set_preference(&rule("p-1", Review, Some(Off), None), START)?;
        db.set_preference(&rule("p-2", Review, Some(Inbox), Some(15)), START)?;
        let (id, _) =
            db.thread_notice(origin("one"), Review, "pr", Some("only in detail"), START)?;
        assert_eq!(db.notices()?[0].alert_at, None);
        assert!(db.claim_pushes(START + 15_000, 10)?.is_empty());
        let bot = rule("b-1", Review, Some(Alerts), None);
        db.set_preference(&bot, START)?;
        assert!(db.preferences()?.contains(&bot));
        assert_eq!(db.notices()?[0].alert_at, Some(START + 15_000));
        assert!(db.claim_pushes(START + 14_999, 10)?.is_empty());
        let lease = db.claim_pushes(START + 15_000, 10)?.remove(0);
        assert_eq!(lease.item, id);
        db.set_preference(&rule("b-1", Review, Some(Off), None), START + 15_000)?;
        assert!(db.notices()?.is_empty());
        assert!(db.begin_push(&lease, true, START + 15_000)?.is_none());
        db.set_preference(&rule("b-1", Review, None, Some(20)), START + 15_001)?;
        assert_eq!(db.notices()?[0].alert_at, None);
        db.set_preference(&rule("p-2", Review, Some(Alerts), None), START + 15_002)?;
        assert_eq!(db.notices()?[0].alert_at, Some(START + 20_000));
        let job = db.claim_pushes(START + 20_000, 10)?.remove(0);
        let target = db
            .begin_push(&job, true, START + 20_000)?
            .expect("permitted");
        db.finish_push(&job, &target, START + 20_001, Outcome::Accepted)?;
        db.set_preference(&rule("b-1", Review, None, None), START + 20_002)?;
        assert_eq!(db.notices()?[0].alert_at, Some(START + 90_000));
        assert!(db.claim_pushes(START + 90_000, 10)?.is_empty());
        Ok(())
    }

    #[test]
    fn muting_a_decision_keeps_its_identity_and_host_lifetime() -> Result<(), String> {
        use weave_host_protocol::pending::PendingSummary;
        use weave_host_protocol::pending::QuestionKind;
        let dir = tempfile::tempdir().expect("temp");
        let db = Store::open(&dir.path().join("db"))?;
        seed(&db);
        let question = PendingSummary {
            thread_id: "one".into(),
            pending_id: "q".into(),
            kind: QuestionKind::Elicitation,
            created_at: START,
            expires_at: Some(START + 60_000),
        };
        db.inbox_snapshot("h", std::slice::from_ref(&question), START)?;
        let item = db.inbox()?.remove(0);
        assert_eq!(item.alert_at, Some(START + 30_000));
        db.set_preference(&rule("b-1", Question, Some(Off), None), START)?;
        assert!(db.inbox()?.is_empty());
        assert!(db.claim_pushes(START + 30_000, 10)?.is_empty());
        assert!(!db.dismiss(&item.id, START)?);
        db.set_preference(&rule("b-1", Question, Some(Inbox), None), START)?;
        assert_eq!(db.inbox()?[0].id, item.id);
        assert_eq!(db.inbox()?[0].alert_at, None);
        db.inbox_snapshot("h", &[], START + 40_000)?;
        assert!(db.inbox()?.is_empty());
        Ok(())
    }

    #[test]
    fn retries_and_limits_survive_restart_and_thread_rotation() -> Result<(), String> {
        let dir = tempfile::tempdir().expect("temp");
        let path = dir.path().join("db");
        let db = Store::open(&path)?;
        seed(&db);
        let (id, created) = db.thread_notice(origin("old"), Review, "k", Some("private"), START)?;
        assert!(created);
        assert_eq!(db.notices()?[0].reason, None);
        assert_eq!(
            db.notice(&id)?.expect("private detail").reason.as_deref(),
            Some("private")
        );
        assert!(db.dismiss(&id, START + 1)?);
        assert_eq!(db.notice(&id)?.expect("closed").reason, None);
        drop(db);
        let db = Store::open(&path)?;
        for key in ["two", "three"] {
            db.thread_notice(origin("one"), Review, key, None, START + 2)?;
        }
        assert!(
            db.thread_notice(origin("one"), Review, "four", None, START + 3)
                .is_err()
        );
        assert_eq!(
            db.thread_notice(origin("old"), Review, "k", None, START + 3)?,
            (id, false)
        );
        for key in ["one", "two", "three"] {
            db.thread_notice(origin("other"), Review, key, None, START + 4)?;
        }
        assert!(
            db.thread_notice(origin("other"), Review, "four", None, START + 5)
                .is_err()
        );
        db.thread_notice(origin("one"), Review, "four", None, START + 600_000)?;
        db.inbox_snapshot("h", &[], START + 600_000)?;
        assert_eq!(db.notices()?.len(), 6);
        Ok(())
    }

    #[test]
    fn incidents_are_opt_in_and_stay_dismissed_until_recovery() -> Result<(), String> {
        let dir = tempfile::tempdir().expect("temp");
        let path = dir.path().join("db");
        let db = Store::open(&path)?;
        seed(&db);
        db.lock()
            .execute_batch(
                "INSERT INTO credentials(name,kind,nonce,sealed,created_at,updated_at,expires_at)
              VALUES('git','token',X'00',X'00',0,0,1000000);",
            )
            .expect("expired");
        db.health(&[], START)?;
        db.connector_health("sync", false, START)?;
        assert!(db.notices()?.is_empty());
        assert!(db.claim_pushes(START + 30_000, 10)?.is_empty());
        for kind in [Connector, Outage, Authentication] {
            db.set_preference(&rule("global", kind, Some(Alerts), None), START)?;
        }
        assert!(!db.health(&[], START + 299_999)?);
        assert_eq!(db.notices()?.len(), 2);
        drop(db);
        let db = Store::open(&path)?;
        assert!(db.health(&[], START + 300_000)?);
        let notices = db.notices()?;
        assert_eq!(notices.len(), 3);
        assert_eq!(notices[0].kind, Outage);
        let jobs = db.claim_pushes(START + 330_000, 10)?;
        assert_eq!(jobs.len(), 3);
        assert!(jobs.iter().all(|job| job.host.is_none()));
        for n in &notices {
            db.dismiss(&n.id, START + 330_001)?;
        }
        assert!(!db.health(&[], START + 400_000)?);
        assert!(!db.connector_health("sync", false, START + 400_000)?);
        assert!(db.notices()?.is_empty());
        db.lock()
            .execute("UPDATE credentials SET expires_at=NULL", [])
            .expect("renewed");
        db.health(&["h"], START + 400_001)?;
        db.connector_health("sync", true, START + 400_001)?;
        db.connector_health("sync", false, START + 400_002)?;
        db.health(&[], START + 400_002)?;
        db.health(&[], START + 700_002)?;
        assert_eq!(db.notices()?.len(), 2);
        assert!(
            db.notices()?
                .iter()
                .all(|n| notices.iter().all(|old| old.id != n.id))
        );
        db.health(&["h"], START + 700_003)?;
        db.connector_health("sync", true, START + 700_003)?;
        assert!(db.notices()?.is_empty());
        Ok(())
    }

    #[test]
    fn migration_keeps_opaque_ids_and_accepted_deliveries() -> Result<(), String> {
        let dir = tempfile::tempdir().expect("temp");
        let path = dir.path().join("db");
        let db = Connection::open(&path).expect("db");
        for migration in &MIGRATIONS[..21] {
            db.execute_batch(migration).expect("prior version");
        }
        db.execute_batch(r#"
          PRAGMA user_version=21;
          INSERT INTO devices(id, name, public_key, paired_at) VALUES ('d', 'phone', '{}', 0);
          INSERT INTO hosts(host_id, name, url, device_id, paired_at) VALUES ('h', 'studio', '', 'local', 0);
          INSERT INTO push_registrations VALUES ('d','weave','sandbox','00','gen',0,0);
          INSERT INTO inbox_items VALUES('i-old','h','p','{"threadId":"t","pendingId":"p","kind":"permission","createdAt":1}',1,NULL,NULL,NULL);
          UPDATE push_deliveries SET accepted_at=30001, finished=1;
        "#).expect("old item");
        drop(db);
        let db = Store::open(&path)?;
        assert_eq!(db.inbox()?[0].id, "i-old");
        db.set_preference(&rule("global", Permission, Some(Alerts), Some(1)), START)?;
        assert!(db.claim_pushes(START, 10)?.is_empty());
        assert_eq!(
            db.lock()
                .query_row(
                    "SELECT accepted_at FROM push_deliveries WHERE item='i-old'",
                    [],
                    |row| row.get::<_, i64>(0)
                )
                .expect("accepted"),
            30001
        );
        Ok(())
    }
}
