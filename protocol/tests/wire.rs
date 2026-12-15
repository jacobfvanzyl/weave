//! Golden fixtures: every message type on the wire, as a snapshot. A change here changes what
//! clients and Hosts say to each other; see "Versioning" in the spec before accepting one.

#![allow(clippy::expect_used)]

use std::collections::BTreeMap;
use std::path::PathBuf;

use agent_client_protocol::JsonRpcMessage;
use agent_client_protocol::schema::ProtocolVersion;
use agent_client_protocol::v1::schema::CompleteElicitationNotification;
use agent_client_protocol::v1::schema::ContentBlock;
use agent_client_protocol::v1::schema::ContentChunk;
use agent_client_protocol::v1::schema::CreateElicitationRequest;
use agent_client_protocol::v1::schema::CreateElicitationResponse;
use agent_client_protocol::v1::schema::ElicitationAction;
use agent_client_protocol::v1::schema::ElicitationSessionScope;
use agent_client_protocol::v1::schema::ElicitationUrlMode;
use agent_client_protocol::v1::schema::Implementation;
use agent_client_protocol::v1::schema::InitializeResponse;
use agent_client_protocol::v1::schema::Notice;
use agent_client_protocol::v1::schema::NoticeSeverity;
use agent_client_protocol::v1::schema::PermissionOption;
use agent_client_protocol::v1::schema::PermissionOptionKind;
use agent_client_protocol::v1::schema::PromptResponse;
use agent_client_protocol::v1::schema::RequestPermissionOutcome;
use agent_client_protocol::v1::schema::RequestPermissionRequest;
use agent_client_protocol::v1::schema::RequestPermissionResponse;
use agent_client_protocol::v1::schema::SelectedPermissionOutcome;
use agent_client_protocol::v1::schema::SessionConfigOptionValue;
use agent_client_protocol::v1::schema::SessionInfo;
use agent_client_protocol::v1::schema::SessionMode;
use agent_client_protocol::v1::schema::SessionModeState;
use agent_client_protocol::v1::schema::SessionNotification;
use agent_client_protocol::v1::schema::SessionUpdate;
use agent_client_protocol::v1::schema::StopReason;
use agent_client_protocol::v1::schema::TerminalExitStatus;
use agent_client_protocol::v1::schema::ToolCallUpdate;
use agent_client_protocol::v1::schema::ToolCallUpdateFields;
use agent_client_protocol::v1::schema::ToolKind;
use pretty_assertions::assert_eq;
use serde::Serialize;
use serde::de::DeserializeOwned;
use serde_json::Value;
use serde_json::json;
use weave_host_protocol::Empty;
use weave_host_protocol::PROTOCOL_VERSION;
use weave_host_protocol::VersionRange;
use weave_host_protocol::agents::AgentRelease;
use weave_host_protocol::agents::AgentSource;
use weave_host_protocol::agents::AgentSummary;
use weave_host_protocol::agents::AgentUpdate;
use weave_host_protocol::agents::AuthenticateAgentRequest;
use weave_host_protocol::agents::GetAgentRequest;
use weave_host_protocol::agents::GetAgentResponse;
use weave_host_protocol::agents::ListAgentsRequest;
use weave_host_protocol::agents::ListAgentsResponse;
use weave_host_protocol::agents::LogoutAgentRequest;
use weave_host_protocol::agents::TerminalSignInRequest;
use weave_host_protocol::agents::TerminalSignInResponse;
use weave_host_protocol::agents::UPDATES_FEATURE;
use weave_host_protocol::agents::UpdateAgentRequest;
use weave_host_protocol::agents::UpdateAgentResponse;
use weave_host_protocol::agents::UpdateAvailableNotification;
use weave_host_protocol::devices::Device;
use weave_host_protocol::devices::DeviceInfo;
use weave_host_protocol::devices::DevicePairedNotification;
use weave_host_protocol::devices::Jwk;
use weave_host_protocol::devices::ListDevicesRequest;
use weave_host_protocol::devices::ListDevicesResponse;
use weave_host_protocol::devices::NewDevice;
use weave_host_protocol::devices::OfferDeviceRequest;
use weave_host_protocol::devices::OfferDeviceResponse;
use weave_host_protocol::devices::RevokeDeviceRequest;
use weave_host_protocol::dispatcher::AddBotRequest;
use weave_host_protocol::dispatcher::AddBotResponse;
use weave_host_protocol::dispatcher::AddProjectRequest;
use weave_host_protocol::dispatcher::AddScheduleRequest;
use weave_host_protocol::dispatcher::BOTS_FEATURE;
use weave_host_protocol::dispatcher::Bot;
use weave_host_protocol::dispatcher::BotColor;
use weave_host_protocol::dispatcher::BotRemovedNotification;
use weave_host_protocol::dispatcher::BotResponse;
use weave_host_protocol::dispatcher::BotState;
use weave_host_protocol::dispatcher::BotThread;
use weave_host_protocol::dispatcher::BotUpdatedNotification;
use weave_host_protocol::dispatcher::CARRY_FEATURE;
use weave_host_protocol::dispatcher::CarriedStream;
use weave_host_protocol::dispatcher::CarryRequest;
use weave_host_protocol::dispatcher::DispatcherAddress;
use weave_host_protocol::dispatcher::DispatcherHello;
use weave_host_protocol::dispatcher::GetBotRequest;
use weave_host_protocol::dispatcher::GetProjectRequest;
use weave_host_protocol::dispatcher::HostCarried;
use weave_host_protocol::dispatcher::HostCarryRequest;
use weave_host_protocol::dispatcher::HostUnavailable;
use weave_host_protocol::dispatcher::JoinDispatcherRequest;
use weave_host_protocol::dispatcher::JoinDispatcherResponse;
use weave_host_protocol::dispatcher::JoinedDispatcher;
use weave_host_protocol::dispatcher::LeaveDispatcherRequest;
use weave_host_protocol::dispatcher::ListBotsRequest;
use weave_host_protocol::dispatcher::ListBotsResponse;
use weave_host_protocol::dispatcher::ListProjectsRequest;
use weave_host_protocol::dispatcher::ListProjectsResponse;
use weave_host_protocol::dispatcher::ListSchedulesRequest;
use weave_host_protocol::dispatcher::Missed;
use weave_host_protocol::dispatcher::NewBotThreadRequest;
use weave_host_protocol::dispatcher::NewLocation;
use weave_host_protocol::dispatcher::Occurrence;
use weave_host_protocol::dispatcher::OccurrenceState;
use weave_host_protocol::dispatcher::OpenHostRequest;
use weave_host_protocol::dispatcher::OpenedHost;
use weave_host_protocol::dispatcher::Overlap;
use weave_host_protocol::dispatcher::PROJECTS_FEATURE;
use weave_host_protocol::dispatcher::Project;
use weave_host_protocol::dispatcher::ProjectKind;
use weave_host_protocol::dispatcher::ProjectLocation;
use weave_host_protocol::dispatcher::ProjectResponse;
use weave_host_protocol::dispatcher::Reachability;
use weave_host_protocol::dispatcher::RemoveBotRequest;
use weave_host_protocol::dispatcher::RemoveProjectRequest;
use weave_host_protocol::dispatcher::Schedule;
use weave_host_protocol::dispatcher::ScheduledRun;
use weave_host_protocol::dispatcher::SendToBotRequest;
use weave_host_protocol::dispatcher::SentToBot;
use weave_host_protocol::dispatcher::UnwatchBotsRequest;
use weave_host_protocol::dispatcher::UpdateBotRequest;
use weave_host_protocol::dispatcher::UpdateProjectRequest;
use weave_host_protocol::dispatcher::WatchBotsRequest;
use weave_host_protocol::dispatcher::carry_message;
use weave_host_protocol::dispatcher::dispatcher_host_auth_message;
use weave_host_protocol::events::AgentNoticeNotification;
use weave_host_protocol::events::ElicitationCompletedNotification;
use weave_host_protocol::events::ThreadChangedNotification;
use weave_host_protocol::events::ThreadEvent;
use weave_host_protocol::events::ThreadEventNotification;
use weave_host_protocol::files::FileEntry;
use weave_host_protocol::files::FileKind;
use weave_host_protocol::files::ListFilesRequest;
use weave_host_protocol::files::ListFilesResponse;
use weave_host_protocol::files::PreviewFileRequest;
use weave_host_protocol::files::PreviewFileResponse;
use weave_host_protocol::files::PreviewRead;
use weave_host_protocol::hello::AcpInfo;
use weave_host_protocol::hello::Auth;
use weave_host_protocol::hello::ChallengeRequest;
use weave_host_protocol::hello::ChallengeResponse;
use weave_host_protocol::hello::ClientCapabilities;
use weave_host_protocol::hello::ClientInfo;
use weave_host_protocol::hello::HelloRequest;
use weave_host_protocol::hello::HelloResponse;
use weave_host_protocol::hello::HostInfo;
use weave_host_protocol::host::DrainRequest;
use weave_host_protocol::host::DrainResponse;
use weave_host_protocol::host::EnvironmentSource;
use weave_host_protocol::host::HostStatus;
use weave_host_protocol::host::ServeEntryLeft;
use weave_host_protocol::host::Service;
use weave_host_protocol::host::ShutdownRequest;
use weave_host_protocol::host::StatusRequest;
use weave_host_protocol::mcp::McpServerSource;
use weave_host_protocol::mcp::McpServerState;
use weave_host_protocol::mcp::McpServerStatus;
use weave_host_protocol::mcp::McpTransport;
use weave_host_protocol::pending::AnswerPendingRequest;
use weave_host_protocol::pending::PendingAddedNotification;
use weave_host_protocol::pending::PendingKind;
use weave_host_protocol::pending::PendingRequest;
use weave_host_protocol::pending::PendingResolvedNotification;
use weave_host_protocol::pending::Resolution;
use weave_host_protocol::policy::PermissionPolicy;
use weave_host_protocol::policy::Unapproved;
use weave_host_protocol::queue::AddQueuedRequest;
use weave_host_protocol::queue::AddQueuedResponse;
use weave_host_protocol::queue::QueuePause;
use weave_host_protocol::queue::QueuedPrompt;
use weave_host_protocol::queue::RemoveQueuedRequest;
use weave_host_protocol::queue::RemoveQueuedResponse;
use weave_host_protocol::queue::ResumeQueueRequest;
use weave_host_protocol::threads::Activity;
use weave_host_protocol::threads::AttachThreadRequest;
use weave_host_protocol::threads::AttachThreadResponse;
use weave_host_protocol::threads::CloseThreadRequest;
use weave_host_protocol::threads::CloseWhen;
use weave_host_protocol::threads::ContextUsage;
use weave_host_protocol::threads::CreateThreadRequest;
use weave_host_protocol::threads::DeleteThreadRequest;
use weave_host_protocol::threads::DetachThreadRequest;
use weave_host_protocol::threads::GetThreadRequest;
use weave_host_protocol::threads::GetThreadResponse;
use weave_host_protocol::threads::JournalHead;
use weave_host_protocol::threads::JournalPosition;
use weave_host_protocol::threads::LabelThreadRequest;
use weave_host_protocol::threads::LabelThreadResponse;
use weave_host_protocol::threads::LastCompaction;
use weave_host_protocol::threads::LatestTurn;
use weave_host_protocol::threads::ListThreadsRequest;
use weave_host_protocol::threads::ListThreadsResponse;
use weave_host_protocol::threads::OtherThread;
use weave_host_protocol::threads::RenameThreadRequest;
use weave_host_protocol::threads::ReopenThreadRequest;
use weave_host_protocol::threads::ReopenThreadResponse;
use weave_host_protocol::threads::Replay;
use weave_host_protocol::threads::ReportThreadRequest;
use weave_host_protocol::threads::RunRequest;
use weave_host_protocol::threads::RunResponse;
use weave_host_protocol::threads::RunningTurn;
use weave_host_protocol::threads::ServiceOrigin;
use weave_host_protocol::threads::SetConfigOptionRequest;
use weave_host_protocol::threads::SetModeRequest;
use weave_host_protocol::threads::SetSuccessorRequest;
use weave_host_protocol::threads::ThreadAgent;
use weave_host_protocol::threads::ThreadListing;
use weave_host_protocol::threads::ThreadRemovedNotification;
use weave_host_protocol::threads::ThreadState;
use weave_host_protocol::threads::ThreadStatus;
use weave_host_protocol::threads::ThreadUpdatedNotification;
use weave_host_protocol::threads::TurnOrigin;
use weave_host_protocol::threads::TurnState;
use weave_host_protocol::threads::UnwatchThreadsRequest;
use weave_host_protocol::threads::WatchThreadsRequest;
use weave_host_protocol::threads::WatchThreadsResponse;
use weave_host_protocol::tools::AnswerToolRequest;
use weave_host_protocol::tools::CLIENT_TOOLS_FEATURE;
use weave_host_protocol::tools::CLIPBOARD_WRITE;
use weave_host_protocol::tools::ClientToolResult;
use weave_host_protocol::tools::DeclareToolsRequest;
use weave_host_protocol::tools::DeclareToolsResponse;
use weave_host_protocol::tools::HostCall;
use weave_host_protocol::tools::HostCallNotification;
use weave_host_protocol::tools::Tool;
use weave_host_protocol::tools::ToolCallCancelledNotification;
use weave_host_protocol::tools::ToolCallNotification;
use weave_host_protocol::tools::ToolCaller;
use weave_host_protocol::tools::catalog;
use weave_host_protocol::tools::host_catalog;
use weave_host_protocol::turns::CancelTurnRequest;
use weave_host_protocol::turns::StartTurnRequest;
use weave_host_protocol::turns::StartTurnResponse;
use weave_host_protocol::turns::SteerOutcome;
use weave_host_protocol::turns::SteerTurnRequest;
use weave_host_protocol::turns::SteerTurnResponse;
use weave_host_protocol::worktrees::CreateWorktreeRequest;
use weave_host_protocol::worktrees::CreateWorktreeResponse;
use weave_host_protocol::worktrees::Divergence;
use weave_host_protocol::worktrees::FilesMade;
use weave_host_protocol::worktrees::GitLocation;
use weave_host_protocol::worktrees::InitRepositoryRequest;
use weave_host_protocol::worktrees::InitRepositoryResponse;
use weave_host_protocol::worktrees::ListWorktreeBasesRequest;
use weave_host_protocol::worktrees::ListWorktreeBasesResponse;
use weave_host_protocol::worktrees::ListWorktreesRequest;
use weave_host_protocol::worktrees::ListWorktreesResponse;
use weave_host_protocol::worktrees::ReleaseWorktreeRequest;
use weave_host_protocol::worktrees::ReleaseWorktreeResponse;
use weave_host_protocol::worktrees::RemoteBranch;
use weave_host_protocol::worktrees::RemoveWorktreeRequest;
use weave_host_protocol::worktrees::RemoveWorktreeResponse;
use weave_host_protocol::worktrees::RepositoryFile;
use weave_host_protocol::worktrees::Upstream;
use weave_host_protocol::worktrees::Worktree;
use weave_host_protocol::worktrees::WorktreeBase;

/// A request or notification as sent: its method and params, after a round trip.
fn message<M: JsonRpcMessage + Serialize + DeserializeOwned>(message: &M) -> Value {
    let untyped = message.to_untyped_message().expect("converts");
    let params = round_trip(message);
    assert_eq!(
        serde_json::to_value(&untyped.params).ok(),
        Some(params.clone())
    );
    json!({"method": untyped.method, "params": params})
}

/// A response or a part of one, after a round trip.
fn round_trip<T: Serialize + DeserializeOwned>(value: &T) -> Value {
    let json = serde_json::to_value(value).expect("serializes");
    let back: T = serde_json::from_value(json.clone()).expect("deserializes");
    assert_eq!(
        serde_json::to_value(&back).expect("serializes"),
        json,
        "a round trip changed it"
    );
    json
}

fn text(text: &str) -> ContentBlock {
    ContentBlock::from(text.to_owned())
}

fn agent() -> AgentSummary {
    AgentSummary {
        id: "claude".to_owned(),
        name: "Claude".to_owned(),
        source: AgentSource::Preset,
        version: Some("0.31.0".to_owned()),
        installed: true,
        description: None,
    }
}

fn initialize() -> InitializeResponse {
    InitializeResponse::new(ProtocolVersion::V1)
        .agent_info(Implementation::new("claude-agent-acp", "0.31.0"))
}

fn permission() -> RequestPermissionRequest {
    RequestPermissionRequest::new(
        "s-1",
        ToolCallUpdate::new("t-1", ToolCallUpdateFields::new().title("Write a.rs")),
        vec![
            PermissionOption::new("once", "Allow once", PermissionOptionKind::AllowOnce),
            PermissionOption::new("no", "Reject", PermissionOptionKind::RejectOnce),
        ],
    )
}

fn pending() -> PendingRequest {
    PendingRequest {
        id: "p-1".to_owned(),
        thread_id: Some("s-1".into()),
        created_at: 1_760_180_001_000,
        request: PendingKind::Permission {
            request: permission(),
        },
    }
}

fn release(version: &str) -> AgentRelease {
    AgentRelease {
        name: "@agentclientprotocol/claude-agent-acp".to_owned(),
        version: version.to_owned(),
    }
}

fn update() -> AgentUpdate {
    AgentUpdate {
        agent_id: "claude".to_owned(),
        name: "@agentclientprotocol/claude-agent-acp".to_owned(),
        running: "0.31.0".to_owned(),
        latest: "0.32.0".to_owned(),
    }
}

