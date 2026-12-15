// Generated from protocol/api/operations.ts by npm run generate --prefix durable.
use serde::Deserialize;
use weave_thread_protocol::v2::Cursor;

#[derive(Debug, Deserialize)]
#[serde(
    tag = "method",
    content = "args",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum Call {
    #[serde(rename = "thread.run")]
    ThreadRun {
        key: String,
        text: String,
        thread_id: Option<String>,
        generation: Option<String>,
        detach: Option<bool>,
        timeout: Option<String>,
    },
    #[serde(rename = "bot.list")]
    BotList {},
    #[serde(rename = "bot.create")]
    BotCreate {
        key: String,
        name: String,
        instructions: Option<String>,
    },
    #[serde(rename = "bot.show")]
    BotShow { bot: String },
    #[serde(rename = "bot.send")]
    BotSend {
        bot: String,
        text: String,
        key: String,
        generation: Option<String>,
        detach: Option<bool>,
        timeout: Option<String>,
    },
    #[serde(rename = "whoami")]
    Whoami {},
    #[serde(rename = "thread.list")]
    ThreadList {},
    #[serde(rename = "thread.create")]
    ThreadCreate { key: String },
    #[serde(rename = "thread.setHome")]
    ThreadSetHome {
        thread_id: String,
        session_id: String,
        key: String,
        generation: Option<String>,
    },
    #[serde(rename = "thread.detachHome")]
    ThreadDetachHome {
        thread_id: String,
        key: String,
        generation: Option<String>,
    },
    #[serde(rename = "thread.close")]
    ThreadClose {
        thread_id: String,
        key: String,
        generation: Option<String>,
    },
    #[serde(rename = "thread.inspect")]
    ThreadInspect { thread_id: String },
    #[serde(rename = "thread.events")]
    ThreadEvents {
        thread_id: String,
        after: Option<Cursor>,
        follow: Option<bool>,
    },
    #[serde(rename = "thread.prompt")]
    ThreadPrompt {
        thread_id: String,
        text: String,
        key: String,
        generation: Option<String>,
    },
    #[serde(rename = "thread.steer")]
    ThreadSteer {
        thread_id: String,
        turn_id: String,
        text: String,
        key: String,
        generation: Option<String>,
    },
    #[serde(rename = "thread.cancel")]
    ThreadCancel {
        thread_id: String,
        turn_id: String,
        key: String,
        generation: Option<String>,
    },
    #[serde(rename = "thread.answer")]
    ThreadAnswer {
        thread_id: String,
        turn_id: String,
        request_id: String,
        text: String,
        key: String,
        generation: Option<String>,
    },
    #[serde(rename = "thread.decide")]
    ThreadDecide {
        thread_id: String,
        turn_id: String,
        request_id: String,
        allow: bool,
        key: String,
        generation: Option<String>,
    },
}
