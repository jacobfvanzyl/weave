// Generated from protocol/api/operations.ts by npm run generate --prefix durable.
use serde::Deserialize;
use weave_thread_protocol::v2::CommandAction;
use weave_thread_protocol::v2::ComputeAction;
use weave_thread_protocol::v2::ComputePolicy;
use weave_thread_protocol::v2::ComputerRegistration;
use weave_thread_protocol::v2::Cursor;
use weave_thread_protocol::v2::DirectoryRequest;
use weave_thread_protocol::v2::GitAction;
use weave_thread_protocol::v2::ProcessAction;
use weave_thread_protocol::v2::TemplateDefinition;
use weave_thread_protocol::v2::TreeAction;
use weave_thread_protocol::v2::TreeLibraryAction;

#[derive(Debug, Deserialize)]
#[serde(
    tag = "method",
    content = "args",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum Call {
    #[serde(rename = "git.status")]
    GitStatus {
        project: String,
        revision: Option<String>,
        offset: Option<u64>,
    },
    #[serde(rename = "git.diff")]
    GitDiff {
        project: String,
        revision: String,
        head: Option<String>,
        path: String,
    },
    #[serde(rename = "git.github")]
    GitGithub {
        project: String,
        repository: String,
        branch: Option<String>,
        keep_local: Option<bool>,
    },
    #[serde(rename = "git.commit")]
    GitCommit {
        project: String,
        revision: String,
        message: String,
        author: String,
        email: String,
    },
    #[serde(rename = "git.branch")]
    GitBranch {
        project: String,
        revision: String,
        name: String,
    },
    #[serde(rename = "git.switch")]
    GitSwitch {
        project: String,
        revision: String,
        name: String,
    },
    #[serde(rename = "git.pull")]
    GitPull { project: String, revision: String },
    #[serde(rename = "git.push")]
    GitPush { project: String, revision: String },
    #[serde(rename = "git.review")]
    GitReview {
        project: String,
        approval: String,
        offset: u64,
    },
    #[serde(rename = "git.apply")]
    GitApply { project: String, approval: String },
    #[serde(rename = "git.abandon")]
    GitAbandon { project: String, approval: String },
    #[serde(rename = "library.list")]
    LibraryList {},
    #[serde(rename = "library.head")]
    LibraryHead { tree: String },
    #[serde(rename = "library.createProject")]
    LibraryCreateProject { key: String, name: String },
    #[serde(rename = "library.renameProject")]
    LibraryRenameProject {
        key: String,
        project: String,
        name: String,
        expected: u64,
    },
    #[serde(rename = "library.removeProject")]
    LibraryRemoveProject {
        key: String,
        project: String,
        expected: u64,
    },
    #[serde(rename = "library.createTree")]
    LibraryCreateTree {
        key: String,
        name: String,
        project: Option<String>,
    },
    #[serde(rename = "library.forkTree")]
    LibraryForkTree {
        key: String,
        name: String,
        project: Option<String>,
        source: String,
        revision: u64,
        revision_id: String,
    },
    #[serde(rename = "library.renameTree")]
    LibraryRenameTree {
        key: String,
        tree: String,
        name: String,
        expected: u64,
    },
    #[serde(rename = "library.organize")]
    LibraryOrganize {
        key: String,
        tree: String,
        project: Option<String>,
        expected: u64,
    },
    #[serde(rename = "library.thread")]
    LibraryThread {
        key: String,
        tree: Option<String>,
        template: Option<String>,
    },
    #[serde(rename = "project.list")]
    ProjectList {},
    #[serde(rename = "project.create")]
    ProjectCreate { key: String, name: String },
    #[serde(rename = "project.thread")]
    ProjectThread {
        key: String,
        project: String,
        template: Option<String>,
    },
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
    ThreadResources {
        thread_id: String,
        tree: Option<String>,
    },
    #[serde(rename = "thread.useResources")]
    ThreadUseResources {
        thread_id: String,
        choice: String,
        expected: String,
        key: String,
        generation: Option<String>,
        tree: Option<String>,
    },
    #[serde(rename = "tree.list")]
    TreeList {
        project: Option<String>,
        path: Option<String>,
        revision: Option<String>,
        offset: Option<u64>,
    },
    #[serde(rename = "tree.read")]
    TreeRead {
        project: Option<String>,
        path: String,
        revision: Option<String>,
        offset: Option<u64>,
    },
    #[serde(rename = "tree.write")]
    TreeWrite {
        project: Option<String>,
        path: String,
        expected: String,
        key: String,
        data: String,
        create_only: Option<bool>,
    },
    #[serde(rename = "tree.rename")]
    TreeRename {
        project: Option<String>,
        path: String,
        expected: String,
        key: String,
        to: String,
    },
    #[serde(rename = "tree.remove")]
    TreeRemove {
        project: Option<String>,
        path: String,
        expected: String,
        key: String,
    },
    #[serde(rename = "compute.inventory")]
    ComputeInventory {},
    #[serde(rename = "compute.attachments")]
    ComputeAttachments { computer: Option<String> },
    #[serde(rename = "compute.attach")]
    ComputeAttach {
        computer: String,
        tree: String,
        key: String,
        revision: Option<u64>,
    },
    #[serde(rename = "compute.detach")]
    ComputeDetach {
        computer: String,
        tree: String,
        key: String,
    },
    #[serde(rename = "compute.exec")]
    ComputeExec {
        computer: String,
        command: String,
        key: Option<String>,
        pty: Option<bool>,
        tree: Option<String>,
        revision: Option<u64>,
        wait_ms: Option<u64>,
    },
    #[serde(rename = "compute.commands")]
    ComputeCommands {
        computer: Option<String>,
        before: Option<u64>,
    },
    #[serde(rename = "compute.status")]
    ComputeStatus { id: String },
    #[serde(rename = "compute.wait")]
    ComputeWait { id: String, wait_ms: Option<u64> },
    #[serde(rename = "compute.output")]
    ComputeOutput {
        id: String,
        cursor: Option<u64>,
        screen: Option<bool>,
    },
    #[serde(rename = "compute.stop")]
    ComputeStop { id: String, key: String },
    #[serde(rename = "compute.input")]
    ComputeInput {
        id: String,
        key: String,
        epoch: u64,
        text: String,
    },
    #[serde(rename = "compute.resize")]
    ComputeResize {
        id: String,
        key: String,
        epoch: u64,
        columns: u64,
        rows: u64,
    },
    #[serde(rename = "compute.handoff")]
    ComputeHandoff {
        id: String,
        key: String,
        epoch: u64,
        thread_id: Option<String>,
    },
    #[serde(rename = "compute.extend")]
    ComputeExtend {
        id: String,
        key: String,
        hours: Option<u64>,
        keep_alive: Option<bool>,
    },
    #[serde(rename = "compute.register")]
    ComputeRegister { registration: ComputerRegistration },
    #[serde(rename = "compute.computers")]
    ComputeComputers {},
    #[serde(rename = "compute.unregister")]
    ComputeUnregister { id: String, public_key: String },
    #[serde(rename = "compute.reconnect")]
    ComputeReconnect { id: String },
    #[serde(rename = "compute.lookup")]
    ComputeLookup { code: String },
    #[serde(rename = "compute.link")]
    ComputeLink { request: String, name: String },
    #[serde(rename = "compute.issue")]
    ComputeIssue {
        name: String,
        project: String,
        fingerprint: String,
        policy: ComputePolicy,
    },
    #[serde(rename = "compute.connect")]
    ComputeConnect {
        name: String,
        project: String,
        request: String,
        policy: ComputePolicy,
    },
    #[serde(rename = "compute.grants")]
    ComputeGrants { before: Option<u64> },
    #[serde(rename = "compute.grant")]
    ComputeGrant { id: String },
    #[serde(rename = "compute.narrow")]
    ComputeNarrow {
        id: String,
        version: u64,
        policy: ComputePolicy,
    },
    #[serde(rename = "compute.revoke")]
    ComputeRevoke { id: String },
    #[serde(rename = "compute.approvals")]
    ComputeApprovals { before: Option<u64> },
    #[serde(rename = "compute.decide")]
    ComputeDecide {
        id: String,
        approval: String,
        allow: bool,
        allow_control: Option<bool>,
    },
    #[serde(rename = "process.resources")]
    ProcessResources { project: Option<String> },
    #[serde(rename = "process.list")]
    ProcessList { before: Option<u64> },
    #[serde(rename = "process.plan")]
    ProcessPlan {
        key: String,
        project: Option<String>,
        command: Option<String>,
        background: Option<bool>,
        shell: Option<String>,
        script: Option<String>,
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
            Self::GitStatus {
                project,
                revision,
                offset,
            } => {
                let action = GitAction::Status { revision, offset };
                Some(DirectoryRequest::ProjectGit { project, action })
            }
            Self::GitDiff {
                project,
                revision,
                head,
                path,
            } => {
                let action = GitAction::Diff {
                    revision,
                    head,
                    path,
                };
                Some(DirectoryRequest::ProjectGit { project, action })
            }
            Self::GitGithub {
                project,
                repository,
                branch,
                keep_local,
            } => {
                let action = GitAction::Github {
                    repository,
                    branch,
                    keep_local,
                };
                Some(DirectoryRequest::ProjectGit { project, action })
            }
            Self::GitCommit {
                project,
                revision,
                message,
                author,
                email,
            } => {
                let action = GitAction::Commit {
                    revision,
                    message,
                    author,
                    email,
                };
                Some(DirectoryRequest::ProjectGit { project, action })
            }
            Self::GitBranch {
                project,
                revision,
                name,
            } => {
                let action = GitAction::Branch { revision, name };
                Some(DirectoryRequest::ProjectGit { project, action })
            }
            Self::GitSwitch {
                project,
                revision,
                name,
            } => {
                let action = GitAction::Switch { revision, name };
                Some(DirectoryRequest::ProjectGit { project, action })
            }
            Self::GitPull { project, revision } => {
                let action = GitAction::Pull { revision };
                Some(DirectoryRequest::ProjectGit { project, action })
            }
            Self::GitPush { project, revision } => {
                let action = GitAction::Push { revision };
                Some(DirectoryRequest::ProjectGit { project, action })
            }
            Self::GitReview {
                project,
                approval,
                offset,
            } => {
                let action = GitAction::Review { approval, offset };
                Some(DirectoryRequest::ProjectGit { project, action })
            }
            Self::GitApply { project, approval } => {
                let action = GitAction::Apply { approval };
                Some(DirectoryRequest::ProjectGit { project, action })
            }
            Self::GitAbandon { project, approval } => {
                let action = GitAction::Abandon { approval };
                Some(DirectoryRequest::ProjectGit { project, action })
            }
            Self::LibraryList {} => Some(DirectoryRequest::Library {
                action: TreeLibraryAction::List {},
            }),
            Self::LibraryHead { tree } => Some(DirectoryRequest::Library {
                action: TreeLibraryAction::Head { tree },
            }),
            Self::LibraryCreateProject { key, name } => Some(DirectoryRequest::Library {
                action: TreeLibraryAction::CreateProject { key, name },
            }),
            Self::LibraryRenameProject {
                key,
                project,
                name,
                expected,
            } => Some(DirectoryRequest::Library {
                action: TreeLibraryAction::RenameProject {
                    key,
                    project,
                    name,
                    expected,
                },
            }),
            Self::LibraryRemoveProject {
                key,
                project,
                expected,
            } => Some(DirectoryRequest::Library {
                action: TreeLibraryAction::RemoveProject {
                    key,
                    project,
                    expected,
                },
            }),
            Self::LibraryCreateTree { key, name, project } => Some(DirectoryRequest::Library {
                action: TreeLibraryAction::CreateTree { key, name, project },
            }),
            Self::LibraryForkTree {
                key,
                name,
                project,
                source,
                revision,
                revision_id,
            } => Some(DirectoryRequest::Library {
                action: TreeLibraryAction::ForkTree {
                    key,
                    name,
                    project,
                    source,
                    revision,
                    revision_id,
                },
            }),
            Self::LibraryRenameTree {
                key,
                tree,
                name,
                expected,
            } => Some(DirectoryRequest::Library {
                action: TreeLibraryAction::RenameTree {
                    key,
                    tree,
                    name,
                    expected,
                },
            }),
            Self::LibraryOrganize {
                key,
                tree,
                project,
                expected,
            } => Some(DirectoryRequest::Library {
                action: TreeLibraryAction::Organize {
                    key,
                    tree,
                    project,
                    expected,
                },
            }),
            Self::LibraryThread {
                key,
                tree,
                template,
            } => Some(DirectoryRequest::Library {
                action: TreeLibraryAction::Thread {
                    key,
                    tree,
                    template,
                },
            }),
            Self::TreeList {
                project,
                path,
                revision,
                offset,
            } => {
                let action = TreeAction::List {
                    path,
                    revision,
                    offset,
                };
                Some(match project {
                    Some(project) => DirectoryRequest::ProjectTree { project, action },
                    None => DirectoryRequest::Tree { action },
                })
            }
            Self::TreeRead {
                project,
                path,
                revision,
                offset,
            } => {
                let action = TreeAction::Read {
                    path,
                    revision,
                    offset,
                };
                Some(match project {
                    Some(project) => DirectoryRequest::ProjectTree { project, action },
                    None => DirectoryRequest::Tree { action },
                })
            }
            Self::TreeWrite {
                project,
                path,
                expected,
                key,
                data,
                create_only,
            } => {
                let action = TreeAction::Write {
                    path,
                    expected,
                    key,
                    data,
                    create_only,
                };
                Some(match project {
                    Some(project) => DirectoryRequest::ProjectTree { project, action },
                    None => DirectoryRequest::Tree { action },
                })
            }
            Self::TreeRename {
                project,
                path,
                expected,
                key,
                to,
            } => {
                let action = TreeAction::Rename {
                    path,
                    expected,
                    key,
                    to,
                };
                Some(match project {
                    Some(project) => DirectoryRequest::ProjectTree { project, action },
                    None => DirectoryRequest::Tree { action },
                })
            }
            Self::TreeRemove {
                project,
                path,
                expected,
                key,
            } => {
                let action = TreeAction::Remove {
                    path,
                    expected,
                    key,
                };
                Some(match project {
                    Some(project) => DirectoryRequest::ProjectTree { project, action },
                    None => DirectoryRequest::Tree { action },
                })
            }
            Self::ComputeInventory {} => Some(DirectoryRequest::Command {
                action: CommandAction::Inventory {},
            }),
            Self::ComputeAttachments { computer } => Some(DirectoryRequest::Command {
                action: CommandAction::Attachments { computer },
            }),
            Self::ComputeAttach {
                computer,
                tree,
                key,
                revision,
            } => Some(DirectoryRequest::Command {
                action: CommandAction::Attach {
                    computer,
                    tree,
                    key,
                    revision,
                },
            }),
            Self::ComputeDetach {
                computer,
                tree,
                key,
            } => Some(DirectoryRequest::Command {
                action: CommandAction::Detach {
                    computer,
                    tree,
                    key,
                },
            }),
            Self::ComputeExec {
                computer,
                command,
                key,
                pty,
                tree,
                revision,
                wait_ms,
            } => Some(DirectoryRequest::Command {
                action: CommandAction::Exec {
                    computer,
                    command,
                    key,
                    pty,
                    tree,
                    revision,
                    wait_ms,
                },
            }),
            Self::ComputeCommands { computer, before } => Some(DirectoryRequest::Command {
                action: CommandAction::Commands { computer, before },
            }),
            Self::ComputeStatus { id } => Some(DirectoryRequest::Command {
                action: CommandAction::Status { id },
            }),
            Self::ComputeWait { id, wait_ms } => Some(DirectoryRequest::Command {
                action: CommandAction::Wait { id, wait_ms },
            }),
            Self::ComputeOutput { id, cursor, screen } => Some(DirectoryRequest::Command {
                action: CommandAction::Output { id, cursor, screen },
            }),
            Self::ComputeStop { id, key } => Some(DirectoryRequest::Command {
                action: CommandAction::Stop { id, key },
            }),
            Self::ComputeInput {
                id,
                key,
                epoch,
                text,
            } => Some(DirectoryRequest::Command {
                action: CommandAction::Input {
                    id,
                    key,
                    epoch,
                    text,
                },
            }),
            Self::ComputeResize {
                id,
                key,
                epoch,
                columns,
                rows,
            } => Some(DirectoryRequest::Command {
                action: CommandAction::Resize {
                    id,
                    key,
                    epoch,
                    columns,
                    rows,
                },
            }),
            Self::ComputeHandoff {
                id,
                key,
                epoch,
                thread_id,
            } => Some(DirectoryRequest::Command {
                action: CommandAction::Handoff {
                    id,
                    key,
                    epoch,
                    thread_id,
                },
            }),
            Self::ComputeExtend {
                id,
                key,
                hours,
                keep_alive,
            } => Some(DirectoryRequest::Command {
                action: CommandAction::Extend {
                    id,
                    key,
                    hours,
                    keep_alive,
                },
            }),
            Self::ComputeRegister { registration } => {
                let action = ComputeAction::Register { registration };
                Some(DirectoryRequest::Compute {
                    action: Box::new(action),
                })
            }
            Self::ComputeComputers {} => {
                let action = ComputeAction::Computers {};
                Some(DirectoryRequest::Compute {
                    action: Box::new(action),
                })
            }
            Self::ComputeUnregister { id, public_key } => {
                let action = ComputeAction::Unregister { id, public_key };
                Some(DirectoryRequest::Compute {
                    action: Box::new(action),
                })
            }
            Self::ComputeReconnect { id } => {
                let action = ComputeAction::Reconnect { id };
                Some(DirectoryRequest::Compute {
                    action: Box::new(action),
                })
            }
            Self::ComputeLookup { code } => {
                let action = ComputeAction::Lookup { code };
                Some(DirectoryRequest::Compute {
                    action: Box::new(action),
                })
            }
            Self::ComputeLink { request, name } => {
                let action = ComputeAction::Link { request, name };
                Some(DirectoryRequest::Compute {
                    action: Box::new(action),
                })
            }
            Self::ComputeIssue {
                name,
                project,
                fingerprint,
                policy,
            } => {
                let action = ComputeAction::Issue {
                    name,
                    project,
                    fingerprint,
                    policy,
                };
                Some(DirectoryRequest::Compute {
                    action: Box::new(action),
                })
            }
            Self::ComputeConnect {
                name,
                project,
                request,
                policy,
            } => {
                let action = ComputeAction::Connect {
                    name,
                    project,
                    request,
                    policy,
                };
                Some(DirectoryRequest::Compute {
                    action: Box::new(action),
                })
            }
            Self::ComputeGrants { before } => {
                let action = ComputeAction::Grants { before };
                Some(DirectoryRequest::Compute {
                    action: Box::new(action),
                })
            }
            Self::ComputeGrant { id } => {
                let action = ComputeAction::Grant { id };
                Some(DirectoryRequest::Compute {
                    action: Box::new(action),
                })
            }
            Self::ComputeNarrow {
                id,
                version,
                policy,
            } => {
                let action = ComputeAction::Narrow {
                    id,
                    version,
                    policy,
                };
                Some(DirectoryRequest::Compute {
                    action: Box::new(action),
                })
            }
            Self::ComputeRevoke { id } => {
                let action = ComputeAction::Revoke { id };
                Some(DirectoryRequest::Compute {
                    action: Box::new(action),
                })
            }
            Self::ComputeApprovals { before } => {
                let action = ComputeAction::Approvals { before };
                Some(DirectoryRequest::Compute {
                    action: Box::new(action),
                })
            }
            Self::ComputeDecide {
                id,
                approval,
                allow,
                allow_control,
            } => {
                let action = ComputeAction::Decide {
                    id,
                    approval,
                    allow,
                    allow_control,
                };
                Some(DirectoryRequest::Compute {
                    action: Box::new(action),
                })
            }
            Self::ProcessResources { project } => {
                let action = ProcessAction::Resources {};
                Some(match project {
                    Some(project) => DirectoryRequest::ProjectProcess { project, action },
                    None => DirectoryRequest::Process { action },
                })
            }
            Self::ProcessList { before } => {
                let action = ProcessAction::List { before };
                Some(DirectoryRequest::Process { action })
            }
            Self::ProcessPlan {
                key,
                project,
                command,
                background,
                shell,
                script,
                name,
                tree,
                choice,
                expected,
            } => {
                let action = ProcessAction::Plan {
                    key,
                    command,
                    background,
                    shell,
                    script,
                    name,
                    tree,
                    choice,
                    expected,
                };
                Some(match project {
                    Some(project) => DirectoryRequest::ProjectProcess { project, action },
                    None => DirectoryRequest::Process { action },
                })
            }
            Self::ProcessStart { id, approval } => {
                let action = ProcessAction::Start { id, approval };
                Some(DirectoryRequest::Process { action })
            }
            Self::ProcessInspect { id } => {
                let action = ProcessAction::Inspect { id };
                Some(DirectoryRequest::Process { action })
            }
            Self::ProcessLogs { id, cursor, screen } => {
                let action = ProcessAction::Logs { id, cursor, screen };
                Some(DirectoryRequest::Process { action })
            }
            Self::ProcessInput {
                id,
                key,
                epoch,
                text,
            } => {
                let action = ProcessAction::Input {
                    id,
                    key,
                    epoch,
                    text,
                };
                Some(DirectoryRequest::Process { action })
            }
            Self::ProcessResize {
                id,
                key,
                epoch,
                columns,
                rows,
            } => {
                let action = ProcessAction::Resize {
                    id,
                    key,
                    epoch,
                    columns,
                    rows,
                };
                Some(DirectoryRequest::Process { action })
            }
            Self::ProcessHandoff {
                id,
                key,
                epoch,
                thread_id,
            } => {
                let action = ProcessAction::Handoff {
                    id,
                    key,
                    epoch,
                    thread_id,
                };
                Some(DirectoryRequest::Process { action })
            }
            Self::ProcessStop { id, key } => {
                let action = ProcessAction::Stop { id, key };
                Some(DirectoryRequest::Process { action })
            }
            Self::ProcessBackground { id, key } => {
                let action = ProcessAction::Background { id, key };
                Some(DirectoryRequest::Process { action })
            }
            Self::ProcessExtend {
                id,
                key,
                hours,
                keep_alive,
            } => {
                let action = ProcessAction::Extend {
                    id,
                    key,
                    hours,
                    keep_alive,
                };
                Some(DirectoryRequest::Process { action })
            }
            _ => None,
        }
    }
}
