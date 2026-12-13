//! Conversation state: turns agent events and key presses into transcript lines, live
//! viewport content, and commands for the app loop.
//!
//! Shaped after Codex's `ChatWidget`. It performs no I/O: finished lines queue up for
//! [`ChatWidget::take_history`], and protocol actions come back as [`AppCommand`]s.

use std::collections::BTreeMap;
use std::collections::BTreeSet;
use std::collections::HashSet;
use std::collections::VecDeque;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;
use std::time::Instant;

use crossterm::event::KeyCode;
use crossterm::event::KeyEvent;
use crossterm::event::KeyModifiers;
use crossterm::event::MouseEvent;
use ratatui::buffer::Buffer;
use ratatui::layout::Position;
use ratatui::layout::Rect;
use ratatui::style::Modifier;
use ratatui::style::Style;
use ratatui::text::Line;
use ratatui::text::Span;
use weave_acp_core::Error;
use weave_acp_core::MaybeUndefined;
use weave_acp_core::schema::AvailableCommand;
use weave_acp_core::schema::CompactionId;
use weave_acp_core::schema::CompactionUpdate;
use weave_acp_core::schema::ContentBlock;
use weave_acp_core::schema::ContentChunk;
use weave_acp_core::schema::CreateElicitationResponse;
use weave_acp_core::schema::ElicitationAcceptAction;
use weave_acp_core::schema::ElicitationAction;
use weave_acp_core::schema::ElicitationId;
use weave_acp_core::schema::ElicitationMode;
use weave_acp_core::schema::ElicitationScope;
use weave_acp_core::schema::IdleStopReason;
use weave_acp_core::schema::ImageContent;
use weave_acp_core::schema::MessageId;
use weave_acp_core::schema::NoticeSeverity;
use weave_acp_core::schema::PromptResponse;
use weave_acp_core::schema::RequestPermissionOutcome;
use weave_acp_core::schema::RequestPermissionResponse;
use weave_acp_core::schema::SelectedPermissionOutcome;
use weave_acp_core::schema::SessionConfigOption;
use weave_acp_core::schema::SessionConfigOptionCategory;
use weave_acp_core::schema::SessionMessage;
use weave_acp_core::schema::SessionMessageChunk;
use weave_acp_core::schema::SessionModeState;
use weave_acp_core::schema::SessionUpdate;
use weave_acp_core::schema::StateUpdate;
use weave_acp_core::schema::StopReason;
use weave_acp_core::schema::SubagentUpdate;
use weave_acp_core::schema::TerminalExitStatus;
use weave_acp_core::schema::TerminalId;
use weave_acp_core::schema::ToolCallId;
use weave_acp_core::schema::ToolCallStatus;

use weave_host_protocol::agents::AgentRelease;
use weave_host_protocol::agents::AgentUpdate;
use weave_host_protocol::errors;
use weave_host_protocol::mcp::McpServerStatus;
use weave_host_protocol::pending::PendingId;
use weave_host_protocol::pending::Resolution;
use weave_host_protocol::terminals::Terminal;
use weave_host_protocol::threads::ThreadId;
use weave_host_protocol::turns::SteerOutcome;
use weave_host_protocol::turns::SteerTurnResponse;

use crate::attachments::Attachment;
use crate::clipboard;
use crate::command_popup;
use crate::command_popup::CommandPopup;
use crate::command_popup::PopupAction;
use crate::compaction;
use crate::compaction::Compaction;
use crate::composer::Composer;
use crate::composer::ComposerAction;
use crate::conventions;
use crate::conventions::thought_heading;
use crate::elicitation::ElicitationOutcome;
use crate::elicitation::ElicitationView;
use crate::events::ChatEvent;
use crate::events::ElicitationAsk;
use crate::events::PermissionAsk;
use crate::file_popup;
use crate::file_popup::FileIndex;
use crate::file_popup::FilePopup;
use crate::footer;
use crate::footer::FindKeys;
use crate::footer::FooterMode;
use crate::footer::FooterProps;
use crate::footer::StatusItem;
use crate::footer::StatusValues;
use crate::graphics;
use crate::graphics::Placement;
use crate::history_cell::dim;
use crate::history_cell::home_relative;
use crate::permission::Decision;
use crate::permission::PermissionView;
use crate::permission::Subject;
use crate::program_status;
use crate::runs;
use crate::runs::Part;
use crate::runs::Summary;
use crate::runs::Times;
use crate::runs::WorkRun;
use crate::settings;
use crate::settings::PickerOutcome;
use crate::settings::SettingChange;
use crate::settings::SettingsPicker;
use crate::status::Status;
use crate::status::status_line;
use crate::streaming::MessageStream;
use crate::streaming::StreamKind;
use crate::streaming::render_compact;
use crate::style;
use crate::subagents;
use crate::subagents::Subagent;
use crate::thread::OpenedThread;
use crate::thread::Reopened;
use crate::thread::ThreadTarget;
use crate::thread_panel;
use crate::thread_panel::PanelAction;
use crate::thread_panel::PanelView;
use crate::thread_panel::ThreadPanel;
use crate::thread_picker::PickerAction;
use crate::thread_picker::ThreadPicker;
use crate::thumbnails;
use crate::thumbnails::Slot;
use crate::thumbnails::Strip;
use crate::thumbnails::StripImage;
use crate::thumbnails::Thumbnail;
use crate::tool_call::ExploreGroup;
use crate::tool_call::RenderContext;
use crate::tool_call::ToolCallCell;
use crate::tool_output::TerminalTranscripts;
use crate::transcript::FindStatus;
use crate::transcript::MouseOutcome;
use crate::transcript::Reading;
use crate::transcript::TranscriptCell;
use crate::transcript::TranscriptView;
use crate::updates;
use crate::updates::Stage;
use crate::vim::CursorShape;
use crate::wrapping::DisplayLine;
use crate::wrapping::plain_lines;

/// How long a first Ctrl-C keeps the second one armed to quit.
const QUIT_WINDOW: Duration = Duration::from_secs(2);
/// The slash command that starts a new thread, handled here rather than by the agent.
const NEW_COMMAND: &str = "new";
/// The slash command that restarts the TUI in place, handled here too.
const RELOAD_COMMAND: &str = "reload";
/// The slash commands that quit, closing the thread if nothing else needs it.
const EXIT_COMMAND: &str = "exit";
const QUIT_COMMAND: &str = "quit";
/// The slash command that renames the thread through the Host, in place of any the agent has.
const RENAME_COMMAND: &str = "rename";
/// Starts the Host's paused queue again.
const QUEUE_COMMAND: &str = "queue";
/// Opens the thread this one's work goes on in, its successor (WVE-168).
const FOLLOW_COMMAND: &str = "follow";

/// How long the note that a selection was copied stays up.
const COPIED_NOTE: Duration = Duration::from_secs(2);
/// Images the fullscreen transcript shows at most; older ones show as their text.
const MAX_TRANSCRIPT_IMAGES: usize = 64;

/// What the transcript says of a turn the weave Host stopped or crashed under (WVE-144).
const INTERRUPTED: &str = "Interrupted: the weave Host stopped while this turn ran";

#[derive(Debug, PartialEq)]
pub enum AppCommand {
    Prompt(String),
    /// Ctrl+T in a thread's Rex panes: show the thread in detail over them (WVE-261).
    ShowDetail,
    /// `queue/add`: a message for after the running turn, which the Host holds (WVE-107). It
    /// shows once the Host's `queued` event says so; a failure comes back through
    /// [`ChatWidget::queue_failed`].
    Enqueue(String),
    /// `queue/remove` for this client's queued prompts, in order, to edit them again; the ones
    /// still waiting come back through [`ChatWidget::unqueued`].
    Unqueue(Vec<String>),
    /// `queue/resume`: `/queue`.
    ResumeQueue,
    /// A message for the running turn (`turn/steer`); the Host's answer comes back through
    /// [`ChatWidget::steer_answered`].
    Steer(String),
    Cancel,
    /// `session/cancel` for a subagent's current work, which it lets the client stop.
    CancelSubagent(ThreadId),
    /// `thread/rename`; it shows as the thread's `renamed` event.
    Rename {
        thread_id: ThreadId,
        title: String,
    },
    /// Change a thread setting; the result comes back through [`ChatWidget::setting_changed`].
    ChangeSetting(SettingChange),
    /// `threads/list`; the result comes back through [`ChatWidget::threads_listed`].
    ListThreads {
        all_directories: bool,
        cursor: Option<String>,
    },
    /// Switch to another thread (or a new one); see [`ChatWidget::begin_thread`].
    OpenThread {
        target: ThreadTarget,
        title: Option<String>,
        /// The directory an existing thread works in, when the list said.
        cwd: Option<PathBuf>,
    },
    DeleteThread(ThreadId),
    /// Open a URL the user consented to in their browser.
    OpenUrl(String),
    /// Put text the user selected on the clipboard.
    Copy(String),
    /// Run a client tool the agent called on this device, and answer it.
    RunClientTool {
        thread_id: ThreadId,
        pending_id: String,
        tool: String,
        arguments: serde_json::Map<String, serde_json::Value>,
    },
    /// Run a command from shell mode in the thread directory; its output comes back
    /// through [`ChatWidget::shell_output`] and [`ChatWidget::shell_exited`].
    RunShell {
        id: String,
        command: String,
    },
    /// Stop a command started with [`AppCommand::RunShell`].
    KillShell(String),
    /// Ctrl+V: attach the clipboard's image; it comes back through
    /// [`ChatWidget::attach_image`].
    PasteImage,
    /// Make a thumbnail of the image at `path` for image `id`; it comes back through
    /// [`ChatWidget::thumbnail_loaded`].
    LoadThumbnail {
        id: u32,
        path: PathBuf,
    },
    /// Make a thumbnail of an image a message carries, from its base64 `data`, for image `id`;
    /// it comes back through [`ChatWidget::thumbnail_loaded`].
    DecodeThumbnail {
        id: u32,
        data: String,
    },
    /// Something needs the user, such as a finished turn or an approval; the app raises a
    /// desktop notification when the terminal isn't focused.
    Notify(String),
    /// Show a terminal in a Rex pane beside the TUI, labelled `label`, or focus its pane.
    ShowTerminal {
        id: String,
        label: String,
    },
    /// Close a terminal's Rex pane; the terminal keeps running.
    HideTerminal(String),
    /// `terminals/new` in the thread's directory, then show it.
    NewTerminal,
    /// `terminals/setLabel`; an empty label clears it.
    RenameTerminal {
        id: String,
        label: String,
    },
    /// `terminals/close`, for every device.
    EndTerminal(String),
    /// `terminals/format`; the screen comes back through [`ChatWidget::terminal_read`].
    ReadTerminal(String),
    /// `terminals/write`.
    WriteTerminal {
        id: String,
        text: String,
    },
    /// Quit, leaving the thread open in the weave Host: Ctrl+D.
    Quit,
    /// Quit, closing the thread if nothing else needs it: `/exit`, `/quit`, Ctrl+C twice.
    Exit,
    /// Quit and start this TUI again in place, reattaching to the thread: `/reload`.
    Reload,
    /// Reattach to the thread shown, after reconnecting to the weave Host, catching up from
    /// where the transcript is; see [`ChatWidget::reattached`].
    Reattach(ThreadId),
    /// Answer a pending permission request.
    AnswerPermission {
        id: PendingId,
        response: RequestPermissionResponse,
    },
    /// Answer a pending elicitation.
    AnswerElicitation {
        id: PendingId,
        response: CreateElicitationResponse,
    },
    /// `agents/update` for the thread's agent: `/update`. The answer comes back through
    /// [`ChatWidget::agent_updated`].
    UpdateAgent,
    /// `thread/reopen`, moving the thread to the version just updated to; the answer comes
    /// back through [`ChatWidget::thread_reopened`].
    ReopenThread(ThreadId),
    /// Keep the notice of `version` hidden from now on.
    DismissUpdate {
        agent_id: String,
        version: String,
    },
}

/// Which optional thread methods the agent offers.
#[derive(Clone, Copy, Debug, Default)]
pub struct ThreadAbilities {
    pub list: bool,
    pub delete: bool,
}

/// A message waiting for a later turn.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Queued {
    /// Its id in the Host's queue; none for one kept here.
    pub id: Option<String>,
    pub text: String,
    /// This client added it.
    pub mine: bool,
}

impl Queued {
    /// One kept here, until it can be sent.
    fn local(text: String) -> Self {
        Self {
            id: None,
            text,
            mine: true,
        }
    }
}

struct Turn {
    started: Instant,
    cancelling: bool,
    /// What the status line calls the work: "Working", or the heading of the agent's latest
    /// thought, as Codex shows reasoning headers. And when it last changed.
    label: String,
    label_since: Instant,
}

struct Stashed {
    thread_id: ThreadId,
    /// Its fullscreen transcript, and the images it shows.
    cells: Vec<TranscriptCell>,
    images: Vec<Arc<Slot>>,
    resumable: bool,
}

struct PendingPermission {
    request: PermissionAsk,
    view: PermissionView,
    /// What its notification says.
    notice: String,
}

/// How a turn ended, for the terminal's program status: what it finished, or why it failed.
enum Ended {
    Done(String),
    Failed(String),
}

struct PendingElicitation {
    request: ElicitationAsk,
    view: ElicitationView,
}

/// Which part of a thread a TUI shows. In Rex a thread's TUI is two panes (WVE-258): the
/// transcript, written into Rex's own scrollback, over the composer.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum ThreadPart {
    /// All of it, in one terminal.
    #[default]
    Whole,
    /// History and the live output, and no composer.
    Transcript,
    /// The composer and the status line, and what takes the composer's place, with no history.
    Composer,
    /// The whole thread in detail, read-only, on the alternate screen: what Ctrl+T opens over
    /// the two panes, in a Rex floating layer.
    Detail,
}

impl ThreadPart {
    /// Whether this part writes the thread into the terminal's scrollback.
    fn writes_scrollback(self) -> bool {
        matches!(self, Self::Whole | Self::Transcript)
    }
}

pub struct ChatWidget {
    agent_name: String,
    cwd: PathBuf,
    abilities: ThreadAbilities,
    /// The thread prompts go to and whose events are shown; others' events are ignored.
    active_thread: Option<ThreadId>,
    /// Waiting for a thread to finish loading; prompts wait until it has.
    opening: bool,
    thread_picker: Option<ThreadPicker>,
    elicitations: VecDeque<PendingElicitation>,
    /// URL elicitations the user accepted, awaiting their optional completion notice.
    accepted_urls: HashSet<ElicitationId>,
    width: u16,
    /// The transcript weave draws and scrolls itself in fullscreen mode. Without it, finished
    /// lines queue in `pending_history` for the terminal's scrollback.
    transcript: Option<TranscriptView>,
    /// Inline mode keeps the transcript too, for the full-screen pager Ctrl+T opens (Codex's
    /// transcript overlay); `pager_open` while it shows.
    pager: Option<TranscriptView>,
    pager_open: bool,
    /// The thread being left, kept until the next one opens so a failed switch can go back.
    stashed: Option<Stashed>,
    pending_history: Vec<DisplayLine>,
    has_history: bool,
    stream: Option<MessageStream>,
    /// Tool calls still running, in the order they started.
    tool_calls: Vec<ToolCallCell>,
    /// Finished reads and searches since anything else, shown as one `Exploring` entry until
    /// something else arrives, as Codex groups its exploring commands.
    exploring: ExploreGroup,
    /// Tool calls already committed; later updates to them are ignored.
    committed_tool_calls: HashSet<ToolCallId>,
    /// The fullscreen transcript's latest run of work: tool calls and thoughts committed since
    /// anything else, which fold into one row once something else ends the run.
    run: WorkRun,
    /// Live tool calls clicked open in the fullscreen transcript, which stay open once
    /// committed; reads and searches open as their group, under any of its calls.
    open_calls: HashSet<ToolCallId>,
    /// When the journal event being shown happened, in milliseconds since the Unix epoch; now,
    /// for anything else.
    event_at: Option<u64>,
    /// Context compactions not yet finished, in the order they started.
    compactions: Vec<Compaction>,
    /// Compactions already committed; later updates to them are ignored.
    committed_compactions: HashSet<CompactionId>,
    turn: Option<Turn>,
    permissions: VecDeque<PendingPermission>,
    composer: Composer,
    /// Messages waiting for the turns after the running one: the Host's queue when it holds
    /// one, and messages kept here otherwise, as while a thread opens.
    queued: VecDeque<Queued>,
    /// The Host holds the thread's queue (`queue`).
    host_queue: bool,
    /// The Host's queue waits for someone to start it again.
    queue_paused: bool,
    /// Whether messages sent during a turn steer it: the Host and the agent can. Otherwise,
    /// and with Tab, they're queued for after it.
    steerable: bool,
    modes: Option<SessionModeState>,
    config_options: Vec<SessionConfigOption>,
    settings: Option<SettingsPicker>,
    commands: Vec<AvailableCommand>,
    popup: CommandPopup,
    terminals: TerminalTranscripts,
    context: Option<(u64, u64)>,
    /// The thread's cumulative cost and its currency, when the agent reports one.
    cost: Option<(f64, String)>,
    /// The thread's title, as the agent last reported it.
    title: Option<String>,
    /// Why the thread can't go on: its agent exited, or the connection to the Host closed.
    disconnected: Option<String>,
    /// How the latest turn ended, until the person types here or comes back to the terminal.
    ended: Option<Ended>,
    /// Waiting for the weave Host to come back.
    reconnecting: bool,
    /// Said once the thread opens again after reconnecting.
    opened_note: Option<String>,
    quit_armed_until: Option<Instant>,
    /// The active thread has a conversation worth reopening later.
    resumable: bool,
    /// Confirmation that a selection was copied, until it expires.
    copied: Option<(String, Instant)>,
    /// The agent's latest reply this turn, for the notification when it ends.
    last_reply: Option<String>,
    /// Shell commands run so far, for naming the next.
    shell_runs: usize,
    /// Images pasted into prompts, `[image 1]` first.
    images: Vec<PastedImage>,
    /// Show thumbnails of images: the terminal draws images.
    thumbnails: bool,
    /// Images shown so far, for numbering the next one's id.
    image_count: usize,
    /// The images the fullscreen transcript shows, oldest first.
    transcript_images: Vec<Arc<Slot>>,
    /// Thumbnails to make for images messages carry, for the app.
    decodes: Vec<AppCommand>,
    /// The thread directory's files, for the `@` picker.
    files: FileIndex,
    file_popup: FilePopup,
    /// The `?` shortcuts panel is open.
    shortcuts_open: bool,
    /// What the footer's status line shows.
    status_items: Vec<StatusItem>,
    /// Whether the Vim composer is enabled (`[tui] vim = true`).
    vim: bool,
    /// Whether threads outlive the TUI, in the weave Host: Ctrl+D then leaves even while
    /// a turn runs, and the turn carries on.
    detachable: bool,
    /// Subagents this thread created, in the order they appeared, each with its own chat.
    subagents: Vec<Subagent>,
    /// The subagent whose transcript is shown instead of this thread's.
    watching: Option<ThreadId>,
    subagent_picker: Option<subagents::Picker>,
    /// The thread's status panel, while `/thread` shows it.
    thread_panel: Option<ThreadPanel>,
    /// The thread's MCP servers as the Host reports them; `None` from a Host that doesn't.
    mcp_servers: Option<Vec<McpServerStatus>>,
    /// The Host reports its threads' MCP servers (feature `mcpServers`).
    reports_mcp_servers: bool,
    /// The worktree's terminals, oldest first, once the Host lists them (feature `terminals`).
    worktree_terminals: Option<Vec<Terminal>>,
    /// The terminals shown in Rex panes beside this TUI.
    shown_terminals: BTreeSet<String>,
    /// The TUI runs in Rex, which shows terminals in panes.
    in_rex: bool,
    /// Which part of the thread this TUI shows: all of it, or in Rex one of its two panes.
    part: ThreadPart,
    /// The Host the thread is on, when it's another computer's, reached through the Dispatcher.
    host: Option<String>,
    /// Messages between this thread and another, while they stream.
    messages: Vec<SessionMessageEntry>,
    /// In a subagent's own chat: what its parent is called.
    parent_label: Option<String>,
    /// Whether the Host updates agents (`agents/updates`), so `/update` is offered.
    updatable: bool,
    /// The Host renames threads (`thread/rename`), so `/rename` is this client's.
    renamable: bool,
    /// The thread the active thread's work goes on in, which `/follow` opens (WVE-168).
    successor: Option<ThreadId>,
    /// The version of the agent the active thread runs.
    release: Option<AgentRelease>,
    /// A newer one, once the Host has found it.
    available: Option<AgentUpdate>,
    /// Versions the user dismissed, by agent id.
    dismissed: BTreeMap<String, String>,
    /// `/update` while it runs.
    update_task: Option<updates::Task>,
}

/// An image pasted into a prompt, and where its thumbnail goes.
struct PastedImage {
    path: PathBuf,
    slot: Arc<Slot>,
}

/// The live rows under the fullscreen transcript's cells, and which of them a click opens or
/// closes something on.
#[derive(Default)]
struct Live {
    lines: Vec<DisplayLine>,
    targets: Vec<(usize, Toggle)>,
}

impl Live {
    fn push(&mut self, line: DisplayLine) {
        self.lines.push(line);
    }

    /// A click on the next row pushed opens or closes `toggle`.
    fn target(&mut self, toggle: Toggle) {
        self.targets.push((self.lines.len(), toggle));
    }
}

/// What a click on a live row opens or closes.
enum Toggle {
    /// The latest run of work.
    Run,
    /// One of its committed entries, by index.
    Entry(usize),
    /// A live tool call, or reads and searches as their group.
    Calls(Vec<ToolCallId>),
}

/// A message between threads as this chat shows it.
struct MessageShape {
    /// The other thread's name.
    label: String,
    outgoing: bool,
    /// Whether the other thread is one of this one's subagents.
    to_subagent: bool,
    text: String,
}

impl MessageShape {
    /// Its lines, or as one `row` without the message where it is to or from a subagent.
    fn lines(&self, width: usize, row: bool) -> Vec<DisplayLine> {
        if !self.to_subagent {
            return subagents::message_lines(!self.outgoing, &self.label, &self.text, width);
        }
        let text = self.text.clone();
        let event = if self.outgoing {
            subagents::Event::SentInput { text }
        } else {
            subagents::Event::MessageFrom { text }
        };
        subagent_event_lines(&self.label, &event, width, row)
    }
}

/// A subagent's row in its parent's transcript: as one `row`, its title alone, or in full.
fn subagent_event_lines(
    label: &str,
    event: &subagents::Event,
    width: usize,
    row: bool,
) -> Vec<DisplayLine> {
    if row {
        vec![subagents::event_row(label, event, width)]
    } else {
        subagents::event_lines(label, event, width)
    }
}

/// A message between threads, as it streams in.
struct SessionMessageEntry {
    id: MessageId,
    sender: Option<ThreadId>,
    recipient: Option<ThreadId>,
    text: String,
}

impl ChatWidget {
    pub fn new(agent_name: String, cwd: PathBuf, abilities: ThreadAbilities, width: u16) -> Self {
        let files = FileIndex::new(cwd.clone());
        Self {
            agent_name,
            cwd,
            abilities,
            active_thread: None,
            opening: false,
            thread_picker: None,
            elicitations: VecDeque::new(),
            accepted_urls: HashSet::new(),
            width,
            transcript: None,
            pager: Some(TranscriptView::detailed()),
            pager_open: false,
            stashed: None,
            pending_history: Vec::new(),
            has_history: false,
            stream: None,
            tool_calls: Vec::new(),
            exploring: ExploreGroup::default(),
            committed_tool_calls: HashSet::new(),
            run: WorkRun::default(),
            open_calls: HashSet::new(),
            event_at: None,
            compactions: Vec::new(),
            committed_compactions: HashSet::new(),
            turn: None,
            permissions: VecDeque::new(),
            composer: Composer::default(),
            queued: VecDeque::new(),
            host_queue: false,
            queue_paused: false,
            steerable: false,
            modes: None,
            config_options: Vec::new(),
            settings: None,
            commands: Vec::new(),
            popup: CommandPopup::default(),
            terminals: TerminalTranscripts::new(),
            context: None,
            cost: None,
            title: None,
            disconnected: None,
            ended: None,
            reconnecting: false,
            opened_note: None,
            quit_armed_until: None,
            resumable: false,
            copied: None,
            last_reply: None,
            shell_runs: 0,
            images: Vec::new(),
            thumbnails: false,
            image_count: 0,
            transcript_images: Vec::new(),
            decodes: Vec::new(),
            files,
            file_popup: FilePopup::default(),
            shortcuts_open: false,
            status_items: StatusItem::DEFAULT.to_vec(),
            vim: false,
            detachable: false,
            subagents: Vec::new(),
            watching: None,
            subagent_picker: None,
            thread_panel: None,
            mcp_servers: None,
            reports_mcp_servers: false,
            worktree_terminals: None,
            shown_terminals: BTreeSet::new(),
            in_rex: false,
            part: ThreadPart::Whole,
            host: None,
            messages: Vec::new(),
            parent_label: None,
            updatable: false,
            renamable: false,
            successor: None,
            release: None,
            available: None,
            dismissed: BTreeMap::new(),
            update_task: None,
        }
    }

    /// The Host updates agents, so offer `/update`; `dismissed` are the versions whose notice
    /// the user hid, by agent id.
    /// Take `/rename` here, through the Host, when it renames threads.
    pub fn with_rename(mut self, renamable: bool) -> Self {
        self.renamable = renamable;
        self.offer_own_commands();
        self
    }

    /// The Host reports each thread's MCP servers (feature `mcpServers`), which `/thread`
    /// shows.
    pub fn with_mcp_servers(mut self, reports: bool) -> Self {
        self.reports_mcp_servers = reports;
        self
    }

    /// The TUI runs in Rex, so the thread panel shows terminals in panes beside it.
    pub fn with_rex(mut self, in_rex: bool) -> Self {
        self.in_rex = in_rex;
        self
    }

    /// Show only `part` of the thread, as one of its two panes in Rex (WVE-258).
    pub fn with_part(mut self, part: ThreadPart) -> Self {
        self.part = part;
        match part {
            // The details are the inline pager, open from the start, following the thread.
            ThreadPart::Detail => self.pager_open = true,
            // The composer's pane shows the thread through the details instead.
            ThreadPart::Composer => self.pager = None,
            ThreadPart::Whole | ThreadPart::Transcript => {}
        }
        self
    }

    /// The thread is on another computer's Host, `host`, through the Dispatcher, which the
    /// status line names (WVE-195).
    pub fn with_host(mut self, host: Option<String>) -> Self {
        self.host = host;
        self
    }

    /// The worktree's terminals, as `terminals/watch` answered.
    pub fn set_terminals(&mut self, terminals: Vec<Terminal>) {
        self.worktree_terminals = Some(terminals);
    }

    /// One of the worktree's terminals started or changed.
    pub fn terminal_updated(&mut self, terminal: Terminal) {
        let terminals = self.worktree_terminals.get_or_insert_with(Vec::new);
        match terminals.iter_mut().find(|known| known.id == terminal.id) {
            Some(known) => *known = terminal,
            None => terminals.push(terminal),
        }
    }

    /// One of the worktree's terminals ended.
    pub fn terminal_removed(&mut self, id: &str) {
        if let Some(terminals) = &mut self.worktree_terminals {
            terminals.retain(|terminal| terminal.id != id);
        }
        self.shown_terminals.remove(id);
    }

    /// The terminals shown in Rex panes now.
    pub fn set_shown_terminals(&mut self, shown: BTreeSet<String>) {
        self.shown_terminals = shown;
    }

    /// A terminal's screen as text, for the transcript, or why it couldn't be read.
    pub fn terminal_read(&mut self, id: &str, screen: Result<String, String>) {
        let name = self
            .worktree_terminals
            .iter()
            .flatten()
            .find(|terminal| terminal.id == id)
            .map_or_else(|| id.to_owned(), thread_panel::name);
        match screen {
            Ok(text) => self.push_cell(TranscriptCell::screen(&format!("Terminal {name}"), &text)),
            Err(why) => self.push_cell(TranscriptCell::error(&format!(
                "Couldn't read terminal {name}: {why}"
            ))),
        }
    }

    /// The thread's MCP servers changed, as the Host reports them.
    pub fn set_mcp_servers(&mut self, servers: Vec<McpServerStatus>) {
        if self.reports_mcp_servers {
            self.mcp_servers = Some(servers);
        }
    }

    /// Queue messages in the Host, which holds each thread's queue (feature `queue`).
    pub fn with_host_queue(mut self, host_queue: bool) -> Self {
        self.host_queue = host_queue;
        self.offer_own_commands();
        self
    }

    /// The Host's queue as a thread's state gives it, replacing what this chat showed of it.
    /// Messages kept here stay, after it.
    pub fn set_queue(&mut self, queued: Vec<Queued>, paused: bool) {
        self.queued.retain(|queued| queued.id.is_none());
        for (index, queued) in queued.into_iter().enumerate() {
            self.queued.insert(index, queued);
        }
        self.queue_paused = paused;
    }

    /// Send the messages kept here while the thread opened to the Host's queue.
    pub fn send_kept_messages(&mut self) -> Vec<AppCommand> {
        if !self.host_queue {
            return Vec::new();
        }
        let (held, kept): (VecDeque<Queued>, VecDeque<Queued>) = self
            .queued
            .drain(..)
            .partition(|queued| queued.id.is_some());
        self.queued = held;
        kept.into_iter()
            .map(|queued| AppCommand::Enqueue(queued.text))
            .collect()
    }

    /// The Host couldn't queue `text`: back to the draft, saying why.
    pub fn queue_failed(&mut self, text: &str, error: &Error) {
        self.push_error(&format!("Couldn't queue the message: {error}"));
        self.restore_to_draft(text);
    }

    /// This client's queued messages the Host took out for editing, in order.
    pub fn unqueued(&mut self, texts: &[String]) {
        for text in texts {
            self.restore_to_draft(text);
        }
    }

    /// Put `text` back in the draft, after anything there.
    fn restore_to_draft(&mut self, text: &str) {
        if self.composer.is_empty() {
            self.composer.insert_str(text);
        } else {
            self.composer.insert_str(&format!("\n{text}"));
        }
    }

    pub fn with_updates(mut self, updatable: bool, dismissed: BTreeMap<String, String>) -> Self {
        self.updatable = updatable;
        self.dismissed = dismissed;
        self.offer_own_commands();
        self
    }

    /// Show `items` in the footer's status line; none shows `? for shortcuts` instead.
    pub fn with_status_line(mut self, items: Vec<StatusItem>) -> Self {
        self.status_items = items;
        self
    }

    /// Enable the Vim composer: new blank threads open in it, a new line in the basic
    /// composer moves there, and Ctrl+G switches between them.
    pub fn with_vim(mut self, enabled: bool) -> Self {
        self.vim = enabled;
        self.composer.set_vim_available(enabled);
        self
    }

    /// Work in `cwd` from now on: the directory a thread opened from another one works in.
    pub fn set_cwd(&mut self, cwd: PathBuf) {
        if cwd != self.cwd {
            self.files = FileIndex::new(cwd.clone());
            self.cwd = cwd;
        }
    }

    /// Show thumbnails of images, as the terminal draws them: the draft's above the composer,
    /// and in the fullscreen transcript, each message's under its text.
    pub fn with_thumbnails(mut self, enabled: bool) -> Self {
        self.thumbnails = enabled;
        self
    }

    /// Threads outlive the TUI, in the weave Host, so leaving needn't stop a turn.
    pub fn with_detach(mut self, detachable: bool) -> Self {
        self.detachable = detachable;
        self
    }

    /// Whether the active thread's turns can be steered; see [`AppCommand::Steer`].
    pub fn set_steerable(&mut self, steerable: bool) {
        self.steerable = steerable;
    }

    /// Draw the transcript in the widget (fullscreen) instead of handing it to scrollback.
    pub fn fullscreen(mut self) -> Self {
        self.transcript = Some(TranscriptView::new());
        self.pager = None;
        self
    }

    /// Whether the inline pager (Ctrl+T) is showing.
    pub fn pager_open(&self) -> bool {
        self.pager_open
    }

    /// Whether inline mode shows a full-screen overlay: the Ctrl+T pager, or a watched
    /// subagent's transcript.
    pub fn overlay_open(&self) -> bool {
        self.pager_open || (self.transcript.is_none() && self.watching.is_some())
    }

    /// The startup banner, followed by any `notices` worth the user's attention.
    pub fn push_header(&mut self, agent_version: Option<&str>, notices: &[String]) {
        let settings = settings::summary(&self.config_options, self.modes.as_ref()).join(" · ");
        self.push_cell(TranscriptCell::header(
            self.agent_name.clone(),
            agent_version.map(str::to_owned),
            home_relative(&self.cwd),
            (!settings.is_empty()).then_some(settings),
        ));
        for notice in notices {
            self.push_cell(TranscriptCell::error(notice));
        }
        // The header stays when the transcript is cleared for another thread.
        if let Some(view) = &mut self.transcript {
            view.pin();
        }
    }

    /// Switch to `thread_id`. Its events show from now on; a replay follows for loads.
    pub fn begin_thread(&mut self, thread_id: ThreadId, title: Option<&str>) {
        self.finish_live_cells();
        self.drop_pending_requests();
        // Like Codex, a fullscreen transcript shows one thread at a time.
        let cells = self
            .transcript
            .as_mut()
            .map(TranscriptView::take_thread)
            .unwrap_or_default();
        let images = std::mem::take(&mut self.transcript_images);
        self.stashed = self.active_thread.take().map(|thread_id| Stashed {
            thread_id,
            cells,
            images,
            resumable: self.resumable,
        });
        self.resumable = false;
        // Tool call ids are only unique within a thread, and a reload replays its own.
        self.committed_tool_calls.clear();
        self.open_calls.clear();
        self.compactions.clear();
        self.committed_compactions.clear();
        // Subagents belong to the thread that created them.
        self.subagents.clear();
        self.watching = None;
        self.subagent_picker = None;
        self.thread_panel = None;
        self.mcp_servers = None;
        self.worktree_terminals = None;
        self.messages.clear();
        self.turn = None;
        self.ended = None;
        self.queued.clear();
        self.queue_paused = false;
        self.successor = None;
        self.commands.clear();
        self.offer_own_commands();
        self.modes = None;
        self.config_options.clear();
        self.context = None;
        self.cost = None;
        self.title = title.map(str::to_owned);
        self.thread_picker = None;
        self.settings = None;
        self.release = None;
        self.available = None;
        self.update_task = None;
        self.active_thread = Some(thread_id);
        self.opening = true;
        if let Some(title) = title {
            self.push_cell(TranscriptCell::info(&format!("Thread: {title}")));
        }
    }