fn thread_agent(version: &str) -> ThreadAgent {
    ThreadAgent {
        id: "claude".to_owned(),
        name: "Claude".to_owned(),
        initialize: initialize(),
        release: Some(release(version)),
    }
}

/// The Host's own server, connected, a configured server passed on, and one skipped.
fn mcp_servers() -> Vec<McpServerStatus> {
    vec![
        McpServerStatus {
            name: "weave".to_owned(),
            source: McpServerSource::Host,
            transport: Some(McpTransport::Acp),
            state: McpServerState::Connected,
            reason: None,
        },
        McpServerStatus {
            name: "github".to_owned(),
            source: McpServerSource::Config,
            transport: Some(McpTransport::Stdio),
            state: McpServerState::Passed,
            reason: None,
        },
        McpServerStatus {
            name: "docs".to_owned(),
            source: McpServerSource::Config,
            transport: None,
            state: McpServerState::Skipped,
            reason: Some("the agent does not support the sse transport".to_owned()),
        },
    ]
}

fn state() -> ThreadState {
    ThreadState {
        thread_id: "s-1".into(),
        agent: thread_agent("0.31.0"),
        cwd: "/repo".into(),
        additional_directories: vec!["/docs".into()],
        git: Some(git()),
        title: Some("Fix the parser".to_owned()),
        state: ThreadStatus::Open,
        activity: Activity::Waiting,
        clients: 2,
        blank: false,
        policy: PermissionPolicy::ask(),
        modes: Some(SessionModeState::new(
            "default",
            vec![
                SessionMode::new("default", "Default"),
                SessionMode::new("plan", "Plan"),
            ],
        )),
        config_options: Vec::new(),
        turns: vec![RunningTurn {
            thread_id: "s-1".into(),
            started_at: 1_760_180_000_000,
            origin: TurnOrigin::Client {
                name: "weave-tui".to_owned(),
                id: "c7".to_owned(),
                device: None,
            },
            turn_id: Some("t-7".to_owned()),
        }],
        queue: vec![queued()],
        queue_paused: None,
        pending: vec![pending()],
        subagents: vec!["s-1-child".into()],
        journal: JournalHead {
            id: "j-1760180000000".to_owned(),
            head: 41,
        },
        notices: vec!["The agent doesn't support MCP server docs over SSE; skipped".to_owned()],
        mcp_servers: mcp_servers(),
        trace: None,
        update: Some(update()),
        started_by: None,
        started_by_host: None,
        continued_in: None,
        labels: Vec::new(),
    }
}

fn tui() -> TurnOrigin {
    TurnOrigin::Client {
        name: "weave-tui".to_owned(),
        id: "c7".to_owned(),
        device: None,
    }
}

fn queued() -> QueuedPrompt {
    QueuedPrompt {
        id: "q-3".to_owned(),
        prompt: vec![text("then update the docs")],
        origin: tui(),
        queued_at: 1_760_180_000_500,
    }
}

fn host_info() -> HostInfo {
    HostInfo {
        id: "8ZpX3kqW1m0aLr9TQv2cYw".to_owned(),
        version: "0.1.0".to_owned(),
        pid: 4242,
        started_at: 1_760_180_000_000,
        projects_root: None,
    }
}

fn acp_info() -> AcpInfo {
    AcpInfo {
        protocol_version: 1,
        unstable: vec!["session_compaction".to_owned(), "subagents".to_owned()],
    }
}

fn jwk() -> Jwk {
    Jwk {
        kty: "EC".to_owned(),
        crv: "P-256".to_owned(),
        x: "f83OJ3D2xF1Bg8vub9tLe1gHMzV76e8Tus9uPHvRVEU".to_owned(),
        y: "x_FEzRu9m36HLN_tue659LNpXW6pCyStikYjKIWI5a0".to_owned(),
    }
}

fn device() -> Device {
    Device {
        id: "d-3q8Hf0aZ".to_owned(),
        name: "Jaco's iPad".to_owned(),
        paired_at: 1_760_180_000_000,
        last_seen_at: Some(1_760_180_005_000),
        connections: 1,
        service: false,
    }
}

fn listing() -> ThreadListing {
    ThreadListing {
        info: SessionInfo::new("s-1", "/repo").title("Fix the parser".to_owned()),
        agent_id: "claude".to_owned(),
        state: ThreadStatus::Open,
        activity: Some(Activity::Running),
        clients: 1,
        headless: false,
        last_activity_at: Some(1_760_180_001_234),
        git: Some(git()),
        started_by: None,
        started_by_host: None,
        opened_by: Some(TurnOrigin::Client {
            name: "weave-app".to_owned(),
            id: "c9".to_owned(),
            device: Some("Jaco's iPad".to_owned()),
        }),
        opened_at: Some(1_760_180_000_500),
        continued_in: None,
        labels: Vec::new(),
        context: None,
        last_compaction: None,
        last_message: None,
        last_message_at: None,
    }
}

fn git() -> GitLocation {
    GitLocation {
        repo: "/repo".into(),
        worktree: "/repo".into(),
        branch: Some("main".to_owned()),
        remote: Some("github.com/jacobfvanzyl/weave".to_owned()),
    }
}

#[test]
fn hello() {
    insta::assert_json_snapshot!(
        "hello_request",
        message(&HelloRequest {
            protocol: VersionRange::supported(),
            client: ClientInfo {
                name: "weave-tui".to_owned(),
                version: "0.1.0".to_owned(),
            },
            auth: Auth::Local,
            capabilities: ClientCapabilities {
                terminal_sign_in: true,
                client_tools: Vec::new(),
            },
        })
    );
    insta::assert_json_snapshot!(
        "hello_request_client_tools",
        message(&HelloRequest {
            protocol: VersionRange::supported(),
            client: ClientInfo {
                name: "weave-tui".to_owned(),
                version: "0.1.0".to_owned(),
            },
            auth: Auth::Local,
            capabilities: ClientCapabilities {
                terminal_sign_in: true,
                client_tools: vec![CLIPBOARD_WRITE.to_owned()],
            },
        })
    );
    insta::assert_json_snapshot!(
        "hello_response_client_tools",
        round_trip(&HelloResponse {
            protocol: PROTOCOL_VERSION,
            client_id: "c7".to_owned(),
            host: host_info(),
            features: vec![CLIENT_TOOLS_FEATURE.to_owned()],
            acp: acp_info(),
            device: None,
        })
    );
    insta::assert_json_snapshot!(
        "hello_response",
        round_trip(&HelloResponse {
            protocol: PROTOCOL_VERSION,
            client_id: "c7".to_owned(),
            host: host_info(),
            features: Vec::new(),
            acp: acp_info(),
            device: None,
        })
    );
    insta::assert_json_snapshot!(
        "hello_response_remote",
        round_trip(&HelloResponse {
            protocol: PROTOCOL_VERSION,
            client_id: "c9".to_owned(),
            host: host_info(),
            features: vec![CARRY_FEATURE.to_owned()],
            acp: acp_info(),
            device: Some(DeviceInfo {
                id: "d-3q8Hf0aZ".to_owned(),
                name: "Jaco's iPad".to_owned(),
                service: false,
            }),
        })
    );
    insta::assert_json_snapshot!(
        "hello_request_device",
        message(&HelloRequest {
            protocol: VersionRange::supported(),
            client: ClientInfo {
                name: "weave-ios".to_owned(),
                version: "0.1.0".to_owned(),
            },
            auth: Auth::Device {
                device_id: "d-3q8Hf0aZ".to_owned(),
                signature: "MEUCIQDsig".to_owned(),
            },
            capabilities: ClientCapabilities::default(),
        })
    );
    insta::assert_json_snapshot!(
        "hello_request_pair",
        message(&HelloRequest {
            protocol: VersionRange::supported(),
            client: ClientInfo {
                name: "weave-ios".to_owned(),
                version: "0.1.0".to_owned(),
            },
            auth: Auth::Pair {
                code: "4F1N2K7Q9R3T5V8W0X6Y2Z4A1B".to_owned(),
                device: NewDevice {
                    name: "Jaco's iPad".to_owned(),
                    public_key: jwk(),
                    service: false,
                },
            },
            capabilities: ClientCapabilities::default(),
        })
    );
    insta::assert_json_snapshot!("challenge_request", message(&ChallengeRequest {}));
    insta::assert_json_snapshot!(
        "challenge_response",
        round_trip(&ChallengeResponse {
            host_id: "8ZpX3kqW1m0aLr9TQv2cYw".to_owned(),
            nonce: "q1w2e3r4t5y6u7i8o9p0a1s2d3f4g5h6j7k8l9z0x1c".to_owned(),
            expires_at: 1_760_180_030_000,
        })
    );
    insta::assert_json_snapshot!(
        "auth",
        round_trip(&Auth::Token {
            token: "secret".to_owned()
        })
    );
}

#[test]
fn devices() {
    insta::assert_json_snapshot!(
        "offer_device_request",
        message(&OfferDeviceRequest {
            name: Some("Jaco's iPad".to_owned()),
        })
    );
    insta::assert_json_snapshot!(
        "offer_device_response",
        round_trip(&OfferDeviceResponse {
            code: "4F1N2K7Q9R3T5V8W0X6Y2Z4A1B".to_owned(),
            expires_at: 1_760_180_300_000,
            url: Some("wss://mac.example.ts.net:7341".to_owned()),
        })
    );
    insta::assert_json_snapshot!(
        "device_paired_notification",
        message(&DevicePairedNotification { device: device() })
    );
    insta::assert_json_snapshot!("list_devices_request", message(&ListDevicesRequest {}));
    insta::assert_json_snapshot!(
        "list_devices_response",
        round_trip(&ListDevicesResponse {
            devices: vec![device()],
        })
    );
    insta::assert_json_snapshot!(
        "revoke_device_request",
        message(&RevokeDeviceRequest {
            device_id: "d-3q8Hf0aZ".to_owned(),
        })
    );
}

/// Services, such as the Dispatcher, and the person's other Hosts it reaches for a Host's
/// agents (ADR 0029): turns there name the thread on the calling Host that asks, and reports
/// name the thread they're on.
#[test]
fn services_and_other_hosts() {
    insta::assert_json_snapshot!(
        "service_pairing",
        round_trip(&Auth::Pair {
            code: "4F1N2K7Q9R3T5V8W0X6Y2Z4A1B".to_owned(),
            device: NewDevice {
                name: "Dispatcher".to_owned(),
                public_key: jwk(),
                service: true,
            },
        })
    );
    insta::assert_json_snapshot!(
        "service_device",
        round_trip(&Device {
            name: "Dispatcher".to_owned(),
            service: true,
            ..device()
        })
    );
    insta::assert_json_snapshot!(
        "service_device_info",
        round_trip(&DeviceInfo {
            id: "d-3q8Hf0aZ".to_owned(),
            name: "Dispatcher".to_owned(),
            service: true,
        })
    );
    let caller = OtherThread {
        thread_id: "sess-a".into(),
        host: "h-2Lm9".to_owned(),
        host_name: Some("mini".to_owned()),
    };
    let run = RunRequest {
        agent_id: "codex".to_owned(),
        cwd: "~/src/app".into(),
        remote: Some("github.com/jaco/app".to_owned()),
        thread_id: None,
        additional_directories: Vec::new(),
        mode: None,
        prompt: vec![ContentBlock::from("Review the auth change")],
        policy: PermissionPolicy::ask(),
        attach: false,
        trace: false,
        key: Some("Yk9…".to_owned()),
        caller: Some(caller),
        origin: None,
        labels: Vec::new(),
    };
    insta::assert_json_snapshot!("other_host_run_request", message(&run));
    insta::assert_json_snapshot!(
        "service_run_request",
        message(&RunRequest {
            agent_id: "claude".to_owned(),
            cwd: "/Users/jaco/src/app".into(),
            remote: None,
            thread_id: None,
            additional_directories: Vec::new(),
            mode: None,
            prompt: vec![ContentBlock::from(
                "Review yesterday's merged pull requests"
            )],
            policy: PermissionPolicy::ask(),
            attach: false,
            trace: false,
            key: Some("daily-review@1760180000000".to_owned()),
            caller: None,
            origin: Some(ServiceOrigin {
                label: "schedule daily-review".to_owned(),
                id: "o-01J9Z".to_owned(),
            }),
            labels: Vec::new(),
        })
    );
    insta::assert_json_snapshot!(
        "service_turn_origin",
        round_trip(&TurnOrigin::Service {
            name: "Dispatcher".to_owned(),
            label: "schedule daily-review".to_owned(),
            id: "o-01J9Z".to_owned(),
        })
    );
    insta::assert_json_snapshot!(
        "other_host_turn_origin",
        round_trip(&TurnOrigin::Thread {
            thread_id: "sess-a".into(),
            host: Some("h-2Lm9".to_owned()),
            host_name: Some("mini".to_owned()),
            report: false,
        })
    );
    insta::assert_json_snapshot!(
        "declare_tools_hosts_request",
        message(&DeclareToolsRequest {
            tools: Vec::new(),
            hosts: true,
        })
    );
    let tool_caller = ToolCaller {
        thread_id: "sess-a".into(),
        agent_id: "claude".to_owned(),
        cwd: "/Users/jaco/src/app".into(),
        policy: PermissionPolicy::ask(),
        labels: Vec::new(),
    };
    insta::assert_json_snapshot!(
        "host_call_notification",
        message(&HostCallNotification {
            call_id: "c-2".to_owned(),
            host: Some("studio".to_owned()),
            call: HostCall::Run(Box::new(RunRequest {
                caller: None,
                key: None,
                ..run
            })),
            caller: tool_caller.clone(),
            room: Some(2),
        })
    );
    insta::assert_json_snapshot!(
        "list_hosts_call_notification",
        message(&HostCallNotification {
            call_id: "c-3".to_owned(),
            host: None,
            call: HostCall::ListHosts,
            caller: tool_caller.clone(),
            room: None,
        })
    );
    insta::assert_json_snapshot!(
        "list_projects_call_notification",
        message(&HostCallNotification {
            call_id: "c-4".to_owned(),
            host: None,
            call: HostCall::ListProjects,
            caller: tool_caller,
            room: None,
        })
    );
    insta::assert_json_snapshot!(
        "report_thread_request",
        message(&ReportThreadRequest {
            thread_id: "sess-a".into(),
            about: OtherThread {
                thread_id: "sess-b".into(),
                host: "h-7Rk2".to_owned(),
                host_name: Some("studio".to_owned()),
            },
            text: "[weave] Thread sess-b (codex) on studio finished its turn.".to_owned(),
            key: Some("dispatcher/w-1".to_owned()),
        })
    );
}

#[test]
fn agents() {
    insta::assert_json_snapshot!(
        "list_agents_request",
        message(&ListAgentsRequest {
            include_registry: true,
            refresh: false,
        })
    );
    insta::assert_json_snapshot!(
        "list_agents_response",
        round_trip(&ListAgentsResponse {
            agents: vec![agent()],
            default_agent: Some("claude".to_owned()),
        })
    );
    insta::assert_json_snapshot!(
        "get_agent_request",
        message(&GetAgentRequest {
            agent_id: "claude".to_owned(),
        })
    );
    insta::assert_json_snapshot!(
        "get_agent_response",
        round_trip(&GetAgentResponse {
            agent: agent(),
            initialize: initialize(),
        })
    );
    insta::assert_json_snapshot!(
        "authenticate_agent_request",
        message(&AuthenticateAgentRequest {
            agent_id: "claude".to_owned(),
            method_id: "oauth".into(),
        })
    );
    insta::assert_json_snapshot!(
        "terminal_sign_in_request",
        message(&TerminalSignInRequest {
            agent_id: "claude".to_owned(),
            method_id: "login".into(),
        })
    );
    insta::assert_json_snapshot!(
        "terminal_sign_in_response",
        round_trip(&TerminalSignInResponse {
            command: "claude-agent-acp".to_owned(),
            args: vec!["--login".to_owned()],
            env: BTreeMap::from([("LOG".to_owned(), "debug".to_owned())]),
        })
    );
    insta::assert_json_snapshot!(
        "logout_agent_request",
        message(&LogoutAgentRequest {
            agent_id: "claude".to_owned(),
        })
    );
    insta::assert_json_snapshot!("empty", round_trip(&Empty {}));
}

