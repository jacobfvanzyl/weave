//! What the `weave` CLI asks the Dispatcher: its status, the Hosts that joined it and codes
//! to join with, its schedules and their occurrences, the person's Projects and Bots, and its
//! devices; and `bots/watch`, after which a connection is told of every change to the Bots until
//! it ends or unwatches. Each connection says
//! hello first, with the API's version. On the Unix socket the CLI is the Dispatcher's own
//! user; on the WebSocket (WVE-176), which `weave-remote` serves while a device is paired or a
//! Host joined over it, every connection proves a paired device at hello, by signing its
//! `dispatcher/challenge`, or pairs with a code. A device may ask everything but `devices/*`,
//! which stay on the Dispatcher's own computer. A Host's own connection asks for a subprotocol
//! of its own, and [`crate::joins`] takes it; so does a device's connection to one of the
//! person's Hosts, which [`crate::carry`] takes, as it does one on the socket whose hello is
//! followed by `hosts/open`.

use std::sync::Arc;
use std::sync::Mutex;
use std::sync::atomic::AtomicBool;
use std::sync::atomic::Ordering;

use agent_client_protocol::Builder;
use agent_client_protocol::ByteStreams;
use agent_client_protocol::ConnectTo;
use agent_client_protocol::ConnectionTo;
use agent_client_protocol::Error;
use agent_client_protocol::Responder;
use serde::de::DeserializeOwned;
use serde_json::Value;
use serde_json::json;
use tokio::io::AsyncBufReadExt as _;
use tokio::io::AsyncReadExt as _;
use tokio::io::AsyncWriteExt as _;
use tokio::io::BufReader;
use tokio::net::TcpListener;
use tokio::net::TcpStream;
use tokio::net::UnixListener;
use tokio::net::UnixStream;
use tokio_util::compat::TokioAsyncReadCompatExt as _;
use tokio_util::compat::TokioAsyncWriteCompatExt as _;
use tokio_util::sync::CancellationToken;
use weave_host_protocol::Dispatcher;
use weave_host_protocol::DispatcherClient;
use weave_host_protocol::Empty;
use weave_host_protocol::devices::DeviceInfo;
use weave_host_protocol::devices::ListDevicesRequest;
use weave_host_protocol::devices::ListDevicesResponse;
use weave_host_protocol::devices::OfferDeviceRequest;
use weave_host_protocol::devices::OfferDeviceResponse;
use weave_host_protocol::devices::RevokeDeviceRequest;
use weave_host_protocol::dispatcher::AddBotRequest;
use weave_host_protocol::dispatcher::AddProjectRequest;
use weave_host_protocol::dispatcher::AddScheduleRequest;
use weave_host_protocol::dispatcher::BOTS_AVATAR_FEATURE;
use weave_host_protocol::dispatcher::BOTS_FEATURE;
use weave_host_protocol::dispatcher::BOTS_HOME_FEATURE;
use weave_host_protocol::dispatcher::BOTS_READ_FEATURE;
use weave_host_protocol::dispatcher::BOTS_WATCH_FEATURE;
use weave_host_protocol::dispatcher::BotResponse;
use weave_host_protocol::dispatcher::CARRY_SCREENS_FEATURE;
use weave_host_protocol::dispatcher::CREDENTIALS_FEATURE;
use weave_host_protocol::dispatcher::CancelCloneProjectRequest;
use weave_host_protocol::dispatcher::ClearDotfilesRequest;
use weave_host_protocol::dispatcher::CloneProjectRequest;
use weave_host_protocol::dispatcher::ConfigurePushRequest;
use weave_host_protocol::dispatcher::CredentialResponse;
use weave_host_protocol::dispatcher::CredentialsStatusRequest;
use weave_host_protocol::dispatcher::DISPATCHER_CARRY_SUBPROTOCOL;
use weave_host_protocol::dispatcher::DISPATCHER_HOST_SUBPROTOCOL;
use weave_host_protocol::dispatcher::DISPATCHER_PROTOCOL;
use weave_host_protocol::dispatcher::DISPATCHER_SUBPROTOCOL;
use weave_host_protocol::dispatcher::DOTFILES_FEATURE;
use weave_host_protocol::dispatcher::DestroyMachineRequest;
use weave_host_protocol::dispatcher::DismissNoticeRequest;
use weave_host_protocol::dispatcher::DispatcherAddress;
use weave_host_protocol::dispatcher::DispatcherChallenge;
use weave_host_protocol::dispatcher::DispatcherChallengeRequest;
use weave_host_protocol::dispatcher::DispatcherHello;
use weave_host_protocol::dispatcher::DispatcherHelloRequest;
use weave_host_protocol::dispatcher::DispatcherStatusRequest;
use weave_host_protocol::dispatcher::DotfilesStatusRequest;
use weave_host_protocol::dispatcher::GetBotRequest;
use weave_host_protocol::dispatcher::GetInboxItemRequest;
use weave_host_protocol::dispatcher::GetMachineSettingsRequest;
use weave_host_protocol::dispatcher::GetProjectRequest;
use weave_host_protocol::dispatcher::INBOX_FEATURE;
use weave_host_protocol::dispatcher::LaunchMachineRequest;
use weave_host_protocol::dispatcher::ListBotsRequest;
use weave_host_protocol::dispatcher::ListBotsResponse;
use weave_host_protocol::dispatcher::ListCredentialsRequest;
use weave_host_protocol::dispatcher::ListCredentialsResponse;
use weave_host_protocol::dispatcher::ListHostsRequest;
use weave_host_protocol::dispatcher::ListHostsResponse;
use weave_host_protocol::dispatcher::ListInboxRequest;
use weave_host_protocol::dispatcher::ListMachinesRequest;
use weave_host_protocol::dispatcher::ListMachinesResponse;
use weave_host_protocol::dispatcher::ListOccurrencesRequest;
use weave_host_protocol::dispatcher::ListOccurrencesResponse;
use weave_host_protocol::dispatcher::ListProjectsRequest;
use weave_host_protocol::dispatcher::ListProjectsResponse;
use weave_host_protocol::dispatcher::ListSchedulesRequest;
use weave_host_protocol::dispatcher::ListSchedulesResponse;
use weave_host_protocol::dispatcher::LockCredentialsRequest;
use weave_host_protocol::dispatcher::MACHINES_FEATURE;
use weave_host_protocol::dispatcher::MachineSettingsResponse;
use weave_host_protocol::dispatcher::MarkBotReadRequest;
use weave_host_protocol::dispatcher::MarkInboxSeenRequest;
use weave_host_protocol::dispatcher::NOTIFICATIONS_FEATURE;
use weave_host_protocol::dispatcher::NewBotThreadRequest;
use weave_host_protocol::dispatcher::OccurrenceResponse;
use weave_host_protocol::dispatcher::OfferHostRequest;
use weave_host_protocol::dispatcher::OfferHostResponse;
use weave_host_protocol::dispatcher::OpenHostRequest;
use weave_host_protocol::dispatcher::PROJECTS_CLONE_FEATURE;
use weave_host_protocol::dispatcher::PROJECTS_FEATURE;
use weave_host_protocol::dispatcher::PUSH_FEATURE;
use weave_host_protocol::dispatcher::PauseScheduleRequest;
use weave_host_protocol::dispatcher::ProjectResponse;
use weave_host_protocol::dispatcher::RegisterPushRequest;
use weave_host_protocol::dispatcher::RemoveBotRequest;
use weave_host_protocol::dispatcher::RemoveCredentialRequest;
use weave_host_protocol::dispatcher::RemoveHostRequest;
use weave_host_protocol::dispatcher::RemoveProjectRequest;
use weave_host_protocol::dispatcher::RemoveScheduleRequest;
use weave_host_protocol::dispatcher::RenewCredentialRequest;
use weave_host_protocol::dispatcher::ResumeScheduleRequest;
use weave_host_protocol::dispatcher::RunScheduleRequest;
use weave_host_protocol::dispatcher::ScheduleResponse;
use weave_host_protocol::dispatcher::SendToBotRequest;
use weave_host_protocol::dispatcher::SetCredentialRequest;
use weave_host_protocol::dispatcher::SetDotfilesHostRequest;
use weave_host_protocol::dispatcher::SetDotfilesRequest;
use weave_host_protocol::dispatcher::SetNotificationPreferenceRequest;
use weave_host_protocol::dispatcher::SyncDotfilesRequest;
use weave_host_protocol::dispatcher::UnlockCredentialsRequest;
use weave_host_protocol::dispatcher::UnwatchBotsRequest;
use weave_host_protocol::dispatcher::UnwatchInboxRequest;
use weave_host_protocol::dispatcher::UpdateBotRequest;
use weave_host_protocol::dispatcher::UpdateMachineRequest;
use weave_host_protocol::dispatcher::UpdateMachineSettingsRequest;
use weave_host_protocol::dispatcher::UpdateProjectRequest;
use weave_host_protocol::dispatcher::WatchBotsRequest;
use weave_host_protocol::dispatcher::WatchInboxRequest;
use weave_host_protocol::dispatcher::dispatcher_host_auth_message;
use weave_host_protocol::errors;
use weave_host_protocol::hello::Auth;
use weave_host_protocol::websocket::CLOSE_REVOKED;
use weave_host_protocol::websocket::CLOSE_UNAUTHENTICATED;
use weave_remote::access::Accept;
use weave_remote::pairing::Closer;
use weave_remote::pairing::signed;
use weave_remote::websocket::Link;
use weave_remote::websocket::RemoteConfig;