    /// The thread opened by [`Self::begin_thread`] is ready for prompts.
    pub fn thread_ready(&mut self, opened: OpenedThread) {
        // A new thread has no title until the agent names it, so the footer and window title
        // show none; the transcript still marks where it begins.
        if self.active_thread.as_ref() != Some(&opened.thread_id) {
            let marked = self.has_history;
            self.begin_thread(opened.thread_id.clone(), None);
            if marked {
                self.push_cell(TranscriptCell::info("Thread: new thread"));
            }
        }
        // The Host's title is current as the thread opens; titles in the replay that follows
        // apply over it in order.
        if opened.title.is_some() {
            self.title = opened.title;
        }
        self.settle();
        self.opening = false;
        self.stashed = None;
        self.resumable |= opened.reopened.is_some();
        self.modes = opened.modes;
        self.config_options = opened.config_options;
        self.set_mcp_servers(opened.mcp_servers);
        self.follows(opened.successor);
        // A new, blank thread starts in the Vim composer, for a first message to write out.
        if self.vim && opened.reopened.is_none() {
            self.composer.enter_vim();
        }
        if opened.reopened == Some(Reopened::Resumed) {
            self.push_cell(TranscriptCell::info(
                "Resumed; the agent did not replay earlier messages",
            ));
        }
        for notice in &opened.notices {
            self.push_cell(TranscriptCell::error(notice));
        }
        if let Some(note) = self.opened_note.take() {
            self.push_cell(TranscriptCell::info(&note));
        }
    }

    /// The journal's replay is over: what it finished settles into the transcript.
    pub fn replay_finished(&mut self) {
        self.settle();
    }

    /// Settle what finished into the transcript, unless a turn is still running, attached to
    /// mid-stream.
    fn settle(&mut self) {
        if self.turn.is_none() {
            self.end_stream();
            self.commit_finished_tool_calls();
            self.flush_exploring();
            self.end_run();
        }
    }

    /// Opening a thread failed; go back to `previous` (or the picker, at startup).
    pub fn thread_failed(&mut self, error: &Error, previous: Option<ThreadId>) -> Vec<AppCommand> {
        self.opening = false;
        self.opened_note = None;
        if let Some(stashed) = self.stashed.take()
            && previous.as_ref() == Some(&stashed.thread_id)
        {
            self.resumable = stashed.resumable;
            self.transcript_images = stashed.images;
            if let Some(view) = &mut self.transcript {
                view.restore_thread(stashed.cells);
            }
        }
        let why = weave_host_protocol::errors::describe_agent_did_not_start(error)
            .unwrap_or_else(|| error.to_string());
        self.push_error(&format!("Couldn't open the thread: {why}"));
        self.active_thread = previous;
        if self.active_thread.is_none() && self.abilities.list {
            return self.open_thread_picker(true);
        }
        Vec::new()
    }

    /// Show the thread picker; `startup` means there is no thread to return to.
    pub fn open_thread_picker(&mut self, startup: bool) -> Vec<AppCommand> {
        self.thread_picker = Some(ThreadPicker::new(self.abilities.delete, startup));
        vec![AppCommand::ListThreads {
            all_directories: false,
            cursor: None,
        }]
    }

    pub fn threads_listed(
        &mut self,
        result: Result<weave_host_protocol::threads::ListThreadsResponse, Error>,
        append: bool,
    ) {
        let Some(picker) = &mut self.thread_picker else {
            return;
        };
        match result {
            Ok(response) => picker.listed(response.threads, response.next_cursor, append),
            Err(error) => picker.failed(format!("Couldn't list threads: {error}")),
        }
    }

    pub fn thread_deleted(&mut self, thread_id: &ThreadId, result: Result<(), Error>) {
        match (result, &mut self.thread_picker) {
            (Ok(()), Some(picker)) => picker.deleted(thread_id),
            (Ok(()), None) => {}
            (Err(error), _) => self.push_error(&format!("Couldn't delete the thread: {error}")),
        }
    }

    pub fn active_thread(&self) -> Option<&ThreadId> {
        self.active_thread.as_ref()
    }

    /// Whether `thread_id` is the active thread, or no thread is tracked yet.
    fn is_active(&self, thread_id: &ThreadId) -> bool {
        self.active_thread
            .as_ref()
            .is_none_or(|active| active == thread_id)
    }

    pub fn set_size(&mut self, width: u16, height: u16) {
        if width != self.width
            && let Some(view) = &mut self.transcript
        {
            view.resized();
        }
        self.width = width;
        // The Rex composer pane is sized to the composer, so the Vim composer takes its most
        // rows there, and the pane's cap limits them, not the pane's own height.
        let screen = match self.part {
            ThreadPart::Composer => u16::MAX,
            _ => height,
        };
        self.composer.set_screen_height(screen);
        for subagent in &mut self.subagents {
            subagent.chat.set_size(width, height);
        }
    }

    /// The terminal cursor the composer wants, or `None` for the terminal's own: the Vim
    /// composer's block, bar or underline while it has the keys.
    pub fn cursor_shape(&self) -> Option<CursorShape> {
        if self.has_overlay()
            || self.pager_open
            || self.find_status().is_some_and(|find| find.editing)
        {
            return None;
        }
        self.composer.cursor_shape()
    }

    /// The thread to offer reopening on exit: the active one, once it has a conversation.
    pub fn resumable_thread(&self) -> Option<&ThreadId> {
        self.active_thread.as_ref().filter(|_| self.resumable)
    }

    /// The active thread while it's blank: new, with nothing sent in it yet. There's nothing
    /// in it to come back to, so the weave Host doesn't keep it.
    pub fn blank_thread(&self) -> Option<&ThreadId> {
        self.active_thread
            .as_ref()
            .filter(|_| !self.resumable && !self.opening)
    }

    /// The thread to close as the TUI quits, once nothing else needs it: a blank one, which
    /// has nothing to come back to, or the active one when the person is `done` with it and its
    /// agent can open it again (`reopenable`).
    pub fn thread_to_close(&self, done: bool, reopenable: bool) -> Option<&ThreadId> {
        self.blank_thread()
            .or_else(|| self.active_thread.as_ref().filter(|_| done && reopenable))
    }

    /// The weave Host went away, and the client waits for it to come back: like a
    /// disconnection, but the draft and the thread are kept for when it does.
    pub fn daemon_lost(&mut self) {
        self.finish_live_cells();
        self.drop_pending_requests();
        self.turn = None;
        let note = "Lost the weave Host; reconnecting when it's back";
        self.disconnected = Some(note.to_owned());
        self.reconnecting = true;
        self.push_cell(TranscriptCell::info(note));
    }

    /// Connected to the weave Host again: reattach to the thread shown, catching up from
    /// where the transcript is. A blank thread didn't outlast the Host it was in, so a new
    /// one takes its place.
    pub fn reconnected(&mut self) -> Vec<AppCommand> {
        self.disconnected = None;
        self.reconnecting = false;
        if self.blank_thread().is_some() {
            self.opened_note = Some("Reconnected to the weave Host".to_owned());
            return vec![AppCommand::OpenThread {
                target: ThreadTarget::New,
                title: None,
                cwd: None,
            }];
        }
        match self.active_thread.clone() {
            Some(thread_id) => vec![AppCommand::Reattach(thread_id)],
            None => {
                self.push_cell(TranscriptCell::info("Reconnected to the weave Host"));
                Vec::new()
            }
        }
    }

    /// Reattached after reconnecting, the transcript as it was; what it missed follows.
    pub fn reattached(&mut self, opened: OpenedThread) {
        if self.active_thread.as_ref() != Some(&opened.thread_id) {
            return;
        }
        self.modes = opened.modes;
        self.config_options = opened.config_options;
        self.follows(opened.successor);
        self.push_cell(TranscriptCell::info("Reconnected to the weave Host"));
    }

    /// The thread the active thread's work goes on in, if it names one: offer `/follow`.
    fn follows(&mut self, successor: Option<ThreadId>) {
        if self.successor != successor {
            self.successor = successor;
            self.offer_own_commands();
        }
    }

    /// The weave Host didn't come back in time.
    pub fn reconnect_gave_up(&mut self) {
        self.reconnecting = false;
        self.push_error("The weave Host didn't come back; /reload starts it again");
    }

    /// The version of the agent the active thread runs, as the Host says.
    pub fn set_release(&mut self, release: Option<AgentRelease>) {
        self.release = release;
    }

    /// The Host found a newer version of the active thread's agent: say so, once a
    /// version, unless the user dismissed it.
    pub fn update_available(&mut self, update: AgentUpdate) {
        let dismissed = self.dismissed.get(&update.agent_id) == Some(&update.latest);
        let noted = self
            .available
            .as_ref()
            .is_some_and(|available| available.latest == update.latest);
        let current = self
            .release
            .as_ref()
            .is_some_and(|release| release.version == update.latest);
        if noted || current {
            return;
        }
        self.available = Some(update.clone());
        if !dismissed {
            self.push_cell(TranscriptCell::new(move |width| {
                updates::notice_lines(&update, width)
            }));
        }
    }

    /// `/update`, or `/update dismiss`.
    /// `/rename <title>`: the thread's title for every client, through the Host.
    fn slash_rename(&mut self, title: &str) -> Vec<AppCommand> {
        let Some(thread_id) = self.active_thread.clone() else {
            return Vec::new();
        };
        if title.is_empty() {
            self.report_info("/rename takes the new title: /rename Fix the parser");
            return Vec::new();
        }
        vec![AppCommand::Rename {
            thread_id,
            title: title.to_owned(),
        }]
    }

    fn slash_update(&mut self, argument: &str) -> Vec<AppCommand> {
        if argument == updates::DISMISS {
            let Some(update) = self.available.clone() else {
                self.report_info("No newer version of the agent is out to dismiss");
                return Vec::new();
            };
            self.dismissed
                .insert(update.agent_id.clone(), update.latest.clone());
            self.report_info(&format!(
                "Hiding {} {}; you'll hear of the next version",
                updates::short_name(&update.name),
                update.latest
            ));
            return vec![AppCommand::DismissUpdate {
                agent_id: update.agent_id,
                version: update.latest,
            }];
        }
        if !argument.is_empty() {
            self.report_info("/update takes nothing, or `dismiss` to hide the notice");
            return Vec::new();
        }
        if self.update_task.is_some() {
            self.report_info("/update is already running");
            return Vec::new();
        }
        let Some(thread_id) = self
            .active_thread
            .clone()
            .filter(|_| self.disconnected.is_none())
        else {
            return Vec::new();
        };
        let name = self
            .available
            .as_ref()
            .map(|update| update.name.clone())
            .or_else(|| self.release.as_ref().map(|release| release.name.clone()))
            .unwrap_or_else(|| self.agent_name.clone());
        self.update_task = Some(updates::Task {
            thread_id,
            stage: Stage::Checking,
            started: Instant::now(),
            name: updates::short_name(&name).to_owned(),
        });
        vec![AppCommand::UpdateAgent]
    }

    /// The Host answered `/update`'s `agents/update`: move the thread over if it runs
    /// another version.
    pub fn agent_updated(&mut self, result: Result<String, Error>) -> Vec<AppCommand> {
        let Some(task) = self.update_task.take() else {
            return Vec::new();
        };
        let version = match result {
            Ok(version) => version,
            Err(error) => {
                self.push_error(&format!("Couldn't update {}: {error}", task.name));
                return Vec::new();
            }
        };
        if self
            .release
            .as_ref()
            .is_some_and(|release| release.version == version)
        {
            self.report_info(&format!(
                "{} {version} is the newest, and this thread runs it",
                task.name
            ));
            return Vec::new();
        }
        // The Host keeps the thread id even when the agent saved nothing before
        // the first prompt. Every client stays attached with its own draft.
        if self.blank_thread().is_some() {
            self.report_info(&format!("Moving this thread to {} {version}", task.name));
        } else {
            let when = if self.turn.is_some() {
                " once this turn ends"
            } else {
                ""
            };
            self.report_info(&format!(
                "{} {version} starts. Moving this thread to it{when}: background commands and \
                 running subagents end with the old process, and the mode is whatever the agent \
                 restores",
                task.name
            ));
        }
        let thread_id = task.thread_id.clone();
        self.update_task = Some(updates::Task {
            stage: Stage::Moving(version),
            started: Instant::now(),
            ..task
        });
        vec![AppCommand::ReopenThread(thread_id)]
    }

    /// The Host answered `thread/reopen`. The journal's `agentReopened` says how it went;
    /// only a failure that changed nothing is said here.
    pub fn thread_reopened(&mut self, thread_id: &ThreadId, result: Result<(), Error>) {
        if self
            .update_task
            .as_ref()
            .is_some_and(|task| task.thread_id == *thread_id)
        {
            self.update_task = None;
        }
        if let Err(error) = result
            && self.is_active(thread_id)
        {
            self.push_error(&format!("Couldn't move the thread: {error}"));
        }
    }

    /// The thread's agent was started again, on a new version or, when that failed, its old
    /// one.
    fn agent_reopened(
        &mut self,
        release: Option<AgentRelease>,
        previous: Option<&AgentRelease>,
        modes: Option<SessionModeState>,
        config_options: Vec<SessionConfigOption>,
        failed: Option<&str>,
        replayed: bool,
    ) {
        let text = updates::reopened_text(release.as_ref(), previous, failed);
        if failed.is_some() {
            self.push_error(&text);
        } else {
            self.push_cell(TranscriptCell::info(&text));
        }
        if replayed {
            return;
        }
        let caught_up = self.available.as_ref().is_some_and(|available| {
            release
                .as_ref()
                .is_some_and(|release| release.version == available.latest)
        });
        if caught_up {
            self.available = None;
        }
        self.release = release;
        self.modes = modes;
        self.config_options = config_options;
    }

    /// Whether a turn is running in the active thread.
    pub fn turn_running(&self) -> bool {
        self.turn.is_some()
    }

    /// Lines to write into scrollback above the viewport, in order.
    pub fn take_history(&mut self) -> Vec<DisplayLine> {
        let history = std::mem::take(&mut self.pending_history);
        // The transcript pane writes it.
        if !self.part.writes_scrollback() {
            return Vec::new();
        }
        history
    }

    /// Whether the viewport changes over time on its own (the status timer and shimmer).
    pub fn is_animating(&self) -> bool {
        // While the picker waits for the index, frames keep coming to show it when ready.
        let indexing = self.files.is_indexing() && self.mention_query().is_some();
        self.turn.is_some() || self.copied.is_some() || indexing || self.update_task.is_some()
    }

    /// The window title, as Codex sets it: activity, the thread's title, and the project.
    /// A spinner while the agent works; a blinking dot while it waits for the user.
    pub fn terminal_title(&self, now: Instant) -> String {
        const SPINNER: [&str; 10] = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
        let waiting = !self.permissions.is_empty() || !self.elicitations.is_empty();
        let elapsed =
            now.saturating_duration_since(self.turn.as_ref().map_or(now, |turn| turn.started));
        let indicator = if waiting {
            let on = (elapsed.as_millis() / 1000).is_multiple_of(2);
            Some(if on { "●" } else { "○" })
        } else if self.turn.is_some() {
            usize::try_from(elapsed.as_millis() / 100 % 10)
                .ok()
                .map(|frame| SPINNER[frame])
        } else {
            None
        };
        let project = self
            .cwd
            .file_name()
            .map(|name| name.to_string_lossy().into_owned());
        let names: Vec<String> = self.title.iter().cloned().chain(project).collect();
        let names = if names.is_empty() {
            "weave".to_owned()
        } else {
            names.join(" · ")
        };
        match indicator {
            Some(indicator) => format!("{indicator} {names}"),
            None => names,
        }
    }

    /// What the terminal's program status (OSC 7501) says about the active thread: waiting on
    /// the person ahead of working, and how the latest turn ended until they've seen it.
    pub fn program_status(&self) -> Option<program_status::Status> {
        self.active_thread.as_ref()?;
        let (state, msg) = if let Some(reason) = &self.disconnected {
            (program_status::State::Error, Some(reason.clone()))
        } else if let Some(pending) = self.permissions.front() {
            (
                program_status::State::Blocked(program_status::Kind::Permission),
                Some(pending.notice.clone()),
            )
        } else if let Some(pending) = self.elicitations.front() {
            let kind = match pending.request.request.mode {
                ElicitationMode::Url(_) => program_status::Kind::Auth,
                _ => program_status::Kind::Question,
            };
            (
                program_status::State::Blocked(kind),
                Some(pending.request.request.message.clone()),
            )
        } else if self.turn.is_some() {
            (program_status::State::Working, None)
        } else {
            match &self.ended {
                Some(Ended::Done(notice)) => (program_status::State::Done, Some(notice.clone())),
                Some(Ended::Failed(notice)) => (program_status::State::Error, Some(notice.clone())),
                None => (program_status::State::Idle, None),
            }
        };
        Some(program_status::Status {
            state,
            msg,
            title: self.title.clone(),
        })
    }

    /// The terminal has focus again, so the person has seen how the turn ended.
    pub fn focus_gained(&mut self) {
        self.ended = None;
    }

    /// Run `command` from shell mode: shown live as `Running`, then `You ran`, with its
    /// output. It stays local; ACP has no way to give the agent what the user ran.
    fn start_shell(&mut self, command: String) -> Vec<AppCommand> {
        self.shell_runs += 1;
        let id = format!("user-shell-{}", self.shell_runs);
        self.commit_finished_tool_calls();
        self.tool_calls
            .push(ToolCallCell::user_shell(&id, &command));
        vec![AppCommand::RunShell { id, command }]
    }

    pub fn shell_output(&mut self, id: &str, text: &str) {
        self.terminals
            .entry(id.to_owned().into())
            .or_default()
            .append(text);
        self.note_activity();
    }

    pub fn shell_exited(&mut self, id: &str, status: TerminalExitStatus) {
        let succeeded = status.exit_code == Some(0);
        self.terminals
            .entry(id.to_owned().into())
            .or_default()
            .set_exit(status);
        if let Some(cell) = self
            .tool_calls
            .iter_mut()
            .find(|cell| cell.id.to_string() == id)
        {
            cell.status = if succeeded {
                ToolCallStatus::Completed
            } else {
                ToolCallStatus::Failed
            };
        }
        self.note_activity();
    }

    /// Advance time-based state between frames.
    pub fn tick(&mut self, now: Instant) {
        if self.copied.as_ref().is_some_and(|(_, until)| now >= *until) {
            self.copied = None;
        }
    }

    /// An event from the thread's journal, which dated it `at` (milliseconds since the Unix
    /// epoch): the runs of work it makes are timed by it, replayed or not.
    pub fn handle_journal_event(&mut self, event: ChatEvent, at: u64) -> Vec<AppCommand> {
        self.event_at = Some(at);
        let commands = self.handle_agent_event(event);
        self.event_at = None;
        commands
    }

    /// When what's being shown happened: the journal's date for its events, and now otherwise.
    fn event_time(&self) -> u64 {
        self.event_at.unwrap_or_else(runs::now_millis)
    }

    pub fn handle_agent_event(&mut self, event: ChatEvent) -> Vec<AppCommand> {
        match event {
            ChatEvent::SessionUpdate(notification) => {
                if self.is_active(&notification.session_id) {
                    self.handle_update(notification.update);
                } else if let Some(path) = self.path_to(&notification.session_id) {
                    // A subagent's own update, for its transcript, dated as this one is.
                    let at = self.event_at;
                    let chat = self.chat_at_mut(&path);
                    chat.event_at = at;
                    chat.handle_update(notification.update);
                    chat.event_at = None;
                    self.note_activity();
                }
                self.take_decodes()
            }
            ChatEvent::PermissionRequested(request) => {
                if self.is_active(&request.request.session_id) {
                    self.handle_permission(request)
                } else if let Some(path) = self.path_to(&request.request.session_id) {
                    // A subagent asks: its own chat says what about, and the user answers here.
                    let label = self.label_at(&path);
                    let subject = self.chat_at_mut(&path).permission_subject(&request);
                    self.queue_permission(request, subject, Some(&label))
                        .map(AppCommand::Notify)
                        .into_iter()
                        .collect()
                } else {
                    // Another thread's: a client showing it answers.
                    Vec::new()
                }
            }
            ChatEvent::ElicitationRequested(request) => self.handle_elicitation(request),
            ChatEvent::RequestResolved {
                id,
                outcome,
                elsewhere,
            } => {
                let shown = if let Some(index) = self
                    .permissions
                    .iter()
                    .position(|pending| pending.request.id == id)
                {
                    self.permissions.remove(index).is_some()
                } else if let Some(index) = self
                    .elicitations
                    .iter()
                    .position(|pending| pending.request.id == id)
                {
                    self.elicitations.remove(index).is_some()
                } else {
                    false
                };
                let note = match outcome {
                    Resolution::Withdrawn => Some("The agent withdrew its request"),
                    Resolution::Answered if elsewhere => Some("Answered on another client"),
                    _ => None,
                };
                if shown && let Some(note) = note {
                    self.push_cell(TranscriptCell::info(note));
                }
                Vec::new()
            }
            ChatEvent::ElicitationCompleted(id) => {
                // Unknown or already-completed ids are ignored, as the spec requires.
                if self.accepted_urls.remove(&id) {
                    self.push_cell(TranscriptCell::info(
                        "The agent finished the step you opened in the browser",
                    ));
                }
                Vec::new()
            }
            ChatEvent::TurnStarted {
                thread_id,
                prompt,
                elapsed,
                replayed,
                started_by,
            } => {
                if !self.is_active(&thread_id) {
                    return Vec::new();
                }
                // Anything still live belongs to what came before.
                self.finish_live_cells();
                if let Some(started_by) = started_by {
                    self.push_cell(TranscriptCell::info(&format!("Started by {started_by}")));
                }
                for block in prompt {
                    self.handle_update(SessionUpdate::UserMessageChunk(ContentChunk::new(block)));
                }
                self.resumable = true;
                if !replayed {
                    self.turn_running_elsewhere(elapsed);
                }
                self.take_decodes()
            }
            ChatEvent::TurnSteered { thread_id, prompt } => {
                if !self.is_active(&thread_id) {
                    return Vec::new();
                }
                // It joins the turn here, after what the agent said before taking it.
                self.finish_live_cells();
                for block in prompt {
                    self.handle_update(SessionUpdate::UserMessageChunk(ContentChunk::new(block)));
                }
                self.take_decodes()
            }
            ChatEvent::TurnEnded {
                thread_id,
                result,
                replayed,
            } => {
                if !self.is_active(&thread_id) {
                    Vec::new()
                } else if replayed {
                    // History: what it finished settles, and nobody needs telling; but a turn
                    // the Host stopped under ended while nobody watched, so it says so.
                    self.finish_live_cells();
                    if result.as_ref().is_err_and(is_interrupted) {
                        self.push_cell(TranscriptCell::info(INTERRUPTED));
                    }
                    Vec::new()
                } else {
                    self.end_turn(result)
                }
            }
            ChatEvent::TurnRunning { thread_id, elapsed } => {
                if self.is_active(&thread_id) {
                    self.turn_running_elsewhere(elapsed);
                }
                Vec::new()
            }
            ChatEvent::AgentReopened {
                agent,
                previous,
                modes,
                config_options,
                failed,
                replayed,
            } => {
                self.agent_reopened(
                    agent.release,
                    previous.as_ref(),
                    modes,
                    config_options,
                    failed.as_deref(),
                    replayed,
                );
                Vec::new()
            }
            ChatEvent::ThreadEnded { thread_id, reason } => {
                if self.active_thread.as_ref() == Some(&thread_id) {
                    self.finish_live_cells();
                    self.drop_pending_requests();
                    self.turn = None;
                    let error = format!("Thread ended: {reason}");
                    self.push_error(&error);
                    self.disconnected = Some(error);
                }
                Vec::new()
            }
            ChatEvent::TerminalOutput { terminal_id, text } => {
                self.terminal_output(&terminal_id, &text);
                self.note_activity();
                Vec::new()
            }
            ChatEvent::TerminalExited {
                terminal_id,
                status,
            } => {
                self.terminal_exited(&terminal_id, &status);
                Vec::new()
            }
            ChatEvent::Disconnected(error) => {
                self.finish_live_cells();
                self.drop_pending_requests();
                self.turn = None;
                let reason = error.map_or_else(
                    || "the connection closed".to_owned(),
                    |error| error.to_string(),
                );
                let error = format!("Disconnected: {reason}");
                self.push_error(&error);
                self.disconnected = Some(error);
                Vec::new()
            }
            // Shown as the opening notices are.
            ChatEvent::Notice(text) => {
                self.push_cell(TranscriptCell::error(&text));
                Vec::new()
            }
            ChatEvent::Renamed { title, by } => {
                self.push_cell(TranscriptCell::info(&format!(
                    "{by} renamed this thread to “{title}”"
                )));
                self.title = Some(title);
                Vec::new()
            }
            ChatEvent::ContinuedIn { successor } => {
                self.push_cell(TranscriptCell::info(&format!(
                    "This thread continues in thread {successor}; /follow opens it"
                )));
                self.follows(Some(successor));
                Vec::new()
            }
            ChatEvent::Queued { id, text, mine } => {
                // Ahead of messages kept here, which the Host hasn't seen yet.
                let at = self
                    .queued
                    .iter()
                    .position(|queued| queued.id.is_none())
                    .unwrap_or(self.queued.len());
                self.queued.insert(
                    at,
                    Queued {
                        id: Some(id),
                        text,
                        mine,
                    },
                );
                Vec::new()
            }
            ChatEvent::Unqueued { id } => {
                self.queued
                    .retain(|queued| queued.id.as_deref() != Some(id.as_str()));
                Vec::new()
            }
            ChatEvent::QueuePaused(paused) => {
                self.queue_paused = paused;
                Vec::new()
            }
        }
    }

    /// The way down to a subagent's chat, as indices from this one, if it is a descendant.
    fn path_to(&self, id: &ThreadId) -> Option<Vec<usize>> {
        for (index, subagent) in self.subagents.iter().enumerate() {
            if &subagent.id == id {
                return Some(vec![index]);
            }
            if let Some(mut path) = subagent.chat.path_to(id) {
                path.insert(0, index);
                return Some(path);
            }
        }
        None
    }

    fn chat_at(&self, path: &[usize]) -> &ChatWidget {
        match path.split_first() {
            Some((first, rest)) => self
                .subagents
                .get(*first)
                .map_or(self, |subagent| subagent.chat.chat_at(rest)),
            None => self,
        }
    }

    fn chat_at_mut(&mut self, path: &[usize]) -> &mut ChatWidget {
        let Some((first, rest)) = path.split_first() else {
            return self;
        };
        if *first >= self.subagents.len() {
            return self;
        }
        self.subagents[*first].chat.chat_at_mut(rest)
    }

    /// The subagent at `path`.
    fn subagent_at(&self, path: &[usize]) -> Option<&Subagent> {
        let (last, parent) = path.split_last()?;
        self.chat_at(parent).subagents.get(*last)
    }

    fn label_at(&self, path: &[usize]) -> String {
        self.subagent_at(path)
            .map_or_else(|| "A subagent".to_owned(), Subagent::label)
    }

    /// What another thread is called, from this chat: one of its subagents, or its parent.
    fn thread_label(&self, id: &ThreadId) -> String {
        if let Some(path) = self.path_to(id) {
            return self.label_at(&path);
        }
        self.parent_label
            .clone()
            .unwrap_or_else(|| "another agent".to_owned())
    }

    /// The chat whose transcript is shown: this one, or the subagent being watched.
    fn shown(&self) -> &ChatWidget {
        match self.watching.as_ref().and_then(|id| self.path_to(id)) {
            Some(path) => self.chat_at(&path),
            None => self,
        }
    }

    fn shown_mut(&mut self) -> &mut ChatWidget {
        match self.watching.clone().and_then(|id| self.path_to(&id)) {
            Some(path) => self.chat_at_mut(&path),
            None => self,
        }
    }

    /// The subagent being watched.
    fn watched(&self) -> Option<&Subagent> {
        let path = self.path_to(self.watching.as_ref()?)?;
        self.subagent_at(&path)
    }

    /// Every agent in the order Alt+Right visits them: this thread, then each subagent
    /// before its own, in the order they appeared.
    fn agent_order(&self) -> Vec<Option<ThreadId>> {
        fn walk(chat: &ChatWidget, order: &mut Vec<Option<ThreadId>>) {
            for subagent in &chat.subagents {
                order.push(Some(subagent.id.clone()));
                walk(&subagent.chat, order);
            }
        }
        let mut order = vec![None];
        walk(self, &mut order);
        order
    }

    /// Watch the next or previous agent, as Codex's Alt+Right and Alt+Left do.
    fn cycle_agents(&mut self, forward: bool) {
        let order = self.agent_order();
        let current = order
            .iter()
            .position(|id| *id == self.watching)
            .unwrap_or(0);
        let next = if forward {
            (current + 1) % order.len()
        } else {
            (current + order.len() - 1) % order.len()
        };
        self.watch(order.get(next).cloned().flatten());
    }

    fn watch(&mut self, id: Option<ThreadId>) {
        self.watching = id.filter(|id| self.path_to(id).is_some());
        if let Some(view) = &mut self.shown_mut().transcript {
            view.follow();
        }
    }

    /// The picker's rows: this thread, then every subagent, nested under its parent.
    fn picker_entries(&self) -> Vec<subagents::PickerEntry> {
        fn walk(
            chat: &ChatWidget,
            depth: usize,
            now: Instant,
            entries: &mut Vec<subagents::PickerEntry>,
        ) {
            for subagent in &chat.subagents {
                entries.push(subagents::PickerEntry {
                    id: Some(subagent.id.clone()),
                    label: subagent.label(),
                    description: subagent.description.clone(),
                    running: subagent.is_running(),
                    activity: subagent.activity(now),
                    depth,
                });
                walk(&subagent.chat, depth + 1, now, entries);
            }
        }
        let now = Instant::now();
        let mut entries = vec![subagents::PickerEntry {
            id: None,
            label: "Main".to_owned(),
            description: None,
            running: self.turn.is_some(),
            activity: if self.turn.is_some() {
                "working".to_owned()
            } else {
                String::new()
            },
            depth: 0,
        }];
        walk(self, 0, now, &mut entries);
        entries
    }

    fn running_subagents(&self) -> usize {
        fn count(chat: &ChatWidget) -> usize {
            chat.subagents
                .iter()
                .map(|subagent| usize::from(subagent.is_running()) + count(&subagent.chat))
                .sum()
        }
        count(self)
    }

    /// Offer `/new`, `/reload`, `/rename` and `/update`, which this client handles rather than
    /// sending them: first in the list, and in place of any of the agent's commands with those
    /// names, as Codex's built-ins are.
    fn offer_own_commands(&mut self) {
        let mut own = vec![
            (NEW_COMMAND, "Start a new thread in this directory"),
            (
                RELOAD_COMMAND,
                "Restart this TUI, picking up a rebuilt weave, and reattach",
            ),
            (EXIT_COMMAND, "Quit and close this thread (also /quit)"),
            (thread_panel::COMMAND, thread_panel::COMMAND_DESCRIPTION),
        ];
        if self.renamable {
            own.push((
                RENAME_COMMAND,
                "Rename this thread, for every client of the weave Host",
            ));
        }
        if self.updatable {
            own.push((updates::COMMAND, updates::COMMAND_DESCRIPTION));
        }
        if self.successor.is_some() {
            own.push((FOLLOW_COMMAND, "Open the thread this one continues in"));
        }
        if self.host_queue {
            own.push((
                QUEUE_COMMAND,
                "Start this thread's paused queue again, in the weave Host",
            ));
        }
        self.commands
            .retain(|command| !own.iter().any(|(name, _)| command.name == *name));
        for (index, (name, description)) in own.into_iter().enumerate() {
            self.commands
                .insert(index, AvailableCommand::new(name, description));
        }
    }

    /// Offer `/subagents`, which opens the picker here rather than going to the agent.
    fn offer_subagents_command(&mut self) {
        if !self
            .commands
            .iter()
            .any(|command| command.name == subagents::COMMAND)
        {
            self.commands.push(AvailableCommand::new(
                subagents::COMMAND,
                subagents::COMMAND_DESCRIPTION,
            ));
        }
    }

    /// A new subagent's own chat, which shows its updates as this chat shows the thread's.
    fn subagent_chat(&self, id: &ThreadId, label: &str) -> ChatWidget {
        let abilities = ThreadAbilities {
            list: false,
            delete: false,
        };
        let mut chat =
            ChatWidget::new(label.to_owned(), self.cwd.clone(), abilities, self.width).fullscreen();
        chat.begin_thread(id.clone(), None);
        chat.thread_ready(OpenedThread {
            thread_id: id.clone(),
            modes: None,
            config_options: Vec::new(),
            reopened: Some(Reopened::Loaded),
            notices: Vec::new(),
            mcp_servers: Vec::new(),
            title: None,
            successor: None,
        });
        chat
    }

    /// A subagent appeared, or what the parent says about it changed: its label, controls
    /// or work. Its arrival and the end of its work become rows here, as in Codex.
    fn apply_subagent_update(&mut self, update: SubagentUpdate) {
        let now = Instant::now();
        let existing = self
            .subagents
            .iter()
            .position(|subagent| subagent.id == update.session_id);
        let index = match existing {
            Some(index) => index,
            None => {
                let number = self.subagents.len() + 1;
                let label = format!("Subagent {number}");
                let mut chat = self.subagent_chat(&update.session_id, &label);
                chat.parent_label = Some(self.agent_label());
                self.subagents.push(Subagent {
                    id: update.session_id.clone(),
                    title: None,
                    description: None,
                    number,
                    cancel: false,
                    state: None,
                    since: now,
                    chat: Box::new(chat),
                });
                self.offer_subagents_command();
                self.subagents.len() - 1
            }
        };
        let previous = self.subagents[index].apply(&update, now);
        let label = self.subagents[index].label();
        self.subagents[index].chat.agent_name.clone_from(&label);
        if existing.is_none() {
            let event = subagents::Event::Spawned {
                description: self.subagents[index].description.clone(),
            };
            self.push_subagent_event(&label, event);
        }
        let MaybeUndefined::Value(state) = &update.state else {
            return;
        };
        if matches!(state, StateUpdate::Idle(_)) {
            // Its work is over for now: what it said settles into its transcript.
            self.subagents[index].chat.finish_live_cells();
        }
        let reply = self.subagents[index].chat.last_reply.clone();
        if let Some(event) = subagents::Event::for_state(previous.as_ref(), state, reply) {
            self.push_subagent_event(&label, event);
        }
        if let StateUpdate::Idle(idle) = state
            && idle.stop_reason == Some(IdleStopReason::Cancelled)
        {
            let id = update.session_id.clone();
            self.cancel_requests_from(&id);
        }
    }

    /// What happened to a subagent, as a row: its title alone in the fullscreen transcript's
    /// compact view, and in full in the detailed one and inline.
    fn push_subagent_event(&mut self, label: &str, event: subagents::Event) {
        let label = label.to_owned();
        let fullscreen = self.transcript.is_some();
        self.push_cell(TranscriptCell::with_detail(move |width, detail| {
            subagent_event_lines(&label, &event, width, fullscreen && !detail)
        }));
    }

    /// What this chat is called by its subagents: "Main", or its own label.
    fn agent_label(&self) -> String {
        if self.parent_label.is_some() {
            self.agent_name.clone()
        } else {
            "Main".to_owned()
        }
    }

    /// A cancelled subagent's pending requests resolve as cancelled, as the RFD asks: the
    /// Host does that when the subagent's turn is cancelled, so they stop showing here.
    fn cancel_requests_from(&mut self, id: &ThreadId) {
        self.permissions
            .retain(|pending| &pending.request.request.session_id != id);
    }

