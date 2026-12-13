//! The service sees only human requests, across all threads. Registering the watcher and
//! sending its snapshot under the same lock as changes closes the gap on reconnect.

use std::collections::BTreeMap;
use std::sync::Mutex;

use agent_client_protocol::ConnectionTo;
use agent_client_protocol::Error;
use weave_host_protocol::HostClient;
use weave_host_protocol::pending::PendingChangedNotification;
use weave_host_protocol::pending::PendingSummary;
use weave_host_protocol::pending::Resolution;
use weave_host_protocol::pending::WatchPendingResponse;

use crate::lock;

#[derive(Default)]
pub(crate) struct Watch(Mutex<State>);

#[derive(Default)]
struct State {
    requests: BTreeMap<String, PendingSummary>,
    watchers: BTreeMap<u64, ConnectionTo<HostClient>>,
}

impl Watch {
    pub(crate) fn subscribe(
        &self,
        id: u64,
        cx: ConnectionTo<HostClient>,
        respond: impl FnOnce(WatchPendingResponse) -> Result<(), Error>,
    ) -> Result<(), Error> {
        let mut state = lock(&self.0);
        respond(WatchPendingResponse {
            requests: state.requests.values().cloned().collect(),
        })?;
        state.watchers.insert(id, cx);
        Ok(())
    }

    pub(crate) fn remove(&self, id: u64) {
        lock(&self.0).watchers.remove(&id);
    }

    pub(crate) fn added(&self, request: PendingSummary) {
        let mut state = lock(&self.0);
        state
            .requests
            .insert(request.pending_id.clone(), request.clone());
        state.tell(PendingChangedNotification {
            request,
            resolution: None,
        });
    }

    pub(crate) fn resolved(&self, id: &str, resolution: Resolution) {
        let mut state = lock(&self.0);
        if let Some(request) = state.requests.remove(id) {
            state.tell(PendingChangedNotification {
                request,
                resolution: Some(resolution),
            });
        }
    }
}

impl State {
    fn tell(&mut self, change: PendingChangedNotification) {
        self.watchers
            .retain(|_, cx| cx.send_notification(change.clone()).is_ok());
    }
}
