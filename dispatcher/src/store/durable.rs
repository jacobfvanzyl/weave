// The index contains no prompts, credentials or transcript. An allocated ID is
// never returned to the pool, even after explicit close or grant removal.
use agent_client_protocol::Error;
use weave_host_protocol::dispatcher::CreateDurableThreadRequest;
use weave_host_protocol::threads::ThreadId;

use super::Store;
use crate::internal;
use crate::invalid;

pub(crate) struct Allocation {
    pub id: ThreadId,
    pub host: String,
    pub name: String,
    pub closed: bool,
    key: String,
}

impl Store {
    /// Holding the connection across the read and insert serializes two
    /// devices racing for the same grant or retrying the same request.
    pub(crate) fn allocations<T>(
        &self,
        read: impl FnOnce(&[Allocation]) -> Result<T, Error>,
    ) -> Result<T, Error> {
        read(&index(&self.lock()).map_err(|e| internal(e.to_string()))?)
    }

    pub(crate) fn allocate(
        &self,
        request: &CreateDurableThreadRequest,
        candidates: &[&ThreadId],
    ) -> Result<ThreadId, Error> {
        let db = self.lock();
        let rows = index(&db).map_err(|e| internal(e.to_string()))?;
        if let Some(row) = rows.iter().find(|row| row.key == request.key) {
            if row.host != request.compute_host_id || row.name != request.name {
                return Err(invalid("Creation key already used for another placement"));
            }
            if row.closed || !candidates.contains(&&row.id) {
                return Err(invalid(
                    "The original Durable Thread is closed or unavailable",
                ));
            }
            return Ok(row.id.clone());
        }
        let id = candidates
            .iter()
            .copied()
            .find(|id| !rows.iter().any(|row| row.id == **id))
            .ok_or_else(|| invalid("No unused Durable Thread grants for this Host"))?;
        db.execute("INSERT INTO durable_threads (thread_id, compute_host, name, request_key) VALUES (?1,?2,?3,?4)",
            rusqlite::params![id.to_string(), request.compute_host_id, request.name, request.key])
            .map_err(|e| internal(e.to_string()))?;
        Ok(id.clone())
    }

    pub(crate) fn retire_durable(&self, id: &ThreadId) -> rusqlite::Result<()> {
        self.lock().execute(
            "UPDATE durable_threads SET closed=1 WHERE thread_id=?1",
            [id.to_string()],
        )?;
        Ok(())
    }
}

fn index(db: &rusqlite::Connection) -> rusqlite::Result<Vec<Allocation>> {
    let mut query = db.prepare(
        "SELECT thread_id,compute_host,name,closed,request_key FROM durable_threads ORDER BY rowid",
    )?;
    query
        .query_map([], |row| {
            Ok(Allocation {
                id: ThreadId::new(row.get::<_, String>(0)?),
                host: row.get(1)?,
                name: row.get(2)?,
                closed: row.get(3)?,
                key: row.get(4)?,
            })
        })?
        .collect()
}

#[test]
fn durable_creation_is_idempotent_and_never_recycles_a_thread() {
    let store = Store::in_memory();
    let id = ThreadId::new("first");
    let create = |key: &str| CreateDurableThreadRequest {
        key: key.into(),
        name: "Build checks".into(),
        compute_host_id: "studio".into(),
    };
    assert_eq!(store.allocate(&create("a"), &[&id]).expect("create"), id);
    assert_eq!(store.allocate(&create("a"), &[&id]).expect("retry"), id);
    assert!(store.allocate(&create("b"), &[&id]).is_err());
    store.retire_durable(&id).expect("close");
    assert!(store.allocate(&create("a"), &[&id]).is_err());
    assert!(store.allocate(&create("b"), &[&id]).is_err());
}