use crate::Shared;
use crate::credentials::Credentials;
use crate::internal;
use crate::lock;
use crate::socket;

/// Accept the CLI's connections on `listener` until the Dispatcher stops. Only the socket
/// owner's are served.
pub(crate) async fn serve(shared: Arc<Shared>, listener: UnixListener) {
    let owner = socket::owner(&listener);
    loop {
        let accepted = tokio::select! {
            accepted = listener.accept() => accepted,
            () = shared.stop.cancelled() => return,
        };
        match accepted {
            Ok((stream, _)) => match socket::from_owner(&stream, owner) {
                Some(true) => {
                    let shared = Arc::clone(&shared);
                    tokio::spawn(async move {
                        if let Err(error) = local(shared, stream).await {
                            tracing::debug!(%error, "a CLI connection ended");
                        }
                    });
                }
                Some(false) => tracing::warn!("refused a connection from another user"),
                None => tracing::debug!("refused a connection whose user can't be told"),
            },
            Err(error) => tracing::warn!(%error, "accepting a connection failed"),
        }
    }
}

/// A connection on the socket: the API, or, after a hello, one carried to a Host (`hosts/open`,
/// WVE-195), one line per message either way. The Dispatcher answers the hello itself, to see
/// what follows it, and hands anything else to the API with the hello said.
async fn local(shared: Arc<Shared>, stream: UnixStream) -> Result<(), Error> {
    let (read, mut write) = stream.into_split();
    let mut reader = BufReader::new(read);
    let mut line = String::new();
    if reader.read_line(&mut line).await.unwrap_or(0) == 0 {
        return Ok(());
    }
    let mut greeted = false;
    if let Some((id, hello)) = request_of::<DispatcherHelloRequest>(&line, "dispatcher/hello") {
        let said = local_hello(&shared, hello);
        greeted = said.is_ok();
        let answer = match said {
            Ok(said) => json!({"jsonrpc": "2.0", "id": id, "result": said}),
            Err(error) => json!({"jsonrpc": "2.0", "id": id, "error": error}),
        };
        if write
            .write_all(format!("{answer}\n").as_bytes())
            .await
            .is_err()
        {
            return Ok(());
        }
        line.clear();
        if reader.read_line(&mut line).await.unwrap_or(0) == 0 {
            return Ok(());
        }
        if greeted && let Some(id) = id_of(&line, "hosts/open") {
            let request = request_of::<OpenHostRequest>(&line, "hosts/open")
                .map(|(_, request)| request)
                .ok_or_else(|| crate::invalid("hosts/open takes the Host, by id or name"));
            crate::carry::local(shared, id, request, reader, write).await;
            return Ok(());
        }
    }
    let replayed = std::io::Cursor::new(line.into_bytes()).chain(reader);
    let transport = ByteStreams::new(write.compat_write(), replayed.compat());
    answer(shared, transport, Peer::Local, greeted).await
}

