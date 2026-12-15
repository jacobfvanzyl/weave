//! An open thread: the agent process bound to it, its journal, the clients attached to it,
//! its turns, and the requests waiting on a person. One task owns all of it, so every client
//! sees the thread's events in the same order, and an attaching client gets a consistent
//! cut: its answer, the journal after the position it asked from, then everything after.
//!
//! `thread/reopen` swaps the agent process for one of the version the agent's new threads
//! get, once no turn runs and no request waits, taking the thread up again through ACP; the
//! journal goes on, marked where the version changed.

pub(crate) mod checkpoint;
mod session;

use std::cmp::Ordering as Order;
use std::collections::BTreeMap;
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::Mutex;
use std::sync::atomic::AtomicBool;
use std::sync::atomic::Ordering;
use std::time::Duration;
use std::time::Instant;

use agent_client_protocol::ConnectionTo;
use agent_client_protocol::Error;
use agent_client_protocol::JsonRpcNotification;
use agent_client_protocol::Responder;
use agent_client_protocol::schema::MaybeUndefined;
use serde_json::Map;
use serde_json::Value;
use tokio::sync::mpsc;
use tokio::sync::oneshot;
use weave_acp_core::AgentConnection;
use weave_acp_core::AgentEvent;
use weave_acp_core::AgentHandle;
use weave_acp_core::ClientOptions;
use weave_acp_core::ElicitationRequest;
use weave_acp_core::PermissionRequest;
use weave_acp_core::ProtocolVersion;
use weave_acp_core::RequestKey;
use weave_acp_core::SteerOutcome;
use weave_acp_core::Traces;
use weave_acp_core::schema::CompleteElicitationNotification;
use weave_acp_core::schema::ContentBlock;
use weave_acp_core::schema::CreateElicitationResponse;
use weave_acp_core::schema::ElicitationAction;
use weave_acp_core::schema::ElicitationMode;
use weave_acp_core::schema::ElicitationScope;
use weave_acp_core::schema::InitializeResponse;
use weave_acp_core::schema::PermissionOptionKind;
use weave_acp_core::schema::PromptResponse;
use weave_acp_core::schema::RequestPermissionOutcome;
use weave_acp_core::schema::RequestPermissionRequest;
use weave_acp_core::schema::RequestPermissionResponse;
use weave_acp_core::schema::SessionConfigOption;
use weave_acp_core::schema::SessionInfo;
use weave_acp_core::schema::SessionModeState;
use weave_acp_core::schema::SessionNotification;
use weave_acp_core::schema::SessionUpdate;
use weave_acp_core::schema::StopReason;
use weave_acp_core::schema::ToolKind;
use weave_acp_core::strip_terminal_events;
use weave_agents::lock::compare;
use weave_host_protocol::HostClient;
use weave_host_protocol::agents::AgentRelease;
use weave_host_protocol::agents::AgentUpdate;
use weave_host_protocol::agents::UpdateAvailableNotification;
use weave_host_protocol::errors;
use weave_host_protocol::events::AgentNoticeNotification;
use weave_host_protocol::events::ElicitationCompletedNotification;
use weave_host_protocol::events::ThreadChangedNotification;
use weave_host_protocol::events::ThreadEventNotification;
use weave_host_protocol::mcp::McpServerStatus;
use weave_host_protocol::pending::PendingAddedNotification;
use weave_host_protocol::pending::PendingKind;
use weave_host_protocol::pending::PendingResolvedNotification;
use weave_host_protocol::pending::PendingSummary;
use weave_host_protocol::pending::QuestionKind;
use weave_host_protocol::pending::Resolution;
use weave_host_protocol::policy::PermissionPolicy;
use weave_host_protocol::policy::ToolKinds;
use weave_host_protocol::policy::Unapproved;
use weave_host_protocol::queue::AddQueuedResponse;
use weave_host_protocol::queue::QueuePause;
use weave_host_protocol::queue::QueuedPrompt;
use weave_host_protocol::queue::RemoveQueuedResponse;
use weave_host_protocol::reports;
use weave_host_protocol::reports::Asks;
use weave_host_protocol::reports::Named;
use weave_host_protocol::threads::Activity;
use weave_host_protocol::threads::AttachThreadResponse;
use weave_host_protocol::threads::ContextUsage;
use weave_host_protocol::threads::JournalHead;
use weave_host_protocol::threads::JournalPosition;
use weave_host_protocol::threads::LastCompaction;
use weave_host_protocol::threads::LatestTurn;
use weave_host_protocol::threads::MAX_LABELS;
use weave_host_protocol::threads::MAX_TITLE;
use weave_host_protocol::threads::ReopenThreadResponse;
use weave_host_protocol::threads::Replay;
use weave_host_protocol::threads::RunningTurn;
use weave_host_protocol::threads::ThreadAgent;
use weave_host_protocol::threads::ThreadId;
use weave_host_protocol::threads::ThreadListing;
use weave_host_protocol::threads::ThreadState;
use weave_host_protocol::threads::ThreadStatus;
use weave_host_protocol::threads::TurnOrigin;
use weave_host_protocol::threads::TurnState;
use weave_host_protocol::tools::ClientToolResult;
use weave_host_protocol::turns::SteerTurnResponse;
use weave_host_protocol::turns::TurnId;
use weave_host_protocol::worktrees::GitLocation;

use self::checkpoint::Checkpoint;
use self::session::AcpSession;
use crate::Agent;
use crate::Shared;
use crate::host_tools;
use crate::instance::Instance;
use crate::instance::LaunchKey;
use crate::journal;
use crate::journal::Entry;
use crate::journal::Journal;
use crate::journal::LastMessage;
use crate::journal::MessageTracker;
use crate::journal::Recorded;
use crate::journal::RecordedChoice;
use crate::journal::Usage;
use crate::journal::now_ms;
use crate::mcp::Servers;
use crate::queue::Queue;
use crate::updates::Feed;
use crate::updates::describe;

/// How long closing the agent's thread may take before its process is stopped anyway.
const CLOSE_TIMEOUT: Duration = Duration::from_secs(5);

/// One connection to the Host.
pub(crate) type ClientId = u64;

/// An attached client: how to reach it, and the client tools it runs.
#[derive(Clone)]
pub(crate) struct ClientLink {
    pub(crate) cx: ConnectionTo<HostClient>,
    pub(crate) client_tools: Arc<[String]>,
    /// Its connection's count of what waits to be sent, where too much closes it (the WebSocket).
    pub(crate) backlog: Option<Arc<dyn Backlog>>,
    /// It observes the thread (`thread/attach`'s `observe`): it's sent what clients are, but
    /// isn't one of them.
    pub(crate) observer: bool,
    /// It attached with `thread/run`, as `weave run` does: a script following its run, not a
    /// person, so a headless thread doesn't offer it what its policy would reject (WVE-147).
    pub(crate) run: bool,
}

/// A connection that closes a client with too much waiting to be sent, as having fallen behind.
pub(crate) trait Backlog: Send + Sync {
    /// About `bytes` of replay are on their way. A client asked for them, so they don't count
    /// towards falling behind: only what it can't keep up with does.
    fn replaying(&self, bytes: usize);
}

/// What JSON-RPC adds around a notification's params, with room to spare.
const NOTIFICATION_ENVELOPE: usize = 64;

/// A connection's `clientId`.
pub(crate) fn client_id(client: ClientId) -> String {
    format!("c{client}")
}

/// What a thread's agent says about it now: its modes and config options.
#[derive(Clone, Debug, Default)]
pub(crate) struct Snapshot {
    pub(crate) modes: Option<SessionModeState>,
    pub(crate) config_options: Vec<SessionConfigOption>,
}

impl Snapshot {
    fn apply(&mut self, update: &SessionUpdate) {
        match update {
            SessionUpdate::CurrentModeUpdate(update) => {
                if let Some(modes) = &mut self.modes {
                    modes.current_mode_id = update.current_mode_id.clone();
                }
            }
            SessionUpdate::ConfigOptionUpdate(update) => {
                self.config_options = update.config_options.clone();
            }
            _ => {}
        }
    }
}

/// Where an attaching client's replay starts.
pub(crate) enum ReplayFrom {
    /// The whole journal.
    Start,
    /// After the last event the client handled, unless that was in another journal.
    After(JournalPosition),
    /// Nothing: from what happens next, as for a run that attaches to see its turn.
    Now,
}

/// How an attaching client is answered: before its replay, so it knows where it starts.
pub(crate) enum AttachReply {
    /// `thread/create`.
    Created(Responder<ThreadState>),
    /// `thread/attach`.
    Attached(Responder<AttachThreadResponse>),
    /// `thread/run` with `attach`, which answers once its turn has started.
    Run(oneshot::Sender<ThreadState>),
}

impl AttachReply {
    fn send(self, state: ThreadState, replay: Replay) {
        let sent = match self {
            Self::Created(responder) => responder.respond(state),
            Self::Attached(responder) => responder.respond(AttachThreadResponse { state, replay }),
            Self::Run(sender) => {
                let _ = sender.send(state);
                Ok(())
            }
        };
        if let Err(error) = sent {
            tracing::debug!(%error, "couldn't answer an attaching client");
        }
    }

    pub(crate) fn fail(self, error: Error) {
        match self {
            Self::Created(responder) => {
                let _ = responder.respond_with_error(error);
            }
            Self::Attached(responder) => {
                let _ = responder.respond_with_error(error);
            }
            Self::Run(_) => {}
        }
    }
}

/// A client's answer to a pending request.
#[derive(Clone, serde::Serialize, serde::Deserialize)]
pub(crate) enum Answer {
    Permission(RequestPermissionResponse),
    Elicitation(CreateElicitationResponse),
    ClientTool(ClientToolResult),
}

/// The agent called a client tool on the Host MCP server: a pending request for the client
/// that sent the running turn's latest prompt or steer.
pub(crate) struct ClientToolCall {
    /// Which call it is, should the agent cancel it.
    pub(crate) call: u64,
    pub(crate) tool: String,
    pub(crate) arguments: Map<String, Value>,
    pub(crate) reply: oneshot::Sender<ClientToolResult>,
}

pub(crate) enum Command {
    /// Attach a client: answer it, send it the journal after `after`, then what follows.
    Attach {
        client: ClientId,
        /// Boxed, as the largest command by far.
        link: Box<ClientLink>,
        from: ReplayFrom,
        /// Worth telling the client, such as skipped MCP servers.
        notices: Vec<String>,
        trace: Option<PathBuf>,
        reply: AttachReply,
    },
    Detach {
        client: ClientId,
    },
    Prompt {
        origin: TurnOrigin,
        thread_id: ThreadId,
        prompt: Vec<ContentBlock>,
        /// The request key it came under, journaled with its turn.
        key: Option<String>,
        /// The position of the turn's `turnStarted` and its id, once it has started.
        reply: oneshot::Sender<Result<(u64, TurnId), Error>>,
    },
    /// `queue/add`: a prompt for the end of the queue, or a turn now if nothing runs or waits.
    Enqueue {
        origin: TurnOrigin,
        prompt: Vec<ContentBlock>,
        key: Option<String>,
        reply: oneshot::Sender<Result<AddQueuedResponse, Error>>,
    },
    /// `queue/remove`.
    Unqueue {
        queued_id: String,
        by: TurnOrigin,
        reply: oneshot::Sender<RemoveQueuedResponse>,
    },
    /// `queue/resume`.
    ResumeQueue {
        by: TurnOrigin,
        done: oneshot::Sender<()>,
    },
    /// The thread's latest turn, or the one `turn_id` names, for `threads/get`.
    LatestTurn {
        turn_id: Option<TurnId>,
        reply: oneshot::Sender<Option<LatestTurn>>,
    },
    /// A message for the running turn; see [`Steer`].
    Steer(Steer),
    Cancel {
        thread_id: ThreadId,
    },
    /// The Host stopped draining: start what waits in the queue.
    Advance,
    /// A client changed a mode or config option; every client hears of it.
    Changed {
        notification: Box<SessionNotification>,
    },
    Answer {
        pending_id: String,
        /// The answering client's `clientId`.
        by: String,
        answer: Answer,
        reply: oneshot::Sender<Result<(), Error>>,
    },
    /// A client is done with the thread, which closes if nothing else needs it.
    Close {
        client: ClientId,
        done: oneshot::Sender<()>,
    },
    /// Close the thread for good, as when it's deleted.
    End {
        reason: String,
        /// The client that closed it for everyone, if one did.
        by: Option<TurnOrigin>,
        done: oneshot::Sender<()>,
    },
    /// Stop the agent but leave the thread recoverable: the Host is stopping.
    Suspend {
        done: oneshot::Sender<()>,
    },
    /// The newest version of the thread's agent; clients hear of it if it's newer than the
    /// one the thread runs. `reannounce` broadcasts again even when `latest` didn't change,
    /// because `agents/update` just installed it and clients should refresh `agents/list`.
    UpdateAvailable {
        latest: String,
        reannounce: bool,
    },
    /// Where in a git repository the thread's directory is, read again after a turn.
    Located {
        git: Option<GitLocation>,
    },
    /// `thread/reopen`: once nothing runs or waits, take the thread up in a new process of
    /// the agent's current version.
    Reopen {
        reply: oneshot::Sender<Result<ReopenThreadResponse, Error>>,
    },
    ClientTool(ClientToolCall),
    /// The agent cancelled a client tool call.
    WithdrawClientTool {
        call: u64,
    },
    /// Its summary changed outside the task: its agent spoke to the Host MCP server, say, or a
    /// client opened it.
    SummaryChanged,
    /// Tell the thread's clients something, in the journal.
    Notice {
        text: String,
    },
    Publish {
        publication: Box<crate::visuals::Publication>,
        done: oneshot::Sender<Result<weave_host_protocol::visuals::Visual, String>>,
    },
    ReadVisual {
        request: weave_host_protocol::visuals::ReadVisualRequest,
        done: oneshot::Sender<Option<crate::visuals::Page>>,
    },
    /// Give the thread a title of the Host's (`thread/rename`, or the `rename_thread` Host
    /// tool), checked already with [`title`].
    Rename {
        title: String,
        /// The client that renamed it; none for its own agent.
        by: Option<TurnOrigin>,
        done: oneshot::Sender<()>,
    },
    /// Add and take off labels (`thread/label`), checked already: the labels after.
    Label {
        add: Vec<String>,
        remove: Vec<String>,
        by: Option<TurnOrigin>,
        done: oneshot::Sender<Result<Vec<String>, Error>>,
    },
    /// Name the thread its work goes on in (`thread/setSuccessor`), checked already to be
    /// one the Host knows whose successors don't lead back here.
    SetSuccessor {
        successor: ThreadId,
        by: Option<TurnOrigin>,
        done: oneshot::Sender<Result<(), Error>>,
    },
}

