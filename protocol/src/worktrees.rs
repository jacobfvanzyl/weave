//! Git repositories on the Host's computer and their worktrees (ADR 0019).
//!
//! The Host is git-aware: a thread whose directory is in a repository says which one, which
//! worktree and which branch ([`GitLocation`]). Worktrees are the person's, beside threads
//! rather than parts of them, and a client lists, creates and removes them here: it makes a
//! worktree and then starts a thread there with `thread/create`, or removes one along with
//! its threads. New worktrees go where worktrunk puts them by default, beside the repository
//! as `<repo>.<branch>`, so worktrunk in a terminal manages the same ones. The Host never
//! removes a worktree on its own. Paths are absolute on the Host's computer and compared with
//! symlinks resolved.
//!
//! A client that isn't on the Host's computer makes a repository of its own there with
//! [`InitRepositoryRequest`], with its first files committed, as the Dispatcher makes a Bot's
//! home (WVE-178). The Host knows nothing of what the repository is for.

use std::fmt;
use std::path::PathBuf;

use agent_client_protocol::JsonRpcNotification;
use agent_client_protocol::JsonRpcRequest;
use agent_client_protocol::JsonRpcResponse;
use serde::Deserialize;
use serde::Serialize;

use crate::Empty;
use crate::threads::ThreadId;

/// The Host offers the `worktrees/*` methods, in `features`.
pub const FEATURE: &str = "worktrees";

/// The Host offers [`ListWorktreeBasesRequest`] and fresh or local-only [`CreateWorktreeRequest`]s.
pub const WORKTREE_BASES_FEATURE: &str = "worktree_bases";

/// The Host offers [`InitRepositoryRequest`], in `features`.
pub const REPOS_INIT_FEATURE: &str = "repos_init";

/// The Host offers [`CloneRepositoryRequest`] and [`CancelCloneRepositoryRequest`], in `features`.
pub const REPOS_CLONE_FEATURE: &str = "repos_clone";

/// The Host's remotes are the URL git would use, its `insteadOf` rewrites applied, with an SSH
/// remote's host the one SSH's configuration connects to and every host lowercase, so one
/// repository has one [`GitLocation::remote`] on every such Host whatever host alias a clone
/// uses (WVE-213), in `features`. A Host from before it gives the host as the URL writes it.
pub const RESOLVED_REMOTES_FEATURE: &str = "resolved_remotes";

/// Where in a git repository a thread's directory is, as the Host last read it: when the
/// thread opened, and again after each of its turns.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct GitLocation {
    /// The repository, by its primary worktree.
    pub repo: PathBuf,
    /// The worktree the directory is in: the primary one or another.
    pub worktree: PathBuf,
    /// The branch checked out there; absent when its HEAD is detached.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub branch: Option<String>,
    /// The repository's remote as a host and path, such as `github.com/owner/name`, without
    /// credentials or `.git`: `origin`, or else the first. Absent without one, or for a remote
    /// that's a path on this computer.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub remote: Option<String>,
}

