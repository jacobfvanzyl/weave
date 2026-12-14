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
use crate::invalid;
use crate::link::Link;
use crate::lock;
use weave_host_protocol::dispatcher::NotificationPreference;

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
        let notices = self.store.notices().map_err(internal)?;
        let preferences = self.store.preferences().map_err(internal)?;
        Ok(ListInboxResponse {
            items,
            notices,
            preferences,
        })
    }

    pub(crate) fn inbox_item(&self, id: &str) -> Result<InboxItemResponse, Error> {
        let links = lock(&self.links);
        let mut item = self.store.inbox_item(id).map_err(internal)?;
        if let Some(item) = &mut item {
            item.live = links.get(&item.host_id).is_some_and(Link::watching_pending);
        }
        let notice = if item.is_none() {
            self.store.notice(id).map_err(internal)?
        } else {
            None
        };
        Ok(InboxItemResponse { item, notice })
    }

    pub(crate) fn inbox_changed(&self) {
        self.push.wake.notify_one();
        self.inbox_watchers.changed();
    }

    pub(crate) fn set_preference(&self, rule: NotificationPreference) -> Result<(), Error> {
        self.store
            .set_preference(&rule, self.config.clock.now())
            .map_err(invalid)?;
        self.inbox_changed();
        Ok(())
    }

    pub(crate) fn dismiss_notice(&self, id: &str) -> Result<(), Error> {
        if self
            .store
            .dismiss(id, self.config.clock.now())
            .map_err(internal)?
        {
            self.inbox_changed();
        } else if self.store.notice(id).map_err(internal)?.is_none() {
            return Err(invalid(
                "Only a notice can be dismissed. Answer a pending request on its Host.",
            ));
        }
        Ok(())
    }

    pub(crate) fn mark_inbox_seen(&self, id: &str) -> Result<InboxItemResponse, Error> {
        if self
            .store
            .mark_inbox_seen(id, self.config.clock.now())
            .map_err(internal)?
        {
            self.inbox_watchers.changed();
        }
        let mut result = self.inbox_item(id)?;
        if let Some(notice) = &mut result.notice {
            notice.reason = None;
        }
        Ok(result)
    }
}

impl crate::Dispatcher {
    /// For trusted integration adapters. Only the configured connection name
    /// crosses this boundary. Repeated reports describe the same incident.
    pub fn report_connector_health(&self, name: &str, healthy: bool) -> Result<(), Error> {
        if name.trim().is_empty() || name.len() > 128 || name.chars().any(char::is_control) {
            return Err(invalid(
                "Give a single-line connection name up to 128 bytes.",
            ));
        }
        if self
            .shared
            .store
            .connector_health(name, healthy, self.shared.config.clock.now())
            .map_err(internal)?
        {
            self.shared.inbox_changed();
        }
        Ok(())
    }
}

impl Shared {
    pub(crate) fn check_health(&self, now: u64) {
        let changed = {
            let links = lock(&self.links);
            let connected = links
                .iter()
                .filter(|(_, link)| link.connected())
                .map(|(id, _)| id.as_str())
                .collect::<Vec<_>>();
            self.store.health(&connected, now)
        };
        match changed {
            Ok(true) => self.inbox_changed(),
            Ok(false) => {}
            Err(why) => tracing::warn!(%why,"checking notification sources failed"),
        }
    }
}