    fn message_entry(
        &mut self,
        id: &MessageId,
        sender: MaybeUndefined<ThreadId>,
        recipient: MaybeUndefined<ThreadId>,
    ) -> &mut SessionMessageEntry {
        let index = match self.messages.iter().position(|entry| &entry.id == id) {
            Some(index) => index,
            None => {
                self.end_stream();
                self.messages.push(SessionMessageEntry {
                    id: id.clone(),
                    sender: None,
                    recipient: None,
                    text: String::new(),
                });
                self.messages.len() - 1
            }
        };
        let entry = &mut self.messages[index];
        // Participants, once known, stay known until the agent clears them with null.
        match sender {
            MaybeUndefined::Undefined => {}
            MaybeUndefined::Null => entry.sender = None,
            MaybeUndefined::Value(sender) => entry.sender = Some(sender),
        }
        match recipient {
            MaybeUndefined::Undefined => {}
            MaybeUndefined::Null => entry.recipient = None,
            MaybeUndefined::Value(recipient) => entry.recipient = Some(recipient),
        }
        entry
    }

    fn apply_session_message(&mut self, message: SessionMessage) {
        let entry = self.message_entry(
            &message.message_id,
            message.sender_session_id,
            message.recipient_session_id,
        );
        match message.content {
            MaybeUndefined::Undefined => {}
            MaybeUndefined::Null => entry.text.clear(),
            MaybeUndefined::Value(blocks) => {
                entry.text = blocks.iter().map(content_text).collect();
            }
        }
        self.note_activity();
    }

    fn append_session_message(&mut self, chunk: SessionMessageChunk) {
        let entry = self.message_entry(
            &chunk.message_id,
            MaybeUndefined::Undefined,
            MaybeUndefined::Undefined,
        );
        entry.text.push_str(&content_text(&chunk.content));
        self.note_activity();
    }

    /// How a message between threads shows here: to or from one of this thread's
    /// subagents, as Codex shows those, or to or from this one's parent.
    fn message_shape(&self, entry: &SessionMessageEntry) -> MessageShape {
        let own = self.active_thread.as_ref();
        let outgoing = entry
            .sender
            .as_ref()
            .is_some_and(|sender| Some(sender) == own)
            || entry
                .recipient
                .as_ref()
                .is_some_and(|recipient| Some(recipient) != own);
        let other = if outgoing {
            entry.recipient.as_ref()
        } else {
            entry.sender.as_ref()
        };
        MessageShape {
            label: other.map_or_else(|| "another agent".to_owned(), |id| self.thread_label(id)),
            outgoing,
            to_subagent: other.is_some_and(|id| self.path_to(id).is_some()),
            text: entry.text.clone(),
        }
    }

    /// Commit the messages that were streaming.
    fn flush_messages(&mut self) {
        if self.messages.is_empty() {
            return;
        }
        let fullscreen = self.transcript.is_some();
        for entry in std::mem::take(&mut self.messages) {
            let shape = self.message_shape(&entry);
            self.push_cell(TranscriptCell::with_detail(move |width, detail| {
                shape.lines(width, fullscreen && !detail)
            }));
        }
    }

    fn terminal_output(&mut self, terminal_id: &TerminalId, text: &str) {
        self.terminals
            .entry(terminal_id.clone())
            .or_default()
            .append(text);
        // A subagent's tool calls embed terminals too.
        for subagent in &mut self.subagents {
            subagent.chat.terminal_output(terminal_id, text);
        }
    }

    fn terminal_exited(&mut self, terminal_id: &TerminalId, status: &TerminalExitStatus) {
        self.terminals
            .entry(terminal_id.clone())
            .or_default()
            .set_exit(status.clone());
        for subagent in &mut self.subagents {
            subagent.chat.terminal_exited(terminal_id, status);
        }
    }

    /// The outcome of an [`AppCommand::ChangeSetting`]. Config option changes return every
    /// option's new state.
    pub fn setting_changed(
        &mut self,
        change: SettingChange,
        result: Result<Option<Vec<SessionConfigOption>>, Error>,
    ) {
        match (change, result) {
            (_, Err(error)) => self.push_error(&format!("Couldn't change the setting: {error}")),
            (SettingChange::ConfigOption(..), Ok(options)) => {
                if let Some(options) = options {
                    self.replace_config_options(options);
                }
            }
            (SettingChange::Mode(mode_id), Ok(_)) => {
                if let Some(modes) = &mut self.modes {
                    modes.current_mode_id = mode_id;
                }
                if let Some(name) = self.current_mode_name().map(str::to_owned) {
                    self.push_cell(TranscriptCell::info(&format!("Mode set to {name}")));
                }
            }
        }
    }

    fn replace_config_options(&mut self, options: Vec<SessionConfigOption>) {
        let changes = settings::describe_changes(&self.config_options, &options);
        self.config_options = options;
        if !changes.is_empty() {
            self.end_stream();
            self.push_cell(TranscriptCell::info(&changes.join(" · ")));
        }
    }

    /// Record which `@` mentions went to the agent as attachments.
    pub fn note_attachments(&mut self, attachments: &[Attachment]) {
        if attachments.is_empty() {
            return;
        }
        let list = attachments
            .iter()
            .map(|attachment| format!("{} ({})", attachment.name, attachment.kind))
            .collect::<Vec<_>>()
            .join(", ");
        self.push_cell(TranscriptCell::info(&format!("Attached {list}")));
    }

    /// The agent rejected the prompt request before the turn could start.
    pub fn prompt_failed(&mut self, error: &Error) {
        self.turn = None;
        self.push_error(&format!("Prompt failed: {error}"));
    }

    /// The Host's answer to [`AppCommand::Steer`]. A message that joined the turn shows as
    /// its `turnSteered` event. One that came after the turn ended starts the next turn, or
    /// waits for it, as does one the agent couldn't take.
    pub fn steer_answered(
        &mut self,
        thread_id: &ThreadId,
        text: String,
        result: Result<SteerTurnResponse, Error>,
    ) -> Vec<AppCommand> {
        match result {
            Ok(response) if response.outcome == SteerOutcome::Steered => return Vec::new(),
            Ok(_) => {}
            Err(error) => self.push_error(&format!("Couldn't steer the turn: {error}")),
        }
        // Meant for a thread left meanwhile: back to the draft rather than into this one.
        if !self.is_active(thread_id) {
            self.composer.insert_str(&text);
            return Vec::new();
        }
        self.submit(ComposerAction::Submit(text), false)
    }

    fn handle_update(&mut self, update: SessionUpdate) {
        // A message between threads ends when something else arrives.
        if !matches!(
            update,
            SessionUpdate::SessionMessage(_) | SessionUpdate::SessionMessageChunk(_)
        ) {
            self.flush_messages();
        }
        match update {
            SessionUpdate::AgentMessageChunk(chunk) => {
                self.stream_content(StreamKind::Agent, &chunk)
            }
            SessionUpdate::AgentThoughtChunk(chunk) => {
                self.stream_content(StreamKind::Thought, &chunk)
            }
            // Sent when an agent replays a thread's history.
            SessionUpdate::UserMessageChunk(chunk) => self.stream_content(StreamKind::User, &chunk),
            SessionUpdate::ToolCall(call) => {
                self.end_stream();
                self.note_activity();
                if self.committed_tool_calls.contains(&call.tool_call_id) {
                    return;
                }
                let mut cell = ToolCallCell::new(call);
                cell.touch(self.event_time());
                match self.tool_calls.iter_mut().find(|live| live.id == cell.id) {
                    Some(live) => *live = cell.continuing(live),
                    None => {
                        // A finished call stays live until the next entry, as Codex keeps its
                        // active cell, so updates trailing its completion still reach it: a
                        // replay sends the completed call before its output.
                        self.commit_finished_tool_calls();
                        self.tool_calls.push(cell);
                    }
                }
            }
            SessionUpdate::ToolCallUpdate(update) => {
                self.end_stream();
                self.note_activity();
                self.apply_tool_call_update(update.tool_call_id, &update.fields);
            }
            SessionUpdate::Plan(plan) => {
                self.end_stream();
                self.push_cell(TranscriptCell::plan(plan));
            }
            SessionUpdate::CurrentModeUpdate(update) => {
                if let Some(modes) = &mut self.modes {
                    modes.current_mode_id = update.current_mode_id;
                }
                // Agents with config options report the change there too.
                if !self.config_options.is_empty() {
                    return;
                }
                if let Some(name) = self.current_mode_name().map(str::to_owned) {
                    self.end_stream();
                    self.push_cell(TranscriptCell::info(&format!("Mode changed to {name}")));
                }
            }
            SessionUpdate::UsageUpdate(usage) => {
                self.context = Some((usage.used, usage.size));
                // Cumulative, so a report without a cost leaves the last one standing.
                if let Some(cost) = usage.cost {
                    self.cost = Some((cost.amount, cost.currency));
                }
            }
            SessionUpdate::ConfigOptionUpdate(update) => {
                self.replace_config_options(update.config_options)
            }
            SessionUpdate::AvailableCommandsUpdate(update) => {
                self.commands = update.available_commands;
                self.offer_own_commands();
                if !self.subagents.is_empty() {
                    self.offer_subagents_command();
                }
                self.sync_popup();
            }
            SessionUpdate::SubagentUpdate(update) => self.apply_subagent_update(update),
            SessionUpdate::SessionMessage(message) => self.apply_session_message(message),
            SessionUpdate::SessionMessageChunk(chunk) => self.append_session_message(chunk),
            SessionUpdate::SessionInfoUpdate(info) => match info.title {
                MaybeUndefined::Value(title) => self.title = Some(title),
                MaybeUndefined::Null => self.title = None,
                _ => {}
            },
            SessionUpdate::CompactionUpdate(update) => self.apply_compaction_update(update),
            // A chunk for an id the agent hasn't started is out of order; it's dropped.
            SessionUpdate::CompactionSummaryChunk(chunk) => {
                if let Some(live) = self
                    .compactions
                    .iter_mut()
                    .find(|live| live.id == chunk.compaction_id)
                {
                    live.append(chunk.content);
                }
            }
            SessionUpdate::Notice(notice) => {
                let text = match &notice.description {
                    Some(description) => format!("{}: {description}", notice.title),
                    None => notice.title.clone(),
                };
                self.push_cell(match notice.severity {
                    NoticeSeverity::Info => TranscriptCell::info(&text),
                    _ => TranscriptCell::error(&text),
                });
            }
            _ => {}
        }
    }

    /// The first update for an id places the compaction in the timeline; later ones patch
    /// it, and once finished it is committed there.
    fn apply_compaction_update(&mut self, update: CompactionUpdate) {
        if self.committed_compactions.contains(&update.compaction_id) {
            return;
        }
        self.note_activity();
        let now = Instant::now();
        match self
            .compactions
            .iter_mut()
            .find(|live| live.id == update.compaction_id)
        {
            Some(live) => live.apply(update, now),
            None => {
                // Only a new entity ends the message before it; patches don't split one.
                self.end_stream();
                self.compactions.push(Compaction::new(update, now));
            }
        }
        let (finished, running): (Vec<_>, Vec<_>) = std::mem::take(&mut self.compactions)
            .into_iter()
            .partition(Compaction::is_finished);
        self.compactions = running;
        for compaction in finished {
            self.commit_compaction(compaction);
        }
    }

    fn commit_compaction(&mut self, compaction: Compaction) {
        self.committed_compactions.insert(compaction.id.clone());
        self.push_cell(TranscriptCell::compaction(compaction));
    }

    fn apply_tool_call_update(
        &mut self,
        id: ToolCallId,
        fields: &weave_acp_core::schema::ToolCallUpdateFields,
    ) {
        if self.committed_tool_calls.contains(&id) {
            return;
        }
        let at = self.event_time();
        match self.tool_calls.iter_mut().find(|live| live.id == id) {
            Some(live) => {
                live.apply(fields);
                live.touch(at);
            }
            // An update for a call never announced starts one, unless it has nothing to show,
            // such as only `_meta` for a call the agent reported another way (a subagent).
            None if has_content(fields) => {
                let mut cell = ToolCallCell::from_update(id, fields);
                cell.touch(at);
                self.tool_calls.push(cell);
            }
            None => {}
        }
    }

    /// Show a permission prompt, with a notification about it.
    fn handle_permission(&mut self, request: PermissionAsk) -> Vec<AppCommand> {
        let subject = self.permission_subject(&request);
        if self.turn.as_ref().is_some_and(|turn| turn.cancelling) {
            // The protocol requires every pending request to resolve as cancelled.
            return vec![AppCommand::AnswerPermission {
                id: request.id,
                response: RequestPermissionResponse::new(RequestPermissionOutcome::Cancelled),
            }];
        }
        self.queue_permission(request, subject, None)
            .map(AppCommand::Notify)
            .into_iter()
            .collect()
    }

    /// What a permission request asks about, from the tool call it names in this chat.
    fn permission_subject(&mut self, request: &PermissionAsk) -> Subject {
        let call = &request.request.tool_call;
        self.apply_tool_call_update(call.tool_call_id.clone(), &call.fields);
        self.tool_calls
            .iter()
            .find(|live| live.id == call.tool_call_id)
            .map_or_else(
                || Subject::about("this tool call"),
                |live| live.permission_subject(&self.cwd),
            )
    }

    /// Show a permission prompt, naming the subagent that asks when one does; returns what a
    /// notification about it should say.
    fn queue_permission(
        &mut self,
        request: PermissionAsk,
        mut subject: Subject,
        from: Option<&str>,
    ) -> Option<String> {
        if let Some(from) = from {
            subject.question = format!("{from}: {}", subject.question);
        }
        let notice = match subject.detail.first() {
            Some(detail) => format!("Approval requested: {detail}"),
            None => subject.question.clone(),
        };
        let view = PermissionView::new(subject, request.request.options.clone());
        self.permissions.push_back(PendingPermission {
            request,
            view,
            notice: notice.clone(),
        });
        Some(notice)
    }

    /// Show an elicitation, with a notification about it.
    fn handle_elicitation(&mut self, request: ElicitationAsk) -> Vec<AppCommand> {
        // A session-scoped request for a thread not shown here is for a client showing it.
        let scope = match &request.request.mode {
            ElicitationMode::Form(form) => Some(&form.scope),
            ElicitationMode::Url(url) => Some(&url.scope),
            _ => None,
        };
        if let Some(ElicitationScope::Session(scope)) = scope
            && !self.is_active(&scope.session_id)
        {
            return Vec::new();
        }
        match ElicitationView::new(&request.request, &self.agent_name) {
            Some(view) => {
                let notice = format!("{} asks: {}", self.agent_name, request.request.message);
                self.elicitations
                    .push_back(PendingElicitation { request, view });
                vec![AppCommand::Notify(notice)]
            }
            // One this client can't show is dismissed, rather than left to block the turn.
            None => vec![AppCommand::AnswerElicitation {
                id: request.id,
                response: CreateElicitationResponse::new(ElicitationAction::Cancel),
            }],
        }
    }

    fn end_turn(&mut self, result: Result<PromptResponse, Error>) -> Vec<AppCommand> {
        self.finish_live_cells();
        // An agent must resolve its permission requests before ending the turn; the Host
        // cancels any left over.
        self.drop_pending_requests();
        let turn = self.turn.take();
        let was_cancelling = turn.as_ref().is_some_and(|turn| turn.cancelling);
        let failed = result.is_err();
        let notice = match &result {
            Ok(response) if response.stop_reason == StopReason::Cancelled => None,
            Ok(response) if response.stop_reason == StopReason::EndTurn => Some(
                self.last_reply
                    .as_deref()
                    .map_or_else(|| "Turn complete".to_owned(), str::to_owned),
            ),
            Ok(_) => Some("The turn stopped early".to_owned()),
            Err(error) if is_interrupted(error) => Some(INTERRUPTED.to_owned()),
            Err(error) => Some(format!("Turn failed: {error}")),
        };
        // A cancelled turn has nothing to show for it.
        self.ended = notice.clone().map(|notice| {
            if failed {
                Ended::Failed(notice)
            } else {
                Ended::Done(notice)
            }
        });
        match result {
            Ok(response) => {
                if response.stop_reason == StopReason::EndTurn
                    && let Some(turn) = &turn
                {
                    self.push_cell(TranscriptCell::turn_summary(
                        turn.started.elapsed(),
                        clock_label(),
                    ));
                }
                let note = match response.stop_reason {
                    StopReason::EndTurn => None,
                    StopReason::Cancelled => Some("Turn cancelled"),
                    StopReason::MaxTokens => Some("Stopped: the agent reached its token limit"),
                    StopReason::MaxTurnRequests => {
                        Some("Stopped: the turn made too many model requests")
                    }
                    StopReason::Refusal => Some("The agent refused to continue"),
                    _ => Some("Stopped for an unrecognized reason"),
                };
                if let Some(note) = note {
                    self.push_cell(TranscriptCell::info(note));
                }
            }
            Err(error) if is_interrupted(&error) => {
                self.push_cell(TranscriptCell::info(INTERRUPTED));
            }
            Err(error) => self.push_error(&format!("Turn failed: {error}")),
        }
        if was_cancelling {
            return Vec::new();
        }
        if self.host_queue {
            // The Host starts the next queued message, so nothing needs the user yet; unless the
            // turn failed, when the queue waits.
            let next = self.queued.iter().any(|queued| queued.id.is_some()) && !failed;
            return if next {
                Vec::new()
            } else {
                notice.map(AppCommand::Notify).into_iter().collect()
            };
        }
        // A queued message goes straight on, so nothing needs the user yet.
        match self.queued.pop_front() {
            Some(queued) => self.start_prompt(queued.text),
            None => notice.map(AppCommand::Notify).into_iter().collect(),
        }
    }

    pub fn handle_paste(&mut self, text: &str) -> Vec<AppCommand> {
        self.ended = None;
        if self
            .viewed_mut()
            .is_some_and(|(view, live)| view.find_paste(text, &live))
        {
            return Vec::new();
        }
        if let Some(pending) = self.elicitations.front_mut() {
            pending.view.handle_paste(text);
            return Vec::new();
        }
        if self.permissions.is_empty() && self.settings.is_none() && self.thread_picker.is_none() {
            // A dragged-in image file pastes as its path; attach it instead, as Codex does.
            if !self.composer.is_shell()
                && let Some(path) = clipboard::pasted_image_path(text, &self.cwd)
            {
                return self.attach_image(path);
            }
            self.composer.insert_str(text);
            self.sync_popup();
        }
        Vec::new()
    }

    /// Attach an image to the draft, shown there as `[image N]` as Codex shows them, and
    /// above the composer once its thumbnail is made.
    pub fn attach_image(&mut self, path: PathBuf) -> Vec<AppCommand> {
        let slot = self.new_slot();
        let id = slot.id();
        self.images.push(PastedImage {
            path: path.clone(),
            slot,
        });
        let number = self.images.len();
        let space = self
            .composer
            .char_before_cursor()
            .is_some_and(|ch| !ch.is_whitespace());
        let lead = if space { " " } else { "" };
        self.composer
            .insert_str(&format!("{lead}[image {number}] "));
        self.sync_popup();
        if self.thumbnails {
            vec![AppCommand::LoadThumbnail { id, path }]
        } else {
            Vec::new()
        }
    }

    /// Image `id`'s thumbnail, made, or `None` if it couldn't be.
    pub fn thumbnail_loaded(&mut self, id: u32, thumbnail: Option<Thumbnail>) {
        if let Some(slot) = self
            .images
            .iter()
            .map(|image| &image.slot)
            .chain(&self.transcript_images)
            // A thread left for another comes back if opening that one fails.
            .chain(self.stashed.iter().flat_map(|stashed| &stashed.images))
            .find(|slot| slot.id() == id)
        {
            slot.finish(thumbnail);
        }
    }

    fn new_slot(&mut self) -> Arc<Slot> {
        self.image_count += 1;
        Slot::new(graphics::image_id(self.image_count))
    }

    /// Whether messages' images show in the transcript: fullscreen, where the terminal draws
    /// images. Inline mode's scrollback would outlive them.
    fn shows_transcript_images(&self) -> bool {
        self.thumbnails && self.transcript.is_some()
    }

    /// Show `slot` in the transcript, letting go of the oldest image past the limit.
    fn show_in_transcript(&mut self, slot: &Arc<Slot>) {
        if self
            .transcript_images
            .iter()
            .any(|shown| shown.id() == slot.id())
        {
            return;
        }
        self.transcript_images.push(Arc::clone(slot));
        if self.transcript_images.len() > MAX_TRANSCRIPT_IMAGES {
            self.transcript_images.remove(0).release();
        }
    }

    /// The slot for an image a message carries: this client's pasted image it was read from,
    /// or a new one, whose thumbnail the app makes from the message's data.
    fn message_image(&mut self, image: &ImageContent) -> Arc<Slot> {
        let pasted = image.uri.as_deref().and_then(|uri| {
            self.images.iter().find(|pasted| {
                url::Url::from_file_path(&pasted.path).is_ok_and(|url| url.as_str() == uri)
            })
        });
        let slot = match pasted {
            Some(pasted) => Arc::clone(&pasted.slot),
            None => {
                let slot = self.new_slot();
                self.decodes.push(AppCommand::DecodeThumbnail {
                    id: slot.id(),
                    data: image.data.clone(),
                });
                slot
            }
        };
        self.show_in_transcript(&slot);
        slot
    }

    /// The pasted images `text` refers to.
    fn referenced_images(&self, text: &str) -> Vec<(usize, &Arc<Slot>)> {
        self.images
            .iter()
            .enumerate()
            .map(|(index, image)| (index + 1, &image.slot))
            .filter(|(number, _)| text.contains(&format!("[image {number}]")))
            .collect()
    }

    /// The images a prompt's text still refers to, with their labels.
    pub fn prompt_images(&self, text: &str) -> Vec<(String, PathBuf)> {
        self.images
            .iter()
            .enumerate()
            .map(|(index, image)| (format!("image {}", index + 1), &image.path))
            .filter(|(label, _)| text.contains(&format!("[{label}]")))
            .map(|(label, path)| (label, path.clone()))
            .collect()
    }

    /// The strip of thumbnails above the composer at `width`: the draft's images that have
    /// one, if the terminal draws images.
    fn thumbnail_strip(&self, width: u16) -> Option<Strip> {
        if !self.thumbnails {
            return None;
        }
        let images: Vec<StripImage> = self
            .referenced_images(self.composer.text())
            .into_iter()
            .filter_map(|(number, slot)| {
                Some(StripImage {
                    id: slot.id(),
                    thumbnail: slot.thumbnail()?,
                    label: Some(format!("[image {number}]")),
                })
            })
            .collect();
        let strip = Strip::new(images, width, thumbnails::cell_aspect());
        (!strip.is_empty()).then_some(strip)
    }

    /// The images the terminal should hold for the screen at `width`: the thumbnails above
    /// the composer, which stay while a prompt or picker covers it, and the transcript's.
    pub fn terminal_images(&self, width: u16) -> Vec<Placement> {
        let mut images = self
            .thumbnail_strip(width)
            .map(|strip| strip.placements())
            .unwrap_or_default();
        if self.shows_transcript_images() {
            for placement in self
                .transcript_images
                .iter()
                .filter_map(|slot| slot.placement())
            {
                if !images.iter().any(|image| image.id == placement.id) {
                    images.push(placement);
                }
            }
        }
        images
    }

    /// Thumbnails for the app to make, of images messages carry.
    fn take_decodes(&mut self) -> Vec<AppCommand> {
        std::mem::take(&mut self.decodes)
    }

    /// Show a note from outside the conversation.
    pub fn report_info(&mut self, message: &str) {
        self.push_cell(TranscriptCell::info(message));
    }

    pub fn handle_key(&mut self, key: KeyEvent) -> Vec<AppCommand> {
        self.ended = None;
        let ctrl = key.modifiers.contains(KeyModifiers::CONTROL);
        let alt = key.modifiers.contains(KeyModifiers::ALT);
        // Find's query takes every key while it's typed, Ctrl+C included, as in Codex.
        if self.find_key(key) {
            return Vec::new();
        }
        if ctrl && key.code == KeyCode::Char('c') {
            return self.interrupt();
        }
        self.quit_armed_until = None;
        if ctrl
            && key.code == KeyCode::Char('d')
            && self.composer.is_empty()
            && (self.turn.is_none() || self.detachable)
        {
            return vec![AppCommand::Quit];
        }
        if self.pager_open {
            self.handle_pager_key(key);
            return Vec::new();
        }
        if let Some(commands) = self.handle_subagent_key(key) {
            return commands;
        }
        if key.code == KeyCode::F(3) && self.watching.is_some() {
            if let Some(view) = &mut self.shown_mut().transcript {
                view.begin_find();
            }
            return Vec::new();
        }
        if ctrl && key.code == KeyCode::Char('t') && self.watching.is_some() {
            if let Some(view) = &mut self.shown_mut().transcript {
                let detailed = view.is_detailed();
                view.set_detailed(!detailed);
            }
            return Vec::new();
        }
        // In the Rex composer pane the transcript, and Find in it, are the details'.
        if self.part == ThreadPart::Composer
            && ((ctrl && key.code == KeyCode::Char('t')) || key.code == KeyCode::F(3))
        {
            return vec![AppCommand::ShowDetail];
        }
        if key.code == KeyCode::F(3) {
            match &mut self.transcript {
                Some(view) => view.begin_find(),
                // Inline, Find searches in the pager.
                None => {
                    if let Some(pager) = &mut self.pager {
                        self.pager_open = true;
                        pager.follow();
                        pager.begin_find();
                    }
                }
            }
            return Vec::new();
        }
        if ctrl && key.code == KeyCode::Char('t') {
            match &mut self.transcript {
                Some(view) => {
                    let detailed = view.is_detailed();
                    view.set_detailed(!detailed);
                }
                None => {
                    self.pager_open = true;
                    if let Some(pager) = &mut self.pager {
                        pager.follow();
                    }
                }
            }
            return Vec::new();
        }
        if let Some(commands) = self.handle_scroll_key(key) {
            return commands;
        }

        if let Some(pending) = self.permissions.front_mut() {
            return match pending.view.handle_key(key) {
                Some(Decision::Select(option_id)) => match self.permissions.pop_front() {
                    Some(pending) => vec![AppCommand::AnswerPermission {
                        id: pending.request.id,
                        response: RequestPermissionResponse::new(
                            RequestPermissionOutcome::Selected(SelectedPermissionOutcome::new(
                                option_id,
                            )),
                        ),
                    }],
                    None => Vec::new(),
                },
                Some(Decision::CancelTurn) => self.cancel_turn(),
                None => Vec::new(),
            };
        }

        if let Some(pending) = self.elicitations.front_mut() {
            let Some(outcome) = pending.view.handle_key(key) else {
                return Vec::new();
            };
            let Some(pending) = self.elicitations.pop_front() else {
                return Vec::new();
            };
            let answer = |action| AppCommand::AnswerElicitation {
                id: pending.request.id.clone(),
                response: CreateElicitationResponse::new(action),
            };
            return match outcome {
                ElicitationOutcome::Accept(content) => vec![answer(ElicitationAction::Accept(
                    ElicitationAcceptAction::new().content(content),
                ))],
                ElicitationOutcome::OpenUrl(url) => {
                    if let ElicitationView::Url(view) = &pending.view {
                        self.accepted_urls.insert(view.elicitation_id.clone());
                    }
                    vec![
                        answer(ElicitationAction::Accept(ElicitationAcceptAction::new())),
                        AppCommand::OpenUrl(url),
                    ]
                }
                ElicitationOutcome::Decline => vec![answer(ElicitationAction::Decline)],
                ElicitationOutcome::Cancel => vec![answer(ElicitationAction::Cancel)],
            };
        }

        if let Some(mut panel) = self.thread_panel.take() {
            let action = panel.handle_key(key, &self.panel_view());
            if action != Some(PanelAction::Close) {
                self.thread_panel = Some(panel);
            }
            return action
                .map(|action| self.panel_command(action))
                .unwrap_or_default();
        }

        // Alt+1 to Alt+9 show the panel's terminal of that number, in Rex.
        if alt
            && self.in_rex
            && let KeyCode::Char(digit @ '1'..='9') = key.code
            && let Some(terminal) = self
                .panel_view()
                .ordered()
                .get(digit as usize - '1' as usize)
        {
            return vec![AppCommand::ShowTerminal {
                id: terminal.id.clone(),
                label: thread_panel::name(terminal),
            }];
        }

        if let Some(mut picker) = self.subagent_picker.take() {
            let entries = self.picker_entries();
            match picker.handle_key(key, &entries) {
                Some(subagents::PickerAction::Watch(id)) => self.watch(id),
                Some(subagents::PickerAction::Close) => {}
                None => self.subagent_picker = Some(picker),
            }
            return Vec::new();
        }

        if let Some(picker) = &mut self.thread_picker {
            let Some(action) = picker.handle_key(key) else {
                return Vec::new();
            };
            return match action {
                PickerAction::Open(thread) => vec![AppCommand::OpenThread {
                    target: ThreadTarget::Existing(thread.info.session_id),
                    title: thread.info.title,
                    cwd: Some(thread.info.cwd),
                }],
                PickerAction::New => vec![AppCommand::OpenThread {
                    target: ThreadTarget::New,
                    title: None,
                    cwd: None,
                }],
                PickerAction::Close => {
                    self.thread_picker = None;
                    Vec::new()
                }
                PickerAction::Delete(thread_id) => vec![AppCommand::DeleteThread(thread_id)],
                PickerAction::List {
                    all_directories,
                    cursor,
                } => {
                    vec![AppCommand::ListThreads {
                        all_directories,
                        cursor,
                    }]
                }
            };
        }

        if ctrl && key.code == KeyCode::Char('r') {
            if self.turn.is_some() {
                self.push_cell(TranscriptCell::info(
                    "Finish or cancel the current turn before switching threads",
                ));
                return Vec::new();
            }
            if !self.abilities.list {
                self.push_cell(TranscriptCell::info("This agent can't list its threads"));
                return Vec::new();
            }
            return self.open_thread_picker(false);
        }

        if let Some(picker) = &mut self.settings {
            return match picker.handle_key(key, &self.config_options, self.modes.as_ref()) {
                PickerOutcome::Open => Vec::new(),
                PickerOutcome::Close => {
                    self.settings = None;
                    Vec::new()
                }
                // The picker stays open, showing the change once the agent confirms it.
                PickerOutcome::Apply(change) => vec![AppCommand::ChangeSetting(change)],
            };
        }
        if ctrl && key.code == KeyCode::Char('o') {
            if self.disconnected.is_none() {
                self.settings = Some(SettingsPicker::new());
            }
            return Vec::new();
        }
        if key.code == KeyCode::BackTab {
            return settings::next_mode(&self.config_options, self.modes.as_ref())
                .filter(|_| self.disconnected.is_none())
                .map(AppCommand::ChangeSetting)
                .into_iter()
                .collect();
        }
        if self.shortcuts_open {
            self.shortcuts_open = false;
            if matches!(key.code, KeyCode::Char('?') | KeyCode::Esc) {
                return Vec::new();
            }
        } else if key.code == KeyCode::Char('?')
            && key.modifiers.difference(KeyModifiers::SHIFT).is_empty()
            && self.composer.is_empty()
            && !self.composer.is_vim()
        {
            self.shortcuts_open = true;
            return Vec::new();
        }
        if ctrl && key.code == KeyCode::Char('v') {
            return vec![AppCommand::PasteImage];
        }
        if ctrl && key.code == KeyCode::Char('g') {
            if self.vim {
                self.composer.toggle_vim();
                self.sync_popup();
            }
            return Vec::new();
        }
        if self.handle_file_popup_key(key) {
            return Vec::new();
        }
        if let Some(commands) = self.handle_popup_key(key) {
            return commands;
        }
        if key.code == KeyCode::Esc && self.composer.is_shell() && self.composer.is_empty() {
            self.composer.leave_shell();
            return Vec::new();
        }
        // Watching a subagent, Esc goes back to this thread, after popups have had it and
        // unless a Vim draft is being edited.
        if key.code == KeyCode::Esc
            && self.watching.is_some()
            && self
                .composer
                .vim()
                .is_none_or(|vim| vim.mode() == crate::vim::Mode::Normal)
        {
            self.watch(None);
            return Vec::new();
        }
        // In the Vim composer, Esc only ever changes mode; Ctrl+C interrupts.
        if key.code == KeyCode::Esc && !self.composer.is_vim() {
            return self.cancel_turn();
        }
        // During a turn, Tab queues the draft for after it rather than steering it, as in
        // Codex. The Vim composer and shell mode keep Tab for themselves.
        if key.code == KeyCode::Tab
            && key.modifiers.is_empty()
            && self.turn.is_some()
            && !self.composer.is_empty()
            && !self.composer.is_vim()
            && !self.composer.is_shell()
        {
            let action = self.composer.submit_draft();
            self.sync_popup();
            return self.submit(action, false);
        }
        let action = self.composer.handle_key(key);
        self.sync_popup();
        self.submit(action, true)
    }

    /// Keys for subagents, once there are any: Alt+Left and Alt+Right watch the previous and
    /// next agent, as in Codex (Alt+B and Alt+F too, on an empty draft, for terminals that
    /// send those for Option+arrows).
    fn handle_subagent_key(&mut self, key: KeyEvent) -> Option<Vec<AppCommand>> {
        if self.subagents.is_empty() {
            return None;
        }
        let alt = key.modifiers.contains(KeyModifiers::ALT);
        let empty = self.composer.is_empty();
        match key.code {
            KeyCode::Left if alt => self.cycle_agents(false),
            KeyCode::Right if alt => self.cycle_agents(true),
            KeyCode::Char('b') if alt && empty => self.cycle_agents(false),
            KeyCode::Char('f') if alt && empty => self.cycle_agents(true),
            _ => return None,
        }
        Some(Vec::new())
    }

