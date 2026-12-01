//! The Host itself: what it's running, and stopping it.

use agent_client_protocol::JsonRpcRequest;
use agent_client_protocol::JsonRpcResponse;
use serde::Deserialize;
use serde::Serialize;

use crate::Empty;
use crate::Timestamp;
use crate::dispatcher::JoinedDispatcher;
use crate::threads::ThreadListing;

/// `host/status`.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, JsonRpcRequest)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[request(method = "host/status", response = HostStatus)]
pub struct StatusRequest {}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, JsonRpcResponse)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct HostStatus {
    pub protocol: u32,
    pub version: String,
    pub pid: u32,
    pub started_at: Timestamp,
    pub service: Service,
    pub environment: EnvironmentSource,
    /// While agents get the Host's own environment because the login shell's couldn't be
    /// captured at startup, how the Host's tries to capture it again go (WVE-244).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub environment_retry: Option<EnvironmentRetry>,
    /// The open threads.
    pub threads: Vec<ThreadListing>,
    /// The Tailscale Serve entry the Host made for remote clients before they reached it through
    /// the Dispatcher (ADR 0030, WVE-197), while it's there and the Host couldn't remove it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub serve_entry: Option<ServeEntryLeft>,
    /// The Dispatcher the Host joined, and its connection to it (ADR 0030).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dispatcher: Option<JoinedDispatcher>,
}

/// A Tailscale Serve entry the Host made for remote clients before they reached it through the
/// Dispatcher, which it couldn't remove itself, as where only root may change Serve.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct ServeEntryLeft {
    /// The HTTPS port it serves on the computer's tailnet name.
    pub port: u16,
    /// What removes it, for the person to run on the Host's computer, such as
    /// `sudo tailscale serve --https=7341 off`.
    pub command: String,
    /// Why the Host couldn't.
    pub why: String,
}

/// How the Host runs.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub enum Service {
    /// As a launchd user agent, with no idle exit.
    Launchd,
    /// As a systemd user service, with no idle exit.
    Systemd,
    /// Started by a client, exiting once idle.
    OnDemand,
    /// Inside a client (`--no-daemon`).
    InProcess,
}

/// Where agents' environment comes from.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub enum EnvironmentSource {
    /// The user's login shell, over the Host's own.
    LoginShell,
    /// The Host's own only: capturing the login shell's failed.
    Process,
}

/// How a Host keeps trying to capture the login shell's environment after it couldn't at
/// startup.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct EnvironmentRetry {
    /// When the capture at startup failed.
    pub since: Timestamp,
    /// The tries since then.
    pub attempts: u32,
    /// Why the last one failed.
    pub error: String,
}

/// The `features` entry for `host/drain`.
pub const DRAIN_FEATURE: &str = "drain";

/// `host/drain`: get ready to stop. From now on the Host starts no new turns (`turn/start`
/// and `thread/run` answer `host_stopping`, and queued prompts wait), and with `wait` it
/// answers once no turn runs but `except`'s, or when its drain timeout passes. The stop that
/// follows doesn't wait again. If the asking client goes before the Host stops, the drain
/// ends. Local clients only.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, JsonRpcRequest)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
#[request(method = "host/drain", response = DrainResponse)]
pub struct DrainRequest {
    /// Wait for running turns before answering.
    #[serde(default)]
    pub wait: bool,
    /// The agent process whose turn isn't waited for, from the `WEAVE_AGENT_PROCESS` the
    /// Host gives each agent: the one asking, when an agent stops the Host.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub except: Option<String>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, JsonRpcResponse)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct DrainResponse {
    /// Turns still running, but for `except`'s, which stopping cuts off.
    pub running: u32,
}

/// `host/shutdown`: suspend every open thread and exit.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, JsonRpcRequest)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[request(method = "host/shutdown", response = Empty)]
pub struct ShutdownRequest {}
