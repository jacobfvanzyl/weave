//! Golden fixtures: every message type on the wire, as a snapshot. A change here changes what
//! clients and Hosts say to each other; see "Versioning" in the spec before accepting one.

#![allow(clippy::expect_used)]

use std::path::PathBuf;

use pretty_assertions::assert_eq;
use serde::Serialize;
use serde::de::DeserializeOwned;
use serde_json::Value;
use serde_json::json;
use weave_host_protocol::PROTOCOL_VERSION;
use weave_host_protocol::VersionRange;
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
use weave_host_protocol::dispatcher::AddProjectRequest;
use weave_host_protocol::dispatcher::AddScheduleRequest;
use weave_host_protocol::dispatcher::CARRY_FEATURE;
use weave_host_protocol::dispatcher::CarriedStream;
use weave_host_protocol::dispatcher::CarryRequest;
use weave_host_protocol::dispatcher::ContentBlock;
use weave_host_protocol::dispatcher::DispatcherAddress;
use weave_host_protocol::dispatcher::DispatcherHello;
use weave_host_protocol::dispatcher::GetProjectRequest;
use weave_host_protocol::dispatcher::HostCarried;
use weave_host_protocol::dispatcher::HostCarryRequest;
use weave_host_protocol::dispatcher::HostUnavailable;
use weave_host_protocol::dispatcher::JoinDispatcherRequest;
use weave_host_protocol::dispatcher::JoinDispatcherResponse;
use weave_host_protocol::dispatcher::JoinedDispatcher;
use weave_host_protocol::dispatcher::LeaveDispatcherRequest;
use weave_host_protocol::dispatcher::ListProjectsRequest;
use weave_host_protocol::dispatcher::ListProjectsResponse;
use weave_host_protocol::dispatcher::Missed;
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
use weave_host_protocol::dispatcher::RemoveProjectRequest;
use weave_host_protocol::dispatcher::Schedule;
use weave_host_protocol::dispatcher::ScheduledRun;
use weave_host_protocol::dispatcher::UpdateProjectRequest;
use weave_host_protocol::dispatcher::carry_message;
use weave_host_protocol::dispatcher::dispatcher_host_auth_message;
use weave_host_protocol::files::FileEntry;
use weave_host_protocol::files::FileKind;
use weave_host_protocol::files::ListFilesRequest;
use weave_host_protocol::files::ListFilesResponse;
use weave_host_protocol::files::PreviewFileRequest;
use weave_host_protocol::files::PreviewFileResponse;
use weave_host_protocol::files::PreviewRead;
use weave_host_protocol::hello::Auth;
use weave_host_protocol::hello::ChallengeRequest;
use weave_host_protocol::hello::ChallengeResponse;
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
use weave_rpc::JsonRpcMessage;

/// A request or notification as sent: its method and params, after a round trip.
fn message<M: JsonRpcMessage + Serialize + DeserializeOwned>(message: &M) -> Value {
    json!({"method":message.method(),"params":round_trip(message)})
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

fn host_info() -> HostInfo {
    HostInfo {
        id: "8ZpX3kqW1m0aLr9TQv2cYw".to_owned(),
        version: "0.1.0".to_owned(),
        pid: 4242,
        started_at: 1_760_180_000_000,
        projects_root: None,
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
        })
    );
    insta::assert_json_snapshot!(
        "hello_response",
        round_trip(&HelloResponse {
            protocol: PROTOCOL_VERSION,
            client_id: "c7".to_owned(),
            host: host_info(),
            features: Vec::new(),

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

#[test]
fn schedules() {
    let thread = weave_host_protocol::threads::ThreadId::new("wt-ABCDEFGHIJKLMNOPQRSTUV");
    let prompt = "Check whether the deploy finished.";
    insta::assert_json_snapshot!(
        "native_schedule_request",
        message(&AddScheduleRequest {
            name: "review".to_owned(),
            cron: None,
            at: Some(1_760_270_400_000),
            zone: Some("Africa/Johannesburg".to_owned()),
            host: None,
            bot: None,
            agent_id: None,
            cwd: None,
            prompt: vec![text(prompt)],
            policy: None,
            mode: None,
            thread: Some(thread.clone()),
            missed: Missed::Latest,
            overlap: Overlap::Skip,
        })
    );
    insta::assert_json_snapshot!(
        "native_schedule",
        round_trip(&Schedule {
            id: "sch-4d5e6f7a8b9c0d1e2f3a".to_owned(),
            name: "review".to_owned(),
            cron: String::new(),
            at: Some(1_760_270_400_000),
            zone: "Africa/Johannesburg".to_owned(),
            host_id: String::new(),
            host_name: String::new(),
            bot_id: None,
            bot_name: None,
            wake_up: false,
            run: ScheduledRun::Native {
                thread: thread.clone(),
                prompt: prompt.to_owned(),
                bot: None
            },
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
                thread_id: Some(thread),
                turn_id: Some("q-2c4e".to_owned()),
                recorded_at: 1_760_270_400_100,
                ended_at: None,
            }),
        })
    );
}

#[test]
fn host() {
    insta::assert_json_snapshot!("empty", round_trip(&weave_host_protocol::Empty {}));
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
            threads: vec![],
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
