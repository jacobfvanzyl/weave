//! One client's connection to the machine services of a Host.

use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::Mutex;
use std::sync::atomic::Ordering;

use agent_client_protocol::Builder;
use agent_client_protocol::ConnectTo;
use agent_client_protocol::ConnectionTo;
use agent_client_protocol::Error;
use agent_client_protocol::Handled;
use agent_client_protocol::Responder;
use agent_client_protocol::UntypedMessage;
use weave_host_protocol::Empty;
use weave_host_protocol::Host;
use weave_host_protocol::HostClient;
use weave_host_protocol::VersionRange;
use weave_host_protocol::credentials::FEATURE as CREDENTIALS_FEATURE;
use weave_host_protocol::credentials::SyncCredentialsRequest;
use weave_host_protocol::devices::DeviceInfo;
use weave_host_protocol::dispatcher::CARRY_FEATURE;
use weave_host_protocol::dispatcher::CarryRequest;
use weave_host_protocol::dispatcher::JoinDispatcherRequest;
use weave_host_protocol::dispatcher::JoinDispatcherResponse;
use weave_host_protocol::dispatcher::LeaveDispatcherRequest;
use weave_host_protocol::dotfiles::ApplyDotfilesRequest;
use weave_host_protocol::dotfiles::DotfilesHostReport;
use weave_host_protocol::dotfiles::FEATURE as DOTFILES_FEATURE;
use weave_host_protocol::dotfiles::PlanDotfilesRequest;
use weave_host_protocol::dotfiles::PlanDotfilesResponse;
use weave_host_protocol::dotfiles::PutDotfilesBlobsRequest;
use weave_host_protocol::errors;
use weave_host_protocol::files::LIST_FEATURE as LIST_FILES_FEATURE;
use weave_host_protocol::files::ListFilesRequest;
use weave_host_protocol::files::ListFilesResponse;
use weave_host_protocol::hello::AcpInfo;
use weave_host_protocol::hello::Auth;
use weave_host_protocol::hello::ChallengeRequest;
use weave_host_protocol::hello::ChallengeResponse;
use weave_host_protocol::hello::ClientInfo;
use weave_host_protocol::hello::HelloRequest;
use weave_host_protocol::hello::HelloResponse;
use weave_host_protocol::hello::HostInfo;
use weave_host_protocol::host::DRAIN_FEATURE;
use weave_host_protocol::host::DrainRequest;
use weave_host_protocol::host::DrainResponse;
use weave_host_protocol::host::HostStatus;
use weave_host_protocol::host::ShutdownRequest;
use weave_host_protocol::host::StatusRequest;
use weave_host_protocol::operations::ListOperationsRequest;
use weave_host_protocol::operations::ListOperationsResponse;
use weave_host_protocol::operations::OperationRequest;
use weave_host_protocol::operations::OperationStatus;
use weave_host_protocol::screens::APP_WINDOWS_FEATURE as SCREENS_APP_WINDOWS_FEATURE;
use weave_host_protocol::screens::AttachScreenRequest;
use weave_host_protocol::screens::AttachScreenResponse;
use weave_host_protocol::screens::DESKTOP_FEATURE as SCREENS_DESKTOP_FEATURE;
use weave_host_protocol::screens::DISPLAY_FEATURE as SCREENS_DISPLAY_FEATURE;
use weave_host_protocol::screens::FEATURE as SCREENS_FEATURE;
use weave_host_protocol::screens::INPUT_FEATURE as SCREENS_INPUT_FEATURE;
use weave_host_protocol::screens::KeepWindowRequest;
use weave_host_protocol::screens::KeepWindowResponse;
use weave_host_protocol::screens::ListScreensRequest;
use weave_host_protocol::screens::SURFACES_FEATURE as SCREENS_SURFACES_FEATURE;
use weave_host_protocol::screens::ScreenPermissionsRequest;
use weave_host_protocol::screens::ScreenPermissionsResponse;
use weave_host_protocol::screens::ScreensResponse;
use weave_host_protocol::sessions::ADD_FEATURE as SESSIONS_ADD_FEATURE;
use weave_host_protocol::sessions::AddToSessionRequest;
use weave_host_protocol::sessions::END_FEATURE as SESSIONS_END_FEATURE;
use weave_host_protocol::sessions::EndSessionRequest;
use weave_host_protocol::sessions::FEATURE as SESSIONS_FEATURE;
use weave_host_protocol::sessions::GetSessionRequest;
use weave_host_protocol::sessions::ListSessionsRequest;
use weave_host_protocol::sessions::ListSessionsResponse;
use weave_host_protocol::sessions::SessionResponse;
use weave_host_protocol::sessions::SetSessionRequest;
use weave_host_protocol::sessions::UnwatchSessionsRequest;
use weave_host_protocol::sessions::WatchSessionsRequest;
use weave_host_protocol::sessions::WatchSessionsResponse;
use weave_host_protocol::terminals::AttachTerminalRequest;
use weave_host_protocol::terminals::AttachTerminalResponse;
use weave_host_protocol::terminals::CloseTerminalRequest;
use weave_host_protocol::terminals::FEATURE as TERMINALS_FEATURE;
use weave_host_protocol::terminals::FormatTerminalRequest;
use weave_host_protocol::terminals::FormatTerminalResponse;
use weave_host_protocol::terminals::ListTerminalsRequest;
use weave_host_protocol::terminals::NewTerminalRequest;
use weave_host_protocol::terminals::SetTerminalLabelRequest;
use weave_host_protocol::terminals::TerminalResponse;
use weave_host_protocol::terminals::TerminalsResponse;
use weave_host_protocol::terminals::UnwatchTerminalsRequest;
use weave_host_protocol::terminals::WatchTerminalsRequest;
use weave_host_protocol::terminals::WriteTerminalRequest;
use weave_host_protocol::websocket::CLOSE_UNAUTHENTICATED;
use weave_host_protocol::worktrees::CancelCloneRepositoryRequest;
use weave_host_protocol::worktrees::CloneRepositoryRequest;
use weave_host_protocol::worktrees::CloneRepositoryResponse;
use weave_host_protocol::worktrees::CreateWorktreeRequest;
use weave_host_protocol::worktrees::CreateWorktreeResponse;
use weave_host_protocol::worktrees::FEATURE as WORKTREES_FEATURE;
use weave_host_protocol::worktrees::InitRepositoryRequest;
use weave_host_protocol::worktrees::InitRepositoryResponse;
use weave_host_protocol::worktrees::ListWorktreeBasesRequest;
use weave_host_protocol::worktrees::ListWorktreeBasesResponse;
use weave_host_protocol::worktrees::ListWorktreesRequest;
use weave_host_protocol::worktrees::ListWorktreesResponse;
use weave_host_protocol::worktrees::REPOS_CLONE_FEATURE;
use weave_host_protocol::worktrees::REPOS_INIT_FEATURE;
use weave_host_protocol::worktrees::RESOLVED_REMOTES_FEATURE;
use weave_host_protocol::worktrees::ReleaseWorktreeRequest;
use weave_host_protocol::worktrees::ReleaseWorktreeResponse;
use weave_host_protocol::worktrees::RemoveWorktreeRequest;
use weave_host_protocol::worktrees::RemoveWorktreeResponse;
use weave_host_protocol::worktrees::WORKTREE_BASES_FEATURE;
use weave_remote::websocket::Link;