/// The id of `line`, if it's a `method` request.
fn id_of(line: &str, method: &str) -> Option<Value> {
    let message: Value = serde_json::from_str(line).ok()?;
    (message.get("method")?.as_str()? == method).then(|| message.get("id").cloned())?
}

/// `line`'s id and params, if it's a `method` request whose params are a `T`.
fn request_of<T: DeserializeOwned>(line: &str, method: &str) -> Option<(Value, T)> {
    let id = id_of(line, method)?;
    let mut message: Value = serde_json::from_str(line).ok()?;
    let params = message
        .get_mut("params")
        .map(Value::take)
        .unwrap_or_else(|| json!({}));
    Some((id, serde_json::from_value(params).ok()?))
}

/// `dispatcher/hello` on the socket, whose peer is the Dispatcher's own user.
fn local_hello(shared: &Shared, request: DispatcherHelloRequest) -> Result<DispatcherHello, Error> {
    if request.protocol != DISPATCHER_PROTOCOL {
        return Err(incompatible(&request));
    }
    local_auth(request.auth.unwrap_or(Auth::Local))?;
    Ok(DispatcherHello {
        protocol: DISPATCHER_PROTOCOL,
        version: env!("CARGO_PKG_VERSION").to_owned(),
        id: shared.id.clone(),
        device: None,
        features: features(shared),
    })
}

/// The optional parts of the API this Dispatcher answers, which its hello names.
pub(crate) fn features(shared: &Shared) -> Vec<String> {
    let mut features = vec![
        weave_host_protocol::threads::RUNTIME_V1.to_owned(),
        PROJECTS_FEATURE.to_owned(),
        PROJECTS_CLONE_FEATURE.to_owned(),
        INBOX_FEATURE.to_owned(),
        NOTIFICATIONS_FEATURE.to_owned(),
        PUSH_FEATURE.to_owned(),
        weave_host_protocol::ingress::FEATURE.to_owned(),
        weave_host_protocol::ingress::EDGE_FEATURE.to_owned(),
        weave_host_protocol::policy::WAIT_FEATURE.to_owned(),
        CREDENTIALS_FEATURE.to_owned(),
        MACHINES_FEATURE.to_owned(),
        DOTFILES_FEATURE.to_owned(),
        CARRY_SCREENS_FEATURE.to_owned(),
    ];
    if shared.durable.iter().any(|g| g.runtime_version == 2) {
        features.push(weave_host_protocol::dispatcher::NATIVE_THREADS.to_owned());
        features.push(weave_host_protocol::dispatcher::NATIVE_TRIGGERS.to_owned());
    }
    if shared.directory().is_some() {
        features.push(weave_host_protocol::dispatcher::NATIVE_DIRECTORY.to_owned());
    } else {
        features.extend([
            BOTS_FEATURE.to_owned(),
            BOTS_HOME_FEATURE.to_owned(),
            BOTS_WATCH_FEATURE.to_owned(),
            BOTS_AVATAR_FEATURE.to_owned(),
            BOTS_READ_FEATURE.to_owned(),
        ]);
    }
    if shared.has_placements() {
        features.push(weave_host_protocol::dispatcher::DURABLE_PLACEMENT.to_owned());
    }
    features
}

/// What a hello on the socket may say: nothing, which is the Dispatcher's own user.
fn local_auth(auth: Auth) -> Result<(), Error> {
    match auth {
        Auth::Local => Ok(()),
        Auth::Token { .. } => Err(errors::unauthenticated("tokens aren't accepted")),
        Auth::Device { .. } | Auth::Pair { .. } => Err(errors::unauthenticated(
            "devices connect over the Dispatcher's WebSocket",
        )),
        Auth::Host { .. } => Err(errors::unauthenticated(
            "a Host's key proves its computer on the Dispatcher's WebSocket; on the Dispatcher's \
             own computer its socket needs none",
        )),
        Auth::Dispatcher => Err(errors::unauthenticated(
            "the Dispatcher's word for a device is for Hosts",
        )),
    }
}

/// A hello of another version of the Dispatcher's API than this one's.
pub(crate) fn incompatible(request: &DispatcherHelloRequest) -> Error {
    Error::new(
        errors::INCOMPATIBLE_PROTOCOL,
        format!(
            "this Dispatcher speaks version {DISPATCHER_PROTOCOL} of its API, and {} version {}",
            request.client.name, request.protocol
        ),
    )
}

/// At startup, turn the WebSocket back on when a device is paired or a Host joined over it
/// (ADR 0016).
pub(crate) async fn resume_remote(shared: &Arc<Shared>) {
    let paired = shared.store.any_device().unwrap_or(false)
        || shared.store.any_remote_host().unwrap_or(false);
    shared.remote.resume(&accept(shared), paired).await;
}