    /// What the thread's status panel shows.
    fn panel_view(&self) -> PanelView<'_> {
        PanelView {
            mcp_servers: self.mcp_servers.as_deref(),
            agent_lists_servers: self
                .commands
                .iter()
                .any(|command| command.name == thread_panel::AGENT_MCP_COMMAND),
            terminals: self.worktree_terminals.as_deref(),
            shown: &self.shown_terminals,
            in_rex: self.in_rex,
            thread: self.active_thread.as_ref(),
        }
    }

    /// What the app does for something asked of the thread panel.
    fn panel_command(&self, action: PanelAction) -> Vec<AppCommand> {
        let name = |id: &str| {
            self.worktree_terminals
                .iter()
                .flatten()
                .find(|terminal| terminal.id == id)
                .map_or_else(|| "shell".to_owned(), thread_panel::name)
        };
        let command = match action {
            PanelAction::Close => return Vec::new(),
            PanelAction::Show(id) => AppCommand::ShowTerminal {
                label: name(&id),
                id,
            },
            PanelAction::Hide(id) => AppCommand::HideTerminal(id),
            PanelAction::New => AppCommand::NewTerminal,
            PanelAction::Rename { id, label } => AppCommand::RenameTerminal { id, label },
            PanelAction::End(id) => AppCommand::EndTerminal(id),
            PanelAction::Read(id) => AppCommand::ReadTerminal(id),
            PanelAction::Write { id, text } => AppCommand::WriteTerminal { id, text },
        };
        vec![command]
    }

    fn open_subagent_picker(&mut self) {
        let entries = self.picker_entries();
        self.subagent_picker = Some(subagents::Picker::new(&entries, self.watching.as_ref()));
    }

    /// Fullscreen transcript navigation. It comes before prompts and pickers so the transcript
    /// can be read while one is open: PageUp/PageDown, Ctrl+Home/End (or Alt+< and Alt+>),
    /// and Esc back to the newest output while reading.
    fn handle_scroll_key(&mut self, key: KeyEvent) -> Option<Vec<AppCommand>> {
        // Esc belongs to the Vim composer, which uses it to change modes.
        let vim = self.composer.is_vim() && !self.has_overlay();
        let view = self.shown_mut().transcript.as_mut()?;
        let ctrl = key.modifiers.contains(KeyModifiers::CONTROL);
        let alt = key.modifiers.contains(KeyModifiers::ALT);
        let shift = key.modifiers.contains(KeyModifiers::SHIFT);
        match key.code {
            KeyCode::PageUp => view.scroll_pages(-1),
            KeyCode::PageDown => view.scroll_pages(1),
            KeyCode::Home if ctrl => view.scroll_to_start(),
            KeyCode::End if ctrl => view.follow(),
            KeyCode::Char('<') if alt => view.scroll_to_start(),
            KeyCode::Char('>') if alt => view.follow(),
            KeyCode::Char(',') if alt && shift => view.scroll_to_start(),
            KeyCode::Char('.') if alt && shift => view.follow(),
            KeyCode::Esc if view.reading() != Reading::Latest && !vim => view.follow(),
            _ => return None,
        }
        Some(Vec::new())
    }

    /// Find's keys in whichever transcript is showing; returns whether the key was Find's.
    fn find_key(&mut self, key: KeyEvent) -> bool {
        self.viewed_mut()
            .is_some_and(|(view, live)| view.find_key(key, &live))
    }

    /// The Find status of whichever transcript is showing, while Find is open.
    fn find_status(&self) -> Option<FindStatus<'_>> {
        self.viewed().and_then(TranscriptView::find_status)
    }

    /// The transcript being looked at, with the live rows drawn under it: a watched
    /// subagent's, the inline pager, or this thread's.
    fn viewed_mut(&mut self) -> Option<(&mut TranscriptView, Vec<DisplayLine>)> {
        let width = self.content_width();
        if self.watching.is_some() {
            let chat = self.shown_mut();
            let live = chat.live_lines(width);
            return chat.transcript.as_mut().map(|view| (view, live));
        }
        let live = self.live_lines(width);
        let view = if self.pager_open {
            self.pager.as_mut()
        } else {
            self.transcript.as_mut()
        };
        view.map(|view| (view, live))
    }

    fn viewed(&self) -> Option<&TranscriptView> {
        if self.watching.is_some() {
            return self.shown().transcript.as_ref();
        }
        if self.pager_open {
            self.pager.as_ref()
        } else {
            self.transcript.as_ref()
        }
    }

    /// The inline pager's keys: scrolling, Find (`/`, then `n` and `N` between matches, as
    /// in less), and closing on Esc, q or Ctrl+T.
    fn handle_pager_key(&mut self, key: KeyEvent) {
        let live = self.live_lines(self.content_width());
        let Some(pager) = &mut self.pager else {
            self.pager_open = false;
            return;
        };
        let ctrl = key.modifiers.contains(KeyModifiers::CONTROL);
        let finding = pager.find_status().is_some();
        match key.code {
            KeyCode::Char('/') | KeyCode::F(3) => pager.begin_find(),
            KeyCode::Char('n') if finding => {
                pager.find_key(
                    KeyEvent::new(KeyCode::Char('p'), KeyModifiers::CONTROL),
                    &live,
                );
            }
            KeyCode::Char('N') if finding => {
                pager.find_key(
                    KeyEvent::new(KeyCode::Char('n'), KeyModifiers::CONTROL),
                    &live,
                );
            }
            KeyCode::Esc | KeyCode::Char('q') => self.pager_open = false,
            KeyCode::Char('t') if ctrl => self.pager_open = false,
            KeyCode::Up | KeyCode::Char('k') => pager.scroll_rows(-1),
            KeyCode::Down | KeyCode::Char('j') => pager.scroll_rows(1),
            KeyCode::PageUp | KeyCode::Char('b') => pager.scroll_pages(-1),
            KeyCode::PageDown | KeyCode::Char(' ') => pager.scroll_pages(1),
            KeyCode::Home | KeyCode::Char('g') => pager.scroll_to_start(),
            KeyCode::End | KeyCode::Char('G') => pager.follow(),
            _ => {}
        }
    }

    /// Wheel scrolling, drag selection and clicks in the fullscreen transcript (or the inline
    /// pager); a finished selection is copied, and a click on a run of work opens or closes it.
    pub fn handle_mouse(&mut self, event: MouseEvent) -> Vec<AppCommand> {
        let Some((view, live)) = self.viewed_mut() else {
            return Vec::new();
        };
        match view.handle_mouse(event, &live) {
            Some(MouseOutcome::Copy(text)) if !text.is_empty() => {
                let count = text.chars().count();
                let noun = if count == 1 {
                    "character"
                } else {
                    "characters"
                };
                let note = format!("Copied {count} {noun}");
                self.copied = Some((note, Instant::now() + COPIED_NOTE));
                vec![AppCommand::Copy(text)]
            }
            Some(MouseOutcome::LiveClick(row)) if !self.pager_open => {
                let width = self.content_width();
                self.shown_mut().click_live(row, live.len(), width);
                Vec::new()
            }
            _ => Vec::new(),
        }
    }

    /// A click on row `row` of the `drawn` live rows of this chat's fullscreen transcript: on the
    /// latest run's row or a tool call's card, that opens or closes, staying in place.
    fn click_live(&mut self, row: usize, drawn: usize, width: usize) {
        let Some(top) = self.transcript.as_ref().map(|view| view.top_row(drawn)) else {
            return;
        };
        let detail = self
            .transcript
            .as_ref()
            .is_some_and(TranscriptView::is_detailed);
        let target = self
            .live(width)
            .targets
            .into_iter()
            .find_map(|(at, target)| (at == row).then_some(target));
        match target {
            Some(Toggle::Run) => self.run.open = !self.run.open,
            Some(Toggle::Entry(index)) => {
                if let Some(entry) = self.run.entries_mut().get_mut(index) {
                    entry.toggle_at(0, width, detail);
                }
            }
            Some(Toggle::Calls(ids)) => {
                if ids.iter().any(|id| self.open_calls.contains(id)) {
                    for id in &ids {
                        self.open_calls.remove(id);
                    }
                } else {
                    self.open_calls.extend(ids.into_iter().take(1));
                }
            }
            None => return,
        }
        let live = self.live_lines(width).len();
        if let Some(view) = &mut self.transcript {
            view.keep_top(top, live);
        }
    }

    /// The `@` mention being typed: where it starts in the draft and what follows the `@`.
    fn mention_query(&self) -> Option<(usize, String)> {
        if self.composer.is_shell() || self.has_overlay() || !self.composer.completes() {
            return None;
        }
        let (start, word) = self.composer.word_before_cursor();
        let query = word.strip_prefix('@')?;
        let query = query.strip_prefix('"').unwrap_or(query);
        (!self.file_popup.is_dismissed(start, query)).then(|| (start, query.to_owned()))
    }

    /// The file picker's matches while an `@` mention is being typed: `Some(None)` while the
    /// files are still being indexed.
    fn file_matches(&self) -> Option<Option<Vec<String>>> {
        let (_, query) = self.mention_query()?;
        self.files.ensure();
        Some(self.files.search(&query, file_popup::VISIBLE_ROWS))
    }

    /// Keys the file picker claims while open: selection, completion, and dismissal.
    fn handle_file_popup_key(&mut self, key: KeyEvent) -> bool {
        let Some((start, query)) = self.mention_query() else {
            return false;
        };
        let matches = self.files.search(&query, file_popup::VISIBLE_ROWS);
        let count = matches.as_ref().map_or(0, Vec::len);
        let plain = key.modifiers.difference(KeyModifiers::SHIFT).is_empty();
        match key.code {
            KeyCode::Up => self.file_popup.move_selection(-1, count),
            KeyCode::Down => self.file_popup.move_selection(1, count),
            KeyCode::Esc => self.file_popup.dismiss(start, &query),
            KeyCode::Tab | KeyCode::Enter if plain && count > 0 => {
                let chosen = matches
                    .as_ref()
                    .and_then(|matches| matches.get(self.file_popup.selected()));
                if let Some(path) = chosen {
                    self.composer
                        .replace_before_cursor(start, &file_popup::mention_for(path));
                }
            }
            _ => return false,
        }
        true
    }

    /// Keys the command popup claims while open: selection, completion, and dismissal.
    fn handle_popup_key(&mut self, key: KeyEvent) -> Option<Vec<AppCommand>> {
        let text = self.composer.text().to_owned();
        let matches: Vec<AvailableCommand> = self
            .popup
            .matches(&text, &self.commands)
            .into_iter()
            .cloned()
            .collect();
        if matches.is_empty() {
            return None;
        }
        let refs: Vec<&AvailableCommand> = matches.iter().collect();
        let plain = key.modifiers.difference(KeyModifiers::SHIFT).is_empty();
        let action = match key.code {
            KeyCode::Up => {
                self.popup.move_selection(-1, refs.len());
                return Some(Vec::new());
            }
            KeyCode::Down => {
                self.popup.move_selection(1, refs.len());
                return Some(Vec::new());
            }
            KeyCode::Esc => {
                self.popup.dismiss(&text);
                return Some(Vec::new());
            }
            KeyCode::Tab => self.popup.accept(&refs, false),
            KeyCode::Enter if plain && key.modifiers.is_empty() => self.popup.accept(&refs, true),
            _ => return None,
        };
        match action {
            Some(PopupAction::Complete(command)) => {
                self.composer.clear();
                self.composer.insert_str(&format!("/{} ", command.name));
                self.sync_popup();
                Some(Vec::new())
            }
            Some(PopupAction::Submit(command)) => {
                self.composer.clear();
                self.composer.insert_str(&format!("/{}", command.name));
                let action = self.composer.submit_draft();
                self.sync_popup();
                Some(self.submit(action, true))
            }
            _ => None,
        }
    }

    fn sync_popup(&mut self) {
        if let Some((_, query)) = self.mention_query() {
            self.file_popup.sync(&query);
        }
        let text = self.composer.text().to_owned();
        let count = self.popup.matches(&text, &self.commands).len();
        self.popup.sync(&text, count);
    }

    /// Send what the composer gave: during a turn, steering it when `steer` allows and it
    /// can be steered, otherwise queued for after it.
    fn submit(&mut self, action: ComposerAction, steer: bool) -> Vec<AppCommand> {
        if let ComposerAction::Submit(text) = &action {
            if text.trim() == format!("/{}", subagents::COMMAND) && !self.subagents.is_empty() {
                self.open_subagent_picker();
                return Vec::new();
            }
            if text.trim() == format!("/{}", thread_panel::COMMAND) {
                self.thread_panel = Some(ThreadPanel::default());
                return Vec::new();
            }
            // Restart the TUI alone; the daemon keeps the thread, even mid-turn. After the
            // daemon restarted, this reconnects.
            if text.trim() == format!("/{RELOAD_COMMAND}") {
                if self.turn.is_some() && !self.detachable {
                    self.push_cell(TranscriptCell::info(
                        "The agent runs inside this weave (--no-daemon), so reloading now would \
                         stop its turn; reload once it ends",
                    ));
                    return Vec::new();
                }
                return vec![AppCommand::Reload];
            }
            if [EXIT_COMMAND, QUIT_COMMAND]
                .iter()
                .any(|command| text.trim() == format!("/{command}"))
            {
                if self.turn.is_some() && !self.detachable {
                    self.push_cell(TranscriptCell::info(
                        "The agent runs inside this weave (--no-daemon), so quitting now would \
                         stop its turn; quit once it ends",
                    ));
                    return Vec::new();
                }
                // A turn still running carries on in the weave Host, which closes the thread
                // once it ends.
                return vec![AppCommand::Exit];
            }
            if self.updatable
                && let Some(argument) = text
                    .trim()
                    .strip_prefix('/')
                    .and_then(|rest| rest.strip_prefix(updates::COMMAND))
                    .filter(|rest| rest.is_empty() || rest.starts_with(' '))
            {
                return self.slash_update(argument.trim());
            }
            if let Some(successor) = self
                .successor
                .clone()
                .filter(|_| text.trim() == format!("/{FOLLOW_COMMAND}"))
            {
                return vec![AppCommand::OpenThread {
                    target: ThreadTarget::Existing(successor),
                    title: None,
                    cwd: None,
                }];
            }
            if self.host_queue && text.trim() == format!("/{QUEUE_COMMAND}") {
                if self.queue_paused && !self.queued.is_empty() {
                    return vec![AppCommand::ResumeQueue];
                }
                self.push_cell(TranscriptCell::info("The queue isn't paused"));
                return Vec::new();
            }
            if self.renamable
                && let Some(title) = text
                    .trim()
                    .strip_prefix('/')
                    .and_then(|rest| rest.strip_prefix(RENAME_COMMAND))
                    .filter(|rest| rest.is_empty() || rest.starts_with(' '))
            {
                return self.slash_rename(title.trim());
            }
            // A new thread here, as the picker's `n` opens; a turn still running in the one
            // left carries on in the weave Host.
            if text.trim() == format!("/{NEW_COMMAND}") && self.disconnected.is_none() {
                return vec![AppCommand::OpenThread {
                    target: ThreadTarget::New,
                    title: None,
                    cwd: None,
                }];
            }
            // A message goes to this thread, so it is what to watch.
            self.watching = None;
        }
        match action {
            ComposerAction::Submit(text)
                if self.disconnected.is_some() || self.active_thread.is_none() =>
            {
                self.composer.insert_str(&text);
                Vec::new()
            }
            ComposerAction::Submit(text) if self.turn.is_some() || self.opening => {
                if steer && self.can_steer(&text) {
                    return vec![AppCommand::Steer(text)];
                }
                // The Host holds the queue, once the thread is open there.
                if self.host_queue && !self.opening {
                    return vec![AppCommand::Enqueue(text)];
                }
                self.queued.push_back(Queued::local(text));
                Vec::new()
            }
            ComposerAction::Submit(text) => self.start_prompt(text),
            ComposerAction::Shell(command) => self.start_shell(command),
            ComposerAction::None => Vec::new(),
        }
    }

    /// Whether `text`, sent now, would steer the running turn rather than wait for it. The
    /// agent's own commands are turns of their own, so they wait.
    fn can_steer(&self, text: &str) -> bool {
        let command = text
            .strip_prefix('/')
            .and_then(|rest| rest.split_whitespace().next())
            .is_some_and(|name| self.commands.iter().any(|command| command.name == name));
        self.steerable
            && !self.opening
            && self.turn.as_ref().is_some_and(|turn| !turn.cancelling)
            && !command
    }

    /// Ctrl-C: stop the turn if one runs, else clear the draft, else arm (then confirm) quitting.
    fn interrupt(&mut self) -> Vec<AppCommand> {
        // Watching a subagent at work that may be stopped, Ctrl+C stops it.
        if let Some(watched) = self.watched()
            && watched.is_running()
            && watched.cancel
        {
            return vec![AppCommand::CancelSubagent(watched.id.clone())];
        }
        if self.turn.is_some() {
            return self.cancel_turn();
        }
        // Then a shell command still running.
        if let Some(cell) = self
            .tool_calls
            .iter()
            .find(|cell| cell.is_user_shell() && !cell.is_finished())
        {
            return vec![AppCommand::KillShell(cell.id.to_string())];
        }
        if !self.composer.is_empty() {
            self.composer.clear();
            return Vec::new();
        }
        let now = Instant::now();
        if self.quit_armed_until.is_some_and(|until| now < until) {
            return vec![AppCommand::Exit];
        }
        self.quit_armed_until = Some(now + QUIT_WINDOW);
        Vec::new()
    }

    fn start_prompt(&mut self, text: String) -> Vec<AppCommand> {
        // Anything still live belongs to what came before, such as a replay the agent sent
        // after answering `session/load`; the new turn's output must not join it.
        self.finish_live_cells();
        // The draft's images show in the prompt sent, from the thumbnails already made.
        let images: Vec<Arc<Slot>> = if self.shows_transcript_images() {
            self.referenced_images(&text)
                .into_iter()
                .map(|(_, slot)| Arc::clone(slot))
                .collect()
        } else {
            Vec::new()
        };
        for image in &images {
            self.show_in_transcript(image);
        }
        let sent = Times::at(self.event_time());
        self.push_cell(TranscriptCell::user(&text, images).with_times(sent));
        self.resumable = true;
        self.last_reply = None;
        // Sending a message returns to the newest output, where its reply will appear.
        if let Some(view) = &mut self.transcript {
            view.end_find();
            view.follow();
        }
        let now = Instant::now();
        self.turn = Some(Turn {
            started: now,
            cancelling: false,
            label: "Working".to_owned(),
            label_since: now,
        });
        vec![AppCommand::Prompt(text)]
    }

    /// A turn this client didn't start is running: another client's (through the weave
    /// daemon), or one that was underway when this client attached. It ends like any other.
    fn turn_running_elsewhere(&mut self, elapsed: Duration) {
        if self.turn.is_some() {
            return;
        }
        let now = Instant::now();
        self.resumable = true;
        self.last_reply = None;
        self.turn = Some(Turn {
            started: now.checked_sub(elapsed).unwrap_or(now),
            cancelling: false,
            label: "Working".to_owned(),
            label_since: now,
        });
    }

    fn cancel_turn(&mut self) -> Vec<AppCommand> {
        let Some(turn) = &mut self.turn else {
            return Vec::new();
        };
        if turn.cancelling {
            return Vec::new();
        }
        turn.cancelling = true;
        // The Host cancels them with the turn.
        self.drop_pending_requests();
        // Like Codex, give queued follow-ups back for editing rather than sending them: this
        // client's own, which the Host takes out of its queue first. Other clients' wait in the
        // queue, which the Host pauses with the turn.
        let mut commands = vec![AppCommand::Cancel];
        if self.composer.is_empty() {
            let (mine, others): (VecDeque<Queued>, VecDeque<Queued>) =
                self.queued.drain(..).partition(|queued| queued.mine);
            self.queued = others;
            let kept: Vec<String> = mine
                .iter()
                .filter(|queued| queued.id.is_none())
                .map(|queued| queued.text.clone())
                .collect();
            if !kept.is_empty() {
                self.composer.insert_str(&kept.join("\n"));
            }
            let held: Vec<String> = mine.into_iter().filter_map(|queued| queued.id).collect();
            if !held.is_empty() {
                commands.push(AppCommand::Unqueue(held));
            }
        }
        commands
    }

    /// Stop showing every outstanding request. The Host resolves them: with the turn, or
    /// for another client to answer.
    fn drop_pending_requests(&mut self) {
        self.permissions.clear();
        self.elicitations.clear();
    }

    fn stream_content(&mut self, kind: StreamKind, chunk: &ContentChunk) {
        // A new kind, or a different message id where the agent provides them, starts a
        // new message; chunks without ids continue the current one.
        let new_message = self.stream.as_ref().is_some_and(|stream| {
            stream.kind() != kind
                || matches!((stream.message_id(), &chunk.message_id), (Some(current), Some(next)) if current != next)
        });
        if new_message {
            self.end_stream();
        }
        let image = match &chunk.content {
            ContentBlock::Image(image) if self.shows_transcript_images() => {
                Some(self.message_image(image))
            }
            _ => None,
        };
        let width = self.content_width();
        let message_id = chunk.message_id.clone();
        let at = self.event_time();
        let stream = self
            .stream
            .get_or_insert_with(|| MessageStream::new(kind, width, message_id));
        let first = !stream.has_committed();
        stream.push(&content_text(&chunk.content));
        stream.touch(at);
        if let Some(image) = image {
            stream.push_image(image);
        }
        if kind == StreamKind::Thought
            && let Some(heading) = thought_heading(stream.source())
            && let Some(turn) = &mut self.turn
            && turn.label != heading
        {
            turn.label = heading;
            turn.label_since = Instant::now();
        }
        // Fullscreen keeps the whole message live, reflowing with the screen, until it ends;
        // thoughts stay live in both modes and end as a preview.
        if let Some(view) = &mut self.transcript {
            view.note_activity();
            return;
        }
        if kind == StreamKind::Thought {
            return;
        }
        let lines = stream.take_complete();
        self.commit_stream_lines(kind, first, lines);
    }

    fn end_stream(&mut self) {
        let Some(stream) = self.stream.take() else {
            return;
        };
        if stream.kind() == StreamKind::Agent && !stream.source().trim().is_empty() {
            self.last_reply = Some(stream.source().to_owned());
        }
        if self.transcript.is_some() || stream.kind() == StreamKind::Thought {
            let kind = stream.kind();
            let times = stream.times();
            let (source, images) = stream.into_parts();
            if !source.trim().is_empty() {
                self.push_cell(TranscriptCell::message(kind, source, images).with_times(times));
            }
            return;
        }
        let first = !stream.has_committed();
        let (kind, source) = (stream.kind(), stream.source().to_owned());
        let lines = stream.finish();
        self.commit_stream_lines(kind, first, lines);
        // Scrollback got the lines as they streamed; the pager keeps the message whole.
        if let Some(pager) = &mut self.pager
            && !source.trim().is_empty()
        {
            pager.push(TranscriptCell::message(kind, source, Vec::new()));
        }
    }

    fn commit_stream_lines(&mut self, kind: StreamKind, first: bool, mut lines: Vec<DisplayLine>) {
        if lines.is_empty() {
            return;
        }
        // The Rex transcript pane marks where each of the person's prompts starts, for the
        // terminal's prompt jumps; a pane that reports program status mustn't, as a prompt mark
        // ends its `working` (WVE-261).
        if first
            && kind == StreamKind::User
            && self.part == ThreadPart::Transcript
            && let Some(row) = lines.first_mut()
        {
            row.prompt = true;
        }
        if first {
            self.commit_finished_tool_calls();
            self.flush_exploring();
            // What the agent says ends the run of work before it.
            self.end_run();
            self.push_rows(lines);
        } else if self.part.writes_scrollback() {
            self.pending_history.extend(lines);
        }
    }

    fn commit_finished_tool_calls(&mut self) {
        let (finished, running): (Vec<_>, Vec<_>) = std::mem::take(&mut self.tool_calls)
            .into_iter()
            .partition(ToolCallCell::is_finished);
        self.tool_calls = running;
        for cell in finished {
            self.commit_tool_call(cell);
        }
    }

    fn commit_tool_call(&mut self, cell: ToolCallCell) {
        self.committed_tool_calls.insert(cell.id.clone());
        if cell.is_exploration() {
            self.exploring.push(cell);
            return;
        }
        let terminals = self.terminals_of(std::slice::from_ref(&cell));
        let open = self.take_open(std::slice::from_ref(&cell));
        let cell = TranscriptCell::tool_call(cell, self.cwd.clone(), terminals);
        self.push_cell(self.folded(cell, open));
    }

    /// Whether any of `calls` was clicked open while live, forgetting it: once committed, the
    /// cell they make keeps it.
    fn take_open(&mut self, calls: &[ToolCallCell]) -> bool {
        let mut open = false;
        for call in calls {
            open |= self.open_calls.remove(&call.id);
        }
        open
    }

    /// A tool call's cell folded to its card, `open` or closed, in the fullscreen transcript;
    /// inline, it shows whole, as scrollback can't open it.
    fn folded(&self, cell: TranscriptCell, open: bool) -> TranscriptCell {
        if self.transcript.is_some() {
            cell.fold(open)
        } else {
            cell
        }
    }

    /// Copies of the terminals `calls` embed, as they stand.
    fn terminals_of(&self, calls: &[ToolCallCell]) -> TerminalTranscripts {
        calls
            .iter()
            .flat_map(ToolCallCell::terminal_ids)
            .filter_map(|id| {
                let transcript = self.terminals.get(&id)?.clone();
                Some((id, transcript))
            })
            .collect()
    }

    /// End the exploring group: it becomes one `Explored` entry.
    fn flush_exploring(&mut self) {
        if self.exploring.is_empty() {
            return;
        }
        let group = std::mem::take(&mut self.exploring);
        let terminals = self.terminals_of(group.calls());
        let open = self.take_open(group.calls());
        let cell = TranscriptCell::explored(group, self.cwd.clone(), terminals);
        self.push_cell_after_exploring(self.folded(cell, open));
    }

    /// Commit everything still live, as it stands, when the turn ends.
    fn finish_live_cells(&mut self) {
        self.flush_messages();
        self.end_stream();
        for cell in std::mem::take(&mut self.tool_calls) {
            self.commit_tool_call(cell);
        }
        self.flush_exploring();
        for compaction in std::mem::take(&mut self.compactions) {
            self.commit_compaction(compaction);
        }
        self.end_run();
    }

    /// Commit `cell` after anything finished that came before it.
    fn push_cell(&mut self, cell: TranscriptCell) {
        self.flush_messages();
        self.commit_finished_tool_calls();
        self.flush_exploring();
        self.push_cell_after_exploring(cell);
    }

    fn push_cell_after_exploring(&mut self, cell: TranscriptCell) {
        match &mut self.transcript {
            // In the fullscreen transcript, work joins the latest run, and anything else ends it.
            Some(view) if cell.part().is_work() => {
                view.note_activity();
                self.run.push(cell);
                self.has_history = true;
            }
            Some(_) => {
                self.end_run();
                self.run = WorkRun::after(cell.written());
                if let Some(view) = &mut self.transcript {
                    view.push(cell);
                }
                self.has_history = true;
            }
            // The Rex transcript pane folds work as the fullscreen transcript does, and
            // writes each run once it ends (WVE-261).
            None if self.part == ThreadPart::Transcript && cell.part().is_work() => {
                self.run.push(cell);
            }
            None => {
                if self.part == ThreadPart::Transcript {
                    self.end_run();
                    self.run = WorkRun::after(cell.written());
                }
                let lines = plain_lines(cell.lines(self.content_width(), false).iter().cloned());
                self.push_lines(lines);
                if let Some(pager) = &mut self.pager {
                    pager.push(cell);
                }
            }
        }
    }

    /// Whether work folds into runs: in the fullscreen transcript, and in the Rex transcript
    /// pane, which writes each run to scrollback as one row.
    fn folds_work(&self) -> bool {
        self.transcript.is_some() || self.part == ThreadPart::Transcript
    }

    /// End the latest run, in the fullscreen transcript or the Rex transcript pane's
    /// scrollback: it folds into one row once it holds a tool call, and its entries stay as
    /// they are otherwise.
    fn end_run(&mut self) {
        if !self.folds_work() {
            return;
        }
        let run = std::mem::take(&mut self.run);
        let cells = if run.summary().folds() {
            vec![TranscriptCell::run(run)]
        } else {
            run.into_entries()
        };
        for cell in cells {
            match &mut self.transcript {
                Some(view) => view.push(cell),
                None => {
                    let lines =
                        plain_lines(cell.lines(self.content_width(), false).iter().cloned());
                    self.push_lines(lines);
                }
            }
        }
    }

    /// Queue a cell's lines for scrollback, after a blank separator.
    fn push_lines(&mut self, lines: Vec<Line<'static>>) {
        self.push_rows(lines.into_iter().map(DisplayLine::plain).collect());
    }

    /// [`Self::push_lines`], for rows that carry their links.
    fn push_rows(&mut self, rows: Vec<DisplayLine>) {
        if !self.part.writes_scrollback() {
            return;
        }
        if self.has_history {
            self.pending_history.push(DisplayLine::default());
        }
        self.pending_history.extend(rows);
        self.has_history = true;
    }

    fn push_error(&mut self, message: &str) {
        self.push_cell(TranscriptCell::error(message));
    }

    /// Output changed while the reader may be scrolled away from it.
    fn note_activity(&mut self) {
        if let Some(view) = &mut self.transcript {
            view.note_activity();
        }
    }

    fn content_width(&self) -> usize {
        usize::from(self.width.max(10))
    }

    fn current_mode_name(&self) -> Option<&str> {
        let modes = self.modes.as_ref()?;
        modes
            .available_modes
            .iter()
            .find(|mode| mode.id == modes.current_mode_id)
            .map(|mode| mode.name.as_str())
    }

    /// Live lines above the composer: running tool calls and the streaming message's tail. The
    /// fullscreen transcript shows the latest run of work first, as it will fold, and the user's
    /// own shell commands after it.
    fn live_lines(&self, width: usize) -> Vec<DisplayLine> {
        self.live(width).lines
    }

    /// [`Self::live_lines`], with the rows a click opens or closes something on.
    fn live(&self, width: usize) -> Live {
        let detail = self
            .transcript
            .as_ref()
            .is_some_and(TranscriptView::is_detailed);
        let cx = RenderContext {
            cwd: &self.cwd,
            terminals: &self.terminals,
            detail,
            now: Some(Instant::now()),
        };
        let fullscreen = self.transcript.is_some();
        let folds = self.folds_work();
        let mut live = Live::default();
        if folds {
            self.live_run(&mut live, width, &cx);
            for cell in self.tool_calls.iter().filter(|cell| cell.is_user_shell()) {
                live.push(DisplayLine::default());
                live.lines.extend(cell.lines(width, &cx));
            }
        } else {
            self.live_calls(&mut live, width, &cx, |_| true);
        }
        for entry in &self.messages {
            live.push(DisplayLine::default());
            live.lines.extend(
                self.message_shape(entry)
                    .lines(width, fullscreen && !detail),
            );
        }
        if let Some(stream) = &self.stream {
            if fullscreen {
                // A thought is drawn with its run.
                if stream.kind() != StreamKind::Thought {
                    live.lines.extend(self.stream_lines(stream, width, detail));
                }
            } else if stream.kind() == StreamKind::Thought {
                // Folding, the run draws it.
                if !folds {
                    live.lines.extend(self.stream_lines(stream, width, detail));
                }
            } else {
                let tail = stream.tail();
                if !tail.is_empty() {
                    if !stream.has_committed() || !self.tool_calls.is_empty() {
                        live.push(DisplayLine::default());
                    }
                    live.lines.extend(tail.into_iter().map(DisplayLine::plain));
                }
            }
        }
        live
    }

    /// The tool calls still live that `shows` keeps, each after a blank row: reads and
    /// searches, finished and running, as the one group they'll join, then the rest. The
    /// fullscreen transcript folds each to its card, whole only while clicked open.
    fn live_calls(
        &self,
        live: &mut Live,
        width: usize,
        cx: &RenderContext<'_>,
        shows: impl Fn(&ToolCallCell) -> bool,
    ) {
        let fold = self.folds_work();
        let (exploring, others): (Vec<&ToolCallCell>, Vec<&ToolCallCell>) = self
            .tool_calls
            .iter()
            .filter(|cell| shows(cell))
            .partition(|cell| cell.is_exploration());
        if !self.exploring.is_empty() || !exploring.is_empty() {
            let mut group = self.exploring.clone();
            for cell in exploring {
                group.push(cell.clone());
            }
            // Outside a turn (a replay the agent sent late) nothing more is coming.
            let active = self.turn.is_some();
            live.push(DisplayLine::default());
            let ids: Vec<ToolCallId> = group.calls().iter().map(|call| call.id.clone()).collect();
            if fold {
                live.target(Toggle::Calls(ids.clone()));
                live.push(group.card(width, cx.now, active));
            }
            if !fold || cx.detail || ids.iter().any(|id| self.open_calls.contains(id)) {
                live.lines.extend(group.lines(width, cx, active));
            }
        }
        for cell in others {
            live.push(DisplayLine::default());
            if fold {
                live.target(Toggle::Calls(vec![cell.id.clone()]));
                live.push(cell.card(width, cx.now));
            }
            if !fold || cx.detail || self.open_calls.contains(&cell.id) {
                live.lines.extend(cell.lines(width, cx));
            }
        }
    }

    /// A streaming message drawn whole, after a blank row; thoughts cut to a preview compactly.
    fn stream_lines(&self, stream: &MessageStream, width: usize, detail: bool) -> Vec<DisplayLine> {
        // Only thoughts look different compactly; anything else shows its images.
        let message = if detail || stream.kind() != StreamKind::Thought {
            stream.render_all(width)
        } else {
            render_compact(stream.kind(), stream.source(), width)
        };
        if message.is_empty() {
            return message;
        }
        let mut lines = vec![DisplayLine::default()];
        lines.extend(message);
        lines
    }

    /// The thought streaming now, if one is.
    fn live_thought(&self) -> Option<&MessageStream> {
        self.stream
            .as_ref()
            .filter(|stream| stream.kind() == StreamKind::Thought)
    }

    /// Whether the latest run of work is the running turn's activity: nothing the agent said
    /// since is on screen.
    fn run_working(&self) -> bool {
        self.turn.is_some()
            && self.messages.is_empty()
            && self
                .stream
                .as_ref()
                .is_none_or(|stream| stream.kind() == StreamKind::Thought)
    }

    /// What the latest run of work adds up to, live work included: finished reads and searches
    /// waiting to group, the agent's tool calls still live, and a thought streaming. Its step is
    /// the thought, or else a call still running.
    fn live_run_summary(&self) -> Summary {
        let mut summary = self.run.summary();
        for call in self.exploring.calls() {
            summary.add(&Part::call(call), call.times());
        }
        let calls = || self.tool_calls.iter().filter(|call| !call.is_user_shell());
        for call in calls() {
            summary.add(&Part::call(call), call.times());
        }
        match self.live_thought() {
            Some(thought) => summary.add(&Part::Thought, thought.times()),
            None => {
                if let Some(running) = calls().rfind(|call| !call.is_finished()) {
                    summary.step = Some(running.title().to_owned());
                }
            }
        }
        summary
    }

    /// The latest run's row, when it shows as one: while it's the running turn's activity,
    /// however short, and once it holds a tool call.
    fn live_run_row(&self, width: usize) -> Option<DisplayLine> {
        let summary = self.live_run_summary();
        let working = self.run_working();
        if summary.is_empty() || !(working || summary.folds()) {
            return None;
        }
        Some(summary.header(working.then(runs::now_millis), width))
    }

    /// The latest run of work in the fullscreen transcript: its row, with its entries and live
    /// work under it while it's open and in the detailed view; or those alone, when it doesn't
    /// fold.
    fn live_run(&self, live: &mut Live, width: usize, cx: &RenderContext<'_>) {
        // In Rex, the composer pane's status line says what the running turn is doing, and
        // the transcript pane gets the run's row once it ends (WVE-261).
        if self.part == ThreadPart::Transcript && self.run_working() {
            return;
        }
        if let Some(row) = self.live_run_row(width) {
            live.push(DisplayLine::default());
            live.target(Toggle::Run);
            live.push(row);
            if !self.run.open && !cx.detail {
                return;
            }
        }
        for (index, entry) in self.run.entries().iter().enumerate() {
            live.push(DisplayLine::default());
            if entry.folds() {
                live.target(Toggle::Entry(index));
            }
            live.lines
                .extend(entry.lines(width, cx.detail).iter().cloned());
        }
        self.live_calls(live, width, cx, |cell| !cell.is_user_shell());
        if let Some(thought) = self.live_thought() {
            live.lines
                .extend(self.stream_lines(thought, width, cx.detail));
        }
    }

    /// In the Rex composer pane, the step the running turn's work is on, which the transcript
    /// pane's run row would say: the call still running, or the latest. A thought's heading is
    /// the status line's label already.
    fn composer_step(&self) -> Option<String> {
        if self.part != ThreadPart::Composer || !self.run_working() || self.live_thought().is_some()
        {
            return None;
        }
        self.live_run_summary().step
    }

    fn status_lines(&self, now: Instant) -> Vec<Line<'static>> {
        let mut lines = Vec::new();
        // A running compaction takes the status line, on its own clock, as in Codex.
        let compacting = self
            .compactions
            .iter()
            .filter(|compaction| compaction.is_running())
            .find_map(Compaction::started);
        if let Some(started) = compacting
            && !self.turn.as_ref().is_some_and(|turn| turn.cancelling)
        {
            let status = Status {
                label: compaction::RUNNING_LABEL,
                label_since: started,
                started,
                hint: if self.turn.is_some() {
                    "esc to interrupt"
                } else {
                    "agent working"
                },
            };
            lines.push(status_line(&status, now));
            lines.push(Line::from(Span::styled(
                format!("  └ {}", compaction::RUNNING_DETAIL),
                dim(),
            )));
        } else if let Some(turn) = &self.turn {
            let (label, since, hint) = if turn.cancelling {
                ("Cancelling", turn.started, "waiting for the agent")
            } else {
                (turn.label.as_str(), turn.label_since, "esc to interrupt")
            };
            let status = Status {
                label,
                label_since: since,
                started: turn.started,
                hint,
            };
            let mut line = status_line(&status, now);
            if let Some(step) = self.composer_step().filter(|_| !turn.cancelling) {
                line.spans.push(Span::styled(" · ", dim()));
                line.spans
                    .push(Span::raw(step.replace(char::is_control, " ")));
            }
            lines.push(line);
        }
        if let Some(task) = &self.update_task {
            let label = task.label();
            let status = Status {
                label: &label,
                label_since: task.started,
                started: task.started,
                hint: task.hint(self.turn.is_some()),
            };
            lines.push(status_line(&status, now));
        }
        for queued in &self.queued {
            let first_line = queued.text.lines().next().unwrap_or_default();
            lines.push(Line::from(Span::styled(format!(" ↳ {first_line}"), dim())));
        }
        if self.queue_paused && !self.queued.is_empty() {
            lines.push(Line::from(vec![
                Span::styled("  queue paused · ", dim()),
                Span::raw(format!("/{QUEUE_COMMAND}")),
                Span::styled(" to carry on", dim()),
            ]));
        }
        // Subagents can work on after the turn that started them.
        let running = self.running_subagents();
        if running > 0 {
            let noun = if running == 1 {
                "subagent"
            } else {
                "subagents"
            };
            lines.push(Line::from(vec![
                Span::styled(format!("  {running} {noun} running · "), dim()),
                Span::raw(format!("/{}", subagents::COMMAND)),
                Span::styled(" or ⌥← ⌥→ to watch", dim()),
            ]));
        }
        lines
    }

    fn footer(&self, width: u16, now: Instant) -> Line<'static> {
        let mode = if self.reconnecting {
            FooterMode::Reconnecting
        } else if self.disconnected.is_some() {
            FooterMode::Disconnected
        } else if self.quit_armed_until.is_some_and(|until| now < until) {
            FooterMode::QuitReminder
        } else if self.has_overlay() {
            FooterMode::Overlay
        } else if self.shortcuts_open {
            FooterMode::ShortcutsOpen
        } else if self.composer.is_shell() {
            FooterMode::Shell
        } else {
            FooterMode::Contextual {
                composer_empty: self.composer.is_empty(),
                working: self.turn.is_some(),
                steer: self.can_steer(self.composer.text()),
            }
        };
        let values = self.status_values();
        let props = FooterProps {
            mode,
            items: &self.status_items,
            values: &values,
            vim: self.composer.is_vim() && !self.has_overlay(),
        };
        footer::footer_line(&props, usize::from(width))
    }

    fn status_values(&self) -> StatusValues {
        let current =
            |category| settings::current(&self.config_options, self.modes.as_ref(), &category);
        StatusValues {
            host: self.host.clone(),
            agent: self.agent_name.clone(),
            model: current(SessionConfigOptionCategory::Model),
            // The level, then model settings that are on, as "high fast".
            reasoning: {
                let parts: Vec<String> = current(SessionConfigOptionCategory::ThoughtLevel)
                    .into_iter()
                    .chain(conventions::model_toggles_on(&self.config_options))
                    .collect();
                (!parts.is_empty()).then(|| parts.join(" "))
            },
            mode: current(SessionConfigOptionCategory::Mode),
            directory: home_relative(&self.cwd),
            thread: self.title.clone(),
            context_used: self
                .context
                .filter(|(_, size)| *size > 0)
                .map(|(used, size)| (used.saturating_mul(100) / size).min(100)),
            cost: self.cost.clone(),
            settings: settings::any(&self.config_options, self.modes.as_ref()),
        }
    }

    /// Whether a prompt or picker has replaced the composer.
    fn has_overlay(&self) -> bool {
        !self.permissions.is_empty()
            || !self.elicitations.is_empty()
            || self.thread_picker.is_some()
            || self.settings.is_some()
            || self.subagent_picker.is_some()
            || self.thread_panel.is_some()
    }

    fn popup_matches(&self) -> Vec<&AvailableCommand> {
        // A shell command isn't a slash command, and Normal mode keys aren't typing.
        if self.composer.is_shell() || !self.composer.completes() {
            return Vec::new();
        }
        self.popup.matches(self.composer.text(), &self.commands)
    }

    fn input_height(&self, width: u16) -> u16 {
        if let Some(pending) = self.permissions.front() {
            return pending.view.desired_height(width);
        }
        if let Some(pending) = self.elicitations.front() {
            return pending.view.desired_height(width);
        }
        if let Some(panel) = &self.thread_panel {
            let rows = panel.lines(&self.panel_view(), width).len();
            return u16::try_from(rows).unwrap_or(u16::MAX);
        }
        if let Some(picker) = &self.subagent_picker {
            let rows = picker.lines(&self.picker_entries()).len();
            return u16::try_from(rows).unwrap_or(u16::MAX);
        }
        if let Some(picker) = &self.thread_picker {
            return picker.desired_height();
        }
        if let Some(picker) = &self.settings {
            return picker.desired_height(&self.config_options, self.modes.as_ref());
        }
        let shortcuts = if self.shortcuts_open {
            u16::try_from(
                footer::shortcut_lines(
                    usize::from(width),
                    self.vim,
                    self.detachable,
                    self.steerable,
                )
                .len(),
            )
            .unwrap_or(u16::MAX)
        } else {
            0
        };
        let strip = self
            .thumbnail_strip(width)
            .map_or(0, |strip| strip.height());
        shortcuts + strip + self.composer.box_height(width)
    }

    /// Rows under the input: the slash command popup, which replaces the footer as in Codex,
    /// or the footer.
    fn footer_height(&self) -> u16 {
        if self.has_overlay() || self.find_status().is_some_and(|status| status.editing) {
            return 1;
        }
        if let Some(matches) = self.file_matches() {
            return FilePopup::height(matches.as_deref());
        }
        CommandPopup::height(self.popup_matches().len()).max(1)
    }

    /// The hint for the input of the command being typed, as in `/run ` → "shell command".
    fn command_hint(&self) -> Option<&str> {
        let name = self.composer.text().strip_prefix('/')?.strip_suffix(' ')?;
        let command = self.commands.iter().find(|command| command.name == name)?;
        command_popup::input_hint(command)
    }

    /// The turn status and queued messages, spaced from a prompt below them.
    fn status_block(&self, now: Instant) -> Vec<Line<'static>> {
        let mut lines = self.status_lines(now);
        if !lines.is_empty() && (!self.permissions.is_empty() || !self.elicitations.is_empty()) {
            lines.push(Line::default());
        }
        lines
    }

    /// Everything drawn above the composer or permission prompt.
    fn lines_above_input(&self, width: u16, now: Instant) -> Vec<Line<'static>> {
        let live = || plain_lines(self.live_lines(usize::from(width)));
        match self.part {
            ThreadPart::Whole | ThreadPart::Detail => {
                let mut lines = live();
                lines.push(Line::default());
                lines.extend(self.status_block(now));
                lines
            }
            // The live output is the transcript pane's, and all it draws.
            ThreadPart::Transcript => live(),
            // Cut to the pane, as the status line may end with a long command.
            ThreadPart::Composer => self
                .status_block(now)
                .into_iter()
                .map(|line| {
                    let style = line.style;
                    Line::from(runs::fit(line.spans, usize::from(width))).style(style)
                })
                .collect(),
        }
    }

    /// The row under the fullscreen transcript: a copy confirmation, or how to get back to the
    /// newest output when scrolled away from it.
    fn transcript_note(&self, now: Instant) -> Line<'static> {
        if let Some((note, until)) = &self.copied
            && now < *until
        {
            return Line::from(Span::styled(format!("  {note}"), dim()));
        }
        if let Some(status) = self.viewed().and_then(TranscriptView::find_status) {
            let mut spans = vec![Span::raw("  ")];
            spans.extend(footer::find_hints(&status, FindKeys::Screen));
            return Line::from(spans);
        }
        if let Some(watched) = self.watched() {
            return watching_note(watched, now);
        }
        match self.transcript.as_ref().map(TranscriptView::reading) {
            Some(Reading::Earlier) => {
                Line::from(Span::styled("  ↑ scrolled back · esc for latest", dim()))
            }
            Some(Reading::EarlierWithNewOutput) => Line::from(Span::styled(
                "  ↓ new output below · esc for latest",
                Style::default().fg(style::accent()),
            )),
            _ if self
                .transcript
                .as_ref()
                .is_some_and(TranscriptView::is_detailed) =>
            {
                Line::from(vec![
                    Span::styled("  Full transcript · ", style::secondary()),
                    Span::raw("⌃t"),
                    Span::styled(" to return", style::secondary()),
                ])
            }
            _ => Line::default(),
        }
    }

    /// The rows the Rex composer pane wants: what it draws, and a row kept for the turn's
    /// status line while none shows, so that a turn starting doesn't move the border.
    pub fn pane_rows(&self, width: u16) -> u16 {
        let status = self.status_block(Instant::now()).len();
        let kept = u16::from(status == 0);
        self.desired_height(width).saturating_add(kept)
    }

    pub fn desired_height(&self, width: u16) -> u16 {
        let above = self.lines_above_input(width, Instant::now()).len();
        if self.part == ThreadPart::Transcript {
            return u16::try_from(above.max(1)).unwrap_or(u16::MAX);
        }
        let total = above + usize::from(self.input_height(width) + self.footer_height());
        u16::try_from(total).unwrap_or(u16::MAX)
    }

    /// Draw the inline pager over the whole screen: the full transcript with live output
    /// below it, a title row, and its keys.
    pub fn render_pager(&self, area: Rect, buf: &mut Buffer) {
        if let Some(watched) = self.watched()
            && !self.pager_open
        {
            return self.render_watched_overlay(watched, area, buf);
        }
        let Some(pager) = &self.pager else {
            return;
        };
        if area.height < 3 {
            return;
        }
        let title = Line::from(vec![
            Span::styled("─ ", dim()),
            Span::styled("Transcript", Style::default().add_modifier(Modifier::BOLD)),
            Span::styled(" ", dim()),
            Span::styled(
                "─".repeat(usize::from(area.width).saturating_sub(13)),
                dim(),
            ),
        ]);
        buf.set_line(area.x, area.y, &title, area.width);
        let body = Rect::new(area.x, area.y + 1, area.width, area.height - 2);
        let width = usize::from(area.width.max(10));
        pager.render(body, buf, width, &self.live_lines(width));
        let hints = match pager.find_status() {
            Some(status) => {
                let mut spans = vec![Span::raw("  ")];
                if status.editing {
                    // The pager draws no terminal cursor; a block stands in for it.
                    let (line, _) = footer::find_query_line(status.query);
                    spans.extend(line.spans);
                    spans.push(Span::styled(
                        " ",
                        Style::default().add_modifier(Modifier::REVERSED),
                    ));
                    spans.push(Span::raw("  "));
                }
                spans.extend(footer::find_hints(&status, FindKeys::Pager));
                Line::from(spans)
            }
            None => Line::from(vec![
                Span::raw("  ↑↓ pgup pgdn"),
                Span::styled(" scroll · ", style::secondary()),
                Span::raw("/"),
                Span::styled(" find · ", style::secondary()),
                Span::raw("esc"),
                Span::styled(" or ", style::secondary()),
                Span::raw("⌃t"),
                Span::styled(" close", style::secondary()),
            ]),
        };
        buf.set_line(area.x, area.bottom() - 1, &hints, area.width);
    }

    /// Inline mode: a watched subagent's transcript over the whole screen, as the pager is.
    fn render_watched_overlay(&self, watched: &Subagent, area: Rect, buf: &mut Buffer) {
        if area.height < 3 {
            return;
        }
        let label = watched.label();
        let title = Line::from(vec![
            Span::styled("─ ", dim()),
            Span::styled(label.clone(), Style::default().add_modifier(Modifier::BOLD)),
            Span::styled(" ", dim()),
            Span::styled(
                "─".repeat(usize::from(area.width).saturating_sub(label.chars().count() + 3)),
                dim(),
            ),
        ]);
        buf.set_line(area.x, area.y, &title, area.width);
        let body = Rect::new(area.x, area.y + 1, area.width, area.height - 2);
        let width = usize::from(area.width.max(10));
        if let Some(view) = &watched.chat.transcript {
            view.render(body, buf, width, &watched.chat.live_lines(width));
        }
        buf.set_line(
            area.x,
            area.bottom() - 1,
            &watching_note(watched, Instant::now()),
            area.width,
        );
    }

    /// Draw the inline viewport. Returns where the terminal cursor belongs, if anywhere.
    pub fn render(&self, area: Rect, buf: &mut Buffer) -> Option<Position> {
        self.render_at(area, buf, Instant::now())
    }

    fn render_at(&self, area: Rect, buf: &mut Buffer, now: Instant) -> Option<Position> {
        let above = self.lines_above_input(area.width, now);
        if self.part == ThreadPart::Transcript {
            // The newest rows, when the live output is taller than the pane.
            let skip = above.len().saturating_sub(usize::from(area.height));
            for (y, line) in (area.y..).zip(above.iter().skip(skip)) {
                // Filled across, as the same rows are once they're in scrollback.
                style::set_line_filled(buf, area.x, y, line, area.width);
            }
            return None;
        }
        if self.part == ThreadPart::Composer {
            // The composer's pane draws from the bottom, against the transcript pane's edge
            // only once it's as tall as it wants to be.
            let rows = self.desired_height(area.width).min(area.height);
            let area = Rect::new(area.x, area.bottom() - rows, area.width, rows);
            return self.render_input(area, buf, &above, now);
        }
        self.render_input(area, buf, &above, now)
    }

    /// Draw the whole screen in fullscreen mode: the transcript, with the status, input and
    /// footer pinned below it. Returns where the terminal cursor belongs, if anywhere.
    pub fn render_screen(&self, area: Rect, buf: &mut Buffer) -> Option<Position> {
        self.render_screen_at(area, buf, Instant::now())
    }

    fn render_screen_at(&self, area: Rect, buf: &mut Buffer, now: Instant) -> Option<Position> {
        let Some(view) = &self.transcript else {
            return self.render_at(area, buf, now);
        };
        let mut above = vec![self.transcript_note(now)];
        above.extend(self.status_block(now));
        // As in Codex, the input takes at most two thirds of the screen, but at least 8 rows.
        let cap = (area.height.saturating_mul(2) / 3).max(8).min(area.height);
        let wanted =
            above.len() + usize::from(self.input_height(area.width) + self.footer_height());
        let bottom_height = u16::try_from(wanted).unwrap_or(u16::MAX).min(cap);
        let transcript_area = Rect::new(area.x, area.y, area.width, area.height - bottom_height);
        let width = usize::from(area.width.max(10));
        // A watched subagent's transcript takes this thread's place, as in Codex.
        let shown = self.shown();
        let view = shown.transcript.as_ref().unwrap_or(view);
        view.render(transcript_area, buf, width, &shown.live_lines(width));
        let bottom = Rect::new(area.x, transcript_area.bottom(), area.width, bottom_height);
        self.render_input(bottom, buf, &above, now)
    }

    /// Draw `above`, then the input and footer, into `area`, dropping the oldest of `above`
    /// when space is short.
    fn render_input(
        &self,
        area: Rect,
        buf: &mut Buffer,
        above: &[Line<'static>],
        now: Instant,
    ) -> Option<Position> {
        let footer_height = self.footer_height().min(area.height);
        let input_height = self
            .input_height(area.width)
            .min(area.height.saturating_sub(footer_height));

        let room = usize::from(area.height.saturating_sub(input_height + footer_height));
        let skip = above.len().saturating_sub(room);
        let mut y = area.y;
        for line in above.iter().skip(skip) {
            buf.set_line(area.x, y, line, area.width);
            y += 1;
        }

        let input_area = Rect::new(area.x, y, area.width, input_height);
        let footer_area = Rect::new(
            area.x,
            (y + input_height).min(area.bottom().saturating_sub(footer_height)),
            area.width,
            footer_height,
        );
        let cursor = if let Some(pending) = self.permissions.front() {
            pending.view.render(input_area, buf);
            None
        } else if let Some(pending) = self.elicitations.front() {
            pending.view.render(input_area, buf)
        } else if let Some(panel) = &self.thread_panel {
            panel.render(&self.panel_view(), input_area, buf);
            None
        } else if let Some(picker) = &self.subagent_picker {
            picker.render(&self.picker_entries(), input_area, buf);
            None
        } else if let Some(picker) = &self.thread_picker {
            picker.render(input_area, buf);
            None
        } else if let Some(picker) = &self.settings {
            picker.render(input_area, buf, &self.config_options, self.modes.as_ref());
            None
        } else {
            let mut composer_area = input_area;
            if self.shortcuts_open {
                let lines = footer::shortcut_lines(
                    usize::from(area.width),
                    self.vim,
                    self.detachable,
                    self.steerable,
                );
                let height = u16::try_from(lines.len())
                    .unwrap_or(u16::MAX)
                    .min(input_area.height.saturating_sub(1));
                for (offset, line) in (0..height).zip(&lines) {
                    buf.set_line(area.x, input_area.y + offset, line, area.width);
                }
                composer_area.y += height;
                composer_area.height -= height;
            }
            // Thumbnails sit right above the composer box, while there's room for both.
            if let Some(strip) = self.thumbnail_strip(area.width)
                && composer_area.height >= strip.height() + self.composer.box_height(area.width)
            {
                for (y, row) in (composer_area.y..).zip(strip.lines()) {
                    buf.set_line(area.x, y, &row.line, area.width);
                }
                composer_area.y += strip.height();
                composer_area.height -= strip.height();
            }
            Some(
                self.composer
                    .render_box(composer_area, buf, self.command_hint()),
            )
        };
        let matches = self.popup_matches();
        if let Some(status) = self.find_status().filter(|status| status.editing) {
            // Find's query is typed where the footer was, as in Codex; the cursor goes there.
            let (line, column) = footer::find_query_line(status.query);
            let line = Line::from([vec![Span::raw("  ")], line.spans].concat());
            buf.set_line(area.x, footer_area.y, &line, area.width);
            let x = u16::try_from(2 + column)
                .unwrap_or(u16::MAX)
                .min(area.width.saturating_sub(1));
            return Some(Position::new(area.x + x, footer_area.y));
        }
        // A Vim search is typed in the footer row, as on Vim's command line.
        if let Some(prompt) = self.composer.vim().and_then(crate::vim::Vim::search_prompt)
            && !self.has_overlay()
        {
            let line = Line::from(vec![Span::raw("  "), Span::raw(prompt.clone())]);
            buf.set_line(area.x, footer_area.y, &line, area.width);
            let x = u16::try_from(2 + unicode_width::UnicodeWidthStr::width(prompt.as_str()))
                .unwrap_or(u16::MAX)
                .min(area.width.saturating_sub(1));
            return Some(Position::new(area.x + x, footer_area.y));
        }
        if let Some(files) = self.file_matches() {
            self.file_popup.render(files.as_deref(), footer_area, buf);
        } else if !self.has_overlay() && !matches.is_empty() {
            self.popup.render(&matches, footer_area, buf);
        } else {
            buf.set_line(
                area.x,
                footer_area.y,
                &self.footer(area.width, now),
                area.width,
            );
        }
        cursor
    }
}