/// A title as `thread/rename` takes it: trimmed, and 1 to [`MAX_TITLE`] characters.
pub(crate) fn title(title: &str) -> Result<String, String> {
    let title = title.trim();
    if title.is_empty() {
        return Err("a title can't be empty".to_owned());
    }
    if title.chars().count() > MAX_TITLE {
        return Err(format!("a title is at most {MAX_TITLE} characters"));
    }
    Ok(title.to_owned())
}

/// `turn/steer`: a message for a running turn, waiting for the agent to take it.
pub(crate) struct Steer {
    pub(crate) origin: TurnOrigin,
    pub(crate) thread_id: ThreadId,
    pub(crate) prompt: Vec<ContentBlock>,
    pub(crate) reply: oneshot::Sender<Result<SteerTurnResponse, Error>>,
}

/// What a thread is, for listings and status.
#[derive(Clone, Debug)]
pub(crate) struct Summary {
    pub(crate) thread_id: ThreadId,
    pub(crate) agent_id: String,
    pub(crate) cwd: PathBuf,
    pub(crate) title: Option<String>,
    pub(crate) activity: Activity,
    pub(crate) clients: u32,
    pub(crate) policy: PermissionPolicy,
    pub(crate) last_activity_ms: u64,
    /// Where in a git repository `cwd` is, as the thread last read it.
    pub(crate) git: Option<GitLocation>,
    /// The thread whose agent started it, for a delegated thread.
    pub(crate) started_by: Option<ThreadId>,
    /// The other Host `started_by` is on, when it isn't this one.
    pub(crate) started_by_host: Option<String>,
    /// The thread its work goes on in, which a client named (WVE-168).
    pub(crate) successor: Option<ThreadId>,
    /// Its labels (WVE-173).
    pub(crate) labels: Vec<String>,
    /// Its context usage and last compaction (WVE-174).
    pub(crate) usage: Usage,
    /// Its last agent message preview and timestamp (WVE-265).
    pub(crate) last_message: Option<LastMessage>,
    /// The other Host whose thread's agent began its running turn, if one did: that turn's
    /// agent reaches no other Host (ADR 0029's one hop).
    pub(crate) turn_from_host: Option<String>,
    /// The name of its agent process ([`crate::AGENT_PROCESS_VARIABLE`]).
    pub(crate) agent_process: String,
    /// The client that opened it last, and when.
    pub(crate) opened: Option<(TurnOrigin, u64)>,
}

impl Summary {
    pub(crate) fn listing(&self) -> ThreadListing {
        let mut info = SessionInfo::new(self.thread_id.clone(), self.cwd.clone());
        info.title.clone_from(&self.title);
        ThreadListing {
            info,
            agent_id: self.agent_id.clone(),
            state: ThreadStatus::Open,
            activity: Some(self.activity),
            clients: self.clients,
            headless: self.policy.is_headless(),
            last_activity_at: Some(self.last_activity_ms),
            git: self.git.clone(),
            started_by: self.started_by.clone(),
            started_by_host: self.started_by_host.clone(),
            continued_in: self.successor.clone(),
            opened_by: self.opened.as_ref().map(|(by, _)| by.clone()),
            opened_at: self.opened.as_ref().map(|(_, at)| *at),
            labels: self.labels.clone(),
            context: self.usage.context,
            last_compaction: self.usage.last_compaction,
            last_message: self.last_message.as_ref().map(|msg| msg.text.clone()),
            last_message_at: self.last_message.as_ref().map(|msg| msg.at),
        }
    }
}

/// The Host's handle on an open thread.
#[derive(Clone)]
pub(crate) struct ThreadHandle {
    pub(crate) commands: mpsc::UnboundedSender<Command>,
    pub(crate) agent: AgentHandle,
    pub(crate) session: AcpSession,
    pub(crate) key: LaunchKey,
    pub(crate) agent_id: String,
    /// Where the agent's protocol is traced, for each attached client that asked.
    pub(crate) traces: Arc<Traces>,
    pub(crate) summary: Arc<Mutex<Summary>>,
    /// Where newer versions of its agent are looked for.
    pub(crate) feed: Option<Feed>,
    pub(crate) previews: Arc<crate::visuals::preview::PrivateImages>,
    blank: Arc<AtomicBool>,
}

impl ThreadHandle {
    /// Send a command and wait for the thread to carry it out.
    pub(crate) async fn finish<T>(
        &self,
        command: impl FnOnce(oneshot::Sender<T>) -> Command,
    ) -> Result<T, Error> {
        let (done, finished) = oneshot::channel();
        self.send(command(done))?;
        finished.await.map_err(|_| ended())
    }

    pub(crate) fn send(&self, command: Command) -> Result<(), Error> {
        self.commands.send(command).map_err(|_| ended())
    }

    pub(crate) fn summary(&self) -> Summary {
        lock(&self.summary).clone()
    }

    /// `by` opened it: listings say so from now on.
    pub(crate) fn opened_by(&self, by: TurnOrigin) {
        lock(&self.summary).opened = Some((by, now_ms()));
        let _ = self.send(Command::SummaryChanged);
    }

    /// Whether the thread is blank: `thread/create` opened it, and nobody has prompted it.
    /// There's nothing in it to come back to.
    pub(crate) fn is_blank(&self) -> bool {
        self.blank.load(Ordering::Relaxed)
    }
}

pub(crate) fn ended() -> Error {
    Error::invalid_request().data("the thread has ended")
}

/// What a newly opened thread starts with.
pub(crate) struct Opened {
    pub(crate) thread_id: ThreadId,
    pub(crate) agent_sessions: Vec<ThreadId>,
    pub(crate) instance: Instance,
    pub(crate) agent: ThreadAgent,
    /// The agent as the Host resolved it, to start again if the thread is reopened.
    pub(crate) resolved: Agent,
    pub(crate) journal: Journal,
    pub(crate) policy: PermissionPolicy,
    pub(crate) snapshot: Snapshot,
    pub(crate) cwd: PathBuf,
    pub(crate) additional_directories: Vec<PathBuf>,
    /// Opened by `thread/create`, so blank until it's prompted.
    pub(crate) blank: bool,
    /// Its agent's MCP servers: the Host MCP server's declaration, and their statuses.
    pub(crate) servers: Servers,
    /// The title the Host keeps for it, from its journal.
    pub(crate) title: Option<String>,
    /// The last title its agent gave it, from its journal, shown until it's renamed.
    pub(crate) agent_title: Option<String>,
    /// When someone last did something in it, from its journal.
    pub(crate) last_activity_ms: Option<u64>,
    /// Where in a git repository `cwd` is.
    pub(crate) git: Option<GitLocation>,
    /// Prompts waiting for its next turns, from its journal.
    pub(crate) queue: Queue,
    /// The thread whose agent started it, for a delegated thread.
    pub(crate) started_by: Option<ThreadId>,
    /// The other Host `started_by` is on, when it isn't this one.
    pub(crate) started_by_host: Option<String>,
    /// The thread its work goes on in, as its journal says.
    pub(crate) successor: Option<ThreadId>,
    /// Its labels, as its journal says or as it was started with.
    pub(crate) labels: Vec<String>,
    /// Its context usage and last compaction, as its journal says.
    pub(crate) usage: Usage,
    /// Its last agent message preview, as its journal says (WVE-265).
    pub(crate) last_message: Option<LastMessage>,
    /// The turn a stopped Host cut off, for a headless thread to continue first.
    pub(crate) continuation: Option<Continuation>,
}

/// A headless thread's turn that a Host stopping or crashing cut off, which it continues in a
/// turn of its own as it opens, from the same origin, so whoever began it hears how it ends
/// (WVE-144, ADR 0011). The continuation's start is journaled with the interrupted turn's end,
/// before the agent is prompted, so whoever reads the journal finds the one with the other
/// (WVE-168).
pub(crate) struct Continuation {
    /// A checkpoint keeps the same turn, without a synthetic continuation.
    pub(crate) resume: Option<(Checkpoint, Vec<ContentBlock>)>,
    pub(crate) origin: TurnOrigin,
    /// The continuation's own id.
    pub(crate) turn_id: TurnId,
    /// When its start was journaled.
    pub(crate) started_ms: u64,
}

/// What a continuation prompts the agent with.
pub(crate) const CONTINUE: &str = "[weave] The weave Host stopped while your last turn ran, so it was cut off. \
                        Carry on from where you left off; check what you'd already done first, \
                        since your last steps may not have finished.";

/// Start the task that owns a thread, and register it with the Host.
pub(crate) fn start(shared: &Arc<Shared>, opened: Opened) -> ThreadHandle {
    let Opened {
        thread_id,
        agent_sessions,
        instance,
        agent,
        resolved,
        journal,
        policy,
        snapshot,
        cwd,
        additional_directories,
        blank,
        servers,
        title,
        agent_title,
        last_activity_ms,
        git,
        queue,
        started_by,
        started_by_host,
        successor,
        labels,
        usage,
        last_message,
        continuation,
    } = opened;
    let blank = Arc::new(AtomicBool::new(blank));
    let (commands_tx, commands) = mpsc::unbounded_channel();
    // Taking a thread up isn't activity: it keeps the time its journal last saw some.
    let last_activity_ms = last_activity_ms.unwrap_or_else(now_ms);
    let shown_title = title.clone().or(agent_title);
    let summary = Arc::new(Mutex::new(Summary {
        thread_id: thread_id.clone(),
        agent_id: agent.id.clone(),
        cwd: cwd.clone(),
        title: shown_title.clone(),
        activity: Activity::Idle,
        clients: 0,
        policy: policy.clone(),
        last_activity_ms,
        git: git.clone(),
        started_by: started_by.clone(),
        started_by_host: started_by_host.clone(),
        successor: successor.clone(),
        labels: labels.clone(),
        usage: usage.clone(),
        last_message: last_message.clone(),
        turn_from_host: None,
        agent_process: instance.process.clone(),
        opened: None,
    }));
    let Instance {
        agent_id: _,
        connection,
        events,
        key,
        traces,
        process: _,
    } = instance;
    let options = key.options();
    let session = AcpSession::new(&thread_id, agent_sessions.last());
    let handle = ThreadHandle {
        commands: commands_tx,
        session: session.clone(),
        agent: connection.handle(),
        key,
        agent_id: agent.id.clone(),
        traces: Arc::clone(&traces),
        summary: Arc::clone(&summary),
        feed: resolved.feed(),
        previews: Arc::default(),
        blank: Arc::clone(&blank),
    };
    {
        let mut registry = shared.registry();
        registry.threads.insert(thread_id.clone(), handle.clone());
        registry.known.insert(
            thread_id.clone(),
            Recorded {
                agent_sessions,
                agent: handle.key.spec().clone(),
                choice: Some(RecordedChoice::Named(agent.id.clone())),
                cwd: cwd.clone(),
                policy: policy.clone(),
                closed: false,
                last_activity_ms,
                title: shown_title,
                git,
                started_by,
                started_by_host,
                successor,
                labels,
                usage,
                last_message: last_message.clone(),
            },
        );
    }
    servers.bind(&thread_id);
    let mut actor = Actor {
        root: thread_id,
        session,
        servers,
        shared: Arc::clone(shared),
        handle: connection.handle(),
        connection: Some(connection),
        events,
        commands,
        journal,
        clients: BTreeMap::new(),
        observers: BTreeMap::new(),
        children: Vec::new(),
        turns: HashMap::new(),
        queue,
        pending: Vec::new(),
        steers: HashMap::new(),
        next_steer: 1,
        checkpoint: None,
        policy,
        tool_kinds: ToolKinds::default(),
        previews: Arc::clone(&handle.previews),
        snapshot,
        agent,
        resolved,
        options,
        traces,
        update: None,
        reopens: Vec::new(),
        cwd,
        additional_directories,
        summary,
        renamed: title,
        messages: MessageTracker::from_carried(last_message),
        reported: Reported::default(),
        closed_by: None,
        blank,
        idle_since: None,
        close_when_unused: false,
        stopping: None,
        waiting: Vec::new(),
    };
    // Before the task runs, so no queued prompt starts ahead of it.
    if let Some(continuation) = continuation {
        actor.continue_interrupted(continuation);
    }
    tokio::spawn(actor.run());
    handle
}