#[test]
fn threads() {
    insta::assert_json_snapshot!(
        "list_threads_request",
        message(&ListThreadsRequest {
            agent_id: Some("claude".to_owned()),
            cwd: Some("/repo".into()),
            repo: None,
            activity: None,
            cursor: None,
            labels: Vec::new(),
        })
    );
    insta::assert_json_snapshot!(
        "list_threads_request_in_a_repository",
        message(&ListThreadsRequest {
            repo: Some("/repo/src".into()),
            ..ListThreadsRequest::default()
        })
    );
    insta::assert_json_snapshot!(
        "list_threads_response",
        round_trip(&ListThreadsResponse {
            threads: vec![listing()],
            next_cursor: Some("page-2".to_owned()),
        })
    );
    insta::assert_json_snapshot!(
        "list_threads_request_by_labels",
        message(&ListThreadsRequest {
            labels: vec!["bot:daily".to_owned()],
            ..ListThreadsRequest::default()
        })
    );
    insta::assert_json_snapshot!(
        "watch_threads_request",
        message(&WatchThreadsRequest::default())
    );
    insta::assert_json_snapshot!(
        "watch_threads_request_by_labels",
        message(&WatchThreadsRequest {
            labels: vec!["dispatcher".to_owned()],
        })
    );
    insta::assert_json_snapshot!(
        "watch_threads_response",
        round_trip(&WatchThreadsResponse {
            threads: vec![listing()],
        })
    );
    insta::assert_json_snapshot!(
        "unwatch_threads_request",
        message(&UnwatchThreadsRequest {})
    );
    insta::assert_json_snapshot!(
        "thread_updated_notification",
        message(&ThreadUpdatedNotification { thread: listing() })
    );
    insta::assert_json_snapshot!(
        "thread_removed_notification",
        message(&ThreadRemovedNotification {
            thread_id: "s-1".into(),
        })
    );
    insta::assert_json_snapshot!(
        "create_thread_request",
        message(&CreateThreadRequest {
            agent_id: "claude".to_owned(),
            cwd: "/repo".into(),
            additional_directories: Vec::new(),
            mode: Some("plan".to_owned()),
            policy: None,
            trace: false,
            labels: Vec::new(),
        })
    );
    insta::assert_json_snapshot!("thread_state", round_trip(&state()));
    insta::assert_json_snapshot!(
        "attach_thread_request",
        message(&AttachThreadRequest {
            thread_id: "s-1".into(),
            after: Some(JournalPosition {
                journal: "j-1760180000000".to_owned(),
                seq: 40,
            }),
            agent_id: None,
            cwd: None,
            trace: false,
            observe: false,
        })
    );
    // A script following a thread observes it.
    insta::assert_json_snapshot!(
        "attach_thread_request_observing",
        message(&AttachThreadRequest {
            thread_id: "s-1".into(),
            after: None,
            agent_id: None,
            cwd: None,
            trace: false,
            observe: true,
        })
    );
    insta::assert_json_snapshot!(
        "attach_thread_response",
        round_trip(&AttachThreadResponse {
            state: state(),
            replay: Replay {
                from: 41,
                reset: false,
            },
        })
    );
    insta::assert_json_snapshot!(
        "detach_thread_request",
        message(&DetachThreadRequest {
            thread_id: "s-1".into(),
            close: CloseWhen::IfUnused,
        })
    );
    insta::assert_json_snapshot!(
        "close_thread_request",
        message(&CloseThreadRequest {
            thread_id: "s-1".into(),
        })
    );
    insta::assert_json_snapshot!(
        "delete_thread_request",
        message(&DeleteThreadRequest {
            thread_id: "s-1".into(),
            agent_id: Some("claude".to_owned()),
        })
    );
    insta::assert_json_snapshot!(
        "rename_thread_request",
        message(&RenameThreadRequest {
            thread_id: "s-1".into(),
            title: "Parser fixes".to_owned(),
        })
    );
    insta::assert_json_snapshot!(
        "label_thread_request",
        message(&LabelThreadRequest {
            thread_id: "s-1".into(),
            add: vec!["bot:daily".to_owned()],
            remove: vec!["draft".to_owned()],
        })
    );
    insta::assert_json_snapshot!(
        "label_thread_response",
        round_trip(&LabelThreadResponse {
            labels: vec!["dispatcher".to_owned(), "bot:daily".to_owned()],
        })
    );
    insta::assert_json_snapshot!(
        "set_successor_request",
        message(&SetSuccessorRequest {
            thread_id: "s-1".into(),
            successor: "s-2".into(),
        })
    );
    insta::assert_json_snapshot!(
        "set_mode_request",
        message(&SetModeRequest {
            thread_id: "s-1".into(),
            mode_id: "plan".into(),
        })
    );
    insta::assert_json_snapshot!(
        "set_config_option_request",
        message(&SetConfigOptionRequest {
            thread_id: "s-1".into(),
            config_id: "thinking".into(),
            value: SessionConfigOptionValue::Boolean { value: true },
        })
    );
    insta::assert_json_snapshot!(
        "run_request",
        message(&RunRequest {
            agent_id: "codex".to_owned(),
            cwd: "/repo".into(),
            remote: None,
            thread_id: None,
            additional_directories: Vec::new(),
            mode: None,
            prompt: vec![text("fix the tests")],
            policy: PermissionPolicy::headless(vec![ToolKind::Read, ToolKind::Edit]),
            attach: false,
            trace: false,
            key: None,
            caller: None,
            origin: None,
            labels: Vec::new(),
        })
    );
    insta::assert_json_snapshot!(
        "run_request_keyed",
        message(&RunRequest {
            agent_id: "codex".to_owned(),
            cwd: "/repo".into(),
            remote: None,
            thread_id: None,
            additional_directories: Vec::new(),
            mode: None,
            prompt: vec![text("fix the tests")],
            policy: PermissionPolicy::headless(vec![ToolKind::Read]),
            attach: false,
            trace: false,
            key: Some("nightly-2026-10-23".to_owned()),
            caller: None,
            origin: None,
            labels: Vec::new(),
        })
    );
    insta::assert_json_snapshot!(
        "run_response",
        round_trip(&RunResponse {
            thread_id: "s-2".into(),
            turn_id: Some("t-1".to_owned()),
            state: None,
            policy: None,
        })
    );
}

#[test]
fn review() {
    use weave_host_protocol::review::ChangeKind;
    use weave_host_protocol::review::ChangedFile;
    use weave_host_protocol::review::ComparisonState;
    use weave_host_protocol::review::FileComparison;
    use weave_host_protocol::review::ReviewRequest;
    use weave_host_protocol::review::ReviewResponse;
    use weave_host_protocol::review::ReviewSource;

    insta::assert_json_snapshot!(
        "review_request",
        message(&ReviewRequest {
            thread_id: "wt-1".into(),
            source: ReviewSource::Branch {
                name: "main".into()
            },
            path: Some("src/main.rs".into()),
        })
    );
    insta::assert_json_snapshot!(
        "review_response",
        round_trip(&ReviewResponse {
            repo: "/project".into(),
            worktree: "/checkout".into(),
            head: Some("a".repeat(40)),
            base: Some("b".repeat(40)),
            files: vec![ChangedFile {
                path: "src/main.rs".into(),
                previous_path: Some("main.rs".into()),
                kind: ChangeKind::Renamed,
            }],
            truncated: false,
            branches: Vec::new(),
            commits: Vec::new(),
            comparison: Some(FileComparison {
                path: "src/main.rs".into(),
                revision: "pair-revision".into(),
                state: ComparisonState::Ready,
                before: Some("before\n".into()),
                after: Some("after\n".into()),
            }),
        })
    );
}

#[test]
fn files() {
    insta::assert_json_snapshot!(
        "preview_file_request",
        message(&PreviewFileRequest {
            thread_id: "wt-1".into(),
            path: "src/main.rs".into(),
            read: Some(PreviewRead {
                ticket: "one-use".to_owned(),
                allow_outside: false,
            }),
        })
    );
    insta::assert_json_snapshot!(
        "preview_file_response",
        round_trip(&PreviewFileResponse {
            path: "/work/src/main.rs".into(),
            size: 2,
            outside: false,
            revision: "object-revision".to_owned(),
            ticket: None,
            data: Some("YQo=".to_owned()),
        })
    );
    insta::assert_json_snapshot!(
        "list_files_request",
        message(&ListFilesRequest {
            path: Some("/Users/jaco/Projects".into()),
            hidden: true,
        })
    );
    insta::assert_json_snapshot!(
        "list_files_response",
        round_trip(&ListFilesResponse {
            path: "/Users/jaco/Projects".into(),
            parent: Some("/Users/jaco".into()),
            home: "/Users/jaco".into(),
            entries: vec![
                FileEntry {
                    name: "weave".to_owned(),
                    kind: FileKind::Directory,
                },
                FileEntry {
                    name: "notes.md".to_owned(),
                    kind: FileKind::File,
                },
                FileEntry {
                    name: "socket".to_owned(),
                    kind: FileKind::Other,
                },
            ],
            truncated: false,
        })
    );
}

#[test]
fn worktrees() {
    insta::assert_json_snapshot!(
        "list_worktrees_request",
        message(&ListWorktreesRequest {
            repo: "/Users/jaco/Projects/weave".into(),
        })
    );
    insta::assert_json_snapshot!(
        "list_worktrees_response",
        round_trip(&ListWorktreesResponse {
            repo: "/Users/jaco/Projects/weave".into(),
            remote: Some("github.com/jacobfvanzyl/weave".to_owned()),
            default_branch: Some("main".to_owned()),
            worktrees: vec![
                Worktree {
                    path: "/Users/jaco/Projects/weave".into(),
                    branch: Some("main".to_owned()),
                    head: Some("4ec84ecd295eb5d9052c10dc5cc2f28a082c7fff".to_owned()),
                    primary: true,
                    changes: false,
                    divergence: Some(Divergence::default()),
                    upstream: Some(Upstream {
                        name: "origin/main".to_owned(),
                        divergence: Divergence {
                            ahead: 0,
                            behind: 2,
                        },
                    }),
                    threads: vec!["s-1".into()],
                },
                Worktree {
                    path: "/Users/jaco/Projects/weave.feature-auth".into(),
                    branch: Some("feature/auth".to_owned()),
                    head: Some("b772e68a3d0c4f1e9b2a7c5d8e6f1a2b3c4d5e6f".to_owned()),
                    primary: false,
                    changes: true,
                    divergence: Some(Divergence {
                        ahead: 3,
                        behind: 1,
                    }),
                    upstream: None,
                    threads: Vec::new(),
                },
                Worktree {
                    path: "/Users/jaco/Projects/weave.review".into(),
                    branch: None,
                    head: Some("41ee083c9d7e5f2a1b3c4d5e6f7a8b9c0d1e2f3a".to_owned()),
                    primary: false,
                    changes: false,
                    divergence: None,
                    upstream: None,
                    threads: Vec::new(),
                },
            ],
        })
    );
    insta::assert_json_snapshot!(
        "list_worktree_bases_request",
        message(&ListWorktreeBasesRequest {
            repo: "/Users/jaco/Projects/weave".into(),
            query: Some("main".to_owned()),
            cursor: Some(100),
        })
    );
    insta::assert_json_snapshot!(
        "list_worktree_bases_response",
        round_trip(&ListWorktreeBasesResponse {
            branches: vec![
                WorktreeBase {
                    name: "main".to_owned(),
                    remote: None,
                    head: "41ee083c9d7e5f2a1b3c4d5e6f7a8b9c0d1e2f3a".to_owned(),
                    fetch: Some(RemoteBranch {
                        remote: "team".to_owned(),
                        name: "trunk".to_owned()
                    }),
                },
                WorktreeBase {
                    name: "main".to_owned(),
                    remote: Some("origin".to_owned()),
                    head: "bf2017075240a57d328b88b55cb671c32c0ffb14".to_owned(),
                    fetch: None,
                },
            ],
            next_cursor: Some(200),
            has_origin: true,
        })
    );
    let create = CreateWorktreeRequest {
        repo: "/Users/jaco/Projects/weave".into(),
        branch: "feature/auth".to_owned(),
        base: Some("main".to_owned()),
        fetch_from: None,
        require_local: false,
    };
    insta::assert_json_snapshot!("create_worktree_request", message(&create));
    insta::assert_json_snapshot!(
        "create_worktree_from_origin_request",
        message(&CreateWorktreeRequest {
            fetch_from: Some("origin".to_owned()),
            ..create.clone()
        })
    );
    insta::assert_json_snapshot!(
        "create_worktree_existing_request",
        message(&CreateWorktreeRequest {
            base: None,
            require_local: true,
            ..create
        })
    );
    insta::assert_json_snapshot!(
        "create_worktree_response",
        round_trip(&CreateWorktreeResponse {
            path: "/Users/jaco/Projects/weave.feature-auth".into(),
            branch: "feature/auth".to_owned(),
            created_branch: true,
        })
    );
    insta::assert_json_snapshot!(
        "init_repository_request",
        message(&InitRepositoryRequest {
            path: "~/bots/odin".into(),
            files: vec![
                RepositoryFile {
                    path: "AGENTS.md".into(),
                    text: "# odin\n".to_owned(),
                },
                RepositoryFile {
                    path: "CLAUDE.md".into(),
                    text: "@AGENTS.md\n".to_owned(),
                },
            ],
            message: "Start odin's home".to_owned(),
        })
    );
    insta::assert_json_snapshot!(
        "init_repository_response",
        round_trip(&InitRepositoryResponse {
            path: "/home/jaco/bots/odin".into(),
            created: true,
            initialized: true,
            files: Some(FilesMade::Committed),
        })
    );
    insta::assert_json_snapshot!(
        "init_repository_response_kept",
        round_trip(&InitRepositoryResponse {
            path: "/home/jaco/bots/odin".into(),
            created: false,
            initialized: false,
            files: Some(FilesMade::Kept {
                file: "AGENTS.md".into(),
            }),
        })
    );
    insta::assert_json_snapshot!(
        "init_repository_response_uncommitted",
        round_trip(&InitRepositoryResponse {
            path: "/home/jaco/bots/odin".into(),
            created: false,
            initialized: true,
            files: Some(FilesMade::Uncommitted {
                why: "git has no user.name and user.email to commit them as".to_owned(),
            }),
        })
    );
    insta::assert_json_snapshot!(
        "remove_worktree_request",
        message(&RemoveWorktreeRequest {
            path: "/Users/jaco/Projects/weave.feature-auth".into(),
            force: true,
            delete_branch: false,
        })
    );
    insta::assert_json_snapshot!(
        "remove_worktree_response",
        round_trip(&RemoveWorktreeResponse {
            closed: vec!["s-2".into()],
            branch: Some("feature/auth".to_owned()),
            branch_deleted: false,
        })
    );
    insta::assert_json_snapshot!(
        "release_worktree_request",
        message(&ReleaseWorktreeRequest {
            path: "/Users/jaco/Projects/weave.feature-auth".into(),
        })
    );
    insta::assert_json_snapshot!(
        "release_worktree_response",
        round_trip(&ReleaseWorktreeResponse {
            closed: vec!["s-2".into()],
        })
    );
}

#[test]
fn turns() {
    insta::assert_json_snapshot!(
        "start_turn_request",
        message(&StartTurnRequest {
            thread_id: "s-1".into(),
            prompt: vec![text("hello")],
            key: None,
        })
    );
    insta::assert_json_snapshot!(
        "start_turn_request_keyed",
        message(&StartTurnRequest {
            thread_id: "s-1".into(),
            prompt: vec![text("hello")],
            key: Some("0b6f8f9e-6d1c-4d55-9a53-2d0f6f7f1c11".to_owned()),
        })
    );
    insta::assert_json_snapshot!(
        "start_turn_response",
        round_trip(&StartTurnResponse {
            seq: 42,
            turn_id: Some("t-4".to_owned()),
        })
    );
    insta::assert_json_snapshot!(
        "cancel_turn_request",
        message(&CancelTurnRequest {
            thread_id: "s-1".into(),
        })
    );
    insta::assert_json_snapshot!(
        "steer_turn_request",
        message(&SteerTurnRequest {
            thread_id: "s-1".into(),
            prompt: vec![text("use the other branch")],
            caller: None,
            origin: None,
        })
    );
    insta::assert_json_snapshot!(
        "steer_turn_response",
        round_trip(&SteerTurnResponse {
            outcome: SteerOutcome::Steered,
            seq: Some(43),
            turn_id: Some("t-4".to_owned()),
        })
    );
    insta::assert_json_snapshot!(
        "steer_turn_response_not_running",
        round_trip(&SteerTurnResponse {
            outcome: SteerOutcome::NotRunning,
            seq: None,
            turn_id: None,
        })
    );
}

#[test]
fn delegated_threads() {
    let delegated = ThreadListing {
        info: SessionInfo::new("s-2", "/repo").title("Port the tests".to_owned()),
        agent_id: "codex".to_owned(),
        started_by: Some("s-1".into()),
        ..listing()
    };
    insta::assert_json_snapshot!(
        "get_thread_request",
        message(&GetThreadRequest {
            thread_id: "s-2".into(),
            turn_id: None,
        })
    );
    insta::assert_json_snapshot!(
        "get_thread_request_for_a_turn",
        message(&GetThreadRequest {
            thread_id: "s-2".into(),
            turn_id: Some("q-3".to_owned()),
        })
    );
    insta::assert_json_snapshot!(
        "get_thread_response",
        round_trip(&GetThreadResponse {
            thread: delegated.clone(),
            latest_turn: Some(LatestTurn {
                turn_id: Some("t-1".to_owned()),
                continues: None,
                continued_in: None,
                state: TurnState::Ended,
                prompt: vec![text("port the parser's tests to the new runner")],
                origin: TurnOrigin::Thread {
                    thread_id: "s-1".into(),
                    report: false,
                    host: None,
                    host_name: None,
                },
                started_at: 1_760_180_000_000,
                running: false,
                response: Some(PromptResponse::new(StopReason::EndTurn)),
                error: None,
                message: Some("Ported 14 tests; all pass.".to_owned()),
            }),
        })
    );
    insta::assert_json_snapshot!(
        "get_thread_response_interrupted_and_continued",
        round_trip(&GetThreadResponse {
            thread: ThreadListing {
                continued_in: Some("s-3".into()),
                labels: vec!["dispatcher".to_owned(), "bot:daily".to_owned()],
                context: Some(ContextUsage {
                    used: 41_200,
                    size: 200_000,
                }),
                last_compaction: Some(LastCompaction {
                    at: 1_760_179_000_000,
                    used: Some(38_000),
                }),
                ..delegated.clone()
            },
            latest_turn: Some(LatestTurn {
                turn_id: Some("t-1".to_owned()),
                continues: None,
                continued_in: Some("t-2".to_owned()),
                state: TurnState::Interrupted,
                prompt: vec![text("port the parser's tests to the new runner")],
                origin: TurnOrigin::Run {},
                started_at: 1_760_180_000_000,
                running: false,
                response: None,
                error: Some(weave_host_protocol::errors::interrupted()),
                message: None,
            }),
        })
    );
    insta::assert_json_snapshot!(
        "get_thread_response_running",
        round_trip(&GetThreadResponse {
            thread: delegated,
            latest_turn: Some(LatestTurn {
                turn_id: Some("t-1".to_owned()),
                continues: None,
                continued_in: None,
                state: TurnState::Waiting,
                prompt: vec![text("port the parser's tests to the new runner")],
                origin: TurnOrigin::Thread {
                    thread_id: "s-1".into(),
                    report: false,
                    host: None,
                    host_name: None,
                },
                started_at: 1_760_180_000_000,
                running: true,
                response: None,
                error: None,
                message: None,
            }),
        })
    );
}