/// A code a Host joins with, and where it connects: for a Host elsewhere the WebSocket, which
/// this turns on and back off once the code expires if no Host joined with it; for one `here`,
/// the socket.
pub(crate) async fn offer_host(
    shared: &Arc<Shared>,
    here: bool,
) -> Result<OfferHostResponse, Error> {
    let address = match here {
        true => DispatcherAddress::Socket(shared.config.paths.hosts_socket()),
        false => {
            let url = shared
                .remote
                .start(&accept(shared), || remote_in_use(shared))
                .await?;
            DispatcherAddress::Url(url)
        }
    };
    let lifetime = shared.remote.offer_lifetime();
    let lifetime_ms = u64::try_from(lifetime.as_millis()).unwrap_or(u64::MAX);
    let (code, expires_at) = shared.joins.offer(lifetime_ms);
    if !here {
        let later = Arc::clone(shared);
        tokio::spawn(async move {
            tokio::time::sleep(lifetime + std::time::Duration::from_millis(100)).await;
            stop_if_unused(&later).await;
        });
    }
    Ok(OfferHostResponse {
        code,
        expires_at,
        address,
    })
}

/// Whether a device is paired or a Host joined over the WebSocket, either of which keeps it on.
fn remote_in_use(shared: &Shared) -> bool {
    shared.store.any_device().unwrap_or(true) || shared.store.any_remote_host().unwrap_or(true)
}

/// What remote access does with its listener: answer the person's devices on it.
fn accept(shared: &Arc<Shared>) -> Accept {
    let shared = Arc::clone(shared);
    Arc::new(move |listener, stop| {
        tokio::spawn(serve_websocket(Arc::clone(&shared), listener, stop));
    })
}

async fn serve_websocket(shared: Arc<Shared>, listener: TcpListener, stop: CancellationToken) {
    let config = Arc::new(
        shared
            .remote
            .settings()
            .map(|settings| settings.websocket.clone())
            .unwrap_or_default(),
    );
    loop {
        let accepted = tokio::select! {
            accepted = listener.accept() => accepted,
            () = stop.cancelled() => return,
            () = shared.stop.cancelled() => return,
        };
        match accepted {
            Ok((stream, _)) => {
                // Nagle's algorithm off, as where host-client dials: small messages, such as a
                // terminal's echo, go out at once.
                let _ = stream.set_nodelay(true);
                let shared = Arc::clone(&shared);
                let config = Arc::clone(&config);
                tokio::spawn(async move { websocket(shared, stream, config).await });
            }
            Err(error) => tracing::warn!(%error, "accepting a WebSocket client failed"),
        }
    }
}

async fn websocket(shared: Arc<Shared>, stream: TcpStream, config: Arc<RemoteConfig>) {
    // Only the private listener accepts webhook POSTs. Keep the original
    // WebSocket upgrade (and its origin checks) for all device traffic.
    let mut first = [0u8; 1];
    if !matches!(
        tokio::time::timeout(config.hello_deadline, stream.peek(&mut first)).await,
        Ok(Ok(1))
    ) {
        return;
    }
    if first[0] == b'P' {
        crate::ingress::http(shared, stream).await;
        return;
    }
    let protocols = [
        DISPATCHER_SUBPROTOCOL,
        DISPATCHER_HOST_SUBPROTOCOL,
        DISPATCHER_CARRY_SUBPROTOCOL,
    ];
    let Some((protocol, socket)) =
        weave_remote::websocket::upgrade(stream, &config.origins, &protocols).await
    else {
        return;
    };
    if protocol == DISPATCHER_HOST_SUBPROTOCOL {
        crate::joins::connection(shared, socket, config, false).await;
        return;
    }
    if protocol == DISPATCHER_CARRY_SUBPROTOCOL {
        crate::carry::device(shared, socket, config).await;
        return;
    }
    weave_remote::websocket::serve_rpc(socket, &config, |transport, link| {
        answer(shared, transport, Peer::Remote(link), false)
    })
    .await;
}

/// Turn remote access off when no device is paired, no Host joined over it and no offer is
/// good.
pub(crate) async fn stop_if_unused(shared: &Arc<Shared>) {
    shared
        .remote
        .stop_if_unused(|| {
            remote_in_use(shared) || shared.devices.offering() || shared.joins.offering()
        })
        .await;
}

/// Where a connection comes from.
enum Peer {
    /// The Unix socket, whose peer is the Dispatcher's own user.
    Local,
    /// The WebSocket: a remote client, which proves a paired device at hello.
    Remote(Arc<Link>),
}

/// One connection to the API.
struct Connection {
    id: u64,
    shared: Arc<Shared>,
    peer: Peer,
    greeted: AtomicBool,
    /// The paired device a remote client proved at hello.
    device: Mutex<Option<DeviceInfo>>,
    /// The Host whose key a remote client proved at hello instead (WVE-260).
    host: Mutex<Option<String>>,
}

impl Connection {
    fn greeted_first(&self) -> Result<(), Error> {
        if self.greeted.load(Ordering::Relaxed) {
            Ok(())
        } else {
            Err(Error::new(
                errors::UNAUTHENTICATED,
                "say dispatcher/hello first",
            ))
        }
    }

    /// For local administration, including pairing and the APNs signing key.
    fn local_first(&self) -> Result<(), Error> {
        self.greeted_first()?;
        match self.peer {
            Peer::Local => Ok(()),
            Peer::Remote(_) => Err(Error::new(
                errors::FORBIDDEN,
                "only a client on the Dispatcher's computer may do this",
            )),
        }
    }

    fn hello(&self, request: DispatcherHelloRequest) -> Result<DispatcherHello, Error> {
        if request.protocol != DISPATCHER_PROTOCOL {
            return Err(incompatible(&request));
        }
        let device = match request.auth.unwrap_or(Auth::Local) {
            Auth::Host { host_id, signature } => {
                self.identify_host(host_id, &signature)?;
                None
            }
            auth => self.identify(auth)?,
        };
        if let (Some(device), Peer::Remote(link)) = (&device, &self.peer) {
            let mut current = lock(&self.device);
            if let Some(previous) = current.take() {
                self.shared.devices.disconnected(&previous.id, self.id);
            }
            link.proved();
            let closer: Arc<dyn Closer> = Arc::clone(link) as Arc<dyn Closer>;
            self.shared.devices.connected(&device.id, self.id, closer);
            *current = Some(device.clone());
        }
        self.greeted.store(true, Ordering::Relaxed);
        Ok(DispatcherHello {
            protocol: DISPATCHER_PROTOCOL,
            version: env!("CARGO_PKG_VERSION").to_owned(),
            id: self.shared.id.clone(),
            device,
            features: features(&self.shared),
        })
    }

