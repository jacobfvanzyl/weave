//! Target-side operations exposed only to the Dispatcher this Host joined (WVE-289).
//! The caller chooses a configured name, never a command, arguments or working directory.

use agent_client_protocol::JsonRpcRequest;
use agent_client_protocol::JsonRpcResponse;
use serde::Deserialize;
use serde::Serialize;

use crate::threads::ThreadId;

pub const FEATURE: &str = "hostOperations";

#[derive(Clone, Debug, Serialize, Deserialize, JsonRpcRequest)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[request(method = "operations/list", response = ListOperationsResponse)]
#[serde(deny_unknown_fields)]
pub struct ListOperationsRequest {}

#[derive(Clone, Debug, Serialize, Deserialize, JsonRpcResponse)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
pub struct ListOperationsResponse {
    pub operations: Vec<String>,
}

/// The Dispatcher supplies the calling Host and Thread from the authenticated link.
#[derive(Clone, Debug, Serialize, Deserialize, JsonRpcRequest)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[request(method = "operations/request", response = OperationStatus)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct OperationRequest {
    pub origin_host: String,
    pub thread_id: ThreadId,
    pub key: String,
    pub action: OperationAction,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub enum OperationAction {
    Start { name: String },
    Get,
    Cancel,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub enum OperationState {
    Running,
    Cancelling,
    Cancelled,
    Succeeded,
    Failed,
    /// The Host recorded intent but could not confirm the outcome. Never run it again.
    Unknown,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, JsonRpcResponse)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct OperationStatus {
    pub name: String,
    pub key: String,
    pub state: OperationState,
    pub output: String,
    pub truncated: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub exit_code: Option<i32>,
}