/// `worktrees/list`: a repository's worktrees and the threads in each.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, JsonRpcRequest)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[request(method = "worktrees/list", response = ListWorktreesResponse)]
#[serde(rename_all = "camelCase")]
pub struct ListWorktreesRequest {
    /// Any directory in the repository.
    pub repo: PathBuf,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, JsonRpcResponse)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct ListWorktreesResponse {
    /// The repository's primary worktree.
    pub repo: PathBuf,
    /// As [`GitLocation::remote`].
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub remote: Option<String>,
    /// The branch new worktrees start from unless asked otherwise: the remote's default
    /// branch, else `main` or `master`. Absent when there's none of those.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_branch: Option<String>,
    /// The primary worktree first, then by path. Worktrees whose directory is gone are left
    /// out.
    pub worktrees: Vec<Worktree>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct Worktree {
    pub path: PathBuf,
    /// Absent when its HEAD is detached.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub branch: Option<String>,
    /// The commit checked out; absent before the first commit.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub head: Option<String>,
    /// The repository's primary worktree, which can't be removed.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub primary: bool,
    /// Staged, unstaged or untracked changes; ignored files don't count.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub changes: bool,
    /// How far its HEAD is from the default branch; absent without one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub divergence: Option<Divergence>,
    /// The branch it tracks, and how far it is from it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub upstream: Option<Upstream>,
    /// The threads the Host has a record of in it, open or not, most recently active first.
    #[serde(default)]
    pub threads: Vec<ThreadId>,
}

/// Commits one side has that the other doesn't.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct Divergence {
    /// Commits it has that the other doesn't.
    pub ahead: u32,
    /// Commits the other has that it doesn't.
    pub behind: u32,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct Upstream {
    /// Such as `origin/feature`.
    pub name: String,
    #[serde(flatten)]
    pub divergence: Divergence,
}

/// `worktrees/bases`: local and remote-tracking branches, without contacting a remote.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, JsonRpcRequest)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[request(method = "worktrees/bases", response = ListWorktreeBasesResponse)]
#[serde(rename_all = "camelCase")]
pub struct ListWorktreeBasesRequest {
    /// Any directory in the repository.
    pub repo: PathBuf,
    /// A case-insensitive substring of the branch or remote/branch.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub query: Option<String>,
    /// The previous page's `nextCursor` for the same query. Omit to start.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cursor: Option<u32>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, JsonRpcResponse)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct ListWorktreeBasesResponse {
    /// Up to 100 matches, the default branch first.
    pub branches: Vec<WorktreeBase>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub next_cursor: Option<u32>,
    /// Whether the repository has a remote named `origin`, even before its first fetch.
    pub has_origin: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct WorktreeBase {
    /// The branch name without a remote prefix, such as `feature/auth`.
    pub name: String,
    /// Absent for a local branch.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub remote: Option<String>,
    /// The full commit id as last seen in this repository.
    pub head: String,
    /// A configured remote this ref can fetch from. For a local branch this is its
    /// upstream, whose name may differ. No remote URL or credentials are sent.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fetch: Option<RemoteBranch>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct RemoteBranch {
    pub remote: String,
    pub name: String,
}

/// `worktrees/create`: a new worktree for `branch`, beside the repository as
/// `<repo>.<branch>` with the branch made safe for a path (`feature/auth` becomes
/// `weave.feature-auth`). A branch that doesn't exist is made from `base`. One that exists is
/// checked out, a branch only a remote has included, unless another worktree has it checked
/// out. The client then starts a thread there with `thread/create`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, JsonRpcRequest)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[request(method = "worktrees/create", response = CreateWorktreeResponse)]
#[serde(rename_all = "camelCase")]
pub struct CreateWorktreeRequest {
    /// Any directory in the repository.
    pub repo: PathBuf,
    pub branch: String,
    /// What a new branch starts from: a branch, tag or commit. The default branch when absent,
    /// else the primary worktree's HEAD. Refused for a branch that exists.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub base: Option<String>,
    /// Fetch `base` (an unqualified branch name, by default the remote's HEAD)
    /// from this configured remote and start a new branch there. Requires `worktree_bases`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fetch_from: Option<String>,
    /// Check out an existing local branch only. Never create it if it disappeared,
    /// even from a remote-tracking ref. Mutually exclusive with a base or fetch.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub require_local: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, JsonRpcResponse)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct CreateWorktreeResponse {
    /// The new worktree.
    pub path: PathBuf,
    pub branch: String,
    /// The branch was made for it, rather than one that existed.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub created_branch: bool,
}

/// `worktrees/remove`: remove a worktree other than the primary one. Refused while a thread
/// in it runs a turn or waits on a request (`worktree_busy`), and when it has changes
/// (`uncommitted_changes`) unless `force`. Otherwise the threads open in it close first. Their
/// journals stay, so they can still be deleted. Its branch is deleted when git counts it merged,
/// and regardless with `deleteBranch`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, JsonRpcRequest)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[request(method = "worktrees/remove", response = RemoveWorktreeResponse)]
#[serde(rename_all = "camelCase")]
pub struct RemoveWorktreeRequest {
    pub path: PathBuf,
    /// Remove it with its changes, which are lost.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub force: bool,
    /// Delete its branch even when it isn't merged, losing commits only it has.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub delete_branch: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, JsonRpcResponse)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct RemoveWorktreeResponse {
    /// The threads that were open in it, now closed.
    #[serde(default)]
    pub closed: Vec<ThreadId>,
    /// Its branch; absent when its HEAD was detached.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub branch: Option<String>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub branch_deleted: bool,
}

/// `worktrees/release`: let a worktree go before something else removes it, as
/// `weave worktrees pre-remove` asks when worktrunk does. Refused, as `worktrees/remove` is,
/// while a thread in it runs a turn or waits on a request; otherwise the threads open in it
/// close.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, JsonRpcRequest)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[request(method = "worktrees/release", response = ReleaseWorktreeResponse)]
#[serde(rename_all = "camelCase")]
pub struct ReleaseWorktreeRequest {
    pub path: PathBuf,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, JsonRpcResponse)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct ReleaseWorktreeResponse {
    /// The threads that were open in it, now closed.
    #[serde(default)]
    pub closed: Vec<ThreadId>,
}

/// `repos/init`: a directory on the Host's computer that is a git repository of its own, with
/// `files` written and committed in it. The directory, and its parents, are made if they aren't
/// there, and `git init` makes it a repository unless it's the top of one already; one inside
/// another repository's work tree is refused, as a repository of its own is asked for. If any
/// of `files` is there already, as a file, a directory or a link, none is written and nothing is
/// committed. Otherwise each is written, never over anything, and those files alone are
/// committed with `message`, as the user git's configuration names; without a `user.name` and
/// `user.email` there, they're left written but uncommitted, and the answer says so. Nothing
/// else in the directory is touched or committed.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, JsonRpcRequest)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[request(method = "repos/init", response = InitRepositoryResponse)]
#[serde(rename_all = "camelCase")]
pub struct InitRepositoryRequest {
    /// Absolute on the Host's computer, or under its user's home as `~/…`.
    pub path: PathBuf,
    /// Relative to the directory, within it: no `..`, no `.git`, each once.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub files: Vec<RepositoryFile>,
    /// The commit message for `files`, which needs one.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub message: String,
}

/// A file [`InitRepositoryRequest`] writes, as UTF-8 text.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct RepositoryFile {
    pub path: PathBuf,
    pub text: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, JsonRpcResponse)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct InitRepositoryResponse {
    /// The directory, absolute, with symlinks resolved.
    pub path: PathBuf,
    /// It wasn't there, and was made.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub created: bool,
    /// It wasn't the top of a repository, and is one now.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub initialized: bool,
    /// What became of the files; absent when none were named.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub files: Option<FilesMade>,
}

/// What became of the files [`InitRepositoryRequest`] named.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(tag = "state", rename_all = "camelCase")]
pub enum FilesMade {
    /// This one of them was there already, so none was written.
    Kept { file: PathBuf },
    /// Written, and committed on their own.
    Committed,
    /// Written, but not committed, for this reason.
    Uncommitted { why: String },
}

/// One-shot HTTPS credentials for [`CloneRepositoryRequest`], supplied by the Dispatcher from
/// its credential store for that clone alone and never written to disk or logged.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct CloneCredential {
    pub username: String,
    pub password: String,
}