use crate::Shared;
use crate::files;
use crate::git;
use crate::nvim;
use crate::repos;
use crate::screens::Choices;
use crate::screens::PendingKeep;
use crate::screens::Screens;
use crate::storage;
use crate::storage::lock;
use crate::terminals;
use crate::terminals::Terminals;
#[derive(Clone)]
struct Hello {
    client: ClientInfo,
}

/// Where a connection comes from. A Host listens for nothing but its socket: the person's devices
/// pair with the Dispatcher and reach the Host through it (ADR 0030, WVE-197).
enum Peer {
    /// The Unix socket, whose peers are checked when they connect, or the same process.
    Local {
        /// Only the owner-checked Unix socket may accept a CLI permission prompt.
        socket: bool,
    },
    /// The connection the Host opened to the Dispatcher it joined (ADR 0030), whose hello takes
    /// only that Dispatcher's key.
    Joined(Arc<Link>),
    /// A connection the Host opened to the Dispatcher it joined to carry a device's (WVE-195),
    /// whose hello takes only `auth: dispatcher`, for the device the Dispatcher named.
    Carried { link: Arc<Link>, device: DeviceInfo },
}

struct Connection {
    id: u64,
    shared: Arc<Shared>,
    peer: Peer,
    hello: Mutex<Option<Hello>>,
    /// Who a remote client is, as its hello settled: the Dispatcher the Host joined, on the
    /// connection to it, or the device it named, on one it carries.
    device: Mutex<Option<DeviceInfo>>,
    /// Open threads this client is attached to.
    screen_choices: Mutex<Choices>,
}
pub(crate) async fn serve(
    shared: Arc<Shared>,
    transport: impl ConnectTo<Host> + 'static,
    socket: bool,
) -> Result<(), Error> {
    serve_as(shared, transport, Peer::Local { socket }, true).await
}

/// Serve a local client that runs beside the Host in its own process, as `weave daemon`'s
/// follower of threads for Rex does: it doesn't keep an idle Host running.
pub(crate) async fn serve_beside(
    shared: Arc<Shared>,
    transport: impl ConnectTo<Host> + 'static,
) -> Result<(), Error> {
    serve_as(shared, transport, Peer::Local { socket: false }, false).await
}

/// Serve the Dispatcher the Host joined over the connection the Host opened to it
/// ([`crate::dispatcher`]): it proves its key at hello.
pub(crate) async fn serve_joined(
    shared: Arc<Shared>,
    transport: impl ConnectTo<Host> + 'static,
    link: Arc<Link>,
) -> Result<(), Error> {
    serve_as(shared, transport, Peer::Joined(link), true).await
}

/// Serve a device's connection that the Dispatcher the Host joined carries
/// ([`crate::dispatcher::carry`]), the Host's end of which the Host opened itself: its hello
/// takes the Dispatcher's word that it is `device`.
pub(crate) async fn serve_carried(
    shared: Arc<Shared>,
    transport: impl ConnectTo<Host> + 'static,
    link: Arc<Link>,
    device: DeviceInfo,
) -> Result<(), Error> {
    serve_as(shared, transport, Peer::Carried { link, device }, true).await
}

/// `counted`: the client keeps an idle Host running while it's connected.
async fn serve_as(
    shared: Arc<Shared>,
    transport: impl ConnectTo<Host> + 'static,
    peer: Peer,
    counted: bool,
) -> Result<(), Error> {
    let connection = Arc::new(Connection {
        id: shared.next_client.fetch_add(1, Ordering::Relaxed),
        shared: Arc::clone(&shared),
        peer,
        hello: Mutex::new(None),
        device: Mutex::new(None),
        screen_choices: Mutex::new(Choices::default()),
    });
    if counted {
        *lock(&shared.clients) += 1;
    }
    let result = handlers(&connection, transport).await;
    if counted {
        *lock(&shared.clients) -= 1;
    }
    shared.sessions.forget(connection.id);
    if let Some(terminals) = &shared.terminals {
        terminals.forget(connection.id);
    }
    if let Some(screens) = &shared.screens {
        screens.forget();
    }
    result
}

/// Answer one request off the dispatch loop, as handlers must not wait inside it.
macro_rules! answer {
    ($connection:expr, $method:ident) => {{
        let connection = Arc::clone(&$connection);
        async move |request,
                    responder: agent_client_protocol::Responder<_>,
                    cx: ConnectionTo<HostClient>| {
            let connection = Arc::clone(&connection);
            cx.spawn(
                async move { responder.respond_with_result(connection.$method(request).await) },
            )
        }
    }};
}