struct Turn {
    id: TurnId,
    started_ms: u64,
    origin: TurnOrigin,
    /// Who sent its latest prompt or steer, which client tool calls go to.
    latest: TurnOrigin,
}

enum PendingRequest {
    Permission(PermissionRequest),
    Elicitation(ElicitationRequest),
    ClientTool {
        call: ClientToolCall,
        target: ClientId,
    },
}

/// A request waiting on a person.
struct Pending {
    id: String,
    thread_id: Option<ThreadId>,
    created_ms: u64,
    request: PendingRequest,
    /// The deadline and fallback for an offer to a person.
    offered: Option<Offered>,
}

/// A request a headless thread's policy would have rejected, or an elicitation it would have
/// dismissed. Reject offers it while attended (WVE-147). Wait offers it through detachment
/// (WVE-281). Both keep the original policy answer and the same fixed deadline.
struct Offered {
    /// When the answer deadline, counted from the offer, passes.
    deadline: Instant,
    /// For a permission request, the policy's answer and the kind of tool it asked about.
    rejection: Option<(RequestPermissionResponse, ToolKind)>,
}

/// Why an offered request got its policy's answer after all.
#[derive(Clone, Copy)]
enum Expiry {
    /// Nobody answered it in time.
    Deadline(Duration),
    /// The last client attached left before anyone answered it.
    Unattended,
}

impl Expiry {
    /// When it expired, as a notice says it.
    fn when(self) -> String {
        match self {
            Self::Deadline(after) => format!("after {}", span(after)),
            Self::Unattended => "when the last client left".to_owned(),
        }
    }
}

fn fallback(rejection: Option<&(RequestPermissionResponse, ToolKind)>) -> Answer {
    match rejection {
        Some((response, _)) => Answer::Permission(response.clone()),
        None => Answer::Elicitation(CreateElicitationResponse::new(ElicitationAction::Cancel)),
    }
}

impl PendingRequest {
    fn respond(self, answer: Answer) -> Result<(), Error> {
        match (self, answer) {
            (PendingRequest::Permission(request), Answer::Permission(response)) => {
                request.respond_with(response)
            }
            (PendingRequest::Elicitation(request), Answer::Elicitation(response)) => {
                request.respond_with(response)
            }
            (PendingRequest::ClientTool { call, .. }, Answer::ClientTool(result)) => {
                let _ = call.reply.send(result);
                Ok(())
            }
            _ => Ok(()),
        }
    }
}

impl Pending {
    /// The agent's request, for one it sent over ACP.
    fn key(&self) -> Option<RequestKey> {
        match &self.request {
            PendingRequest::Permission(request) => Some(request.key),
            PendingRequest::Elicitation(request) => Some(request.key),
            PendingRequest::ClientTool { .. } => None,
        }
    }

    /// The client tool call `call`, or the client tool calls for `client`.
    fn is_call(&self, which: u64) -> bool {
        matches!(&self.request, PendingRequest::ClientTool { call, .. } if call.call == which)
    }

    fn is_for(&self, client: ClientId) -> bool {
        matches!(&self.request, PendingRequest::ClientTool { target, .. } if *target == client)
    }

    /// As clients see it.
    fn describe(&self) -> weave_host_protocol::pending::PendingRequest {
        weave_host_protocol::pending::PendingRequest {
            id: self.id.clone(),
            thread_id: self.thread_id.clone(),
            created_at: self.created_ms,
            request: match &self.request {
                PendingRequest::Permission(request) => PendingKind::Permission {
                    request: request.request.clone(),
                },
                PendingRequest::Elicitation(request) => PendingKind::Elicitation {
                    request: request.request.clone(),
                },
                PendingRequest::ClientTool { call, target } => PendingKind::ClientTool {
                    tool: call.tool.clone(),
                    arguments: call.arguments.clone(),
                    target: client_id(*target),
                },
            },
        }
    }

    fn cancel(self) {
        self.cancel_with("The tool call was cancelled before the client answered.");
    }

    /// Cancel it; a client tool call's agent is told `why`.
    fn cancel_with(self, why: &str) {
        let _ = match self.request {
            PendingRequest::Permission(request) => request.cancel(),
            PendingRequest::Elicitation(request) => request.cancel(),
            PendingRequest::ClientTool { call, .. } => {
                let _ = call.reply.send(ClientToolResult::error(why));
                Ok(())
            }
        };
    }

    fn withdrawn(self) {
        let _ = match self.request {
            PendingRequest::Permission(request) => request.withdrawn(),
            PendingRequest::Elicitation(request) => request.withdrawn(),
            // Its caller has gone.
            PendingRequest::ClientTool { .. } => Ok(()),
        };
    }
}

/// How a thread stops.
enum Ending {
    /// Closed: the agent's thread too, and the journal says so.
    Closed(String),
    /// The agent went away by itself.
    AgentGone(String),
    /// The Host is stopping; the journal stays open for a later Host to recover.
    Suspended,
}

/// What attached clients were last told about the thread, to tell them what changes.
#[derive(Default, PartialEq)]
struct Reported {
    activity: Option<Activity>,
    clients: Option<u32>,
    title: Option<String>,
    blank: Option<bool>,
    git: Option<GitLocation>,
    mcp_servers: Option<Vec<McpServerStatus>>,
    /// When it last opened: watchers hear of it, attached clients don't.
    opened_at: Option<u64>,
    /// Its successor: watchers hear of it, attached clients have its `continuedIn` event.
    successor: Option<ThreadId>,
    /// Its labels: watchers hear of them, attached clients have its `labelled` events.
    labels: Vec<String>,
    /// Its context usage as last reported to watchers, which hear again once it moves by a
    /// step (WVE-174); attached clients have its `usage_update`s.
    context: Option<ContextUsage>,
    last_compaction: Option<LastCompaction>,
    /// Its last agent message preview as last reported to watchers (WVE-265).
    last_message: Option<LastMessage>,
}

/// The context usage to report, `now`, given what was `reported`: that again until usage moves
/// by at least a hundredth of the window, or the window changes.
fn stepped(reported: Option<ContextUsage>, now: Option<ContextUsage>) -> Option<ContextUsage> {
    match (reported, now) {
        (Some(reported), Some(now))
            if reported.size == now.size
                && reported.used.abs_diff(now.used) < (now.size / 100).max(1) =>
        {
            Some(reported)
        }
        _ => now,
    }
}

struct Actor {
    root: ThreadId,
    session: AcpSession,
    /// The MCP servers of the agent's process, which go with it: the Host MCP server's
    /// declaration, and their statuses.
    servers: Servers,
    shared: Arc<Shared>,
    handle: AgentHandle,
    connection: Option<AgentConnection>,
    events: mpsc::UnboundedReceiver<AgentEvent>,
    commands: mpsc::UnboundedReceiver<Command>,
    journal: Journal,
    clients: BTreeMap<ClientId, ClientLink>,
    /// Observers, sent what clients are: they don't count as clients, don't keep the thread
    /// open or close it, and run no client tools.
    observers: BTreeMap<ClientId, ClientLink>,
    /// Subagent threads the agent reported under this one, in order.
    children: Vec<ThreadId>,
    /// Turns running, by thread: this one's, or a subagent's.
    turns: HashMap<ThreadId, Turn>,
    /// Prompts waiting for the thread's next turns.
    queue: Queue,
    pending: Vec<Pending>,
    /// Messages steered into turns, by tag, until the agent answers.
    steers: HashMap<u64, Steer>,
    next_steer: u64,
    checkpoint: Option<Checkpoint>,
    policy: PermissionPolicy,
    /// Each tool call's kind, as reported, for the policy.
    tool_kinds: ToolKinds,
    previews: Arc<crate::visuals::preview::PrivateImages>,
    snapshot: Snapshot,
    agent: ThreadAgent,
    /// The agent as the Host resolved it when its process started.
    resolved: Agent,
    /// The client services its process is offered.
    options: ClientOptions,
    traces: Arc<Traces>,
    /// A newer version of the agent, once one is known.
    update: Option<AgentUpdate>,
    /// `thread/reopen`s waiting for the turn and requests to end.
    reopens: Vec<oneshot::Sender<Result<ReopenThreadResponse, Error>>>,
    cwd: PathBuf,
    additional_directories: Vec<PathBuf>,
    summary: Arc<Mutex<Summary>>,
    /// The title the thread was renamed to through the Host, which the agent's titles don't
    /// replace.
    renamed: Option<String>,
    /// Tracks the agent's latest message across chunks, committed to `summary` when not running.
    messages: MessageTracker,
    reported: Reported,
    /// The client closing it for everyone, for the journal's `closed`.
    closed_by: Option<TurnOrigin>,
    /// Whether the thread is blank; see [`ThreadHandle::is_blank`].
    blank: Arc<AtomicBool>,
    /// When nothing last needed the thread; it closes once that's the idle grace ago.
    idle_since: Option<Instant>,
    /// A client that left asked for the thread to close once nothing needs it, rather than
    /// after the idle grace; one attaching takes that back.
    close_when_unused: bool,
    stopping: Option<Ending>,
    /// Told once the thread has stopped.
    waiting: Vec<oneshot::Sender<()>>,
}

impl Actor {
    async fn run(mut self) {
        loop {
            // A blank thread has nothing to come back to, so it doesn't wait long — unless a
            // Session's layout still holds a Block for it (e.g. an inactive tab).
            let grace = if self.blank.load(Ordering::Relaxed)
                && !self.shared.sessions.holds_thread(&self.root)
            {
                self.shared.config.blank_grace
            } else {
                self.shared.config.idle_grace
            };
            let deadline = self.idle_since.map(|since| since + grace);
            let expires = self
                .pending
                .iter()
                .filter_map(|pending| pending.offered.as_ref().map(|offered| offered.deadline))
                .min();
            tokio::select! {
                command = self.commands.recv() => match command {
                    Some(command) => self.command(command),
                    None => self.stop(Ending::Suspended),
                },
                event = self.events.recv() => match event {
                    Some(event) => self.agent_event(event),
                    None => self.stop(Ending::AgentGone("the agent exited".to_owned())),
                },
                () = sleep_until(deadline), if deadline.is_some() => {
                    self.stop(Ending::Closed("idle".to_owned()));
                }
                () = sleep_until(expires), if expires.is_some() => {
                    self.expire_due();
                }
            }
            // Only Reject shortens the offer when the last attending client goes away,
            // whether it detached, closed or lost its connection.
            if self.stopping.is_none()
                && self.policy.otherwise == Unapproved::Reject
                && !self.attended()
            {
                self.expire(|_| true, Expiry::Unattended);
            }
            if self.stopping.is_none()
                && !self.reopens.is_empty()
                && self.turns.is_empty()
                && self.pending.is_empty()
            {
                self.reopen().await;
            }
            if self.stopping.is_none() && self.reopens.is_empty() {
                self.advance();
            }
            if self.close_when_unused && self.is_idle() {
                self.stop(Ending::Closed("closed".to_owned()));
            }
            if let Some(ending) = self.stopping.take() {
                self.finish(ending).await;
                return;
            }
            self.idle_since = if self.is_idle() {
                Some(self.idle_since.unwrap_or_else(Instant::now))
            } else {
                None
            };
            self.update_summary();
        }
    }

    fn stop(&mut self, ending: Ending) {
        if self.stopping.is_none() {
            self.stopping = Some(ending);
        }
    }

