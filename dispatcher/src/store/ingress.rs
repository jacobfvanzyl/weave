//! The transaction boundary shared by direct deliveries, Edge receipts and reconciliation.
use rusqlite::Connection;
use rusqlite::OptionalExtension as _;
use rusqlite::Row;
use rusqlite::params;
use weave_host_protocol::ingress::ConnectionStatus;
use weave_host_protocol::ingress::Receipt;
use weave_host_protocol::ingress::Report;
use weave_host_protocol::ingress::Rule;
use weave_host_protocol::ingress::RuleStatus;
use weave_host_protocol::ingress::Source;
use weave_host_protocol::ingress::Target;

use super::Store;
use super::failed;
use super::from_sql;
use super::insert_delivery;
use super::json;
use super::push::SealedProvider;
use super::random_id;
use super::to_sql;
use crate::ingress::Admission;
use crate::ingress::Event;
use crate::ingress::Reject;

pub(crate) struct Hook {
    pub rule: Rule,
    pub route: String,
    pub source: Source,
    pub key: SealedProvider,
    pub host: Option<String>,
    pub paused: bool,
    pub created: u64,
}

const HOOK: &str = "SELECT r.spec,r.route,c.source,r.nonce,r.sealed,r.host_id,r.paused,r.created_at
    FROM rules r JOIN connections c ON c.name=r.connection";
fn hook(row: &Row<'_>) -> rusqlite::Result<Hook> {
    Ok(Hook {
        rule: json(0, &row.get::<_, String>(0)?)?,
        route: row.get(1)?,
        source: json(2, &row.get::<_, String>(2)?)?,
        key: SealedProvider {
            nonce: row.get(3)?,
            sealed: row.get(4)?,
        },
        host: row.get(5)?,
        paused: row.get(6)?,
        created: from_sql(row.get(7)?),
    })
}

impl Store {
    pub(crate) fn add_connection(
        &self,
        name: &str,
        source: &Source,
        now: u64,
    ) -> Result<(), String> {
        let source = serde_json::to_string(source).map_err(|e| e.to_string())?;
        self.lock()
            .execute(
                "INSERT INTO connections(name,source,created_at) VALUES(?1,?2,?3)",
                params![name, source, to_sql(now)],
            )
            .map_err(|_| "Could not create connection. Choose a unique name.".to_owned())?;
        Ok(())
    }

    pub(crate) fn source(&self, name: &str) -> Result<Source, String> {
        self.lock()
            .query_row(
                "SELECT source FROM connections WHERE name=?1",
                [name],
                |r| json(0, &r.get::<_, String>(0)?),
            )
            .map_err(|_| "Unknown connection.".into())
    }

    pub(crate) fn save_hook(
        &self,
        h: &Hook,
        fingerprint: &[u8],
        replace: Option<&str>,
    ) -> Result<(), String> {
        let db = self.lock();
        let bot = match &h.rule.destination {
            Target::Bot { bot } => Some(bot),
            _ => None,
        };
        let spec = serde_json::to_string(&h.rule).map_err(|e| e.to_string())?;
        let count = if let Some(previous) = replace {
            db.execute("UPDATE rules SET route=?1,nonce=?2,sealed=?3,fingerprint=?4 WHERE route=?5",
                params![h.route,h.key.nonce,h.key.sealed,fingerprint,previous])
        }else{
            db.execute("INSERT INTO rules(name,connection,route,spec,host_id,bot_id,nonce,sealed,fingerprint,created_at)
              SELECT ?1,?2,?3,?4,?5,?6,?7,?8,?9,?10 WHERE EXISTS(SELECT 1 FROM connections WHERE name=?2 AND source=?11)",
                params![h.rule.name,h.rule.connection,h.route,spec,h.host,bot,h.key.nonce,h.key.sealed,fingerprint,to_sql(h.created),
                    serde_json::to_string(&h.source).map_err(|e|e.to_string())?])
        }.map_err(|_|"Choose a unique rule name and a different secret for every webhook.".to_owned())?;
        if count == 0 {
            return Err("Connection changed. Reload the rules.".into());
        }
        Ok(())
    }

    pub(crate) fn hook(&self, by: &str, route: bool) -> Result<Option<Hook>, String> {
        let clause = if route { "r.route" } else { "r.name" };
        self.lock()
            .query_row(&format!("{HOOK} WHERE {clause}=?1"), [by], hook)
            .optional()
            .map_err(failed)
    }

