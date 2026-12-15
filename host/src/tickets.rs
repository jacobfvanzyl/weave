//! Tickets for the streams a client opens beside its connection, a terminal's or a screen's: good
//! once, before they expire, to the device that asked, so a stream the Dispatcher carries for
//! one device can't use another's.

use std::collections::HashMap;
use std::sync::Mutex;

use weave_host_protocol::Timestamp;

use crate::devices::random_bytes;
use crate::journal::now_ms;
use crate::thread::lock;

/// The tickets given for one kind of stream, each for a `T`: what the stream shows.
pub(crate) struct Tickets<T> {
    lifetime: Timestamp,
    given: Mutex<HashMap<String, Ticket<T>>>,
}

#[derive(Clone, Debug)]
struct Ticket<T> {
    of: T,
    /// The device that asked, which the Dispatcher carries a client for; none for a local one.
    device: Option<String>,
    expires_at: Timestamp,
}

impl<T> Tickets<T> {
    /// Tickets good for `lifetime` milliseconds.
    pub(crate) fn new(lifetime: Timestamp) -> Self {
        Self {
            lifetime,
            given: Mutex::new(HashMap::new()),
        }
    }

    /// A new ticket for `of`, to `device`, and when it expires.
    pub(crate) fn give(&self, of: T, device: Option<String>) -> (String, Timestamp) {
        self.give_bounded(of, device, usize::MAX)
    }

    /// Bound the outstanding, possibly abandoned, reads of a single connection.
    pub(crate) fn give_bounded(
        &self,
        of: T,
        device: Option<String>,
        limit: usize,
    ) -> (String, Timestamp) {
        let ticket = base64_url(&random_bytes::<24>());
        let now = now_ms();
        let expires_at = now + self.lifetime;
        let mut given = lock(&self.given);
        given.retain(|_, ticket| ticket.expires_at > now);
        if given.len() >= limit
            && let Some(key) = given
                .iter()
                .min_by_key(|(_, t)| t.expires_at)
                .map(|(k, _)| k.clone())
        {
            given.remove(&key);
        }
        given.insert(
            ticket.clone(),
            Ticket {
                of,
                device,
                expires_at,
            },
        );
        (ticket, expires_at)
    }

    /// What `ticket` is for, used up, if it's still good and, for a stream the Dispatcher carries
    /// for `carried`, that device's; otherwise why not, for the stream's close.
    pub(crate) fn take(&self, ticket: &str, carried: Option<&str>) -> Result<T, &'static str> {
        let ticket = lock(&self.given)
            .remove(ticket)
            .filter(|ticket| ticket.expires_at > now_ms())
            .ok_or("the ticket isn't good")?;
        if ticket.device.as_deref() != carried {
            return Err("the ticket is another device's");
        }
        Ok(ticket.of)
    }

    /// Forgets the tickets that expired.
    pub(crate) fn prune(&self) {
        lock(&self.given).retain(|_, ticket| ticket.expires_at > now_ms());
    }

    pub(crate) fn revoke(&self, matches: impl Fn(&T) -> bool) {
        lock(&self.given).retain(|_, ticket| !matches(&ticket.of));
    }
}

fn base64_url(bytes: &[u8]) -> String {
    use base64::Engine as _;
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(bytes)
}

#[cfg(test)]
mod tests {
    use pretty_assertions::assert_eq;

    use super::*;

    #[test]
    fn a_ticket_is_good_once_and_only_for_its_device() {
        let tickets = Tickets::new(30_000);
        let (local, _) = tickets.give("a", None);
        assert_eq!(tickets.take(&local, None), Ok("a"));
        assert_eq!(tickets.take(&local, None), Err("the ticket isn't good"));

        let (device, _) = tickets.give("b", Some("d-1".to_owned()));
        assert_eq!(
            tickets.take(&device, Some("d-2")),
            Err("the ticket is another device's")
        );
        // Used up, even by the wrong device.
        assert_eq!(
            tickets.take(&device, Some("d-1")),
            Err("the ticket isn't good")
        );
        let (device, _) = tickets.give("b", Some("d-1".to_owned()));
        assert_eq!(tickets.take(&device, Some("d-1")), Ok("b"));
        // The two paths are separate in both directions.
        let (device, _) = tickets.give("b", Some("d-1".to_owned()));
        assert_eq!(
            tickets.take(&device, None),
            Err("the ticket is another device's")
        );
        // A local client's ticket opens no carried stream.
        let (local, _) = tickets.give("c", None);
        assert_eq!(
            tickets.take(&local, Some("d-1")),
            Err("the ticket is another device's")
        );
    }

    #[test]
    fn a_late_ticket_is_not_good() {
        let tickets = Tickets::new(0);
        let (ticket, _) = tickets.give("a", None);
        assert_eq!(tickets.take(&ticket, None), Err("the ticket isn't good"));
    }
}
