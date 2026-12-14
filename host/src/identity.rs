//! Root identities and private provider bindings (WVE-290). While a journal exists it
//! owns the mapping. Retention writes just the binding before removing the transcript.
use std::collections::HashMap;
use std::io;
use std::path::Path;
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::Weak;

use agent_client_protocol::Error;
use serde::Deserialize;
use serde::Serialize;
use tokio::sync::Mutex;
use tokio::sync::OwnedMutexGuard;
use weave_host_protocol::errors;
use weave_host_protocol::threads::ThreadId;

use crate::Registry;
use crate::Shared;
use crate::devices::random_id;
use crate::devices::write_private;
use crate::journal::Recorded;
use crate::journal::path_for;

pub(crate) fn new_thread() -> ThreadId {
    ThreadId::new(format!("wt-{}", random_id(16)))
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Binding {
    pub(crate) thread: ThreadId,
    pub(crate) agent: Option<String>,
    pub(crate) cwd: PathBuf,
    pub(crate) sessions: Vec<ThreadId>,
    pub(crate) started_by: Option<ThreadId>,
    pub(crate) started_by_host: Option<String>,
    pub(crate) successor: Option<ThreadId>,
}

impl Binding {
    fn from_record(id: &ThreadId, record: &Recorded) -> Self {
        Self {
            thread: id.clone(),
            agent: record.agent_id().map(str::to_owned),
            cwd: record.cwd.clone(),
            sessions: record.agent_sessions.clone(),
            started_by: record.started_by.clone(),
            started_by_host: record.started_by_host.clone(),
            successor: record.successor.clone(),
        }
    }

    pub(crate) fn preserve(dir: &Path, id: &ThreadId, record: &Recorded) -> io::Result<()> {
        if record.agent_sessions.is_empty() {
            return Ok(());
        }
        let binding = Self::from_record(id, record);
        write_private(&path_for(dir, id).with_extension("binding"), &binding)?;
        std::fs::File::open(dir)?.sync_all()
    }

    pub(crate) fn load(dir: &Path) -> HashMap<ThreadId, Self> {
        let mut bindings = HashMap::new();
        let Ok(files) = std::fs::read_dir(dir) else {
            return bindings;
        };
        for file in files.flatten() {
            let path = file.path();
            if path.extension().is_none_or(|v| v != "binding") {
                continue;
            }
            match std::fs::read(&path)
                .ok()
                .and_then(|b| serde_json::from_slice::<Self>(&b).ok())
            {
                Some(binding)
                    if !binding.sessions.is_empty()
                        && path == path_for(dir, &binding.thread).with_extension("binding") =>
                {
                    bindings.insert(binding.thread.clone(), binding);
                }
                _ => tracing::warn!(path=%path.display(),"cannot read thread binding"),
            }
        }
        bindings
    }
}

impl Registry {
    pub(crate) fn binding(&self, id: &ThreadId) -> Option<Binding> {
        self.known
            .get(id)
            .map(|record| Binding::from_record(id, record))
            .or_else(|| self.archived.get(id).cloned())
    }

    pub(crate) fn check_reference(&self, id: &ThreadId) -> Result<(), Error> {
        self.check_thread_id(id)?;
        if weave_host_protocol::threads::is_weave_id(id)
            && !self.known.contains_key(id)
            && !self.archived.contains_key(id)
        {
            return Err(errors::unknown_thread(&id.to_string()));
        }
        Ok(())
    }
}

/// Serialize only cold opens of the same root. Recheck the live registry after waiting.
#[derive(Default)]
pub(crate) struct Recoveries(std::sync::Mutex<HashMap<ThreadId, Weak<Mutex<()>>>>);

impl Shared {
    pub(crate) async fn recovering(&self, id: &ThreadId) -> OwnedMutexGuard<()> {
        let gate = {
            let mut gates = crate::thread::lock(&self.recoveries.0);
            gates.retain(|_, entry| entry.strong_count() > 0);
            let entry = gates.entry(id.clone()).or_default();
            entry.upgrade().unwrap_or_else(|| {
                let gate = Arc::new(Mutex::new(()));
                *entry = Arc::downgrade(&gate);
                gate
            })
        };
        gate.lock_owned().await
    }
}
