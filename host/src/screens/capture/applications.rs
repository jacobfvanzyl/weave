//! A Mac offers app ids to one viewer of a live desktop. Keep only the ids in
//! that viewer's latest reply. Neither names nor ids enter the shared status.

use std::collections::HashSet;
use std::time::Duration;
use std::time::Instant;

use serde_json::Value;
use serde_json::json;
use weave_host_protocol::screens::stream::Application;
use weave_host_protocol::screens::stream::Message;

use super::Capture;
use super::State;
use super::text;
use crate::storage::lock;

const LIFETIME: Duration = Duration::from_secs(60);
// The helper allows six seconds to list, eight to launch. A later explicit
// refresh can recover from a missing reply. A launch is never retried.
const LIST_TIMEOUT: Duration = Duration::from_secs(7);
const OPEN_TIMEOUT: Duration = Duration::from_secs(9);

#[derive(Default)]
pub(super) enum Choices {
    #[default]
    Idle,
    Listing(Instant),
    Listed {
        ids: HashSet<String>,
        at: Instant,
    },
    Opening {
        id: String,
        at: Instant,
    },
}

impl Choices {
    pub(super) fn is_idle(&self) -> bool {
        matches!(self, Self::Idle)
    }

    fn can_refresh(&self, now: Instant) -> bool {
        match self {
            Self::Listing(at) => now.duration_since(*at) >= LIST_TIMEOUT,
            Self::Opening { at, .. } => now.duration_since(*at) >= OPEN_TIMEOUT,
            _ => true,
        }
    }
}

impl Capture {
    /// Only one request may be outstanding on a stream. The Host supplies
    /// the viewer id to the helper, and never forwards a client-supplied command.
    pub(crate) fn applications(&self, stream: u64, id: Option<String>) {
        let mut state = lock(&self.state);
        if self.window_id != 0 || !self.ready(&state) || !state.can_open_apps {
            return;
        }
        let Some(viewer) = state.streams.get_mut(&stream) else {
            return;
        };
        let Some(id) = id else {
            let now = Instant::now();
            if !viewer.applications.can_refresh(now) {
                return;
            }
            if matches!(
                viewer.applications,
                Choices::Listing(_) | Choices::Opening { .. }
            ) {
                self.forget_applications(stream);
            }
            viewer.applications = Choices::Listing(now);
            self.send(json!({"type":"applications", "viewer":stream}));
            return;
        };
        let Choices::Listed { ids, at } = &viewer.applications else {
            return;
        };
        if !ids.contains(&id) {
            return;
        }
        if at.elapsed() >= LIFETIME {
            viewer.applications = Choices::Idle;
            self.forget_applications(stream);
            viewer.outbox.text(text(&Message::ApplicationOpened {
                id,
                error: Some("This app list expired. Refresh it and try again.".to_owned()),
            }));
            return;
        }
        // Spend the entire selection before sending anything, even if launch fails.
        viewer.applications = Choices::Opening {
            id: id.clone(),
            at: Instant::now(),
        };
        self.release(&mut state);
        self.send(json!({"type":"openApplication", "viewer":stream, "id":id}));
    }

    pub(super) fn application_reply(&self, event: &Value) {
        let Some(stream) = event["viewer"].as_u64() else {
            return;
        };
        let mut state = lock(&self.state);
        if self.window_id != 0 || !self.ready(&state) || !state.can_open_apps {
            return;
        }
        let Some(viewer) = state.streams.get_mut(&stream) else {
            return;
        };
        let mut error = event.get("error").map(|value| {
            label(value, 1024)
                .unwrap_or("The Mac couldn't complete this request.")
                .to_owned()
        });
        let reply = match (event["type"].as_str(), &viewer.applications) {
            (Some("applications"), Choices::Listing(_)) => {
                let items = if error.is_some() {
                    Vec::new()
                } else if let Some(items) = items(&event["items"]) {
                    items
                } else {
                    error = Some(
                        "The Mac sent an invalid app list. Refresh it and try again.".to_owned(),
                    );
                    Vec::new()
                };
                viewer.applications = if items.is_empty() {
                    // The helper can still hold a menu if we rejected an invalid list.
                    self.forget_applications(stream);
                    Choices::Idle
                } else {
                    Choices::Listed {
                        ids: items.iter().map(|item| item.id.clone()).collect(),
                        at: Instant::now(),
                    }
                };
                Message::Applications { items, error }
            }
            (Some("applicationOpened"), Choices::Opening { id, .. })
                if event["id"].as_str() == Some(id.as_str()) =>
            {
                let id = id.clone();
                viewer.applications = Choices::Idle;
                Message::ApplicationOpened { id, error }
            }
            _ => return,
        };
        viewer.outbox.text(text(&reply));
    }

