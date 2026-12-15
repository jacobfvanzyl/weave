//! Permission requests and elicitations waiting on a person, and client tool calls waiting on
//! a client. Every attached client sees them, clients that attach later too. The first answer
//! counts; only its target answers a client tool call.

use serde::Deserialize;
use serde::Serialize;

use crate::Timestamp;
use crate::threads::ThreadId;

pub type PendingId = String;

/// How a pending request stopped waiting.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub enum Resolution {
    Answered,
    /// Its turn was cancelled or ended, or its thread closed; or, in a headless thread, nobody
    /// answered it in time, or everyone left first, and the thread's policy answered it.
    Cancelled,
    /// The agent withdrew it.
    Withdrawn,
}

/// A service can follow requests for the person without attaching to any thread (WVE-277).
pub const WATCH_PENDING_FEATURE: &str = "service/watchPending";

/// What needs the person. A client tool call has a target of its own.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub enum QuestionKind {
    Permission,
    Elicitation,
}

/// The reference a service needs to point a device at an outstanding request. The device
/// attaches to the root thread and matches the ID there to read and answer it.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct PendingSummary {
    pub thread_id: ThreadId,
    pub pending_id: PendingId,
    pub kind: QuestionKind,
    pub created_at: Timestamp,
    /// The latest the Host will wait, when its policy sets a deadline.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expires_at: Option<Timestamp>,
}

/// `service/watchPending`: snapshot and changes until the service connection closes.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
pub struct WatchPendingRequest {}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
pub struct WatchPendingResponse {
    pub requests: Vec<PendingSummary>,
}

/// `service/pendingChanged`: a new request or the resolution of that same request.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
pub struct PendingChangedNotification {
    pub request: PendingSummary,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resolution: Option<Resolution>,
}

weave_rpc::request!(
    WatchPendingRequest,
    "service/watchPending",
    WatchPendingResponse
);
weave_rpc::notification!(PendingChangedNotification, "service/pendingChanged");
