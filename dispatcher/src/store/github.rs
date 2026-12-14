//! Credentials and a resumable per-connection cursor. Never send these keys to Hosts.
use rusqlite::OptionalExtension as _;
use rusqlite::params;
use weave_host_protocol::ingress::Source;

use super::Store;
use super::failed;
use super::from_sql;
use super::json;
use super::push::SealedProvider;
use super::random_id;
use super::to_sql;
use crate::github::Cursor;

pub(crate) struct Access {
    pub name: String,
    pub generation: String,
    pub repository: String,
    pub repository_id: u64,
    pub branch: String,
    pub read: SealedProvider,
    pub write: Option<(SealedProvider, String)>,
    pub cursor: Cursor,
    pub failures: u32,
    pub next_poll: u64,
}

pub(crate) enum Claim {
    Done,
    Busy,
    Owner(String),
}

impl Store {
    pub(crate) fn authorize(&self, a: &Access) -> Result<(), String> {
        let source = serde_json::to_string(&Source::Github {
            repository: a.repository.clone(),
            repository_id: a.repository_id,
        })
        .map_err(|e| e.to_string())?;
        let write = a.write.as_ref();
        let n=self.lock().execute(
            "INSERT INTO github_access(connection,generation,branch,read_nonce,read_key,write_nonce,write_key,label)
             SELECT ?1,?2,?3,?4,?5,?6,?7,?8 WHERE EXISTS(SELECT 1 FROM connections WHERE name=?1 AND source=?9)
             ON CONFLICT(connection) DO UPDATE SET generation=excluded.generation,
             branch=excluded.branch,read_nonce=excluded.read_nonce,read_key=excluded.read_key,
             write_nonce=excluded.write_nonce,write_key=excluded.write_key,label=excluded.label,
             cursor=CASE WHEN branch=excluded.branch THEN cursor ELSE '{}' END,
             health='pending',failures=0,next_poll=0,last_poll=NULL",
            params![a.name,a.generation,a.branch,a.read.nonce,a.read.sealed,write.map(|w|&w.0.nonce),
                write.map(|w|&w.0.sealed),write.map(|w|&w.1),source]).map_err(failed)?;
        if n == 0 {
            return Err("Connection changed.".into());
        }
        Ok(())
    }

    pub(crate) fn revoke_github(&self, name: &str) -> Result<(), String> {
        self.lock()
            .execute("DELETE FROM github_access WHERE connection=?1", [name])
            .map_err(failed)?;
        Ok(())
    }

    pub(crate) fn due_github(&self, now: u64) -> Result<Vec<String>, String> {
        let db = self.lock();
        let mut query = db
            .prepare(
                "SELECT connection FROM github_access WHERE next_poll<=?1
             ORDER BY next_poll,connection LIMIT 16",
            )
            .map_err(failed)?;
        query
            .query_map([to_sql(now)], |r| r.get(0))
            .map_err(failed)?
            .collect::<Result<_, _>>()
            .map_err(failed)
    }

    pub(crate) fn github(&self, name: &str) -> Result<Access, String> {
        self.lock().query_row(
            "SELECT a.generation,c.source,a.branch,a.read_nonce,a.read_key,a.write_nonce,a.write_key,
                    a.label,a.cursor,a.failures,a.next_poll
             FROM github_access a JOIN connections c ON c.name=a.connection WHERE c.name=?1",
            [name],|r|{
                let Source::Github{repository,repository_id}=json(1,&r.get::<_,String>(1)?)?
                    else{return Err(rusqlite::Error::InvalidQuery);};
                let write=match r.get::<_,Option<String>>(7)?{
                    Some(label)=>Some((SealedProvider{nonce:r.get(5)?,sealed:r.get(6)?},label)),
                    None=>None,
                };
                Ok(Access{name:name.to_owned(),generation:r.get(0)?,repository,repository_id,branch:r.get(2)?,
                    read:SealedProvider{nonce:r.get(3)?,sealed:r.get(4)?},write,
                    cursor:json(8,&r.get::<_,String>(8)?)?,failures:r.get(9)?,next_poll:from_sql(r.get(10)?)})
            }).map_err(|_|"This connection has no GitHub read grant.".to_string())
    }

    pub(crate) fn grant_current(&self, generation: &str) -> bool {
        self.lock()
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM github_access WHERE generation=?1)",
                [generation],
                |r| r.get(0),
            )
            .unwrap_or(false)
    }

    /// Advance only after every matching rule committed its receipt. Failures
    /// retry the same page. The receipt table handles overlap on a lost ack.
    pub(crate) fn checkpoint(
        &self,
        a: &Access,
        health: &str,
        now: u64,
        next: u64,
    ) -> Result<bool, String> {
        let success = health == "ready";
        let cursor = serde_json::to_string(&a.cursor).map_err(|e| e.to_string())?;
        self.lock()
            .execute(
                "UPDATE github_access SET health=?2,next_poll=?3,
                failures=CASE WHEN ?4 THEN 0 ELSE failures+1 END,
                last_poll=CASE WHEN ?4 THEN ?5 ELSE last_poll END,
                cursor=CASE WHEN ?4 THEN ?6 ELSE cursor END WHERE generation=?1
                  AND (health!='rateLimited' OR next_poll<=?5 OR (?2='rateLimited' AND next_poll<?3))",
                params![
                    a.generation,
                    health,
                    to_sql(next),
                    success,
                    to_sql(now),
                    cursor
                ],
            )
            .map(|count| count == 1)
            .map_err(failed)
    }

    pub(crate) fn seen_event(&self, rule: &str, identity: &str) -> Result<bool, String> {
        self.lock()
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM receipts WHERE rule=?1 AND identity=?2)",
                params![rule, identity],
                |r| r.get(0),
            )
            .map_err(failed)
    }

    pub(crate) fn github_rules(&self, name: &str) -> Result<Vec<String>, String> {
        let db = self.lock();
        let mut query = db
            .prepare(
                "SELECT name FROM rules WHERE connection=?1
             AND json_extract(spec,'$.event')='check_run.failed'",
            )
            .map_err(failed)?;
        query
            .query_map([name], |r| r.get(0))
            .map_err(failed)?
            .collect::<Result<_, _>>()
            .map_err(failed)
    }

    pub(crate) fn claim_label(&self, effect: &str, now: u64) -> Result<Claim, String> {
        let lease = random_id();
        let db = self.lock();
        let changed=db.execute(
            "INSERT INTO github_labels(effect,lease,until_ms,state) VALUES (?1,?2,?3,'sending')
             ON CONFLICT(effect) DO UPDATE SET lease=excluded.lease,until_ms=excluded.until_ms,state='sending'
             WHERE state!='done' AND until_ms<=?4",
            params![effect,lease,to_sql(now.saturating_add(120_000)),to_sql(now)]).map_err(failed)?;
        if changed == 1 {
            return Ok(Claim::Owner(lease));
        }
        let done = db
            .query_row(
                "SELECT state='done' FROM github_labels WHERE effect=?1",
                [effect],
                |r| r.get::<_, bool>(0),
            )
            .optional()
            .map_err(failed)?;
        Ok(if done == Some(true) {
            Claim::Done
        } else {
            Claim::Busy
        })
    }

    pub(crate) fn finish_label(&self, effect: &str, lease: &str, done: bool) -> Result<(), String> {
        self.lock()
            .execute(
                "UPDATE github_labels SET state=?3,until_ms=0 WHERE effect=?1 AND lease=?2",
                params![effect, lease, if done { "done" } else { "uncertain" }],
            )
            .map_err(failed)?;
        Ok(())
    }
}