    pub(super) fn forget_applications(&self, stream: u64) {
        self.send(json!({"type":"forgetApplications", "viewer":stream}));
    }

    /// Restore cancels work in flight. Loss of the capability also invalidates
    /// every previously offered choice, even if the picker is still open.
    pub(super) fn cancel_applications(&self, state: &mut State, keep_lists: bool) {
        for (&stream, viewer) in &mut state.streams {
            if keep_lists && matches!(viewer.applications, Choices::Listed { .. }) {
                continue;
            }
            let pending = std::mem::take(&mut viewer.applications);
            if pending.is_idle() {
                continue;
            }
            self.forget_applications(stream);
            let reply = match pending {
                Choices::Listing(_) => Message::Applications {
                    items: Vec::new(),
                    error: Some(
                        "The desktop changed. Refresh the app list when it's ready.".to_owned(),
                    ),
                },
                Choices::Opening { id, .. } => Message::ApplicationOpened {
                    id,
                    error: Some(
                        "The app may have started. Check its window on the Mac.".to_owned(),
                    ),
                },
                _ => continue,
            };
            viewer.outbox.text(text(&reply));
        }
    }
}

fn label(value: &Value, limit: usize) -> Option<&str> {
    value
        .as_str()
        .filter(|s| s.len() <= limit && !s.trim().is_empty() && !s.contains(char::is_control))
}

fn valid_id(value: &str) -> bool {
    value.len() == 36
        && value.bytes().enumerate().all(|(i, byte)| match i {
            8 | 13 | 18 | 23 => byte == b'-',
            14 => byte == b'4',
            19 => matches!(byte, b'8' | b'9' | b'a' | b'b'),
            _ => matches!(byte, b'0'..=b'9' | b'a'..=b'f'),
        })
}

fn items(value: &Value) -> Option<Vec<Application>> {
    let entries = value.as_array().filter(|items| items.len() <= 256)?;
    let mut seen = HashSet::new();
    entries
        .iter()
        .map(|entry| {
            let id = entry["id"].as_str()?;
            if !valid_id(id) || !seen.insert(id) {
                return None;
            }
            Some(Application {
                id: id.to_owned(),
                name: label(&entry["name"], 256)?.to_owned(),
                bundle_id: label(&entry["bundleId"], 256)?.to_owned(),
            })
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use std::time::Instant;

    use serde_json::json;

    use super::Choices;
    use super::LIST_TIMEOUT;
    use super::OPEN_TIMEOUT;
    use super::items;

    #[test]
    fn a_dropped_reply_does_not_block_a_later_refresh() {
        let at = Instant::now();
        let listing = Choices::Listing(at);
        let opening = Choices::Opening {
            id: String::new(),
            at,
        };
        assert!(!listing.can_refresh(at));
        assert!(listing.can_refresh(at + LIST_TIMEOUT));
        assert!(!opening.can_refresh(at + LIST_TIMEOUT));
        assert!(opening.can_refresh(at + OPEN_TIMEOUT));
    }

    #[test]
    fn a_list_accepts_only_bounded_unique_app_choices() {
        let app = json!({
            "id":"a347cd4f-2e0d-4a01-b012-1234567890ab",
            "name":"Notes", "bundleId":"com.example.Notes",
        });
        assert!(items(&json!([app])).is_some_and(|valid| valid.len() == 1));
        assert!(items(&json!([app, app])).is_none());
        for id in [
            "not-an-id",
            "A347cd4f-2e0d-4a01-b012-1234567890ab",
            "a347cd4f-2e0d-5a01-b012-1234567890ab",
            "a347cd4f-2e0d-4a01-7012-1234567890ab",
            "a347cd4f-2e0d-4a01-b012-1234567890ab/other",
        ] {
            let mut bad = app.clone();
            bad["id"] = json!(id);
            assert!(items(&json!([bad])).is_none());
        }
        for field in ["name", "bundleId"] {
            for value in ["", " ", "bad\nname", &"á".repeat(129)] {
                let mut bad = app.clone();
                bad[field] = json!(value);
                assert!(items(&json!([bad])).is_none());
            }
        }
        let mut list: Vec<_> = (0..257)
            .map(|i| {
                let mut row = app.clone();
                row["id"] = json!(format!("a347cd4f-2e0d-4a01-b012-{i:012x}"));
                row
            })
            .collect();
        assert!(items(&json!(list)).is_none());
        list.pop();
        assert!(items(&json!(list)).is_some_and(|valid| valid.len() == 256));
    }
}
