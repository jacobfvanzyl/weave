//! Read-only Git comparisons on the Host of an attached Thread. A client chooses
//! a source, never a repository, an arbitrary revision expression or a command.

use std::path::PathBuf;

use agent_client_protocol::JsonRpcRequest;
use agent_client_protocol::JsonRpcResponse;
use serde::Deserialize;
use serde::Serialize;

use crate::threads::ThreadId;

pub const FEATURE: &str = "worktrees/review";
pub const MAX_FILES: usize = 1_000;
pub const MAX_SIDE_BYTES: usize = 400_000;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, JsonRpcRequest)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[request(method = "worktrees/review", response = ReviewResponse)]
#[serde(rename_all = "camelCase")]
pub struct ReviewRequest {
    pub thread_id: ThreadId,
    pub source: ReviewSource,
    /// A repository-relative name from the change list. Omit it to list only.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum ReviewSource {
    /// HEAD to disk, including staged and untracked files.
    Working,
    /// Merge base of the named local branch and HEAD to HEAD.
    Branch { name: String },
    /// First parent to this commit from the repository's recent history.
    Commit { oid: String },
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, JsonRpcResponse)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct ReviewResponse {
    pub repo: PathBuf,
    pub worktree: PathBuf,
    /// Full commit ids. No base for a root commit, no head in an unborn branch.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub base: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub head: Option<String>,
    pub files: Vec<ChangedFile>,
    pub truncated: bool,
    /// Available sources for the picker. Only supplied when listing changes.
    pub branches: Vec<String>,
    pub commits: Vec<ReviewCommit>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub comparison: Option<FileComparison>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct ReviewCommit {
    pub oid: String,
    pub subject: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct ChangedFile {
    pub path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub previous_path: Option<String>,
    pub kind: ChangeKind,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub enum ChangeKind {
    Added,
    Modified,
    Deleted,
    Renamed,
    Untracked,
    Conflict,
    TypeChanged,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct FileComparison {
    pub path: String,
    /// Binds this particular pair of sides to its repository and comparison.
    pub revision: String,
    pub state: ComparisonState,
    /// Missing sides are distinct from empty files. Only ready pairs have text.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub before: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub after: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub enum ComparisonState {
    Ready,
    Binary,
    TooLarge,
    Unavailable,
    Conflict,
}
