//! The weave Host protocol: what clients and the Host say to each other.
//!
//! JSON-RPC 2.0, one message per line on the Host's Unix socket, one per text frame on a
//! WebSocket ([`websocket`]): the connection a Host keeps open to the Dispatcher it joined, and
//! those it opens there for the person's devices; and one per item in-process.
//! Clients send requests; the Host answers them and sends notifications, never requests.
//! Whatever an agent produced or consumes travels as ACP's own JSON, from
//! [`agent_client_protocol::v1::schema`]; the messages around it are this crate's. The
//! specification is `docs/specs/wve-85-host-protocol.md`.
//!
//! - [`hello`]: the first request on every connection: version, authentication, client.
//! - [`devices`]: the person's devices, which pair with the Dispatcher and reach Hosts through it.
//! - [`agents`]: the agents the Host can run, signing in to them, and updating them.
//! - [`files`]: files on the Host's computer, for clients that aren't on it.
//! - [`worktrees`]: git repositories on the Host's computer, their worktrees, where a thread is
//!   in one, and making a repository of its own with its first files.
//! - [`threads`]: listing, creating, attaching to, reopening and closing threads.
//! - [`events`]: what attached clients are sent: journaled events and changes.
//! - [`turns`]: starting, steering and cancelling turns, and request keys.
//! - [`queue`]: the prompts a thread's queue holds for its next turns.
//! - [`reports`]: what the Host tells a thread of a turn its agent began elsewhere.
//! - [`pending`]: permission requests and elicitations waiting on a person, and client tool
//!   calls waiting on a client.
//! - [`tools`]: client tools, which an attached client runs for the agent.
//! - [`mcp`]: the MCP servers a thread's agent was given, and how each one is.
//! - [`terminals`]: terminals on the Host's computer, which clients show beside a thread, and
//!   their streams.
//! - [`screens`]: windows on the Host's computer, which clients show in a Block, and their
//!   streams.
//! - [`sessions`]: Sessions, one directory each, and the layout clients show them in.
//! - [`host`]: the Host's status, and stopping it.
//! - [`dispatcher`]: the Dispatcher's own API, which its CLI asks over its socket.
//! - [`projects`]: which of the Projects the Dispatcher keeps a thread is in.
//!
//! Remote clients, which reach Hosts through the Dispatcher, follow
//! `docs/specs/wve-90-remote-clients.md`.

pub mod agents;
pub mod credentials;
pub mod devices;
pub mod dispatcher;
pub mod dotfiles;
pub mod errors;
pub mod events;
pub mod files;
pub mod hello;
pub mod host;
pub mod ingress;
pub mod mcp;
pub mod operations;
pub mod pending;
pub mod policy;
pub mod projects;
pub mod queue;
pub mod reports;
pub mod review;
mod role;
pub mod screens;
pub mod sessions;
pub mod terminals;
pub mod threads;
pub mod tools;
pub mod turns;
pub mod visuals;
pub mod worktrees;

use agent_client_protocol::JsonRpcResponse;
use serde::Deserialize;
use serde::Serialize;

pub use crate::role::Dispatcher;
pub use crate::role::DispatcherClient;
pub use crate::role::Host;
pub use crate::role::HostClient;

/// This protocol's major version. Version 1 was the `_weave/*` ACP extension the daemon
/// spoke before, which this protocol replaces. Version 3 says thread where version 2 said
/// session (ADR 0031, WVE-200).
pub const PROTOCOL_VERSION: u32 = 3;

/// The oldest major version this build still speaks. Version 3 renamed version 2's methods and
/// fields without keeping the old names, so it speaks no other.
pub const OLDEST_SUPPORTED_VERSION: u32 = 3;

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
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, JsonRpcResponse)]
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