    fn is_idle(&self) -> bool {
        self.clients.is_empty() && self.turns.is_empty() && self.pending.is_empty()
    }

    /// Whether a person may be attached to answer what a headless thread's policy would reject:
    /// a client attached other than a run following itself. Observers aren't clients.
    fn attended(&self) -> bool {
        self.clients.values().any(|link| !link.run)
    }

    /// Wait keeps the same offer alive even when the last person leaves.
    fn can_offer(&self) -> bool {
        self.policy.otherwise == Unapproved::Wait || self.attended()
    }

    fn command(&mut self, command: Command) {
        match command {
            Command::Attach {
                client,
                link,
                from,
                notices,
                trace,
                reply,
            } => self.attach(client, *link, from, notices, trace, reply),
            Command::Detach { client } => {
                self.observers.remove(&client);
                self.clients.remove(&client);
                self.client_left(client);
            }
            Command::Prompt {
                origin,
                thread_id,
                prompt,
                key,
                reply,
            } => {
                let turn_id = crate::queue::new_id();
                let started = self
                    .prompt(
                        origin.clone(),
                        thread_id,
                        prompt,
                        None,
                        turn_id.clone(),
                        key,
                        None,
                    )
                    .map(|seq| (seq, turn_id));
                // Prompting the thread resumes its queue, after this turn.
                if started.is_ok() {
                    self.resume(origin);
                }
                let _ = reply.send(started);
            }
            Command::Enqueue {
                origin,
                prompt,
                key,
                reply,
            } => {
                let _ = reply.send(self.enqueue(origin, prompt, key));
            }
            Command::Unqueue {
                queued_id,
                by,
                reply,
            } => {
                let removed = self.queue.take(&queued_id);
                if removed.is_some() {
                    self.record(Entry::Unqueued {
                        queued_id,
                        by: Some(by),
                    });
                }
                let _ = reply.send(RemoveQueuedResponse { removed });
            }
            Command::ResumeQueue { by, done } => {
                self.resume(by);
                let _ = done.send(());
            }
            Command::LatestTurn { turn_id, reply } => {
                let _ = reply.send(self.turn(turn_id.as_deref()));
            }
            Command::Steer(steer) => self.steer(steer),
            Command::Cancel { thread_id } => self.cancel(&thread_id),
            Command::Changed { notification } => {
                if notification.session_id == self.root {
                    self.snapshot.apply(&notification.update);
                }
                self.record(Entry::Update { notification });
            }
            Command::Answer {
                pending_id,
                by,
                answer,
                reply,
            } => {
                let _ = reply.send(self.answer(&pending_id, by, answer));
            }
            // An observer leaving closes nothing.
            Command::Close { client, done } if self.observers.remove(&client).is_some() => {
                let _ = done.send(());
            }
            Command::Close { client, done } => {
                self.clients.remove(&client);
                self.client_left(client);
                if self.is_idle() {
                    self.waiting.push(done);
                    self.stop(Ending::Closed("closed".to_owned()));
                } else {
                    // Still needed by its turn or a request, it closes once it isn't. Another
                    // client attached decides for itself.
                    self.close_when_unused = self.clients.is_empty();
                    let _ = done.send(());
                }
            }
            Command::End { reason, by, done } => {
                self.waiting.push(done);
                self.closed_by = by;
                self.stop(Ending::Closed(reason));
            }
            Command::Suspend { done } => {
                self.waiting.push(done);
                self.stop(Ending::Suspended);
            }
            Command::Advance => self.advance(),
            Command::UpdateAvailable { latest, reannounce } => {
                self.update_available(latest, reannounce);
            }
            Command::Located { git } => {
                if let Some(recorded) = self.shared.registry().known.get_mut(&self.root) {
                    recorded.git.clone_from(&git);
                }
                lock(&self.summary).git = git;
            }
            Command::Reopen { reply } => self.reopens.push(reply),
            Command::ClientTool(call) => self.client_tool(call),
            Command::WithdrawClientTool { call } => {
                if let Some(index) = self.pending.iter().position(|p| p.is_call(call)) {
                    let pending = self.pending.remove(index);
                    self.resolved(&pending.id, Resolution::Withdrawn, None);
                    pending.withdrawn();
                }
            }
            Command::SummaryChanged => self.update_summary(),
            Command::Notice { text } => {
                self.record(Entry::Notice { text });
            }
            Command::Publish { publication, done } => {
                if !self.turns.contains_key(&self.root) {
                    let _ = done.send(Err("Only a running turn can publish a Visual.".into()));
                    return;
                }
                let result = publication
                    .commit(self.journal.records())
                    .map(|(visual, page)| {
                        self.record(Entry::Visual {
                            visual: visual.clone(),
                            page,
                        });
                        visual
                    });
                let _ = done.send(result);
            }
            Command::ReadVisual { request, done } => {
                let _ = done.send(crate::visuals::find(
                    self.shared.config.journals.as_deref(),
                    self.journal.records(),
                    &request,
                ));
            }
            Command::Rename { title, by, done } => {
                lock(&self.summary).title = Some(title.clone());
                self.renamed = Some(title.clone());
                self.record(Entry::Renamed { title, by });
                let _ = done.send(());
            }
            Command::Label {
                add,
                remove,
                by,
                done,
            } => {
                let _ = done.send(self.label(add, remove, by));
            }
            Command::SetSuccessor {
                successor,
                by,
                done,
            } => {
                let _ = done.send(self.set_successor(successor, by));
            }
        }
    }

    /// A client tool call goes to the client that sent the running turn's latest prompt or
    /// steer, if it's attached and runs the tool; otherwise the agent learns why not at once.
    fn client_tool(&mut self, call: ClientToolCall) {
        let target = match self.turns.get(&self.root).map(|turn| &turn.latest) {
            None => Err("No turn is running, so nobody's device can run it.".to_owned()),
            Some(TurnOrigin::Run {}) => Err(
                "This turn came from a headless run, so no person's device is attached.".to_owned(),
            ),
            Some(TurnOrigin::Thread { report: false, .. }) => Err(
                "This turn came from another thread's agent, so no person's device is attached."
                    .to_owned(),
            ),
            Some(TurnOrigin::Thread { report: true, .. }) => Err(
                "This turn is the Host's report on another thread, so no person's device is \
                 attached."
                    .to_owned(),
            ),
            Some(TurnOrigin::Service { label, .. }) => Err(format!(
                "This turn came from {label}, through a service, so no person's device is \
                 attached."
            )),
            Some(TurnOrigin::Client { id, .. }) => self
                .clients
                .iter()
                .find(|(client, _)| client_id(**client) == *id)
                .ok_or_else(|| {
                    "The device of the person who sent this turn isn't connected.".to_owned()
                })
                .and_then(|(client, link)| {
                    if link.client_tools.contains(&call.tool) {
                        Ok(*client)
                    } else {
                        Err(format!(
                            "The device of the person who sent this turn can't run {}.",
                            call.tool
                        ))
                    }
                }),
        };
        match target {
            Ok(target) => {
                let thread_id = Some(self.root.clone());
                self.ask(thread_id, PendingRequest::ClientTool { call, target }, None);
            }
            Err(why) => {
                let _ = call.reply.send(ClientToolResult::error(why));
            }
        }
    }

    /// `client` left: the client tool calls only it could answer fail, as ones that may have
    /// run.
    fn client_left(&mut self, client: ClientId) {
        let (left, kept): (Vec<_>, Vec<_>) = std::mem::take(&mut self.pending)
            .into_iter()
            .partition(|pending| pending.is_for(client));
        self.pending = kept;
        for pending in left {
            self.resolved(&pending.id, Resolution::Cancelled, None);
            pending.cancel_with(
                "The device that was to run the tool went away before it answered; the tool \
                 may have run.",
            );
        }
    }

    /// The newest version of the agent is `latest`: tell attached clients if it's newer than
    /// the one running, once per `latest` unless `reannounce` says `agents/update` just installed
    /// it.
    fn update_available(&mut self, latest: String, reannounce: bool) {
        let Some(release) = &self.agent.release else {
            return;
        };
        let newer = compare(&latest, &release.version) == Order::Greater;
        let already_told = self
            .update
            .as_ref()
            .is_some_and(|update| update.latest == latest);
        if !newer || (already_told && !reannounce) {
            return;
        }
        let update = AgentUpdate {
            agent_id: self.agent.id.clone(),
            name: release.name.clone(),
            running: release.version.clone(),
            latest,
        };
        self.update = Some(update.clone());
        self.broadcast(&UpdateAvailableNotification {
            thread_id: self.root.clone(),
            update,
        });
    }

    fn attach(
        &mut self,
        client: ClientId,
        link: ClientLink,
        from: ReplayFrom,
        notices: Vec<String>,
        trace: Option<PathBuf>,
        reply: AttachReply,
    ) {
        if !link.observer {
            self.close_when_unused = false;
        }
        // What the agent sent before the request that brought this client here was answered
        // (a load's replay, say) goes into the journal first.
        while let Ok(event) = self.events.try_recv() {
            self.agent_event(event);
        }
        let journal_id = self.journal.id();
        let (from, reset) = match from {
            ReplayFrom::After(after) if after.journal == journal_id => {
                (after.seq.saturating_add(1), false)
            }
            ReplayFrom::After(_) | ReplayFrom::Start => (1, true),
            ReplayFrom::Now => (self.journal.head().saturating_add(1), false),
        };
        if link.observer {
            self.observers.insert(client, link.clone());
        } else {
            self.clients.insert(client, link.clone());
        }
        let state = self.state(notices, trace);
        reply.send(state, Replay { from, reset });
        let skip = usize::try_from(from).unwrap_or(usize::MAX);
        let replay: Vec<ThreadEventNotification> = self
            .journal
            .records()
            .iter()
            .enumerate()
            .skip(skip)
            .filter_map(|(seq, record)| {
                Some(ThreadEventNotification {
                    thread_id: self.root.clone(),
                    seq: u64::try_from(seq).unwrap_or(u64::MAX),
                    at: record.at,
                    event: record.entry.event()?,
                })
            })
            .collect();
        // A long journal's replay is sent far faster than a WebSocket carries it.
        if let Some(backlog) = &link.backlog {
            let bytes: usize = replay
                .iter()
                .map(|notification| {
                    serde_json::to_vec(notification).map_or(0, |line| line.len())
                        + NOTIFICATION_ENVELOPE
                })
                .sum();
            backlog.replaying(bytes);
        }
        for notification in replay {
            if link.cx.send_notification(notification).is_err() {
                self.clients.remove(&client);
                self.observers.remove(&client);
                return;
            }
        }
    }

    /// The thread as a client attaching now sees it.
    fn state(&self, notices: Vec<String>, trace: Option<PathBuf>) -> ThreadState {
        let summary = lock(&self.summary).clone();
        ThreadState {
            thread_id: self.root.clone(),
            agent: self.agent.clone(),
            cwd: self.cwd.clone(),
            additional_directories: self.additional_directories.clone(),
            git: summary.git,
            title: summary.title,
            state: ThreadStatus::Open,
            activity: self.activity(),
            clients: u32::try_from(self.clients.len()).unwrap_or(u32::MAX),
            blank: self.blank.load(Ordering::Relaxed),
            policy: self.policy.clone(),
            modes: self.snapshot.modes.clone(),
            config_options: self.snapshot.config_options.clone(),
            turns: self
                .turns
                .iter()
                .map(|(thread_id, turn)| RunningTurn {
                    thread_id: thread_id.clone(),
                    started_at: turn.started_ms,
                    origin: turn.origin.clone(),
                    turn_id: Some(turn.id.clone()),
                })
                .collect(),
            queue: self.queue.prompts.iter().cloned().collect(),
            queue_paused: self.queue.pause(),
            pending: self.pending.iter().map(Pending::describe).collect(),
            subagents: self.children.clone(),
            journal: JournalHead {
                id: self.journal.id(),
                head: self.journal.head(),
            },
            notices,
            mcp_servers: self.servers.statuses(),
            trace,
            update: self.update.clone(),
            started_by: summary.started_by,
            started_by_host: summary.started_by_host,
            continued_in: summary.successor,
            labels: summary.labels,
        }
    }