    /// Who the connection is: nobody in particular on the socket, and the device it proves on
    /// the WebSocket. A remote client that proves none is closed after the error.
    fn identify(&self, auth: Auth) -> Result<Option<DeviceInfo>, Error> {
        let Peer::Remote(link) = &self.peer else {
            return local_auth(auth).map(|()| None);
        };
        let shared = &self.shared;
        let device = match auth {
            Auth::Device {
                device_id,
                signature,
            } => match link.take_challenge() {
                Some(nonce) => shared.devices.verify(
                    &shared.store,
                    &shared.id,
                    &device_id,
                    &nonce,
                    &signature,
                )?,
                None => None,
            },
            Auth::Pair { code, device } => shared.devices.pair(&shared.store, &code, device)?,
            Auth::Local | Auth::Token { .. } | Auth::Dispatcher | Auth::Host { .. } => None,
        };
        if device.is_none() {
            tracing::info!("refused a remote client's hello");
            link.close_after_next(CLOSE_UNAUTHENTICATED);
            return Err(errors::unauthenticated(
                "this device couldn't be authenticated",
            ));
        }
        Ok(device)
    }

    /// A remote client on the computer of a Host that joined the Dispatcher, when `signature`
    /// is that Host's signature of the connection's challenge (WVE-260). It may then ask what a
    /// paired device may, until the Host is removed, which closes it. One that proves nothing
    /// is closed after the error.
    fn identify_host(&self, host_id: String, signature: &str) -> Result<(), Error> {
        let Peer::Remote(link) = &self.peer else {
            return local_auth(Auth::Host {
                host_id,
                signature: signature.to_owned(),
            });
        };
        let shared = &self.shared;
        let proved = match link.take_challenge() {
            Some(nonce) => {
                let message = dispatcher_host_auth_message(&shared.id, &host_id, &nonce);
                shared
                    .store
                    .host(&host_id)
                    .map_err(internal)?
                    .and_then(|host| host.public_key)
                    .is_some_and(|key| signed(&key, &message, signature))
            }
            None => false,
        };
        if !proved {
            tracing::info!(host = %host_id, "refused a hello proving a Host's key");
            link.close_after_next(CLOSE_UNAUTHENTICATED);
            return Err(errors::unauthenticated(
                "this computer's Host couldn't be authenticated: it may have been removed from \
                 the Dispatcher, or joined another",
            ));
        }
        link.proved();
        let closer: Arc<dyn Closer> = Arc::clone(link) as Arc<dyn Closer>;
        let mut current = lock(&self.host);
        let mut clients = lock(&shared.host_clients);
        if let Some(previous) = current.take() {
            clients.disconnected(&previous, self.id);
        }
        clients.connected(&host_id, self.id, closer);
        *current = Some(host_id);
        Ok(())
    }

    /// `dispatcher/challenge`, for a remote client to sign at hello.
    fn challenge(&self) -> Result<DispatcherChallenge, Error> {
        let Peer::Remote(link) = &self.peer else {
            return Err(errors::unauthenticated(
                "challenges are for the Dispatcher's WebSocket",
            ));
        };
        let (nonce, expires_at) = link.challenge();
        Ok(DispatcherChallenge {
            dispatcher_id: self.shared.id.clone(),
            nonce,
            expires_at,
        })
    }

    /// `devices/offer`: a code `weave pair` shows, and this connection is told who takes it.
    /// It turns remote access on, and back off once the offer expires if no device took one.
    async fn offer_device(
        &self,
        request: OfferDeviceRequest,
        cx: ConnectionTo<DispatcherClient>,
    ) -> Result<OfferDeviceResponse, Error> {
        self.local_first()?;
        let shared = &self.shared;
        let url = shared
            .remote
            .start(&accept(shared), || remote_in_use(shared))
            .await?;
        let lifetime = shared.remote.offer_lifetime();
        let lifetime_ms = u64::try_from(lifetime.as_millis()).unwrap_or(u64::MAX);
        let (code, expires_at) = shared.devices.offer(request.name, cx, lifetime_ms);
        let later = Arc::clone(shared);
        tokio::spawn(async move {
            tokio::time::sleep(lifetime + std::time::Duration::from_millis(100)).await;
            stop_if_unused(&later).await;
        });
        Ok(OfferDeviceResponse {
            code,
            expires_at,
            url: Some(url),
        })
    }

    /// `hosts/offer`: a code a Host joins with. For a Host elsewhere it turns remote access on,
    /// and back off once the code expires if no Host joined with it; for one here (`here`),
    /// which only a client on the Dispatcher's computer may ask for, it gives the socket.
    async fn offer_host(&self, request: OfferHostRequest) -> Result<OfferHostResponse, Error> {
        match request.here {
            true => self.local_first()?,
            false => self.greeted_first()?,
        }
        offer_host(&self.shared, request.here).await
    }

    /// `devices/revoke`: forget a device and close its connections. The last one gone turns
    /// remote access off.
    async fn revoke_device(&self, request: RevokeDeviceRequest) -> Result<Empty, Error> {
        self.local_first()?;
        let shared = &self.shared;
        shared
            .devices
            .revoke(&shared.store, &request.device_id, CLOSE_REVOKED)?;
        stop_if_unused(shared).await;
        Ok(Empty {})
    }
}