async fn handlers(
    connection: &Arc<Connection>,
    transport: impl ConnectTo<Host> + 'static,
) -> Result<(), Error> {
    let on_hello = Arc::clone(connection);
    let on_challenge = Arc::clone(connection);
    let on_shutdown = Arc::clone(connection);
    let on_watch_terminals = Arc::clone(connection);
    let on_watch_sessions = Arc::clone(connection);
    let on_keep = Arc::clone(connection);
    let on_any = Arc::clone(connection);
    Builder::new(Host)
        .name("weave-host")
        // A service asks only what starting and following threads needs (ADR 0027), refused
        // here before any handler sees the rest.
        .on_receive_request(
            async move |request: UntypedMessage, responder: Responder<serde_json::Value>, _cx| {
                match on_any.refusal(&request) {
                    Some(error) => {
                        responder.respond_with_error(error)?;
                        Ok(Handled::Yes)
                    }
                    None => Ok(Handled::No {
                        message: (request, responder),
                        retry: false,
                    }),
                }
            },
            agent_client_protocol::on_receive_request!(),
        )
        .on_receive_request(
            async move |request: HelloRequest, responder, _cx| {
                responder.respond_with_result(on_hello.hello(request))
            },
            agent_client_protocol::on_receive_request!(),
        )
        .on_receive_request(
            async move |_request: ChallengeRequest, responder, _cx| {
                responder.respond_with_result(on_challenge.challenge())
            },
            agent_client_protocol::on_receive_request!(),
        )
        .on_receive_request(
            answer!(connection, status),
            agent_client_protocol::on_receive_request!(),
        )
        .on_receive_request(
            async move |_request: ShutdownRequest, responder, _cx| {
                if let Err(error) = on_shutdown.local_hello() {
                    return responder.respond_with_error(error);
                }
                responder.respond(Empty {})?;
                let _ = on_shutdown.shared.stop.send(true);
                Ok(())
            },
            agent_client_protocol::on_receive_request!(),
        )
        .on_receive_request(
            answer!(connection, drain),
            agent_client_protocol::on_receive_request!(),
        )
        .on_receive_request(
            answer!(connection, join_dispatcher),
            agent_client_protocol::on_receive_request!(),
        )
        .on_receive_request(
            answer!(connection, leave_dispatcher),
            agent_client_protocol::on_receive_request!(),
        )
        .on_receive_request(
            answer!(connection, carry),
            agent_client_protocol::on_receive_request!(),
        )
        .on_receive_request(
            answer!(connection, list_operations),
            agent_client_protocol::on_receive_request!(),
        )
        .on_receive_request(
            answer!(connection, operation),
            agent_client_protocol::on_receive_request!(),
        )
        .on_receive_request(
            answer!(connection, list_files),
            agent_client_protocol::on_receive_request!(),
        )
        .on_receive_request(
            answer!(connection, list_worktrees),
            agent_client_protocol::on_receive_request!(),
        )
        .on_receive_request(
            answer!(connection, list_worktree_bases),
            agent_client_protocol::on_receive_request!(),
        )
        .on_receive_request(
            answer!(connection, create_worktree),
            agent_client_protocol::on_receive_request!(),
        )
        .on_receive_request(
            answer!(connection, remove_worktree),
            agent_client_protocol::on_receive_request!(),
        )
        .on_receive_request(
            answer!(connection, release_worktree),
            agent_client_protocol::on_receive_request!(),
        )
        .on_receive_request(
            answer!(connection, init_repository),
            agent_client_protocol::on_receive_request!(),
        )
        .on_receive_request(
            {
                let connection = Arc::clone(connection);
                async move |request: CloneRepositoryRequest,
                            responder: Responder<CloneRepositoryResponse>,
                            cx: ConnectionTo<HostClient>| {
                    let connection = Arc::clone(&connection);
                    let client = cx.clone();
                    cx.spawn(async move {
                        let answer = connection.clone_repository(request, client).await;
                        responder.respond_with_result(answer)
                    })
                }
            },
            agent_client_protocol::on_receive_request!(),
        )
        .on_receive_request(
            answer!(connection, cancel_clone_repository),
            agent_client_protocol::on_receive_request!(),
        )
        .on_receive_request(
            answer!(connection, sync_credentials),
            agent_client_protocol::on_receive_request!(),
        )
        .on_receive_request(
            answer!(connection, plan_dotfiles),
            agent_client_protocol::on_receive_request!(),
        )
        .on_receive_request(
            answer!(connection, put_dotfiles_blobs),
            agent_client_protocol::on_receive_request!(),
        )
        .on_receive_request(
            answer!(connection, apply_dotfiles),
            agent_client_protocol::on_receive_request!(),
        )
        .on_receive_request(
            answer!(connection, list_terminals),
            agent_client_protocol::on_receive_request!(),
        )
        .on_receive_request(
            async move |request: WatchTerminalsRequest, responder, cx: ConnectionTo<HostClient>| {
                let connection = Arc::clone(&on_watch_terminals);
                let client = cx.clone();
                cx.spawn(async move {
                    let watched = connection.watch_terminals(request).await;
                    match watched {
                        Ok((terminals, scope)) => {
                            terminals.watch(connection.id, client, &scope, |list| {
                                responder.respond(TerminalsResponse {
                                    scope: scope.clone(),
                                    terminals: list,
                                })
                            })
                        }
                        Err(error) => responder.respond_with_error(error),
                    }
                })
            },
            agent_client_protocol::on_receive_request!(),
        )
        .on_receive_request(
            answer!(connection, unwatch_terminals),
            agent_client_protocol::on_receive_request!(),
        )
        .on_receive_request(
            answer!(connection, list_sessions),
            agent_client_protocol::on_receive_request!(),
        )
        .on_receive_request(
            answer!(connection, get_session),
            agent_client_protocol::on_receive_request!(),
        )
        .on_receive_request(
            answer!(connection, set_session),
            agent_client_protocol::on_receive_request!(),
        )
        .on_receive_request(
            answer!(connection, end_session),
            agent_client_protocol::on_receive_request!(),
        )
        .on_receive_request(
            answer!(connection, add_to_session),
            agent_client_protocol::on_receive_request!(),
        )
        .on_receive_request(
            async move |request: WatchSessionsRequest, responder, cx: ConnectionTo<HostClient>| {
                let connection = Arc::clone(&on_watch_sessions);
                let client = cx.clone();
                cx.spawn(async move {
                    let directory = match connection.watched_session(request).await {
                        Ok(directory) => directory,
                        Err(error) => return responder.respond_with_error(error),
                    };
                    let shared = &connection.shared;
                    shared.sessions.watch(
                        connection.id,
                        client,
                        directory.as_deref(),
                        &|directory, threads, terminals| {
                            shared.session_contents(directory, threads, terminals)
                        },
                        |sessions| {
                            responder.respond(WatchSessionsResponse {
                                directory: directory.clone(),
                                sessions,
                            })
                        },
                    )
                })
            },
            agent_client_protocol::on_receive_request!(),
        )
        .on_receive_request(
            answer!(connection, unwatch_sessions),
            agent_client_protocol::on_receive_request!(),
        )
        .on_receive_request(
            answer!(connection, new_terminal),
            agent_client_protocol::on_receive_request!(),
        )
        .on_receive_request(
            answer!(connection, close_terminal),
            agent_client_protocol::on_receive_request!(),
        )
        .on_receive_request(
            answer!(connection, set_terminal_label),
            agent_client_protocol::on_receive_request!(),
        )
        .on_receive_request(
            answer!(connection, write_terminal),
            agent_client_protocol::on_receive_request!(),
        )
        .on_receive_request(
            answer!(connection, format_terminal),
            agent_client_protocol::on_receive_request!(),
        )
        .on_receive_request(
            answer!(connection, attach_terminal),
            agent_client_protocol::on_receive_request!(),
        )
        .on_receive_request(
            answer!(connection, list_screens),
            agent_client_protocol::on_receive_request!(),
        )
        .on_receive_request(
            answer!(connection, screen_permissions),
            agent_client_protocol::on_receive_request!(),
        )
        .on_receive_request(
            async move |request: KeepWindowRequest,
                        responder: Responder<KeepWindowResponse>,
                        cx: ConnectionTo<HostClient>| {
                let connection = Arc::clone(&on_keep);
                let cancellation = responder.cancellation();
                cx.spawn(async move {
                    let result = tokio::select! {
                        biased;
                        _ = cancellation.cancelled() => Err(Error::request_cancelled()),
                        result = connection.keep_window(request) => result,
                    };
                    match result {
                        Ok(keep) => keep.finish(
                            &connection.shared.sessions,
                            &connection.screen_choices,
                            responder,
                        ),
                        Err(error) => responder.respond_with_error(error),
                    }
                })
            },
            agent_client_protocol::on_receive_request!(),
        )
        .on_receive_request(
            answer!(connection, attach_screen),
            agent_client_protocol::on_receive_request!(),
        )
        .connect_to(transport)
        .await
}
const FOR_SERVICES: &[&str] = &[
    "operations/list",
    "operations/request",
    "host/hello",
    "host/challenge",
    "host/status",
    "dispatcher/carry",
    "repos/init",
    "repos/clone",
    "repos/cloneCancel",
    "credentials/sync",
    "dotfiles/plan",
    "dotfiles/put",
    "dotfiles/apply",
];
fn not_allowed(request: &UntypedMessage, methods: &[&str]) -> Option<String> {
    let method = request.method.as_str();
    (!methods.contains(&method)).then(|| method.to_owned())
}
pub(crate) fn home() -> PathBuf {
    std::env::var_os("HOME")
        .filter(|home| !home.is_empty())
        .map_or_else(|| PathBuf::from("/"), PathBuf::from)
}

