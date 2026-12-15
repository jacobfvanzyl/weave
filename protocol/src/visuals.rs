//! A Visual belongs to one thread. Its event always carries useful text.
//! Only clients that render Visuals need the document itself.

use agent_client_protocol::JsonRpcRequest;
use agent_client_protocol::JsonRpcResponse;
use serde::Deserialize;
use serde::Serialize;

use crate::threads::ThreadId;

pub const FEATURE: &str = "visuals/read";
pub const MAX_HTML_BYTES: usize = 512_000;
pub const MAX_TITLE: usize = 200;
pub const MAX_TEXT: usize = 4_096;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct Visual {
    pub handle: String,
    pub revision: u32,
    pub title: String,
    /// The conclusion, with units, even when the page is unavailable.
    pub text: String,
    /// Estimated CSS height. A live document reports its own natural size.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub height: Option<u32>,
    /// SHA-256 of the exact UTF-8 HTML in this revision.
    pub sha256: String,
    pub bytes: u32,
}

/// Fetch exactly one published revision on an attached thread.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, JsonRpcRequest)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[request(method = "visuals/read", response = ReadVisualResponse)]
#[serde(rename_all = "camelCase")]
pub struct ReadVisualRequest {
    pub thread_id: ThreadId,
    pub handle: String,
    pub revision: u32,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, JsonRpcResponse)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct ReadVisualResponse {
    /// Untrusted. Render only in a Visual sandbox.
    pub html: String,
}
