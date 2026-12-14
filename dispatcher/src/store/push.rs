//! APNs delivery outbox. A lease is a random fence, not a network attempt. The
//! provider's answer only applies to that lease and registration generation.
use rusqlite::OptionalExtension as _;
use rusqlite::params;
use weave_host_protocol::dispatcher::PushEnvironment;
use weave_host_protocol::dispatcher::RegisterPushRequest;

use super::Store;
use super::failed;
use super::from_sql;
use super::random_id;
use super::to_sql;

const LEASE_MS: u64 = 60_000;
const MAX_ATTEMPTS: u32 = 5;

pub(crate) struct Lease {
    pub item: String,
    pub host: Option<String>,
    generation: String,
    fence: String,
}

pub(crate) struct Target {
    pub token: String,
    pub sandbox: bool,
    pub expires: u64,
    pub attempt: u32,
    pub registered: u64,
}

#[derive(Debug, PartialEq)]
pub(crate) enum Outcome {
    Accepted,
    Rejected,
    ExpiredBearer,
    Invalid(Option<u64>),
    Retry(u64),
    Throttled(u64),
}

pub(crate) struct SealedProvider {
    pub nonce: Vec<u8>,
    pub sealed: Vec<u8>,
}

impl Store {
    #[cfg(test)]
    pub(crate) fn seed_push(&self) {
        self.lock().execute_batch(
            "INSERT INTO devices(id, name, public_key, paired_at) VALUES ('d', 'phone', '{}', 0), ('d2', 'pad', '{}', 0);
             INSERT INTO hosts(host_id, name, url, device_id, paired_at) VALUES ('h', 'studio', '', 'local', 0);"
        ).expect("test pairing");
    }

    pub(crate) fn push_key(&self) -> Result<Option<SealedProvider>, String> {
        self.lock()
            .query_row("SELECT nonce, sealed FROM push_key", [], |r| {
                Ok(SealedProvider {
                    nonce: r.get(0)?,
                    sealed: r.get(1)?,
                })
            })
            .optional()
            .map_err(failed)
    }

    pub(crate) fn set_push_key(&self, key: Option<SealedProvider>) -> Result<(), String> {
        let db = self.lock();
        match key {
            Some(key) => db.execute(
                "INSERT OR REPLACE INTO push_key VALUES (1, ?1, ?2)",
                params![key.nonce, key.sealed],
            ),
            None => db.execute("DELETE FROM push_key", []),
        }
        .map(|_| ())
        .map_err(failed)
    }

    pub(crate) fn register_push(
        &self,
        device: &str,
        registration: &RegisterPushRequest,
        now: u64,
    ) -> Result<(), String> {
        let mut db = self.lock();
        let tx = db.transaction().map_err(failed)?;
        if let Some(token) = &registration.token {
            let env = match registration.environment {
                PushEnvironment::Sandbox => "sandbox",
                PushEnvironment::Production => "production",
            };
            // A repeat launch refreshes the registration time without replaying deliveries.
            // A token changing owners or a change of environment starts a new generation.
            let token = token.to_ascii_lowercase();
            let refreshed = tx
                .execute(
                    "UPDATE push_registrations SET registered_at = ?5
                 WHERE device = ?1 AND topic = ?2 AND environment = ?3 AND token = ?4",
                    params![device, registration.topic, env, token, to_sql(now)],
                )
                .map_err(failed)?;
            if refreshed == 0 {
                tx.execute(
                    "INSERT OR REPLACE INTO push_registrations
                     (device, topic, environment, token, generation, registered_at)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                    params![
                        device,
                        registration.topic,
                        env,
                        token,
                        random_id(),
                        to_sql(now)
                    ],
                )
                .map_err(failed)?;
            }
        } else {
            tx.execute("DELETE FROM push_registrations WHERE device = ?1", [device])
                .map_err(failed)?;
        }
        tx.commit().map_err(failed)
    }

    pub(crate) fn next_push(&self) -> Result<Option<u64>, String> {
        self.lock()
            .query_row(
                "SELECT min(due) FROM push_deliveries WHERE finished = 0",
                [],
                |row| row.get::<_, Option<i64>>(0),
            )
            .map(|ms| ms.map(from_sql))
            .map_err(failed)
    }

    pub(crate) fn claim_pushes(&self, now: u64, limit: u32) -> Result<Vec<Lease>, String> {
        let mut db = self.lock();
        let tx = db.transaction().map_err(failed)?;
        tx.execute(
            "UPDATE push_deliveries SET finished = 1, lease = NULL
                    WHERE finished = 0 AND due <= ?1 AND (expires <= ?1 OR attempts >= ?2)",
            params![to_sql(now), MAX_ATTEMPTS],
        )
        .map_err(failed)?;
        let leases = tx
            .prepare(
                "SELECT d.item, CASE WHEN i.pending_id IS NOT NULL THEN i.host_id END, d.generation FROM push_deliveries d
             JOIN inbox_items i ON i.id = d.item
             WHERE d.finished = 0 AND d.due <= ?1 AND i.seen_at IS NULL AND i.resolved_at IS NULL
             ORDER BY d.due, d.item LIMIT ?2",
            )
            .map_err(failed)?
            .query_map(params![to_sql(now), limit], |row| {
                Ok(Lease {
                    item: row.get(0)?,
                    host: row.get(1)?,
                    generation: row.get(2)?,
                    fence: random_id(),
                })
            })
            .map_err(failed)?
            .collect::<Result<Vec<_>, _>>()
            .map_err(failed)?;
        for job in &leases {
            tx.execute("UPDATE push_deliveries SET lease = ?3, due = ?4 WHERE item = ?1 AND generation = ?2",
                       params![job.item, job.generation, job.fence, to_sql(now.saturating_add(LEASE_MS))]).map_err(failed)?;
        }
        tx.commit().map_err(failed)?;
        Ok(leases)
    }