impl Connection {
    /// This connection's `clientId`.
    fn client_id(&self) -> String {
        format!("c{}", self.id)
    }

    fn hello_info(&self) -> Result<Hello, Error> {
        lock(&self.hello)
            .clone()
            .ok_or_else(|| errors::unauthenticated("say host/hello first"))
    }

    /// `host/status`. A local client asking while the Host couldn't remove the Serve entry it
    /// made for remote clients before has it look again first (WVE-197).
    async fn status(&self, _request: StatusRequest) -> Result<HostStatus, Error> {
        self.hello_info()?;
        if matches!(self.peer, Peer::Local { .. }) {
            self.shared.serve_entry.recheck(&self.shared.devices).await;
        }
        Ok(self.shared.status())
    }

    async fn drain(&self, _: DrainRequest) -> Result<DrainResponse, Error> {
        self.local_hello()?;
        Ok(DrainResponse { running: 0 })
    }
    /// `dispatcher/join`: join the Dispatcher with the code it gave (ADR 0030).
    async fn join_dispatcher(
        &self,
        request: JoinDispatcherRequest,
    ) -> Result<JoinDispatcherResponse, Error> {
        self.local_hello()?;
        crate::dispatcher::join(&self.shared, request)
            .await
            .map(|dispatcher| JoinDispatcherResponse { dispatcher })
    }

    /// `dispatcher/leave`: forget the Dispatcher the Host joined.
    async fn leave_dispatcher(&self, _request: LeaveDispatcherRequest) -> Result<Empty, Error> {
        self.local_hello()?;
        crate::dispatcher::leave(&self.shared).map(|()| Empty {})
    }

    /// `dispatcher/carry`: open a connection to the Dispatcher for a device's, which only the
    /// Dispatcher the Host joined may ask, over the connection the Host opened to it.
    async fn carry(&self, request: CarryRequest) -> Result<Empty, Error> {
        self.hello_info()?;
        if !matches!(self.peer, Peer::Joined(_)) {
            return Err(Error::new(
                errors::FORBIDDEN,
                "only the Dispatcher this Host joined carries devices' connections to it",
            ));
        }
        crate::dispatcher::carry(&self.shared, request)
            .await
            .map(|()| Empty {})
    }

    /// The client's hello, if it's local: remote clients may not administer the Host.
    fn local_hello(&self) -> Result<Hello, Error> {
        let hello = self.hello_info()?;
        match self.peer {
            Peer::Local { .. } => Ok(hello),
            Peer::Joined(_) | Peer::Carried { .. } => Err(errors::forbidden()),
        }
    }

    /// The error `request` gets when this client may not ask it: a service may ask only its
    /// own methods.
    fn refusal(&self, request: &UntypedMessage) -> Option<Error> {
        let device = lock(&self.device);
        let device = device.as_ref()?;
        if device.service {
            not_allowed(request, FOR_SERVICES).map(|asked| errors::not_for_services(&asked))
        } else {
            None
        }
    }

