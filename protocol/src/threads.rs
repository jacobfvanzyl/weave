//! Identity shared by Session layouts, native Thread routing and schedules.
use std::path::PathBuf;

use crate::worktrees::GitLocation;
use serde::Deserialize;
use serde::Serialize;

#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(transparent)]
pub struct ThreadId(pub String);

impl ThreadId {
    pub fn new(id: impl Into<String>) -> Self {
        Self(id.into())
    }
}

impl std::fmt::Display for ThreadId {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

impl AsRef<str> for ThreadId {
    fn as_ref(&self) -> &str {
        &self.0
    }
}

/// The location used to match an inbox item to a Project.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
pub struct ThreadListing {
    pub cwd: PathBuf,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub git: Option<GitLocation>,
}

pub fn is_weave_id(id: &ThreadId) -> bool {
    id.0.strip_prefix("wt-").is_some_and(|s| {
        s.len() == 22
            && s.bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
    })
}
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub enum TurnState {
    /// Its prompt waits in the thread's queue.
    Queued,
    Running,
    /// It runs, and a permission request or elicitation in it waits for a person.
    Waiting,
    /// It ended as the agent meant it to (`end_turn`).
    Ended,
    /// It stopped short: the agent's token limit, a refusal, too many model requests.
    Stopped,
    Cancelled,
    /// It failed, or ended unexplained.
    Failed,
    /// The Host stopped or crashed while it ran (WVE-144). A headless thread continues it in a
    /// turn of its own.
    Interrupted,
}

impl TurnState {
    /// Whether the turn is over.
    pub fn is_over(self) -> bool {
        matches!(
            self,
            Self::Ended | Self::Stopped | Self::Cancelled | Self::Failed | Self::Interrupted
        )
    }
}
impl From<&str> for ThreadId {
    fn from(id: &str) -> Self {
        Self::new(id)
    }
}
impl From<String> for ThreadId {
    fn from(id: String) -> Self {
        Self::new(id)
    }
}
