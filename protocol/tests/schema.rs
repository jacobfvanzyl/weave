//! The Host protocol as one JSON Schema, for clients in other languages: every request, answer
//! and notification, the ACP types they carry, which method takes and gives which, and the
//! protocol's constants; and beside it the Dispatcher's API (`dispatcher`), which the app pairs
//! with and reaches every Host through (ADR 0030, WVE-196). The app generates its TypeScript from
//! the snapshot (`app/scripts/protocol-types.ts`), so a change here shows up there as a stale
//! file.

#![allow(clippy::expect_used)]
// The constants are one `json!`, which has grown past the default limit of 128.
#![recursion_limit = "256"]

use agent_client_protocol::JsonRpcMessage;
use agent_client_protocol::JsonRpcRequest;
use schemars::JsonSchema;
use schemars::SchemaGenerator;
use schemars::generate::SchemaSettings;
use serde_json::Map;
use serde_json::Value;
use serde_json::json;
use weave_host_protocol::OLDEST_SUPPORTED_VERSION;
use weave_host_protocol::PROTOCOL_VERSION;
use weave_host_protocol::agents;
use weave_host_protocol::credentials;
use weave_host_protocol::devices;
use weave_host_protocol::dispatcher;
use weave_host_protocol::dotfiles;
use weave_host_protocol::errors;
use weave_host_protocol::events;
use weave_host_protocol::files;
use weave_host_protocol::hello;
use weave_host_protocol::host;
use weave_host_protocol::ingress;
use weave_host_protocol::mcp;
use weave_host_protocol::operations;
use weave_host_protocol::pending;
use weave_host_protocol::policy;
use weave_host_protocol::queue;
use weave_host_protocol::review;
use weave_host_protocol::screens;
use weave_host_protocol::sessions;
use weave_host_protocol::terminals;
use weave_host_protocol::threads;
use weave_host_protocol::tools;
use weave_host_protocol::turns;
use weave_host_protocol::visuals;
use weave_host_protocol::websocket;
use weave_host_protocol::worktrees;

/// `T`'s name among the definitions, defining it there if the generator inlined it.
fn define<T: JsonSchema>(
    generator: &mut SchemaGenerator,
    inlined: &mut Map<String, Value>,
) -> String {
    let schema = generator.subschema_for::<T>();
    match schema.get("$ref").and_then(Value::as_str) {
        Some(reference) => reference.trim_start_matches("#/$defs/").to_owned(),
        None => {
            let name = T::schema_name().into_owned();
            inlined.insert(name.clone(), schema.to_value());
            name
        }
    }
}

/// Each request's method, checked against the type's own, with what it takes and gives.
macro_rules! requests {
    ($generator:ident, $inlined:ident; $($method:literal => $request:ty),* $(,)?) => {{
        let mut table = Map::new();
        $(
            assert!(
                <$request as JsonRpcMessage>::matches_method($method),
                "{} isn't {}",
                stringify!($request),
                $method,
            );
            let params = define::<$request>(&mut $generator, &mut $inlined);
            let result = define::<<$request as JsonRpcRequest>::Response>(&mut $generator, &mut $inlined);
            table.insert($method.to_owned(), json!({"params": params, "result": result}));
        )*
        table
    }};
}

/// Each notification's method, checked against the type's own, with what it carries.
macro_rules! notifications {
    ($generator:ident, $inlined:ident; $($method:literal => $notification:ty),* $(,)?) => {{
        let mut table = Map::new();
        $(
            assert!(
                <$notification as JsonRpcMessage>::matches_method($method),
                "{} isn't {}",
                stringify!($notification),
                $method,
            );
            table.insert($method.to_owned(), json!(define::<$notification>(&mut $generator, &mut $inlined)));
        )*
        table
    }};
}

