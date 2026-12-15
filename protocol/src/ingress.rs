//! Person-owned webhook sources and routing. No secret or event body in diagnostics.
use std::path::PathBuf;

use agent_client_protocol::JsonRpcRequest;
use agent_client_protocol::JsonRpcResponse;
use serde::Deserialize;
use serde::Serialize;

use crate::Timestamp;
use crate::threads::ThreadId;

pub const FEATURE: &str = "webhooks";
pub const EDGE_FEATURE: &str = "webhook_edge";

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(
    tag = "provider",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum Source {
    Github {
        repository: String,
        repository_id: u64,
    },
    Standard,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(tag = "target", rename_all = "camelCase", deny_unknown_fields)]
pub enum Target {
    /// A native Thread. The Dispatcher resolves a named Bot to this ID at subscription.
    Native {
        thread: ThreadId,
    },
    Bot {
        bot: String,
    },
    Thread {
        host: String,
        thread: ThreadId,
    },
    Run {
        host: String,
        agent: String,
        cwd: PathBuf,
    },
    Inbox,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Rule {
    pub name: String,
    pub connection: String,
    pub event: String,
    pub destination: Target,
    pub prompt: String,
    pub max_age_seconds: u32,
    pub coalesce: bool,
}

/// Only accepted over the Dispatcher's local socket. Secret fields are write-only.
#[derive(Clone, Serialize, Deserialize, JsonRpcRequest)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[request(method="connections/configure",response=Report)]
#[serde(tag = "operation", rename_all = "camelCase", deny_unknown_fields)]
pub enum ConfigureConnection {
    EnrollEdge {
        origin: String,
        token: String,
    },
    #[serde(rename_all = "camelCase")]
    RevokeEdge {
        local_only: bool,
    },
    Publish {
        name: String,
    },
    Unpublish {
        name: String,
    },
    Add {
        name: String,
        source: Source,
    },
    Subscribe {
        rule: Rule,
        secret: String,
    },
    Rotate {
        name: String,
        secret: String,
    },
    #[serde(rename_all = "camelCase")]
    Authorize {
        name: String,
        branch: String,
        read_token: String,
        write_token: Option<String>,
        label: Option<String>,
    },
    Revoke {
        name: String,
    },
    Remove {
        name: String,
    },
}

impl std::fmt::Debug for ConfigureConnection {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ConfigureConnection")
            .finish_non_exhaustive()
    }
}

#[derive(Clone, Debug, Serialize, Deserialize, JsonRpcRequest)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[request(method="rules/change",response=Report)]
#[serde(tag = "operation", rename_all = "camelCase", deny_unknown_fields)]
pub enum ChangeRule {
    Pause {
        name: String,
    },
    Resume {
        name: String,
    },
    Remove {
        name: String,
    },
    /// Evaluate only a local fixture. Cannot enqueue a delivery.
    Preview {
        name: String,
        payload: serde_json::Value,
    },
    Rerun {
        receipt: String,
    },
}

#[derive(Clone, Debug, Serialize, Deserialize, JsonRpcRequest)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[request(method="connections/list",response=Report)]
pub struct ListConnections {}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct ConnectionStatus {
    pub name: String,
    pub source: Source,
    pub health: String,
    pub backlog: u32,
    pub retries: u32,
    pub expired: u32,
    #[serde(default)]
    pub failed: u32,
    #[serde(default)]
    pub uncertain: u32,
    #[serde(default)]
    pub rules: u32,
    #[serde(default)]
    pub paused: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub branch: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_poll: Option<Timestamp>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub retry_at: Option<Timestamp>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct RuleStatus {
    pub rule: Rule,
    pub path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub public_url: Option<String>,
    pub paused: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct Receipt {
    pub id: String,
    pub rule: String,
    pub state: String,
    pub received_at: Timestamp,
    pub expires_at: Timestamp,
    pub attempts: u32,
}

/// Last observed counts. A disconnected or locked Dispatcher cannot query the Edge.
#[derive(Clone, Default, Debug, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct EdgeStats {
    pub pending: u64,
    pub bytes: u64,
    pub oldest: Option<Timestamp>,
    pub expired: u64,
    pub rejected: u64,
    pub retries: u64,
    pub overloaded: u64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct EdgeStatus {
    pub origin: String,
    pub state: String,
    pub synced: bool,
    pub published: u32,
    pub last_sync: Option<Timestamp>,
    pub stats: EdgeStats,
}

#[derive(Clone, Debug, Serialize, Deserialize, JsonRpcResponse)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct Report {
    pub connections: Vec<ConnectionStatus>,
    pub rules: Vec<RuleStatus>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub edge: Option<EdgeStatus>,
    pub receipts: Vec<Receipt>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub preview: Option<String>,
}