#[test]
fn queue() {
    insta::assert_json_snapshot!(
        "add_queued_request",
        message(&AddQueuedRequest {
            thread_id: "s-1".into(),
            prompt: vec![text("then update the docs")],
            key: Some("0b6f8f9e-6d1c-4d55-9a53-2d0f6f7f1c12".to_owned()),
            caller: None,
            origin: None,
        })
    );
    insta::assert_json_snapshot!(
        "add_queued_response",
        round_trip(&AddQueuedResponse {
            queued_id: "q-3".to_owned(),
            seq: 44,
            started: false,
        })
    );
    insta::assert_json_snapshot!(
        "add_queued_response_started",
        round_trip(&AddQueuedResponse {
            queued_id: "q-4".to_owned(),
            seq: 45,
            started: true,
        })
    );
    insta::assert_json_snapshot!(
        "remove_queued_request",
        message(&RemoveQueuedRequest {
            thread_id: "s-1".into(),
            queued_id: "q-3".to_owned(),
        })
    );
    insta::assert_json_snapshot!(
        "remove_queued_response",
        round_trip(&RemoveQueuedResponse {
            removed: Some(queued()),
        })
    );
    insta::assert_json_snapshot!(
        "remove_queued_response_gone",
        round_trip(&RemoveQueuedResponse { removed: None })
    );
    insta::assert_json_snapshot!(
        "resume_queue_request",
        message(&ResumeQueueRequest {
            thread_id: "s-1".into(),
        })
    );
    insta::assert_json_snapshot!(
        "attach_thread_response_queue_paused",
        round_trip(&AttachThreadResponse {
            state: ThreadState {
                activity: Activity::Idle,
                turns: Vec::new(),
                pending: Vec::new(),
                queue_paused: Some(QueuePause::Cancelled),
                ..state()
            },
            replay: Replay {
                from: 1,
                reset: true,
            },
        })
    );
}

#[test]
fn events() {
    let event = |seq, event| ThreadEventNotification {
        thread_id: "s-1".into(),
        seq,
        at: 1_760_180_001_234,
        event,
    };
    insta::assert_json_snapshot!(
        "event_visual",
        message(&event(
            41,
            ThreadEvent::Visual {
                visual: weave_host_protocol::visuals::Visual {
                    handle: "v-X".to_owned(),
                    revision: 2,
                    title: "Run times".to_owned(),
                    text: "B was slowest at 18 min.".to_owned(),
                    height: Some(160),
                    sha256: "c320a4623b38fa06c3398158f568a0622e8f6f2151d696391ba25cdb8b5f1d1e"
                        .to_owned(),
                    bytes: 13,
                },
            }
        ))
    );
    insta::assert_json_snapshot!(
        "read_visual_request",
        message(&weave_host_protocol::visuals::ReadVisualRequest {
            thread_id: "s-1".into(),
            handle: "v-X".to_owned(),
            revision: 2,
        })
    );
    insta::assert_json_snapshot!(
        "read_visual_response",
        round_trip(&weave_host_protocol::visuals::ReadVisualResponse {
            html: "<b>18 min</b>".to_owned(),
        })
    );
    insta::assert_json_snapshot!(
        "event_turn_started",
        message(&event(
            41,
            ThreadEvent::TurnStarted {
                thread_id: "s-1".into(),
                prompt: vec![text("hello")],
                origin: TurnOrigin::Client {
                    name: "weave-tui".to_owned(),
                    id: "c7".to_owned(),
                    device: None,
                },
                queued_id: None,
                turn_id: Some("t-1".to_owned()),
                continues: None,
            },
        ))
    );
    insta::assert_json_snapshot!(
        "event_turn_started_remote",
        message(&event(
            41,
            ThreadEvent::TurnStarted {
                thread_id: "s-1".into(),
                prompt: vec![text("hello")],
                origin: TurnOrigin::Client {
                    name: "weave-ios".to_owned(),
                    id: "c9".to_owned(),
                    device: Some("Jaco's iPad".to_owned()),
                },
                queued_id: None,
                turn_id: Some("t-1".to_owned()),
                continues: None,
            },
        ))
    );
    insta::assert_json_snapshot!(
        "event_turn_started_from_the_queue",
        message(&event(
            49,
            ThreadEvent::TurnStarted {
                thread_id: "s-1".into(),
                prompt: vec![text("then update the docs")],
                origin: tui(),
                queued_id: Some("q-3".to_owned()),
                turn_id: Some("q-3".to_owned()),
                continues: None,
            },
        ))
    );
    insta::assert_json_snapshot!(
        "event_turn_started_by_another_thread",
        message(&event(
            41,
            ThreadEvent::TurnStarted {
                thread_id: "s-2".into(),
                prompt: vec![text("port the parser's tests to the new runner")],
                origin: TurnOrigin::Thread {
                    thread_id: "s-1".into(),
                    report: false,
                    host: None,
                    host_name: None,
                },
                queued_id: None,
                turn_id: Some("t-1".to_owned()),
                continues: None,
            },
        ))
    );
    insta::assert_json_snapshot!(
        "event_turn_started_by_a_report",
        message(&event(
            47,
            ThreadEvent::TurnStarted {
                thread_id: "s-1".into(),
                prompt: vec![text(
                    "[weave] Thread s-2 (codex) finished its turn. Its agent's last message:\n\n\
                     Ported 14 tests; all pass."
                )],
                origin: TurnOrigin::Thread {
                    thread_id: "s-2".into(),
                    report: true,
                    host: None,
                    host_name: None,
                },
                queued_id: None,
                turn_id: Some("t-1".to_owned()),
                continues: None,
            },
        ))
    );
    insta::assert_json_snapshot!(
        "event_queued",
        message(&event(
            44,
            ThreadEvent::Queued {
                queued_id: "q-3".to_owned(),
                prompt: vec![text("then update the docs")],
                origin: tui(),
            },
        ))
    );
    insta::assert_json_snapshot!(
        "event_unqueued",
        message(&event(
            50,
            ThreadEvent::Unqueued {
                queued_id: "q-5".to_owned(),
                by: Some(TurnOrigin::Client {
                    name: "weave-app".to_owned(),
                    id: "c9".to_owned(),
                    device: Some("Jaco's iPad".to_owned()),
                }),
            },
        ))
    );
    insta::assert_json_snapshot!(
        "event_queue_paused",
        message(&event(
            51,
            ThreadEvent::QueuePaused {
                reason: QueuePause::Cancelled,
            },
        ))
    );
    insta::assert_json_snapshot!(
        "event_queue_resumed",
        message(&event(52, ThreadEvent::QueueResumed { by: Some(tui()) }))
    );
    insta::assert_json_snapshot!(
        "event_renamed",
        message(&event(
            39,
            ThreadEvent::Renamed {
                title: "Parser fixes".to_owned(),
                by: Some(TurnOrigin::Client {
                    name: "weave-app".to_owned(),
                    id: "c9".to_owned(),
                    device: Some("Jaco's iPad".to_owned()),
                }),
            },
        ))
    );
    insta::assert_json_snapshot!(
        "event_renamed_by_its_agent",
        message(&event(
            39,
            ThreadEvent::Renamed {
                title: "Parser fixes".to_owned(),
                by: None,
            },
        ))
    );
    insta::assert_json_snapshot!(
        "event_labelled",
        message(&event(
            39,
            ThreadEvent::Labelled {
                labels: vec!["dispatcher".to_owned(), "bot:daily".to_owned()],
                by: None,
            },
        ))
    );
    insta::assert_json_snapshot!(
        "event_continued_in",
        message(&event(
            39,
            ThreadEvent::ContinuedIn {
                successor: "s-2".into(),
                by: Some(TurnOrigin::Service {
                    name: "Dispatcher".to_owned(),
                    label: "bot daily".to_owned(),
                    id: "b-1".to_owned(),
                }),
            },
        ))
    );
    insta::assert_json_snapshot!(
        "event_notice",
        message(&event(
            40,
            ThreadEvent::Notice {
                text: "This agent can't use client tools.".to_owned(),
            },
        ))
    );
    insta::assert_json_snapshot!(
        "event_update",
        message(&event(
            42,
            ThreadEvent::Update {
                notification: Box::new(SessionNotification::new(
                    "s-1",
                    SessionUpdate::AgentMessageChunk(ContentChunk::new(text("Done."))),
                )),
            },
        ))
    );
    insta::assert_json_snapshot!(
        "event_terminal_output",
        message(&event(
            43,
            ThreadEvent::TerminalOutput {
                terminal_id: "term-1".into(),
                data: "ok\n".to_owned(),
            },
        ))
    );
    insta::assert_json_snapshot!(
        "event_terminal_exit",
        message(&event(
            44,
            ThreadEvent::TerminalExit {
                terminal_id: "term-1".into(),
                status: TerminalExitStatus::new().exit_code(0),
            },
        ))
    );
    insta::assert_json_snapshot!(
        "event_turn_ended",
        message(&event(
            45,
            ThreadEvent::TurnEnded {
                thread_id: "s-1".into(),
                response: Some(PromptResponse::new(StopReason::EndTurn)),
                error: None,
            },
        ))
    );
    insta::assert_json_snapshot!(
        "event_turn_interrupted",
        message(&event(
            45,
            ThreadEvent::TurnEnded {
                thread_id: "s-1".into(),
                response: None,
                error: Some(weave_host_protocol::errors::interrupted()),
            },
        ))
    );
    insta::assert_json_snapshot!(
        "event_turn_continued",
        message(&event(
            46,
            ThreadEvent::TurnStarted {
                thread_id: "s-1".into(),
                prompt: vec![text(
                    "[weave] The weave Host stopped while your last turn ran…"
                )],
                origin: TurnOrigin::Run {},
                queued_id: None,
                turn_id: Some("t-2".to_owned()),
                continues: Some("t-1".to_owned()),
            },
        ))
    );
    insta::assert_json_snapshot!(
        "event_run_started",
        message(&event(
            46,
            ThreadEvent::TurnStarted {
                thread_id: "s-1".into(),
                prompt: vec![text("fix the tests")],
                origin: TurnOrigin::Run {},
                queued_id: None,
                turn_id: Some("t-1".to_owned()),
                continues: None,
            },
        ))
    );
    insta::assert_json_snapshot!(
        "event_closed",
        message(&event(
            47,
            ThreadEvent::Closed {
                reason: "idle".to_owned(),
                by: None,
            },
        ))
    );
    insta::assert_json_snapshot!(
        "event_closed_by_a_client",
        message(&event(
            48,
            ThreadEvent::Closed {
                reason: "closed by a client".to_owned(),
                by: Some(TurnOrigin::Client {
                    name: "weave-app".to_owned(),
                    id: "c9".to_owned(),
                    device: Some("Jaco's iPad".to_owned()),
                }),
            },
        ))
    );
    insta::assert_json_snapshot!(
        "event_turn_steered",
        message(&event(
            48,
            ThreadEvent::TurnSteered {
                thread_id: "s-1".into(),
                prompt: vec![text("use the other branch")],
                origin: TurnOrigin::Client {
                    name: "weave-tui".to_owned(),
                    id: "c7".to_owned(),
                    device: None,
                },
            },
        ))
    );
    insta::assert_json_snapshot!(
        "thread_changed_notification",
        message(&ThreadChangedNotification {
            thread_id: "s-1".into(),
            activity: Some(Activity::Idle),
            clients: Some(1),
            title: None,
            blank: None,
            git: None,
            mcp_servers: None,
        })
    );
    insta::assert_json_snapshot!(
        "thread_changed_notification_branch",
        message(&ThreadChangedNotification {
            thread_id: "s-1".into(),
            activity: None,
            clients: None,
            title: None,
            blank: None,
            git: Some(GitLocation {
                worktree: "/repo.feature-auth".into(),
                branch: Some("feature/auth".to_owned()),
                ..git()
            }),
            mcp_servers: None,
        })
    );
    insta::assert_json_snapshot!(
        "thread_changed_notification_mcp_servers",
        message(&ThreadChangedNotification {
            thread_id: "s-1".into(),
            activity: None,
            clients: None,
            title: None,
            blank: None,
            git: None,
            mcp_servers: Some(mcp_servers()),
        })
    );
    insta::assert_json_snapshot!(
        "elicitation_completed_notification",
        message(&ElicitationCompletedNotification {
            thread_id: "s-1".into(),
            notification: CompleteElicitationNotification::new("connect-1"),
        })
    );
    insta::assert_json_snapshot!(
        "agent_notice_notification",
        message(&AgentNoticeNotification {
            thread_id: "s-1".into(),
            session_id: "s-1".into(),
            notice: Notice::new(NoticeSeverity::Warning, "You're near this week's limit")
                .description("It resets on Monday.".to_owned()),
        })
    );
}

#[test]
fn updates() {
    assert_eq!(UPDATES_FEATURE, "agents/updates");
    insta::assert_json_snapshot!(
        "update_available_notification",
        message(&UpdateAvailableNotification {
            thread_id: "s-1".into(),
            update: update(),
        })
    );
    insta::assert_json_snapshot!(
        "update_agent_request",
        message(&UpdateAgentRequest {
            agent_id: "claude".to_owned(),
        })
    );
    insta::assert_json_snapshot!(
        "update_agent_response",
        round_trip(&UpdateAgentResponse {
            version: "0.32.0".to_owned(),
        })
    );
    insta::assert_json_snapshot!(
        "reopen_thread_request",
        message(&ReopenThreadRequest {
            thread_id: "s-1".into(),
        })
    );
    insta::assert_json_snapshot!(
        "reopen_thread_response",
        round_trip(&ReopenThreadResponse {
            version: Some("0.32.0".to_owned()),
        })
    );
    insta::assert_json_snapshot!(
        "event_agent_reopened",
        message(&ThreadEventNotification {
            thread_id: "s-1".into(),
            seq: 49,
            at: 1_760_180_009_000,
            event: ThreadEvent::AgentReopened {
                agent: Box::new(thread_agent("0.32.0")),
                previous: Some(release("0.31.0")),
                modes: None,
                config_options: Vec::new(),
                failed: None,
            },
        })
    );
    insta::assert_json_snapshot!(
        "event_agent_reopened_on_the_old_version",
        message(&ThreadEventNotification {
            thread_id: "s-1".into(),
            seq: 49,
            at: 1_760_180_009_000,
            event: ThreadEvent::AgentReopened {
                agent: Box::new(thread_agent("0.31.0")),
                previous: Some(release("0.31.0")),
                modes: None,
                config_options: Vec::new(),
                failed: Some("0.32.0 couldn't resume the session: unknown session".to_owned()),
            },
        })
    );
}

#[test]
fn pending_requests() {
    insta::assert_json_snapshot!(
        "pending_added_notification",
        message(&PendingAddedNotification {
            thread_id: "s-1".into(),
            pending: pending(),
        })
    );
    insta::assert_json_snapshot!(
        "pending_request",
        round_trip(&PendingRequest {
            id: "p-2".to_owned(),
            thread_id: Some("s-1".into()),
            created_at: 1_760_180_001_000,
            request: PendingKind::Elicitation {
                request: CreateElicitationRequest::new(
                    ElicitationUrlMode::new(
                        ElicitationSessionScope::new("s-1"),
                        "connect-1",
                        "https://example.com/oauth",
                    ),
                    "Connect your Example account.",
                ),
            },
        })
    );
    insta::assert_json_snapshot!(
        "pending_resolved_notification",
        message(&PendingResolvedNotification {
            thread_id: "s-1".into(),
            pending_id: "p-1".to_owned(),
            outcome: Resolution::Answered,
            by: Some("c7".to_owned()),
        })
    );
    insta::assert_json_snapshot!(
        "answer_pending_request",
        message(&AnswerPendingRequest {
            thread_id: "s-1".into(),
            pending_id: "p-1".to_owned(),
            permission: Some(RequestPermissionResponse::new(
                RequestPermissionOutcome::Selected(SelectedPermissionOutcome::new("once")),
            )),
            elicitation: None,
            client_tool: None,
        })
    );
    insta::assert_json_snapshot!(
        "answer_pending_request_2",
        message(&AnswerPendingRequest {
            thread_id: "s-1".into(),
            pending_id: "p-2".to_owned(),
            permission: None,
            elicitation: Some(CreateElicitationResponse::new(ElicitationAction::Decline)),
            client_tool: None,
        })
    );
    insta::assert_json_snapshot!(
        "pending_request_client_tool",
        round_trip(&PendingRequest {
            id: "p-3".to_owned(),
            thread_id: Some("s-1".into()),
            created_at: 1_760_180_001_000,
            request: PendingKind::ClientTool {
                tool: CLIPBOARD_WRITE.to_owned(),
                arguments: json!({"text": "cargo test -p weave-host"})
                    .as_object()
                    .cloned()
                    .expect("an object"),
                target: "c7".to_owned(),
            },
        })
    );
    insta::assert_json_snapshot!(
        "answer_pending_request_client_tool",
        message(&AnswerPendingRequest {
            thread_id: "s-1".into(),
            pending_id: "p-3".to_owned(),
            permission: None,
            elicitation: None,
            client_tool: Some(ClientToolResult::text("Copied to the clipboard.")),
        })
    );
}

