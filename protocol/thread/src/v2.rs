// Generated from protocol/thread/v2.ts by npm run generate --prefix durable.
use serde::Deserialize;
use serde::Serialize;

#[cfg(feature = "schema")]
use crate::MAX_SAFE;
use crate::safe_integer;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct Frame {
    pub protocol: Protocol,
    pub thread_id: String,
    pub body: Body,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub enum Protocol {
    #[serde(rename = "weave.thread.v2")]
    V2,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct Cursor {
    pub generation: String,
    #[serde(deserialize_with = "safe_integer")]
    #[cfg_attr(feature = "schema", schemars(range(max = MAX_SAFE)))]
    pub entry_id: u64,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum Body {
    Attach {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        after: Option<Cursor>,
    },
    Command {
        generation: String,
        key: String,
        turn_id: String,
        action: Action,
    },
    Manage {
        generation: String,
        key: String,
        change: Change,
    },
    /// Paired owner only. Private, connection-local responses never enter the transcript.
    Resource {
        generation: String,
        key: String,
        action: ResourceAction,
    },
    ResourceResult {
        key: String,
        result: Box<ResourceResult>,
    },
    Accepted {
        key: String,
    },
    Rejected {
        key: String,
        reason: Rejection,
    },
    ResetRequired {
        head: Cursor,
    },
    Entry {
        cursor: Cursor,
        item: Item,
    },
    /// Completes attach and replaces the entire live view, even at the same head.
    State {
        head: Cursor,
        closed: bool,
        home: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        template: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        application: Option<ApplicationRef>,
        active: Option<String>,
        pending: Option<String>,
        queued: Vec<Queued>,
        partial: String,
    },
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub enum Rejection {
    StaleGeneration,
    KeyConflict,
    StaleTurn,
    RequestClosed,
    Forbidden,
    InferenceBlocked,
    Invalid,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum Queued {
    Input { turn_id: String, text: String },
    Steer { turn_id: String, text: String },
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum Item {
    Input {
        turn_id: String,
        text: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        attachments: Option<Vec<Attachment>>,
    },
    Steer {
        turn_id: String,
        text: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        attachments: Option<Vec<Attachment>>,
    },
    /// In conversation order, belongs to the preceding input.
    Assistant { text: String },
    Question {
        turn_id: String,
        request_id: String,
        question: String,
    },
    Answer {
        turn_id: String,
        request_id: String,
        answer: Answer,
    },
    ToolProposed {
        turn_id: String,
        tool: String,
        call_id: String,
        summary: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        approval_id: Option<String>,
    },
    ToolStarted {
        turn_id: String,
        call_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        process_id: Option<String>,
    },
    ToolEnded {
        turn_id: String,
        call_id: String,
        outcome: ToolOutcome,
        content: Vec<Content>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        visual: Option<Box<Visual>>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        edit: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        media: Option<Attachment>,
    },
    TurnEnded {
        turn_id: String,
        outcome: TurnOutcome,
    },
}

/// Immutable metadata. The original entry and an owner proof are required for bytes.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct Visual {
    pub handle: String,
    #[serde(deserialize_with = "safe_integer")]
    #[cfg_attr(feature = "schema", schemars(range(max = MAX_SAFE)))]
    pub revision: u64,
    pub title: String,
    pub text: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub height: Option<u64>,
    #[serde(deserialize_with = "safe_integer")]
    #[cfg_attr(feature = "schema", schemars(range(max = MAX_SAFE)))]
    pub bytes: u64,
    pub sha256: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct Attachment {
    pub id: String,
    pub media_type: String,
    pub name: String,
    #[serde(deserialize_with = "safe_integer")]
    #[cfg_attr(feature = "schema", schemars(range(max = MAX_SAFE)))]
    pub bytes: u64,
}

/// A complete, independently granted combination. A null Computer uses placement policy.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct ResourceOption {
    pub id: String,
    pub tree: String,
    pub label: String,
    pub directory: String,
    pub environment: Option<String>,
    pub version: Option<String>,
    pub profile: Option<String>,
    pub computer: Option<String>,
}

/// Only visible to a paired owner. Revision covers the selection and offered combinations.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct ResourceChoices {
    pub revision: String,
    pub source: ResourceSource,
    pub selected: Option<String>,
    pub inherited: Option<String>,
    pub options: Vec<ResourceOption>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub enum ResourceSource {
    Default,
    Session,
    Thread,
    Unavailable,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum ResourceAction {
    Resources {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        tree: Option<String>,
    },
    Visual {
        #[serde(deserialize_with = "safe_integer")]
        #[cfg_attr(feature = "schema", schemars(range(max = MAX_SAFE)))]
        entry_id: u64,
        handle: String,
        #[serde(deserialize_with = "safe_integer")]
        #[cfg_attr(feature = "schema", schemars(range(max = MAX_SAFE)))]
        revision: u64,
        sha256: String,
    },
    Attachment {
        #[serde(deserialize_with = "safe_integer")]
        #[cfg_attr(feature = "schema", schemars(range(max = MAX_SAFE)))]
        entry_id: u64,
        id: String,
        #[serde(deserialize_with = "safe_integer")]
        #[cfg_attr(feature = "schema", schemars(range(max = MAX_SAFE)))]
        offset: u64,
    },
    Upload {
        id: String,
        media_type: String,
        name: String,
        #[serde(deserialize_with = "safe_integer")]
        #[cfg_attr(feature = "schema", schemars(range(max = MAX_SAFE)))]
        offset: u64,
        #[serde(deserialize_with = "safe_integer")]
        #[cfg_attr(feature = "schema", schemars(range(max = MAX_SAFE)))]
        size: u64,
        data: String,
    },
    Tree {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        expected: Option<String>,
    },
    Related {},
    Directory {
        path: String,
        hidden: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        expected: Option<String>,
    },
    File {
        path: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        ticket: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        expected: Option<String>,
    },
    Edit {
        #[serde(deserialize_with = "safe_integer")]
        #[cfg_attr(feature = "schema", schemars(range(max = MAX_SAFE)))]
        entry_id: u64,
    },
    Changes {
        source: ReviewSource,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        path: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        expected: Option<String>,
    },
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum ResourceResult {
    Resources {
        choices: ResourceChoices,
    },
    Unavailable {},
    Visual {
        html: String,
    },
    Attachment {
        data: String,
    },
    Upload {
        #[serde(deserialize_with = "safe_integer")]
        #[cfg_attr(feature = "schema", schemars(range(max = MAX_SAFE)))]
        next: u64,
    },
    Related {
        parent: Option<String>,
        children: Vec<String>,
    },
    Directory {
        directories: Vec<String>,
        files: Vec<String>,
        truncated: bool,
    },
    Tree {
        tree: String,
        directory: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        repo: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        branch: Option<String>,
    },
    File {
        path: String,
        #[serde(deserialize_with = "safe_integer")]
        #[cfg_attr(feature = "schema", schemars(range(max = MAX_SAFE)))]
        size: u64,
        revision: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        ticket: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        data: Option<String>,
    },
    Edit {
        path: String,
        before: String,
        after: String,
    },
    Changes {
        review: Box<Review>,
    },
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum ReviewSource {
    Working {},
    Branch { name: String },
    Commit { oid: String },
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub enum ChangeKind {
    Added,
    Deleted,
    Modified,
    Renamed,
    Untracked,
    TypeChanged,
    Conflict,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct ChangedFile {
    pub path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub previous_path: Option<String>,
    pub kind: ChangeKind,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct ReviewCommit {
    pub oid: String,
    pub subject: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub enum ComparisonState {
    Ready,
    Binary,
    TooLarge,
    Unavailable,
    Conflict,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct FileComparison {
    pub path: String,
    pub revision: String,
    pub state: ComparisonState,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub before: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub after: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct Review {
    pub repo: String,
    pub worktree: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub base: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub head: Option<String>,
    pub files: Vec<ChangedFile>,
    pub truncated: bool,
    pub branches: Vec<String>,
    pub commits: Vec<ReviewCommit>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub comparison: Option<FileComparison>,
}

/// Queueing reserves the caller's turn ID. A steer targets exactly one running turn.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum Action {
    Submit { prompt: Vec<Content> },
    Steer { prompt: Vec<Content> },
    Answer { request_id: String, answer: Answer },
    Cancel {},
}

/// Only public, replayable material belongs in a Thread. References grant no access.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum Content {
    Text { text: String },
    Attachment { id: String, media_type: String },
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum Answer {
    Text { text: String },
    Decision { allow: bool },
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub enum ToolOutcome {
    Succeeded,
    Failed,
    Cancelled,
    /// Execution may have taken effect. Never automatically repeat it.
    Unknown,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum TurnOutcome {
    Completed {},
    Cancelled {},
    Failed { message: String },
    Interrupted {},
}

/// Owner-only changes are independent of any turn.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum Change {
    UseResources {
        choice: String,
        expected: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        tree: Option<String>,
    },
    SetHome {
        session_id: String,
    },
    DetachHome {},
    UseTemplate {
        template: String,
        expected: Option<String>,
    },
    Close {},
}

/// A portable request for capabilities. Names here never grant access.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct TemplateDefinition {
    pub instructions: String,
    pub provider: String,
    pub model_id: String,
    pub tools: Vec<String>,
    pub environment: Option<String>,
    pub compute: Option<String>,
    #[serde(deserialize_with = "safe_integer")]
    #[cfg_attr(feature = "schema", schemars(range(max = MAX_SAFE)))]
    pub requests: u64,
    #[serde(deserialize_with = "safe_integer")]
    #[cfg_attr(feature = "schema", schemars(range(max = MAX_SAFE)))]
    pub tokens: u64,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct ApplicationRef {
    pub application: String,
    pub binding: String,
    #[serde(deserialize_with = "safe_integer")]
    #[cfg_attr(feature = "schema", schemars(range(max = MAX_SAFE)))]
    pub version: u64,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct TemplateVersion {
    pub id: String,
    pub definition: TemplateDefinition,
}

/// Separate authenticated directory channel. No Thread has to exist yet.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct NamedThread {
    pub thread_id: String,
    pub name: String,
}

/// The owner's directory projection. A decision is a locator, never permission to act.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct ThreadOverview {
    pub thread_id: String,
    pub bot: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub can_turn_into_bot: Option<bool>,
    pub title: Option<String>,
    #[serde(deserialize_with = "safe_integer")]
    #[cfg_attr(feature = "schema", schemars(range(max = MAX_SAFE)))]
    pub updated_at: u64,
    pub activity: ThreadActivity,
    pub decision: Option<DecisionRef>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub enum ThreadActivity {
    Idle,
    Running,
    Closed,
    Waiting,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct DecisionRef {
    pub generation: String,
    pub request_id: String,
    pub kind: DecisionKind,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub enum DecisionKind {
    Question,
    Approval,
}

/// Legacy projections address one Working Tree. New Projects are optional groups.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct CloudProject {
    pub id: String,
    pub name: String,
    #[serde(deserialize_with = "safe_integer")]
    #[cfg_attr(feature = "schema", schemars(range(max = MAX_SAFE)))]
    pub created_at: u64,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct ProjectThread {
    pub project: String,
    pub thread_id: String,
}

/// Repository controls belong to the paired person. No bearer, local path or arbitrary URL.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum GitAction {
    Status {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        offset: Option<u64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        revision: Option<String>,
    },
    Diff {
        path: String,
        revision: String,
        head: Option<String>,
    },
    Github {
        repository: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        branch: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        keep_local: Option<bool>,
    },
    Commit {
        message: String,
        author: String,
        email: String,
        revision: String,
    },
    Branch {
        name: String,
        revision: String,
    },
    Switch {
        name: String,
        revision: String,
    },
    Pull {
        revision: String,
    },
    Push {
        revision: String,
    },
    Review {
        approval: String,
        #[serde(deserialize_with = "safe_integer")]
        #[cfg_attr(feature = "schema", schemars(range(max = MAX_SAFE)))]
        offset: u64,
    },
    Apply {
        approval: String,
    },
    Abandon {
        approval: String,
    },
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub enum GitIntent {
    Github,
    Commit,
    Branch,
    Switch,
    Pull,
    Push,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub enum GitChange {
    Add,
    Replace,
    Delete,
    Mode,
    Keep,
    Exclude,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub enum GitAccess {
    Public,
    Read,
    Write,
    Revoked,
    Local,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct GitLine {
    pub path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub commit: Option<String>,
    pub action: GitChange,
    #[serde(deserialize_with = "safe_integer")]
    #[cfg_attr(feature = "schema", schemars(range(max = MAX_SAFE)))]
    pub size: u64,
    pub executable: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct GitRef {
    pub name: String,
    pub head: Option<String>,
    pub upstream: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct GitRevision {
    #[serde(deserialize_with = "safe_integer")]
    #[cfg_attr(feature = "schema", schemars(range(max = MAX_SAFE)))]
    pub revision: u64,
    pub revision_id: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct GitReview {
    pub approval: String,
    pub intent: GitIntent,
    pub repository: Option<String>,
    pub branch: String,
    pub current: Option<String>,
    pub target: Option<String>,
    pub base: GitRevision,
    pub message: String,
    pub author: Option<String>,
    pub email: Option<String>,
    #[serde(deserialize_with = "safe_integer")]
    #[cfg_attr(feature = "schema", schemars(range(max = MAX_SAFE)))]
    pub additions: u64,
    #[serde(deserialize_with = "safe_integer")]
    #[cfg_attr(feature = "schema", schemars(range(max = MAX_SAFE)))]
    pub replacements: u64,
    #[serde(deserialize_with = "safe_integer")]
    #[cfg_attr(feature = "schema", schemars(range(max = MAX_SAFE)))]
    pub deletions: u64,
    #[serde(deserialize_with = "safe_integer")]
    #[cfg_attr(feature = "schema", schemars(range(max = MAX_SAFE)))]
    pub excluded: u64,
    pub keep_local: bool,
    #[serde(deserialize_with = "safe_integer")]
    #[cfg_attr(feature = "schema", schemars(range(max = MAX_SAFE)))]
    pub kept: u64,
    #[serde(deserialize_with = "safe_integer")]
    #[cfg_attr(feature = "schema", schemars(range(max = MAX_SAFE)))]
    pub bytes: u64,
    #[serde(deserialize_with = "safe_integer")]
    #[cfg_attr(feature = "schema", schemars(range(max = MAX_SAFE)))]
    pub commits: u64,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct GitSummary {
    pub branch: GitRef,
    pub branches: Vec<GitRef>,
    pub repository: Option<String>,
    pub access: GitAccess,
    pub linked: bool,
    #[serde(deserialize_with = "safe_integer")]
    #[cfg_attr(feature = "schema", schemars(range(max = MAX_SAFE)))]
    pub ahead: u64,
    pub base: GitRevision,
    #[serde(deserialize_with = "safe_integer")]
    #[cfg_attr(feature = "schema", schemars(range(max = MAX_SAFE)))]
    pub changes: u64,
    pub pending: Option<String>,
    pub author: Option<String>,
    pub email: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum GitResult {
    Status {
        summary: Box<GitSummary>,
        entries: Vec<GitLine>,
        next: Option<u64>,
    },
    Diff {
        path: String,
        revision: String,
        patch: String,
        binary: bool,
        limited: bool,
    },
    Review {
        review: Box<GitReview>,
        entries: Vec<GitLine>,
        next: Option<u64>,
    },
    Progress {
        approval: String,
        phase: String,
        #[serde(deserialize_with = "safe_integer")]
        #[cfg_attr(feature = "schema", schemars(range(max = MAX_SAFE)))]
        completed: u64,
        #[serde(deserialize_with = "safe_integer")]
        #[cfg_attr(feature = "schema", schemars(range(max = MAX_SAFE)))]
        total: u64,
    },
    Done {
        intent: GitIntent,
        approval: String,
        branch: String,
        head: Option<String>,
        base: GitRevision,
    },
    Abandoned {
        approval: String,
    },
    Refused {
        reason: String,
        retryable: bool,
    },
}

/// Authority of one external connection. Every session using it shares its allowance.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub enum ComputePermission {
    Inspect,
    Logs,
    Run,
    Background,
    Stop,
    Terminal,
    Control,
    ReadFiles,
    EditFiles,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct ComputePolicy {
    pub computers: Vec<String>,
    pub permissions: Vec<ComputePermission>,
    pub tree_access: TreeAccess,
    #[serde(deserialize_with = "safe_integer")]
    #[cfg_attr(feature = "schema", schemars(range(max = MAX_SAFE)))]
    pub expires_at: u64,
    #[serde(deserialize_with = "safe_integer")]
    #[cfg_attr(feature = "schema", schemars(range(max = MAX_SAFE)))]
    pub max_concurrent: u64,
    #[serde(deserialize_with = "safe_integer")]
    #[cfg_attr(feature = "schema", schemars(range(max = MAX_SAFE)))]
    pub max_seconds: u64,
    #[serde(deserialize_with = "safe_integer")]
    #[cfg_attr(feature = "schema", schemars(range(max = MAX_SAFE)))]
    pub max_runs: u64,
    #[serde(deserialize_with = "safe_integer")]
    #[cfg_attr(feature = "schema", schemars(range(max = MAX_SAFE)))]
    pub budget_micros: u64,
    pub automatic: bool,
    pub allow_metered: bool,
    pub trust_shared: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub enum TreeAccess {
    None,
    Read,
    Write,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub enum ComputeGrantState {
    Active,
    Revoked,
    Expired,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct ComputeGrant {
    pub id: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub personal: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sign_in_until: Option<u64>,
    pub project: String,
    pub project_name: String,
    pub tree: String,
    #[serde(deserialize_with = "safe_integer")]
    #[cfg_attr(feature = "schema", schemars(range(max = MAX_SAFE)))]
    pub version: u64,
    #[serde(deserialize_with = "safe_integer")]
    #[cfg_attr(feature = "schema", schemars(range(max = MAX_SAFE)))]
    pub created_at: u64,
    pub state: ComputeGrantState,
    pub policy: ComputePolicy,
    #[serde(deserialize_with = "safe_integer")]
    #[cfg_attr(feature = "schema", schemars(range(max = MAX_SAFE)))]
    pub admitted: u64,
    #[serde(deserialize_with = "safe_integer")]
    #[cfg_attr(feature = "schema", schemars(range(max = MAX_SAFE)))]
    pub reserved_micros: u64,
    #[serde(deserialize_with = "safe_integer")]
    #[cfg_attr(feature = "schema", schemars(range(max = MAX_SAFE)))]
    pub active: u64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub enum ComputeBilling {
    Fixed,
    Simulated,
    Metered,
}

/// Immutable details for one owner decision. No device, client or provider credentials.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct ComputeReview {
    pub id: String,
    pub approval: String,
    pub grant: String,
    #[serde(deserialize_with = "safe_integer")]
    #[cfg_attr(feature = "schema", schemars(range(max = MAX_SAFE)))]
    pub version: u64,
    pub name: String,
    pub project: String,
    pub project_name: String,
    pub tree: String,
    pub directory: String,
    #[serde(deserialize_with = "safe_integer")]
    #[cfg_attr(feature = "schema", schemars(range(max = MAX_SAFE)))]
    pub revision: u64,
    pub computer: String,
    pub environment: String,
    pub profile: String,
    pub command: String,
    pub background: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub terminal_control: Option<bool>,
    #[serde(deserialize_with = "safe_integer")]
    #[cfg_attr(feature = "schema", schemars(range(max = MAX_SAFE)))]
    pub limit_ms: u64,
    #[serde(deserialize_with = "safe_integer")]
    #[cfg_attr(feature = "schema", schemars(range(max = MAX_SAFE)))]
    pub cost_micros: u64,
    pub billing: ComputeBilling,
    pub monthly_limit_micros: Option<u64>,
    pub shared: bool,
    #[serde(deserialize_with = "safe_integer")]
    #[cfg_attr(feature = "schema", schemars(range(max = MAX_SAFE)))]
    pub created_at: u64,
    #[serde(deserialize_with = "safe_integer")]
    #[cfg_attr(feature = "schema", schemars(range(max = MAX_SAFE)))]
    pub expires_at: u64,
}

/// Public enrollment from a Host. Only a paired owner can add it to this installation.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct ComputerRegistration {
    pub id: String,
    pub origin: String,
    pub public_key: String,
    pub os: String,
    pub arch: String,
    pub tools: Vec<String>,
    pub hardware: Vec<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct RegisteredComputer {
    pub registration: ComputerRegistration,
    #[serde(deserialize_with = "safe_integer")]
    #[cfg_attr(feature = "schema", schemars(range(max = MAX_SAFE)))]
    pub registered_at: u64,
    pub last_connected: Option<u64>,
    pub online: bool,
    pub revoked: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum ComputeAction {
    Lookup {
        code: String,
    },
    Link {
        request: String,
        name: String,
    },
    Register {
        registration: ComputerRegistration,
    },
    Computers {},
    Unregister {
        id: String,
        public_key: String,
    },
    Reconnect {
        id: String,
    },
    Issue {
        name: String,
        project: String,
        fingerprint: String,
        policy: ComputePolicy,
    },
    Connect {
        name: String,
        project: String,
        request: String,
        policy: ComputePolicy,
    },
    Grants {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        before: Option<u64>,
    },
    Grant {
        id: String,
    },
    Narrow {
        id: String,
        #[serde(deserialize_with = "safe_integer")]
        #[cfg_attr(feature = "schema", schemars(range(max = MAX_SAFE)))]
        version: u64,
        policy: ComputePolicy,
    },
    Revoke {
        id: String,
    },
    Approvals {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        before: Option<u64>,
    },
    Decide {
        id: String,
        approval: String,
        allow: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        allow_control: Option<bool>,
    },
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum ComputeResult {
    LinkRequest {
        request: String,
        name: String,
        callback: String,
        #[serde(deserialize_with = "safe_integer")]
        #[cfg_attr(feature = "schema", schemars(range(max = MAX_SAFE)))]
        expires_at: u64,
    },
    Computers {
        computers: Vec<RegisteredComputer>,
    },
    Grants {
        grants: Vec<ComputeGrant>,
        before: Option<u64>,
    },
    Grant {
        grant: Box<ComputeGrant>,
    },
    Approvals {
        approvals: Vec<ComputeReview>,
        before: Option<u64>,
    },
    Decision {
        id: String,
        allow: bool,
    },
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum CommandAction {
    Inventory {},
    Attachments {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        computer: Option<String>,
    },
    Attach {
        computer: String,
        tree: String,
        key: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        revision: Option<u64>,
    },
    Detach {
        computer: String,
        tree: String,
        key: String,
    },
    Exec {
        computer: String,
        command: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        key: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pty: Option<bool>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        tree: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        revision: Option<u64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        wait_ms: Option<u64>,
    },
    Commands {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        computer: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        before: Option<u64>,
    },
    Status {
        id: String,
    },
    Wait {
        id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        wait_ms: Option<u64>,
    },
    Output {
        id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        cursor: Option<u64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        screen: Option<bool>,
    },
    Stop {
        id: String,
        key: String,
    },
    Input {
        id: String,
        key: String,
        #[serde(deserialize_with = "safe_integer")]
        #[cfg_attr(feature = "schema", schemars(range(max = MAX_SAFE)))]
        epoch: u64,
        text: String,
    },
    Resize {
        id: String,
        key: String,
        #[serde(deserialize_with = "safe_integer")]
        #[cfg_attr(feature = "schema", schemars(range(max = MAX_SAFE)))]
        epoch: u64,
        #[serde(deserialize_with = "safe_integer")]
        #[cfg_attr(feature = "schema", schemars(range(max = MAX_SAFE)))]
        columns: u64,
        #[serde(deserialize_with = "safe_integer")]
        #[cfg_attr(feature = "schema", schemars(range(max = MAX_SAFE)))]
        rows: u64,
    },
    Handoff {
        id: String,
        key: String,
        #[serde(deserialize_with = "safe_integer")]
        #[cfg_attr(feature = "schema", schemars(range(max = MAX_SAFE)))]
        epoch: u64,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        thread_id: Option<String>,
    },
    Extend {
        id: String,
        key: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        hours: Option<u64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        keep_alive: Option<bool>,
    },
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct NamedComputer {
    pub id: String,
    pub os: String,
    pub arch: String,
    pub managed: bool,
    pub available: bool,
    pub limit_cents: Option<u64>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct TreeAttachment {
    pub computer: String,
    pub tree: String,
    pub name: String,
    #[serde(deserialize_with = "safe_integer")]
    #[cfg_attr(feature = "schema", schemars(range(max = MAX_SAFE)))]
    pub revision: u64,
    pub explicit: bool,
    pub busy: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct CommandInfo {
    pub id: String,
    pub name: String,
    pub computer: String,
    pub tree: Option<String>,
    pub revision: Option<u64>,
    pub published: Option<u64>,
    pub pty: bool,
    pub state: ProcessState,
    pub exit_code: Option<u64>,
    #[serde(deserialize_with = "safe_integer")]
    #[cfg_attr(feature = "schema", schemars(range(max = MAX_SAFE)))]
    pub created_at: u64,
    pub started_at: Option<u64>,
    pub deadline: Option<u64>,
    pub controller: Option<String>,
    #[serde(deserialize_with = "safe_integer")]
    #[cfg_attr(feature = "schema", schemars(range(max = MAX_SAFE)))]
    pub epoch: u64,
    pub detail: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum CommandResult {
    Inventory {
        computers: Vec<NamedComputer>,
    },
    Attachments {
        attachments: Vec<TreeAttachment>,
    },
    Attached {
        attachment: TreeAttachment,
    },
    Detached {
        computer: String,
        tree: String,
    },
    Commands {
        commands: Vec<CommandInfo>,
        before: Option<u64>,
    },
    Execution {
        info: Box<CommandInfo>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        key: Option<String>,
        output: Vec<ProcessChunk>,
        #[serde(deserialize_with = "safe_integer")]
        #[cfg_attr(feature = "schema", schemars(range(max = MAX_SAFE)))]
        next: u64,
        gap: bool,
        screen: Option<String>,
    },
    Waiting {
        id: String,
        message: String,
    },
    Refused {
        message: String,
    },
}

/// Project membership never grants access to files or Computers.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct TreeGroup {
    pub id: String,
    pub name: String,
    #[serde(deserialize_with = "safe_integer")]
    #[cfg_attr(feature = "schema", schemars(range(max = MAX_SAFE)))]
    pub created_at: u64,
    #[serde(deserialize_with = "safe_integer")]
    #[cfg_attr(feature = "schema", schemars(range(max = MAX_SAFE)))]
    pub version: u64,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct HostedTree {
    pub id: String,
    pub name: String,
    #[serde(deserialize_with = "safe_integer")]
    #[cfg_attr(feature = "schema", schemars(range(max = MAX_SAFE)))]
    pub created_at: u64,
    pub project: Option<String>,
    #[serde(deserialize_with = "safe_integer")]
    #[cfg_attr(feature = "schema", schemars(range(max = MAX_SAFE)))]
    pub version: u64,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct TreeLink {
    pub thread_id: String,
    pub tree: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum TreeLibraryAction {
    List {},
    Head {
        tree: String,
    },
    CreateProject {
        key: String,
        name: String,
    },
    RenameProject {
        key: String,
        project: String,
        name: String,
        #[serde(deserialize_with = "safe_integer")]
        #[cfg_attr(feature = "schema", schemars(range(max = MAX_SAFE)))]
        expected: u64,
    },
    RemoveProject {
        key: String,
        project: String,
        #[serde(deserialize_with = "safe_integer")]
        #[cfg_attr(feature = "schema", schemars(range(max = MAX_SAFE)))]
        expected: u64,
    },
    CreateTree {
        key: String,
        name: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        project: Option<String>,
    },
    ForkTree {
        key: String,
        name: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        project: Option<String>,
        source: String,
        #[serde(deserialize_with = "safe_integer")]
        #[cfg_attr(feature = "schema", schemars(range(max = MAX_SAFE)))]
        revision: u64,
        revision_id: String,
    },
    RenameTree {
        key: String,
        tree: String,
        #[serde(deserialize_with = "safe_integer")]
        #[cfg_attr(feature = "schema", schemars(range(max = MAX_SAFE)))]
        expected: u64,
        name: String,
    },
    Organize {
        key: String,
        tree: String,
        #[serde(deserialize_with = "safe_integer")]
        #[cfg_attr(feature = "schema", schemars(range(max = MAX_SAFE)))]
        expected: u64,
        project: Option<String>,
    },
    Thread {
        key: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        tree: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        template: Option<String>,
    },
    ThreadFiles {
        thread_id: String,
        action: TreeAction,
    },
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum TreeLibraryResult {
    List {
        projects: Vec<TreeGroup>,
        trees: Vec<HostedTree>,
        links: Vec<TreeLink>,
    },
    Head {
        tree: String,
        #[serde(deserialize_with = "safe_integer")]
        #[cfg_attr(feature = "schema", schemars(range(max = MAX_SAFE)))]
        revision: u64,
        revision_id: String,
    },
    Tree {
        tree: HostedTree,
    },
    Project {
        project: TreeGroup,
    },
    Removed {
        project: String,
    },
    Thread {
        thread_id: String,
        tree: Option<String>,
    },
    Files {
        result: Box<TreeResult>,
    },
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum DirectoryRequest {
    Library {
        action: TreeLibraryAction,
    },
    Command {
        action: CommandAction,
    },
    Compute {
        action: Box<ComputeAction>,
    },
    ProjectGit {
        project: String,
        action: GitAction,
    },
    Projects {},
    CreateProject {
        key: String,
        name: String,
    },
    ProjectThread {
        project: String,
        key: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        template: Option<String>,
    },
    ProjectTree {
        project: String,
        action: TreeAction,
    },
    ProjectProcess {
        project: String,
        action: ProcessAction,
    },
    Features {},
    Overview {
        before: Option<u64>,
    },
    Process {
        action: ProcessAction,
    },
    Tree {
        action: TreeAction,
    },
    Templates {},
    Template {
        template: String,
    },
    PublishTemplate {
        key: String,
        name: String,
        #[serde(deserialize_with = "safe_integer")]
        #[cfg_attr(feature = "schema", schemars(range(max = MAX_SAFE)))]
        base: u64,
        definition: TemplateDefinition,
    },
    Create {
        key: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        template: Option<String>,
    },
    List {},
    Run {
        key: String,
    },
    CreateBot {
        key: String,
        name: String,
        instructions: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        template: Option<String>,
    },
    TurnIntoBot {
        thread_id: String,
        key: String,
        name: String,
        instructions: String,
    },
    Bots {},
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum DirectoryReply {
    Library {
        result: TreeLibraryResult,
    },
    Command {
        result: Box<CommandResult>,
    },
    Compute {
        result: Box<ComputeResult>,
    },
    ProjectGit {
        project: String,
        result: Box<GitResult>,
    },
    Projects {
        projects: Vec<CloudProject>,
        links: Vec<ProjectThread>,
    },
    Project {
        key: String,
        project: CloudProject,
    },
    Features {
        features: Vec<String>,
    },
    Overview {
        threads: Vec<ThreadOverview>,
        before: Option<u64>,
    },
    Templates {
        refs: Vec<String>,
    },
    Template {
        version: TemplateVersion,
    },
    Process {
        result: Box<ProcessResult>,
    },
    Tree {
        result: Box<TreeResult>,
    },
    Bot {
        key: String,
        bot: NamedThread,
    },
    Bots {
        bots: Vec<NamedThread>,
    },
    Created {
        key: String,
        thread_id: String,
    },
    List {
        thread_ids: Vec<String>,
    },
    Error {
        message: String,
    },
}

/// The paired person's shared Working Tree. Never accepts a bucket, URL or arbitrary object ID.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum TreeAction {
    List {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        path: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        revision: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        offset: Option<u64>,
    },
    Read {
        path: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        revision: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        offset: Option<u64>,
    },
    Write {
        path: String,
        expected: String,
        key: String,
        data: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        create_only: Option<bool>,
    },
    Rename {
        path: String,
        expected: String,
        key: String,
        to: String,
    },
    Remove {
        path: String,
        expected: String,
        key: String,
    },
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum TreeEntry {
    Directory {
        path: String,
    },
    File {
        path: String,
        #[serde(deserialize_with = "safe_integer")]
        #[cfg_attr(feature = "schema", schemars(range(max = MAX_SAFE)))]
        size: u64,
        executable: bool,
    },
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum TreeResult {
    List {
        path: String,
        revision: String,
        items: Vec<TreeEntry>,
        next: Option<u64>,
    },
    Read {
        path: String,
        revision: String,
        #[serde(deserialize_with = "safe_integer")]
        #[cfg_attr(feature = "schema", schemars(range(max = MAX_SAFE)))]
        offset: u64,
        data: String,
        #[serde(deserialize_with = "safe_integer")]
        #[cfg_attr(feature = "schema", schemars(range(max = MAX_SAFE)))]
        size: u64,
        executable: bool,
        next: Option<u64>,
    },
    Saved {
        path: String,
        revision: String,
        key: String,
    },
    Refused {
        reason: TreeRefusal,
    },
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub enum TreeRefusal {
    Conflict,
    Missing,
    Invalid,
    Forbidden,
    Limit,
    Unavailable,
}

/// Only the authenticated directory accepts person actions. References convey no authority.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum ProcessAction {
    Resources {},
    List {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        before: Option<u64>,
    },
    Plan {
        key: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        command: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        background: Option<bool>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        shell: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        script: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        name: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        tree: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        choice: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        expected: Option<String>,
    },
    Start {
        id: String,
        approval: String,
    },
    Inspect {
        id: String,
    },
    Logs {
        id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        cursor: Option<u64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        screen: Option<bool>,
    },
    Input {
        id: String,
        key: String,
        #[serde(deserialize_with = "safe_integer")]
        #[cfg_attr(feature = "schema", schemars(range(max = MAX_SAFE)))]
        epoch: u64,
        text: String,
    },
    Resize {
        id: String,
        key: String,
        #[serde(deserialize_with = "safe_integer")]
        #[cfg_attr(feature = "schema", schemars(range(max = MAX_SAFE)))]
        epoch: u64,
        #[serde(deserialize_with = "safe_integer")]
        #[cfg_attr(feature = "schema", schemars(range(max = MAX_SAFE)))]
        columns: u64,
        #[serde(deserialize_with = "safe_integer")]
        #[cfg_attr(feature = "schema", schemars(range(max = MAX_SAFE)))]
        rows: u64,
    },
    Handoff {
        id: String,
        key: String,
        #[serde(deserialize_with = "safe_integer")]
        #[cfg_attr(feature = "schema", schemars(range(max = MAX_SAFE)))]
        epoch: u64,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        thread_id: Option<String>,
    },
    Stop {
        id: String,
        key: String,
    },
    Background {
        id: String,
        key: String,
    },
    Extend {
        id: String,
        key: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        hours: Option<u64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        keep_alive: Option<bool>,
    },
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub enum ProcessMode {
    Command,
    Background,
    Terminal,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub enum ProcessState {
    Queued,
    Starting,
    Running,
    Stopping,
    Publishing,
    Conflict,
    Succeeded,
    Failed,
    Cancelled,
    Unknown,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct ProcessInfo {
    pub id: String,
    pub name: String,
    pub thread_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub external: Option<String>,
    pub mode: ProcessMode,
    pub state: ProcessState,
    pub computer: String,
    pub tree: String,
    pub directory: String,
    pub environment: String,
    #[serde(deserialize_with = "safe_integer")]
    #[cfg_attr(feature = "schema", schemars(range(max = MAX_SAFE)))]
    pub revision: u64,
    pub published: Option<u64>,
    pub exit_code: Option<u64>,
    #[serde(deserialize_with = "safe_integer")]
    #[cfg_attr(feature = "schema", schemars(range(max = MAX_SAFE)))]
    pub created_at: u64,
    pub started_at: Option<u64>,
    pub deadline: Option<u64>,
    pub warning_at: Option<u64>,
    pub keep_alive: bool,
    #[serde(deserialize_with = "safe_integer")]
    #[cfg_attr(feature = "schema", schemars(range(max = MAX_SAFE)))]
    pub cost_micros: u64,
    pub hour_micros: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_cost_micros: Option<u64>,
    pub controller: Option<String>,
    #[serde(deserialize_with = "safe_integer")]
    #[cfg_attr(feature = "schema", schemars(range(max = MAX_SAFE)))]
    pub epoch: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub input: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub columns: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rows: Option<u64>,
    pub detail: String,
}

/// Stream bytes are base64. A gap requires a snapshot or an explicit warning.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct ProcessChunk {
    pub stream: ProcessStream,
    pub data: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub enum ProcessStream {
    Stdout,
    Stderr,
    Terminal,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum ProcessResult {
    Resources {
        choices: ResourceChoices,
    },
    Plan {
        id: String,
        approval: String,
        summary: String,
    },
    List {
        processes: Vec<ProcessInfo>,
        before: Option<u64>,
    },
    Status {
        process: ProcessInfo,
    },
    Logs {
        process: ProcessInfo,
        output: Vec<ProcessChunk>,
        #[serde(deserialize_with = "safe_integer")]
        #[cfg_attr(feature = "schema", schemars(range(max = MAX_SAFE)))]
        next: u64,
        gap: bool,
        screen: Option<String>,
    },
}
