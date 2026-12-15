//! Schedule policy data. Native approvals belong to the Thread authority.
use serde::Deserialize;
use serde::Serialize;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "snake_case")]
pub enum ToolKind {
    Read,
    Edit,
    Delete,
    Move,
    Search,
    Execute,
    Think,
    Fetch,
    SwitchMode,
    Other,
}

/// How a thread's permission requests are answered.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct PermissionPolicy {
    /// Tool kinds approved without asking anyone.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub approve: Vec<ToolKind>,
    /// What happens to the rest.
    #[serde(default)]
    pub otherwise: Unapproved,
}

/// What happens to permission requests a policy doesn't approve.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "snake_case")]
pub enum Unapproved {
    /// Ask the attached clients, and wait for one if none is attached.
    #[default]
    Ask,
    /// Reject them, and dismiss elicitations: nobody is there to answer. The Host offers them
    /// to a person attached to the thread first, and rejects or dismisses them when nobody
    /// answers in time or nobody is attached.
    Reject,
    /// Offer the request even unattended. At the deadline reject it or dismiss the question.
    Wait,
}

impl PermissionPolicy {
    /// Ask attached clients, waiting for one when none is attached: an interactive thread.
    pub fn ask() -> Self {
        Self::default()
    }

    /// Approve `kinds` and reject the rest: nobody is there to ask.
    pub fn headless(approve: Vec<ToolKind>) -> Self {
        Self {
            approve,
            otherwise: Unapproved::Reject,
        }
    }

    /// Whether anything is answered without a client.
    pub fn is_headless(&self) -> bool {
        !self.approve.is_empty() || self.otherwise != Unapproved::Ask
    }
}