/// Answer a request of type `$request` with `$answer`, an expression of `$shared` and
/// `$request` that may wait, off the dispatch loop, once the connection has said hello.
macro_rules! handle {
    ($builder:ident, $connection:ident, $shared:ident, $request:ident: $type:ty => $answer:expr) => {
        let $builder = {
            let connection = Arc::clone(&$connection);
            $builder.on_receive_request(
                async move |$request: $type,
                            responder: Responder<_>,
                            cx: ConnectionTo<DispatcherClient>| {
                    let connection = Arc::clone(&connection);
                    cx.spawn(async move {
                        let $shared = Arc::clone(&connection.shared);
                        let answer = match connection.greeted_first() {
                            Ok(()) => $answer,
                            Err(error) => Err(error),
                        };
                        responder.respond_with_result(answer)
                    })
                },
                agent_client_protocol::on_receive_request!(),
            )
        };
    };
}

/// Answer the API on `transport` until it closes; `greeted`, its hello was answered already.
async fn answer(
    shared: Arc<Shared>,
    transport: impl ConnectTo<Dispatcher> + 'static,
    peer: Peer,
    greeted: bool,
) -> Result<(), Error> {
    let connection = Arc::new(Connection {
        id: shared
            .next_connection
            .fetch_add(1, std::sync::atomic::Ordering::Relaxed),
        shared: Arc::clone(&shared),
        peer,
        greeted: AtomicBool::new(greeted),
        device: Mutex::new(None),
        host: Mutex::new(None),
    });
    let result = handlers(&connection, transport).await;
    shared.unwatch_bots(connection.id);
    shared.inbox_watchers.remove(connection.id);
    if let Some(device) = lock(&connection.device).take() {
        shared.devices.disconnected(&device.id, connection.id);
    }
    if let Some(host) = lock(&connection.host).take() {
        lock(&shared.host_clients).disconnected(&host, connection.id);
    }
    result
}