/// The note while watching a subagent: which, what it is doing, and the keys.
fn watching_note(watched: &Subagent, now: Instant) -> Line<'static> {
    let mut spans = vec![
        Span::styled("  Watching ", style::secondary()),
        Span::styled(
            watched.label(),
            Style::default()
                .fg(style::accent())
                .add_modifier(Modifier::BOLD),
        ),
    ];
    let activity = watched.activity(now);
    if !activity.is_empty() {
        spans.push(Span::styled(format!(" · {activity}"), dim()));
    }
    spans.push(Span::styled(" · ", style::secondary()));
    spans.push(Span::raw("⌥← ⌥→"));
    spans.push(Span::styled(" switch · ", style::secondary()));
    spans.push(Span::raw("esc"));
    spans.push(Span::styled(" back", style::secondary()));
    if watched.is_running() && watched.cancel {
        spans.push(Span::styled(" · ", style::secondary()));
        spans.push(Span::raw("⌃c"));
        spans.push(Span::styled(" stop it", style::secondary()));
    }
    Line::from(spans)
}

/// Whether a tool call update says anything a cell could show.
fn has_content(fields: &weave_acp_core::schema::ToolCallUpdateFields) -> bool {
    fields.kind.is_some()
        || fields.status.is_some()
        || fields.title.is_some()
        || fields.name.is_some()
        || fields.content.is_some()
        || fields.locations.is_some()
        || fields.raw_input.is_some()
        || fields.raw_output.is_some()
}

/// The time of day for turn summaries; fixed in tests so snapshots stay stable.
/// Whether a turn ended because the weave Host stopped while it ran.
fn is_interrupted(error: &Error) -> bool {
    errors::is(error, errors::INTERRUPTED)
}

fn clock_label() -> String {
    if cfg!(test) {
        "12:00".to_owned()
    } else {
        chrono::Local::now().format("%H:%M").to_string()
    }
}

fn content_text(content: &ContentBlock) -> String {
    match content {
        ContentBlock::Text(text) => text.text.clone(),
        ContentBlock::Image(_) => "[image]".to_owned(),
        ContentBlock::Audio(_) => "[audio]".to_owned(),
        ContentBlock::ResourceLink(link) => format!("[{}]({})", link.name, link.uri),
        ContentBlock::Resource(_) => "[embedded resource]".to_owned(),
        _ => "[unsupported content]".to_owned(),
    }
}

#[cfg(test)]
mod tests {
    use pretty_assertions::assert_eq;
    use weave_acp_core::schema::AvailableCommandInput;
    use weave_acp_core::schema::AvailableCommandsUpdate;
    use weave_acp_core::schema::ContentChunk;
    use weave_acp_core::schema::CreateElicitationRequest;
    use weave_acp_core::schema::ElicitationFormMode;
    use weave_acp_core::schema::ElicitationSchema;
    use weave_acp_core::schema::ElicitationSessionScope;
    use weave_acp_core::schema::ElicitationUrlMode;
    use weave_acp_core::schema::SessionConfigOptionCategory;
    use weave_acp_core::schema::SessionConfigOptionValue;
    use weave_acp_core::schema::SessionConfigSelectOption;

    use crate::vim;
    use crate::vim::Vim;
    use weave_acp_core::schema::SessionInfo;
    use weave_acp_core::schema::SessionInfoUpdate;
    use weave_acp_core::schema::SessionNotification;
    use weave_acp_core::schema::StringPropertySchema;
    use weave_acp_core::schema::Terminal;
    use weave_acp_core::schema::TerminalExitStatus;
    use weave_acp_core::schema::TextContent;
    use weave_acp_core::schema::ToolCall;
    use weave_acp_core::schema::ToolCallContent;
    use weave_acp_core::schema::ToolCallStatus;
    use weave_acp_core::schema::ToolCallUpdate;
    use weave_acp_core::schema::ToolCallUpdateFields;
    use weave_acp_core::schema::ToolKind;
    use weave_acp_core::schema::UnstructuredCommandInput;

    use super::*;

    fn chat() -> ChatWidget {
        chat_with(Vec::new())
    }

    /// A widget with thread `s1` open and `options` as its settings.
    fn chat_with(options: Vec<SessionConfigOption>) -> ChatWidget {
        let abilities = ThreadAbilities {
            list: true,
            delete: true,
        };
        let mut chat = ChatWidget::new("Agent".into(), PathBuf::from("/repo"), abilities, 60);
        chat.thread_ready(OpenedThread {
            thread_id: "s1".into(),
            modes: None,
            config_options: options,
            reopened: None,
            notices: Vec::new(),
            mcp_servers: Vec::new(),
            title: None,
            successor: None,
        });
        chat
    }

    fn update(update: SessionUpdate) -> ChatEvent {
        ChatEvent::SessionUpdate(SessionNotification::new("s1", update))
    }

    fn text_chunk(text: &str) -> ChatEvent {
        update(SessionUpdate::AgentMessageChunk(ContentChunk::new(
            text.into(),
        )))
    }

    fn turn_ended(stop_reason: StopReason) -> ChatEvent {
        ChatEvent::TurnEnded {
            thread_id: "s1".into(),
            result: Ok(PromptResponse::new(stop_reason)),
            replayed: false,
        }
    }

    fn history(chat: &mut ChatWidget) -> Vec<String> {
        chat.take_history()
            .iter()
            .map(|row| row.line.to_string())
            .collect()
    }

    /// What waits for later turns, in order.
    fn queued_texts(chat: &ChatWidget) -> Vec<&str> {
        chat.queued
            .iter()
            .map(|queued| queued.text.as_str())
            .collect()
    }

    fn submit(chat: &mut ChatWidget, text: &str) -> Vec<AppCommand> {
        chat.handle_paste(text);
        chat.handle_key(KeyEvent::new(KeyCode::Enter, KeyModifiers::NONE))
    }

    /// A chat with the Vim composer enabled, on a new blank thread.
    fn vim_chat(reopened: Option<Reopened>) -> ChatWidget {
        let abilities = ThreadAbilities {
            list: true,
            delete: true,
        };
        let mut chat =
            ChatWidget::new("Agent".into(), PathBuf::from("/repo"), abilities, 60).with_vim(true);
        chat.thread_ready(OpenedThread {
            thread_id: "s1".into(),
            modes: None,
            config_options: Vec::new(),
            reopened,
            notices: Vec::new(),
            mcp_servers: Vec::new(),
            title: None,
            successor: None,
        });
        chat
    }

    fn type_text(chat: &mut ChatWidget, text: &str) {
        for ch in text.chars() {
            chat.handle_key(key(KeyCode::Char(ch)));
        }
    }

    #[test]
    fn a_split_threads_transcript_pane_writes_its_history_and_its_composer_the_rest() {
        let mut transcript = chat().with_part(ThreadPart::Transcript);
        let mut composer = chat().with_part(ThreadPart::Composer);
        for chat in [&mut transcript, &mut composer] {
            history(chat);
            submit(chat, "hi");
            chat.handle_agent_event(text_chunk("Streaming in"));
        }

        // The live output is the transcript pane's, which draws nothing else.
        let shown = rows(&transcript, 60);
        assert!(
            shown.iter().any(|row| row.contains("Streaming in")),
            "{shown:?}"
        );
        assert!(!shown.iter().any(|row| row.starts_with('›')), "{shown:?}");
        assert!(
            !shown.iter().any(|row| row.contains("Working")),
            "{shown:?}"
        );
        // The composer pane has the status and the composer, and none of the thread.
        let shown = rows(&composer, 60);
        assert!(
            !shown.iter().any(|row| row.contains("Streaming in")),
            "{shown:?}"
        );
        assert!(shown.iter().any(|row| row.contains("Working")), "{shown:?}");
        assert!(shown.iter().any(|row| row.starts_with('›')), "{shown:?}");

        for chat in [&mut transcript, &mut composer] {
            chat.handle_agent_event(turn_ended(StopReason::EndTurn));
        }
        let written = history(&mut transcript);
        assert!(
            written.iter().any(|row| row.contains("› hi")),
            "{written:?}"
        );
        assert!(
            written.iter().any(|row| row.contains("Streaming in")),
            "{written:?}"
        );
        assert!(history(&mut composer).is_empty());
        // Between turns the transcript pane keeps a single row.
        assert_eq!(transcript.desired_height(60), 1);
    }

    #[test]
    fn new_blank_threads_open_in_the_vim_composer_and_replies_do_not() {
        let mut chat = vim_chat(None);
        assert!(chat.composer.is_vim());
        // The mode shows in the composer's bottom row, not the footer.
        let mut screen = rows(&chat, 60);
        let footer = screen.pop().unwrap_or_default();
        assert!(footer.starts_with("  Agent"), "{footer}");
        assert!(footer.ends_with("⌃↵ send"), "{footer}");
        assert_eq!(screen.pop().as_deref(), Some("INSERT"), "{screen:?}");
        assert_eq!(screen.pop().as_deref(), Some(""), "{screen:?}");
        // Enter is a new line; Ctrl+Enter sends, and the reply starts basic.
        type_text(&mut chat, "write");
        chat.handle_key(key(KeyCode::Enter));
        type_text(&mut chat, "this");
        assert_eq!(
            chat.handle_key(KeyEvent::new(KeyCode::Enter, KeyModifiers::CONTROL)),
            [AppCommand::Prompt("write\nthis".into())]
        );
        assert!(!chat.composer.is_vim());

        // A reopened thread continues a conversation.
        let chat = vim_chat(Some(Reopened::Loaded));
        assert!(!chat.composer.is_vim());
    }

    #[test]
    fn esc_in_the_vim_composer_changes_mode_and_never_interrupts() {
        let mut chat = vim_chat(None);
        type_text(&mut chat, "go");
        chat.handle_key(KeyEvent::new(KeyCode::Enter, KeyModifiers::CONTROL));
        assert!(chat.turn.is_some());
        // Back in the Vim composer for a follow-up, Esc leaves Insert mode, then does nothing.
        chat.handle_key(KeyEvent::new(KeyCode::Char('g'), KeyModifiers::CONTROL));
        assert!(chat.composer.is_vim());
        type_text(&mut chat, "more");
        assert!(chat.handle_key(key(KeyCode::Esc)).is_empty());
        assert!(chat.handle_key(key(KeyCode::Esc)).is_empty());
        assert_eq!(chat.composer.vim().map(Vim::mode), Some(vim::Mode::Normal));
        assert!(chat.turn.as_ref().is_some_and(|turn| !turn.cancelling));
        // Ctrl+C still interrupts.
        assert_eq!(
            chat.handle_key(KeyEvent::new(KeyCode::Char('c'), KeyModifiers::CONTROL)),
            [AppCommand::Cancel]
        );
    }

    #[test]
    fn ctrl_g_switches_composers_only_when_vim_is_enabled() {
        let mut chat = chat();
        chat.handle_key(KeyEvent::new(KeyCode::Char('g'), KeyModifiers::CONTROL));
        assert!(!chat.composer.is_vim());

        let mut chat = vim_chat(Some(Reopened::Loaded));
        type_text(&mut chat, "draft");
        chat.handle_key(KeyEvent::new(KeyCode::Char('g'), KeyModifiers::CONTROL));
        assert!(chat.composer.is_vim());
        chat.handle_key(KeyEvent::new(KeyCode::Char('g'), KeyModifiers::CONTROL));
        assert!(!chat.composer.is_vim());
        assert_eq!(chat.composer.text(), "draft");
        // Shift+Enter moves a growing draft into it.
        chat.handle_key(KeyEvent::new(KeyCode::Enter, KeyModifiers::SHIFT));
        assert!(chat.composer.is_vim());
        assert_eq!(chat.composer.text(), "draft\n");
    }

    #[test]
    fn normal_mode_keys_are_not_typing() {
        let mut chat = vim_chat(None);
        // `?` is text in Insert mode, not the shortcuts panel.
        type_text(&mut chat, "?");
        assert!(!chat.shortcuts_open);
        chat.handle_key(key(KeyCode::Esc));
        chat.handle_key(key(KeyCode::Char('d')));
        chat.handle_key(key(KeyCode::Char('d')));
        assert!(chat.composer.is_empty());
        // A search is typed in the footer row.
        type_text(&mut chat, "ione two");
        chat.handle_key(key(KeyCode::Esc));
        type_text(&mut chat, "?on");
        let footer = rows(&chat, 60).pop().unwrap_or_default();
        assert_eq!(footer, "  ?on");
        chat.handle_key(key(KeyCode::Enter));
        let mut screen = rows(&chat, 60);
        let footer = screen.pop().unwrap_or_default();
        assert!(footer.starts_with("  Agent"), "{footer}");
        assert_eq!(screen.pop().as_deref(), Some("NORMAL"), "{screen:?}");
    }

    #[test]
    fn a_turn_streams_text_and_commits_tool_calls_when_they_finish() {
        let mut chat = chat();
        assert_eq!(
            submit(&mut chat, "do it"),
            [AppCommand::Prompt("do it".into())]
        );

        chat.handle_agent_event(text_chunk("Reading the "));
        chat.handle_agent_event(text_chunk("file.\nThen"));
        chat.handle_agent_event(update(SessionUpdate::ToolCall(
            ToolCall::new("t1", "Read a.rs").kind(ToolKind::Read),
        )));
        assert_eq!(
            history(&mut chat),
            ["", "› do it", "", "", "• Reading the file.", "  Then"]
        );

        chat.handle_agent_event(update(SessionUpdate::ToolCallUpdate(ToolCallUpdate::new(
            "t1",
            ToolCallUpdateFields::new().status(ToolCallStatus::Completed),
        ))));
        chat.handle_agent_event(text_chunk("Done."));
        assert_eq!(
            chat.handle_agent_event(turn_ended(StopReason::EndTurn)),
            [AppCommand::Notify("Done.".into())]
        );

        assert_eq!(
            history(&mut chat),
            [
                "",
                "• Explored",
                "  └ Read a.rs",
                "",
                "• Done.",
                "",
                "  Worked for less than a second • 12:00"
            ]
        );
        assert!(!chat.is_animating());
    }