    pub(crate) fn change_hook(&self, name: &str, paused: Option<bool>) -> Result<(), String> {
        let db = self.lock();
        let changed = match paused {
            Some(on) => db.execute(
                "UPDATE rules SET paused=?2 WHERE name=?1",
                params![name, on],
            ),
            None => db.execute("DELETE FROM rules WHERE name=?1", [name]),
        }
        .map_err(failed)?;
        if changed == 0 {
            return Err("Unknown rule.".into());
        }
        Ok(())
    }

    pub(crate) fn remove_connection(&self, name: &str) -> Result<(), String> {
        let changed = self
            .lock()
            .execute("DELETE FROM connections WHERE name=?1", [name])
            .map_err(|_| "Remove the connection’s rules first.".to_owned())?;
        if changed == 0 {
            return Err("Unknown connection.".into());
        }
        Ok(())
    }

    pub(crate) fn hooks_report(&self, base: &str, unlocked: bool) -> Result<Report, String> {
        let db = self.lock();
        let edge = super::edge::status(&db)?;
        let rules = db
            .prepare(&format!("{HOOK} ORDER BY r.name"))
            .map_err(failed)?
            .query_map([], |r| {
                let h = hook(r)?;
                Ok(RuleStatus {
                    public_url: match &edge {
                        Some(e) => db
                            .query_row(
                                "SELECT route FROM edge_routes WHERE rule=?1",
                                [&h.rule.name],
                                |row| {
                                    Ok(format!("{}/hooks/{}", e.origin, row.get::<_, String>(0)?))
                                },
                            )
                            .optional()?,
                        None => None,
                    },
                    rule: h.rule,
                    path: format!("{base}/hooks/{}", h.route),
                    paused: h.paused,
                })
            })
            .map_err(failed)?
            .collect::<Result<Vec<_>, _>>()
            .map_err(failed)?;
        let connections = db
            .prepare(
                "SELECT c.name,c.source,count(i.id) FILTER(WHERE i.state IN ('queued','sending')),
                    coalesce(sum(max(i.attempts-1,0)),0)+coalesce(a.failures,0),count(i.id) FILTER(WHERE i.state='expired'),
                    count(i.id) FILTER(WHERE i.state='failed'),count(i.id) FILTER(WHERE i.state='uncertain'),
                    count(distinct r.name),count(distinct r.name) FILTER(WHERE r.paused=1),
                    a.branch,a.label,a.last_poll,CASE WHEN a.failures>0 THEN a.next_poll END,coalesce(a.health,'ready')
             FROM connections c LEFT JOIN github_access a ON c.name=a.connection LEFT JOIN rules r ON c.name=r.connection
             LEFT JOIN receipts i ON i.rule=r.name GROUP BY c.name ORDER BY c.name",
            )
            .map_err(failed)?
            .query_map([], |r| {
                Ok(ConnectionStatus {
                    name: r.get(0)?,
                    source: json(1, &r.get::<_, String>(1)?)?,
                    health: if unlocked { r.get(13)? } else { "locked".into() },
                    backlog: r.get(2)?,
                    retries: r.get(3)?,
                    expired: r.get(4)?,
                    failed:r.get(5)?,uncertain:r.get(6)?,rules:r.get(7)?,paused:r.get(8)?,
                    branch:r.get(9)?,label:r.get(10)?,
                    last_poll:r.get::<_,Option<i64>>(11)?.map(from_sql),
                    retry_at:r.get::<_,Option<i64>>(12)?.map(from_sql),
                })
            })
            .map_err(failed)?
            .collect::<Result<Vec<_>, _>>()
            .map_err(failed)?;
        let receipts = db
            .prepare(
                "SELECT id,rule,state,received_at,expires_at,attempts FROM receipts
             ORDER BY received_at DESC,rowid DESC LIMIT 100",
            )
            .map_err(failed)?
            .query_map([], |r| {
                Ok(Receipt {
                    id: r.get(0)?,
                    rule: r.get(1)?,
                    state: r.get(2)?,
                    received_at: from_sql(r.get(3)?),
                    expires_at: from_sql(r.get(4)?),
                    attempts: r.get(5)?,
                })
            })
            .map_err(failed)?
            .collect::<Result<Vec<_>, _>>()
            .map_err(failed)?;
        Ok(Report {
            edge,
            connections,
            rules,
            receipts,
            preview: None,
        })
    }

