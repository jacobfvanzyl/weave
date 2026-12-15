//! The weave Host protocol: what clients and the Host say to each other.
//!
//! JSON-RPC 2.0, one message per line on the Host's Unix socket, one per text frame on a
//! WebSocket ([`websocket`]): the connection a Host keeps open to the Dispatcher it joined, and
//! those it opens there for the person's devices; and one per item in-process.
//! Clients send requests; the Host answers them and sends notifications, never requests.
//! Native Threads use the separate TypeScript-owned Thread v2 contract.
//! The Dispatcher routes their requests and exposes the machine services
//! described here. The transport belongs to `weave-rpc`.

pub mod credentials;
pub mod devices;
pub mod dispatcher;
pub mod dotfiles;
pub mod errors;
pub mod files;
pub mod hello;
pub mod host;
pub mod ingress;
pub mod operations;
pub mod pending;
pub mod policy;
pub mod projects;
mod role;
pub mod screens;
pub mod sessions;
pub mod terminals;
pub mod threads;
pub mod turns;
pub mod worktrees;

use serde::Deserialize;
use serde::Serialize;

pub use crate::role::Dispatcher;
pub use crate::role::DispatcherClient;
pub use crate::role::Host;
pub use crate::role::HostClient;

/// Version 4 removes Host agent execution. Thread v2 has independent versioning.
pub const PROTOCOL_VERSION: u32 = 4;
pub const OLDEST_SUPPORTED_VERSION: u32 = 4;

/// Milliseconds since the Unix epoch.
pub type Timestamp = u64;

/// The WebSockets the Host protocol goes over: the Dispatcher's, which the person's devices
/// reach through Tailscale Serve and which carries their connections to Hosts (ADR 0030), and
/// the connections Hosts open to it. Hosts listen for none of their own (WVE-197).
pub mod websocket {
    /// The `Origin` the app's web view sends, which the Dispatcher accepts without
    /// configuration (ADR 0016); native clients send none.
    pub const APP_ORIGIN: &str = "capacitor://localhost";
    /// The largest message either end sends: room for a prompt's screenshots.
    pub const MAX_MESSAGE: usize = 32 * 1024 * 1024;
    /// The device was revoked.
    pub const CLOSE_REVOKED: u16 = 4000;
    /// The client fell behind; it reconnects and attaches after its position.
    pub const CLOSE_BEHIND: u16 = 4001;
    /// `host/hello` failed, after its error.
    pub const CLOSE_UNAUTHENTICATED: u16 = 4002;
}

/// A response with nothing in it.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
pub struct Empty {}

/// A range of major versions, both ends included.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
pub struct VersionRange {
    pub min: u32,
    pub max: u32,
}

impl VersionRange {
    /// The versions this build speaks.
    pub const fn supported() -> Self {
        Self {
            min: OLDEST_SUPPORTED_VERSION,
            max: PROTOCOL_VERSION,
        }
    }

    /// The highest version in both ranges.
    pub fn highest_common(self, other: Self) -> Option<u32> {
        let highest = self.max.min(other.max);
        (highest >= self.min.max(other.min)).then_some(highest)
    }
}

#[cfg(test)]
mod tests {
    use pretty_assertions::assert_eq;

    use super::*;

    #[test]
    fn versions_meet_at_the_highest_both_speak() {
        let range = |min, max| VersionRange { min, max };
        assert_eq!(range(2, 2).highest_common(range(2, 2)), Some(2));
        assert_eq!(range(2, 4).highest_common(range(3, 5)), Some(4));
        assert_eq!(range(3, 3).highest_common(range(2, 4)), Some(3));
        assert_eq!(range(2, 2).highest_common(range(3, 3)), None);
        assert_eq!(range(5, 6).highest_common(range(2, 4)), None);
    }
}