    #[test]
    fn a_turn_started_elsewhere_runs_here_until_it_ends() {
        // Another client of the weave Host prompts: its message, its turn and the reply
        // show here, and a message typed meanwhile waits for the turn as with one's own.
        let mut chat = chat();
        chat.handle_agent_event(update(SessionUpdate::UserMessageChunk(ContentChunk::new(
            "from the other window".into(),
        ))));
        chat.handle_agent_event(ChatEvent::TurnRunning {
            thread_id: "s1".into(),
            elapsed: Duration::from_secs(90),
        });
        assert!(chat.is_animating());
        assert!(submit(&mut chat, "next").is_empty());
        chat.handle_agent_event(text_chunk("Done."));
        assert_eq!(
            chat.handle_agent_event(turn_ended(StopReason::EndTurn)),
            [AppCommand::Prompt("next".into())]
        );
        let history = history(&mut chat);
        assert!(
            history.contains(&"› from the other window".to_owned()),
            "{history:?}"
        );
        assert!(
            history
                .iter()
                .any(|line| line.contains("Worked for 1m 30s")),
            "{history:?}"
        );
    }

    #[test]
    fn attaching_mid_turn_keeps_the_reply_in_one_message() {
        let mut chat = chat();
        chat.begin_thread("s2".into(), None);
        let s2 = |update| ChatEvent::SessionUpdate(SessionNotification::new("s2", update));
        chat.handle_agent_event(s2(SessionUpdate::UserMessageChunk(ContentChunk::new(
            "go".into(),
        ))));
        chat.handle_agent_event(s2(SessionUpdate::AgentMessageChunk(ContentChunk::new(
            "Half ".into(),
        ))));
        chat.handle_agent_event(ChatEvent::TurnRunning {
            thread_id: "s2".into(),
            elapsed: Duration::ZERO,
        });
        chat.thread_ready(OpenedThread {
            thread_id: "s2".into(),
            modes: None,
            config_options: Vec::new(),
            reopened: Some(Reopened::Loaded),
            notices: Vec::new(),
            mcp_servers: Vec::new(),
            title: None,
            successor: None,
        });
        chat.handle_agent_event(s2(SessionUpdate::AgentMessageChunk(ContentChunk::new(
            "and the rest.".into(),
        ))));
        chat.handle_agent_event(ChatEvent::TurnEnded {
            thread_id: "s2".into(),
            result: Ok(PromptResponse::new(StopReason::EndTurn)),
            replayed: false,
        });
        let history = history(&mut chat);
        assert!(
            history.contains(&"• Half and the rest.".to_owned()),
            "{history:?}"
        );
    }

    #[test]
    fn ctrl_d_leaves_a_running_turn_only_when_the_daemon_keeps_it() {
        let ctrl_d = KeyEvent::new(KeyCode::Char('d'), KeyModifiers::CONTROL);
        let mut chat = chat();
        submit(&mut chat, "do it");
        assert!(chat.handle_key(ctrl_d).is_empty());
        let mut chat = chat_with(Vec::new()).with_detach(true);
        submit(&mut chat, "do it");
        assert_eq!(chat.handle_key(ctrl_d), [AppCommand::Quit]);
        assert!(chat.turn_running());
    }

    #[test]
    fn a_thread_from_another_directory_moves_the_client_there() {
        let mut chat = chat();
        chat.set_cwd(PathBuf::from("/elsewhere/repo"));
        assert_eq!(chat.status_values().directory, "/elsewhere/repo");
        assert_eq!(chat.cwd, PathBuf::from("/elsewhere/repo"));
    }

    #[test]
    fn the_thread_panel_follows_the_hosts_mcp_servers() {
        let connected = McpServerStatus {
            name: "weave".to_owned(),
            source: weave_host_protocol::mcp::McpServerSource::Host,
            transport: None,
            state: weave_host_protocol::mcp::McpServerState::Connected,
            reason: None,
        };
        // A Host without the feature reports none, whatever comes.
        let mut older = chat();
        older.set_mcp_servers(vec![connected.clone()]);
        assert_eq!(older.panel_view().mcp_servers, None);

        let mut chat = chat().with_mcp_servers(true);
        assert_eq!(submit(&mut chat, "/thread"), []);
        assert!(chat.thread_panel.is_some());
        chat.set_mcp_servers(vec![connected.clone()]);
        assert_eq!(chat.panel_view().mcp_servers, Some(&[connected][..]));
        chat.handle_key(KeyEvent::new(KeyCode::Esc, KeyModifiers::NONE));
        assert!(chat.thread_panel.is_none());
        // Another thread's servers are its own.
        chat.begin_thread("s2".into(), None);
        assert_eq!(chat.panel_view().mcp_servers, None);
    }

    #[test]
    fn slash_new_starts_a_new_thread_here_whatever_the_agent_offers() {
        let mut chat = chat();
        // The agent's commands, one of them also called `new`.
        chat.handle_agent_event(update(SessionUpdate::AvailableCommandsUpdate(
            AvailableCommandsUpdate::new(vec![
                AvailableCommand::new("review", "Review the changes"),
                AvailableCommand::new("new", "The agent's own"),
            ]),
        )));
        let names: Vec<&str> = chat
            .commands
            .iter()
            .map(|command| command.name.as_str())
            .collect();
        assert_eq!(names, ["new", "reload", "exit", "thread", "review"]);
        assert_eq!(
            chat.commands[0].description,
            "Start a new thread in this directory"
        );
        // Typed and sent, it opens a new thread instead of reaching the agent, mid-turn too.
        submit(&mut chat, "do it");
        assert_eq!(
            submit(&mut chat, "/new"),
            [AppCommand::OpenThread {
                target: ThreadTarget::New,
                title: None,
                cwd: None,
            }]
        );
        assert!(chat.composer.is_empty());
    }

    #[test]
    fn slash_follow_opens_the_thread_this_one_continues_in() {
        let mut chat = chat();
        let offered =
            |chat: &ChatWidget| chat.commands.iter().any(|command| command.name == "follow");
        assert!(!offered(&chat));
        chat.handle_journal_event(
            ChatEvent::ContinuedIn {
                successor: "s2".into(),
            },
            0,
        );
        assert!(offered(&chat));
        assert_eq!(
            submit(&mut chat, "/follow"),
            [AppCommand::OpenThread {
                target: ThreadTarget::Existing("s2".into()),
                title: None,
                cwd: None,
            }]
        );
        // Another thread names none.
        chat.begin_thread("s3".into(), None);
        assert!(!offered(&chat));
    }

    #[test]
    fn slash_reload_restarts_the_tui_unless_that_would_stop_a_turn() {
        let mut chat = chat();
        assert_eq!(submit(&mut chat, "/reload"), [AppCommand::Reload]);
        // With the agent inside this weave, a running turn would die with it.
        submit(&mut chat, "do it");
        assert!(submit(&mut chat, "/reload").is_empty());
        let history = history(&mut chat);
        assert!(
            history
                .iter()
                .any(|line| line.contains("reload once it ends")),
            "{history:?}"
        );
        // In the daemon, it carries on, and reloading is fine.
        let mut chat = chat_with(Vec::new()).with_detach(true);
        submit(&mut chat, "do it");
        assert_eq!(submit(&mut chat, "/reload"), [AppCommand::Reload]);
        // As it is after the daemon went away: reloading reconnects.
        chat.handle_agent_event(ChatEvent::Disconnected(None));
        assert_eq!(submit(&mut chat, "/reload"), [AppCommand::Reload]);
    }

    #[test]
    fn losing_the_daemon_keeps_the_draft_and_reopens_the_thread_once_its_back() {
        let mut chat = chat();
        submit(&mut chat, "do it");
        chat.daemon_lost();
        assert!(!chat.is_animating());
        // A draft typed meanwhile stays put rather than being sent.
        assert!(submit(&mut chat, "later").is_empty());
        assert_eq!(chat.composer.text(), "later");
        let footer = rows(&chat, 60).pop().unwrap_or_default();
        assert!(
            footer.contains("reconnecting to the weave Host"),
            "{footer}"
        );

        assert_eq!(chat.reconnected(), [AppCommand::Reattach("s1".into())]);
        chat.reattached(OpenedThread {
            thread_id: "s1".into(),
            modes: None,
            config_options: Vec::new(),
            reopened: Some(Reopened::Resumed),
            notices: Vec::new(),
            mcp_servers: Vec::new(),
            title: None,
            successor: None,
        });
        // The transcript stays as it was, with what happened and that it's back.
        let history = history(&mut chat);
        let at = |text: &str| history.iter().position(|line| line.contains(text));
        assert!(at("› do it").is_some(), "{history:?}");
        assert!(at("Lost the weave Host") < at("Reconnected to the weave Host"));
        // The kept draft goes out once it's back.
        assert_eq!(submit(&mut chat, ""), [AppCommand::Prompt("later".into())]);
    }

    #[test]
    fn a_thread_is_blank_until_something_is_sent_in_it() {
        let mut chat = chat();
        assert_eq!(chat.blank_thread(), Some(&ThreadId::from("s1")));
        submit(&mut chat, "do it");
        assert_eq!(chat.blank_thread(), None);
        // A reopened thread isn't blank: the agent kept its conversation.
        let mut reopened = chat_with(Vec::new());
        reopened.begin_thread("s2".into(), Some("Earlier work"));
        assert_eq!(reopened.blank_thread(), None, "still opening");
        reopened.thread_ready(OpenedThread {
            thread_id: "s2".into(),
            modes: None,
            config_options: Vec::new(),
            reopened: Some(Reopened::Loaded),
            notices: Vec::new(),
            mcp_servers: Vec::new(),
            title: None,
            successor: None,
        });
        assert_eq!(reopened.blank_thread(), None);
    }

    #[test]
    fn reconnecting_from_a_blank_thread_starts_a_new_one() {
        // The daemon closes blank threads when it stops, so there's nothing to reattach to.
        let mut chat = chat();
        chat.daemon_lost();
        assert_eq!(
            chat.reconnected(),
            [AppCommand::OpenThread {
                target: ThreadTarget::New,
                title: None,
                cwd: None,
            }]
        );
    }

    #[test]
    fn a_daemon_that_doesnt_come_back_leaves_reload() {
        let mut chat = chat();
        chat.daemon_lost();
        chat.reconnect_gave_up();
        let footer = rows(&chat, 60).pop().unwrap_or_default();
        assert!(footer.contains("/reload"), "{footer}");
        assert_eq!(submit(&mut chat, "/reload"), [AppCommand::Reload]);
    }

    #[test]
    fn a_thread_the_daemon_ends_takes_no_more_prompts() {
        let mut chat = chat();
        submit(&mut chat, "do it");
        // Another thread ending changes nothing here.
        chat.handle_agent_event(ChatEvent::ThreadEnded {
            thread_id: "other".into(),
            reason: "idle".into(),
        });
        assert!(chat.is_animating());
        chat.handle_agent_event(ChatEvent::ThreadEnded {
            thread_id: "s1".into(),
            reason: "the agent exited".into(),
        });
        assert!(!chat.is_animating());
        let history = history(&mut chat);
        assert!(
            history
                .iter()
                .any(|line| line.contains("Thread ended: the agent exited")),
            "{history:?}"
        );
        assert!(submit(&mut chat, "more").is_empty());
    }

    #[test]
    fn messages_sent_during_a_turn_are_queued_until_it_ends() {
        let mut chat = chat();
        submit(&mut chat, "first");
        assert!(submit(&mut chat, "second").is_empty());

        let commands = chat.handle_agent_event(turn_ended(StopReason::EndTurn));
        assert_eq!(commands, [AppCommand::Prompt("second".into())]);
    }

    #[test]
    fn escape_cancels_and_returns_queued_messages_to_the_composer() {
        let mut chat = chat();
        submit(&mut chat, "first");
        submit(&mut chat, "follow-up");

        let escape = KeyEvent::new(KeyCode::Esc, KeyModifiers::NONE);
        assert_eq!(chat.handle_key(escape), [AppCommand::Cancel]);
        assert_eq!(chat.handle_key(escape), []);
        assert_eq!(chat.composer.text(), "follow-up");

        assert!(
            chat.handle_agent_event(turn_ended(StopReason::Cancelled))
                .is_empty()
        );
        assert_eq!(
            history(&mut chat).last().map(String::as_str),
            Some("• Turn cancelled")
        );
    }

    #[test]
    fn enter_steers_a_running_turn_and_tab_queues_for_after_it() {
        let mut chat = chat();
        chat.set_steerable(true);
        submit(&mut chat, "first");
        assert_eq!(
            submit(&mut chat, "use main instead"),
            [AppCommand::Steer("use main instead".into())]
        );
        chat.handle_paste("then run the tests");
        assert!(
            rows(&chat, 60)
                .iter()
                .any(|row| row == "  enter to steer · tab to queue")
        );
        assert!(chat.handle_key(key(KeyCode::Tab)).is_empty());
        assert!(chat.composer.is_empty());

        // The steered message shows where it joins the turn; the queued one waits for its end.
        chat.handle_agent_event(text_chunk("Looking."));
        chat.handle_agent_event(ChatEvent::TurnSteered {
            thread_id: "s1".into(),
            prompt: vec!["use main instead".into()],
        });
        chat.handle_agent_event(text_chunk("Switching to main."));
        assert_eq!(
            chat.handle_agent_event(turn_ended(StopReason::EndTurn)),
            [AppCommand::Prompt("then run the tests".into())]
        );
        let history = history(&mut chat);
        let at = |line: &str| {
            history
                .iter()
                .position(|row| row == line)
                .unwrap_or_else(|| panic!("{line:?} in {history:?}"))
        };
        assert!(at("• Looking.") < at("› use main instead"), "{history:?}");
        assert!(
            at("› use main instead") < at("• Switching to main."),
            "{history:?}"
        );
    }

    #[test]
    fn agent_commands_and_turns_being_cancelled_are_not_steered() {
        let mut chat = chat();
        chat.set_steerable(true);
        chat.handle_agent_event(update(SessionUpdate::AvailableCommandsUpdate(
            AvailableCommandsUpdate::new(vec![AvailableCommand::new("review", "Review")]),
        )));
        submit(&mut chat, "first");
        // A command is a turn of its own; a path that looks like one isn't.
        assert!(submit(&mut chat, "/review").is_empty());
        assert_eq!(
            submit(&mut chat, "/repo is the wrong place"),
            [AppCommand::Steer("/repo is the wrong place".into())]
        );
        assert_eq!(chat.handle_key(key(KeyCode::Esc)), [AppCommand::Cancel]);
        chat.composer.clear();
        assert!(submit(&mut chat, "after all").is_empty());
        assert_eq!(chat.queued.len(), 1);
    }

    #[test]
    fn a_message_too_late_to_steer_starts_the_next_turn_or_waits_for_it() {
        let not_running = || {
            Ok(SteerTurnResponse {
                outcome: SteerOutcome::NotRunning,
                seq: None,
                turn_id: None,
            })
        };
        let mut chat = chat();
        chat.set_steerable(true);
        submit(&mut chat, "first");
        submit(&mut chat, "late");
        chat.handle_agent_event(turn_ended(StopReason::EndTurn));
        assert_eq!(
            chat.steer_answered(&"s1".into(), "late".into(), not_running()),
            [AppCommand::Prompt("late".into())]
        );

        // Another turn started meanwhile: it waits for that one.
        assert!(
            chat.steer_answered(&"s1".into(), "later".into(), not_running())
                .is_empty()
        );
        // So does one the agent couldn't take, saying why.
        let failed = Err(Error::internal_error().data("the agent couldn't take the message"));
        assert!(
            chat.steer_answered(&"s1".into(), "again".into(), failed)
                .is_empty()
        );
        assert!(
            history(&mut chat)
                .iter()
                .any(|line| line.contains("Couldn't steer the turn")),
        );
        assert_eq!(
            chat.handle_agent_event(turn_ended(StopReason::EndTurn)),
            [AppCommand::Prompt("later".into())]
        );
        assert_eq!(queued_texts(&chat), ["again"]);
    }

    fn host_queued(id: &str, text: &str, mine: bool) -> ChatEvent {
        ChatEvent::Queued {
            id: id.into(),
            text: text.into(),
            mine,
        }
    }

    #[test]
    fn with_the_hosts_queue_messages_wait_there_and_the_host_starts_them() {
        let mut chat = chat().with_host_queue(true);
        submit(&mut chat, "first");
        assert_eq!(
            submit(&mut chat, "second"),
            [AppCommand::Enqueue("second".into())]
        );
        // It shows once the Host has it, beside another client's.
        assert!(queued_texts(&chat).is_empty());
        chat.handle_agent_event(host_queued("q1", "second", true));
        chat.handle_agent_event(host_queued("q2", "from the iPad", false));
        assert_eq!(queued_texts(&chat), ["second", "from the iPad"]);
        assert!(rows(&chat, 60).iter().any(|row| row == " ↳ from the iPad"));

        // The turn's end starts nothing here: the Host starts the next, and nobody is told.
        assert_eq!(chat.handle_agent_event(turn_ended(StopReason::EndTurn)), []);
        chat.handle_agent_event(ChatEvent::Unqueued { id: "q1".into() });
        assert_eq!(queued_texts(&chat), ["from the iPad"]);
    }

    #[test]
    fn with_the_hosts_queue_escape_takes_back_only_this_clients_messages() {
        let mut chat = chat().with_host_queue(true);
        submit(&mut chat, "first");
        chat.handle_agent_event(host_queued("q1", "mine", true));
        chat.handle_agent_event(host_queued("q2", "theirs", false));
        chat.handle_agent_event(host_queued("q3", "mine too", true));
        assert_eq!(
            chat.handle_key(key(KeyCode::Esc)),
            [
                AppCommand::Cancel,
                AppCommand::Unqueue(vec!["q1".into(), "q3".into()])
            ]
        );
        assert_eq!(queued_texts(&chat), ["theirs"]);
        chat.unqueued(&["mine".into(), "mine too".into()]);
        assert_eq!(chat.composer.text(), "mine\nmine too");
    }

    #[test]
    fn a_paused_host_queue_says_so_and_queue_starts_it_again() {
        let mut chat = chat().with_host_queue(true);
        assert!(chat.commands.iter().any(|command| command.name == "queue"));
        chat.handle_agent_event(host_queued("q1", "waiting", false));
        chat.handle_agent_event(ChatEvent::QueuePaused(true));
        assert!(
            rows(&chat, 60)
                .iter()
                .any(|row| row == "  queue paused · /queue to carry on"),
            "{:?}",
            rows(&chat, 60)
        );
        assert_eq!(submit(&mut chat, "/queue"), [AppCommand::ResumeQueue]);
        chat.handle_agent_event(ChatEvent::QueuePaused(false));
        assert!(submit(&mut chat, "/queue").is_empty());
        assert!(said(&mut chat).contains("The queue isn't paused"));
    }

    #[test]
    fn messages_kept_while_a_thread_opens_go_to_the_hosts_queue_once_it_has() {
        let mut chat = chat().with_host_queue(true);
        chat.begin_thread("s2".into(), None);
        assert!(submit(&mut chat, "too soon").is_empty());
        assert_eq!(queued_texts(&chat), ["too soon"]);
        assert_eq!(
            chat.send_kept_messages(),
            [AppCommand::Enqueue("too soon".into())]
        );
        assert!(queued_texts(&chat).is_empty());
    }

    #[test]
    fn without_steering_enter_queues_as_before() {
        let mut chat = chat();
        submit(&mut chat, "first");
        chat.handle_paste("second");
        assert!(
            rows(&chat, 60)
                .iter()
                .any(|row| row == "  enter to queue message")
        );
        assert!(chat.handle_key(key(KeyCode::Enter)).is_empty());
        assert_eq!(queued_texts(&chat), ["second"]);
    }

    #[test]
    fn ctrl_c_twice_quits_when_idle() {
        let mut chat = chat();
        let ctrl_c = KeyEvent::new(KeyCode::Char('c'), KeyModifiers::CONTROL);
        assert!(chat.handle_key(ctrl_c).is_empty());
        assert_eq!(chat.handle_key(ctrl_c), [AppCommand::Exit]);
    }

    #[test]
    fn exit_and_ctrl_c_close_the_thread_and_ctrl_d_leaves_it_open() {
        let mut chat = chat();
        assert_eq!(submit(&mut chat, "/exit"), [AppCommand::Exit]);
        assert_eq!(submit(&mut chat, "/quit"), [AppCommand::Exit]);
        let ctrl_d = KeyEvent::new(KeyCode::Char('d'), KeyModifiers::CONTROL);
        assert_eq!(chat.handle_key(ctrl_d), [AppCommand::Quit]);
        // Mid-turn, the turn carries on in the weave Host, which closes the thread after it.
        submit(&mut chat, "do it");
        assert!(submit(&mut chat, "/exit").is_empty());
        let mut chat = chat.with_detach(true);
        assert_eq!(submit(&mut chat, "/exit"), [AppCommand::Exit]);
    }

    #[test]
    fn quitting_closes_a_blank_thread_or_one_done_with_that_can_open_again() {
        let mut chat = chat();
        let s1 = ThreadId::from("s1");
        assert_eq!(chat.thread_to_close(false, false), Some(&s1));
        submit(&mut chat, "hello");
        // Ctrl+D leaves it open.
        assert_eq!(chat.thread_to_close(false, true), None);
        assert_eq!(chat.thread_to_close(true, true), Some(&s1));
        // An agent that can neither load nor resume it couldn't open it again.
        assert_eq!(chat.thread_to_close(true, false), None);
    }

    fn rows(chat: &ChatWidget, width: u16) -> Vec<String> {
        rows_at(chat, width, Instant::now())
    }

    fn rows_at(chat: &ChatWidget, width: u16, now: Instant) -> Vec<String> {
        let area = Rect::new(0, 0, width, chat.desired_height(width));
        let mut buf = Buffer::empty(area);
        chat.render_at(area, &mut buf, now);
        (0..area.height)
            .map(|y| {
                (0..area.width)
                    .map(|x| buf[(x, y)].symbol())
                    .collect::<String>()
                    .trim_end()
                    .to_owned()
            })
            .collect()
    }

    fn permission(id: &str) -> ChatEvent {
        ChatEvent::PermissionRequested(PermissionAsk {
            id: id.to_owned(),
            request: weave_acp_core::schema::RequestPermissionRequest::new(
                "s1",
                ToolCallUpdate::new("t1", ToolCallUpdateFields::new().title("Write a.rs")),
                vec![
                    weave_acp_core::schema::PermissionOption::new(
                        "allow",
                        "Allow",
                        weave_acp_core::schema::PermissionOptionKind::AllowOnce,
                    ),
                    weave_acp_core::schema::PermissionOption::new(
                        "deny",
                        "Deny",
                        weave_acp_core::schema::PermissionOptionKind::RejectOnce,
                    ),
                ],
            ),
        })
    }

    #[test]
    fn a_permission_is_answered_through_the_host() {
        let mut chat = chat();
        submit(&mut chat, "write it");
        chat.handle_agent_event(permission("p1"));
        assert_eq!(
            chat.handle_key(key(KeyCode::Char('1'))),
            [AppCommand::AnswerPermission {
                id: "p1".to_owned(),
                response: RequestPermissionResponse::new(RequestPermissionOutcome::Selected(
                    SelectedPermissionOutcome::new("allow")
                )),
            }]
        );
    }

    #[test]
    fn a_request_another_client_answered_stops_showing() {
        let mut chat = chat();
        submit(&mut chat, "write it");
        chat.handle_agent_event(permission("p1"));
        assert_eq!(
            chat.terminal_title(Instant::now()).chars().next(),
            Some('●')
        );
        chat.handle_agent_event(ChatEvent::RequestResolved {
            id: "p1".to_owned(),
            outcome: Resolution::Answered,
            elsewhere: true,
        });
        // No longer waiting on the user, and the transcript says why.
        assert_ne!(
            chat.terminal_title(Instant::now()).chars().next(),
            Some('●')
        );
        assert!(
            history(&mut chat)
                .iter()
                .any(|line| line.contains("Answered on another client"))
        );
    }

    fn status_of(chat: &ChatWidget) -> (program_status::State, Option<String>) {
        let status = chat.program_status().expect("a thread is open");
        (status.state, status.msg)
    }

    fn elicitation(id: &str, mode: ElicitationMode) -> ChatEvent {
        ChatEvent::ElicitationRequested(ElicitationAsk {
            id: id.to_owned(),
            request: CreateElicitationRequest::new(mode, "Which one?"),
        })
    }

    #[test]
    fn the_program_status_follows_the_turn_and_what_waits_on_the_person() {
        use program_status::Kind;
        use program_status::State;
        let unopened = ChatWidget::new(
            "Agent".into(),
            PathBuf::from("/repo"),
            ThreadAbilities {
                list: true,
                delete: true,
            },
            60,
        );
        assert_eq!(unopened.program_status(), None);
        let mut chat = chat();
        assert_eq!(status_of(&chat), (State::Idle, None));
        submit(&mut chat, "write it");
        assert_eq!(status_of(&chat), (State::Working, None));
        chat.handle_agent_event(permission("p1"));
        let (state, msg) = status_of(&chat);
        assert_eq!(state, State::Blocked(Kind::Permission));
        assert!(msg.is_some_and(|msg| msg.contains("Write a.rs")));
        // Another client answering moves it on, as this one would.
        chat.handle_agent_event(ChatEvent::RequestResolved {
            id: "p1".to_owned(),
            outcome: Resolution::Answered,
            elsewhere: true,
        });
        assert_eq!(status_of(&chat), (State::Working, None));
        let form = ElicitationMode::Form(ElicitationFormMode::new(
            ElicitationSessionScope::new("s1"),
            ElicitationSchema::new().property("name", StringPropertySchema::new(), true),
        ));
        chat.handle_agent_event(elicitation("e1", form));
        assert_eq!(
            status_of(&chat),
            (State::Blocked(Kind::Question), Some("Which one?".into()))
        );
        let url = ElicitationMode::Url(ElicitationUrlMode::new(
            ElicitationSessionScope::new("s1"),
            "u1",
            "https://example.com/login",
        ));
        chat.handle_agent_event(ChatEvent::RequestResolved {
            id: "e1".to_owned(),
            outcome: Resolution::Answered,
            elsewhere: true,
        });
        chat.handle_agent_event(elicitation("e2", url));
        assert_eq!(status_of(&chat).0, State::Blocked(Kind::Auth));
        chat.handle_agent_event(ChatEvent::RequestResolved {
            id: "e2".to_owned(),
            outcome: Resolution::Answered,
            elsewhere: true,
        });
        chat.handle_agent_event(text_chunk("Wrote a.rs"));
        chat.handle_agent_event(turn_ended(StopReason::EndTurn));
        assert_eq!(status_of(&chat), (State::Done, Some("Wrote a.rs".into())));
        // Done until the person is back: typing here, or the terminal's focus.
        chat.handle_key(key(KeyCode::Char('x')));
        assert_eq!(status_of(&chat), (State::Idle, None));
        submit(&mut chat, "again");
        chat.handle_agent_event(turn_ended(StopReason::EndTurn));
        assert_eq!(status_of(&chat).0, State::Done);
        chat.focus_gained();
        assert_eq!(status_of(&chat), (State::Idle, None));
    }

    #[test]
    fn a_turn_the_host_stopped_under_says_it_was_interrupted_even_as_history() {
        for replayed in [true, false] {
            let mut chat = chat();
            if !replayed {
                submit(&mut chat, "write it");
            }
            chat.handle_agent_event(ChatEvent::TurnEnded {
                thread_id: "s1".into(),
                result: Err(errors::interrupted()),
                replayed,
            });
            let history = history(&mut chat);
            assert!(
                history
                    .iter()
                    .any(|line| line.contains(INTERRUPTED) && !line.contains("Turn failed")),
                "{replayed}: {history:?}"
            );
        }
    }

    #[test]
    fn a_cancelled_turn_is_idle_and_a_failed_turn_or_thread_an_error() {
        use program_status::State;
        let mut chat = chat();
        submit(&mut chat, "write it");
        chat.handle_agent_event(turn_ended(StopReason::Cancelled));
        assert_eq!(status_of(&chat), (State::Idle, None));
        submit(&mut chat, "write it");
        chat.handle_agent_event(ChatEvent::TurnEnded {
            thread_id: "s1".into(),
            result: Err(Error::internal_error()),
            replayed: false,
        });
        let (state, msg) = status_of(&chat);
        assert_eq!(state, State::Error);
        assert!(msg.is_some_and(|msg| msg.starts_with("Turn failed")));
        chat.handle_paste("next");
        assert_eq!(status_of(&chat), (State::Idle, None));
        // A turn the replay ends is history.
        chat.handle_agent_event(ChatEvent::TurnEnded {
            thread_id: "s1".into(),
            result: Ok(PromptResponse::new(StopReason::EndTurn)),
            replayed: true,
        });
        assert_eq!(status_of(&chat), (State::Idle, None));
        chat.handle_agent_event(ChatEvent::ThreadEnded {
            thread_id: "s1".into(),
            reason: "the agent exited".into(),
        });
        assert_eq!(
            status_of(&chat),
            (State::Error, Some("Thread ended: the agent exited".into()))
        );
        // It stays an error whatever the person does.
        chat.handle_key(key(KeyCode::Char('x')));
        assert_eq!(status_of(&chat).0, State::Error);
    }

    #[test]
    fn a_turn_cancelled_here_answers_late_requests_as_cancelled() {
        let mut chat = chat();
        submit(&mut chat, "write it");
        assert_eq!(chat.handle_key(key(KeyCode::Esc)), [AppCommand::Cancel]);
        assert_eq!(
            chat.handle_agent_event(permission("p2")),
            [AppCommand::AnswerPermission {
                id: "p2".to_owned(),
                response: RequestPermissionResponse::new(RequestPermissionOutcome::Cancelled),
            }]
        );
    }

    #[test]
    fn a_replayed_turn_is_history_and_a_live_one_from_elsewhere_runs_here() {
        let mut chat = chat();
        let started = |replayed| ChatEvent::TurnStarted {
            thread_id: "s1".into(),
            prompt: vec![ContentBlock::from("from the journal".to_owned())],
            elapsed: Duration::from_secs(1),
            replayed,
            started_by: None,
        };
        let ended = |replayed| ChatEvent::TurnEnded {
            thread_id: "s1".into(),
            result: Ok(PromptResponse::new(StopReason::EndTurn)),
            replayed,
        };
        // Replayed: the prompt and reply show, nothing runs, and nobody is notified.
        assert_eq!(chat.handle_agent_event(started(true)), []);
        chat.handle_agent_event(text_chunk("Done."));
        assert!(!chat.turn_running());
        assert_eq!(chat.handle_agent_event(ended(true)), []);
        let shown = history(&mut chat);
        assert!(
            shown.iter().any(|line| line.contains("from the journal")),
            "{shown:?}"
        );
        // Live, from another client: it runs here too, and its end is news.
        chat.handle_agent_event(started(false));
        assert!(chat.turn_running());
        chat.handle_agent_event(text_chunk("Again."));
        assert_eq!(
            chat.handle_agent_event(ended(false)),
            [AppCommand::Notify("Again.".to_owned())]
        );
        assert!(!chat.turn_running());
    }

    fn key(code: KeyCode) -> KeyEvent {
        KeyEvent::new(code, KeyModifiers::NONE)
    }

    #[test]
    fn embedded_terminals_stream_live_and_commit_with_their_exit() {
        let mut chat = chat();
        submit(&mut chat, "go");
        chat.take_history();
        chat.handle_agent_event(update(SessionUpdate::ToolCall(
            ToolCall::new("t1", "Run tests")
                .kind(ToolKind::Execute)
                .status(ToolCallStatus::InProgress)
                .content(vec![ToolCallContent::Terminal(Terminal::new("term-1"))]),
        )));
        chat.handle_agent_event(ChatEvent::TerminalOutput {
            terminal_id: "term-1".into(),
            text: "\x1b[32mok\x1b[0m 1\n".into(),
        });
        assert!(rows(&chat, 60).contains(&"  └ ok 1".to_owned()));

        chat.handle_agent_event(ChatEvent::TerminalExited {
            terminal_id: "term-1".into(),
            status: TerminalExitStatus::new().exit_code(1),
        });
        chat.handle_agent_event(update(SessionUpdate::ToolCallUpdate(ToolCallUpdate::new(
            "t1",
            ToolCallUpdateFields::new().status(ToolCallStatus::Failed),
        ))));
        // Finished, it stays live until the next entry, then commits with its output.
        assert!(history(&mut chat).is_empty());
        chat.handle_agent_event(text_chunk("It failed.\n"));
        assert_eq!(
            history(&mut chat),
            ["", "• Run tests", "  └ ok 1", "", "• It failed."]
        );
    }

    #[test]
    fn a_slash_command_chosen_with_enter_sends_from_the_vim_composer() {
        let mut chat = vim_chat(None);
        chat.handle_agent_event(update(SessionUpdate::AvailableCommandsUpdate(
            AvailableCommandsUpdate::new(vec![AvailableCommand::new("plan", "Make a plan")]),
        )));
        type_text(&mut chat, "/pl");
        assert_eq!(
            chat.handle_key(key(KeyCode::Enter)),
            [AppCommand::Prompt("/plan".into())]
        );
    }

    #[test]
    fn slash_commands_complete_from_the_agents_list() {
        let mut chat = chat();
        chat.handle_agent_event(update(SessionUpdate::AvailableCommandsUpdate(
            AvailableCommandsUpdate::new(vec![
                AvailableCommand::new("plan", "Make a plan"),
                AvailableCommand::new("run", "Run a command").input(
                    AvailableCommandInput::Unstructured(UnstructuredCommandInput::new(
                        "shell command",
                    )),
                ),
            ]),
        )));
        chat.handle_paste("/ru");
        assert!(
            rows(&chat, 60)
                .iter()
                .any(|row| row.starts_with("› /run") && row.ends_with("Run a command"))
        );

        // Tab completes and the command's input hint appears.
        assert!(chat.handle_key(key(KeyCode::Tab)).is_empty());
        assert_eq!(chat.composer.text(), "/run ");
        assert!(rows(&chat, 60).contains(&"› /run shell command".to_owned()));

        // A command without input is sent as soon as it is chosen.
        chat.composer.clear();
        chat.handle_paste("/pl");
        assert_eq!(
            chat.handle_key(key(KeyCode::Enter)),
            [AppCommand::Prompt("/plan".into())]
        );
    }

    #[test]
    fn shift_tab_cycles_the_mode_and_results_are_announced() {
        let options = vec![
            SessionConfigOption::select(
                "mode",
                "Mode",
                "ask",
                vec![
                    SessionConfigSelectOption::new("ask", "Ask"),
                    SessionConfigSelectOption::new("code", "Code"),
                ],
            )
            .category(SessionConfigOptionCategory::Mode),
        ];
        let mut chat = chat_with(options);
        let change =
            SettingChange::ConfigOption("mode".into(), SessionConfigOptionValue::value_id("code"));
        assert_eq!(
            chat.handle_key(key(KeyCode::BackTab)),
            [AppCommand::ChangeSetting(change.clone())]
        );

        let updated = vec![
            SessionConfigOption::select(
                "mode",
                "Mode",
                "code",
                vec![
                    SessionConfigSelectOption::new("ask", "Ask"),
                    SessionConfigSelectOption::new("code", "Code"),
                ],
            )
            .category(SessionConfigOptionCategory::Mode),
        ];
        chat.setting_changed(change, Ok(Some(updated)));
        // The transcript announces it, and the footer shows the new mode.
        assert_eq!(history(&mut chat), ["• Mode set to Code"]);
        let footer = rows(&chat, 80).pop().unwrap_or_default();
        assert!(
            footer.starts_with("  Agent · Code  ") && footer.ends_with("  ⌃o Settings"),
            "{footer}"
        );
    }

