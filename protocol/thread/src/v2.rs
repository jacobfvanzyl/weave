//! A public view of Pi entries and a replaceable live snapshot. A cursor
//! belongs to one Thread generation. Private entries leave gaps in its IDs.
use serde::Deserialize;
use serde::Serialize;

use crate::Action;
use crate::Answer;
use crate::Content;
use crate::MAX_SAFE;
use crate::ToolOutcome;
use crate::TurnOutcome;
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
