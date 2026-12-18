// Generated from protocol/api/operations.ts by npm run generate --prefix durable.
use serde::Deserialize;
use weave_thread_protocol::v2::Cursor;
use weave_thread_protocol::v2::DirectoryRequest;
use weave_thread_protocol::v2::ProcessAction;
use weave_thread_protocol::v2::TemplateDefinition;
use weave_thread_protocol::v2::TreeAction;

#[derive(Debug, Deserialize)]
#[serde(
    tag = "method",
    content = "args",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum Call {
    #[serde(rename = "template.list")]
    TemplateList {},
    #[serde(rename = "template.show")]
    TemplateShow { template: String },
    #[serde(rename = "template.create")]
    TemplateCreate {
        name: String,
        key: String,
        definition: TemplateDefinition,
    },
    #[serde(rename = "template.revise")]
    TemplateRevise {
        name: String,
        base: u64,
        key: String,
        definition: TemplateDefinition,
    },
    #[serde(rename = "thread.useTemplate")]
    ThreadUseTemplate {
        thread_id: String,
        template: String,
        expected: Option<String>,
        generation: Option<String>,
        key: String,
    },
    #[serde(rename = "thread.resources")]
    ThreadResources { thread_id: String },
    #[serde(rename = "thread.useResources")]
    ThreadUseResources {
        thread_id: String,
        choice: String,
        expected: String,
        key: String,
        generation: Option<String>,
    },
    #[serde(rename = "tree.list")]
    TreeList {
        path: Option<String>,
        revision: Option<String>,
        offset: Option<u64>,
    },
    #[serde(rename = "tree.read")]
    TreeRead {
        path: String,
        revision: Option<String>,
        offset: Option<u64>,
    },
    #[serde(rename = "tree.write")]
    TreeWrite {
        path: String,
        expected: String,
        key: String,
        data: String,
        create_only: Option<bool>,
    },
    #[serde(rename = "tree.rename")]
    TreeRename {
        path: String,
        expected: String,
        key: String,
        to: String,
    },
    #[serde(rename = "tree.remove")]
    TreeRemove {
        path: String,
        expected: String,
        key: String,
    },
    #[serde(rename = "process.resources")]
    ProcessResources {},
    #[serde(rename = "process.list")]
    ProcessList { before: Option<u64> },
    #[serde(rename = "process.plan")]
    ProcessPlan {
        key: String,
        command: Option<String>,
        background: Option<bool>,
        shell: Option<String>,
        name: Option<String>,
        tree: Option<String>,
        choice: Option<String>,
        expected: Option<String>,
    },
    #[serde(rename = "process.start")]
    ProcessStart { id: String, approval: String },
    #[serde(rename = "process.inspect")]
    ProcessInspect { id: String },
    #[serde(rename = "process.logs")]
    ProcessLogs {
        id: String,
        cursor: Option<u64>,
        screen: Option<bool>,
    },
    #[serde(rename = "process.input")]
    ProcessInput {
        id: String,
        key: String,
        epoch: u64,
        text: String,
    },
    #[serde(rename = "process.resize")]
    ProcessResize {
        id: String,
        key: String,
        epoch: u64,
        columns: u64,
        rows: u64,
    },
    #[serde(rename = "process.handoff")]
    ProcessHandoff {
        id: String,
        key: String,
        epoch: u64,
        thread_id: Option<String>,
    },
    #[serde(rename = "process.stop")]
    ProcessStop { id: String, key: String },
    #[serde(rename = "process.background")]
    ProcessBackground { id: String, key: String },
    #[serde(rename = "process.extend")]
    ProcessExtend {
        id: String,
        key: String,
        hours: Option<u64>,
        keep_alive: Option<bool>,
    },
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
        template: Option<String>,
    },
    #[serde(rename = "bot.promote")]
    BotPromote {
        key: String,
        thread_id: String,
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
    ThreadCreate {
        key: String,
        template: Option<String>,
    },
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
impl Call {
    pub(super) fn directory(self) -> Option<DirectoryRequest> {
        match self {
            Self::TreeList {
                path,
                revision,
                offset,
            } => Some(DirectoryRequest::Tree {
                action: TreeAction::List {
                    path,
                    revision,
                    offset,
                },
            }),
            Self::TreeRead {
                path,
                revision,
                offset,
            } => Some(DirectoryRequest::Tree {
                action: TreeAction::Read {
                    path,
                    revision,
                    offset,
                },
            }),
            Self::TreeWrite {
                path,
                expected,
                key,
                data,
                create_only,
            } => Some(DirectoryRequest::Tree {
                action: TreeAction::Write {
                    path,
                    expected,
                    key,
                    data,
                    create_only,
                },
            }),
            Self::TreeRename {
                path,
                expected,
                key,
                to,
            } => Some(DirectoryRequest::Tree {
                action: TreeAction::Rename {
                    path,
                    expected,
                    key,
                    to,
                },
            }),
            Self::TreeRemove {
                path,
                expected,
                key,
            } => Some(DirectoryRequest::Tree {
                action: TreeAction::Remove {
                    path,
                    expected,
                    key,
                },
            }),
            Self::ProcessResources {} => Some(DirectoryRequest::Process {
                action: ProcessAction::Resources {},
            }),
            Self::ProcessList { before } => Some(DirectoryRequest::Process {
                action: ProcessAction::List { before },
            }),
            Self::ProcessPlan {
                key,
                command,
                background,
                shell,
                name,
                tree,
                choice,
                expected,
            } => Some(DirectoryRequest::Process {
                action: ProcessAction::Plan {
                    key,
                    command,
                    background,
                    shell,
                    name,
                    tree,
                    choice,
                    expected,
                },
            }),
            Self::ProcessStart { id, approval } => Some(DirectoryRequest::Process {
                action: ProcessAction::Start { id, approval },
            }),
            Self::ProcessInspect { id } => Some(DirectoryRequest::Process {
                action: ProcessAction::Inspect { id },
            }),
            Self::ProcessLogs { id, cursor, screen } => Some(DirectoryRequest::Process {
                action: ProcessAction::Logs { id, cursor, screen },
            }),
            Self::ProcessInput {
                id,
                key,
                epoch,
                text,
            } => Some(DirectoryRequest::Process {
                action: ProcessAction::Input {
                    id,
                    key,
                    epoch,
                    text,
                },
            }),
            Self::ProcessResize {
                id,
                key,
                epoch,
                columns,
                rows,
            } => Some(DirectoryRequest::Process {
                action: ProcessAction::Resize {
                    id,
                    key,
                    epoch,
                    columns,
                    rows,
                },
            }),
            Self::ProcessHandoff {
                id,
                key,
                epoch,
                thread_id,
            } => Some(DirectoryRequest::Process {
                action: ProcessAction::Handoff {
                    id,
                    key,
                    epoch,
                    thread_id,
                },
            }),
            Self::ProcessStop { id, key } => Some(DirectoryRequest::Process {
                action: ProcessAction::Stop { id, key },
            }),
            Self::ProcessBackground { id, key } => Some(DirectoryRequest::Process {
                action: ProcessAction::Background { id, key },
            }),
            Self::ProcessExtend {
                id,
                key,
                hours,
                keep_alive,
            } => Some(DirectoryRequest::Process {
                action: ProcessAction::Extend {
                    id,
                    key,
                    hours,
                    keep_alive,
                },
            }),
            _ => None,
        }
    }
}