    #[test]
    fn ctrl_o_opens_settings_that_stay_open_as_choices_apply() {
        let options = vec![SessionConfigOption::boolean("verbose", "Verbose", false)];
        let mut chat = chat_with(options);
        assert!(
            chat.handle_key(KeyEvent::new(KeyCode::Char('o'), KeyModifiers::CONTROL))
                .is_empty()
        );
        assert!(rows(&chat, 60).iter().any(|row| row == "› Verbose  off"));
        let change =
            SettingChange::ConfigOption("verbose".into(), SessionConfigOptionValue::boolean(true));
        assert_eq!(
            chat.handle_key(key(KeyCode::Enter)),
            [AppCommand::ChangeSetting(change.clone())]
        );
        // Still open, and showing the change once the agent confirms it.
        let confirmed = vec![SessionConfigOption::boolean("verbose", "Verbose", true)];
        chat.setting_changed(change, Ok(Some(confirmed)));
        assert!(rows(&chat, 60).iter().any(|row| row == "› Verbose  on"));
        assert!(chat.handle_key(key(KeyCode::Esc)).is_empty());
        assert!(chat.settings.is_none());
    }

    #[test]
    fn the_footer_carries_the_status_line_and_context() {
        let options = vec![SessionConfigOption::boolean("verbose", "Verbose", false)];
        let mut chat = chat_with(options);
        chat.context = Some((25, 100));
        let footer = chat.footer(60, Instant::now()).to_string();
        assert!(footer.starts_with("  Agent · 25%  "), "{footer}");
        assert!(footer.trim_end().ends_with("  ⌃o Settings"), "{footer}");

        chat.status_items.clear();
        let footer = chat.footer(60, Instant::now()).to_string();
        assert!(
            footer.starts_with("  ? for shortcuts  ")
                && footer.trim_end().ends_with("  ⌃o Settings"),
            "{footer}"
        );
    }