async fn handlers(
    connection: &Arc<Connection>,
    transport: impl ConnectTo<Dispatcher> + 'static,
) -> Result<(), Error> {
    let stop = connection.shared.stop.clone();
    let on_hello = Arc::clone(connection);
    let on_challenge = Arc::clone(connection);
    let on_offer = Arc::clone(connection);
    let on_list = Arc::clone(connection);
    let on_revoke = Arc::clone(connection);
    let on_offer_host = Arc::clone(connection);
    let on_watch_bots = Arc::clone(connection);
    let register_push = Arc::clone(connection);
    let configure_push = Arc::clone(connection);
    let configure_connection = Arc::clone(connection);
    let on_inbox = Arc::clone(connection);
    let stop_inbox = Arc::clone(connection);
    let on_unwatch_bots = Arc::clone(connection);
    let builder = Builder::new(Dispatcher)
        .name("weave-dispatcher")
        .on_receive_request(
            async move |request: DispatcherHelloRequest, responder: Responder<_>, _cx| {
                responder.respond_with_result(on_hello.hello(request))
            },
            agent_client_protocol::on_receive_request!(),
        )
        .on_receive_request(
            async move |_request: DispatcherChallengeRequest, responder: Responder<_>, _cx| {
                responder.respond_with_result(on_challenge.challenge())
            },
            agent_client_protocol::on_receive_request!(),
        )
        .on_receive_request(
            async move |request: OfferDeviceRequest,
                        responder: Responder<_>,
                        cx: ConnectionTo<DispatcherClient>| {
                let connection = Arc::clone(&on_offer);
                let to = cx.clone();
                cx.spawn(async move {
                    responder.respond_with_result(connection.offer_device(request, to).await)
                })
            },
            agent_client_protocol::on_receive_request!(),
        )
        .on_receive_request(
            async move |_request: ListDevicesRequest, responder: Responder<_>, _cx| {
                let listed = on_list.local_first().and_then(|()| {
                    let shared = &on_list.shared;
                    shared
                        .devices
                        .list(&shared.store)
                        .map(|devices| ListDevicesResponse { devices })
                });
                responder.respond_with_result(listed)
            },
            agent_client_protocol::on_receive_request!(),
        )
        .on_receive_request(
            async move |request: OfferHostRequest,
                        responder: Responder<_>,
                        cx: ConnectionTo<DispatcherClient>| {
                let connection = Arc::clone(&on_offer_host);
                cx.spawn(async move {
                    responder.respond_with_result(connection.offer_host(request).await)
                })
            },
            agent_client_protocol::on_receive_request!(),
        )
        .on_receive_request(
            async move |request: RevokeDeviceRequest,
                        responder: Responder<_>,
                        cx: ConnectionTo<DispatcherClient>| {
                let connection = Arc::clone(&on_revoke);
                cx.spawn(async move {
                    responder.respond_with_result(connection.revoke_device(request).await)
                })
            },
            agent_client_protocol::on_receive_request!(),
        )
        .on_receive_request(
            async move |request: RegisterPushRequest, responder: Responder<_>, _cx| {
                responder.respond_with_result(register_push.greeted_first().and_then(|()| {
                    let device = lock(&register_push.device);
                    let device = device
                        .as_ref()
                        .ok_or_else(|| Error::new(errors::FORBIDDEN, "pair this device first"))?;
                    register_push.shared.register_push(&device.id, &request)
                }))
            },
            agent_client_protocol::on_receive_request!(),
        )
        .on_receive_request(
            async move |request: weave_host_protocol::ingress::ConfigureConnection,
                        responder: Responder<_>,
                        cx: ConnectionTo<DispatcherClient>| {
                let connection = Arc::clone(&configure_connection);
                cx.spawn(async move {
                    let result = match connection.local_first() {
                        Ok(()) => connection.shared.configure_trigger(request).await,
                        Err(e) => Err(e),
                    };
                    responder.respond_with_result(result)
                })
            },
            agent_client_protocol::on_receive_request!(),
        )
        .on_receive_request(
            async move |request: ConfigurePushRequest, responder: Responder<_>, _cx| {
                responder.respond_with_result(
                    configure_push
                        .local_first()
                        .and_then(|()| configure_push.shared.configure_push(request)),
                )
            },
            agent_client_protocol::on_receive_request!(),
        )
        .on_receive_request(
            async move |_request: WatchInboxRequest,
                        responder: Responder<_>,
                        cx: ConnectionTo<DispatcherClient>| {
                if let Err(error) = on_inbox.greeted_first() {
                    return responder.respond_with_error(error);
                }
                on_inbox.shared.watch_inbox(on_inbox.id, cx, |answer| {
                    responder.respond_with_result(answer)
                })
            },
            agent_client_protocol::on_receive_request!(),
        )
        .on_receive_request(
            async move |_request: UnwatchInboxRequest, responder: Responder<_>, _cx| {
                responder.respond_with_result(stop_inbox.greeted_first().map(|()| {
                    stop_inbox.shared.inbox_watchers.remove(stop_inbox.id);
                    Empty {}
                }))
            },
            agent_client_protocol::on_receive_request!(),
        )
        .on_receive_request(
            async move |_request: WatchBotsRequest,
                        responder: Responder<_>,
                        cx: ConnectionTo<DispatcherClient>| {
                let connection = Arc::clone(&on_watch_bots);
                let to = cx.clone();
                cx.spawn(async move {
                    let watched = connection.greeted_first().and_then(|()| {
                        connection
                            .shared
                            .watch_bots(connection.id, to)
                            .map(|bots| ListBotsResponse { bots })
                    });
                    responder.respond_with_result(watched)
                })
            },
            agent_client_protocol::on_receive_request!(),
        )
        .on_receive_request(
            async move |_request: UnwatchBotsRequest, responder: Responder<_>, _cx| {
                let unwatched = on_unwatch_bots.greeted_first().map(|()| {
                    on_unwatch_bots.shared.unwatch_bots(on_unwatch_bots.id);
                    Empty {}
                });
                responder.respond_with_result(unwatched)
            },
            agent_client_protocol::on_receive_request!(),
        );
    handle!(builder, connection, shared, _request: DispatcherStatusRequest => shared.status());
    handle!(builder, connection, shared, _request: ListHostsRequest =>
        shared.hosts().map(|hosts| ListHostsResponse { hosts }));
    let builder = {
        let connection = Arc::clone(connection);
        builder.on_receive_request(
            async move |request: RemoveHostRequest,
                        responder: Responder<_>,
                        cx: ConnectionTo<DispatcherClient>| {
                let connection = Arc::clone(&connection);
                cx.spawn(async move {
                    let answer = match connection.greeted_first() {
                        // The CLI on the Host's own computer may be asking, with its key.
                        Ok(()) => connection
                            .shared
                            .remove_host(&request.host, Some(connection.id))
                            .await
                            .map(|()| Empty {}),
                        Err(error) => Err(error),
                    };
                    responder.respond_with_result(answer)
                })
            },
            agent_client_protocol::on_receive_request!(),
        )
    };
    handle!(builder, connection, shared, request: ListSchedulesRequest =>
        shared
            .trigger_schedules(request.bot.as_deref()).await
            .map(|schedules| ListSchedulesResponse { schedules }));
    handle!(builder, connection, shared, request: AddScheduleRequest =>
        shared.schedule_trigger(request).await.map(|schedule| ScheduleResponse { schedule }));
    handle!(builder, connection, shared, request: RemoveScheduleRequest =>
        shared.remove_schedule(&request.schedule).map(|()| Empty {}));
    handle!(builder, connection, shared, request: PauseScheduleRequest =>
        shared.pause_schedule(&request.schedule).map(|schedule| ScheduleResponse { schedule }));
    handle!(builder, connection, shared, request: ResumeScheduleRequest =>
        shared.resume_schedule(&request.schedule).map(|schedule| ScheduleResponse { schedule }));
    handle!(builder, connection, shared, request: RunScheduleRequest =>
        shared.run_schedule(&request.schedule).map(|occurrence| OccurrenceResponse { occurrence }));
    handle!(builder, connection, shared, request: ListOccurrencesRequest =>
        shared
            .occurrences(request.schedule.as_deref(), request.limit)
            .map(|occurrences| ListOccurrencesResponse { occurrences }));
    handle!(builder, connection, shared, _request: weave_host_protocol::dispatcher::ThreadPlacementsRequest =>
        shared.placements());
    handle!(builder, connection, shared, request: weave_host_protocol::dispatcher::CreateDurableThreadRequest =>
        shared.create_durable(request));
    handle!(builder, connection, shared, request: weave_host_protocol::dispatcher::ResolveThreadRequest =>
        shared.resolve_thread(request).await);
    handle!(builder, connection, shared, _request: ListProjectsRequest =>
        shared.projects().map(|projects| ListProjectsResponse { projects }));
    handle!(builder, connection, shared, request: GetProjectRequest =>
        shared.project(&request.project).map(|project| ProjectResponse { project }));
    handle!(builder, connection, shared, request: AddProjectRequest =>
        shared.add_project(request).map(|project| ProjectResponse { project }));
    handle!(builder, connection, shared, request: UpdateProjectRequest =>
        shared.update_project(request).map(|project| ProjectResponse { project }));
    handle!(builder, connection, shared, request: RemoveProjectRequest =>
        shared.remove_project(&request.project).map(|()| Empty {}));
    let builder = {
        let connection = Arc::clone(connection);
        builder.on_receive_request(
            async move |request: CloneProjectRequest,
                        responder: Responder<_>,
                        cx: ConnectionTo<DispatcherClient>| {
                let connection = Arc::clone(&connection);
                let client = cx.clone();
                cx.spawn(async move {
                    let answer = match connection.greeted_first() {
                        Ok(()) => connection.shared.clone_project(request, client).await,
                        Err(error) => Err(error),
                    };
                    responder.respond_with_result(answer)
                })
            },
            agent_client_protocol::on_receive_request!(),
        )
    };
    handle!(builder, connection, shared, request: CancelCloneProjectRequest =>
        shared.cancel_project_clone(&request.clone_id).await.map(|()| Empty {}));
    handle!(builder, connection, shared, _request: CredentialsStatusRequest =>
        shared.credentials.status(&shared.store));
    let builder = {
        let connection = Arc::clone(connection);
        builder.on_receive_request(
            async move |request: UnlockCredentialsRequest,
                        responder: Responder<_>,
                        cx: ConnectionTo<DispatcherClient>| {
                let connection = Arc::clone(&connection);
                cx.spawn(async move {
                    let remember = request.remember_until_reboot;
                    let allowed = if remember {
                        connection.local_first()
                    } else {
                        connection.greeted_first()
                    };
                    let answer = match allowed {
                        Ok(()) => {
                            connection
                                .shared
                                .unlock_credentials(request.passphrase, request.create, remember)
                                .await
                        }
                        Err(error) => Err(error),
                    };
                    responder.respond_with_result(answer)
                })
            },
            agent_client_protocol::on_receive_request!(),
        )
    };
    handle!(builder, connection, shared, _request: LockCredentialsRequest =>
        shared.lock_credentials());
    handle!(builder, connection, shared, _request: ListCredentialsRequest =>
        Credentials::list(&shared.store).map(|credentials| ListCredentialsResponse { credentials }));
    handle!(builder, connection, shared, request: SetCredentialRequest =>
        shared
            .set_credential(
                &request.name,
                request.kind,
                request.agent.as_deref(),
                &request.value,
            )
            .map(|credential| CredentialResponse { credential }));
    handle!(builder, connection, shared, request: RemoveCredentialRequest =>
        shared.remove_credential(&request.name).map(|()| Empty {}));
    handle!(builder, connection, shared, request: RenewCredentialRequest =>
        shared
            .renew_credential(&request.name)
            .await
            .map(|credential| CredentialResponse { credential }));
    handle!(builder, connection, shared, _request: GetMachineSettingsRequest =>
        shared
            .machine_settings()
            .map(|settings| MachineSettingsResponse { settings }));
    handle!(builder, connection, shared, request: UpdateMachineSettingsRequest =>
        shared
            .update_machine_settings(&request)
            .map(|settings| MachineSettingsResponse { settings }));
    handle!(builder, connection, shared, _request: ListMachinesRequest =>
        shared
            .list_machines()
            .await
            .map(|machines| ListMachinesResponse { machines }));
    handle!(builder, connection, shared, request: LaunchMachineRequest =>
        shared.launch_machine(request).await);
    handle!(builder, connection, shared, request: UpdateMachineRequest =>
        shared.update_machine(request).await);
    handle!(builder, connection, shared, request: DestroyMachineRequest =>
        shared.destroy_machine(&request.machine).await);
    handle!(builder, connection, shared, _request: DotfilesStatusRequest =>
        shared.dotfiles_status());
    handle!(builder, connection, shared, request: SetDotfilesRequest =>
        shared.set_dotfiles(request).await);
    handle!(builder, connection, shared, _request: ClearDotfilesRequest =>
        shared.clear_dotfiles().await);
    handle!(builder, connection, shared, _request: SyncDotfilesRequest =>
        shared.sync_dotfiles_now().await);
    handle!(builder, connection, shared, request: SetDotfilesHostRequest =>
        shared.set_dotfiles_host(&request.host, request.mode).await);
    handle!(builder, connection, shared, _request: ListBotsRequest =>
        shared.bots().map(|bots| ListBotsResponse { bots }));
    handle!(builder, connection, shared, request: GetBotRequest =>
        shared.bot(&request.bot).map(|bot| BotResponse { bot }));
    handle!(builder, connection, shared, request: AddBotRequest =>
        shared.add_bot(request, None).await);
    handle!(builder, connection, shared, request: UpdateBotRequest =>
        shared.update_bot(request).map(|bot| BotResponse { bot }));
    handle!(builder, connection, shared, request: RemoveBotRequest =>
        shared.remove_bot(&request.bot).map(|()| Empty {}));
    handle!(builder, connection, shared, request: SendToBotRequest =>
        shared.send_to_bot(request));
    handle!(builder, connection, shared, request: NewBotThreadRequest =>
        shared.new_bot_thread(&request.bot).map(|bot| BotResponse { bot }));
    handle!(builder, connection, shared, _request: weave_host_protocol::ingress::ListConnections => shared.connection_report());
    handle!(builder, connection, shared, request: weave_host_protocol::ingress::ChangeRule => shared.change_rule(request));
    handle!(builder, connection, shared, _request: ListInboxRequest => shared.inbox());
    handle!(builder, connection, shared, request: SetNotificationPreferenceRequest =>
        shared.set_preference(request.preference).map(|()| Empty {}));
    handle!(builder, connection, shared, request: DismissNoticeRequest =>
        shared.dismiss_notice(&request.id).map(|()| Empty {}));
    handle!(builder, connection, shared, request: GetInboxItemRequest => shared.inbox_item(&request.id));
    handle!(builder, connection, shared, request: MarkInboxSeenRequest => shared.mark_inbox_seen(&request.id));
    handle!(builder, connection, shared, request: MarkBotReadRequest =>
        shared.mark_bot_read(request).map(|bot| BotResponse { bot }));
    builder
        .connect_with(
            transport,
            async move |cx: ConnectionTo<DispatcherClient>| {
                tokio::select! {
                    () = cx.incoming_closed() => {}
                    () = stop.cancelled() => {}
                }
                Ok(())
            },
        )
        .await
}
