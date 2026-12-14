//! The desired public routes and the last snapshot acknowledged by the Edge.
use rusqlite::Connection;
use rusqlite::OptionalExtension as _;
use rusqlite::params;
use serde::Serialize;
use weave_host_protocol::ingress::EdgeStats;
use weave_host_protocol::ingress::EdgeStatus;

use super::Store;
use super::failed;
use super::from_sql;
use super::json;
use super::push::SealedProvider;
use super::random_id;
use super::to_sql;

pub(crate) struct Enrollment {
    pub origin: String,
    pub sealed: SealedProvider,
}

#[derive(Serialize)]
pub(crate) struct Route {
    route: String,
    version: String,
}

pub(crate) fn status(db: &Connection) -> Result<Option<EdgeStatus>, String> {
    db.query_row(
        "SELECT origin,revoking,confirmed IS revision,last_sync,stats,
                (SELECT count(*) FROM edge_routes) FROM edge",
        [],
        |r| {
            let revoking: bool = r.get(1)?;
            let stats: Option<String> = r.get(4)?;
            Ok(EdgeStatus {
                origin: r.get(0)?,
                state: if revoking { "revoking" } else { "offline" }.into(),
                synced: r.get(2)?,
                last_sync: r.get::<_, Option<i64>>(3)?.map(from_sql),
                stats: stats.map(|s| json(4, &s)).transpose()?.unwrap_or_default(),
                published: r.get(5)?,
            })
        },
    )
    .optional()
    .map_err(failed)
}

impl Store {
    pub(crate) fn enroll_edge(
        &self,
        origin: &str,
        key: &SealedProvider,
        previous: Option<&[u8]>,
    ) -> Result<(), String> {
        let db = self.lock();
        let n = if let Some(nonce) = previous {
            db.execute(
                "UPDATE edge SET nonce=?2,sealed=?3
                WHERE origin=?1 AND nonce=?4 AND confirmed IS NULL AND revoking=0",
                params![origin, key.nonce, key.sealed, nonce],
            )
        } else {
            db.execute(
                "INSERT OR IGNORE INTO edge(id,origin,nonce,sealed) VALUES(1,?1,?2,?3)",
                params![origin, key.nonce, key.sealed],
            )
        }
        .map_err(failed)?;
        if n == 0 {
            return Err("Revoke the previous Edge before enrolling again.".into());
        }
        Ok(())
    }

    pub(crate) fn pinned(&self, old: &[u8], key: &SealedProvider) -> Result<(), String> {
        let n = self
            .lock()
            .execute(
                "UPDATE edge SET nonce=?2,sealed=?3 WHERE nonce=?1",
                params![old, key.nonce, key.sealed],
            )
            .map_err(failed)?;
        if n == 0 {
            return Err("Enrollment changed.".into());
        }
        Ok(())
    }

    pub(crate) fn enrollment(&self) -> Result<Option<Enrollment>, String> {
        self.lock()
            .query_row("SELECT origin,nonce,sealed FROM edge", [], |r| {
                Ok(Enrollment {
                    origin: r.get(0)?,
                    sealed: SealedProvider {
                        nonce: r.get(1)?,
                        sealed: r.get(2)?,
                    },
                })
            })
            .optional()
            .map_err(failed)
    }

    pub(crate) fn publish_route(&self, name: &str, publish: bool) -> Result<(), String> {
        let db = self.lock();
        let n = if publish {
            db.execute(
                "INSERT INTO edge_routes(rule,route,version)
                 SELECT name,?2,?3 FROM rules WHERE name=?1
                 AND EXISTS(SELECT 1 FROM edge WHERE revoking=0)
                 AND (SELECT count(*) FROM edge_routes)<256 ON CONFLICT(rule) DO NOTHING",
                params![name, format!("{}{}", random_id(), random_id()), random_id()],
            )
        } else {
            db.execute("DELETE FROM edge_routes WHERE rule=?1", [name])
        }
        .map_err(failed)?;
        if n == 0 {
            return Err(if publish {
                "Choose an unpublished rule and an enrolled Edge with fewer than 256 routes."
            } else {
                "This rule has no public URL."
            }
            .into());
        }
        Ok(())
    }

    pub(crate) fn revoke_edge(&self, local_only: bool) -> Result<(), String> {
        let mut db = self.lock();
        let tx = db.transaction().map_err(failed)?;
        tx.execute("UPDATE edge SET revoking=1", [])
            .map_err(failed)?;
        tx.execute("DELETE FROM edge_routes", []).map_err(failed)?;
        if local_only {
            tx.execute("DELETE FROM edge", []).map_err(failed)?;
        }
        tx.commit().map_err(failed)
    }

    pub(crate) fn finish_revoke(&self, nonce: &[u8]) -> Result<(), String> {
        self.lock()
            .execute("DELETE FROM edge WHERE revoking=1 AND nonce=?1", [nonce])
            .map_err(failed)?;
        Ok(())
    }

    pub(crate) fn routes(&self, nonce: &[u8]) -> Result<Option<(i64, Vec<Route>)>, String> {
        let db = self.lock();
        let (revision, revoking) = db
            .query_row(
                "SELECT revision,revoking FROM edge WHERE nonce=?1",
                [nonce],
                |r| Ok((r.get(0)?, r.get::<_, bool>(1)?)),
            )
            .map_err(failed)?;
        if revoking {
            return Ok(None);
        }
        let mut q = db
            .prepare("SELECT route,version FROM edge_routes ORDER BY rule")
            .map_err(failed)?;
        let routes = q
            .query_map([], |r| {
                Ok(Route {
                    route: r.get(0)?,
                    version: r.get(1)?,
                })
            })
            .map_err(failed)?
            .collect::<Result<Vec<_>, _>>()
            .map_err(failed)?;
        Ok(Some((revision, routes)))
    }

    pub(crate) fn edge_route(
        &self,
        route: &str,
        version: &str,
    ) -> rusqlite::Result<Option<String>> {
        self.lock()
            .query_row(
                "SELECT r.route FROM edge_routes e JOIN rules r ON e.rule=r.name
                 WHERE e.route=?1 AND e.version=?2",
                params![route, version],
                |r| r.get(0),
            )
            .optional()
    }

    pub(crate) fn edge_sync(
        &self,
        nonce: &[u8],
        revision: i64,
        stats: &EdgeStats,
        now: u64,
    ) -> Result<(), String> {
        let n = self
            .lock()
            .execute(
                "UPDATE edge SET confirmed=?1,stats=?2,last_sync=?3 WHERE nonce=?4",
                params![
                    revision,
                    serde_json::to_string(stats).map_err(|e| e.to_string())?,
                    to_sql(now),
                    nonce
                ],
            )
            .map_err(failed)?;
        if n == 0 {
            return Err("Enrollment changed.".into());
        }
        Ok(())
    }

    // An invalid signature has no provider identity. Retain a bounded diagnostic
    // before discarding the envelope, without retaining any untrusted content.
    pub(crate) fn reject_edge(&self, id: &str) -> Result<(), String> {
        self.lock()
            .execute("UPDATE edge SET last_rejection=?1", [id])
            .map_err(failed)?;
        Ok(())
    }
}
