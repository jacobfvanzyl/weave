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
    },
    Steer {
        turn_id: String,
        text: String,
    },
    /// In conversation order, belongs to the preceding input.
    Assistant {
        text: String,
    },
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
    },
    ToolEnded {
        turn_id: String,
        call_id: String,
        outcome: ToolOutcome,
        content: Vec<Content>,
    },
    TurnEnded {
        turn_id: String,
        outcome: TurnOutcome,
    },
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
    SetHome { session_id: String },
    DetachHome {},
    Close {},
}

/// Separate authenticated directory channel. No Thread has to exist yet.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct NamedThread {
    pub thread_id: String,
    pub name: String,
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
    Create {
        key: String,
    },
    List {},
    Run {
        key: String,
    },
    CreateBot {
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
    Bot { key: String, bot: NamedThread },
    Bots { bots: Vec<NamedThread> },
    Created { key: String, thread_id: String },
    List { thread_ids: Vec<String> },
    Error { message: String },
}