    /// Start the turn `turn_id` in `thread_id` with `prompt`: from the queue when `queued_id`
    /// names the queued prompt, under the request key `key` when there is one, continuing the
    /// interrupted turn `continues` when it names one.
    #[allow(clippy::too_many_arguments)]
    fn prompt(
        &mut self,
        origin: TurnOrigin,
        thread_id: ThreadId,
        prompt: Vec<ContentBlock>,
        queued_id: Option<String>,
        turn_id: TurnId,
        key: Option<String>,
        continues: Option<TurnId>,
    ) -> Result<u64, Error> {
        if self.turns.contains_key(&thread_id) {
            return Err(errors::turn_running());
        }
        if self.shared.draining() {
            return Err(errors::host_stopping());
        }
        if thread_id == self.root {
            self.turn_from(&origin);
        }
        let checkpointed = thread_id == self.root && self.handle.checkpoints();
        if checkpointed {
            self.checkpoint = Some(Checkpoint::start(
                self.shared.config.journals.as_deref(),
                &self.root,
                turn_id.clone(),
            )?);
        } else {
            self.handle
                .prompt(self.session.for_agent(&thread_id), prompt.clone())?;
        }
        self.blank.store(false, Ordering::Relaxed);
        let (seq, at) = self.record(Entry::TurnStarted {
            thread_id: thread_id.clone(),
            at_ms: now_ms(),
            prompt: prompt.clone(),
            checkpointed,
            origin: Some(origin.clone()),
            queued_id,
            turn_id: Some(turn_id.clone()),
            key,
            continues,
        });
        self.turns.insert(
            thread_id,
            Turn {
                id: turn_id.clone(),
                started_ms: at,
                latest: origin.clone(),
                origin,
            },
        );
        if checkpointed {
            let sent = self
                .journal
                .sync()
                .map_err(|e| Error::internal_error().data(e.to_string()))
                .and_then(|()| {
                    self.handle.checkpointed_prompt(
                        self.session.id.clone(),
                        prompt,
                        &turn_id,
                        false,
                    )
                });
            if let Err(error) = sent {
                self.turn_ended(self.root.clone(), Err(error.clone()));
                return Err(error);
            }
        }
        Ok(seq)
    }

    /// `queue/add`: a turn now, when no turn of the thread's own runs and nothing waits in a
    /// queue that would start, or else the end of the queue. Adding resumes a paused queue.
    fn enqueue(
        &mut self,
        origin: TurnOrigin,
        prompt: Vec<ContentBlock>,
        key: Option<String>,
    ) -> Result<AddQueuedResponse, Error> {
        let queued_id = crate::queue::new_id();
        self.resume(origin.clone());
        let free = !self.turns.contains_key(&self.root)
            && self.queue.prompts.is_empty()
            && self.reopens.is_empty()
            && self.stopping.is_none()
            && !self.shared.draining();
        if free {
            let root = self.root.clone();
            let seq = self.prompt(
                origin,
                root,
                prompt,
                Some(queued_id.clone()),
                queued_id.clone(),
                key,
                None,
            )?;
            return Ok(AddQueuedResponse {
                queued_id,
                seq,
                started: true,
            });
        }
        let (seq, at) = self.record(Entry::Queued {
            queued_id: queued_id.clone(),
            prompt: prompt.clone(),
            origin: origin.clone(),
            key,
        });
        self.queue.prompts.push_back(QueuedPrompt {
            id: queued_id.clone(),
            prompt,
            origin,
            queued_at: at,
        });
        Ok(AddQueuedResponse {
            queued_id,
            seq,
            started: false,
        })
    }

    /// Start a paused queue again, as `by` asked.
    fn resume(&mut self, by: TurnOrigin) {
        if self.queue.pause().is_some() {
            self.queue.paused = None;
            self.record(Entry::QueueResumed { by: Some(by) });
        }
    }

    /// Stop the queue starting turns, for `reason`, if prompts wait in it.
    fn pause(&mut self, reason: QueuePause) {
        if self.queue.prompts.is_empty() || self.queue.paused.is_some() {
            return;
        }
        self.queue.paused = Some(reason);
        self.record(Entry::QueuePaused { reason });
    }

    /// Start the first queued prompt, when no turn of the thread's own runs and the queue
    /// isn't paused. One the agent won't take goes back to the front, and the queue pauses.
    /// Add `add` to the thread's labels and take `remove` off: its labels after. A change is
    /// journaled; none, as for labels it has already, isn't.
    fn label(
        &mut self,
        add: Vec<String>,
        remove: Vec<String>,
        by: Option<TurnOrigin>,
    ) -> Result<Vec<String>, Error> {
        let before = lock(&self.summary).labels.clone();
        let mut labels: Vec<String> = before
            .iter()
            .filter(|label| !remove.contains(label))
            .cloned()
            .collect();
        for label in add {
            if !labels.contains(&label) {
                labels.push(label);
            }
        }
        if labels.len() > MAX_LABELS {
            return Err(Error::invalid_params().data(format!(
                "a thread carries at most {MAX_LABELS} labels; this would carry {}",
                labels.len()
            )));
        }
        if labels != before {
            lock(&self.summary).labels.clone_from(&labels);
            if let Some(recorded) = self.shared.registry().known.get_mut(&self.root) {
                recorded.labels.clone_from(&labels);
            }
            self.record(Entry::Labelled {
                labels: labels.clone(),
                by,
            });
        }
        Ok(labels)
    }

    /// Name the thread this one's work goes on in, once: the same again does nothing.
    fn set_successor(&mut self, successor: ThreadId, by: Option<TurnOrigin>) -> Result<(), Error> {
        let named = lock(&self.summary).successor.clone();
        match named {
            Some(named) if named == successor => return Ok(()),
            Some(named) => {
                return Err(Error::invalid_params().data(format!(
                    "this thread already continues in {named}; a thread's successor is named once"
                )));
            }
            None => {}
        }
        lock(&self.summary).successor = Some(successor.clone());
        if let Some(recorded) = self.shared.registry().known.get_mut(&self.root) {
            recorded.successor = Some(successor.clone());
        }
        self.record(Entry::ContinuedIn { successor, by });
        Ok(())
    }

    /// Continue the turn a stopped Host cut off, from its origin: prompt the agent for the
    /// continuation already journaled as started. One the agent won't take ends failed, so the
    /// continuation always ends.
    fn continue_interrupted(&mut self, continuation: Continuation) {
        let root = self.root.clone();
        self.turn_from(&continuation.origin);
        let mut latest = continuation.origin.clone();
        let sent = match continuation.resume {
            Some((state, prompt)) => {
                self.next_steer = state.steers.keys().next_back().copied().unwrap_or(0) + 1;
                if let Some(input) = state
                    .acknowledged
                    .iter()
                    .max()
                    .and_then(|tag| state.steers.get(tag))
                {
                    latest = input.origin.clone();
                }
                let cancelled = state.cancelled;
                self.checkpoint = Some(state);
                self.handle.checkpointed_prompt(
                    self.session.id.clone(),
                    prompt,
                    &continuation.turn_id,
                    cancelled,
                )
            }
            None => self.handle.prompt(
                self.session.id.clone(),
                vec![ContentBlock::from(CONTINUE.to_owned())],
            ),
        };
        self.turns.insert(
            root.clone(),
            Turn {
                id: continuation.turn_id,
                started_ms: continuation.started_ms,
                latest,
                origin: continuation.origin,
            },
        );
        match sent {
            Ok(()) => self.blank.store(false, Ordering::Relaxed),
            Err(error) => {
                tracing::warn!(thread = %self.root, %error, "couldn't continue an interrupted turn");
                self.turn_ended(root, Err(error));
            }
        }
    }

    fn advance(&mut self) {
        let free = !self.turns.contains_key(&self.root) && !self.shared.draining();
        if !free || !self.queue.is_ready() {
            return;
        }
        let Some(next) = self.queue.prompts.pop_front() else {
            return;
        };
        let root = self.root.clone();
        let started = self.prompt(
            next.origin.clone(),
            root,
            next.prompt.clone(),
            Some(next.id.clone()),
            next.id.clone(),
            None,
            None,
        );
        if let Err(error) = started {
            tracing::warn!(thread = %self.root, %error, "couldn't start a queued prompt");
            self.queue.prompts.push_front(next);
            self.pause(QueuePause::Failed);
        }
    }

    /// `turn/steer`: pass the message to the agent, whose answer comes back as
    /// [`AgentEvent::Steered`], in order with the turn's updates.
    fn steer(&mut self, steer: Steer) {
        // Only a turn the Host started is steered, so a turn ends only where the Host sees it.
        if !self.turns.contains_key(&steer.thread_id) {
            let _ = steer.reply.send(Ok(not_running()));
            return;
        }
        let tag = self.next_steer;
        self.next_steer += 1;
        if let Some(state) = &mut self.checkpoint
            && let Err(error) = state.steering(tag, &steer)
        {
            let _ = steer.reply.send(Err(error));
            return;
        }
        match self.handle.steer(
            self.session.for_agent(&steer.thread_id),
            steer.prompt.clone(),
            tag,
        ) {
            Ok(()) => {
                self.steers.insert(tag, steer);
            }
            Err(error) => {
                let _ = steer.reply.send(Err(error));
            }
        }
    }

    /// The agent answered a steered message: one it took is journaled where it joined the
    /// turn, after the updates the agent sent first.
    fn steered(&mut self, tag: u64, result: Result<SteerOutcome, Error>) {
        let Some(steer) = self.steers.remove(&tag) else {
            return;
        };
        let answer = match result {
            Ok(outcome @ (SteerOutcome::Injected | SteerOutcome::StartedNewTurn)) => {
                if outcome == SteerOutcome::StartedNewTurn {
                    tracing::warn!(
                        thread = %self.root,
                        "the agent started a turn of its own with a steered message; \
                         the Host won't see it end"
                    );
                }
                let turn_id = self.turns.get_mut(&steer.thread_id).map(|turn| {
                    turn.latest = steer.origin.clone();
                    turn.id.clone()
                });
                let receipt = self.checkpoint.as_mut().map(|state| {
                    state.acknowledged.insert(tag);
                    tag
                });
                let (seq, _) = self.record(Entry::TurnSteered {
                    receipt,
                    thread_id: steer.thread_id,
                    prompt: steer.prompt,
                    origin: steer.origin,
                });
                Ok(SteerTurnResponse {
                    outcome: weave_host_protocol::turns::SteerOutcome::Steered,
                    seq: Some(seq),
                    turn_id,
                })
            }
            Ok(SteerOutcome::PromptRequired) => Ok(not_running()),
            Ok(SteerOutcome::Failed | SteerOutcome::Unknown) => {
                Err(Error::internal_error().data("the agent couldn't take the message"))
            }
            Err(error) => Err(error),
        };
        let _ = steer.reply.send(answer);
    }

    /// `turn/cancel`. The protocol has the client answer every pending permission request
    /// as cancelled; the Host is that client.
    fn cancel(&mut self, thread_id: &ThreadId) {
        if thread_id == &self.root
            && let Some(state) = &mut self.checkpoint
        {
            state.cancelled = true;
            if let Err(error) = state.save() {
                tracing::error!(%error, "could not persist cancellation");
            }
        }
        self.resolve_where(
            |pending| pending.thread_id.as_ref() == Some(thread_id),
            Resolution::Cancelled,
        );
        if let Err(error) = self.handle.cancel(self.session.for_agent(thread_id)) {
            tracing::warn!(%error, "failed to send session/cancel");
        }
    }

