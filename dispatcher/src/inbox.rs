//! One outstanding item per human request. Clients subscribe to invalidations and list the
//! current items, so a slow or reconnecting client needs no replay log. A watch takes its
//! snapshot with the watchers locked. Send invalidations only after releasing store/link locks.

use std::collections::HashMap;
use std::sync::Mutex;

use agent_client_protocol::ConnectionTo;
use agent_client_protocol::Error;
use weave_host_protocol::DispatcherClient;
use weave_host_protocol::dispatcher::InboxChangedNotification;
use weave_host_protocol::dispatcher::InboxItemResponse;
use weave_host_protocol::dispatcher::ListInboxResponse;

use crate::Shared;
use crate::internal;
use crate::link::Link;
use crate::lock;

#[derive(Default)]
pub(crate) struct Watchers(Mutex<HashMap<u64, ConnectionTo<DispatcherClient>>>);

impl Watchers {
    pub(crate) fn remove(&self, id: u64) {
        lock(&self.0).remove(&id);
    }

    pub(crate) fn changed(&self) {
        lock(&self.0).retain(|_, cx| cx.send_notification(InboxChangedNotification {}).is_ok());
    }
}

impl Shared {
    pub(crate) fn watch_inbox(
        &self,
        id: u64,
        cx: ConnectionTo<DispatcherClient>,
        respond: impl FnOnce(Result<ListInboxResponse, Error>) -> Result<(), Error>,
    ) -> Result<(), Error> {
        let mut watchers = lock(&self.inbox_watchers.0);
        let snapshot = self.inbox();
        let ready = snapshot.is_ok();
        respond(snapshot)?;
        if ready {
            watchers.insert(id, cx);
        }
        Ok(())
    }

    pub(crate) fn inbox(&self) -> Result<ListInboxResponse, Error> {
        // Use the same lock order as link::update_inbox. Otherwise an old list could be
        // labelled live using the replacement link just after its snapshot closed an item.
        let links = lock(&self.links);
        let mut items = self.store.inbox().map_err(internal)?;
        for item in &mut items {
            item.live = links.get(&item.host_id).is_some_and(Link::watching_pending);
        }
        Ok(ListInboxResponse { items })
    }

    pub(crate) fn inbox_item(&self, id: &str) -> Result<InboxItemResponse, Error> {
        let links = lock(&self.links);
        let mut item = self.store.inbox_item(id).map_err(internal)?;
        if let Some(item) = &mut item {
            item.live = links.get(&item.host_id).is_some_and(Link::watching_pending);
        }
        Ok(InboxItemResponse { item })
    }

    pub(crate) fn mark_inbox_seen(&self, id: &str) -> Result<InboxItemResponse, Error> {
        if self
            .store
            .mark_inbox_seen(id, self.config.clock.now())
            .map_err(internal)?
        {
            self.inbox_watchers.changed();
        }
        self.inbox_item(id)
    }
}