    pub(crate) fn caller_event(
        &self,
        host: &str,
        thread: &str,
        turn: &str,
        id: &str,
    ) -> Result<(String, Event), String> {
        self.lock().query_row("SELECT i.rule,i.event FROM receipts i JOIN rules r ON r.name=i.rule
            WHERE r.paused=0 AND r.host_id=?1 AND i.thread_id=?2 AND i.turn_id=?3 AND i.id=?4 AND i.state='delivered'",
            params![host,thread,turn,id],|r|Ok((r.get(0)?,json(1,&r.get::<_,String>(1)?)?)))
            .map_err(|_|"No active webhook delivery for this turn.".into())
    }

    pub(crate) fn replay_event(&self, id: &str) -> Result<(String, Event), String> {
        self.lock().query_row("SELECT rule,event FROM receipts WHERE id=?1 AND event IS NOT NULL AND state IN ('delivered','failed','inbox','paused','expired','superseded')",
            [id],|r|Ok((r.get(0)?,json(1,&r.get::<_,String>(1)?)?)))
            .map_err(|_|"Choose a retained receipt with a known outcome.".into())
    }

    pub(crate) fn admit(
        &self,
        h: &Hook,
        external: &str,
        event: &Event,
        now: u64,
        via: Admission<'_>,
    ) -> Result<String, Reject> {
        let mut db = self.lock();
        let tx = db.transaction()?;
        let manual = matches!(via, Admission::Rerun);
        let generation = match via {
            Admission::Poll(generation) => Some(generation),
            Admission::Edge { route, version, .. } => {
                let published: bool = tx.query_row(
                    "SELECT EXISTS(SELECT 1 FROM edge_routes
                     WHERE rule=?1 AND route=?2 AND version=?3)",
                    params![h.rule.name, route, version],
                    |r| r.get(0),
                )?;
                if !published {
                    return Err(Reject::Unknown);
                }
                None
            }
            Admission::Signed | Admission::Rerun => None,
        };
        let current=tx.query_row(
            "SELECT paused FROM rules WHERE route=?1 AND (?2 IS NULL OR EXISTS(
               SELECT 1 FROM github_access a WHERE a.connection=rules.connection AND a.generation=?2))",
            params![h.route,generation], |r|r.get::<_,bool>(0)
        ).optional()?.ok_or(Reject::Unknown)?;
        let received = match via {
            Admission::Edge { received, .. } => received,
            _ => now,
        };
        let rule = &h.rule;
        let id = format!("e-{}", random_id());
        let identity = if manual { id.as_str() } else { &event.id };
        if let Some((prior, key)) = tx.query_row("SELECT id,identity FROM receipts WHERE rule=?1 AND (external_id=?2 OR identity=?3) ORDER BY external_id=?2 DESC LIMIT 1",
            params![rule.name,external,identity],|r|Ok((r.get(0)?,r.get::<_,String>(1)?))).optional()?{
            return if key == identity {
                Ok(prior)
            } else {
                Err(Reject::Conflict)
            };
        }
        let (queued, count): (u32, u32) = tx.query_row("SELECT count(*) FILTER(WHERE state IN ('queued','sending')),count(*) FROM receipts WHERE rule=?1",
            [&rule.name],|r|Ok((r.get(0)?,r.get(1)?)))?;
        if count >= 10_000 {
            return Err(Reject::Full);
        }
        let deadline = if manual { now } else { event.occurred.min(now) }
            .saturating_add(u64::from(rule.max_age_seconds) * 1000);
        let matching = event.kind == rule.event;
        let mut state = if current {
            "paused"
        } else if deadline <= now {
            "expired"
        } else if !matching {
            "filtered"
        } else {
            "queued"
        };
        // A newer success can retire an earlier queued failure too. Never
        // cancel an attempted delivery: the Host may already have accepted it.
        let supersedes = !manual
            && !current
            && deadline > now
            && rule.coalesce
            && (matching
                || (matches!(h.source, Source::Github { .. })
                    && rule.event == "check_run.failed"
                    && event.kind == "check_run.completed"));
        // A filtered script, paused receipt or explicit rerun never participates
        // in provider ordering, even when the sender reuses a subject.
        let subject = if supersedes {
            event.subject.as_str()
        } else {
            ""
        };
        if supersedes {
            let newer: bool = tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM receipts WHERE rule=?1 AND subject=?2 AND version>?3)",
                params![rule.name, event.subject, to_sql(event.version)],
                |r| r.get(0),
            )?;
            if newer && matching {
                state = "superseded";
            }
            tx.execute("UPDATE receipts SET state='superseded' WHERE rule=?1 AND subject=?2 AND version<?3 AND state='queued' AND attempts=0",
                params![rule.name,event.subject,to_sql(event.version)])?;
        }
        let mut item = None;
        let mut delivery = None;
        if state == "queued" {
            if queued >= 100 && (!rule.coalesce || backlog(&tx, &rule.name)? >= 100) {
                return Err(Reject::Full);
            }
            if !matches!(rule.destination, Target::Inbox) {
                let host = h.host.as_deref().unwrap_or_default();
                let work = crate::ingress::work(rule, event, &id)?;
                delivery = Some(insert_delivery(&tx, host, work)?.id);
            } else {
                let key = format!("i-{}", random_id());
                tx.execute(
                    "INSERT INTO inbox_items(id,kind,subject,reason,created_at,source_key)
                    VALUES(?1,'review',?2,?3,?4,?5)",
                    params![
                        key,
                        rule.name,
                        crate::ingress::review(rule, event),
                        to_sql(now),
                        format!("event:{id}")
                    ],
                )?;
                item = Some(key);
                state = "inbox";
            }
        }
        let saved = if matching {
            Some(serde_json::to_string(event).map_err(|_| Reject::Invalid)?)
        } else {
            None
        };
        tx.execute("INSERT INTO receipts(id,rule,identity,external_id,event,subject,version,received_at,expires_at,state,delivery,item)
            VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12)",
            params![id,rule.name,identity,external,saved,subject,to_sql(event.version),to_sql(received),to_sql(deadline),state,delivery,item])?;
        tx.commit()?;
        Ok(id)
    }

    pub(crate) fn expire_hooks(&self, now: u64) -> Result<(), String> {
        let db = self.lock();
        db.execute(
            "UPDATE receipts SET state=CASE WHEN attempts>0 THEN 'uncertain' ELSE 'expired' END
            WHERE state IN ('queued','sending') AND expires_at<=?1",
            [to_sql(now)],
        )
        .map_err(failed)?;
        db.execute("DELETE FROM receipts WHERE received_at<?1 AND state NOT IN ('queued','sending','uncertain')",
            [to_sql(now.saturating_sub(14*86_400_000))]).map_err(failed)?;
        Ok(())
    }

    /// Fence against stale snapshots of pending work just before network I/O.
    pub(crate) fn begin_delivery(&self, id: &str, now: u64) -> Result<bool, String> {
        let db = self.lock();
        let hook: Option<(bool, bool)> = db.query_row("SELECT d.state='pending',i.id IS NOT NULL FROM deliveries d LEFT JOIN receipts i ON i.delivery=d.id WHERE d.id=?1",
            [id],|r|Ok((r.get(0)?,r.get(1)?))).optional().map_err(failed)?;
        match hook {
            Some((true, true)) => db
                .execute(
                    "UPDATE receipts SET state='sending',attempts=attempts+1
                 WHERE delivery=?1 AND state IN ('queued','sending') AND expires_at>?2
                 AND rule IN (SELECT name FROM rules WHERE paused=0)",
                    params![id, to_sql(now)],
                )
                .map(|n| n == 1)
                .map_err(failed),
            Some((true, false)) => Ok(true),
            _ => Ok(false),
        }
    }
}