#[test]
fn client_tools() {
    insta::assert_json_snapshot!("client_tool_catalog", round_trip(&catalog()));
    insta::assert_json_snapshot!("host_tool_catalog", round_trip(&host_catalog()));
    insta::assert_json_snapshot!(
        "client_tool_error",
        round_trip(&ClientToolResult::error(
            "The person's device isn't connected."
        ))
    );
}

#[test]
fn service_tools() {
    let tool = Tool {
        name: "add_schedule".to_owned(),
        title: "Add a schedule".to_owned(),
        description: "Start a turn at the times a cron expression gives.".to_owned(),
        input_schema: serde_json::json!({
            "type": "object",
            "properties": {"cron": {"type": "string"}},
            "required": ["cron"],
        }),
    };
    insta::assert_json_snapshot!(
        "declare_tools_request",
        message(&DeclareToolsRequest {
            tools: vec![tool],
            hosts: false,
        })
    );
    insta::assert_json_snapshot!(
        "declare_tools_response",
        round_trip(&DeclareToolsResponse {
            names: vec!["dispatcher__add_schedule".to_owned()],
        })
    );
    let mut arguments = serde_json::Map::new();
    arguments.insert("cron".to_owned(), serde_json::json!("0 9 * * *"));
    insta::assert_json_snapshot!(
        "tool_call_notification",
        message(&ToolCallNotification {
            may_reach_hosts: false,
            call_id: "c-1".to_owned(),
            tool: "add_schedule".to_owned(),
            arguments,
            caller: ToolCaller {
                thread_id: "s-1".into(),
                agent_id: "claude".to_owned(),
                cwd: "/repo".into(),
                policy: PermissionPolicy::headless(Vec::new()),
                labels: vec!["bot:daily".to_owned()],
            },
        })
    );
    insta::assert_json_snapshot!(
        "tool_call_cancelled_notification",
        message(&ToolCallCancelledNotification {
            call_id: "c-1".to_owned(),
        })
    );
    insta::assert_json_snapshot!(
        "answer_tool_request",
        message(&AnswerToolRequest {
            call_id: "c-1".to_owned(),
            result: ClientToolResult::text("Scheduled every day at nine."),
        })
    );
}

/// The Dispatcher a Host joined, connected over the tailnet.
fn joined() -> JoinedDispatcher {
    JoinedDispatcher {
        id: "D7qK2mN4pR8sT1vX".to_owned(),
        name: "Dispatcher on homelab-1".to_owned(),
        address: DispatcherAddress::Url("wss://homelab-1.example.ts.net:7342".to_owned()),
        host_name: "studio".to_owned(),
        joined_at: 1_760_180_000_000,
        connected: true,
        connected_at: Some(1_760_180_000_500),
        why: None,
    }
}

#[test]
fn joining_the_dispatcher() {
    insta::assert_json_snapshot!(
        "join_dispatcher_request",
        message(&JoinDispatcherRequest {
            address: DispatcherAddress::Url("wss://homelab-1.example.ts.net:7342".to_owned()),
            code: "8M3QK0V4WZ7HC1RP9F2D5XTNAG".to_owned(),
            name: Some("studio".to_owned()),
        })
    );
    insta::assert_json_snapshot!(
        "join_dispatcher_here_request",
        message(&JoinDispatcherRequest {
            address: DispatcherAddress::Socket(
                "/Users/jaco/.local/state/weave/dispatcher/hosts.sock".into()
            ),
            code: "8M3QK0V4WZ7HC1RP9F2D5XTNAG".to_owned(),
            name: None,
        })
    );
    insta::assert_json_snapshot!(
        "join_dispatcher_response",
        round_trip(&JoinDispatcherResponse {
            dispatcher: JoinedDispatcher {
                connected: false,
                connected_at: None,
                why: Some("its connection closed; connecting again".to_owned()),
                ..joined()
            },
        })
    );
    insta::assert_json_snapshot!(
        "leave_dispatcher_request",
        message(&LeaveDispatcherRequest {})
    );
}

/// A device's connection carried to one of the person's Hosts (WVE-195): what the device asks
/// the Dispatcher, what the Dispatcher asks the Host, what the Host presents when it connects
/// for it, and what the device says at hello there. `hosts/open` and `hosts/carry` are the
/// Dispatcher's API, not the Host protocol, so their params stand alone.
#[test]
fn carrying_a_devices_connection() {
    insta::assert_json_snapshot!(
        "open_host_request",
        round_trip(&OpenHostRequest {
            host: "homelab".to_owned(),
            stream: CarriedStream::Host,
        })
    );
    insta::assert_json_snapshot!(
        "open_host_terminal_request",
        round_trip(&OpenHostRequest {
            host: "8ZpX3kqW1m0aLr9TQv2cYw".to_owned(),
            stream: CarriedStream::Terminal,
        })
    );
    insta::assert_json_snapshot!(
        "open_host_screen_request",
        round_trip(&OpenHostRequest {
            host: "8ZpX3kqW1m0aLr9TQv2cYw".to_owned(),
            stream: CarriedStream::Screen,
        })
    );
    insta::assert_json_snapshot!(
        "opened_host",
        round_trip(&OpenedHost {
            host_id: "8ZpX3kqW1m0aLr9TQv2cYw".to_owned(),
            name: "homelab".to_owned(),
        })
    );
    insta::assert_json_snapshot!(
        "agent_did_not_start",
        round_trip(&weave_host_protocol::errors::agent_did_not_start(
            &weave_host_protocol::errors::AgentDidNotStart {
                agent_id: "claude".to_owned(),
                status: Some("exit 127".to_owned()),
                stderr: vec!["weave-agent: line 0: exec: npx: not found".to_owned()],
                error: None,
            }
        ))
    );
    insta::assert_json_snapshot!(
        "host_unavailable",
        round_trip(&HostUnavailable {
            status: Reachability::Unreachable,
            why: "its connection closed; it connects again when it can".to_owned(),
        })
    );
    insta::assert_json_snapshot!(
        "carry_request",
        message(&CarryRequest {
            token: "Zt5mV8qL2xN7rK4wP9sB3dF6gH1jC0aE".to_owned(),
            device: DeviceInfo {
                id: "d-7KQ2M9XW4".to_owned(),
                name: "Jaco's MacBook Air".to_owned(),
                service: false,
            },
            stream: CarriedStream::Host,
        })
    );
    insta::assert_json_snapshot!(
        "host_carry_request",
        round_trip(&HostCarryRequest {
            token: "Zt5mV8qL2xN7rK4wP9sB3dF6gH1jC0aE".to_owned(),
            nonce: "q1w2e3r4t5y6u7i8o9p0a1s2d3f4g5h6j7k8l9z0x1c".to_owned(),
        })
    );
    insta::assert_json_snapshot!(
        "host_carried",
        round_trip(&HostCarried {
            signature: "MEUCIQDx7c2vKp3sYh8q0wLr5tNz1mBa6eJ9uGf4dXk2oRsVyAIgT3nWq8LhZ5c1PjK0vMe7xUa2bYr9sDf6gHt4iNo1QwE".to_owned(),
        })
    );
    assert_eq!(
        carry_message(
            "D7qK2mN4pR8sT1vX",
            "8ZpX3kqW1m0aLr9TQv2cYw",
            "Zt5mV8qL2xN7rK4wP9sB3dF6gH1jC0aE",
            "q1w2e3r4t5y6u7i8o9p0a1s2d3f4g5h6j7k8l9z0x1c"
        ),
        "weave-dispatcher-carry/1 D7qK2mN4pR8sT1vX 8ZpX3kqW1m0aLr9TQv2cYw \
         Zt5mV8qL2xN7rK4wP9sB3dF6gH1jC0aE q1w2e3r4t5y6u7i8o9p0a1s2d3f4g5h6j7k8l9z0x1c"
    );
    insta::assert_json_snapshot!("auth_dispatcher", round_trip(&Auth::Dispatcher));
    assert_eq!(
        dispatcher_host_auth_message(
            "D7qK2mN4pR8sT1vX",
            "8ZpX3kqW1m0aLr9TQv2cYw",
            "q1w2e3r4t5y6u7i8o9p0a1s2d3f4g5h6j7k8l9z0x1c"
        ),
        "weave-dispatcher-host-client/1 D7qK2mN4pR8sT1vX 8ZpX3kqW1m0aLr9TQv2cYw \
         q1w2e3r4t5y6u7i8o9p0a1s2d3f4g5h6j7k8l9z0x1c"
    );
    insta::assert_json_snapshot!(
        "auth_host",
        round_trip(&Auth::Host {
            host_id: "8ZpX3kqW1m0aLr9TQv2cYw".to_owned(),
            signature: "MEUCIQDx7c2vKp3sYh8q0wLr5tNz1mBa6eJ9uGf4dXk2oRsVyAIgT3nWq8LhZ5c1PjK0vMe7xUa2bYr9sDf6gHt4iNo1QwE".to_owned(),
        })
    );
}

/// The person's Projects (ADR 0031, WVE-189), in the Dispatcher's API: a git Project on two
/// Hosts, and what clients ask about them. The Dispatcher's hello names the feature.
#[test]
fn projects() {
    insta::assert_json_snapshot!(
        "dispatcher_hello",
        round_trip(&DispatcherHello {
            protocol: 2,
            version: "0.1.0".to_owned(),
            id: "D7qK2mN4pR8sT1vX".to_owned(),
            device: None,
            features: vec![PROJECTS_FEATURE.to_owned()],
        })
    );
    let odin = Project {
        id: "p-3f9c2e7d0a1b4c5d6e7f".to_owned(),
        name: "Odin".to_owned(),
        kind: ProjectKind::Git,
        remote: Some("github.com/jacobfvanzyl/odin".to_owned()),
        git_credential: Some("personal-git".to_owned()),
        locations: vec![
            ProjectLocation {
                host_id: "8ZpX3kqW1m0aLr9TQv2cYw".to_owned(),
                path: "/Users/jaco/Projects/odin".into(),
            },
            ProjectLocation {
                host_id: "Lw4nB7cR2tY9uI0oP5aS3d".to_owned(),
                path: "/home/jaco/odin".into(),
            },
        ],
        created_at: 1_760_180_000_000,
        updated_at: 1_760_180_500_000,
    };
    insta::assert_json_snapshot!("list_projects_request", message(&ListProjectsRequest {}));
    insta::assert_json_snapshot!(
        "list_projects_response",
        round_trip(&ListProjectsResponse {
            projects: vec![
                odin.clone(),
                Project {
                    id: "p-0a1b2c3d4e5f60718293".to_owned(),
                    name: "notes".to_owned(),
                    kind: ProjectKind::Directory,
                    remote: None,
                    git_credential: None,
                    locations: Vec::new(),
                    created_at: 1_760_180_000_000,
                    updated_at: 1_760_180_000_000,
                },
            ],
        })
    );
    insta::assert_json_snapshot!(
        "get_project_request",
        message(&GetProjectRequest {
            project: "odin".to_owned(),
        })
    );
    insta::assert_json_snapshot!(
        "project_response",
        round_trip(&ProjectResponse { project: odin })
    );
    insta::assert_json_snapshot!(
        "add_project_request",
        message(&AddProjectRequest {
            name: "Odin".to_owned(),
            location: NewLocation {
                host_id: "8ZpX3kqW1m0aLr9TQv2cYw".to_owned(),
                path: "/Users/jaco/Projects/odin".into(),
                kind: ProjectKind::Git,
                remote: Some("github.com/jacobfvanzyl/odin".to_owned()),
            },
            git_credential: None,
        })
    );
    insta::assert_json_snapshot!(
        "update_project_request",
        message(&UpdateProjectRequest {
            project: "p-3f9c2e7d0a1b4c5d6e7f".to_owned(),
            name: None,
            remove_host: None,
            add: Some(NewLocation {
                host_id: "Lw4nB7cR2tY9uI0oP5aS3d".to_owned(),
                path: "/home/jaco/odin".into(),
                kind: ProjectKind::Git,
                remote: Some("github.com/jacobfvanzyl/odin".to_owned()),
            }),
            git_credential: None,
        })
    );
    insta::assert_json_snapshot!(
        "update_project_rename_and_remove_host_request",
        message(&UpdateProjectRequest {
            project: "odin".to_owned(),
            name: Some("odin-engine".to_owned()),
            remove_host: Some("homelab".to_owned()),
            add: None,
            git_credential: None,
        })
    );
    // Clearing gitCredential sends explicit null and round-trips as Some(None); omitting stays None.
    let cleared: UpdateProjectRequest = serde_json::from_value(json!({
        "project": "odin",
        "gitCredential": null
    }))
    .expect("clears gitCredential");
    assert_eq!(cleared.git_credential, Some(None));
    let untouched: UpdateProjectRequest = serde_json::from_value(json!({
        "project": "odin"
    }))
    .expect("omitted gitCredential");
    assert_eq!(untouched.git_credential, None);
    insta::assert_json_snapshot!(
        "remove_project_request",
        message(&RemoveProjectRequest {
            project: "odin".to_owned(),
        })
    );
    // A Dispatcher from before Projects said no features, and a client reads its hello still.
    let older: DispatcherHello = serde_json::from_value(json!({
        "protocol": 2, "version": "0.1.0", "id": "D7qK2mN4pR8sT1vX"
    }))
    .expect("an older hello parses");
    assert!(!older.offers(PROJECTS_FEATURE));
}

