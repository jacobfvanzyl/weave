//! A client of the weave Host: connecting and saying hello, typed requests, and everything the
//! Host sends, in the order it sent it.
//!
//!
//! Local clients use the Unix socket. Remote ones reach a Host through the Dispatcher, which
//! carries their connections to any of the person's Hosts ([`carry`]), as a device paired with it
//! ([`remote`]); a Host listens for none of their own (WVE-197).

pub mod carry;
pub mod download;
#[cfg(any(target_os = "macos", target_os = "ios"))]
mod enclave;
mod key_file;
pub mod paired;
#[cfg(all(unix, not(target_os = "ios")))]
pub mod project;
pub mod remote;

use weave_rpc::Builder;

use weave_rpc::ConnectionTo;
use weave_rpc::Error;

use tokio::sync::mpsc;
use tokio::sync::oneshot;
use tokio::task::JoinHandle;
use weave_host_protocol::Host;
use weave_host_protocol::HostClient;
use weave_host_protocol::VersionRange;
use weave_host_protocol::devices::NewDevice;
use weave_host_protocol::devices::auth_message;
use weave_host_protocol::errors;
use weave_host_protocol::hello::Auth;
use weave_host_protocol::hello::ChallengeRequest;
use weave_host_protocol::hello::ClientId;
use weave_host_protocol::hello::ClientInfo;
use weave_host_protocol::hello::HelloRequest;
use weave_host_protocol::hello::HelloResponse;
use weave_host_protocol::pending::PendingChangedNotification;
use weave_host_protocol::sessions::SessionEndedNotification;
use weave_host_protocol::sessions::SessionUpdatedNotification;
use weave_host_protocol::terminals::TerminalRemovedNotification;
use weave_host_protocol::terminals::TerminalUpdatedNotification;
use weave_host_protocol::worktrees::CloneRepositoryProgressNotification;
use weave_rpc::JsonRpcRequest;

pub use crate::remote::Credentials;

/// Everything the Host sends, in order.
#[derive(Debug)]
pub enum HostEvent {
    PendingChanged(PendingChangedNotification),
    /// A terminal started or changed, in a scope this client watches.
    TerminalUpdated(Box<TerminalUpdatedNotification>),
    /// A terminal ended, in a scope this client watches.
    TerminalRemoved(TerminalRemovedNotification),
    /// A Session was made or its layout set, while this client watches it.
    SessionUpdated(Box<SessionUpdatedNotification>),
    /// A Session ended, while this client watches it.
    SessionEnded(SessionEndedNotification),
    /// Progress while a `repos/clone` request is running on the Host.
    CloneProgress(CloneRepositoryProgressNotification),
    /// The connection ended. Carries the reason unless it closed cleanly.
    Disconnected(Option<Error>),
}

#[derive(Debug, thiserror::Error)]
pub enum ConnectError {
    #[error("couldn't reach the weave Host: {0}")]
    Connection(Error),
    /// The Host speaks no version this client does, as after an upgrade of one of them.
    #[error("{0}")]
    Incompatible(String),
    #[error("the weave Host refused the connection: {0}")]
    Refused(Error),
    /// The Host isn't the one the device paired with.
    #[error("this isn't the weave Host this device paired with")]
    WrongHost,
    /// The device's key couldn't sign the Host's challenge.
    #[error("couldn't sign with this device's key: {0}")]
    Key(String),
}

/// One connection to the Host. Dereferences to its [`HostHandle`].
pub struct HostConnection {
    handle: HostHandle,
    shutdown: oneshot::Sender<()>,
    driver: JoinHandle<()>,
}

impl std::ops::Deref for HostConnection {
    type Target = HostHandle;

    fn deref(&self) -> &HostHandle {
        &self.handle
    }
}

/// A cloneable handle for everything the client asks of the Host.
#[derive(Clone)]
pub struct HostHandle {
    cx: ConnectionTo<Host>,
    hello: HelloResponse,
}

impl HostConnection {
    /// Connect over `transport` and say hello as `client`, authenticating as a local client.
    pub async fn connect(
        transport: weave_rpc::Transport,
        client: ClientInfo,
    ) -> Result<(Self, mpsc::UnboundedReceiver<HostEvent>), ConnectError> {
        Self::connect_with(transport, client, Credentials::Local).await
    }