    fn hello(&self, request: HelloRequest) -> Result<HelloResponse, Error> {
        let supported = VersionRange::supported();
        let protocol = request
            .protocol
            .highest_common(supported)
            .ok_or_else(|| errors::incompatible_protocol(supported))?;
        let device = self.identify(request.auth)?;
        // The Dispatcher, or a device of the Dispatcher's, which the Dispatcher revokes: the Host
        // keeps no record of it, and its connection closes when the Dispatcher closes the
        // device's end.
        if let (Some(device), Peer::Joined(link) | Peer::Carried { link, .. }) =
            (&device, &self.peer)
        {
            link.proved();
            *lock(&self.device) = Some(device.clone());
        }
        *lock(&self.hello) = Some(Hello {
            client: request.client,
        });
        let status = self.shared.status();
        Ok(HelloResponse {
            protocol,
            client_id: self.client_id(),
            host: HostInfo {
                id: self.shared.devices.host_id(),
                version: status.version,
                pid: status.pid,
                started_at: status.started_at,
                projects_root: self.shared.projects_root(),
            },
            features: vec![
                LIST_FILES_FEATURE.to_owned(),
                WORKTREES_FEATURE.to_owned(),
                WORKTREE_BASES_FEATURE.to_owned(),
                REPOS_INIT_FEATURE.to_owned(),
                REPOS_CLONE_FEATURE.to_owned(),
                CREDENTIALS_FEATURE.to_owned(),
                DOTFILES_FEATURE.to_owned(),
                RESOLVED_REMOTES_FEATURE.to_owned(),
                DRAIN_FEATURE.to_owned(),
                weave_host_protocol::operations::FEATURE.to_owned(),
                CARRY_FEATURE.to_owned(),
                SESSIONS_FEATURE.to_owned(),
                SESSIONS_END_FEATURE.to_owned(),
                SESSIONS_ADD_FEATURE.to_owned(),
            ]
            .into_iter()
            .chain(
                self.shared
                    .terminals
                    .is_some()
                    .then(|| TERMINALS_FEATURE.to_owned()),
            )
            .chain(
                self.shared
                    .screens
                    .iter()
                    .flat_map(|_| {
                        [
                            SCREENS_FEATURE,
                            SCREENS_DISPLAY_FEATURE,
                            SCREENS_DESKTOP_FEATURE,
                            SCREENS_APP_WINDOWS_FEATURE,
                            SCREENS_INPUT_FEATURE,
                        ]
                        .into_iter()
                        .chain(
                            matches!(self.peer, Peer::Local { .. })
                                .then_some(SCREENS_SURFACES_FEATURE),
                        )
                    })
                    .map(str::to_owned),
            )
            .collect(),
            acp: AcpInfo {
                protocol_version: 0,
                unstable: vec![],
            },
            device,
        })
    }

    /// Who the connection is, by where it comes from and what it says: nobody in particular
    /// for a local client; the Dispatcher the Host joined, proving its key, on the connection the
    /// Host opened to it; and the device the Dispatcher named, on one it carries. A Host pairs
    /// with nothing (WVE-197): devices pair with the Dispatcher and reach the Host through it, so
    /// it refuses `pair` everywhere, and `token`, which stays reserved. A connection to the
    /// Dispatcher that proves nothing is closed after the error.
    fn identify(&self, auth: Auth) -> Result<Option<DeviceInfo>, Error> {
        match &self.peer {
            Peer::Local { .. } => match auth {
                Auth::Local => Ok(None),
                Auth::Token { .. } => Err(errors::unauthenticated("tokens aren't accepted")),
                Auth::Device { .. } | Auth::Pair { .. } => Err(errors::unauthenticated(
                    "devices pair with the Dispatcher and reach this Host through it",
                )),
                Auth::Dispatcher => Err(errors::unauthenticated(
                    "only a connection the Host opened for the Dispatcher takes its word for a \
                     device",
                )),
                Auth::Host { .. } => Err(errors::unauthenticated(
                    "a Host's key proves its computer only to the Dispatcher it joined",
                )),
            },
            Peer::Joined(link) => {
                let dispatcher = match auth {
                    Auth::Device {
                        device_id,
                        signature,
                    } => link.take_challenge().and_then(|nonce| {
                        self.shared.devices.verify(&device_id, &nonce, &signature)
                    }),
                    Auth::Local
                    | Auth::Token { .. }
                    | Auth::Pair { .. }
                    | Auth::Dispatcher
                    | Auth::Host { .. } => None,
                };
                if dispatcher.is_none() {
                    tracing::info!(
                        "refused a hello on the connection to the Dispatcher that didn't prove its key"
                    );
                    link.close_after_next(CLOSE_UNAUTHENTICATED);
                    return Err(errors::unauthenticated(
                        "this device couldn't be authenticated",
                    ));
                }
                Ok(dispatcher)
            }
            Peer::Carried { link, device } => {
                if matches!(auth, Auth::Dispatcher) {
                    return Ok(Some(device.clone()));
                }
                tracing::info!("refused a carried connection's hello that wasn't the Dispatcher's");
                link.close_after_next(CLOSE_UNAUTHENTICATED);
                Err(errors::unauthenticated(
                    "a connection the Dispatcher carries says auth: dispatcher, for the device it \
                     named",
                ))
            }
        }
    }

    /// `host/challenge`, for the Dispatcher the Host joined to sign at hello, on the connection
    /// the Host opened to it.
    fn challenge(&self) -> Result<ChallengeResponse, Error> {
        let link = match &self.peer {
            Peer::Joined(link) => link,
            Peer::Carried { .. } => {
                return Err(errors::unauthenticated(
                    "a carried connection signs nothing: it says auth: dispatcher",
                ));
            }
            Peer::Local { .. } => {
                return Err(errors::unauthenticated(
                    "challenges are for the Dispatcher this Host joined",
                ));
            }
        };
        let (nonce, expires_at) = link.challenge();
        Ok(ChallengeResponse {
            host_id: self.shared.devices.host_id(),
            nonce,
            expires_at,
        })
    }

    fn joined_service(&self) -> Result<DeviceInfo, Error> {
        self.hello_info()?;
        if !matches!(self.peer, Peer::Joined(_)) {
            return Err(Error::new(
                errors::FORBIDDEN,
                "only the joined Dispatcher may ask",
            ));
        }
        lock(&self.device)
            .clone()
            .filter(|d| d.service)
            .ok_or_else(|| Error::new(errors::FORBIDDEN, "only the joined Dispatcher may ask"))
    }

    async fn list_operations(
        &self,
        _: ListOperationsRequest,
    ) -> Result<ListOperationsResponse, Error> {
        self.joined_service()?;
        Ok(ListOperationsResponse {
            operations: crate::operations::names(&self.shared)?,
        })
    }

    async fn operation(&self, request: OperationRequest) -> Result<OperationStatus, Error> {
        let service = self.joined_service()?;
        let shared = Arc::clone(&self.shared);
        tokio::task::spawn_blocking(move || {
            shared.operations.request(&shared, &service.id, request)
        })
        .await
        .map_err(|_| Error::internal_error())?
    }

    async fn list_files(&self, request: ListFilesRequest) -> Result<ListFilesResponse, Error> {
        self.hello_info()?;
        let home = self.shared.home();
        tokio::task::spawn_blocking(move || files::list(&request, &home))
            .await
            .map_err(|error| Error::internal_error().data(error.to_string()))?
    }

