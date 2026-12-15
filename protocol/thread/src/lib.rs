//! Native Thread protocol (WVE-308, WVE-309). No transport, model SDK or journal I/O.
//! The crate root retains v1. Generate v2 from protocol/thread/v2.ts with
//! `npm run generate --prefix durable`. See docs/specs/wve-309-thread-v2.md.

mod replay;
pub mod v2;

pub use replay::Journal;
pub use replay::ReplayError;
use serde::Deserialize;
use serde::Deserializer;
use serde::Serialize;

// JavaScript clients must be able to compare journal positions exactly.
const MAX_SAFE: u64 = 9_007_199_254_740_991;

fn safe_integer<'de, D: Deserializer<'de>>(d: D) -> Result<u64, D::Error> {
    let value = u64::deserialize(d)?;
    if value > MAX_SAFE {
        return Err(serde::de::Error::custom(
            "integer exceeds the exact JSON range",
        ));
    }
    Ok(value)
}

/// A frame always names a Thread. The authenticated transport supplies the caller.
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
    #[serde(rename = "weave.thread.v1")]
    V1,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(deny_unknown_fields)]
pub struct Cursor {
    pub journal: String,
    #[serde(deserialize_with = "safe_integer")]
    #[cfg_attr(feature = "schema", schemars(range(max = MAX_SAFE)))]
    pub seq: u64,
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
    /// Client. Omit the cursor for initial replay.
    Attach {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        after: Option<Cursor>,
    },
    /// Client. The journal fences delayed commands from a previous incarnation.
    Command {
        journal: String,
        key: String,
        turn_id: String,
        action: Action,
    },
    /// Authority. Sent after replay through this position and before live events.
    Attached {
        head: Cursor,
    },
    /// Authority. Rebuild from the start before issuing more commands.
    ResetRequired {
        head: Cursor,
    },
    Event {
        journal: String,
        record: Record,
    },
    /// A receipt names the accepted event. It never applies the command again.
    Accepted {
        key: String,
        position: Cursor,
    },
    Rejected {
        key: String,
        reason: Rejection,
    },
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub enum Rejection {
    StaleJournal,
    KeyConflict,
    StaleTurn,
    RequestClosed,
    Forbidden,
    Invalid,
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
#[serde(tag = "kind", rename_all = "camelCase", deny_unknown_fields)]
pub enum Answer {
    Text { text: String },
    Decision { allow: bool },
}

/// One immutable journal entry. Sequence is per journal, time is Unix milliseconds.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct Record {
    #[serde(deserialize_with = "safe_integer")]
    #[cfg_attr(feature = "schema", schemars(range(max = MAX_SAFE)))]
    pub seq: u64,
    #[serde(deserialize_with = "safe_integer")]
    #[cfg_attr(feature = "schema", schemars(range(max = MAX_SAFE)))]
    pub at: u64,
    pub turn_id: String,
    pub event: Event,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum Event {
    /// Commit exactly once per accepted request key, before acknowledging.
    CommandAccepted {
        key: String,
        action: Action,
    },
    TurnStarted {},
    TextStarted {
        part_id: String,
    },
    TextDelta {
        part_id: String,
        text: String,
    },
    TextEnded {
        part_id: String,
    },
    Question {
        request_id: String,
        question: String,
    },
    /// An approval request, when present, is bound to this exact operation.
    ToolProposed {
        call_id: String,
        tool: String,
        summary: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        approval_id: Option<String>,
    },
    ToolStarted {
        call_id: String,
    },
    ToolOutput {
        call_id: String,
        text: String,
    },
    ToolEnded {
        call_id: String,
        outcome: ToolOutcome,
        content: Vec<Content>,
    },
    RequestWithdrawn {
        request_id: String,
    },
    TurnEnded {
        outcome: TurnOutcome,
    },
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
#[serde(tag = "kind", rename_all = "camelCase", deny_unknown_fields)]
pub enum TurnOutcome {
    Completed {},
    Cancelled {},
    Failed { message: String },
    Interrupted {},
}