    fn agent_event(&mut self, mut event: AgentEvent) {
        self.session.for_clients(&mut event);
        match event {
            // What the agent tells the person outside the conversation is for whoever is
            // attached now: it isn't journaled, as ACP keeps it out of the session's history.
            AgentEvent::SessionUpdate(SessionNotification {
                session_id,
                update: SessionUpdate::Notice(notice),
                ..
            }) => {
                self.broadcast(&AgentNoticeNotification {
                    thread_id: self.root.clone(),
                    session_id,
                    notice,
                });
            }
            AgentEvent::SessionUpdate(mut notification) => {
                if let Some(state) = &mut self.checkpoint
                    && let Some(id) = notification
                        .meta
                        .as_ref()
                        .and_then(|m| m.get(weave_acp_core::CHECKPOINT))
                {
                    if let Some(tag) = id["steer"].as_u64() {
                        // Pi admitted a steer but its reply may have been lost before journaling.
                        if let Some(input) = state.steers.get(&tag).cloned()
                            && !self.steers.contains_key(&tag)
                            && state.acknowledged.insert(tag)
                        {
                            if let Some(turn) = self.turns.get_mut(&self.root) {
                                turn.latest = input.origin.clone();
                            }
                            self.record(Entry::TurnSteered {
                                thread_id: self.root.clone(),
                                prompt: input.prompt,
                                origin: input.origin,
                                receipt: Some(tag),
                            });
                        }
                        return;
                    }
                    if let Some(event) = id["event"].as_str()
                        && !state.seen.insert(event.to_owned())
                    {
                        return;
                    }
                }
                // Output in `_meta` already came through as terminal events.
                strip_terminal_events(&mut notification.update);
                self.previews.strip(&mut notification.update);
                self.tool_kinds.observe(&notification.update);
                if notification.session_id == self.root {
                    self.snapshot.apply(&notification.update);
                    if let SessionUpdate::SessionInfoUpdate(info) = &mut notification.update {
                        if self.renamed.is_some() {
                            // The title the thread was renamed to holds; one the agent
                            // generates after it doesn't replace it.
                            if info.title.value().is_some() {
                                info.title = MaybeUndefined::Undefined;
                                if info.updated_at.value().is_none() && info.meta.is_none() {
                                    return;
                                }
                            }
                        } else if let Some(title) = info.title.value() {
                            lock(&self.summary).title = Some(title.clone());
                        }
                    }
                } else {
                    self.adopt(&notification.session_id);
                }
                self.record(Entry::Update {
                    notification: Box::new(notification),
                });
            }
            AgentEvent::PermissionRequested(request) => {
                let kind = self.tool_kinds.of(&request.request);
                match self.policy.answer(&request.request, kind) {
                    // Keep the policy's rejection until the offer expires. Wait can make
                    // the offer before anyone attaches (WVE-147, WVE-281).
                    Some(response)
                        if refuses(&request.request, &response)
                            && (self.can_offer() || self.checkpoint.is_some()) =>
                    {
                        tracing::info!(
                            thread = %self.root,
                            tool = %request.request.tool_call.tool_call_id,
                            "offered what the thread's policy would reject to its clients"
                        );
                        let thread_id = Some(request.request.session_id.clone());
                        let offered = Some(self.offer(Some((response, kind))));
                        self.ask(thread_id, PendingRequest::Permission(request), offered);
                    }
                    Some(response) => {
                        tracing::info!(
                            thread = %self.root,
                            tool = %request.request.tool_call.tool_call_id,
                            outcome = ?response.outcome,
                            "permission answered by the thread's policy"
                        );
                        if refuses(&request.request, &response) {
                            let text = rejected_text(&request.request, kind);
                            self.record(Entry::Notice { text });
                        }
                        let _ = request.respond_with(response);
                    }
                    None => {
                        let thread_id = Some(request.request.session_id.clone());
                        self.ask(thread_id, PendingRequest::Permission(request), None);
                    }
                }
            }
            AgentEvent::ElicitationRequested(request) => {
                let dismisses = self.policy.dismisses_elicitations();
                if dismisses && !self.can_offer() && self.checkpoint.is_none() {
                    let _ = request.cancel();
                } else {
                    // One the policy would dismiss is offered as one it would reject is.
                    let offered = dismisses.then(|| self.offer(None));
                    let scope = match &request.request.mode {
                        ElicitationMode::Form(form) => Some(&form.scope),
                        ElicitationMode::Url(url) => Some(&url.scope),
                        _ => None,
                    };
                    let thread_id = match scope {
                        Some(ElicitationScope::Session(scope)) => Some(scope.session_id.clone()),
                        _ => None,
                    };
                    self.ask(thread_id, PendingRequest::Elicitation(request), offered);
                }
            }
            AgentEvent::ElicitationCompleted(id) => {
                self.broadcast(&ElicitationCompletedNotification {
                    thread_id: self.root.clone(),
                    notification: CompleteElicitationNotification::new(id),
                });
            }
            AgentEvent::RequestWithdrawn(key) => {
                if let Some(index) = self.pending.iter().position(|p| p.key() == Some(key)) {
                    let pending = self.pending.remove(index);
                    self.resolved(&pending.id, Resolution::Withdrawn, None);
                    pending.withdrawn();
                }
            }
            AgentEvent::TurnEnded {
                session_id: thread_id,
                result,
            } => self.turn_ended(thread_id, result),
            AgentEvent::Steered { tag, result, .. } => self.steered(tag, result),
            AgentEvent::TerminalOutput { terminal_id, text } => {
                self.record(Entry::TerminalOutput {
                    terminal_id,
                    data: text,
                });
            }
            AgentEvent::TerminalExited {
                terminal_id,
                status,
            } => {
                self.record(Entry::TerminalExit {
                    terminal_id,
                    status,
                });
            }
            AgentEvent::Disconnected(error) => {
                let reason = error.map_or_else(
                    || "the agent exited".to_owned(),
                    |error| format!("the agent disconnected: {error}"),
                );
                self.stop(Ending::AgentGone(reason));
            }
        }
    }

    /// A subagent thread the agent reports under this one: requests for it come here.
    fn adopt(&mut self, child: &ThreadId) {
        if !self.children.contains(child) {
            self.children.push(child.clone());
            self.shared
                .registry()
                .children
                .insert(child.clone(), self.root.clone());
        }
    }

    /// A request offered now in place of the policy's answer, `rejection` for a permission
    /// request, which applies if nobody answers within the answer deadline.
    fn offer(&self, rejection: Option<(RequestPermissionResponse, ToolKind)>) -> Offered {
        Offered {
            deadline: Instant::now() + self.shared.config.answer_deadline,
            rejection,
        }
    }

    fn expire_due(&mut self) {
        let now = Instant::now();
        let after = Expiry::Deadline(self.shared.config.answer_deadline);
        self.expire(|offered| offered.deadline <= now, after);
    }

    /// The offered requests `which` picks get their policy's answer after all, having
    /// expired as `expiry` says: each stops waiting as cancelled, as nobody answered it, and the
    /// thread journals a notice saying so.
    fn expire(&mut self, which: impl Fn(&Offered) -> bool, expiry: Expiry) {
        let (expired, kept): (Vec<_>, Vec<_>) = std::mem::take(&mut self.pending)
            .into_iter()
            .partition(|pending| pending.offered.as_ref().is_some_and(&which));
        self.pending = kept;
        for pending in expired {
            self.resolved(&pending.id, Resolution::Cancelled, None);
            let rejection = pending.offered.and_then(|offered| offered.rejection);
            if let Some(state) = &mut self.checkpoint {
                let answer = fallback(rejection.as_ref());
                if let Err(error) = state.answer(&pending.id, &answer) {
                    tracing::error!(%error, "couldn't retain the expired question's answer");
                }
            }
            let answered = match (pending.request, rejection) {
                (PendingRequest::Permission(request), Some((response, kind))) => {
                    let text = expired_text(&request.request, kind, expiry);
                    self.record(Entry::Notice { text });
                    request.respond_with(response)
                }
                (PendingRequest::Permission(request), None) => request.cancel(),
                (PendingRequest::Elicitation(request), _) => {
                    let text = format!(
                        "The agent's question “{}” expired unanswered {}, so this thread's \
                         policy dismissed it.",
                        request.request.message,
                        expiry.when()
                    );
                    self.record(Entry::Notice { text });
                    request.cancel()
                }
                // Never offered: a client tool call has no policy's answer.
                (PendingRequest::ClientTool { call, .. }, _) => {
                    let _ = call.reply.send(ClientToolResult::error(
                        "Nobody answered the tool call in time.",
                    ));
                    Ok(())
                }
            };
            if let Err(error) = answered {
                tracing::debug!(%error, "couldn't pass the policy's answer on to the agent");
            }
        }
    }

    fn ask(
        &mut self,
        thread_id: Option<ThreadId>,
        request: PendingRequest,
        mut offered: Option<Offered>,
    ) {
        let mut created_ms = now_ms();
        let mut id = format!("p-{}", crate::devices::random_id(16));
        if let Some(state) = &mut self.checkpoint {
            match state.question(&request) {
                Ok(Some(q)) => {
                    if let Some(answer) = &q.answer {
                        let _ = request.respond(answer.clone());
                        return;
                    }
                    id.clone_from(&q.id);
                    created_ms = q.created_ms;
                    if let Some(offer) = &mut offered {
                        let elapsed = Duration::from_millis(now_ms().saturating_sub(created_ms));
                        offer.deadline = Instant::now()
                            + self.shared.config.answer_deadline.saturating_sub(elapsed);
                    }
                }
                Ok(None) => {}
                Err(error) => {
                    self.record(Entry::Notice {
                        text: error.to_string(),
                    });
                    return;
                }
            }
        }
        // A previously accepted answer takes precedence even when the Host
        // is restarting unattended under a headless reject policy.
        if let Some(offer) = &offered
            && !self.can_offer()
        {
            let answer = fallback(offer.rejection.as_ref());
            if let Some(state) = &mut self.checkpoint
                && let Err(error) = state.answer(&id, &answer)
            {
                tracing::error!(%error, "couldn't retain the policy answer");
            }
            if let PendingRequest::Permission(r) = &request
                && let Some((_, kind)) = &offer.rejection
            {
                self.record(Entry::Notice {
                    text: rejected_text(&r.request, *kind),
                });
            }
            let _ = request.respond(answer);
            return;
        }
        // A person has to answer: the thread whose agent began the turn is told, to tell them.
        let asks = match &request {
            PendingRequest::Permission(request) => Some(Asks::Permission(
                request.request.tool_call.fields.title.clone(),
            )),
            PendingRequest::Elicitation(request) => {
                Some(Asks::Elicitation(request.request.message.clone()))
            }
            PendingRequest::ClientTool { .. } => None,
        };
        if let (Some(asks), Some(caller)) = (asks, self.caller()) {
            let listing = lock(&self.summary).listing();
            let text = reports::waiting_text(&Named::of(&listing, None), &asks);
            tokio::spawn(host_tools::tell(
                Arc::clone(&self.shared),
                caller,
                self.root.clone(),
                None,
                text,
            ));
        }
        let pending = Pending {
            id,
            thread_id,
            created_ms,
            request,
            offered,
        };
        let kind = match &pending.request {
            PendingRequest::Permission(_) => Some(QuestionKind::Permission),
            PendingRequest::Elicitation(_) => Some(QuestionKind::Elicitation),
            PendingRequest::ClientTool { .. } => None,
        };
        if let Some(kind) = kind {
            self.shared.pending.added(PendingSummary {
                thread_id: self.root.clone(),
                pending_id: pending.id.clone(),
                kind,
                created_at: pending.created_ms,
                expires_at: pending.offered.as_ref().map(|_| {
                    pending.created_ms.saturating_add(
                        u64::try_from(self.shared.config.answer_deadline.as_millis())
                            .unwrap_or(u64::MAX),
                    )
                }),
            });
        }
        self.broadcast(&PendingAddedNotification {
            thread_id: self.root.clone(),
            pending: pending.describe(),
        });
        self.pending.push(pending);
    }

    /// `pending/answer`: the first answer goes to the agent.
    fn answer(&mut self, pending_id: &str, by: String, answer: Answer) -> Result<(), Error> {
        let index = self
            .pending
            .iter()
            .position(|pending| pending.id == pending_id)
            .ok_or_else(errors::already_resolved)?;
        // The timer and the client's answer can both be ready in the same select.
        if let Some(offer) = &self.pending[index].offered
            && offer.deadline <= Instant::now()
        {
            self.expire_due();
            return Err(errors::already_resolved());
        }
        let matches = matches!(
            (&self.pending[index].request, &answer),
            (PendingRequest::Permission(_), Answer::Permission(_))
                | (PendingRequest::Elicitation(_), Answer::Elicitation(_))
                | (PendingRequest::ClientTool { .. }, Answer::ClientTool(_))
        );
        if !matches {
            return Err(Error::invalid_params().data("that answer is for another kind of request"));
        }
        if let PendingRequest::ClientTool { target, .. } = &self.pending[index].request
            && client_id(*target) != by
        {
            return Err(errors::not_target());
        }
        if let Some(state) = &mut self.checkpoint {
            state.answer(pending_id, &answer)?;
        }
        let pending = self.pending.remove(index);
        self.resolved(&pending.id, Resolution::Answered, Some(by));
        let passed = pending.request.respond(answer);
        if let Err(error) = passed {
            tracing::debug!(%error, "couldn't pass an answer on to the agent");
        }
        Ok(())
    }

    /// Resolve the pending requests `which` picks as `outcome`, answering the agent as the
    /// protocol asks for a cancelled turn.
    fn resolve_where(&mut self, which: impl Fn(&Pending) -> bool, outcome: Resolution) {
        let (resolved, kept): (Vec<_>, Vec<_>) = std::mem::take(&mut self.pending)
            .into_iter()
            .partition(which);
        self.pending = kept;
        for pending in resolved {
            self.resolved(&pending.id, outcome, None);
            pending.cancel();
        }
    }

    fn resolved(&mut self, pending_id: &str, outcome: Resolution, by: Option<String>) {
        self.shared.pending.resolved(pending_id, outcome);
        self.broadcast(&PendingResolvedNotification {
            thread_id: self.root.clone(),
            pending_id: pending_id.to_owned(),
            outcome,
            by,
        });
    }

    /// The thread whose agent began the thread's running turn through a Host tool, which
    /// hears how it goes (ADR 0023). A report's turn tells nobody back, so two threads never
    /// trade reports. A thread on another Host isn't told from here: the Dispatcher follows the
    /// turn and reports on it there (ADR 0029).
    fn caller(&self) -> Option<ThreadId> {
        match &self.turns.get(&self.root)?.origin {
            TurnOrigin::Thread {
                thread_id,
                host: None,
                host_name: None,
                report: false,
            } => Some(thread_id.clone()),
            _ => None,
        }
    }