    async fn list_worktrees(
        &self,
        request: ListWorktreesRequest,
    ) -> Result<ListWorktreesResponse, Error> {
        self.hello_info()?;
        let git = &self.shared.git;
        let repository = git.repository(&request.repo).await?;
        let default = git.default_branch(&repository).await;
        let worktrees = git.worktrees(&repository, default.as_ref()).await;
        Ok(ListWorktreesResponse {
            repo: repository.primary,
            remote: repository.remote,
            default_branch: default.map(|default| default.name),
            worktrees,
        })
    }

    /// `worktrees/bases`: branches known locally, including remote-tracking refs.
    async fn list_worktree_bases(
        &self,
        request: ListWorktreeBasesRequest,
    ) -> Result<ListWorktreeBasesResponse, Error> {
        self.hello_info()?;
        self.shared.git.bases(&request).await
    }

    /// `worktrees/create`: a new worktree beside the repository.
    async fn create_worktree(
        &self,
        request: CreateWorktreeRequest,
    ) -> Result<CreateWorktreeResponse, Error> {
        self.hello_info()?;
        let git = &self.shared.git;
        let repository = git.repository(&request.repo).await?;
        git.create(&repository, &request, || git_environment(&self.shared))
            .await
    }

    /// `worktrees/remove`: refused while a thread in it is busy, or when it has changes
    /// unless forced; otherwise its threads close and it goes, with its branch when merged.
    async fn remove_worktree(
        &self,
        request: RemoveWorktreeRequest,
    ) -> Result<RemoveWorktreeResponse, Error> {
        self.hello_info()?;
        let git = &self.shared.git;
        let path = git::canonical(&request.path);
        let repository = git.repository(&path).await?;
        let Some(index) = repository
            .entries
            .iter()
            .position(|entry| entry.path == path)
        else {
            return Err(Error::invalid_params().data(format!(
                "{} isn't the top directory of one of the repository's worktrees",
                path.display()
            )));
        };
        if index == 0 {
            return Err(Error::invalid_params().data(format!(
                "{} is the repository's primary worktree, which can't be removed",
                path.display()
            )));
        }
        if !request.force && git.has_changes(&path).await? {
            return Err(errors::uncommitted_changes(&path));
        }
        let closed = self.shared.release(&path).await?;
        git.remove(&repository, &path, request.force).await?;
        self.shared.sessions.end_inside(&path);
        let branch = repository.entries[index].branch.clone();
        let branch_deleted = match &branch {
            Some(branch) => {
                git.delete_branch(&repository, branch, request.delete_branch)
                    .await
            }
            None => false,
        };
        Ok(RemoveWorktreeResponse {
            closed,
            branch,
            branch_deleted,
        })
    }

    /// `worktrees/release`, which `weave worktrees pre-remove` asks for.
    async fn release_worktree(
        &self,
        request: ReleaseWorktreeRequest,
    ) -> Result<ReleaseWorktreeResponse, Error> {
        self.hello_info()?;
        let path = git::canonical(&request.path);
        let closed = self.shared.release(&path).await?;
        // Whatever asked is about to remove it.
        self.shared.sessions.end_inside(&path);
        Ok(ReleaseWorktreeResponse { closed })
    }

    /// `credentials/sync`: hold the credentials the Dispatcher gives, in place of those held
    /// (ADR 0036), which only the Dispatcher the Host joined may ask, over the connection the
    /// Host opened to it.
    async fn sync_credentials(&self, request: SyncCredentialsRequest) -> Result<Empty, Error> {
        self.hello_info()?;
        if !matches!(self.peer, Peer::Joined(_)) {
            return Err(Error::new(
                errors::FORBIDDEN,
                "only the Dispatcher this Host joined gives it credentials",
            ));
        }
        self.shared
            .credentials
            .sync(request.credentials)
            .map(|()| Empty {})
    }

    /// `dotfiles/plan`: plan a dotfiles sync from the Dispatcher this Host joined (ADR 0037).
    async fn plan_dotfiles(
        &self,
        request: PlanDotfilesRequest,
    ) -> Result<PlanDotfilesResponse, Error> {
        self.hello_info()?;
        if !matches!(self.peer, Peer::Joined(_)) {
            return Err(Error::new(
                errors::FORBIDDEN,
                "only the Dispatcher this Host joined syncs its dotfiles",
            ));
        }
        self.shared.dotfiles.plan(&self.shared.git, request).await
    }

    /// `dotfiles/put`: receive missing dotfiles blob chunks from the Dispatcher this Host joined.
    async fn put_dotfiles_blobs(&self, request: PutDotfilesBlobsRequest) -> Result<Empty, Error> {
        self.hello_info()?;
        if !matches!(self.peer, Peer::Joined(_)) {
            return Err(Error::new(
                errors::FORBIDDEN,
                "only the Dispatcher this Host joined syncs its dotfiles",
            ));
        }
        self.shared.dotfiles.put(request).await.map(|()| Empty {})
    }

    /// `dotfiles/apply`: apply a staged dotfiles plan from the Dispatcher this Host joined.
    async fn apply_dotfiles(
        &self,
        request: ApplyDotfilesRequest,
    ) -> Result<DotfilesHostReport, Error> {
        self.hello_info()?;
        if !matches!(self.peer, Peer::Joined(_)) {
            return Err(Error::new(
                errors::FORBIDDEN,
                "only the Dispatcher this Host joined syncs its dotfiles",
            ));
        }
        self.shared.dotfiles.apply(request).await
    }

    /// `repos/init`: a repository of its own, with the client's first files committed there.
    async fn init_repository(
        &self,
        request: InitRepositoryRequest,
    ) -> Result<InitRepositoryResponse, Error> {
        self.hello_info()?;
        repos::init(&self.shared, request).await
    }

    /// `repos/clone`: clone a git repository onto this Host, forwarding progress to `client`.
    async fn clone_repository(
        &self,
        request: CloneRepositoryRequest,
        client: ConnectionTo<HostClient>,
    ) -> Result<CloneRepositoryResponse, Error> {
        self.hello_info()?;
        if request.credential.is_some()
            && !matches!(self.peer, Peer::Joined(_) | Peer::Local { .. })
        {
            return Err(Error::new(
                errors::FORBIDDEN,
                "only the Dispatcher this Host joined or a local client may supply clone credentials",
            ));
        }
        let cancelled = tokio_util::sync::CancellationToken::new();
        let watch_cancel = cancelled.clone();
        let watch_client = client.clone();
        let watcher = tokio::spawn(async move {
            watch_client.incoming_closed().await;
            watch_cancel.cancel();
        });
        let result = repos::clone(&self.shared, request, cancelled, move |progress| {
            let _ = client.send_notification(progress);
        })
        .await;
        watcher.abort();
        result
    }