    #[test]
    fn fast_mode_joins_the_reasoning_level() {
        let level = |current: &'static str| {
            SessionConfigOption::select(
                "effort",
                "Reasoning effort",
                current,
                vec![
                    SessionConfigSelectOption::new("low", "Low"),
                    SessionConfigSelectOption::new("high", "High"),
                ],
            )
            .category(SessionConfigOptionCategory::ThoughtLevel)
        };
        let fast = |on: bool| {
            SessionConfigOption::boolean("fast-mode", "Fast mode", on)
                .category(SessionConfigOptionCategory::ModelConfig)
        };
        let reasoning = |options| chat_with(options).status_values().reasoning;
        assert_eq!(
            reasoning(vec![level("high"), fast(true)]).as_deref(),
            Some("High fast")
        );
        assert_eq!(
            reasoning(vec![level("high"), fast(false)]).as_deref(),
            Some("High")
        );
        assert_eq!(reasoning(vec![fast(true)]).as_deref(), Some("fast"));
        assert_eq!(reasoning(Vec::new()), None);
    }

    #[test]
    fn question_mark_opens_the_shortcuts_and_any_key_closes_them() {
        let mut chat = chat();
        assert!(chat.handle_key(key(KeyCode::Char('?'))).is_empty());
        let shown = rows(&chat, 80);
        assert!(shown.iter().any(|row| row.trim() == "Keyboard shortcuts"));
        assert_eq!(shown.last().map(|row| row.trim()), Some("? / esc close"));
        chat.handle_key(key(KeyCode::Esc));
        assert!(
            !rows(&chat, 80)
                .iter()
                .any(|row| row.trim() == "Keyboard shortcuts")
        );
        assert!(chat.composer.is_empty());

        // With a draft, `?` is just text.
        chat.handle_paste("why");
        chat.handle_key(key(KeyCode::Char('?')));
        assert_eq!(chat.composer.text(), "why?");
    }

    #[test]
    fn thought_headings_name_the_work_in_progress() {
        let mut chat = chat();
        submit(&mut chat, "go");
        chat.handle_agent_event(update(SessionUpdate::AgentThoughtChunk(ContentChunk::new(
            "**Inspecting the parser**\n\nLooking at tokens.".into(),
        ))));
        assert!(
            rows_at(&chat, 60, chat.turn.as_ref().unwrap().started)
                .iter()
                .any(|row| row.starts_with("• Inspecting the parser (0s • esc to interrupt)"))
        );
    }

    #[test]
    fn events_from_other_threads_are_ignored() {
        let mut chat = chat();
        chat.handle_agent_event(ChatEvent::SessionUpdate(SessionNotification::new(
            "elsewhere",
            SessionUpdate::AgentMessageChunk(ContentChunk::new("stray\n".into())),
        )));
        assert!(history(&mut chat).is_empty());
    }

    #[test]
    fn loading_a_thread_replays_its_history_under_a_heading() {
        let mut chat = chat();
        chat.take_history();
        chat.begin_thread("s2".into(), Some("Fix the build"));
        for update in [
            SessionUpdate::UserMessageChunk(ContentChunk::new("fix it".into())),
            SessionUpdate::AgentMessageChunk(ContentChunk::new("Done.".into())),
        ] {
            chat.handle_agent_event(ChatEvent::SessionUpdate(SessionNotification::new(
                "s2", update,
            )));
        }
        chat.thread_ready(OpenedThread {
            thread_id: "s2".into(),
            modes: None,
            config_options: Vec::new(),
            reopened: Some(Reopened::Loaded),
            notices: Vec::new(),
            mcp_servers: Vec::new(),
            title: None,
            successor: None,
        });
        assert_eq!(
            history(&mut chat),
            [
                "• Thread: Fix the build",
                "",
                "",
                "› fix it",
                "",
                "",
                "• Done."
            ]
        );
        assert_eq!(
            submit(&mut chat, "next"),
            [AppCommand::Prompt("next".into())]
        );
    }

    #[test]
    fn a_new_thread_is_marked_in_the_transcript_but_left_untitled() {
        let mut chat = chat();
        chat.handle_agent_event(text_chunk("Done."));
        chat.handle_agent_event(turn_ended(StopReason::EndTurn));
        chat.take_history();
        chat.thread_ready(OpenedThread {
            thread_id: "s2".into(),
            modes: None,
            config_options: Vec::new(),
            reopened: None,
            notices: Vec::new(),
            mcp_servers: Vec::new(),
            title: None,
            successor: None,
        });
        assert_eq!(history(&mut chat), ["", "• Thread: new thread"]);
        let footer = rows(&chat, 80).pop().unwrap_or_default();
        assert!(!footer.contains("new thread"), "{footer}");
        assert_eq!(chat.terminal_title(Instant::now()), "repo");
    }

    #[test]
    fn replays_show_tool_calls_whose_ids_were_seen_in_another_thread() {
        let mut chat = chat();
        let finished = || {
            SessionUpdate::ToolCall(
                ToolCall::new("call-1", "Run it")
                    .kind(ToolKind::Execute)
                    .status(ToolCallStatus::Completed),
            )
        };
        chat.handle_agent_event(update(finished()));
        chat.begin_thread("s2".into(), None);
        assert_eq!(history(&mut chat), ["• Run it"]);

        chat.handle_agent_event(ChatEvent::SessionUpdate(SessionNotification::new(
            "s2",
            finished(),
        )));
        chat.thread_ready(OpenedThread {
            thread_id: "s2".into(),
            modes: None,
            config_options: Vec::new(),
            reopened: Some(Reopened::Loaded),
            notices: Vec::new(),
            mcp_servers: Vec::new(),
            title: None,
            successor: None,
        });
        assert_eq!(history(&mut chat), ["", "• Run it"]);
    }

    #[test]
    fn replayed_messages_with_different_ids_stay_separate() {
        let mut chat = chat();
        for (id, text) in [("u1", "first"), ("u2", "second")] {
            let chunk = ContentChunk::new(text.into())
                .message_id(weave_acp_core::schema::MessageId::new(id));
            chat.handle_agent_event(update(SessionUpdate::UserMessageChunk(chunk)));
        }
        chat.handle_agent_event(text_chunk("reply"));
        // The reply is still streaming, so it stays live; the user messages were committed apart.
        assert_eq!(
            history(&mut chat),
            ["", "› first", "", "", "", "› second", ""]
        );
    }

    #[test]
    fn prompts_wait_while_a_thread_loads() {
        let mut chat = chat();
        chat.begin_thread("s2".into(), None);
        assert!(submit(&mut chat, "too soon").is_empty());
        assert_eq!(chat.queued.len(), 1);
    }

    #[test]
    fn ctrl_r_opens_the_picker_and_choosing_opens_that_thread() {
        let mut chat = chat();
        let ctrl_r = KeyEvent::new(KeyCode::Char('r'), KeyModifiers::CONTROL);
        assert_eq!(
            chat.handle_key(ctrl_r),
            [AppCommand::ListThreads {
                all_directories: false,
                cursor: None
            }]
        );
        chat.threads_listed(
            Ok(weave_host_protocol::threads::ListThreadsResponse {
                threads: vec![crate::thread_picker::listing(
                    SessionInfo::new("s9", "/repo").title("Earlier work".to_owned()),
                )],
                next_cursor: None,
            }),
            false,
        );
        assert!(
            rows(&chat, 60)
                .iter()
                .any(|row| row.starts_with("› Earlier work"))
        );
        assert_eq!(
            chat.handle_key(key(KeyCode::Enter)),
            [AppCommand::OpenThread {
                target: ThreadTarget::Existing("s9".into()),
                title: Some("Earlier work".into()),
                cwd: Some(PathBuf::from("/repo")),
            }]
        );
    }

    #[test]
    fn a_failed_open_returns_to_the_previous_thread() {
        let mut chat = chat();
        chat.begin_thread("s2".into(), Some("Broken"));
        chat.thread_failed(&Error::internal_error(), Some("s1".into()));
        assert_eq!(chat.active_thread(), Some(&ThreadId::from("s1")));
    }

    #[test]
    fn viewport_shows_running_tool_calls_and_the_composer() {
        let mut chat = chat();
        submit(&mut chat, "go");
        chat.take_history();
        chat.handle_agent_event(update(SessionUpdate::ToolCall(
            ToolCall::new("t1", "Run tests")
                .kind(ToolKind::Execute)
                .status(ToolCallStatus::InProgress),
        )));

        let rows = rows_at(&chat, 60, chat.turn.as_ref().unwrap().started);
        // The bullet animates while the call runs.
        assert!(rows[1].ends_with(" Run tests"), "{rows:?}");
        assert!(
            rows[3].starts_with("• Working (0s • esc to interrupt)"),
            "{rows:?}"
        );
        assert_eq!(rows[5], "›");
    }

    fn fullscreen_chat() -> ChatWidget {
        let abilities = ThreadAbilities {
            list: true,
            delete: true,
        };
        let mut chat =
            ChatWidget::new("Agent".into(), PathBuf::from("/repo"), abilities, 40).fullscreen();
        chat.thread_ready(OpenedThread {
            thread_id: "s1".into(),
            modes: None,
            config_options: Vec::new(),
            reopened: None,
            notices: Vec::new(),
            mcp_servers: Vec::new(),
            title: None,
            successor: None,
        });
        chat
    }

    fn screen_rows(chat: &ChatWidget, width: u16, height: u16) -> Vec<String> {
        screen_rows_at(chat, width, height, Instant::now())
    }

    fn screen_rows_at(chat: &ChatWidget, width: u16, height: u16, now: Instant) -> Vec<String> {
        let area = Rect::new(0, 0, width, height);
        let mut buf = Buffer::empty(area);
        chat.render_screen_at(area, &mut buf, now);
        (0..height)
            .map(|y| {
                (0..width)
                    .map(|x| buf[(x, y)].symbol())
                    .collect::<String>()
                    .trim_end()
                    .to_owned()
            })
            .collect()
    }

    fn reply(chat: &mut ChatWidget, id: &str, text: &str) {
        let chunk =
            ContentChunk::new(text.into()).message_id(weave_acp_core::schema::MessageId::new(id));
        chat.handle_agent_event(update(SessionUpdate::AgentMessageChunk(chunk)));
    }

    #[test]
    fn fullscreen_keeps_the_transcript_out_of_scrollback_and_reflows_it() {
        let mut chat = fullscreen_chat();
        submit(&mut chat, "go");
        reply(&mut chat, "m1", &"word ".repeat(30));
        chat.handle_agent_event(turn_ended(StopReason::EndTurn));
        assert!(chat.take_history().is_empty());

        let count = |rows: Vec<String>| rows.iter().filter(|row| row.contains("word")).count();
        assert!(count(screen_rows(&chat, 30, 20)) > count(screen_rows(&chat, 60, 20)));
    }

    #[test]
    fn escape_returns_to_the_newest_output_before_it_interrupts() {
        let mut chat = fullscreen_chat();
        submit(&mut chat, "go");
        for n in 1..=12 {
            reply(&mut chat, &format!("m{n}"), &format!("reply {n}"));
        }
        assert!(screen_rows(&chat, 40, 10).contains(&"• reply 12".to_owned()));

        chat.handle_key(key(KeyCode::PageUp));
        let rows = screen_rows(&chat, 40, 10);
        assert!(!rows.contains(&"• reply 12".to_owned()), "{rows:?}");
        assert!(rows.iter().any(|row| row.contains("esc for latest")));

        assert_eq!(chat.handle_key(key(KeyCode::Esc)), []);
        assert!(screen_rows(&chat, 40, 10).contains(&"• reply 12".to_owned()));
        assert_eq!(chat.handle_key(key(KeyCode::Esc)), [AppCommand::Cancel]);
    }

    #[test]
    fn dragging_over_the_transcript_copies_the_selection() {
        let mut chat = fullscreen_chat();
        reply(&mut chat, "m1", "copy me");
        screen_rows(&chat, 40, 10);
        let mouse = |kind, column| MouseEvent {
            kind,
            column,
            row: 1,
            modifiers: KeyModifiers::NONE,
        };
        let left = crossterm::event::MouseButton::Left;
        use crossterm::event::MouseEventKind;
        chat.handle_mouse(mouse(MouseEventKind::Down(left), 2));
        chat.handle_mouse(mouse(MouseEventKind::Drag(left), 8));
        assert_eq!(
            chat.handle_mouse(mouse(MouseEventKind::Up(left), 8)),
            [AppCommand::Copy("copy me".into())]
        );
        assert!(
            screen_rows(&chat, 40, 10)
                .iter()
                .any(|row| row.trim() == "Copied 7 characters")
        );
    }

    #[test]
    fn fullscreen_shows_one_thread_and_a_failed_switch_restores_the_last() {
        let mut chat = fullscreen_chat();
        chat.push_header(None, &[]);
        submit(&mut chat, "first thread");
        chat.handle_agent_event(turn_ended(StopReason::EndTurn));

        chat.begin_thread("s2".into(), Some("Other"));
        let rows = screen_rows(&chat, 40, 24);
        assert!(
            rows.iter().any(|row| row.starts_with("  >_ weave")),
            "{rows:?}"
        );
        assert!(rows.contains(&"• Thread: Other".to_owned()));
        assert!(!rows.contains(&"› first thread".to_owned()));

        chat.thread_failed(&Error::internal_error(), Some("s1".into()));
        let rows = screen_rows(&chat, 40, 24);
        assert!(rows.contains(&"› first thread".to_owned()), "{rows:?}");
        assert!(!rows.contains(&"• Thread: Other".to_owned()));
        assert_eq!(chat.resumable_thread(), Some(&ThreadId::from("s1")));
    }

    /// A finished command that printed ten lines.
    fn ten_line_command(chat: &mut ChatWidget) {
        chat.handle_agent_event(update(SessionUpdate::ToolCall(
            ToolCall::new("t1", "seq 1 10")
                .kind(ToolKind::Execute)
                .status(ToolCallStatus::InProgress)
                .raw_input(serde_json::json!({"command": "seq 1 10"}))
                .content(vec![ToolCallContent::Terminal(Terminal::new("term"))]),
        )));
        chat.handle_agent_event(ChatEvent::TerminalOutput {
            terminal_id: "term".into(),
            text: "1\n2\n3\n4\n5\n6\n7\n8\n9\n10\n".into(),
        });
        chat.handle_agent_event(update(SessionUpdate::ToolCallUpdate(ToolCallUpdate::new(
            "t1",
            ToolCallUpdateFields::new().status(ToolCallStatus::Completed),
        ))));
        chat.handle_agent_event(turn_ended(StopReason::EndTurn));
    }

    #[test]
    fn ctrl_t_shows_the_full_transcript_and_back() {
        let mut chat = fullscreen_chat();
        submit(&mut chat, "count");
        ten_line_command(&mut chat);
        // The lone call folds into its run's row. Opened, the run shows the call's card, and the
        // card clicked open shows the call as drawn compactly.
        let compact = screen_rows(&chat, 60, 30);
        let run = row_starting(&compact, "• Ran 1 command");
        assert!(
            !compact.iter().any(|row| row.contains("seq 1 10")),
            "{compact:#?}"
        );
        click_at(&mut chat, 6, run);
        let opened = screen_rows(&chat, 60, 30);
        let card = row_starting(&opened, "• seq 1 10 ");
        assert!(opened[card].ends_with(" completed"), "{opened:#?}");
        assert!(!opened.iter().any(|row| row.contains("+7 lines")));
        click_at(&mut chat, 6, card);
        let open = screen_rows(&chat, 60, 30);
        assert_eq!(open[card + 1], "• Ran seq 1 10", "{open:#?}");
        assert!(
            open.iter()
                .any(|row| row.trim() == "+7 lines (⌃t to view transcript)")
        );
        click_at(&mut chat, 6, card);
        assert_eq!(screen_rows(&chat, 60, 30), opened);
        click_at(&mut chat, 6, run);
        assert_eq!(screen_rows(&chat, 60, 30), compact);

        let ctrl_t = KeyEvent::new(KeyCode::Char('t'), KeyModifiers::CONTROL);
        assert!(chat.handle_key(ctrl_t).is_empty());
        let full = screen_rows(&chat, 60, 30);
        assert!(full.iter().any(|row| row.trim() == "10"), "{full:?}");
        assert!(
            full.iter()
                .any(|row| row.trim() == "Full transcript · ⌃t to return")
        );

        chat.handle_key(ctrl_t);
        assert_eq!(screen_rows(&chat, 60, 30), compact);
    }

    /// A command the agent ran, finished, with `output` as its text.
    fn ran(id: &str, command: &str, output: &str) -> ChatEvent {
        update(SessionUpdate::ToolCall(
            ToolCall::new(id.to_owned(), command)
                .kind(ToolKind::Execute)
                .status(ToolCallStatus::Completed)
                .raw_input(serde_json::json!({ "command": command }))
                .content(vec![ContentBlock::from(output.to_owned()).into()]),
        ))
    }

    fn click_at(chat: &mut ChatWidget, column: u16, row: usize) -> Vec<AppCommand> {
        use crossterm::event::MouseButton;
        use crossterm::event::MouseEventKind;
        let row = u16::try_from(row).unwrap_or_default();
        let mouse = |kind| MouseEvent {
            kind,
            column,
            row,
            modifiers: KeyModifiers::NONE,
        };
        chat.handle_mouse(mouse(MouseEventKind::Down(MouseButton::Left)));
        chat.handle_mouse(mouse(MouseEventKind::Up(MouseButton::Left)))
    }

    fn row_starting(rows: &[String], text: &str) -> usize {
        rows.iter()
            .position(|row| row.starts_with(text))
            .unwrap_or_else(|| panic!("no row starts with {text:?}: {rows:#?}"))
    }

    #[test]
    fn a_click_opens_and_closes_a_run_and_a_drag_over_it_still_copies() {
        let mut chat = fullscreen_chat();
        submit(&mut chat, "check");
        chat.handle_agent_event(ran("t1", "cargo fmt", "formatted"));
        chat.handle_agent_event(ran("t2", "cargo test", "a needle in the output"));
        reply(&mut chat, "m1", "All good.");
        chat.handle_agent_event(turn_ended(StopReason::EndTurn));
        let closed = screen_rows(&chat, 40, 20);
        let row = row_starting(&closed, "• Ran 2 commands · ");
        assert!(!closed.iter().any(|row| row.contains("cargo fmt")));

        // Opened, its calls show under it as their cards, and it stays where it was.
        assert!(click_at(&mut chat, 6, row).is_empty());
        let open = screen_rows(&chat, 40, 20);
        assert_eq!(open[row], closed[row]);
        assert!(open[row + 2].starts_with("• cargo fmt "), "{open:#?}");
        assert!(open[row + 2].ends_with(" completed"), "{open:#?}");
        // A card opens to the call as drawn, and closes again.
        click_at(&mut chat, 6, row + 2);
        let call = screen_rows(&chat, 40, 20);
        assert_eq!(call[row + 3..row + 5], ["• Ran cargo fmt", "  └ formatted"]);
        click_at(&mut chat, 6, row + 2);
        assert_eq!(screen_rows(&chat, 40, 20), open);
        // Elsewhere, a click does nothing; on the run's row again, it closes the run.
        let message = row_starting(&open, "• All good.");
        click_at(&mut chat, 6, message);
        assert_eq!(screen_rows(&chat, 40, 20), open);
        click_at(&mut chat, 6, row);
        assert_eq!(screen_rows(&chat, 40, 20), closed);

        // A drag over the row selects it, without opening it.
        use crossterm::event::MouseButton;
        use crossterm::event::MouseEventKind;
        let at = |kind, column| MouseEvent {
            kind,
            column,
            row: u16::try_from(row).unwrap_or_default(),
            modifiers: KeyModifiers::NONE,
        };
        let left = MouseButton::Left;
        chat.handle_mouse(at(MouseEventKind::Down(left), 2));
        chat.handle_mouse(at(MouseEventKind::Drag(left), 15));
        assert_eq!(
            chat.handle_mouse(at(MouseEventKind::Up(left), 15)),
            [AppCommand::Copy("Ran 2 commands".into())]
        );
        assert!(
            !screen_rows(&chat, 40, 20)
                .iter()
                .any(|row| row.contains("cargo fmt"))
        );

        // Find searches the full transcript, where every run is open.
        chat.handle_key(key(KeyCode::F(3)));
        for ch in "needle".chars() {
            chat.handle_key(key(KeyCode::Char(ch)));
        }
        let found = screen_rows(&chat, 40, 20);
        assert!(
            found
                .iter()
                .any(|row| row.contains("a needle in the output")),
            "{found:#?}"
        );
    }

    #[test]
    fn the_rex_transcript_pane_marks_where_each_prompt_starts_and_nothing_else_does() {
        let prompt = |chat: &mut ChatWidget| {
            history(chat);
            chat.handle_agent_event(update(SessionUpdate::UserMessageChunk(ContentChunk::new(
                "look at this\n".into(),
            ))));
            chat.handle_agent_event(text_chunk("Looking."));
            chat.handle_agent_event(turn_ended(StopReason::EndTurn));
            chat.take_history()
        };
        let written = prompt(&mut chat().with_part(ThreadPart::Transcript));
        let marked: Vec<usize> = (0..written.len()).filter(|&i| written[i].prompt).collect();
        assert_eq!(marked.len(), 1, "{written:#?}");
        // The mark is on the block's first row, and the new line it was sent with shows no row.
        let rows: Vec<String> = written.iter().map(|row| row.line.to_string()).collect();
        assert_eq!(rows[marked[0] + 1], "› look at this", "{rows:#?}");
        assert_eq!(rows[marked[0] + 2], "", "{rows:#?}");
        // A pane that reports program status writes no marks.
        let whole = prompt(&mut chat());
        assert!(!whole.iter().any(|row| row.prompt));
    }

    #[test]
    fn the_rex_transcript_pane_folds_each_run_and_writes_its_row_once_it_ends() {
        let mut composer = chat().with_part(ThreadPart::Composer);
        let mut chat = chat().with_part(ThreadPart::Transcript);
        for chat in [&mut chat, &mut composer] {
            history(chat);
            submit(chat, "check");
            chat.handle_agent_event(ran("t1", "cargo fmt", "formatted"));
            chat.handle_agent_event(update(SessionUpdate::ToolCall(
                ToolCall::new("t2", "cargo test")
                    .kind(ToolKind::Execute)
                    .status(ToolCallStatus::InProgress)
                    .raw_input(serde_json::json!({ "command": "cargo test" })),
            )));
        }
        // While it runs, the transcript pane draws nothing of it: the composer pane's status
        // line says what it's doing.
        let live = rows(&chat, 60);
        assert!(
            !live
                .iter()
                .any(|row| row.contains("Working") || row.contains("cargo")),
            "{live:#?}"
        );
        // Compare widths at the same instant, before the bullet blinks.
        let started = composer.turn.as_ref().unwrap().started;
        let status = rows_at(&composer, 60, started);
        assert!(
            status
                .iter()
                .any(|row| row.starts_with("• Working (0s • esc to interrupt) · cargo test")),
            "{status:#?}"
        );
        // A step too long for the pane is cut to it.
        let narrow = rows_at(&composer, 40, started);
        assert!(
            narrow
                .iter()
                .any(|row| row.starts_with("• Working (0s • esc to interrupt) · car…")),
            "{narrow:#?}"
        );
        // Scrollback gets nothing of it while it lasts.
        let written = history(&mut chat);
        assert!(
            !written.iter().any(|row| row.contains("cargo")),
            "{written:#?}"
        );

        chat.handle_agent_event(update(SessionUpdate::ToolCallUpdate(ToolCallUpdate::new(
            "t2",
            ToolCallUpdateFields::new().status(ToolCallStatus::Completed),
        ))));
        reply(&mut chat, "m1", "All good.");
        chat.handle_agent_event(turn_ended(StopReason::EndTurn));
        // What the agent says ends the run, which scrollback gets as its row alone.
        let written = history(&mut chat);
        let row = row_starting(&written, "• Ran 2 commands · ");
        assert!(
            !written.iter().any(|row| row.contains("formatted")),
            "{written:#?}"
        );
        assert!(
            written[row + 1..]
                .iter()
                .any(|row| row.contains("All good.")),
            "{written:#?}"
        );
    }

    #[test]
    fn the_rex_composer_pane_draws_from_the_bottom_and_keeps_a_row_for_the_status() {
        let mut chat = chat().with_part(ThreadPart::Composer);
        let idle = chat.desired_height(60);
        assert_eq!(chat.pane_rows(60), idle + 1);
        let area = Rect::new(0, 0, 60, idle + 4);
        let mut buf = Buffer::empty(area);
        chat.render(area, &mut buf);
        let row = |y: u16| {
            (0..60)
                .map(|x| buf[(x, y)].symbol())
                .collect::<String>()
                .trim_end()
                .to_owned()
        };
        assert_eq!(row(0), "");
        assert!(
            row(area.height - 1).starts_with("  Agent"),
            "{}",
            row(area.height - 1)
        );

        // The row kept for it takes the turn's status, so the pane stays the same size.
        submit(&mut chat, "go");
        assert_eq!(chat.desired_height(60), idle + 1);
        assert_eq!(chat.pane_rows(60), idle + 1);
        // A long draft in the Vim composer takes its most rows, whatever the pane's height.
        let mut vim = vim_chat(None).with_part(ThreadPart::Composer);
        vim.set_size(60, 5);
        vim.handle_paste(&"line\n".repeat(30));
        assert!(vim.composer.is_vim());
        assert!(vim.pane_rows(60) > 12, "{}", vim.pane_rows(60));
        // Find is the details' too.
        assert_eq!(
            chat.handle_key(key(KeyCode::F(3))),
            [AppCommand::ShowDetail]
        );
    }

    #[test]
    fn ctrl_t_asks_for_the_details_in_the_composer_pane_and_closes_them_in_theirs() {
        let ctrl_t = KeyEvent::new(KeyCode::Char('t'), KeyModifiers::CONTROL);
        let mut composer = chat().with_part(ThreadPart::Composer);
        assert_eq!(composer.handle_key(ctrl_t), [AppCommand::ShowDetail]);
        assert!(!composer.pager_open());

        // The details open on the pager, and write nothing to scrollback.
        let mut detail = chat().with_part(ThreadPart::Detail);
        assert!(detail.pager_open());
        detail.handle_agent_event(ran("t1", "cargo fmt", "formatted"));
        assert!(history(&mut detail).is_empty());
        detail.handle_key(ctrl_t);
        assert!(!detail.pager_open());
    }

    #[test]
    fn the_running_turns_row_opens_and_stays_open_once_its_run_ends() {
        let mut chat = fullscreen_chat();
        submit(&mut chat, "check");
        chat.handle_agent_event(ran("t1", "cargo fmt", "formatted"));
        chat.handle_agent_event(update(SessionUpdate::ToolCall(
            ToolCall::new("t2", "cargo test")
                .kind(ToolKind::Execute)
                .status(ToolCallStatus::InProgress)
                .raw_input(serde_json::json!({ "command": "cargo test" })),
        )));
        let working = screen_rows(&chat, 40, 20);
        // The bullet pulses, and the status line below says "Working" too.
        let row = working
            .iter()
            .position(|row| row.ends_with(" Working · 0s · cargo test"))
            .unwrap_or_else(|| panic!("{working:#?}"));
        assert!(!working.iter().any(|row| row.contains("cargo fmt")));

        click_at(&mut chat, 6, row);
        let open = screen_rows(&chat, 40, 20);
        assert_eq!(open[row], working[row]);
        assert!(open[row + 2].starts_with("• cargo fmt "), "{open:#?}");
        assert!(open[row + 4].ends_with(" in progress"), "{open:#?}");
        // The call still running opens too.
        click_at(&mut chat, 6, row + 4);
        let running = screen_rows(&chat, 40, 20);
        assert!(
            running[row + 5].ends_with(" Running cargo test"),
            "{running:#?}"
        );

        chat.handle_agent_event(update(SessionUpdate::ToolCallUpdate(ToolCallUpdate::new(
            "t2",
            ToolCallUpdateFields::new().status(ToolCallStatus::Completed),
        ))));
        reply(&mut chat, "m1", "All good.");
        chat.handle_agent_event(turn_ended(StopReason::EndTurn));
        chat.handle_key(key(KeyCode::Esc));
        // Both stay open once committed, the run and the call opened in it.
        let done = screen_rows(&chat, 40, 24);
        let row = row_starting(&done, "• Ran 2 commands · ");
        assert!(done[row + 2].starts_with("• cargo fmt "), "{done:#?}");
        assert!(done[row + 4].ends_with(" completed"), "{done:#?}");
        assert_eq!(done[row + 5], "• Ran cargo test", "{done:#?}");
    }

    #[test]
    fn ctrl_t_inline_opens_a_pager_that_esc_closes() {
        let mut chat = chat();
        submit(&mut chat, "count");
        chat.handle_agent_event(text_chunk("Counted."));
        ten_line_command(&mut chat);
        chat.handle_key(KeyEvent::new(KeyCode::Char('t'), KeyModifiers::CONTROL));
        assert!(chat.pager_open());

        let area = Rect::new(0, 0, 60, 30);
        let mut buf = Buffer::empty(area);
        chat.render_pager(area, &mut buf);
        let rows: Vec<String> = (0..area.height)
            .map(|y| {
                (0..area.width)
                    .map(|x| buf[(x, y)].symbol())
                    .collect::<String>()
                    .trim_end()
                    .to_owned()
            })
            .collect();
        assert!(rows[0].starts_with("─ Transcript ─"));
        assert!(rows.iter().any(|row| row.trim() == "10"), "{rows:?}");
        assert!(
            rows.iter().any(|row| row.starts_with("• Counted.")),
            "{rows:?}"
        );

        // Keys scroll the pager and don't reach the composer; Esc closes it.
        chat.handle_key(key(KeyCode::Char('x')));
        assert!(chat.composer.is_empty());
        chat.handle_key(key(KeyCode::Esc));
        assert!(!chat.pager_open());
    }

    #[test]
    fn a_compaction_shows_in_the_status_then_in_the_transcript() {
        use weave_acp_core::schema::CompactionStatus;
        use weave_acp_core::schema::CompactionSummaryChunk;

        let mut chat = fullscreen_chat();
        submit(&mut chat, "go");
        reply(&mut chat, "m1", "Before.");
        chat.handle_agent_event(update(SessionUpdate::CompactionUpdate(
            CompactionUpdate::new("c1", CompactionStatus::InProgress),
        )));
        chat.handle_agent_event(update(SessionUpdate::CompactionSummaryChunk(
            CompactionSummaryChunk::new("c1", "Kept: the parser work.".into()),
        )));
        // A chunk for a compaction never started is dropped.
        chat.handle_agent_event(update(SessionUpdate::CompactionSummaryChunk(
            CompactionSummaryChunk::new("c9", "stray".into()),
        )));
        let started = chat
            .compactions
            .iter()
            .find_map(Compaction::started)
            .unwrap();
        let rows = screen_rows_at(&chat, 60, 14, started);
        assert!(
            rows.iter()
                .any(|row| row.starts_with("• Compacting context (0s • esc to interrupt)")),
            "{rows:?}"
        );
        assert!(
            rows.contains(&"  └ Making room to continue.".to_owned()),
            "{rows:?}"
        );

        chat.handle_agent_event(update(SessionUpdate::CompactionUpdate(
            CompactionUpdate::new("c1", CompactionStatus::Completed),
        )));
        // Updates to a committed compaction are ignored.
        chat.handle_agent_event(update(SessionUpdate::CompactionUpdate(
            CompactionUpdate::new("c1", CompactionStatus::Failed),
        )));
        reply(&mut chat, "m2", "After.");
        chat.handle_agent_event(turn_ended(StopReason::EndTurn));
        let rows = screen_rows(&chat, 60, 14);
        let at = |text: &str| rows.iter().position(|row| row.starts_with(text));
        assert!(at("• Before.") < at("• Context compacted · 0s"), "{rows:?}");
        assert!(at("• Context compacted · 0s") < at("• After."), "{rows:?}");
        assert!(
            rows.contains(&"  └ Kept a summary: 1 line (⌃t to view transcript)".to_owned()),
            "{rows:?}"
        );
        assert!(!rows.iter().any(|row| row.contains("stray")), "{rows:?}");
        assert!(!rows.iter().any(|row| row.contains("failed")), "{rows:?}");

        chat.handle_key(KeyEvent::new(KeyCode::Char('t'), KeyModifiers::CONTROL));
        let rows = screen_rows(&chat, 60, 14);
        assert!(
            rows.contains(&"  Kept: the parser work.".to_owned()),
            "{rows:?}"
        );
    }

    #[test]
    fn an_update_for_an_unknown_call_with_nothing_to_show_starts_nothing() {
        let mut chat = chat();
        submit(&mut chat, "go");
        chat.handle_agent_event(update(SessionUpdate::ToolCallUpdate(ToolCallUpdate::new(
            "agent-call",
            ToolCallUpdateFields::new(),
        ))));
        assert!(chat.tool_calls.is_empty());
        chat.handle_agent_event(update(SessionUpdate::ToolCallUpdate(ToolCallUpdate::new(
            "late-call",
            ToolCallUpdateFields::new().title("Read a.rs"),
        ))));
        assert_eq!(chat.tool_calls.len(), 1);
    }

    #[test]
    fn subagents_show_as_codex_rows_and_can_be_watched_and_stopped() {
        use weave_acp_core::schema::IdleStateUpdate;
        use weave_acp_core::schema::RunningStateUpdate;
        use weave_acp_core::schema::SessionCancelCapabilities;
        use weave_acp_core::schema::SubagentSessionCapabilities;

        let mut chat = fullscreen_chat();
        submit(&mut chat, "go");
        let robie = ThreadId::new("s1:robie");
        chat.handle_agent_event(update(SessionUpdate::SubagentUpdate(
            SubagentUpdate::new(robie.clone())
                .title("Robie".to_owned())
                .description("Counts the files".to_owned())
                .capabilities(
                    SubagentSessionCapabilities::new().cancel(SessionCancelCapabilities::new()),
                )
                .state(StateUpdate::Running(RunningStateUpdate::new())),
        )));
        chat.handle_agent_event(update(SessionUpdate::SessionMessage(
            SessionMessage::new("m1")
                .sender_session_id(ThreadId::new("s1"))
                .recipient_session_id(robie.clone())
                .content(MaybeUndefined::Value(vec!["Count them".into()])),
        )));
        // The child's own update goes to its transcript, not this one.
        chat.handle_agent_event(ChatEvent::SessionUpdate(SessionNotification::new(
            robie.clone(),
            SessionUpdate::AgentMessageChunk(ContentChunk::new("There are 12 files.".into())),
        )));
        // Each is one row with its title alone; the detailed view (Ctrl+T) has the rest.
        let rows = screen_rows(&chat, 60, 20);
        for row in ["• Spawned Robie", "• Sent input to Robie"] {
            assert!(rows.contains(&row.to_owned()), "{row:?} in {rows:?}");
        }
        for detail in ["Counts the files", "Count them"] {
            assert!(!rows.iter().any(|row| row.contains(detail)), "{rows:?}");
        }
        chat.handle_key(KeyEvent::new(KeyCode::Char('t'), KeyModifiers::CONTROL));
        let rows = screen_rows(&chat, 60, 20);
        for row in ["  └ Counts the files", "  └ Count them"] {
            assert!(rows.contains(&row.to_owned()), "{row:?} in {rows:?}");
        }
        chat.handle_key(KeyEvent::new(KeyCode::Char('t'), KeyModifiers::CONTROL));
        let rows = screen_rows(&chat, 60, 20);
        assert!(!rows.iter().any(|row| row.contains("12 files")), "{rows:?}");
        assert!(
            rows.iter().any(|row| row.contains("1 subagent running")),
            "{rows:?}"
        );

        // Alt+Right watches it, as in Codex; Ctrl+C stops it rather than this turn.
        chat.handle_key(KeyEvent::new(KeyCode::Right, KeyModifiers::ALT));
        let rows = screen_rows(&chat, 60, 20);
        assert!(
            rows.contains(&"• There are 12 files.".to_owned()),
            "{rows:?}"
        );
        assert!(
            rows.iter()
                .any(|row| row.starts_with("  Watching Robie · running")),
            "{rows:?}"
        );
        assert_eq!(
            chat.handle_key(KeyEvent::new(KeyCode::Char('c'), KeyModifiers::CONTROL)),
            [AppCommand::CancelSubagent(robie.clone())]
        );
        // Esc goes back to this thread without touching its turn.
        assert!(chat.handle_key(key(KeyCode::Esc)).is_empty());
        assert!(chat.turn.as_ref().is_some_and(|turn| !turn.cancelling));

        chat.handle_agent_event(update(SessionUpdate::SubagentUpdate(
            SubagentUpdate::new(robie).state(StateUpdate::Idle(
                IdleStateUpdate::new().stop_reason(IdleStopReason::EndTurn),
            )),
        )));
        let rows = screen_rows(&chat, 60, 20);
        assert!(rows.contains(&"• Completed Robie".to_owned()), "{rows:?}");
        assert!(!rows.iter().any(|row| row.contains("12 files")), "{rows:?}");

        // `/subagents` opens the picker here rather than going to the agent.
        chat.handle_paste("/subagents");
        assert!(chat.handle_key(key(KeyCode::Enter)).is_empty());
        let rows = screen_rows(&chat, 60, 20);
        assert!(rows.iter().any(|row| row.trim() == "Subagents"), "{rows:?}");
        assert!(
            rows.iter()
                .any(|row| row.contains("2. • Robie  idle  Counts the files")),
            "{rows:?}"
        );
        chat.handle_key(key(KeyCode::Down));
        chat.handle_key(key(KeyCode::Enter));
        assert!(
            screen_rows(&chat, 60, 20)
                .iter()
                .any(|row| row.starts_with("  Watching Robie · idle")),
        );
    }

    #[test]
    fn f3_finds_text_in_the_fullscreen_transcript() {
        let mut chat = fullscreen_chat();
        submit(&mut chat, "go");
        for n in 1..=12 {
            reply(&mut chat, &format!("m{n}"), &format!("reply {n}"));
        }
        chat.handle_agent_event(turn_ended(StopReason::EndTurn));
        screen_rows(&chat, 40, 12);
        chat.handle_key(key(KeyCode::F(3)));
        for ch in "reply 3".chars() {
            chat.handle_key(key(KeyCode::Char(ch)));
        }
        // The query goes to Find, not the composer, and is typed where the footer was.
        assert!(chat.composer.is_empty());
        let rows = screen_rows(&chat, 40, 12);
        assert!(rows.contains(&"• reply 3".to_owned()), "{rows:?}");
        assert!(!rows.contains(&"• reply 12".to_owned()), "{rows:?}");
        assert!(rows.iter().any(|row| row == "  Find: reply 3"), "{rows:?}");
        assert!(
            rows.iter()
                .any(|row| row.starts_with("  1 of 1 · enter accept")),
            "{rows:?}"
        );

        // Accepted, the composer has the keys again; Esc returns to the newest output.
        chat.handle_key(key(KeyCode::Enter));
        chat.handle_key(key(KeyCode::Char('x')));
        assert_eq!(chat.composer.text(), "x");
        let rows = screen_rows(&chat, 40, 12);
        assert!(
            rows.iter().any(|row| row.contains("⌃p older · ⌃n newer")),
            "{rows:?}"
        );
        assert_eq!(chat.handle_key(key(KeyCode::Esc)), []);
        assert!(screen_rows(&chat, 40, 12).contains(&"• reply 12".to_owned()));
    }

    #[test]
    fn f3_inline_finds_in_the_pager() {
        let mut chat = chat();
        submit(&mut chat, "count");
        ten_line_command(&mut chat);
        chat.handle_agent_event(text_chunk("Counted."));
        chat.handle_key(key(KeyCode::F(3)));
        assert!(chat.pager_open());
        let area = Rect::new(0, 0, 40, 12);
        let mut buf = Buffer::empty(area);
        chat.render_pager(area, &mut buf);
        for ch in "count".chars() {
            chat.handle_key(key(KeyCode::Char(ch)));
        }
        chat.render_pager(area, &mut buf);
        let bottom: String = (0..area.width)
            .map(|x| buf[(x, area.height - 1)].symbol())
            .collect();
        assert!(bottom.starts_with("  Find: count   2 of 2"), "{bottom:?}");

        // Accepted, n and N step through matches as in less; Esc leaves Find, then the pager.
        chat.handle_key(key(KeyCode::Enter));
        chat.handle_key(key(KeyCode::Char('n')));
        assert_eq!(
            chat.find_status().and_then(|status| status.place),
            Some((1, 2))
        );
        chat.handle_key(key(KeyCode::Esc));
        assert!(chat.pager_open());
        assert_eq!(chat.find_status(), None);
        chat.handle_key(key(KeyCode::Esc));
        assert!(!chat.pager_open());
        assert!(chat.composer.is_empty());
    }

    #[test]
    fn output_reported_under_the_calls_own_id_shows_when_replayed() {
        // As codex-acp replays a command: the completed call with terminal content keyed by
        // its own id, then its output and exit through the terminal extension, which the
        // connection turns into terminal events.
        let mut chat = chat();
        chat.handle_agent_event(update(SessionUpdate::ToolCall(
            ToolCall::new("exec-1", "Run tests")
                .kind(ToolKind::Execute)
                .status(ToolCallStatus::Completed)
                .raw_input(serde_json::json!({"command": ["/bin/zsh", "-lc", "cargo test"]}))
                .content(vec![ToolCallContent::Terminal(Terminal::new("exec-1"))]),
        )));
        chat.handle_agent_event(ChatEvent::TerminalOutput {
            terminal_id: "exec-1".into(),
            text: "test result: ok\n".into(),
        });
        chat.handle_agent_event(ChatEvent::TerminalExited {
            terminal_id: "exec-1".into(),
            status: TerminalExitStatus::new().exit_code(0),
        });
        chat.handle_agent_event(update(SessionUpdate::ToolCallUpdate(ToolCallUpdate::new(
            "exec-1",
            ToolCallUpdateFields::new(),
        ))));
        // The next entry commits it, output included.
        chat.handle_agent_event(text_chunk("Tests pass."));
        chat.handle_agent_event(turn_ended(StopReason::EndTurn));
        let history = history(&mut chat);
        assert_eq!(
            history[..4],
            [
                "• Ran cargo test",
                "  └ test result: ok",
                "",
                "• Tests pass."
            ],
            "{history:?}"
        );
    }

    #[test]
    fn a_late_replay_ends_before_the_next_prompt() {
        let mut chat = chat();
        chat.take_history();
        // Replayed after the thread opened, with no turn running.
        chat.handle_agent_event(text_chunk("Earlier answer."));
        submit(&mut chat, "next");
        chat.handle_agent_event(text_chunk("New answer."));
        chat.handle_agent_event(turn_ended(StopReason::EndTurn));
        let history = history(&mut chat);
        assert!(
            history.contains(&"• Earlier answer.".to_owned()),
            "{history:?}"
        );
        assert!(history.contains(&"• New answer.".to_owned()), "{history:?}");
    }

    #[test]
    fn finished_turns_and_requests_ask_for_a_notification() {
        let mut chat = chat();
        submit(&mut chat, "go");
        chat.handle_agent_event(text_chunk("All   done,\nboss."));
        assert_eq!(
            chat.handle_agent_event(turn_ended(StopReason::EndTurn)),
            [AppCommand::Notify("All   done,\nboss.".into())]
        );
        // A cancelled turn was the user's doing.
        submit(&mut chat, "again");
        assert!(
            chat.handle_agent_event(turn_ended(StopReason::Cancelled))
                .is_empty()
        );
    }

    #[test]
    fn the_title_shows_activity_thread_and_project() {
        let mut chat = chat();
        chat.title = Some("Fix the build".into());
        let now = Instant::now();
        assert_eq!(chat.terminal_title(now), "Fix the build · repo");
        submit(&mut chat, "go");
        let started = chat.turn.as_ref().map(|turn| turn.started).unwrap_or(now);
        assert_eq!(chat.terminal_title(started), "⠋ Fix the build · repo");
        assert_eq!(
            chat.terminal_title(started + Duration::from_millis(250)),
            "⠹ Fix the build · repo"
        );
    }

    #[test]
    fn a_reopened_thread_takes_its_title_from_the_host_when_its_replay_has_none() {
        // A closed thread's new journal keeps its title in no event, as `--continue` finds it.
        let mut chat = chat_with(Vec::new());
        chat.begin_thread("s2".into(), None);
        chat.thread_ready(OpenedThread {
            thread_id: "s2".into(),
            modes: None,
            config_options: Vec::new(),
            reopened: Some(Reopened::Loaded),
            notices: Vec::new(),
            mcp_servers: Vec::new(),
            title: Some("Parser fixes".into()),
            successor: None,
        });
        let s2 = |update| ChatEvent::SessionUpdate(SessionNotification::new("s2", update));
        chat.handle_agent_event(s2(SessionUpdate::AgentMessageChunk(ContentChunk::new(
            "Earlier reply".into(),
        ))));
        chat.replay_finished();
        assert_eq!(chat.terminal_title(Instant::now()), "Parser fixes · repo");
        // A title the agent gives later still replaces it.
        chat.handle_agent_event(s2(SessionUpdate::SessionInfoUpdate(
            SessionInfoUpdate::new().title("Parser and lexer fixes".to_owned()),
        )));
        assert_eq!(
            chat.terminal_title(Instant::now()),
            "Parser and lexer fixes · repo"
        );
    }

    #[test]
    fn bang_runs_a_shell_command_that_ctrl_c_stops() {
        let mut chat = chat();
        chat.handle_key(key(KeyCode::Char('!')));
        assert!(chat.composer.is_shell() && chat.composer.is_empty());
        chat.handle_paste("ls");
        assert_eq!(
            chat.handle_key(key(KeyCode::Enter)),
            [AppCommand::RunShell {
                id: "user-shell-1".into(),
                command: "ls".into()
            }]
        );
        assert!(!chat.composer.is_shell());
        let ctrl_c = KeyEvent::new(KeyCode::Char('c'), KeyModifiers::CONTROL);
        assert_eq!(
            chat.handle_key(ctrl_c),
            [AppCommand::KillShell("user-shell-1".into())]
        );
        chat.shell_output("user-shell-1", "a.rs\n");
        chat.shell_exited("user-shell-1", TerminalExitStatus::new().exit_code(0));
        chat.handle_agent_event(text_chunk("next\n"));
        assert_eq!(
            history(&mut chat),
            ["• You ran ls", "  └ a.rs", "", "• next"]
        );
    }

    #[test]
    fn pasted_images_become_tokens_the_prompt_refers_to() {
        let mut chat = chat();
        chat.handle_paste("what is");
        chat.attach_image(PathBuf::from("/tmp/a.png"));
        chat.attach_image(PathBuf::from("/tmp/b.png"));
        assert_eq!(chat.composer.text(), "what is [image 1] [image 2] ");
        assert_eq!(
            chat.handle_key(KeyEvent::new(KeyCode::Char('v'), KeyModifiers::CONTROL)),
            [AppCommand::PasteImage]
        );
        // Deleting a token drops its image.
        assert_eq!(
            chat.prompt_images("what is [image 2]"),
            [("image 2".to_owned(), PathBuf::from("/tmp/b.png"))]
        );
    }

    /// Rows as drawn, with thumbnails' placeholder cells shown as `#`.
    fn with_placeholders(rows: Vec<String>) -> Vec<String> {
        rows.into_iter()
            .map(|row| {
                row.chars()
                    .filter(|ch| !('\u{300}'..='\u{36F}').contains(ch))
                    .map(|ch| if ch == '\u{10EEEE}' { '#' } else { ch })
                    .collect()
            })
            .collect()
    }

    fn wide_thumbnail() -> Thumbnail {
        Thumbnail {
            png: Arc::from(&b"png"[..]),
            width: 1600,
            height: 900,
        }
    }

    #[test]
    fn pasted_images_show_above_the_composer_while_the_draft_refers_to_them() {
        let mut chat = chat().with_thumbnails(true);
        chat.handle_paste("what is");
        let path = PathBuf::from("/tmp/a.png");
        let id = graphics::image_id(1);
        assert_eq!(
            chat.attach_image(path.clone()),
            [AppCommand::LoadThumbnail { id, path }]
        );
        // Nothing shows until the thumbnail is made.
        let before = rows(&chat, 60);
        assert!(chat.terminal_images(60).is_empty());

        chat.thumbnail_loaded(id, Some(wide_thumbnail()));
        let shown = with_placeholders(rows(&chat, 60));
        // Four rows of image and one of labels.
        assert_eq!(shown.len(), before.len() + 5, "{shown:?}");
        assert_eq!(
            shown[1..8],
            [
                "  ##############",
                "  ##############",
                "  ##############",
                "  ##############",
                "  [image 1]",
                "",
                "› what is [image 1]",
            ]
        );
        assert_eq!(
            chat.terminal_images(60)
                .iter()
                .map(|image| (image.id, image.columns, image.rows))
                .collect::<Vec<_>>(),
            [(id, 14, 4)]
        );

        // Deleting the token takes the thumbnail away, here and from the terminal.
        chat.handle_key(KeyEvent::new(KeyCode::Char('u'), KeyModifiers::CONTROL));
        assert_eq!(rows(&chat, 60).len(), before.len());
        assert!(chat.terminal_images(60).is_empty());
    }

    #[test]
    fn thumbnails_show_in_fullscreen_and_give_way_to_a_permission_prompt() {
        let mut chat = fullscreen_chat().with_thumbnails(true);
        let _ = chat.attach_image(PathBuf::from("/tmp/a.png"));
        chat.thumbnail_loaded(graphics::image_id(1), Some(wide_thumbnail()));
        let shown = with_placeholders(screen_rows(&chat, 40, 20));
        let image_rows = shown
            .iter()
            .filter(|row| *row == "  ##############")
            .count();
        assert_eq!(image_rows, 4, "{shown:?}");
        assert!(shown.iter().any(|row| row == "  [image 1]"), "{shown:?}");

        // The prompt takes the composer's place and the thumbnails' with it; the terminal
        // keeps the image for when it's answered.
        chat.handle_agent_event(permission("p1"));
        let covered = with_placeholders(screen_rows(&chat, 40, 20));
        assert!(!covered.iter().any(|row| row.contains('#')), "{covered:?}");
        assert_eq!(chat.terminal_images(40).len(), 1);
    }

    #[test]
    fn without_terminal_images_no_thumbnails_are_made() {
        let mut chat = chat();
        assert_eq!(chat.attach_image(PathBuf::from("/tmp/a.png")), []);
        chat.thumbnail_loaded(graphics::image_id(1), Some(wide_thumbnail()));
        assert!(chat.terminal_images(60).is_empty());
    }

    /// `prompt` turned into a replayed turn's start.
    fn replayed_turn(prompt: Vec<ContentBlock>) -> ChatEvent {
        ChatEvent::TurnStarted {
            thread_id: "s1".into(),
            prompt,
            elapsed: Duration::ZERO,
            replayed: true,
            started_by: None,
        }
    }

    fn image_block(data: &str) -> ContentBlock {
        ContentBlock::Image(ImageContent::new(data, "image/png"))
    }

    /// The transcript's image rows, as `#`s.
    fn image_rows(rows: &[String]) -> usize {
        rows.iter().filter(|row| row.contains("####")).count()
    }

    #[test]
    fn a_sent_prompt_keeps_its_draft_images_in_the_transcript() {
        let mut chat = fullscreen_chat().with_thumbnails(true);
        chat.handle_paste("what is");
        let _ = chat.attach_image(PathBuf::from("/tmp/a.png"));
        let id = graphics::image_id(1);
        chat.thumbnail_loaded(id, Some(wide_thumbnail()));

        // Sending makes nothing new: the transcript shows the thumbnail the draft had.
        let sent = chat.handle_key(KeyEvent::new(KeyCode::Enter, KeyModifiers::NONE));
        assert_eq!(sent, [AppCommand::Prompt("what is [image 1] ".into())]);
        let shown = with_placeholders(screen_rows(&chat, 40, 20));
        let prompt = shown
            .iter()
            .position(|row| row == "› what is [image 1]")
            .expect("the prompt");
        assert_eq!(shown[prompt + 1..prompt + 5], ["  ##############"; 4]);
        assert!(
            !shown
                .iter()
                .any(|row| row.contains("[image 1]") && row.starts_with("  ["))
        );
        // The terminal keeps the same image, once.
        let held: Vec<u32> = chat
            .terminal_images(40)
            .iter()
            .map(|image| image.id)
            .collect();
        assert_eq!(held, [id]);
    }

    #[test]
    fn images_in_replayed_prompts_are_decoded_then_shown() {
        let mut chat = fullscreen_chat().with_thumbnails(true);
        let commands = chat.handle_agent_event(replayed_turn(vec![
            ContentBlock::Text(TextContent::new("look ")),
            image_block("aW1hZ2U="),
        ]));
        let id = graphics::image_id(1);
        assert_eq!(
            commands,
            [AppCommand::DecodeThumbnail {
                id,
                data: "aW1hZ2U=".into()
            }]
        );
        // Nothing shows, and the terminal holds nothing, until the thumbnail is made.
        assert_eq!(
            image_rows(&with_placeholders(screen_rows(&chat, 40, 20))),
            0
        );
        assert!(chat.terminal_images(40).is_empty());

        chat.thumbnail_loaded(id, Some(wide_thumbnail()));
        assert_eq!(
            image_rows(&with_placeholders(screen_rows(&chat, 40, 20))),
            4
        );
        assert_eq!(chat.terminal_images(40).len(), 1);
        // Once the message ends it stays, as a transcript cell.
        chat.handle_agent_event(turn_ended(StopReason::EndTurn));
        chat.handle_agent_event(text_chunk("noted"));
        assert_eq!(
            image_rows(&with_placeholders(screen_rows(&chat, 40, 20))),
            4
        );
    }

    #[test]
    fn a_steered_message_reuses_the_pasted_image_it_carries() {
        let mut chat = fullscreen_chat().with_thumbnails(true);
        let path = PathBuf::from("/tmp/a.png");
        let _ = chat.attach_image(path.clone());
        chat.thumbnail_loaded(graphics::image_id(1), Some(wide_thumbnail()));
        // Steered from the draft, which empties.
        chat.composer.clear();
        let uri = url::Url::from_file_path(&path).expect("uri").to_string();
        let image = ImageContent::new("aW1hZ2U=", "image/png").uri(uri);
        let commands = chat.handle_agent_event(ChatEvent::TurnSteered {
            thread_id: "s1".into(),
            prompt: vec![
                ContentBlock::Text(TextContent::new("and [image 1]")),
                ContentBlock::Image(image),
            ],
        });
        assert_eq!(commands, []);
        assert_eq!(
            image_rows(&with_placeholders(screen_rows(&chat, 40, 20))),
            4
        );
    }

    #[test]
    fn the_transcript_holds_its_newest_images_and_only_its_threads() {
        let mut chat = fullscreen_chat().with_thumbnails(true);
        for _ in 0..=MAX_TRANSCRIPT_IMAGES {
            chat.handle_agent_event(replayed_turn(vec![image_block("aW1hZ2U=")]));
        }
        for n in 1..=MAX_TRANSCRIPT_IMAGES + 1 {
            chat.thumbnail_loaded(graphics::image_id(n), Some(wide_thumbnail()));
        }
        let held: Vec<u32> = chat
            .terminal_images(40)
            .iter()
            .map(|image| image.id)
            .collect();
        assert_eq!(held.len(), MAX_TRANSCRIPT_IMAGES);
        assert!(!held.contains(&graphics::image_id(1)), "the oldest went");

        // Another thread's transcript lets go of these.
        chat.begin_thread("s2".into(), None);
        assert!(chat.terminal_images(40).is_empty());
    }

    #[test]
    fn inline_transcripts_keep_images_as_text() {
        let mut chat = chat().with_thumbnails(true);
        let commands = chat.handle_agent_event(replayed_turn(vec![
            ContentBlock::Text(TextContent::new("look ")),
            image_block("aW1hZ2U="),
        ]));
        assert_eq!(commands, []);
        chat.handle_agent_event(turn_ended(StopReason::EndTurn));
        chat.handle_agent_event(text_chunk("noted\n"));
        assert!(
            history(&mut chat)
                .iter()
                .any(|row| row.contains("look [image]")),
            "the image stays a label"
        );
        assert!(chat.terminal_images(60).is_empty());
    }

    #[test]
    fn at_opens_a_file_picker_that_completes_paths() {
        let dir = tempfile::tempdir().expect("tempdir");
        std::fs::create_dir(dir.path().join("src")).expect("src");
        std::fs::write(dir.path().join("src/parser.rs"), "x").expect("file");
        std::fs::write(dir.path().join("README.md"), "x").expect("file");
        let abilities = ThreadAbilities {
            list: true,
            delete: true,
        };
        let mut chat = ChatWidget::new("Agent".into(), dir.path().to_path_buf(), abilities, 60);
        chat.handle_paste("look at @pars");
        // The index builds in the background.
        let shown = loop {
            let rows = rows(&chat, 60);
            if !rows.iter().any(|row| row.contains("Searching files")) {
                break rows;
            }
            std::thread::sleep(Duration::from_millis(5));
        };
        assert!(
            shown.iter().any(|row| row == "› src/parser.rs"),
            "{shown:?}"
        );
        chat.handle_key(key(KeyCode::Tab));
        assert_eq!(chat.composer.text(), "look at @src/parser.rs ");
        // Esc leaves the mention as typed.
        chat.handle_paste("@READ");
        chat.handle_key(key(KeyCode::Esc));
        assert!(!rows(&chat, 60).iter().any(|row| row.contains("README.md")));
    }

    /// What the transcript says, its wrapped lines joined again.
    fn said(chat: &mut ChatWidget) -> String {
        history(chat)
            .iter()
            .map(|line| line.trim())
            .collect::<Vec<_>>()
            .join(" ")
    }

    fn release(version: &str) -> AgentRelease {
        AgentRelease {
            name: "@agentclientprotocol/claude-agent-acp".into(),
            version: version.into(),
        }
    }

    fn agent_update(running: &str, latest: &str) -> AgentUpdate {
        AgentUpdate {
            agent_id: "claude".into(),
            name: "@agentclientprotocol/claude-agent-acp".into(),
            running: running.into(),
            latest: latest.into(),
        }
    }

    /// A chat on a Host that updates agents, its thread on 0.86.0.
    fn updatable(dismissed: &[(&str, &str)]) -> ChatWidget {
        let dismissed = dismissed
            .iter()
            .map(|(agent, version)| ((*agent).to_owned(), (*version).to_owned()))
            .collect();
        let mut chat = chat().with_updates(true, dismissed);
        chat.set_release(Some(release("0.86.0")));
        // A thread with a conversation, which the agent can take up again.
        chat.thread_ready(OpenedThread {
            thread_id: "s1".into(),
            modes: None,
            config_options: Vec::new(),
            reopened: Some(Reopened::Loaded),
            notices: Vec::new(),
            mcp_servers: Vec::new(),
            title: None,
            successor: None,
        });
        chat
    }

    fn reopened(version: &str, failed: Option<&str>, replayed: bool) -> ChatEvent {
        ChatEvent::AgentReopened {
            agent: Box::new(weave_host_protocol::threads::ThreadAgent {
                id: "claude".into(),
                name: "Claude".into(),
                initialize: weave_acp_core::schema::InitializeResponse::new(
                    weave_acp_core::ProtocolVersion::V1,
                ),
                release: Some(release(version)),
            }),
            previous: Some(release("0.86.0")),
            modes: None,
            config_options: Vec::new(),
            failed: failed.map(str::to_owned),
            replayed,
        }
    }

    #[test]
    fn rename_goes_through_the_host_and_the_renamed_event_titles_the_thread() {
        let mut chat = chat().with_rename(true);
        chat.thread_ready(OpenedThread {
            thread_id: "s1".into(),
            modes: None,
            config_options: Vec::new(),
            reopened: None,
            notices: Vec::new(),
            mcp_servers: Vec::new(),
            title: None,
            successor: None,
        });
        // The agent's own `/rename` gives way to this client's.
        chat.handle_agent_event(update(SessionUpdate::AvailableCommandsUpdate(
            AvailableCommandsUpdate::new(vec![AvailableCommand::new("rename", "The agent's own")]),
        )));
        let renames: Vec<_> = chat
            .commands
            .iter()
            .filter(|command| command.name == "rename")
            .map(|command| command.description.clone())
            .collect();
        assert_eq!(
            renames,
            ["Rename this thread, for every client of the weave Host"]
        );
        assert_eq!(
            submit(&mut chat, "/rename  Parser fixes "),
            [AppCommand::Rename {
                thread_id: "s1".into(),
                title: "Parser fixes".into(),
            }]
        );
        assert!(submit(&mut chat, "/rename").is_empty());
        assert!(said(&mut chat).contains("/rename takes the new title"));

        chat.handle_agent_event(ChatEvent::Renamed {
            title: "Parser fixes".into(),
            by: "The agent".into(),
        });
        assert_eq!(chat.title.as_deref(), Some("Parser fixes"));
        assert!(said(&mut chat).contains("The agent renamed this thread to “Parser fixes”"));
    }

    #[test]
    fn without_the_hosts_rename_the_agents_rename_goes_to_the_agent() {
        let mut chat = chat();
        chat.thread_ready(OpenedThread {
            thread_id: "s1".into(),
            modes: None,
            config_options: Vec::new(),
            reopened: None,
            notices: Vec::new(),
            mcp_servers: Vec::new(),
            title: None,
            successor: None,
        });
        assert_eq!(
            submit(&mut chat, "/rename Parser fixes"),
            [AppCommand::Prompt("/rename Parser fixes".into())]
        );
    }

    #[test]
    fn an_update_notice_shows_once_a_version_and_dismissing_hides_that_version() {
        let mut chat = updatable(&[]);
        assert!(
            chat.commands.iter().any(|command| command.name == "update"),
            "offered"
        );
        chat.update_available(agent_update("0.86.0", "0.93.0"));
        chat.update_available(agent_update("0.86.0", "0.93.0"));
        let shown = said(&mut chat);
        assert_eq!(shown.matches("is out").count(), 1, "{shown}");
        assert!(
            shown.contains("claude-agent-acp 0.93.0 is out; this thread runs 0.86.0."),
            "{shown}"
        );
        assert_eq!(
            submit(&mut chat, "/update dismiss"),
            [AppCommand::DismissUpdate {
                agent_id: "claude".into(),
                version: "0.93.0".into(),
            }]
        );
        // Next thread: 0.93.0 stays quiet, and the next version doesn't.
        let mut chat = updatable(&[("claude", "0.93.0")]);
        chat.update_available(agent_update("0.86.0", "0.93.0"));
        assert!(!said(&mut chat).contains("is out"));
        chat.update_available(agent_update("0.86.0", "0.94.0"));
        assert!(said(&mut chat).contains("0.94.0 is out"));
        // A Host that doesn't update agents offers no /update.
        assert!(
            !chat_with(Vec::new())
                .commands
                .iter()
                .any(|command| command.name == "update")
        );
    }

    #[test]
    fn slash_update_checks_the_newest_then_moves_the_thread_to_it() {
        let mut chat = updatable(&[]);
        chat.update_available(agent_update("0.86.0", "0.93.0"));
        assert_eq!(submit(&mut chat, "/update"), [AppCommand::UpdateAgent]);
        assert!(chat.is_animating(), "it shows progress");
        let status = rows(&chat, 60).join("\n");
        assert!(status.contains("Updating claude-agent-acp"), "{status}");
        assert!(submit(&mut chat, "/update").is_empty(), "one at a time");
        assert_eq!(
            chat.agent_updated(Ok("0.93.0".into())),
            [AppCommand::ReopenThread("s1".into())]
        );
        let status = rows(&chat, 60).join("\n");
        assert!(status.contains("Moving this thread to 0.93.0"), "{status}");
        assert!(
            said(&mut chat)
                .contains("background commands and running subagents end with the old process"),
        );
        chat.thread_reopened(&"s1".into(), Ok(()));
        chat.handle_agent_event(reopened("0.93.0", None, false));
        assert!(!chat.is_animating());
        let shown = said(&mut chat);
        assert!(
            shown.contains("Moved this thread to claude-agent-acp 0.93.0, from 0.86.0"),
            "{shown}"
        );
        // On the newest, a notice of it is no news.
        chat.update_available(agent_update("0.86.0", "0.93.0"));
        assert!(!said(&mut chat).contains("is out"));
    }

    #[test]
    fn slash_update_says_when_there_is_nothing_to_move_or_it_failed() {
        let mut chat = updatable(&[]);
        submit(&mut chat, "/update");
        assert!(chat.agent_updated(Ok("0.86.0".into())).is_empty());
        assert!(said(&mut chat).contains("0.86.0 is the newest, and this thread runs it"));
        submit(&mut chat, "/update");
        assert!(
            chat.agent_updated(Err(Error::internal_error().data("no network")))
                .is_empty()
        );
        assert!(said(&mut chat).contains("Couldn't update"));
        submit(&mut chat, "/update");
        chat.agent_updated(Ok("0.93.0".into()));
        chat.thread_reopened(
            &"s1".into(),
            Err(Error::method_not_found().data("the agent can't resume or load sessions")),
        );
        assert!(said(&mut chat).contains("Couldn't move the thread"));
        assert!(!chat.is_animating());
    }

    #[test]
    fn slash_update_moves_a_blank_thread_and_keeps_the_draft_being_written() {
        let mut chat = chat().with_updates(true, BTreeMap::new());
        chat.set_release(Some(release("0.86.0")));
        submit(&mut chat, "/update");
        type_text(&mut chat, "check the diff");
        assert_eq!(
            chat.agent_updated(Ok("0.93.0".into())),
            [AppCommand::ReopenThread("s1".into())]
        );
        chat.thread_reopened(&"s1".into(), Ok(()));
        chat.handle_agent_event(reopened("0.93.0", None, false));
        assert_eq!(chat.blank_thread(), Some(&"s1".into()));
        assert_eq!(chat.composer.text(), "check the diff");
        assert!(!chat.is_animating());
        let shown = said(&mut chat);
        assert!(
            shown.contains("Moved this thread to claude-agent-acp 0.93.0"),
            "{shown}"
        );
    }

    #[test]
    fn a_failed_blank_update_keeps_the_original_thread_and_draft() {
        let mut chat = chat().with_updates(true, BTreeMap::new());
        chat.set_release(Some(release("0.86.0")));
        submit(&mut chat, "/update");
        assert_eq!(
            chat.agent_updated(Ok("0.93.0".into())),
            [AppCommand::ReopenThread("s1".into())]
        );
        type_text(&mut chat, "still here");
        chat.thread_reopened(
            &"s1".into(),
            Err(Error::internal_error().data("setup failed")),
        );
        assert_eq!(chat.blank_thread(), Some(&"s1".into()));
        assert_eq!(chat.composer.text(), "still here");
        assert_eq!(chat.release.unwrap().version, "0.86.0");
    }

    #[test]
    fn a_reopen_shows_in_replayed_transcripts_and_a_failed_one_says_why() {
        let mut chat = updatable(&[]);
        chat.handle_agent_event(reopened("0.93.0", None, true));
        chat.handle_agent_event(reopened(
            "0.86.0",
            Some("0.94.0 couldn't resume the thread: unknown session"),
            true,
        ));
        let shown = said(&mut chat);
        assert!(
            shown.contains("Moved this thread to claude-agent-acp 0.93.0"),
            "{shown}"
        );
        assert!(
            shown.contains(
                "0.94.0 couldn't resume the thread: unknown session; it runs claude-agent-acp \
                 0.86.0 again"
            ),
            "{shown}"
        );
        // Replayed, it changes nothing about what runs now.
        assert_eq!(chat.release, Some(release("0.86.0")));
    }

    #[test]
    fn a_notice_from_the_host_shows_in_the_transcript() {
        let mut chat = chat_with(Vec::new());
        let commands = chat.handle_agent_event(ChatEvent::Notice(
            "This agent can't use weave's client tools.".to_owned(),
        ));
        assert!(commands.is_empty());
        let history = history(&mut chat);
        assert!(
            history
                .iter()
                .any(|line| line.contains("can't use weave's client tools")),
            "{history:?}"
        );
    }
}
