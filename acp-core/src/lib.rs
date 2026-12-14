//! ACP client plumbing for Weave's terminal client, independent of any UI.
//!
//! [`AgentConnection`] launches one agent process, speaks ACP v1 to it, and
//! reports everything the agent sends as an ordered stream of [`AgentEvent`]s.

/// Opt-in, versioned turn checkpoint extension negotiated with a local agent.
pub const CHECKPOINT: &str = "weave/turnCheckpointV1";

mod agent;
mod connection;
mod exit;
mod fs;
mod handle;
pub mod mcp;
mod requests;
mod steering;
mod subagent_compat;
mod terminal_meta;
mod terminals;
mod trace;

pub use agent::AgentSpec;
pub use agent::Preset;
pub use agent::preset_ids;
pub use agent::presets;
pub use connection::AgentConnection;
pub use connection::AgentEvent;
pub use connection::ClientOptions;
pub use connection::SpawnError;
pub use exit::AgentExit;
pub use handle::AgentHandle;
pub use handle::InitializeError;
pub use handle::SessionSetup;
pub use handle::is_auth_required;
pub use requests::ElicitationRequest;
pub use requests::PermissionRequest;
pub use requests::RequestKey;
pub use steering::SteerOutcome;
pub use steering::supports_steering;
pub use terminal_meta::extension_terminal_id;
pub use terminal_meta::strip_terminal_events;
pub use trace::ProtocolTrace;
pub use trace::Traces;
pub use trace::trace_events;

/// The error a request fails with, the same whatever the protocol version.
pub use agent_client_protocol::Error;
pub use agent_client_protocol::schema::MaybeUndefined;
pub use agent_client_protocol::schema::ProtocolVersion;
/// The ACP v1 schema types this crate speaks, re-exported so callers share one version.
pub use agent_client_protocol::v1::schema;