    /// `repos/cloneCancel`: cancel an in-flight `repos/clone` on this Host.
    async fn cancel_clone_repository(
        &self,
        request: CancelCloneRepositoryRequest,
    ) -> Result<Empty, Error> {
        self.hello_info()?;
        self.shared.clones.cancel(&request.clone_id);
        Ok(Empty {})
    }

    /// `sessions/list`: every Session, as the Host reads where each is again, but those whose
    /// directory is gone, which end.
    async fn list_sessions(
        &self,
        _request: ListSessionsRequest,
    ) -> Result<ListSessionsResponse, Error> {
        self.hello_info()?;
        let shared = &self.shared;
        shared.sessions.end_gone();
        for directory in shared.sessions.directories() {
            let git = shared.git.locate(&directory).await;
            shared.sessions.located(&directory, git);
        }
        Ok(ListSessionsResponse {
            sessions: shared.sessions.list(&|directory, threads, terminals| {
                shared.session_contents(directory, threads, terminals)
            }),
        })
    }

    /// `sessions/get`: the Session the directory is in, with its layout.
    async fn get_session(&self, request: GetSessionRequest) -> Result<SessionResponse, Error> {
        self.hello_info()?;
        let shared = &self.shared;
        let (directory, git) = shared.session_scope(&request.directory).await?;
        shared.sessions.located(&directory, git);
        let session = shared
            .sessions
            .get(&directory, &|directory, threads, terminals| {
                shared.session_contents(directory, threads, terminals)
            })
            .ok_or_else(|| errors::no_session(&directory))?;
        Ok(SessionResponse { session })
    }

    /// `sessions/set`: a new layout for the Session the directory is in; the newest write wins.
    async fn set_session(&self, request: SetSessionRequest) -> Result<SessionResponse, Error> {
        self.hello_info()?;
        let shared = &self.shared;
        let (directory, git) = shared.session_scope(&request.directory).await?;
        let session = shared.sessions.set(
            &directory,
            request.layout,
            request.if_revision,
            git,
            &|directory, threads, terminals| shared.session_contents(directory, threads, terminals),
        )?;
        Ok(SessionResponse { session })
    }

    /// `sessions/add`: threads and terminals in the Session's directory are the Session's from
    /// now on, which is made first if the directory has none.
    async fn add_to_session(&self, request: AddToSessionRequest) -> Result<SessionResponse, Error> {
        self.hello_info()?;
        let shared = &self.shared;
        let (directory, git) = shared.session_scope(&request.directory).await?;
        shared
            .in_directory(&directory, &request.threads, &request.terminals)
            .await?;
        let session = shared.sessions.add(
            &directory,
            &request.threads,
            &request.terminals,
            git,
            &|directory, threads, terminals| shared.session_contents(directory, threads, terminals),
        );
        Ok(SessionResponse { session })
    }

    /// `sessions/end`: end the Session the directory is in, for good, unless something of its
    /// is busy: its threads close, its terminals end, and it's forgotten.
    async fn end_session(&self, request: EndSessionRequest) -> Result<Empty, Error> {
        self.hello_info()?;
        let shared = &self.shared;
        // A directory that's gone is its own Session's, if it has one.
        let directory = match shared.session_scope(&request.directory).await {
            Ok((directory, _)) => directory,
            Err(_) => git::canonical(&request.directory),
        };
        if !shared.sessions.has(&directory) {
            return Err(errors::no_session(&directory));
        }
        shared.close_session(&directory).await?;
        shared.sessions.end(&directory);
        Ok(Empty {})
    }

    /// The directory `sessions/watch` watches, as the Host resolves it; none for every Session.
    async fn watched_session(
        &self,
        request: WatchSessionsRequest,
    ) -> Result<Option<PathBuf>, Error> {
        self.hello_info()?;
        match request.directory {
            Some(directory) => Ok(Some(self.shared.session_scope(&directory).await?.0)),
            None => Ok(None),
        }
    }

    async fn unwatch_sessions(&self, request: UnwatchSessionsRequest) -> Result<Empty, Error> {
        self.hello_info()?;
        self.shared
            .sessions
            .unwatch(self.id, request.directory.as_deref());
        Ok(Empty {})
    }

    /// The Host's terminals, found, for a client that said hello.
    async fn terminals(&self) -> Result<Arc<Terminals>, Error> {
        self.hello_info()?;
        host_terminals(&self.shared).await
    }

    async fn list_terminals(
        &self,
        request: ListTerminalsRequest,
    ) -> Result<TerminalsResponse, Error> {
        self.hello_info()?;
        list_terminals(&self.shared, request).await
    }

    async fn watch_terminals(
        &self,
        request: WatchTerminalsRequest,
    ) -> Result<(Arc<Terminals>, PathBuf), Error> {
        let terminals = self.terminals().await?;
        let (scope, _) = self.shared.session_scope(&request.directory).await?;
        Ok((terminals, scope))
    }

    async fn unwatch_terminals(&self, request: UnwatchTerminalsRequest) -> Result<Empty, Error> {
        self.terminals().await?.unwatch(self.id, &request.scope);
        Ok(Empty {})
    }

    async fn new_terminal(&self, request: NewTerminalRequest) -> Result<TerminalResponse, Error> {
        let terminals = self.terminals().await?;
        let (scope, _) = self.shared.session_scope(&request.directory).await?;
        let opened_from = request.opened_from.clone();
        let id = terminals::new_id();
        let start = terminals::Start {
            env: terminal_environment(&self.shared, &id),
            id,
            directory: request.directory,
            scope: scope.clone(),
            label: request.label,
            opened_from: request.opened_from,
            command: request.command.filter(|command| !command.is_empty()),
            size: request.size.unwrap_or(terminals::DEFAULT_SIZE),
        };
        let terminal = terminals.start(start).await?;
        if let Some(dir) = &self.shared.config.nvim_sockets {
            nvim::sweep(dir, &terminals.ids());
        }
        // One opened from a Session's thread is that Session's (WVE-203).
        if let Some(by) = &opened_from {
            self.shared
                .started_in_session(&scope, by, None, Some(&terminal.id));
        }
        Ok(TerminalResponse { terminal })
    }

    async fn close_terminal(&self, request: CloseTerminalRequest) -> Result<Empty, Error> {
        self.terminals().await?.close(&request.id).await?;
        Ok(Empty {})
    }