impl fmt::Debug for CloneCredential {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("CloneCredential")
            .field("username", &self.username)
            .field("password", &"[redacted]")
            .finish()
    }
}

/// `repos/clone`: clone a git repository onto this Host's computer (WVE-217). Generic — the Host
/// knows nothing of Projects or Bots. Runs `git clone --progress` without terminal or SSH prompts,
/// cleans up any directory it created if the clone fails or is cancelled, and reports progress via
/// [`CloneRepositoryProgressNotification`] when `cloneId` is given.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, JsonRpcRequest)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[request(method = "repos/clone", response = CloneRepositoryResponse)]
#[serde(rename_all = "camelCase")]
pub struct CloneRepositoryRequest {
    /// Client-chosen id used on [`CloneRepositoryProgressNotification`] and
    /// [`CancelCloneRepositoryRequest`].
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub clone_id: Option<String>,
    /// Clone URL (for example `https://github.com/owner/repo.git` or `git@github.com:owner/repo.git`).
    pub url: String,
    /// Destination directory on this Host, absolute or under `~`. Must not be inside another
    /// repository or already contain files.
    pub path: PathBuf,
    /// Optional one-shot HTTPS credentials; accepted only from the Dispatcher this Host joined
    /// or a local client, and only for `https://` URLs.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub credential: Option<CloneCredential>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, JsonRpcResponse)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct CloneRepositoryResponse {
    /// The cloned repository's primary worktree, absolute with symlinks resolved.
    pub path: PathBuf,
    /// The repository's resolved remote identity, as [`GitLocation::remote`].
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub remote: Option<String>,
    /// The branch checked out after cloning; absent if detached.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub branch: Option<String>,
}

/// `repos/cloneCancel`: cancel an in-flight [`CloneRepositoryRequest`] on this Host.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, JsonRpcRequest)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[request(method = "repos/cloneCancel", response = Empty)]
#[serde(rename_all = "camelCase")]
pub struct CancelCloneRepositoryRequest {
    pub clone_id: String,
}

/// `repos/cloneProgress`: progress update while a [`CloneRepositoryRequest`] is running.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, JsonRpcNotification)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[notification(method = "repos/cloneProgress")]
#[serde(rename_all = "camelCase")]
pub struct CloneRepositoryProgressNotification {
    pub clone_id: String,
    /// Parsed git phase (for example `counting`, `compressing`, `receiving`, `resolving`, `updating`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub phase: Option<String>,
    /// Completion percentage `0..=100` when git reports one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub percent: Option<u8>,
    /// Human-readable progress line from git.
    pub message: String,
}