    /// Called under the links lock immediately before sending. Revocation and rotation
    /// cascade to deliveries. Seeing or resolving a request cancels even a claimed lease.
    pub(crate) fn begin_push(
        &self,
        job: &Lease,
        live: bool,
        now: u64,
    ) -> Result<Option<Target>, String> {
        let db = self.lock();
        let until: Option<i64> = db
            .query_row(
                "SELECT blocked_until FROM push_registrations WHERE generation = ?1",
                [&job.generation],
                |row| row.get(0),
            )
            .optional()
            .map_err(failed)?;
        let Some(until) = until else { return Ok(None) };
        if !live || until > to_sql(now) {
            let due = if live {
                until
            } else {
                until.max(to_sql(now.saturating_add(10_000)))
            };
            db.execute(
                "UPDATE push_deliveries SET due = ?2, lease = NULL
                        WHERE lease = ?1 AND item = ?3 AND generation = ?4 AND finished = 0",
                params![job.fence, due, job.item, job.generation],
            )
            .map_err(failed)?;
            return Ok(None);
        }
        db.query_row(
            "UPDATE push_deliveries SET attempts = attempts + 1
             WHERE lease = ?1 AND generation = ?2 AND item = ?3 AND finished = 0
               AND expires > ?4 AND due > ?4
               AND EXISTS(SELECT 1 FROM push_pending WHERE item = ?3 AND due<=?4)
             RETURNING expires, attempts,
               (SELECT token FROM push_registrations WHERE generation = ?2),
               (SELECT environment FROM push_registrations WHERE generation = ?2),
               (SELECT registered_at FROM push_registrations WHERE generation = ?2)",
            params![job.fence, job.generation, job.item, to_sql(now)],
            |r| {
                Ok(Target {
                    expires: from_sql(r.get(0)?),
                    attempt: r.get(1)?,
                    token: r.get(2)?,
                    sandbox: r.get::<_, String>(3)? == "sandbox",
                    registered: from_sql(r.get(4)?),
                })
            },
        )
        .optional()
        .map_err(failed)
    }

    pub(crate) fn finish_push(
        &self,
        job: &Lease,
        target: &Target,
        now: u64,
        outcome: Outcome,
    ) -> Result<(), String> {
        let mut db = self.lock();
        let tx = db.transaction().map_err(failed)?;
        // Fence *all* effects, including a late 410 or 429 after reclamation.
        if !tx
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM push_deliveries
                            WHERE item = ?1 AND generation = ?2 AND lease = ?3)",
                params![job.item, job.generation, job.fence],
                |row| row.get::<_, bool>(0),
            )
            .map_err(failed)?
        {
            return Ok(());
        }
        let mut next = None;
        match outcome {
            Outcome::Invalid(at) => {
                // A 410 may predate a same-token refresh, even within one generation.
                let cutoff = at.unwrap_or(target.registered).min(target.registered);
                tx.execute(
                    "DELETE FROM push_registrations WHERE generation = ?1 AND registered_at <= ?2",
                    params![job.generation, to_sql(cutoff)],
                )
                .map_err(failed)?;
                next = Some(now.saturating_add(30_000));
            }
            Outcome::Retry(delay) | Outcome::Throttled(delay) => {
                let due = now.saturating_add(delay);
                next = Some(due);
                if matches!(outcome, Outcome::Throttled(_)) {
                    tx.execute(
                        "UPDATE push_registrations SET blocked_until = max(blocked_until, ?2)
                        WHERE generation = ?1",
                        params![job.generation, to_sql(due)],
                    )
                    .map_err(failed)?;
                    tx.execute(
                        "UPDATE push_deliveries SET due = max(due, ?2)
                       WHERE generation = ?1 AND finished = 0 AND lease IS NULL",
                        params![job.generation, to_sql(due)],
                    )
                    .map_err(failed)?;
                }
            }
            Outcome::ExpiredBearer => next = Some(now.saturating_add(60_000)),
            Outcome::Accepted | Outcome::Rejected => {}
        }
        let next = next.filter(|due| *due < target.expires && target.attempt < MAX_ATTEMPTS);
        tx.execute("UPDATE push_deliveries SET lease = NULL, accepted_at = ?2,
                    finished = max(finished, ?3), due = coalesce(?4, due) WHERE lease = ?1 AND generation = ?5 AND item = ?6",
            params![job.fence, (outcome == Outcome::Accepted).then(|| to_sql(now)),
                next.is_none(), next.map(to_sql), job.generation, job.item]).map_err(failed)?;
        tx.commit().map_err(failed)
    }
}
