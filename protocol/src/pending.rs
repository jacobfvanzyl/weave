//! Permission requests and elicitations waiting on a person, and client tool calls waiting on
//! a client. Every attached client sees them, clients that attach later too. The first answer
//! counts; only its target answers a client tool call.

use agent_client_protocol::JsonRpcNotification;
use agent_client_protocol::JsonRpcRequest;
use agent_client_protocol::JsonRpcResponse;
use agent_client_protocol::v1::schema::CreateElicitationRequest;
use agent_client_protocol::v1::schema::CreateElicitationResponse;
use agent_client_protocol::v1::schema::RequestPermissionRequest;
use agent_client_protocol::v1::schema::RequestPermissionResponse;
use serde::Deserialize;
use serde::Serialize;
use serde_json::Map;
use serde_json::Value;

use crate::Empty;
use crate::Timestamp;
use crate::hello::ClientId;
use crate::threads::ThreadId;
use crate::tools::ClientToolResult;

pub type PendingId = String;

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct PendingRequest {
    pub id: PendingId,
    /// The thread it's for, the root or a subagent thread, when it's for one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thread_id: Option<ThreadId>,
    pub created_at: Timestamp,
    #[serde(flatten)]
    pub request: PendingKind,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum PendingKind {
    Permission {
        request: RequestPermissionRequest,
    },
    Elicitation {
        request: CreateElicitationRequest,
    },
    /// A client tool call ([`crate::tools`]) for the client `target`, the only one that may
    /// answer it.
    ClientTool {
        tool: String,
        arguments: Map<String, Value>,
        target: ClientId,
    },
}

/// `pending/added`: a request now waits in an attached thread.
#[derive(Clone, Debug, Serialize, Deserialize, JsonRpcNotification)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[notification(method = "pending/added")]
#[serde(rename_all = "camelCase")]
pub struct PendingAddedNotification {
    pub thread_id: ThreadId,
    pub pending: PendingRequest,
}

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

/// `pending/resolved`: a request no longer waits.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, JsonRpcNotification)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[notification(method = "pending/resolved")]
#[serde(rename_all = "camelCase")]
pub struct PendingResolvedNotification {
    pub thread_id: ThreadId,
    pub pending_id: PendingId,
    pub outcome: Resolution,
    /// The client that answered.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub by: Option<ClientId>,
}

/// `pending/answer`: answer a pending request, with the response for its kind. The first
/// answer goes to the agent; later ones fail with [`crate::errors::ALREADY_RESOLVED`].
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, JsonRpcRequest)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[request(method = "pending/answer", response = Empty)]
#[serde(rename_all = "camelCase")]
pub struct AnswerPendingRequest {
    pub thread_id: ThreadId,
    pub pending_id: PendingId,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub permission: Option<RequestPermissionResponse>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub elicitation: Option<CreateElicitationResponse>,
    /// A client tool call's result, from its target only; anyone else's answer fails with
    /// [`crate::errors::NOT_TARGET`].
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub client_tool: Option<ClientToolResult>,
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
#[derive(Clone, Debug, Serialize, Deserialize, JsonRpcRequest)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[request(method = "service/watchPending", response = WatchPendingResponse)]
pub struct WatchPendingRequest {}

#[derive(Clone, Debug, Serialize, Deserialize, JsonRpcResponse)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
pub struct WatchPendingResponse {
    pub requests: Vec<PendingSummary>,
}

/// `service/pendingChanged`: a new request or the resolution of that same request.
#[derive(Clone, Debug, Serialize, Deserialize, JsonRpcNotification)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[notification(method = "service/pendingChanged")]
pub struct PendingChangedNotification {
    pub request: PendingSummary,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resolution: Option<Resolution>,
}