/// The person's Bots (ADR 0028, WVE-118), in the Dispatcher's API: one on the homelab with a
/// thread before its current one, what clients ask about them, and the schedules that name one,
/// a one-off among them. A schedule that names a Host is said as it was before.
#[test]
fn bots() {
    insta::assert_json_snapshot!(
        "dispatcher_hello_bots",
        round_trip(&DispatcherHello {
            protocol: 2,
            version: "0.1.0".to_owned(),
            id: "D7qK2mN4pR8sT1vX".to_owned(),
            device: None,
            features: vec![PROJECTS_FEATURE.to_owned(), BOTS_FEATURE.to_owned()],
        })
    );
    let odin = Bot {
        id: "b-5e1d0c9b8a7f6e5d4c3b".to_owned(),
        name: "odin".to_owned(),
        emoji: None,
        color: None,
        agent_id: "claude".to_owned(),
        host_id: "Lw4nB7cR2tY9uI0oP5aS3d".to_owned(),
        host_name: "homelab".to_owned(),
        connected: true,
        home: "~/bots/odin".into(),
        policy: PermissionPolicy {
            approve: vec![ToolKind::Read],
            otherwise: Unapproved::Ask,
        },
        mode: None,
        new_thread_at: Some("04:00".to_owned()),
        zone: "Africa/Johannesburg".to_owned(),
        pause_after: 43_200_000,
        thread: Some("s-9b1c".into()),
        threads: vec![
            BotThread {
                thread_id: "s-3f9c".into(),
                started_at: 1_760_180_000_000,
                ended_at: Some(1_760_266_400_000),
            },
            BotThread {
                thread_id: "s-9b1c".into(),
                started_at: 1_760_266_400_000,
                ended_at: None,
            },
        ],
        state: BotState::NeedsYou,
        waiting_since: Some(1_760_270_000_000),
        paused: None,
        starting_thread: false,
        created_at: 1_760_180_000_000,
        updated_at: 1_760_180_000_000,
        created_by: None,
        created_by_name: None,
        last_message: None,
        last_message_at: None,
        last_read_at: None,
    };
    // Made by odin, which another Bot can do (WVE-178), and with an avatar (WVE-223).
    let new = Bot {
        id: "b-0a1b2c3d4e5f60718293".to_owned(),
        name: "scribe".to_owned(),
        emoji: Some("📝".to_owned()),
        color: Some(BotColor::Teal),
        home: "/srv/scribe".into(),
        policy: PermissionPolicy::ask(),
        new_thread_at: None,
        thread: None,
        threads: Vec::new(),
        state: BotState::Idle,
        waiting_since: None,
        connected: false,
        created_by: Some(odin.id.clone()),
        created_by_name: Some(odin.name.clone()),
        ..odin.clone()
    };
    insta::assert_json_snapshot!("list_bots_request", message(&ListBotsRequest {}));
    insta::assert_json_snapshot!(
        "list_bots_response",
        round_trip(&ListBotsResponse {
            bots: vec![odin.clone(), new],
        })
    );
    insta::assert_json_snapshot!(
        "get_bot_request",
        message(&GetBotRequest {
            bot: "odin".to_owned(),
        })
    );
    insta::assert_json_snapshot!(
        "bot_response_starting_a_thread_paused",
        round_trip(&BotResponse {
            bot: Bot {
                paused: Some(
                    "its thread has waited on the person since Mon 12 Oct 13:53 SAST".to_owned()
                ),
                starting_thread: true,
                ..odin.clone()
            },
        })
    );
    insta::assert_json_snapshot!(
        "add_bot_request",
        message(&AddBotRequest {
            name: "odin".to_owned(),
            host: "homelab".to_owned(),
            agent_id: "claude".to_owned(),
            home: Some("~/bots/odin".into()),
            job: None,
            policy: None,
            mode: None,
            new_thread_at: Some("04:00".to_owned()),
            zone: None,
            pause_after: None,
            emoji: None,
            color: None,
        })
    );
    // Its home `~/bots/<name>`, with what it's for (WVE-178).
    insta::assert_json_snapshot!(
        "add_bot_request_with_a_job",
        message(&AddBotRequest {
            name: "scribe".to_owned(),
            host: "homelab".to_owned(),
            agent_id: "claude".to_owned(),
            home: None,
            job: Some("Keep the meeting notes in order.".to_owned()),
            policy: None,
            mode: None,
            new_thread_at: None,
            zone: None,
            pause_after: None,
            emoji: Some("📝".to_owned()),
            color: Some(BotColor::Teal),
        })
    );
    insta::assert_json_snapshot!(
        "add_bot_response",
        round_trip(&AddBotResponse {
            bot: Bot {
                home: "/home/jaco/bots/odin".into(),
                thread: None,
                threads: Vec::new(),
                state: BotState::Idle,
                waiting_since: None,
                ..odin.clone()
            },
            home: Some(InitRepositoryResponse {
                path: "/home/jaco/bots/odin".into(),
                created: true,
                initialized: true,
                files: Some(FilesMade::Committed),
            }),
        })
    );
    insta::assert_json_snapshot!("watch_bots_request", message(&WatchBotsRequest {}));
    insta::assert_json_snapshot!("unwatch_bots_request", message(&UnwatchBotsRequest {}));
    insta::assert_json_snapshot!(
        "bot_updated_notification",
        message(&BotUpdatedNotification { bot: odin.clone() })
    );
    insta::assert_json_snapshot!(
        "bot_removed_notification",
        message(&BotRemovedNotification {
            bot: "b-0a1b2c3d4e5f60718293".to_owned(),
        })
    );
    insta::assert_json_snapshot!(
        "list_schedules_request_for_a_bot",
        message(&ListSchedulesRequest {
            bot: Some("odin".to_owned()),
        })
    );
    insta::assert_json_snapshot!(
        "update_bot_request",
        message(&UpdateBotRequest {
            bot: "odin".to_owned(),
            name: Some("odin-bot".to_owned()),
            policy: Some(PermissionPolicy::headless(vec![ToolKind::Read])),
            approve: None,
            otherwise: None,
            mode: Some(None),
            new_thread_at: Some(Some("05:30".to_owned())),
            zone: None,
            pause_after: Some(3_600_000),
            emoji: None,
            color: None,
        })
    );
    // An avatar's colour given and its emoji cleared (WVE-223).
    insta::assert_json_snapshot!(
        "update_bot_request_avatar",
        message(&UpdateBotRequest {
            bot: "odin".to_owned(),
            emoji: Some(None),
            color: Some(Some(BotColor::Purple)),
            ..UpdateBotRequest::default()
        })
    );
    // `null` clears; absent leaves it as it is.
    let cleared: UpdateBotRequest =
        serde_json::from_value(json!({"bot": "odin", "newThreadAt": null, "color": null}))
            .expect("parses");
    assert_eq!((cleared.new_thread_at, cleared.mode), (Some(None), None));
    assert_eq!((cleared.color, cleared.emoji), (Some(None), None));
    for color in BotColor::ALL {
        assert_eq!(json!(color), json!(color.name()));
        assert_eq!(BotColor::named(color.name()), Some(color));
    }
    insta::assert_json_snapshot!(
        "remove_bot_request",
        message(&RemoveBotRequest {
            bot: "odin".to_owned(),
        })
    );
    insta::assert_json_snapshot!(
        "send_to_bot_request",
        message(&SendToBotRequest {
            bot: "odin".to_owned(),
            prompt: vec![text("What's on today?")],
            key: Some("morning-2026-11-10".to_owned()),
        })
    );
    insta::assert_json_snapshot!(
        "sent_to_bot",
        round_trip(&SentToBot {
            delivery_id: "w-1a2b3c4d5e6f7a8b9c0d".to_owned(),
            bot: odin.clone(),
        })
    );
    insta::assert_json_snapshot!(
        "new_bot_thread_request",
        message(&NewBotThreadRequest {
            bot: "odin".to_owned(),
        })
    );

    let host_schedule = AddScheduleRequest {
        name: "daily-review".to_owned(),
        cron: Some("0 9 * * 1-5".to_owned()),
        at: None,
        zone: Some("Africa/Johannesburg".to_owned()),
        host: Some("studio".to_owned()),
        bot: None,
        agent_id: Some("claude".to_owned()),
        cwd: Some("/Users/jaco/Projects/weave".into()),
        prompt: vec![text("Review yesterday's commits.")],
        policy: Some(PermissionPolicy::headless(vec![ToolKind::Read])),
        mode: None,
        thread: None,
        missed: Missed::Latest,
        overlap: Overlap::Skip,
    };
    insta::assert_json_snapshot!("add_schedule_request", message(&host_schedule));
    insta::assert_json_snapshot!(
        "add_schedule_bot_one_off_request",
        message(&AddScheduleRequest {
            name: "remind-odin".to_owned(),
            cron: None,
            at: Some(1_760_270_400_000),
            zone: None,
            host: None,
            bot: Some("odin".to_owned()),
            agent_id: None,
            cwd: None,
            prompt: vec![text("Check whether the deploy finished.")],
            policy: None,
            mode: None,
            thread: None,
            missed: Missed::Latest,
            overlap: Overlap::Skip,
        })
    );
    // A Bot's own wake-up, which its thread asked for with `wake_me`, says so.
    insta::assert_json_snapshot!(
        "schedule_a_bot_woke_itself_with",
        round_trip(&Schedule {
            id: "sch-9e8d7c6b5a4f3e2d1c0b".to_owned(),
            name: "wake-up-9e8d7c6b5a4f".to_owned(),
            cron: String::new(),
            at: Some(1_760_274_000_000),
            zone: "Africa/Johannesburg".to_owned(),
            host_id: odin.host_id.clone(),
            host_name: odin.host_name.clone(),
            bot_id: Some(odin.id.clone()),
            bot_name: Some(odin.name.clone()),
            wake_up: true,
            run: ScheduledRun::Host(weave_host_protocol::dispatcher::HostRun {
                agent_id: odin.agent_id.clone(),
                cwd: odin.home.clone(),
                prompt: vec![text(
                    "See whether the deploy finished, and tell Jaco if it failed."
                )],
                policy: odin.policy.clone(),
                mode: None,
                thread: odin.thread.clone(),
            }),
            missed: Missed::Latest,
            overlap: Overlap::Skip,
            created_at: 1_760_270_400_000,
            paused: None,
            failures: 0,
            next_at: Some(1_760_274_000_000),
            next: Some("Sun 12 Oct 15:00 SAST".to_owned()),
            last: None,
        })
    );
    // A Bot's schedule lists the Bot's Host, agent, home, policy and current thread.
    insta::assert_json_snapshot!(
        "schedule_of_a_bot",
        round_trip(&Schedule {
            id: "sch-4d5e6f7a8b9c0d1e2f3a".to_owned(),
            name: "remind-odin".to_owned(),
            cron: String::new(),
            at: Some(1_760_270_400_000),
            zone: "Africa/Johannesburg".to_owned(),
            host_id: odin.host_id.clone(),
            host_name: odin.host_name.clone(),
            bot_id: Some(odin.id.clone()),
            bot_name: Some(odin.name.clone()),
            wake_up: false,
            run: ScheduledRun::Host(weave_host_protocol::dispatcher::HostRun {
                agent_id: odin.agent_id.clone(),
                cwd: odin.home.clone(),
                prompt: vec![text("Check whether the deploy finished.")],
                policy: odin.policy.clone(),
                mode: None,
                thread: odin.thread.clone(),
            }),
            missed: Missed::Latest,
            overlap: Overlap::Skip,
            created_at: 1_760_266_000_000,
            paused: None,
            failures: 0,
            next_at: None,
            next: None,
            last: Some(Occurrence {
                id: "occ-7a8b9c0d1e2f3a4b5c6d".to_owned(),
                schedule_id: "sch-4d5e6f7a8b9c0d1e2f3a".to_owned(),
                scheduled_at: 1_760_270_400_000,
                late: false,
                manual: false,
                state: OccurrenceState::Started,
                outcome: None,
                why: None,
                thread_id: odin.thread,
                turn_id: Some("q-2c4e".to_owned()),
                recorded_at: 1_760_270_400_100,
                ended_at: None,
            }),
        })
    );
    // An older client's schedule names its Host, and reads the same.
    let older: AddScheduleRequest = serde_json::from_value(json!({
        "name": "daily-review", "cron": "0 9 * * 1-5", "zone": "Africa/Johannesburg",
        "host": "studio", "agentId": "claude", "cwd": "/Users/jaco/Projects/weave",
        "prompt": [{"type": "text", "text": "Review yesterday's commits."}],
        "policy": {"approve": ["read"], "otherwise": "reject"},
        "missed": "latest", "overlap": "skip"
    }))
    .expect("an older request parses");
    assert_eq!(older, host_schedule);
}

#[test]
fn host() {
    insta::assert_json_snapshot!("status_request", message(&StatusRequest {}));
    insta::assert_json_snapshot!(
        "host_status",
        round_trip(&HostStatus {
            protocol: PROTOCOL_VERSION,
            version: "0.1.0".to_owned(),
            pid: 4242,
            started_at: 1_760_180_000_000,
            service: Service::OnDemand,
            environment: EnvironmentSource::LoginShell,
            threads: vec![listing()],
            serve_entry: Some(ServeEntryLeft {
                port: 7341,
                command: "sudo tailscale serve --https=7341 off".to_owned(),
                why: "Tailscale lets only root change Serve while its config serves a Unix socket"
                    .to_owned(),
            }),
            dispatcher: Some(joined()),
            environment_retry: None,
        })
    );
    insta::assert_json_snapshot!(
        "host_status_retrying_the_environment",
        round_trip(&HostStatus {
            protocol: PROTOCOL_VERSION,
            version: "0.1.0".to_owned(),
            pid: 4242,
            started_at: 1_760_180_000_000,
            service: Service::Launchd,
            environment: EnvironmentSource::Process,
            environment_retry: Some(weave_host_protocol::host::EnvironmentRetry {
                since: 1_760_180_000_100,
                attempts: 3,
                error: "it took longer than 30s: deadline has elapsed".to_owned(),
            }),
            threads: Vec::new(),
            serve_entry: None,
            dispatcher: None,
        })
    );
    insta::assert_json_snapshot!("shutdown_request", message(&ShutdownRequest {}));
    insta::assert_json_snapshot!(
        "drain_request",
        message(&DrainRequest {
            wait: true,
            except: Some("a-3f9c2e7d".to_owned()),
        })
    );
    insta::assert_json_snapshot!("drain_response", round_trip(&DrainResponse { running: 1 }));
}

/// What a newer Host may send, an older client must still read.
#[test]
fn unknown_event_kinds_and_fields_are_tolerated() {
    let notification: ThreadEventNotification = serde_json::from_value(json!({
        "threadId": "s-1", "seq": 7, "at": 1, "later": true,
        "event": {"kind": "somethingNew", "detail": [1, 2]}
    }))
    .expect("an unknown kind still parses");
    assert_eq!(notification.seq, 7);
    assert!(matches!(notification.event, ThreadEvent::Unknown));

    let hello: HelloRequest = serde_json::from_value(json!({
        "protocol": {"min": 2, "max": 3},
        "client": {"name": "ipad", "version": "1"},
        "auth": {"method": "local"},
        "later": {"anything": 1}
    }))
    .expect("unknown fields are ignored");
    assert_eq!(hello.capabilities, ClientCapabilities::default());

    let entry: FileEntry = serde_json::from_value(json!({"name": "fifo", "kind": "namedPipe"}))
        .expect("an unknown kind still parses");
    assert_eq!(entry.kind, FileKind::Other);
}

fn terminal() -> weave_host_protocol::terminals::Terminal {
    use weave_host_protocol::terminals::BlockedKind;
    use weave_host_protocol::terminals::ProgramState;
    use weave_host_protocol::terminals::ProgramStatus;
    use weave_host_protocol::terminals::Terminal;
    use weave_host_protocol::terminals::TerminalCommand;
    use weave_host_protocol::terminals::TerminalProcess;
    use weave_host_protocol::terminals::TerminalProcesses;
    use weave_host_protocol::terminals::TerminalSize;
    Terminal {
        id: "t-5f3a".to_owned(),
        scope: "/Users/jaco/Projects/weave".into(),
        label: Some("dev server".to_owned()),
        opened_from: Some(weave_host_protocol::threads::ThreadId::new("s-1")),
        title: Some("npm run dev".to_owned()),
        pwd: Some("/Users/jaco/Projects/weave/app".into()),
        process: Some(TerminalProcesses {
            foreground: Some(TerminalProcess {
                pid: 4242,
                name: "node".to_owned(),
            }),
        }),
        size: TerminalSize {
            cols: 100,
            rows: 30,
        },
        command: Some(TerminalCommand {
            running: true,
            command: Some("npm run dev".to_owned()),
            exit_code: None,
        }),
        program_status: vec![ProgramStatus {
            id: Some("build".to_owned()),
            state: ProgramState::Blocked,
            kind: Some(BlockedKind::Question),
            progress: None,
            app: Some("vite".to_owned()),
            title: None,
            msg: Some("Port 5174 is taken; use 5175?".to_owned()),
        }],
        started_at: 1_760_180_000_000,
    }
}

#[test]
fn terminals() {
    use weave_host_protocol::terminals::AttachTerminalRequest;
    use weave_host_protocol::terminals::AttachTerminalResponse;
    use weave_host_protocol::terminals::FormatTerminalRequest;
    use weave_host_protocol::terminals::NewTerminalRequest;
    use weave_host_protocol::terminals::TerminalFormat;
    use weave_host_protocol::terminals::TerminalRemovedNotification;
    use weave_host_protocol::terminals::TerminalSize;
    use weave_host_protocol::terminals::TerminalUpdatedNotification;
    use weave_host_protocol::terminals::TerminalsResponse;
    use weave_host_protocol::terminals::WatchTerminalsRequest;
    use weave_host_protocol::terminals::stream;

    insta::assert_json_snapshot!(
        "watch_terminals_request",
        message(&WatchTerminalsRequest {
            directory: "/Users/jaco/Projects/weave/app".into(),
        })
    );
    insta::assert_json_snapshot!(
        "terminals_response",
        round_trip(&TerminalsResponse {
            scope: "/Users/jaco/Projects/weave".into(),
            terminals: vec![terminal()],
        })
    );
    insta::assert_json_snapshot!(
        "new_terminal_request",
        message(&NewTerminalRequest {
            directory: "/Users/jaco/Projects/weave/app".into(),
            label: Some("dev server".to_owned()),
            opened_from: Some(weave_host_protocol::threads::ThreadId::new("s-1")),
            command: Some(vec!["npm".to_owned(), "run".to_owned(), "dev".to_owned()]),
            size: Some(TerminalSize {
                cols: 100,
                rows: 30
            }),
        })
    );
    insta::assert_json_snapshot!(
        "format_terminal_request",
        message(&FormatTerminalRequest {
            id: "t-5f3a".to_owned(),
            format: TerminalFormat::Vt,
            history: true,
            trim: false,
        })
    );
    insta::assert_json_snapshot!(
        "attach_terminal",
        json!({
            "request": message(&AttachTerminalRequest { id: "t-5f3a".to_owned() }),
            "response": round_trip(&AttachTerminalResponse {
                ticket: "k2Vx".to_owned(),
                expires_at: 1_760_180_030_000,
            }),
        })
    );
    insta::assert_json_snapshot!(
        "terminal_notifications",
        json!([
            message(&TerminalUpdatedNotification {
                terminal: terminal()
            }),
            message(&TerminalRemovedNotification {
                id: "t-5f3a".to_owned(),
                scope: "/Users/jaco/Projects/weave".into(),
                exit_code: Some(0),
            }),
        ])
    );
    insta::assert_json_snapshot!(
        "terminal_stream",
        json!({
            "open": round_trip(&stream::Open {
                ticket: "k2Vx".to_owned(),
                size: TerminalSize { cols: 60, rows: 40 },
                codec: "ghostty fb13fa9602f47590ccfaaea4cd8e178fac2ec8cc snapshot 1".to_owned(),
                history: false,
            }),
            "openWithHistory": round_trip(&stream::Open {
                ticket: "k2Vx".to_owned(),
                size: TerminalSize { cols: 60, rows: 40 },
                codec: "none".to_owned(),
                history: true,
            }),
            "opened": round_trip(&stream::Opened {
                terminal: terminal(),
                restore: stream::Restore::Snapshot,
                restore_bytes: 153_412,
            }),
            "messages": [
                round_trip(&stream::Message::Bell {}),
                round_trip(&stream::Message::Notification {
                    title: "Done".to_owned(),
                    body: "Tests passed".to_owned(),
                }),
                round_trip(&stream::Message::Progress {
                    state: "set".to_owned(),
                    progress: Some(40),
                }),
                round_trip(&stream::Message::Clipboard { text: "hello".to_owned() }),
                round_trip(&stream::Message::Resync {
                    restore: stream::Restore::Vt,
                    restore_bytes: 2_048,
                    size: TerminalSize { cols: 60, rows: 35 },
                }),
                round_trip(&stream::Message::Resized(TerminalSize { cols: 100, rows: 30 })),
                round_trip(&stream::Message::Exited { exit_code: 0 }),
            ],
            "client": round_trip(&stream::ClientMessage::Resize(TerminalSize { cols: 60, rows: 35 })),
            "clientResync": round_trip(&stream::ClientMessage::Resync {}),
        })
    );
}

fn window() -> weave_host_protocol::screens::Window {
    weave_host_protocol::screens::Window {
        id: 4127,
        title: "iPhone 17 Pro".to_owned(),
        app: "Simulator".to_owned(),
        bundle_id: Some("com.apple.iphonesimulator".to_owned()),
        pid: 81_734,
        binding: None,
        keep_blocked_by: None,
        width: 456,
        height: 972,
        scale: 2.0,
        on_screen: true,
    }
}