fn schema() -> Value {
    let mut generator = SchemaSettings::draft2020_12().into_generator();
    let mut inlined = Map::new();
    let requests = requests! { generator, inlined;
        "host/hello" => hello::HelloRequest,
        "host/challenge" => hello::ChallengeRequest,
        "host/status" => host::StatusRequest,
        "host/drain" => host::DrainRequest,
        "host/shutdown" => host::ShutdownRequest,
        "operations/list" => operations::ListOperationsRequest,
        "operations/request" => operations::OperationRequest,
        "agents/list" => agents::ListAgentsRequest,
        "agents/get" => agents::GetAgentRequest,
        "agents/authenticate" => agents::AuthenticateAgentRequest,
        "agents/terminalSignIn" => agents::TerminalSignInRequest,
        "agents/logout" => agents::LogoutAgentRequest,
        "agents/update" => agents::UpdateAgentRequest,
        "dispatcher/join" => dispatcher::JoinDispatcherRequest,
        "dispatcher/leave" => dispatcher::LeaveDispatcherRequest,
        "dispatcher/carry" => dispatcher::CarryRequest,
        "files/list" => files::ListFilesRequest,
        "files/preview" => files::PreviewFileRequest,
        "visuals/read" => visuals::ReadVisualRequest,
        "threads/list" => threads::ListThreadsRequest,
        "threads/owns" => threads::OwnsThreadRequest,
        "threads/get" => threads::GetThreadRequest,
        "threads/watch" => threads::WatchThreadsRequest,
        "threads/unwatch" => threads::UnwatchThreadsRequest,
        "thread/create" => threads::CreateThreadRequest,
        "thread/attach" => threads::AttachThreadRequest,
        "thread/detach" => threads::DetachThreadRequest,
        "thread/close" => threads::CloseThreadRequest,
        "thread/delete" => threads::DeleteThreadRequest,
        "thread/setMode" => threads::SetModeRequest,
        "thread/setConfigOption" => threads::SetConfigOptionRequest,
        "thread/reopen" => threads::ReopenThreadRequest,
        "thread/rename" => threads::RenameThreadRequest,
        "thread/setSuccessor" => threads::SetSuccessorRequest,
        "thread/label" => threads::LabelThreadRequest,
        "thread/run" => threads::RunRequest,
        "turn/start" => turns::StartTurnRequest,
        "turn/steer" => turns::SteerTurnRequest,
        "turn/cancel" => turns::CancelTurnRequest,
        "queue/add" => queue::AddQueuedRequest,
        "queue/remove" => queue::RemoveQueuedRequest,
        "queue/resume" => queue::ResumeQueueRequest,
        "service/watchPending" => pending::WatchPendingRequest,
        "pending/answer" => pending::AnswerPendingRequest,
        "worktrees/list" => worktrees::ListWorktreesRequest,
        "worktrees/review" => review::ReviewRequest,
        "worktrees/bases" => worktrees::ListWorktreeBasesRequest,
        "worktrees/create" => worktrees::CreateWorktreeRequest,
        "worktrees/remove" => worktrees::RemoveWorktreeRequest,
        "worktrees/release" => worktrees::ReleaseWorktreeRequest,
        "repos/init" => worktrees::InitRepositoryRequest,
        "repos/clone" => worktrees::CloneRepositoryRequest,
        "repos/cloneCancel" => worktrees::CancelCloneRepositoryRequest,
        "credentials/sync" => credentials::SyncCredentialsRequest,
        "dotfiles/plan" => dotfiles::PlanDotfilesRequest,
        "dotfiles/put" => dotfiles::PutDotfilesBlobsRequest,
        "dotfiles/apply" => dotfiles::ApplyDotfilesRequest,
        "terminals/list" => terminals::ListTerminalsRequest,
        "terminals/watch" => terminals::WatchTerminalsRequest,
        "terminals/unwatch" => terminals::UnwatchTerminalsRequest,
        "terminals/new" => terminals::NewTerminalRequest,
        "terminals/close" => terminals::CloseTerminalRequest,
        "terminals/setLabel" => terminals::SetTerminalLabelRequest,
        "terminals/write" => terminals::WriteTerminalRequest,
        "terminals/format" => terminals::FormatTerminalRequest,
        "terminals/attach" => terminals::AttachTerminalRequest,
        "screens/list" => screens::ListScreensRequest,
        "screens/permissions" => screens::ScreenPermissionsRequest,
        "screens/keepWindow" => screens::KeepWindowRequest,
        "screens/attach" => screens::AttachScreenRequest,
        "sessions/list" => sessions::ListSessionsRequest,
        "sessions/get" => sessions::GetSessionRequest,
        "sessions/set" => sessions::SetSessionRequest,
        "sessions/watch" => sessions::WatchSessionsRequest,
        "sessions/unwatch" => sessions::UnwatchSessionsRequest,
        "sessions/end" => sessions::EndSessionRequest,
        "sessions/add" => sessions::AddToSessionRequest,
        "thread/report" => threads::ReportThreadRequest,
        "service/declareTools" => tools::DeclareToolsRequest,
        "service/answerTool" => tools::AnswerToolRequest,
    };
    let notifications = notifications! { generator, inlined;
        "thread/event" => events::ThreadEventNotification,
        "thread/changed" => events::ThreadChangedNotification,
        "threads/updated" => threads::ThreadUpdatedNotification,
        "threads/removed" => threads::ThreadRemovedNotification,
        "thread/elicitationCompleted" => events::ElicitationCompletedNotification,
        "thread/notice" => events::AgentNoticeNotification,
        "service/pendingChanged" => pending::PendingChangedNotification,
        "pending/added" => pending::PendingAddedNotification,
        "pending/resolved" => pending::PendingResolvedNotification,
        "agents/updateAvailable" => agents::UpdateAvailableNotification,
        "terminals/updated" => terminals::TerminalUpdatedNotification,
        "terminals/removed" => terminals::TerminalRemovedNotification,
        "sessions/updated" => sessions::SessionUpdatedNotification,
        "sessions/ended" => sessions::SessionEndedNotification,
        "service/toolCall" => tools::ToolCallNotification,
        "service/hostCall" => tools::HostCallNotification,
        "service/toolCallCancelled" => tools::ToolCallCancelledNotification,
        "repos/cloneProgress" => worktrees::CloneRepositoryProgressNotification,
    };
    // The Dispatcher's API (`docs/specs/wve-175-dispatcher.md`): what a client asks it, on its
    // socket or its WebSocket, and what a Host and a device carried to one ask it before the Host
    // protocol takes over. Its devices are managed with `devices/*`, which only the Dispatcher
    // answers: Hosts pair with nothing since WVE-197.
    let dispatcher_requests = requests! { generator, inlined;
        "dispatcher/challenge" => dispatcher::DispatcherChallengeRequest,
        "dispatcher/hello" => dispatcher::DispatcherHelloRequest,
        "dispatcher/status" => dispatcher::DispatcherStatusRequest,
        "devices/offer" => devices::OfferDeviceRequest,
        "devices/list" => devices::ListDevicesRequest,
        "devices/revoke" => devices::RevokeDeviceRequest,
        "hosts/list" => dispatcher::ListHostsRequest,
        "hosts/offer" => dispatcher::OfferHostRequest,
        "hosts/connect" => dispatcher::ConnectHostRequest,
        "hosts/remove" => dispatcher::RemoveHostRequest,
        "hosts/open" => dispatcher::OpenHostRequest,
        "hosts/carry" => dispatcher::HostCarryRequest,
        "schedules/list" => dispatcher::ListSchedulesRequest,
        "schedules/add" => dispatcher::AddScheduleRequest,
        "schedules/remove" => dispatcher::RemoveScheduleRequest,
        "schedules/pause" => dispatcher::PauseScheduleRequest,
        "schedules/resume" => dispatcher::ResumeScheduleRequest,
        "schedules/run" => dispatcher::RunScheduleRequest,
        "occurrences/list" => dispatcher::ListOccurrencesRequest,
        "threads/placements" => dispatcher::ThreadPlacementsRequest,
        "threads/createDurable" => dispatcher::CreateDurableThreadRequest,
        "threads/resolve" => dispatcher::ResolveThreadRequest,
        "projects/list" => dispatcher::ListProjectsRequest,
        "projects/get" => dispatcher::GetProjectRequest,
        "projects/add" => dispatcher::AddProjectRequest,
        "projects/update" => dispatcher::UpdateProjectRequest,
        "projects/remove" => dispatcher::RemoveProjectRequest,
        "projects/clone" => dispatcher::CloneProjectRequest,
        "projects/cloneCancel" => dispatcher::CancelCloneProjectRequest,
        "bots/list" => dispatcher::ListBotsRequest,
        "bots/get" => dispatcher::GetBotRequest,
        "bots/add" => dispatcher::AddBotRequest,
        "bots/update" => dispatcher::UpdateBotRequest,
        "bots/remove" => dispatcher::RemoveBotRequest,
        "bots/send" => dispatcher::SendToBotRequest,
        "bots/newThread" => dispatcher::NewBotThreadRequest,
        "push/register" => dispatcher::RegisterPushRequest,
        "push/configure" => dispatcher::ConfigurePushRequest,
        "connections/list" => ingress::ListConnections,
        "connections/configure" => ingress::ConfigureConnection,
        "rules/change" => ingress::ChangeRule,
        "inbox/list" => dispatcher::ListInboxRequest,
        "inbox/get" => dispatcher::GetInboxItemRequest,
        "inbox/markSeen" => dispatcher::MarkInboxSeenRequest,
        "inbox/setPreference" => dispatcher::SetNotificationPreferenceRequest,
        "inbox/dismiss" => dispatcher::DismissNoticeRequest,
        "inbox/watch" => dispatcher::WatchInboxRequest,
        "inbox/unwatch" => dispatcher::UnwatchInboxRequest,
        "bots/watch" => dispatcher::WatchBotsRequest,
        "bots/unwatch" => dispatcher::UnwatchBotsRequest,
        "bots/markRead" => dispatcher::MarkBotReadRequest,
        "credentials/status" => dispatcher::CredentialsStatusRequest,
        "credentials/unlock" => dispatcher::UnlockCredentialsRequest,
        "credentials/lock" => dispatcher::LockCredentialsRequest,
        "credentials/list" => dispatcher::ListCredentialsRequest,
        "credentials/set" => dispatcher::SetCredentialRequest,
        "credentials/remove" => dispatcher::RemoveCredentialRequest,
        "credentials/renew" => dispatcher::RenewCredentialRequest,
        "machines/config" => dispatcher::GetMachineSettingsRequest,
        "machines/configure" => dispatcher::UpdateMachineSettingsRequest,
        "machines/list" => dispatcher::ListMachinesRequest,
        "machines/launch" => dispatcher::LaunchMachineRequest,
        "machines/update" => dispatcher::UpdateMachineRequest,
        "machines/destroy" => dispatcher::DestroyMachineRequest,
        "dotfiles/status" => dispatcher::DotfilesStatusRequest,
        "dotfiles/set" => dispatcher::SetDotfilesRequest,
        "dotfiles/clear" => dispatcher::ClearDotfilesRequest,
        "dotfiles/sync" => dispatcher::SyncDotfilesRequest,
        "dotfiles/setHost" => dispatcher::SetDotfilesHostRequest,
    };
    let dispatcher_notifications = notifications! { generator, inlined;
        "devices/paired" => devices::DevicePairedNotification,
        "inbox/changed" => dispatcher::InboxChangedNotification,
        "bots/updated" => dispatcher::BotUpdatedNotification,
        "bots/removed" => dispatcher::BotRemovedNotification,
        "projects/cloneProgress" => dispatcher::ProjectCloneProgressNotification,
    };
    // Why `hosts/open` answered `host_unavailable`, in its data.
    define::<dispatcher::HostUnavailable>(&mut generator, &mut inlined);
    // Why an agent didn't start, in `agent_did_not_start`'s data.
    define::<errors::AgentDidNotStart>(&mut generator, &mut inlined);
    // A terminal's stream speaks frames of its own, not JSON-RPC (`terminals::stream`).
    let stream = json!({
        "open": define::<terminals::stream::Open>(&mut generator, &mut inlined),
        "opened": define::<terminals::stream::Opened>(&mut generator, &mut inlined),
        "message": define::<terminals::stream::Message>(&mut generator, &mut inlined),
        "clientMessage": define::<terminals::stream::ClientMessage>(&mut generator, &mut inlined),
    });
    // A window's stream too (`screens::stream`).
    let screen_stream = json!({
        "open": define::<screens::stream::Open>(&mut generator, &mut inlined),
        "opened": define::<screens::stream::Opened>(&mut generator, &mut inlined),
        "message": define::<screens::stream::Message>(&mut generator, &mut inlined),
        "clientMessage": define::<screens::stream::ClientMessage>(&mut generator, &mut inlined),
    });
    let mut definitions = generator.take_definitions(true);
    definitions.extend(inlined);
    // Two types with one name come out as `Name` and `Name2`, by the order they were met, and a
    // client's types would follow that order. The Host's own types and ACP's must not share one.
    for name in definitions.keys() {
        let base = name.trim_end_matches(|c: char| c.is_ascii_digit());
        assert!(
            base == name || !definitions.contains_key(base),
            "two types are both called {base}; rename one for the schema with #[schemars(rename)]",
        );
    }
    json!({
        "$schema": "https://json-schema.org/draft/2020-12/schema",
        "title": "HostProtocolSchema",
        "description": "The weave Host protocol (docs/specs/wve-85-host-protocol.md), generated from protocol/.",
        "type": "object",
        "x-weave-requests": requests,
        "x-weave-notifications": notifications,
        "x-weave-terminal-stream": stream,
        "x-weave-screen-stream": screen_stream,
        "x-weave-dispatcher-requests": dispatcher_requests,
        "x-weave-dispatcher-notifications": dispatcher_notifications,
        "x-weave-constants": {
            "protocol": {"version": PROTOCOL_VERSION, "oldestSupported": OLDEST_SUPPORTED_VERSION},
            "websocket": {
                "appOrigin": websocket::APP_ORIGIN,
                "maxMessage": websocket::MAX_MESSAGE,
                "closeRevoked": websocket::CLOSE_REVOKED,
                "closeBehind": websocket::CLOSE_BEHIND,
                "closeUnauthenticated": websocket::CLOSE_UNAUTHENTICATED,
            },
            "dispatcher": {
                "protocol": dispatcher::DISPATCHER_PROTOCOL,
                "subprotocol": dispatcher::DISPATCHER_SUBPROTOCOL,
                "hostSubprotocol": dispatcher::DISPATCHER_HOST_SUBPROTOCOL,
                "carrySubprotocol": dispatcher::DISPATCHER_CARRY_SUBPROTOCOL,
                "authMessage": dispatcher::dispatcher_auth_message("{dispatcherId}", "{deviceId}", "{nonce}"),
                "features": {
                    "projects": dispatcher::PROJECTS_FEATURE,
                    "durablePlacement": dispatcher::DURABLE_PLACEMENT,
                    "threadRuntimeV1": threads::RUNTIME_V1,
                    "projectsClone": dispatcher::PROJECTS_CLONE_FEATURE,
                    "bots": dispatcher::BOTS_FEATURE,
                    "botsHome": dispatcher::BOTS_HOME_FEATURE,
                    "botsWatch": dispatcher::BOTS_WATCH_FEATURE,
                    "botsAvatar": dispatcher::BOTS_AVATAR_FEATURE,
                    "botsRead": dispatcher::BOTS_READ_FEATURE,
                    "push": dispatcher::PUSH_FEATURE,
                    "waitForPerson": policy::WAIT_FEATURE,
                    "inbox": dispatcher::INBOX_FEATURE,
                    "webhooks": ingress::FEATURE,
                    "webhookEdge": ingress::EDGE_FEATURE,
                    "notifications": dispatcher::NOTIFICATIONS_FEATURE,
                    "credentials": dispatcher::CREDENTIALS_FEATURE,
                    "dotfiles": dispatcher::DOTFILES_FEATURE,
                    "carryScreens": dispatcher::CARRY_SCREENS_FEATURE,
                },
                "defaultPauseAfter": dispatcher::DEFAULT_PAUSE_AFTER,
            },
            "terminalStream": {
                "subprotocol": terminals::stream::SUBPROTOCOL,
                "ticketLifetimeMs": terminals::stream::TICKET_LIFETIME_MS,
                "restore": terminals::stream::RESTORE,
                "output": terminals::stream::OUTPUT,
                "input": terminals::stream::INPUT,
                "closeTicket": terminals::stream::CLOSE_TICKET,
                "closeExited": terminals::stream::CLOSE_EXITED,
            },
            "screenStream": {
                "subprotocol": screens::stream::SUBPROTOCOL,
                "ticketLifetimeMs": screens::stream::TICKET_LIFETIME_MS,
                "frame": screens::stream::FRAME,
                "keyframe": screens::stream::KEYFRAME,
                "frameHeader": screens::stream::FRAME_HEADER,
                "closeTicket": screens::stream::CLOSE_TICKET,
                "closeClosed": screens::stream::CLOSE_CLOSED,
                "closeFailed": screens::stream::CLOSE_FAILED,
            },
            "screens": {"blockType": screens::BLOCK_TYPE, "appBlockType": screens::APP_BLOCK_TYPE},
            "errors": {
                "unauthenticated": errors::UNAUTHENTICATED,
                "incompatibleProtocol": errors::INCOMPATIBLE_PROTOCOL,
                "unknownAgent": errors::UNKNOWN_AGENT,
                "unknownThread": errors::UNKNOWN_THREAD,
                "threadNotOpen": errors::THREAD_NOT_OPEN,
                "turnRunning": errors::TURN_RUNNING,
                "alreadyResolved": errors::ALREADY_RESOLVED,
                "wrongAgent": errors::WRONG_AGENT,
                "requiresTerminal": errors::REQUIRES_TERMINAL,
                "forbidden": errors::FORBIDDEN,
                "notTarget": errors::NOT_TARGET,
                "remoteUnavailable": errors::REMOTE_UNAVAILABLE,
                "worktreeBusy": errors::WORKTREE_BUSY,
                "notARepository": errors::NOT_A_REPOSITORY,
                "gitFailed": errors::GIT_FAILED,
                "uncommittedChanges": errors::UNCOMMITTED_CHANGES,
                "keyReused": errors::KEY_REUSED,
                "hostStopping": errors::HOST_STOPPING,
                "unknownTerminal": errors::UNKNOWN_TERMINAL,
                "terminalUnavailable": errors::TERMINAL_UNAVAILABLE,
                "unknownTurn": errors::UNKNOWN_TURN,
                "hostUnavailable": errors::HOST_UNAVAILABLE,
                "interrupted": errors::INTERRUPTED,
                "noSession": errors::NO_SESSION,
                "revisionConflict": errors::REVISION_CONFLICT,
                "sessionBusy": errors::SESSION_BUSY,
                "credentialsLocked": errors::CREDENTIALS_LOCKED,
                "agentDidNotStart": errors::AGENT_DID_NOT_START,
                "screenPermission": errors::SCREEN_PERMISSION,
                "screensUnavailable": errors::SCREENS_UNAVAILABLE,
                "unknownWindow": errors::UNKNOWN_WINDOW,
            },
            "features": {
                "steer": turns::STEER_FEATURE,
                "agentUpdates": agents::UPDATES_FEATURE,
                "clientTools": tools::CLIENT_TOOLS_FEATURE,
                "watchPending": pending::WATCH_PENDING_FEATURE,
                "waitForPerson": policy::WAIT_FEATURE,
                "watch": threads::WATCH_FEATURE,
                "listFiles": files::LIST_FEATURE,
                "previewFile": files::PREVIEW_FEATURE,
                "readVisual": visuals::FEATURE,
                "rename": threads::RENAME_FEATURE,
                "worktrees": worktrees::FEATURE,
                "worktreeReview": review::FEATURE,
                "worktreeBases": worktrees::WORKTREE_BASES_FEATURE,
                "reposInit": worktrees::REPOS_INIT_FEATURE,
                "reposClone": worktrees::REPOS_CLONE_FEATURE,
                "credentials": credentials::FEATURE,
                "dotfiles": dotfiles::FEATURE,
                "queue": queue::FEATURE,
                "getThread": threads::GET_FEATURE,
                "requestKeys": turns::REQUEST_KEYS_FEATURE,
                "drain": host::DRAIN_FEATURE,
                "terminals": terminals::FEATURE,
                "screens": screens::FEATURE,
                "screensDisplay": screens::DISPLAY_FEATURE,
                "screensDesktop": screens::DESKTOP_FEATURE,
                "screensAppWindows": screens::APP_WINDOWS_FEATURE,
                "screensSurfaces": screens::SURFACES_FEATURE,
                "screensInput": screens::INPUT_FEATURE,
                "turnIds": turns::TURN_IDS_FEATURE,
                "threadRuntimeV1": threads::RUNTIME_V1,
                "otherHosts": threads::OTHER_HOSTS_FEATURE,
                "mcpServers": mcp::FEATURE,
                "sessionsEnd": sessions::END_FEATURE,
                "sessionsAdd": sessions::ADD_FEATURE,
                "carry": dispatcher::CARRY_FEATURE,
                "sessions": sessions::FEATURE,
            },
            "files": {
                "maxEntries": files::MAX_ENTRIES,
                "maxPreviewBytes": files::MAX_PREVIEW_BYTES,
                "previewChunkBytes": files::PREVIEW_CHUNK_BYTES,
            },
            "threads": {"maxTitle": threads::MAX_TITLE},
            "sessions": {"maxLayout": sessions::MAX_LAYOUT, "layoutVersion": sessions::layout::VERSION},
            "requestKeys": {"maxKey": turns::MAX_KEY},
            "clientTools": {"clipboardWrite": tools::CLIPBOARD_WRITE},
            "hostTools": {
                "renameThread": tools::RENAME_THREAD,
                "listThreads": tools::LIST_THREADS,
                "readThread": tools::READ_THREAD,
                "startThread": tools::START_THREAD,
                "promptThread": tools::PROMPT_THREAD,
                "steerThread": tools::STEER_THREAD,
                "cancelThreadTurn": tools::CANCEL_THREAD_TURN,
                "listAgents": tools::LIST_AGENTS,
                "listHosts": tools::LIST_HOSTS,
                "listTerminals": tools::LIST_TERMINALS,
                "readTerminal": tools::READ_TERMINAL,
                "writeTerminal": tools::WRITE_TERMINAL,
                "nvimOpen": tools::NVIM_OPEN,
                "nvimState": tools::NVIM_STATE,
            },
        },
        "$defs": definitions,
    })
}

#[test]
fn host_protocol() {
    insta::assert_json_snapshot!("host_protocol", schema());
}