fn backlog(db: &Connection, rule: &str) -> Result<u32, rusqlite::Error> {
    db.query_row(
        "SELECT count(*) FROM receipts WHERE rule=?1 AND state IN ('queued','sending')",
        [rule],
        |r| r.get(0),
    )
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use super::*;

    fn fixture(coalesce: bool) -> (tempfile::TempDir, Store, Hook) {
        let dir = tempfile::tempdir().unwrap();
        let db = Store::open(&dir.path().join("store.db")).unwrap();
        db.put_host(&super::super::tests::host("h")).unwrap();
        let h = Hook {
            rule: Rule {
                name: "review".into(),
                connection: "test".into(),
                event: "check_run.failed".into(),
                destination: Target::Thread {
                    host: "h".into(),
                    thread: "s-1".into(),
                },
                prompt: "Inspect".into(),
                max_age_seconds: 60,
                coalesce,
            },
            host: Some("h".into()),
            route: "hook".into(),
            source: Source::Github {
                repository: "test/repo".into(),
                repository_id: 1,
            },
            key: SealedProvider {
                nonce: vec![],
                sealed: vec![],
            },
            paused: false,
            created: 1,
        };
        db.add_connection("test", &h.source, 1).unwrap();
        db.save_hook(&h, b"unique", None).unwrap();
        (dir, db, h)
    }

    fn event(version: u64) -> Event {
        Event {
            id: version.to_string(),
            version,
            occurred: version,
            kind: "check_run.failed".into(),
            subject: "test".into(),
            data: serde_json::Value::Null,
        }
    }

    #[test]
    fn reorder_pause_expiry_and_supersession_fence_cached_work() {
        for enabled in [false, true] {
            let (_dir, db, h) = fixture(enabled);
            db.admit(&h, "a", &event(1), 10, Admission::Signed).unwrap();
            let cached = db.pending("h").unwrap().remove(0);
            db.admit(&h, "b", &event(3), 10, Admission::Signed).unwrap();
            db.admit(&h, "c", &event(2), 10, Admission::Signed).unwrap();
            assert_eq!(db.pending("h").unwrap().len(), if enabled { 1 } else { 3 });
            db.change_hook("review", Some(true)).unwrap();
            assert!(!db.begin_delivery(&cached.id, 10).unwrap());
            db.change_hook("review", Some(false)).unwrap();
            assert_eq!(db.begin_delivery(&cached.id, 10).unwrap(), !enabled);
            let sent = db.pending("h").unwrap().pop().unwrap();
            assert!(db.begin_delivery(&sent.id, 10).unwrap());
            db.admit(&h, "d", &event(4), 10, Admission::Signed).unwrap();
            let mut success = event(5);
            success.kind = "check_run.completed".into();
            db.admit(&h, "e", &success, 10, Admission::Signed).unwrap();
            assert_eq!(db.pending("h").unwrap().len(), if enabled { 1 } else { 4 });
            db.expire_hooks(70_000).unwrap();
            assert!(!db.begin_delivery(&sent.id, 70_000).unwrap());
            assert!(db.pending("h").unwrap().is_empty());
            let report = db.hooks_report("", true).unwrap();
            assert!(report.receipts.iter().any(|r| r.state == "uncertain"));
            assert!(!report.receipts.iter().any(|r| r.state == "sending"));
        }
    }

    #[test]
    fn a_receipt_belongs_only_to_the_exact_delivered_turn() {
        let (_dir, db, h) = fixture(false);
        let receipt = db.admit(&h, "a", &event(1), 1, Admission::Signed).unwrap();
        let delivery = db.pending("h").unwrap().remove(0);
        assert!(db.begin_delivery(&delivery.id, 2).unwrap());
        assert!(db.caller_event("h", "s-1", "t", &receipt).is_err());
        db.delivered(&delivery.id, &serde_json::json!({"queuedId":"t"}))
            .unwrap();
        assert_eq!(
            db.caller_event("h", "s-1", "t", &receipt).unwrap().0,
            "review"
        );
        for (host, thread, turn) in [
            ("other", "s-1", "t"),
            ("h", "s-2", "t"),
            ("h", "s-1", "later"),
        ] {
            assert!(db.caller_event(host, thread, turn, &receipt).is_err());
        }
        db.change_hook("review", Some(true)).unwrap();
        assert!(db.caller_event("h", "s-1", "t", &receipt).is_err());
    }

    #[test]
    fn bounded_admission_does_not_consume_a_refused_id() {
        let (_dir, db, h) = fixture(false);
        for i in 1..=100 {
            db.admit(&h, &format!("k{i}"), &event(i), 500, Admission::Signed)
                .unwrap();
        }
        assert_eq!(
            db.admit(&h, "last", &event(101), 500, Admission::Signed),
            Err(Reject::Full)
        );
        let first = db.pending("h").unwrap().remove(0);
        db.failed(&first.id, "refused").unwrap();
        db.admit(&h, "last", &event(101), 500, Admission::Signed)
            .unwrap();
        db.change_hook("review", None).unwrap();
        assert!(db.pending("h").unwrap().is_empty());
    }
}