#[test]
fn screens() {
    use weave_host_protocol::screens::AttachScreenRequest;
    use weave_host_protocol::screens::AttachScreenResponse;
    use weave_host_protocol::screens::KeepWindowRequest;
    use weave_host_protocol::screens::KeepWindowResponse;
    use weave_host_protocol::screens::ListScreensRequest;
    use weave_host_protocol::screens::ScreenPermissionsRequest;
    use weave_host_protocol::screens::ScreenPermissionsResponse;
    use weave_host_protocol::screens::ScreenSize;
    use weave_host_protocol::screens::ScreensResponse;
    use weave_host_protocol::screens::stream;

    insta::assert_json_snapshot!(
        "list_screens",
        json!({
            "request": message(&ListScreensRequest {}),
            "response": round_trip(&ScreensResponse {
                windows: vec![
                    window(),
                    weave_host_protocol::screens::Window {
                        id: 88,
                        title: String::new(),
                        app: "Finder".to_owned(),
                        bundle_id: None,
                        pid: 612,
                        binding: None,
                        keep_blocked_by: None,
                        width: 920,
                        height: 436,
                        scale: 1.0,
                        on_screen: false,
                    },
                ],
            }),
        })
    );
    insta::assert_json_snapshot!(
        "attach_screen",
        json!({
            "request": message(&AttachScreenRequest { window: 4127, pid: Some(81_734), binding: None }),
            "desktop": message(&AttachScreenRequest { window: 0, pid: None, binding: None }),
            "response": round_trip(&AttachScreenResponse {
                ticket: "k2Vx".to_owned(),
                expires_at: 1_760_180_030_000,
            }),
        })
    );
    let binding = "0123456789abcdef0123456789abcdef".to_owned();
    insta::assert_json_snapshot!(
        "screen_app_window",
        json!({
            "keep": message(&KeepWindowRequest {
                directory: PathBuf::from("/work/project"),
                window: 4127, pid: 81_734, binding: binding.clone(),
            }),
            "response": round_trip(&KeepWindowResponse { ok: true }),
            "listed": round_trip(&ScreensResponse {
                windows: vec![
                    weave_host_protocol::screens::Window {
                        binding: Some(binding.clone()), ..window()
                    },
                    weave_host_protocol::screens::Window {
                        id: 4128, keep_blocked_by: Some(weave_host_protocol::screens::KeepBlocker::Screen), ..window()
                    },
                    weave_host_protocol::screens::Window {
                        id: 4129, keep_blocked_by: Some(weave_host_protocol::screens::KeepBlocker::VirtualDesktop), ..window()
                    },
                ],
            }),
            "attach": message(&AttachScreenRequest {
                window: 4127, pid: Some(81_734), binding: Some(binding),
            }),
            "permission": round_trip(&weave_host_protocol::errors::screen_permission("accessibility")),
        })
    );
    insta::assert_json_snapshot!(
        "screen_desktop",
        json!({
            "permissions": message(&ScreenPermissionsRequest::default()),
            "prompt": message(&ScreenPermissionsRequest { allow_prompt: true }),
            "reply": round_trip(&ScreenPermissionsResponse { screen_recording: true, accessibility: false }),
            "bring": round_trip(&stream::ClientMessage::Bring { window: 4127, pid: 81_734 }),
            "returnWindow": round_trip(&stream::ClientMessage::ReturnWindow { window: 4127, pid: 81_734 }),
            "tile": round_trip(&stream::ClientMessage::Tile {}),
            "cascade": round_trip(&stream::ClientMessage::Cascade {}),
            "restore": round_trip(&stream::ClientMessage::Restore {}),
            "keyboard": round_trip(&stream::Message::Keyboard { ready: true }),
            "managed": round_trip(&stream::Message::Desktop { windows: vec![4127], can_open_apps: false, error: None }),
            "launcher": round_trip(&stream::Message::Desktop { windows: vec![], can_open_apps: true, error: None }),
            "applications": round_trip(&stream::ClientMessage::Applications(stream::ApplicationsRequest {})),
            "choices": round_trip(&stream::Message::Applications {
                items: vec![stream::Application {
                    id: "5b973829-aab8-471e-84ff-a702398fd3e8".to_owned(),
                    name: "Notes".to_owned(),
                    bundle_id: "com.apple.Notes".to_owned(),
                }],
                error: None,
            }),
            "openApplication": round_trip(&stream::ClientMessage::OpenApplication(stream::OpenApplication {
                id: "5b973829-aab8-471e-84ff-a702398fd3e8".to_owned(),
            })),
            "applicationOpened": round_trip(&stream::Message::ApplicationOpened {
                id: "5b973829-aab8-471e-84ff-a702398fd3e8".to_owned(),
                error: None,
            }),
            "acquired": round_trip(&stream::Message::Control { focused: true }),
            "revoked": round_trip(&stream::Message::Control { focused: false }),
        })
    );
    insta::assert_json_snapshot!(
        "screen_stream",
        json!({
            "open": round_trip(&stream::Open {
                ticket: "k2Vx".to_owned(),
                size: ScreenSize { width: 912, height: 1944 },
                codecs: vec![stream::Codec::Hevc, stream::Codec::H264],
                own_display: false,
                scale: None,
                surfaces: false,
                input_only: false,
            }),
            "openWithNoCodecs": round_trip(&stream::Open {
                ticket: "k2Vx".to_owned(),
                size: ScreenSize { width: 912, height: 1944 },
                codecs: Vec::new(),
                own_display: false,
                scale: None,
                surfaces: false,
                input_only: false,
            }),
            "openOnItsOwnDisplay": round_trip(&stream::Open {
                ticket: "k2Vx".to_owned(),
                size: ScreenSize { width: 912, height: 1944 },
                codecs: vec![stream::Codec::Hevc],
                own_display: true,
                scale: Some(3.0),
                surfaces: false,
                input_only: false,
            }),
            "openForSurfaces": round_trip(&stream::Open {
                ticket: "k2Vx".to_owned(),
                size: ScreenSize { width: 912, height: 1944 },
                codecs: vec![stream::Codec::Hevc],
                own_display: false,
                scale: Some(2.0),
                surfaces: true,
                input_only: false,
            }),
            "opened": round_trip(&stream::Opened {
                window: window(),
                codec: stream::Codec::Hevc,
            }),
            "messages": [
                round_trip(&stream::Message::Format {
                    codec: "hvc1.1.6.L120.B0".to_owned(),
                    width: 912,
                    height: 1944,
                    description: "AQFgAAAAsAAAAAAAePAA/P34+AAADwOgAAEAGEABDAH//wFgAAADALAAAAMAAAMAeKwJ".to_owned(),
                }),
                round_trip(&stream::Message::Window {
                    title: "iPhone 17 Pro – iOS 26.1".to_owned(),
                    width: 456,
                    height: 972,
                    scale: 2.0,
                }),
                round_trip(&stream::Message::Closed {}),
                round_trip(&stream::Message::Error {
                    message: "weave-screen stopped (exit status: 1)".to_owned(),
                }),
                round_trip(&stream::Message::Display(stream::Display {
                    own: true,
                    id: Some(18),
                    width: Some(1824),
                    height: Some(3948),
                    scale: Some(2.0),
                    window_width: Some(912),
                    window_height: Some(1944),
                    fitted: Some(true),
                    reason: None,
                })),
                round_trip(&stream::Message::Display(stream::Display {
                    own: false,
                    reason: Some("weave-screen may not move windows: allow it in Accessibility.".to_owned()),
                    ..stream::Display::default()
                })),
                round_trip(&stream::Message::Surfaces {
                    service: "com.veezee.weave.screen.surfaces.4242.7.0123456789abcdef0123456789abcdef".to_owned(),
                }),
            ],
            "client": round_trip(&stream::ClientMessage::Resize { width: 640, height: 1364, scale: None }),
            "clientWithScale": round_trip(&stream::ClientMessage::Resize { width: 640, height: 1364, scale: Some(2.0) }),
            "clientKeyframe": round_trip(&stream::ClientMessage::Keyframe {}),
        })
    );
    insta::assert_json_snapshot!(
        "screen_input",
        json!({
            "available": round_trip(&stream::Message::Input(stream::Input { available: true, reason: None })),
            "unavailable": round_trip(&stream::Message::Input(stream::Input {
                available: false,
                reason: Some("Accessibility isn't allowed for weave-screen".to_owned()),
            })),
            "press": round_trip(&stream::ClientMessage::Pointer(stream::Pointer {
                action: stream::PointerAction::Down,
                x: 0.25,
                y: 0.5,
                button: stream::PointerButton::Left,
                clicks: Some(1),
                modifiers: Vec::new(),
            })),
            "rightRelease": round_trip(&stream::ClientMessage::Pointer(stream::Pointer {
                action: stream::PointerAction::Up,
                x: 0.25,
                y: 0.5,
                button: stream::PointerButton::Right,
                clicks: Some(1),
                modifiers: vec![stream::Modifier::Shift, stream::Modifier::Command],
            })),
            "move": round_trip(&stream::ClientMessage::Pointer(stream::Pointer {
                action: stream::PointerAction::Move,
                x: 0.3,
                y: 0.55,
                button: stream::PointerButton::Left,
                clicks: None,
                modifiers: Vec::new(),
            })),
            "scroll": round_trip(&stream::ClientMessage::Scroll(stream::Scroll {
                x: 0.5,
                y: 0.5,
                dx: 0.0,
                dy: 0.125,
                phase: Some(stream::ScrollPhase::Changed),
                modifiers: Vec::new(),
            })),
            "key": round_trip(&stream::ClientMessage::Key(stream::Key {
                action: stream::KeyAction::Press,
                code: "KeyC".to_owned(),
                repeat: false,
                modifiers: vec![stream::Modifier::Command],
            })),
            "keyRepeating": round_trip(&stream::ClientMessage::Key(stream::Key {
                action: stream::KeyAction::Down,
                code: "ArrowDown".to_owned(),
                repeat: true,
                modifiers: Vec::new(),
            })),
            "text": round_trip(&stream::ClientMessage::Text { text: "Hello\n".to_owned() }),
            "focus": round_trip(&stream::ClientMessage::Focus { focused: true }),
        })
    );
}

/// A Session's layout as the app writes it: tabs of rows and columns with Blocks at the leaves,
/// a floating Block and a minimized one.
fn session_layout() -> serde_json::Value {
    use weave_host_protocol::sessions::layout::Block;
    use weave_host_protocol::sessions::layout::Floating;
    use weave_host_protocol::sessions::layout::Frame;
    use weave_host_protocol::sessions::layout::Layout;
    use weave_host_protocol::sessions::layout::Node;
    use weave_host_protocol::sessions::layout::Split;
    use weave_host_protocol::sessions::layout::Tab;
    use weave_host_protocol::sessions::layout::VERSION;

    let block = |id: &str, block_type: &str, props: Value| Block {
        id: id.to_owned(),
        block_type: block_type.to_owned(),
        props: props.as_object().cloned().unwrap_or_default(),
    };
    round_trip(&Layout {
        version: VERSION,
        tabs: vec![
            Tab {
                id: "tab-1".to_owned(),
                title: Some("auth".to_owned()),
                root: Some(Node::Row(Split {
                    children: vec![
                        Node::Block(block("b-1", "weave.thread", json!({"threadId": "s-1"}))),
                        Node::Column(Split {
                            children: vec![
                                Node::Block(block(
                                    "b-2",
                                    "weave.terminal",
                                    json!({"terminalId": "t-5f3a"}),
                                )),
                                Node::Block(block(
                                    "b-3",
                                    "weave.thread",
                                    json!({"threadId": "s-2"}),
                                )),
                            ],
                            sizes: None,
                        }),
                    ],
                    sizes: Some(vec![2.0, 1.0]),
                })),
                floating: vec![
                    Floating {
                        block: block("b-5", "weave.terminal", json!({"terminalId": "t-77c1"})),
                        frame: Frame {
                            x: 0.6,
                            y: 0.05,
                            width: 0.35,
                            height: 0.4,
                        },
                        minimized: false,
                    },
                    Floating {
                        block: block("b-4", "com.example.notes", json!({})),
                        frame: Frame {
                            x: 0.2,
                            y: 0.15,
                            width: 0.6,
                            height: 0.6,
                        },
                        minimized: true,
                    },
                ],
            },
            Tab {
                id: "tab-2".to_owned(),
                title: None,
                root: None,
                floating: Vec::new(),
            },
        ],
    })
}

fn session() -> weave_host_protocol::sessions::Session {
    weave_host_protocol::sessions::Session {
        directory: "/Users/jaco/Projects/weave.feature-auth".into(),
        revision: 7,
        layout: Some(session_layout()),
        git: Some(GitLocation {
            repo: "/Users/jaco/Projects/weave".into(),
            worktree: "/Users/jaco/Projects/weave.feature-auth".into(),
            branch: Some("feature/auth".to_owned()),
            remote: Some("github.com/jacobfvanzyl/weave".to_owned()),
        }),
        created_at: 1_760_180_000_000,
        updated_at: Some(1_760_180_030_000),
        threads: vec![
            weave_host_protocol::threads::ThreadId::new("s-2"),
            weave_host_protocol::threads::ThreadId::new("s-1"),
        ],
        terminals: vec!["t-5f3a".to_owned(), "t-77c1".to_owned()],
    }
}

#[test]
fn sessions() {
    use weave_host_protocol::sessions::AddToSessionRequest;
    use weave_host_protocol::sessions::EndSessionRequest;
    use weave_host_protocol::sessions::GetSessionRequest;
    use weave_host_protocol::sessions::ListSessionsRequest;
    use weave_host_protocol::sessions::ListSessionsResponse;
    use weave_host_protocol::sessions::Session;
    use weave_host_protocol::sessions::SessionEndedNotification;
    use weave_host_protocol::sessions::SessionResponse;
    use weave_host_protocol::sessions::SessionUpdatedNotification;
    use weave_host_protocol::sessions::SetSessionRequest;
    use weave_host_protocol::sessions::UnwatchSessionsRequest;
    use weave_host_protocol::sessions::WatchSessionsRequest;
    use weave_host_protocol::sessions::WatchSessionsResponse;

    insta::assert_json_snapshot!("session_layout", session_layout());
    insta::assert_json_snapshot!(
        "list_sessions",
        json!({
            "request": message(&ListSessionsRequest {}),
            "response": round_trip(&ListSessionsResponse {
                sessions: vec![
                    Session {
                        layout: None,
                        ..session()
                    },
                    // Made by `sessions/add`, before any client set its layout.
                    Session {
                        directory: "/Users/jaco/notes".into(),
                        revision: 0,
                        layout: None,
                        git: None,
                        created_at: 1_760_180_000_000,
                        updated_at: None,
                        threads: vec![weave_host_protocol::threads::ThreadId::new("s-9")],
                        terminals: Vec::new(),
                    },
                ],
            }),
        })
    );
    insta::assert_json_snapshot!(
        "get_session",
        json!({
            "request": message(&GetSessionRequest {
                directory: "/Users/jaco/Projects/weave.feature-auth/app".into(),
            }),
            "response": round_trip(&SessionResponse { session: session() }),
        })
    );
    insta::assert_json_snapshot!(
        "set_session_request",
        message(&SetSessionRequest {
            directory: "/Users/jaco/Projects/weave.feature-auth".into(),
            layout: session_layout(),
            if_revision: Some(6),
        })
    );
    insta::assert_json_snapshot!(
        "watch_sessions",
        json!({
            "one": message(&WatchSessionsRequest {
                directory: Some("/Users/jaco/Projects/weave.feature-auth/app".into()),
            }),
            "every": message(&WatchSessionsRequest::default()),
            "response": round_trip(&WatchSessionsResponse {
                directory: Some("/Users/jaco/Projects/weave.feature-auth".into()),
                sessions: vec![session()],
            }),
            "unwatch": message(&UnwatchSessionsRequest {
                directory: Some("/Users/jaco/Projects/weave.feature-auth".into()),
            }),
            "end": message(&EndSessionRequest {
                directory: "/Users/jaco/notes".into(),
            }),
            "add": message(&AddToSessionRequest {
                directory: "/Users/jaco/notes".into(),
                threads: vec![weave_host_protocol::threads::ThreadId::new("s-9")],
                terminals: vec!["t-5f3a".to_owned()],
            }),
        })
    );
    insta::assert_json_snapshot!(
        "session_notifications",
        json!([
            message(&SessionUpdatedNotification { session: session() }),
            message(&SessionEndedNotification {
                directory: "/Users/jaco/Projects/weave.feature-auth".into(),
            }),
        ])
    );
}