    fn turn_ended(&mut self, thread_id: ThreadId, result: Result<PromptResponse, Error>) {
        if self.checkpoint.is_some()
            && thread_id == self.root
            && result.as_ref().is_err_and(|error| {
                agent_client_protocol::is_connection_terminated(error)
                    || agent_client_protocol::is_incoming_transport_closed(error)
            })
        {
            self.stop(Ending::Suspended);
            return;
        }
        let caller = (thread_id == self.root).then(|| self.caller()).flatten();
        // Whoever stopped the thread's own turn decides what follows it.
        let pause = (thread_id == self.root)
            .then(|| match &result {
                Err(_) => Some(QueuePause::Failed),
                Ok(response) if response.stop_reason == StopReason::Cancelled => {
                    Some(QueuePause::Cancelled)
                }
                Ok(_) => None,
            })
            .flatten();
        if thread_id == self.root {
            self.locate();
        }
        self.turns.remove(&thread_id);
        // An agent resolves its requests before ending a turn; any left can't matter now.
        self.resolve_where(
            |pending| pending.thread_id.as_ref() == Some(&thread_id),
            Resolution::Cancelled,
        );
        let root = thread_id == self.root;
        self.record(Entry::turn_ended(thread_id, &result));
        if root
            && let Some(state) = self.checkpoint.take()
            && self.journal.sync().is_ok()
        {
            state.finish();
        }
        if let Some(reason) = pause {
            self.pause(reason);
        }
        // The thread whose agent began the turn hears how it ended.
        if let Some(caller) = caller {
            let latest = journal::turn(self.journal.records(), &self.root, None);
            let listing = lock(&self.summary).listing();
            let text = reports::ended_text(&Named::of(&listing, None), latest.as_ref());
            tokio::spawn(host_tools::tell(
                Arc::clone(&self.shared),
                caller,
                self.root.clone(),
                None,
                text,
            ));
        }
    }

    /// Read again where in a git repository the thread's directory is, as a turn may have
    /// switched its branch, off the thread's task; [`Command::Located`] brings it back.
    fn locate(&self) {
        let shared = Arc::clone(&self.shared);
        let root = self.root.clone();
        let cwd = self.cwd.clone();
        tokio::spawn(async move {
            let git = shared.git.locate(&cwd).await;
            if let Some(thread) = shared.registry().live(&root) {
                let _ = thread.send(Command::Located { git });
            }
        });
    }

    /// Journal `entry` and send it to every attached client. Returns its position and time.
    fn record(&mut self, entry: Entry) -> (u64, u64) {
        let event = entry.event();
        let activity = entry.is_activity();
        let usage = match &entry {
            Entry::Update { notification } if notification.session_id == self.root => {
                Some(notification.update.clone())
            }
            _ => None,
        };
        let (seq, at) = self.journal.append(entry);
        if let Some(recorded) = self.journal.records().last() {
            self.messages.note_entry(&recorded.entry, at, &self.root);
        }
        if let Some(update) = usage {
            lock(&self.summary).usage.note(&update, at);
        }
        if activity {
            lock(&self.summary).last_activity_ms = at;
        }
        if let Some(event) = event {
            self.broadcast(&ThreadEventNotification {
                thread_id: self.root.clone(),
                seq,
                at,
                event,
            });
        }
        (seq, at)
    }

    /// Send to every attached client and observer, dropping those that have gone.
    fn broadcast<N: JsonRpcNotification + Clone>(&mut self, notification: &N) {
        self.clients
            .retain(|_, link| link.cx.send_notification(notification.clone()).is_ok());
        self.observers
            .retain(|_, link| link.cx.send_notification(notification.clone()).is_ok());
    }

    /// The thread's latest turn, or the one `turn_id` names, as its journal records it, and
    /// waiting while a person must answer something in it.
    fn turn(&self, turn_id: Option<&str>) -> Option<LatestTurn> {
        let mut turn = journal::turn(self.journal.records(), &self.root, turn_id)?;
        let asks_a_person = self.pending.iter().any(|pending| {
            matches!(
                pending.request,
                PendingRequest::Permission(_) | PendingRequest::Elicitation(_)
            )
        });
        if turn.state == TurnState::Running && asks_a_person {
            turn.state = TurnState::Waiting;
        }
        Some(turn)
    }

    fn activity(&self) -> Activity {
        if !self.pending.is_empty() {
            Activity::Waiting
        } else if !self.turns.is_empty() {
            Activity::Running
        } else {
            Activity::Idle
        }
    }

    /// The thread's own turn from `origin` is about to start: before its agent hears of it, and
    /// may call a Host tool, the summary says which other Host's agent began it, if one did, as
    /// [`Self::update_summary`] says once it runs.
    fn turn_from(&self, origin: &TurnOrigin) {
        lock(&self.summary).turn_from_host = other_host(origin);
    }

    /// Keep the summary current, and tell attached clients what changed.
    fn update_summary(&mut self) {
        let activity = self.activity();
        let clients = u32::try_from(self.clients.len()).unwrap_or(u32::MAX);
        let turn_from_host = self
            .turns
            .get(&self.root)
            .and_then(|turn| other_host(&turn.origin));
        let (title, git, opened_at, successor, labels, usage, last_message) = {
            let mut summary = lock(&self.summary);
            summary.clients = clients;
            summary.activity = activity;
            summary.turn_from_host = turn_from_host;
            if activity != Activity::Running {
                summary.last_message = self.messages.current();
            }
            (
                summary.title.clone(),
                summary.git.clone(),
                summary.opened.as_ref().map(|(_, at)| *at),
                summary.successor.clone(),
                summary.labels.clone(),
                summary.usage.clone(),
                summary.last_message.clone(),
            )
        };
        let now = Reported {
            activity: Some(activity),
            clients: Some(clients),
            title,
            blank: Some(self.blank.load(Ordering::Relaxed)),
            git,
            mcp_servers: Some(self.servers.statuses()),
            opened_at,
            successor,
            labels,
            context: stepped(self.reported.context, usage.context),
            last_compaction: usage.last_compaction,
            last_message,
        };
        if now == self.reported {
            return;
        }
        // Prompted for the first time since it opened: one a thread on this Host started is in
        // that thread's Session, when it has one here (WVE-203).
        if now.blank == Some(false) && self.reported.blank != Some(false) {
            let starter = {
                let summary = lock(&self.summary);
                summary
                    .started_by
                    .clone()
                    .filter(|_| summary.started_by_host.is_none())
            };
            if let Some(starter) = starter {
                let scope = now.git.as_ref().map_or_else(
                    || crate::git::canonical(&self.cwd),
                    |git| git.worktree.clone(),
                );
                self.shared
                    .started_in_session(&scope, &starter, Some(&self.root), None);
            }
        }
        let notification = ThreadChangedNotification {
            thread_id: self.root.clone(),
            activity: changed(&now.activity, &self.reported.activity),
            clients: changed(&now.clients, &self.reported.clients),
            title: changed(&now.title, &self.reported.title),
            blank: changed(&now.blank, &self.reported.blank),
            git: changed(&now.git, &self.reported.git),
            mcp_servers: changed(&now.mcp_servers, &self.reported.mcp_servers),
        };
        self.reported = now;
        self.broadcast(&notification);
        // A blank thread isn't listed, so nobody watching hears of it until its first prompt.
        if !self.blank.load(Ordering::Relaxed) {
            let thread = lock(&self.summary).listing();
            self.shared.tell_updated(thread);
        }
    }

    async fn finish(mut self, ending: Ending) {
        // A blank thread isn't worth leaving for a later Host, or keeping a journal of.
        let blank = self.blank.load(Ordering::Relaxed);
        let ending = match ending {
            Ending::AgentGone(_) if self.checkpoint.is_some() => Ending::Suspended,
            Ending::Suspended if blank => Ending::Closed("the Host stopped".to_owned()),
            ending => ending,
        };
        let suspended = matches!(ending, Ending::Suspended);
        let reason = match &ending {
            Ending::Closed(reason) | Ending::AgentGone(reason) => reason.clone(),
            Ending::Suspended => "the Host stopped".to_owned(),
        };
        // Nothing reaches this thread from now on.
        {
            let (last_activity_ms, title, usage, last_message) = {
                let mut summary = lock(&self.summary);
                if let Some(current) = self.messages.current() {
                    summary.last_message = Some(current);
                }
                (
                    summary.last_activity_ms,
                    summary.title.clone(),
                    summary.usage.clone(),
                    summary.last_message.clone(),
                )
            };
            let mut registry = self.shared.registry();
            registry.threads.remove(&self.root);
            for child in &self.children {
                registry.children.remove(child);
            }
            // Left open for a later Host when this one stops; closed otherwise.
            if blank {
                registry.known.remove(&self.root);
            } else if let Some(known) = registry.known.get_mut(&self.root) {
                known.closed = !suspended;
                known.last_activity_ms = last_activity_ms;
                known.title = title;
                known.usage = usage;
                known.last_message = last_message;
            }
        }
        if blank {
            self.shared.tell_removed(self.root.clone());
        } else {
            let mut thread = lock(&self.summary).listing();
            thread.state = if suspended {
                ThreadStatus::Suspended
            } else {
                ThreadStatus::Closed
            };
            thread.activity = None;
            thread.clients = 0;
            self.shared.tell_updated(thread);
        }
        let pending_all = |_: &Pending| true;
        if suspended {
            // Shut the link first. A transport shutdown must never look like
            // somebody answered a checkpointed question with "cancel".
            if self.checkpoint.is_some()
                && let Some(connection) = self.connection.take()
            {
                connection.shutdown().await;
            }
            // The journal stays as it was, for a later Host to carry on from.
            for pending in std::mem::take(&mut self.pending) {
                self.shared
                    .pending
                    .resolved(&pending.id, Resolution::Cancelled);
                pending.cancel();
            }
        } else {
            let error = Error::internal_error().data(format!("the thread ended: {reason}"));
            let turns: Vec<ThreadId> = self.turns.drain().map(|(thread_id, _)| thread_id).collect();
            for thread_id in turns {
                self.record(Entry::turn_ended(thread_id, &Err(error.clone())));
            }
            self.resolve_where(pending_all, Resolution::Cancelled);
            let by = self.closed_by.take();
            self.record(Entry::Closed {
                reason,
                at_ms: now_ms(),
                by,
            });
        }
        if matches!(ending, Ending::Closed(_)) {
            self.close_in_agent().await;
            if let Some(state) = self.checkpoint.take() {
                state.finish();
            }
        }
        if blank {
            self.journal.discard();
        } else {
            // A journal that fell behind gets one last chance to be written out.
            self.journal.flush();
        }
        if let Some(connection) = self.connection.take() {
            connection.shutdown().await;
        }
        for waiting in self.waiting {
            let _ = waiting.send(());
        }
    }
}

impl Actor {
    /// `thread/reopen`, now that nothing runs or waits: answer everyone who asked.
    async fn reopen(&mut self) {
        let replies = std::mem::take(&mut self.reopens);
        let result = self.swap_agent().await;
        for reply in replies {
            let _ = reply.send(result.clone());
        }
    }

    /// Start the agent's current version and take the thread up in it, in place of the
    /// process running it. A version that doesn't start leaves the thread as it was; one that
    /// can't take the thread up gives way to the version that ran it.
    async fn swap_agent(&mut self) -> Result<ReopenThreadResponse, Error> {
        // What the running process sent last goes into the journal first.
        while let Ok(event) = self.events.try_recv() {
            self.agent_event(event);
        }
        if self.stopping.is_some() {
            return Err(ended());
        }
        let cant = || {
            Error::method_not_found().data(
                "the agent can't resume or load threads, so this one can't move to another \
                 process; new threads start the agent's current version",
            )
        };
        let blank = self.blank.load(Ordering::Relaxed);
        if !blank && !self.handle.agent().is_some_and(takes_threads_up) {
            return Err(cant());
        }
        let agent = self.shared.resolve(&self.resolved.id).await?;
        let wanted = agent
            .release()
            .map_or_else(|| agent.id.clone(), |release| release.version);
        let mut fresh = self.start(&agent).await.map_err(|error| {
            Error::internal_error().data(format!(
                "{wanted} doesn't start, so the thread stays as it was: {}",
                describe(&error)
            ))
        })?;
        if blank {
            // There may be no saved history to resume. Keep the original
            // process and its MCP declaration until the new one is ready.
            let (session, snapshot, servers) = match self.new_session(&fresh, &agent).await {
                Ok(setup) => setup,
                Err(error) => {
                    fresh.connection.shutdown().await;
                    return Err(Error::internal_error().data(format!(
                        "{wanted} couldn't open the blank thread, so it stays as it was: {}",
                        describe(&error)
                    )));
                }
            };
            let previous = self.agent.release.clone();
            self.let_go().await;
            self.session = session;
            servers.bind(&self.root);
            self.servers = servers;
            return Ok(self.carry_on_with(fresh, agent, snapshot, previous, None));
        }
        if !fresh.init().is_some_and(takes_threads_up) {
            fresh.connection.shutdown().await;
            return Err(cant());
        }
        let previous = self.agent.release.clone();
        self.let_go().await;
        let error = match self.take_up(&mut fresh, &agent).await {
            Ok(snapshot) => return Ok(self.carry_on_with(fresh, agent, snapshot, previous, None)),
            Err(error) => error,
        };
        fresh.connection.shutdown().await;
        let failed = format!("{wanted} couldn't resume the thread: {}", describe(&error));
        tracing::warn!(thread = %self.root, "{failed}; reopening it on the version it ran");
        let old = self.resolved.clone();
        let restarted = match self.start(&old).await {
            Ok(mut instance) => match self.take_up(&mut instance, &old).await {
                Ok(snapshot) => Ok((instance, snapshot)),
                Err(error) => {
                    instance.connection.shutdown().await;
                    Err(error)
                }
            },
            Err(error) => Err(error),
        };
        match restarted {
            Ok((instance, snapshot)) => {
                Ok(self.carry_on_with(instance, old, snapshot, previous, Some(failed)))
            }
            Err(error) => {
                let reason = format!(
                    "{failed}, and the version it ran couldn't take it up again: {}",
                    describe(&error)
                );
                self.stop(Ending::AgentGone(reason.clone()));
                Err(Error::internal_error().data(reason))
            }
        }
    }