    /// Connect over `transport` and say hello as `client` with `credentials`: a paired
    /// device answers the Host's challenge first.
    pub async fn connect_with(
        transport: weave_rpc::Transport,
        client: ClientInfo,
        credentials: Credentials,
    ) -> Result<(Self, mpsc::UnboundedReceiver<HostEvent>), ConnectError> {
        let (events, mut event_rx) = mpsc::unbounded_channel();
        let on_pending_changes = events.clone();
        let on_terminal_updated = events.clone();
        let on_terminal_removed = events.clone();
        let on_session_updated = events.clone();
        let on_session_ended = events.clone();
        let on_clone_progress = events.clone();
        // Handlers run inside the dispatch loop, in the order messages arrived; each only
        // passes its message on.
        let builder = Builder::new(HostClient)
            .on_receive_notification(move |notification: PendingChangedNotification, _cx| {
                let _ = on_pending_changes.send(HostEvent::PendingChanged(notification));
                Ok(())
            })
            .on_receive_notification(move |notification: TerminalUpdatedNotification, _cx| {
                let _ =
                    on_terminal_updated.send(HostEvent::TerminalUpdated(Box::new(notification)));
                Ok(())
            })
            .on_receive_notification(move |notification: TerminalRemovedNotification, _cx| {
                let _ = on_terminal_removed.send(HostEvent::TerminalRemoved(notification));
                Ok(())
            })
            .on_receive_notification(move |notification: SessionUpdatedNotification, _cx| {
                let _ = on_session_updated.send(HostEvent::SessionUpdated(Box::new(notification)));
                Ok(())
            })
            .on_receive_notification(move |notification: SessionEndedNotification, _cx| {
                let _ = on_session_ended.send(HostEvent::SessionEnded(notification));
                Ok(())
            })
            .on_receive_notification(
                move |notification: CloneRepositoryProgressNotification, _cx| {
                    let _ = on_clone_progress.send(HostEvent::CloneProgress(notification));
                    Ok(())
                },
            );

        let (cx_tx, cx_rx) = oneshot::channel();
        let (shutdown, shutdown_rx) = oneshot::channel::<()>();
        let disconnected = events.clone();
        let driver = tokio::spawn(async move {
            let result = builder
                .connect_with(transport, async move |cx: ConnectionTo<Host>| {
                    let closed = cx.clone();
                    let _ = cx_tx.send(cx);
                    tokio::select! {
                        _ = shutdown_rx => {}
                        () = closed.incoming_closed() => {}
                    }
                    Ok(())
                })
                .await;
            let _ = disconnected.send(HostEvent::Disconnected(result.err()));
        });
        let Ok(cx) = cx_rx.await else {
            let error = match event_rx.recv().await {
                Some(HostEvent::Disconnected(Some(error))) => error,
                _ => Error::internal_error().data("the connection ended"),
            };
            return Err(ConnectError::Connection(error));
        };
        let hello = match say_hello(&cx, client, credentials).await {
            Ok(hello) => hello,
            Err(error) => {
                let _ = shutdown.send(());
                let _ = driver.await;
                return Err(error);
            }
        };
        Ok((
            Self {
                handle: HostHandle { cx, hello },
                shutdown,
                driver,
            },
            event_rx,
        ))
    }

    pub fn handle(&self) -> HostHandle {
        self.handle.clone()
    }

    /// Close the connection. The Host detaches it from its threads; nothing else changes.
    pub async fn shutdown(self) {
        let _ = self.shutdown.send(());
        let _ = self.driver.await;
    }
}

/// `host/hello` with `credentials`, after the challenge the Dispatcher signs on a Host's
/// connection to it.
async fn say_hello(
    cx: &ConnectionTo<Host>,
    client: ClientInfo,
    credentials: Credentials,
) -> Result<HelloResponse, ConnectError> {
    let auth = match credentials {
        Credentials::Local => Auth::Local,
        Credentials::Dispatcher => Auth::Dispatcher,
        Credentials::Pair {
            code,
            name,
            key,
            service,
        } => Auth::Pair {
            code,
            device: NewDevice {
                name,
                public_key: key.jwk(),
                service,
            },
        },
        Credentials::Device {
            device_id,
            key,
            host_id,
        } => {
            let challenge = cx
                .send_request(ChallengeRequest {})
                .await
                .map_err(hello_failed)?;
            if host_id.is_some_and(|expected| expected != challenge.host_id) {
                return Err(ConnectError::WrongHost);
            }
            let message = auth_message(&challenge.host_id, &device_id, &challenge.nonce);
            Auth::Device {
                device_id,
                signature: key.sign(&message).map_err(ConnectError::Key)?,
            }
        }
        // A Host's key proves its computer only to the Dispatcher; the Host says so.
        Credentials::Host { host_id, .. } => Auth::Host {
            host_id,
            signature: String::new(),
        },
    };
    let request = HelloRequest {
        protocol: VersionRange::supported(),
        client,
        auth,
    };
    cx.send_request(request).await.map_err(hello_failed)
}

/// Why `host/hello` failed, as the client should explain it.
fn hello_failed(error: Error) -> ConnectError {
    if errors::is(&error, errors::INCOMPATIBLE_PROTOCOL) {
        return ConnectError::Incompatible(format!(
            "the weave Host and this weave don't speak a common protocol version ({}); \
             restart the Host with `weave daemon restart`",
            error.message
        ));
    }
    // A peer without host/hello predates this protocol.
    if error.code == Error::method_not_found().code {
        return ConnectError::Incompatible(
            "the running weave Host is older than this weave; restart it with `weave daemon \
             restart`"
                .to_owned(),
        );
    }
    ConnectError::Refused(error)
}

impl HostHandle {
    pub async fn request<T: serde::de::DeserializeOwned>(
        &self,
        method: &str,
        params: &serde_json::Value,
    ) -> Result<T, Error> {
        self.cx.request(method, params).await
    }
    /// What the Host said at hello.
    pub fn hello(&self) -> &HelloResponse {
        &self.hello
    }

    /// This connection, as the Host names it in turn origins and answers.
    pub fn client_id(&self) -> &ClientId {
        &self.hello.client_id
    }

    /// Any request, answered when the Host answers.
    pub async fn send<Request: JsonRpcRequest>(
        &self,
        request: Request,
    ) -> Result<Request::Response, Error> {
        self.cx.send_request(request).await
    }
}