/// The Dispatcher's credentials (ADR 0036, WVE-239): a value goes in and never comes out.
#[test]
fn credentials_wire_shapes() {
    use weave_host_protocol::dispatcher::Credential;
    use weave_host_protocol::dispatcher::CredentialKind;
    use weave_host_protocol::dispatcher::CredentialResponse;
    use weave_host_protocol::dispatcher::CredentialsState;
    use weave_host_protocol::dispatcher::CredentialsStatus;
    use weave_host_protocol::dispatcher::ListCredentialsResponse;
    use weave_host_protocol::dispatcher::RemoveCredentialRequest;
    use weave_host_protocol::dispatcher::RenewCredentialRequest;
    use weave_host_protocol::dispatcher::SetCredentialRequest;
    use weave_host_protocol::dispatcher::UnlockCredentialsRequest;

    let credential = Credential {
        name: "claude".to_owned(),
        kind: CredentialKind::SignIn,
        agent: Some("claude".to_owned()),
        expires_at: Some(1_795_408_800_000),
        renewal_error: None,
        created_at: 1_795_300_000_000,
        updated_at: 1_795_380_000_000,
    };
    insta::assert_json_snapshot!(
        "unlock_credentials_request",
        message(&UnlockCredentialsRequest {
            remember_until_reboot: false,
            passphrase: "a passphrase of the person's".to_owned(),
            create: true,
        })
    );
    insta::assert_json_snapshot!(
        "credentials_status",
        round_trip(&CredentialsStatus {
            remembered_until_reboot: None,
            state: CredentialsState::Locked,
            count: 2,
        })
    );
    insta::assert_json_snapshot!(
        "set_credential_request",
        message(&SetCredentialRequest {
            name: "claude".to_owned(),
            kind: CredentialKind::SignIn,
            value: "{\"claudeAiOauth\":{}}".to_owned(),
            agent: Some("claude".to_owned()),
        })
    );
    insta::assert_json_snapshot!(
        "sync_credentials_request",
        message(&weave_host_protocol::credentials::SyncCredentialsRequest {
            credentials: vec![
                weave_host_protocol::credentials::HeldCredential {
                    name: "claude".to_owned(),
                    used: weave_host_protocol::credentials::CredentialUse::Environment {
                        agent: "claude".to_owned(),
                        variable: "CLAUDE_CODE_OAUTH_TOKEN".to_owned(),
                    },
                    value: "an access token".to_owned(),
                    expires_at: Some(1_795_400_000_000),
                },
                weave_host_protocol::credentials::HeldCredential {
                    name: "codex".to_owned(),
                    used: weave_host_protocol::credentials::CredentialUse::File {
                        path: ".codex/auth.json".to_owned(),
                    },
                    value: "{}".to_owned(),
                    expires_at: None,
                },
                weave_host_protocol::credentials::HeldCredential {
                    name: "git:p-3f9c2e7d0a1b4c5d6e7f:personal-git".to_owned(),
                    used: weave_host_protocol::credentials::CredentialUse::Git {
                        remote: "github.com/jacobfvanzyl/odin".to_owned(),
                        username: "x-access-token".to_owned(),
                    },
                    value: "a git token".to_owned(),
                    expires_at: Some(1_795_900_000_000),
                },
            ],
        })
    );
    insta::assert_json_snapshot!(
        "credential_response",
        round_trip(&CredentialResponse {
            credential: credential.clone(),
        })
    );
    insta::assert_json_snapshot!(
        "list_credentials_response",
        round_trip(&ListCredentialsResponse {
            credentials: vec![credential],
        })
    );
    insta::assert_json_snapshot!(
        "remove_credential_request",
        message(&RemoveCredentialRequest {
            name: "claude".to_owned(),
        })
    );
    insta::assert_json_snapshot!(
        "renew_credential_request",
        message(&RenewCredentialRequest {
            name: "claude".to_owned(),
        })
    );
}

#[test]
fn machines_wire_shapes() {
    use weave_host_protocol::dispatcher::CloudMachine;
    use weave_host_protocol::dispatcher::DestroyMachineRequest;
    use weave_host_protocol::dispatcher::DestroyMachineResponse;
    use weave_host_protocol::dispatcher::DispatcherHost;
    use weave_host_protocol::dispatcher::GetMachineSettingsRequest;
    use weave_host_protocol::dispatcher::LaunchMachineRequest;
    use weave_host_protocol::dispatcher::LaunchMachineResponse;
    use weave_host_protocol::dispatcher::ListMachinesRequest;
    use weave_host_protocol::dispatcher::ListMachinesResponse;
    use weave_host_protocol::dispatcher::MachineSettings;
    use weave_host_protocol::dispatcher::MachineSettingsResponse;
    use weave_host_protocol::dispatcher::Reachability;
    use weave_host_protocol::dispatcher::UpdateMachineRequest;
    use weave_host_protocol::dispatcher::UpdateMachineResponse;
    use weave_host_protocol::dispatcher::UpdateMachineSettingsRequest;

    let settings = MachineSettings {
        fly_app: Some("weave-hosts".to_owned()),
        fly_org: Some("personal".to_owned()),
        fly_region: Some("jnb".to_owned()),
        fly_credential: Some("fly".to_owned()),
        image: Some("registry.fly.io/weave-hosts:latest".to_owned()),
        tailscale_client_id: Some("k123456CNTRL".to_owned()),
        tailscale_credential: Some("tailscale".to_owned()),
        tailscale_tag: Some("tag:weave-host".to_owned()),
    };
    let machine = CloudMachine {
        id: "e784e524b92e83".to_owned(),
        name: "cloud-1".to_owned(),
        state: "running".to_owned(),
        image: None,
    };
    insta::assert_json_snapshot!(
        "get_machine_settings_request",
        message(&GetMachineSettingsRequest {})
    );
    insta::assert_json_snapshot!(
        "update_machine_settings_request",
        message(&UpdateMachineSettingsRequest {
            fly_app: Some(Some("weave-hosts".to_owned())),
            fly_region: Some(Some("jnb".to_owned())),
            image: Some(Some("registry.fly.io/weave-hosts:latest".to_owned())),
            tailscale_client_id: Some(None),
            ..UpdateMachineSettingsRequest::default()
        })
    );
    insta::assert_json_snapshot!(
        "machine_settings_response",
        round_trip(&MachineSettingsResponse { settings })
    );
    insta::assert_json_snapshot!("list_machines_request", message(&ListMachinesRequest {}));
    insta::assert_json_snapshot!(
        "list_machines_response",
        round_trip(&ListMachinesResponse {
            machines: vec![machine.clone()],
        })
    );
    insta::assert_json_snapshot!(
        "launch_machine_request",
        message(&LaunchMachineRequest {
            name: "cloud-1".to_owned(),
            image: None,
            cpus: Some(2),
            memory_mb: Some(2048),
            state_gb: Some(5),
            wait_secs: Some(240),
        })
    );
    insta::assert_json_snapshot!(
        "launch_machine_response",
        round_trip(&LaunchMachineResponse {
            machine: machine.clone(),
            host: DispatcherHost {
                host_id: "8ZpX3kqW1m0aLr9TQv2cYw".to_owned(),
                name: "cloud-1".to_owned(),
                url: String::new(),
                device_id: "D7qK2mN4pR8sT1vX".to_owned(),
                paired_at: 1_795_400_000_000,
                joined_at: Some(1_795_400_000_000),
                here: false,
                connected: true,
                status: Reachability::Reachable,
                why: None,
                connected_at: Some(1_795_400_000_000),
                pending: 0,
            },
            took_ms: 26_000,
        })
    );
    insta::assert_json_snapshot!(
        "destroy_machine_request",
        message(&DestroyMachineRequest {
            machine: "cloud-1".to_owned(),
        })
    );
    insta::assert_json_snapshot!(
        "destroy_machine_response",
        round_trip(&DestroyMachineResponse {
            machine: machine.clone(),
            host_removed: true,
        })
    );
    insta::assert_json_snapshot!(
        "update_machine_request",
        message(&UpdateMachineRequest {
            machine: "cloud-1".to_owned(),
            image: Some("registry.fly.io/weave-hosts:abc1234".to_owned()),
            wait_secs: Some(240),
        })
    );
    insta::assert_json_snapshot!(
        "update_machine_response",
        round_trip(&UpdateMachineResponse {
            machine: CloudMachine {
                image: Some("registry.fly.io/weave-hosts:abc1234".to_owned()),
                ..machine
            },
            host: DispatcherHost {
                host_id: "8ZpX3kqW1m0aLr9TQv2cYw".to_owned(),
                name: "cloud-1".to_owned(),
                url: String::new(),
                device_id: "D7qK2mN4pR8sT1vX".to_owned(),
                paired_at: 1_795_400_000_000,
                joined_at: Some(1_795_400_000_000),
                here: false,
                connected: true,
                status: Reachability::Reachable,
                why: None,
                connected_at: Some(1_795_400_010_000),
                pending: 0,
            },
            took_ms: 9_000,
        })
    );
}

#[test]
fn dotfiles_messages() {
    use weave_host_protocol::dispatcher::ClearDotfilesRequest;
    use weave_host_protocol::dispatcher::DotfilesHostStatus;
    use weave_host_protocol::dispatcher::DotfilesSettings;
    use weave_host_protocol::dispatcher::DotfilesStatus;
    use weave_host_protocol::dispatcher::DotfilesStatusRequest;
    use weave_host_protocol::dispatcher::SetDotfilesHostRequest;
    use weave_host_protocol::dispatcher::SetDotfilesRequest;
    use weave_host_protocol::dispatcher::SyncDotfilesRequest;
    use weave_host_protocol::dotfiles::ApplyDotfilesRequest;
    use weave_host_protocol::dotfiles::DotfilesActiveMode;
    use weave_host_protocol::dotfiles::DotfilesBlobChunk;
    use weave_host_protocol::dotfiles::DotfilesConflict;
    use weave_host_protocol::dotfiles::DotfilesEntry;
    use weave_host_protocol::dotfiles::DotfilesEntryKind;
    use weave_host_protocol::dotfiles::DotfilesHostReport;
    use weave_host_protocol::dotfiles::DotfilesMode;
    use weave_host_protocol::dotfiles::PlanDotfilesRequest;
    use weave_host_protocol::dotfiles::PlanDotfilesResponse;
    use weave_host_protocol::dotfiles::PutDotfilesBlobsRequest;

    let report = DotfilesHostReport {
        mode: DotfilesActiveMode::Synced,
        commit: Some("81abc8a0".to_owned()),
        local_path: None,
        dirty: false,
        ahead: None,
        linked: 12,
        removed: 1,
        conflicts: vec![DotfilesConflict {
            path: ".zshrc".to_owned(),
            reason: "an unmanaged file already exists there".to_owned(),
        }],
    };
    insta::assert_json_snapshot!(
        "plan_dotfiles_request",
        message(&PlanDotfilesRequest {
            remote: Some("github.com/jacobfvanzyl/.dotfiles".to_owned()),
            branch: Some("main".to_owned()),
            mode: DotfilesMode::Auto,
            clear: false,
            commit: Some("81abc8a0".to_owned()),
            entries: vec![
                DotfilesEntry {
                    path: ".zshrc".to_owned(),
                    kind: DotfilesEntryKind::File {
                        sha256: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
                            .to_owned(),
                        size: 0,
                        executable: false,
                    },
                },
                DotfilesEntry {
                    path: ".config/kanata/kanata.kbd".to_owned(),
                    kind: DotfilesEntryKind::Symlink {
                        target: "../../kanata.kbd".to_owned(),
                    },
                },
            ],
        })
    );
    insta::assert_json_snapshot!(
        "plan_dotfiles_response",
        round_trip(&PlanDotfilesResponse {
            missing: vec![
                "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855".to_owned(),
            ],
            report: None,
        })
    );
    insta::assert_json_snapshot!(
        "put_dotfiles_blobs_request",
        message(&PutDotfilesBlobsRequest {
            chunks: vec![DotfilesBlobChunk {
                sha256: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
                    .to_owned(),
                offset: 0,
                total_size: 4,
                data: "aGVsbG8=".to_owned(),
            }],
        })
    );
    insta::assert_json_snapshot!(
        "apply_dotfiles_request",
        message(&ApplyDotfilesRequest {
            commit: "81abc8a0".to_owned(),
        })
    );
    insta::assert_json_snapshot!("dotfiles_host_report", round_trip(&report));
    insta::assert_json_snapshot!(
        "dotfiles_status_request",
        message(&DotfilesStatusRequest {})
    );
    insta::assert_json_snapshot!(
        "set_dotfiles_request",
        message(&SetDotfilesRequest {
            repo: "https://github.com/jacobfvanzyl/.dotfiles.git".to_owned(),
            branch: Some("main".to_owned()),
            git_credential: Some(Some("git-personal".to_owned())),
            poll_interval_secs: Some(60),
        })
    );
    insta::assert_json_snapshot!("clear_dotfiles_request", message(&ClearDotfilesRequest {}));
    insta::assert_json_snapshot!("sync_dotfiles_request", message(&SyncDotfilesRequest {}));
    insta::assert_json_snapshot!(
        "set_dotfiles_host_request",
        message(&SetDotfilesHostRequest {
            host: "macbook".to_owned(),
            mode: DotfilesMode::Local,
        })
    );
    insta::assert_json_snapshot!(
        "dotfiles_status_response",
        round_trip(&DotfilesStatus {
            settings: DotfilesSettings {
                repo: Some("https://github.com/jacobfvanzyl/.dotfiles.git".to_owned()),
                remote: Some("github.com/jacobfvanzyl/.dotfiles".to_owned()),
                branch: "main".to_owned(),
                git_credential: Some("git-personal".to_owned()),
                poll_interval_secs: 60,
                commit: Some("81abc8a0".to_owned()),
                fetched_at: Some(1_795_400_000_000),
                fetch_error: None,
            },
            hosts: vec![DotfilesHostStatus {
                host_id: "8ZpX3kqW1m0aLr9TQv2cYw".to_owned(),
                host_name: "homelab".to_owned(),
                connected: true,
                configured_mode: DotfilesMode::Auto,
                active_mode: Some(DotfilesActiveMode::Synced),
                commit: Some("81abc8a0".to_owned()),
                local_path: None,
                dirty: false,
                ahead: None,
                linked: 12,
                removed: 0,
                conflicts: Vec::new(),
                synced_at: Some(1_795_400_005_000),
                error: None,
            }],
        })
    );
}

#[test]
fn clone_messages_match_the_wire_format() {
    use weave_host_protocol::dispatcher::CancelCloneProjectRequest;
    use weave_host_protocol::dispatcher::CloneProjectRequest;
    use weave_host_protocol::dispatcher::CloneProjectResponse;
    use weave_host_protocol::dispatcher::CloneProtocol;
    use weave_host_protocol::dispatcher::Project;
    use weave_host_protocol::dispatcher::ProjectCloneProgressNotification;
    use weave_host_protocol::dispatcher::ProjectKind;
    use weave_host_protocol::dispatcher::ProjectLocation;
    use weave_host_protocol::worktrees::CancelCloneRepositoryRequest;
    use weave_host_protocol::worktrees::CloneCredential;
    use weave_host_protocol::worktrees::CloneRepositoryProgressNotification;
    use weave_host_protocol::worktrees::CloneRepositoryRequest;
    use weave_host_protocol::worktrees::CloneRepositoryResponse;

    let credential = CloneCredential {
        username: "x-access-token".to_owned(),
        password: "secret-token".to_owned(),
    };
    assert!(!format!("{credential:?}").contains("secret-token"));

    insta::assert_json_snapshot!(
        "clone_repository_request",
        message(&CloneRepositoryRequest {
            clone_id: Some("cl-1".to_owned()),
            url: "https://github.com/jacobfvanzyl/weave.git".to_owned(),
            path: PathBuf::from("~/repos/weave"),
            credential: Some(credential),
        })
    );
    insta::assert_json_snapshot!(
        "clone_repository_response",
        round_trip(&CloneRepositoryResponse {
            path: PathBuf::from("/data/home/repos/weave"),
            remote: Some("github.com/jacobfvanzyl/weave".to_owned()),
            branch: Some("main".to_owned()),
        })
    );
    insta::assert_json_snapshot!(
        "cancel_clone_repository_request",
        message(&CancelCloneRepositoryRequest {
            clone_id: "cl-1".to_owned(),
        })
    );
    insta::assert_json_snapshot!(
        "clone_repository_progress_notification",
        message(&CloneRepositoryProgressNotification {
            clone_id: "cl-1".to_owned(),
            phase: Some("receiving".to_owned()),
            percent: Some(42),
            message: "Receiving objects: 42% (120/285)".to_owned(),
        })
    );
    insta::assert_json_snapshot!(
        "clone_project_request",
        message(&CloneProjectRequest {
            project: "Weave".to_owned(),
            host: "cloud-1".to_owned(),
            clone_id: Some("cl-1".to_owned()),
            path: Some(PathBuf::from("~/repos/weave")),
            protocol: Some(CloneProtocol::Https),
            url: None,
        })
    );
    let location = ProjectLocation {
        host_id: "GlxtiEVNrCbuXvYsuvFtbA".to_owned(),
        path: PathBuf::from("/data/home/repos/weave"),
    };
    insta::assert_json_snapshot!(
        "clone_project_response",
        round_trip(&CloneProjectResponse {
            project: Project {
                id: "p-0123456789abcdef0123".to_owned(),
                name: "Weave".to_owned(),
                kind: ProjectKind::Git,
                remote: Some("github.com/jacobfvanzyl/weave".to_owned()),
                git_credential: Some("personal-git".to_owned()),
                locations: vec![location.clone()],
                created_at: 1_795_400_000_000,
                updated_at: 1_795_400_005_000,
            },
            location,
        })
    );
    insta::assert_json_snapshot!(
        "cancel_clone_project_request",
        message(&CancelCloneProjectRequest {
            clone_id: "cl-1".to_owned(),
        })
    );
    insta::assert_json_snapshot!(
        "project_clone_progress_notification",
        message(&ProjectCloneProgressNotification {
            clone_id: "cl-1".to_owned(),
            project_id: "p-0123456789abcdef0123".to_owned(),
            host_id: "GlxtiEVNrCbuXvYsuvFtbA".to_owned(),
            phase: Some("receiving".to_owned()),
            percent: Some(42),
            message: "Receiving objects: 42% (120/285)".to_owned(),
        })
    );
}