    async fn set_terminal_label(
        &self,
        request: SetTerminalLabelRequest,
    ) -> Result<TerminalResponse, Error> {
        let label = request.label.filter(|label| !label.trim().is_empty());
        let terminal = self
            .terminals()
            .await?
            .set_label(&request.id, label)
            .await?;
        Ok(TerminalResponse { terminal })
    }

    async fn write_terminal(&self, request: WriteTerminalRequest) -> Result<Empty, Error> {
        self.hello_info()?;
        write_terminal(&self.shared, request).await
    }

    async fn format_terminal(
        &self,
        request: FormatTerminalRequest,
    ) -> Result<FormatTerminalResponse, Error> {
        self.hello_info()?;
        format_terminal(&self.shared, request).await
    }

    /// A ticket for the terminal's stream, to the device this client proved, if any.
    async fn attach_terminal(
        &self,
        request: AttachTerminalRequest,
    ) -> Result<AttachTerminalResponse, Error> {
        let terminals = self.terminals().await?;
        let device = lock(&self.device).as_ref().map(|device| device.id.clone());
        let (ticket, expires_at) = terminals.ticket(&request.id, device)?;
        Ok(AttachTerminalResponse { ticket, expires_at })
    }

    /// The Host's screens, for a client that said hello.
    fn screens(&self) -> Result<Arc<Screens>, Error> {
        self.hello_info()?;
        self.shared.screens.clone().ok_or_else(|| {
            errors::screens_unavailable(if cfg!(target_os = "macos") {
                "this Host has no screens: weave-screen isn't installed beside it"
            } else {
                "this Host has no screens: only a Host on macOS captures its windows"
            })
        })
    }

    async fn list_screens(&self, _request: ListScreensRequest) -> Result<ScreensResponse, Error> {
        let windows = self.screens()?.list(&self.screen_choices).await?;
        Ok(ScreensResponse { windows })
    }

    async fn keep_window(&self, mut request: KeepWindowRequest) -> Result<PendingKeep, Error> {
        let screens = self.screens()?;
        let directory = request.directory;
        let (scope, _) = self.shared.session_scope(&directory).await?;
        request.directory = scope.clone();
        let keep = screens
            .keep(&self.shared.sessions, &self.screen_choices, request)
            .await?;
        if self.shared.session_scope(&directory).await?.0 != scope {
            return Err(errors::no_session(&scope));
        }
        Ok(keep)
    }

    async fn screen_permissions(
        &self,
        request: ScreenPermissionsRequest,
    ) -> Result<ScreenPermissionsResponse, Error> {
        let hello = self.hello_info()?;
        if request.allow_prompt
            && !(matches!(self.peer, Peer::Local { socket: true })
                && hello.client.name == "weave-cli")
        {
            return Err(errors::forbidden());
        }
        self.screens()?.permissions(request.allow_prompt).await
    }

    /// A ticket for the window's stream, to the device this client proved, if any.
    async fn attach_screen(
        &self,
        request: AttachScreenRequest,
    ) -> Result<AttachScreenResponse, Error> {
        let screens = self.screens()?;
        let device = lock(&self.device).as_ref().map(|device| device.id.clone());
        let (ticket, expires_at) = screens
            .ticket(&self.shared.sessions, request, device)
            .await?;
        Ok(AttachScreenResponse { ticket, expires_at })
    }
}
fn git_environment(shared: &Shared) -> BTreeMap<String, String> {
    let mut env = shared.config.environment.vars();
    if let (Some(socket), Some(helper)) = (
        &shared.config.git_credentials_socket,
        &shared.config.git_credential_helper,
    ) {
        let remotes = shared.credentials.git_remotes(storage::now_ms());
        crate::git_credentials::apply_environment(&mut env, socket, helper, &remotes);
    }
    env
}

/// The environment of the terminal `id`'s program: the login shell's, with the terminal's
/// id in `WEAVE_TERMINAL` and, where the Host has a place for it, the socket its Neovim may
/// listen on in `WEAVE_NVIM` (WVE-233). Made here, where the id is, so every owner's terminals
/// have them.
fn terminal_environment(shared: &Shared, id: &str) -> BTreeMap<String, String> {
    let mut env = git_environment(shared);
    env.insert(terminals::TERMINAL_VARIABLE.to_owned(), id.to_owned());
    if let Some(dir) = &shared.config.nvim_sockets {
        match (nvim::prepare(dir), nvim::socket(dir, id)) {
            (Ok(()), Some(socket)) => {
                env.insert(nvim::VARIABLE.to_owned(), socket.display().to_string());
            }
            (Ok(()), None) => {
                tracing::warn!(dir = %dir.display(), "the path of a Neovim socket there would be too long for a Unix socket");
            }
            (Err(error), _) => {
                tracing::warn!(dir = %dir.display(), %error, "couldn't make the directory for terminals' Neovim sockets");
            }
        }
    }
    env
}

/// The Host's terminals, found, for a client or a Host tool.
pub(crate) async fn host_terminals(shared: &Shared) -> Result<Arc<Terminals>, Error> {
    let terminals = shared.terminals.clone().ok_or_else(|| {
        errors::terminal_unavailable(
            "this Host has no terminals: weave-holder isn't installed beside it",
        )
    })?;
    terminals.ready().await;
    Ok(terminals)
}

/// `terminals/list`, for a client or a Host tool: the terminals of the scope the directory is
/// in, the deepest worktree it's in or the directory itself outside a repository, with
/// symlinks resolved.
pub(crate) async fn list_terminals(
    shared: &Shared,
    request: ListTerminalsRequest,
) -> Result<TerminalsResponse, Error> {
    let terminals = host_terminals(shared).await?;
    let (scope, _) = shared.session_scope(&request.directory).await?;
    Ok(TerminalsResponse {
        terminals: terminals.list(&scope),
        scope,
    })
}

/// `terminals/write`, for a client or a Host tool: the text as if typed, as it is.
pub(crate) async fn write_terminal(
    shared: &Shared,
    request: WriteTerminalRequest,
) -> Result<Empty, Error> {
    host_terminals(shared)
        .await?
        .write(&request.id, &request.text)
        .await?;
    Ok(Empty {})
}

/// `terminals/format`, for a client or a Host tool.
pub(crate) async fn format_terminal(
    shared: &Shared,
    request: FormatTerminalRequest,
) -> Result<FormatTerminalResponse, Error> {
    let content = host_terminals(shared)
        .await?
        .format(&request.id, request.format, request.history, request.trim)
        .await?;
    Ok(FormatTerminalResponse { content })
}