    /// A process of `agent` for this thread, traced for the clients that asked. (These take
    /// `&mut self`: the actor isn't `Sync`, so its futures can't hold `&Actor`.)
    async fn start(&mut self, agent: &Agent) -> Result<Instance, Error> {
        let launch = self.shared.launch(agent, &self.cwd);
        let instance = Instance::start_traced(
            &self.shared.config.launcher,
            &launch,
            self.options,
            Arc::clone(&self.traces),
        )
        .await?;
        self.shared.provide_mcp(&instance);
        Ok(instance)
    }

    async fn new_session(
        &mut self,
        instance: &Instance,
        agent: &Agent,
    ) -> Result<(AcpSession, Snapshot, Servers), Error> {
        let (setup, _, servers) = crate::client::setup(
            &self.shared,
            agent,
            instance,
            self.cwd.clone(),
            self.additional_directories.clone(),
        );
        let response = instance.connection.new_session(&setup).await?;
        let id = response.session_id;
        let taken = {
            let registry = self.shared.registry();
            registry.known.iter().any(|(other, record)| {
                other != &self.root && (*other == id || record.agent_sessions.contains(&id))
            }) || registry.archived.iter().any(|(other, binding)| {
                other != &self.root && (*other == id || binding.sessions.contains(&id))
            })
        };
        if taken {
            return Err(
                Error::invalid_request().data("the agent returned another thread's session")
            );
        }
        let mut snapshot = Snapshot {
            modes: response.modes,
            config_options: response.config_options.unwrap_or_default(),
        };
        session::restore_settings(
            &instance.connection.handle(),
            &id,
            &self.snapshot,
            &mut snapshot,
        )
        .await?;
        Ok((AcpSession::new(&self.root, Some(&id)), snapshot, servers))
    }

    /// Close the thread in the running process, and stop it.
    async fn let_go(&mut self) {
        self.close_in_agent().await;
        if let Some(connection) = self.connection.take() {
            connection.shutdown().await;
        }
    }

    /// Close the thread in its agent, if the agent closes threads.
    async fn close_in_agent(&mut self) {
        let closes = self.handle.agent().is_some_and(|agent| {
            agent
                .agent_capabilities
                .session_capabilities
                .close
                .is_some()
        });
        if closes {
            let close = self.handle.close_session(self.session.id.clone());
            if let Ok(Err(error)) = tokio::time::timeout(CLOSE_TIMEOUT, close).await {
                tracing::debug!(%error, "the agent didn't close the session");
            }
        }
    }

    /// Take the thread up in `instance`: resumed, or loaded with its replay dropped, which
    /// the journal has already.
    async fn take_up(&mut self, instance: &mut Instance, agent: &Agent) -> Result<Snapshot, Error> {
        let (setup, _, servers) = crate::client::setup(
            &self.shared,
            agent,
            instance,
            self.cwd.clone(),
            self.additional_directories.clone(),
        );
        let resumes = instance.init().is_some_and(|init| {
            init.agent_capabilities
                .session_capabilities
                .resume
                .is_some()
        });
        let (modes, config_options) = if resumes {
            instance
                .connection
                .resume_session(self.session.id.clone(), &setup)
                .await
                .map(|response| (response.modes, response.config_options))?
        } else {
            let loaded = instance
                .connection
                .load_session(self.session.id.clone(), &setup)
                .await
                .map(|response| (response.modes, response.config_options));
            instance.discard_queued_events();
            loaded?
        };
        // The new process's declaration replaces the last one's.
        servers.bind(&self.root);
        self.servers = servers;
        Ok(Snapshot {
            modes,
            config_options: config_options.unwrap_or_default(),
        })
    }

    /// Carry on with `instance` as the thread's agent, and journal the change.
    fn carry_on_with(
        &mut self,
        instance: Instance,
        agent: Agent,
        snapshot: Snapshot,
        previous: Option<AgentRelease>,
        failed: Option<String>,
    ) -> ReopenThreadResponse {
        let initialize = instance
            .init()
            .cloned()
            .unwrap_or_else(|| InitializeResponse::new(ProtocolVersion::V1));
        let Instance {
            connection,
            events,
            key,
            process,
            ..
        } = instance;
        lock(&self.summary).agent_process = process;
        // The old process won't answer a steer now.
        for (_, steer) in self.steers.drain() {
            let _ = steer.reply.send(Ok(not_running()));
        }
        self.agent = agent.thread_agent(initialize);
        self.handle = connection.handle();
        self.connection = Some(connection);
        self.events = events;
        self.snapshot = snapshot;
        // An update the new version caught up with isn't one any more.
        let running = self
            .agent
            .release
            .as_ref()
            .map(|release| release.version.clone());
        self.update = self.update.take().and_then(|mut update| {
            let running = running.clone()?;
            (compare(&update.latest, &running) == Order::Greater).then(|| {
                update.running = running;
                update
            })
        });
        let agent_session = self
            .blank
            .load(Ordering::Relaxed)
            .then(|| self.session.id.clone());
        {
            let mut registry = self.shared.registry();
            if let Some(handle) = registry.threads.get_mut(&self.root) {
                handle.agent = self.handle.clone();
                handle.session = self.session.clone();
                handle.key = key.clone();
                handle.feed = agent.feed();
            }
            if let Some(known) = registry.known.get_mut(&self.root) {
                known.agent = key.spec().clone();
                known.agent_sessions.extend(agent_session.iter().cloned());
            }
        }
        self.resolved = agent;
        self.record(Entry::AgentReopened {
            agent_session,
            agent: Box::new(self.agent.clone()),
            previous,
            modes: self.snapshot.modes.clone(),
            config_options: self.snapshot.config_options.clone(),
            failed,
        });
        // The new process's servers were declared anew.
        self.update_summary();
        ReopenThreadResponse { version: running }
    }
}

/// Whether the agent takes threads up again, by resuming or loading them.
fn takes_threads_up(init: &InitializeResponse) -> bool {
    init.agent_capabilities
        .session_capabilities
        .resume
        .is_some()
        || init.agent_capabilities.load_session
}

/// No turn was running to steer, so nothing was sent.
fn not_running() -> SteerTurnResponse {
    SteerTurnResponse {
        outcome: weave_host_protocol::turns::SteerOutcome::NotRunning,
        seq: None,
        turn_id: None,
    }
}

/// Whether a policy's `response` to `request` said no: a reject option, or no way to say yes or
/// no at all, which is answered as cancelled.
fn refuses(request: &RequestPermissionRequest, response: &RequestPermissionResponse) -> bool {
    match &response.outcome {
        RequestPermissionOutcome::Selected(selected) => request.options.iter().any(|option| {
            option.option_id == selected.option_id
                && matches!(
                    option.kind,
                    PermissionOptionKind::RejectOnce | PermissionOptionKind::RejectAlways
                )
        }),
        _ => true,
    }
}

/// What a thread's policy rejecting `request`, of a tool of `kind`, tells its clients: which
/// tool, and how a headless run would approve its kind, which nobody would find in the agent's
/// reply (WVE-166).
fn rejected_text(request: &RequestPermissionRequest, kind: ToolKind) -> String {
    let (tool, kind) = tool_and_kind(request, kind);
    format!(
        "This thread's policy rejected {tool}: it doesn't approve tools of kind {kind}. A \
         headless run approves them with `weave run --approve {kind}`."
    )
}

/// What an offered `request` expiring, as `expiry` says, tells its clients: that nobody
/// answered it, unlike [`rejected_text`]'s, and then the same as that (WVE-147).
fn expired_text(request: &RequestPermissionRequest, kind: ToolKind, expiry: Expiry) -> String {
    let (tool, kind) = tool_and_kind(request, kind);
    format!(
        "The request for {tool} expired unanswered {}, so this thread's policy rejected it: it \
         doesn't approve tools of kind {kind}. A headless run approves them with `weave run \
         --approve {kind}`.",
        expiry.when()
    )
}

/// The tool `request` asks about, as a notice names it, and its kind as `--approve` takes it.
fn tool_and_kind(request: &RequestPermissionRequest, kind: ToolKind) -> (String, String) {
    let tool = match request.tool_call.fields.title.as_deref() {
        Some(title) => format!("“{title}”"),
        None => format!("tool call {}", request.tool_call.tool_call_id),
    };
    let kind = serde_json::to_value(kind)
        .ok()
        .and_then(|kind| kind.as_str().map(str::to_owned))
        .unwrap_or_else(|| "other".to_owned());
    (tool, kind)
}

/// `duration` as a notice says it: in whole minutes, seconds or milliseconds.
fn span(duration: Duration) -> String {
    let (count, unit) = match duration.as_secs() {
        seconds if seconds >= 60 => (u128::from(seconds / 60), "minute"),
        seconds if seconds >= 1 => (u128::from(seconds), "second"),
        _ => (duration.as_millis(), "millisecond"),
    };
    let plural = if count == 1 { "" } else { "s" };
    format!("{count} {unit}{plural}")
}

/// The other Host whose thread's agent began a turn from `origin`, if one did.
fn other_host(origin: &TurnOrigin) -> Option<String> {
    match origin {
        TurnOrigin::Thread {
            host: Some(host), ..
        } => Some(host.clone()),
        _ => None,
    }
}

/// `new`, if it isn't what clients were last told.
fn changed<T: Clone + PartialEq>(new: &Option<T>, old: &Option<T>) -> Option<T> {
    (new != old).then(|| new.clone()).flatten()
}

async fn sleep_until(deadline: Option<Instant>) {
    match deadline {
        Some(deadline) => tokio::time::sleep_until(deadline.into()).await,
        None => std::future::pending().await,
    }
}

pub(crate) fn lock<T>(mutex: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    mutex
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

#[cfg(test)]
mod tests {
    use pretty_assertions::assert_eq;

    use super::*;

    #[test]
    fn watchers_hear_of_usage_once_it_moves_by_a_hundredth_of_the_window() {
        let usage = |used, size| Some(ContextUsage { used, size });
        let reported = usage(100_000, 200_000);
        assert_eq!(
            stepped(reported, usage(101_999, 200_000)),
            reported,
            "a small change"
        );
        assert_eq!(
            stepped(reported, usage(98_001, 200_000)),
            reported,
            "down, a little"
        );
        assert_eq!(
            stepped(reported, usage(102_000, 200_000)),
            usage(102_000, 200_000)
        );
        assert_eq!(
            stepped(reported, usage(100_000, 1_000_000)),
            usage(100_000, 1_000_000),
            "a new window"
        );
        assert_eq!(
            stepped(None, usage(5, 200_000)),
            usage(5, 200_000),
            "the first"
        );
        assert_eq!(stepped(reported, None), None);
    }

    #[test]
    fn an_expiry_says_how_long_nobody_answered() {
        let after = |duration| Expiry::Deadline(duration).when();
        assert_eq!(after(crate::DEFAULT_ANSWER_DEADLINE), "after 30 minutes");
        assert_eq!(after(Duration::from_secs(60)), "after 1 minute");
        assert_eq!(after(Duration::from_secs(90)), "after 1 minute");
        assert_eq!(after(Duration::from_secs(5)), "after 5 seconds");
        assert_eq!(after(Duration::from_millis(200)), "after 200 milliseconds");
        assert_eq!(Expiry::Unattended.when(), "when the last client left");
    }
}
