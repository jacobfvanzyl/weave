//! A client of the weave Host: connecting and saying hello, typed requests, and everything the
//! Host sends, in the order it sent it.
//!
//! Notifications arrive as [`HostEvent`]s on one channel. Opening a thread with
//! [`HostHandle::open`] answers on that channel too, ahead of the events that follow the
//! answer on the wire, so a client knows whether to reset its transcript before the replay
//! arrives.
//!
//! Local clients use the Unix socket. Remote ones reach a Host through the Dispatcher, which
//! carries their connections to any of the person's Hosts ([`carry`]), as a device paired with it
//! ([`remote`]); a Host listens for none of their own (WVE-197).

pub mod carry;
#[cfg(any(target_os = "macos", target_os = "ios"))]
mod enclave;
mod key_file;
pub mod paired;
pub mod remote;
pub mod runtime;

use agent_client_protocol::Builder;
use agent_client_protocol::ConnectTo;
use agent_client_protocol::ConnectionTo;
use agent_client_protocol::Error;
use agent_client_protocol::ErrorCode;
use agent_client_protocol::JsonRpcRequest;
use tokio::sync::mpsc;
use tokio::sync::oneshot;
use tokio::task::JoinHandle;
use weave_host_protocol::Host;
use weave_host_protocol::HostClient;
use weave_host_protocol::VersionRange;
use weave_host_protocol::agents::UpdateAvailableNotification;
use weave_host_protocol::devices::NewDevice;
use weave_host_protocol::devices::auth_message;
use weave_host_protocol::errors;
use weave_host_protocol::events::AgentNoticeNotification;
use weave_host_protocol::events::ElicitationCompletedNotification;
use weave_host_protocol::events::ThreadChangedNotification;
use weave_host_protocol::events::ThreadEventNotification;
use weave_host_protocol::hello::Auth;
use weave_host_protocol::hello::ChallengeRequest;
use weave_host_protocol::hello::ClientCapabilities;
use weave_host_protocol::hello::ClientId;
use weave_host_protocol::hello::ClientInfo;
use weave_host_protocol::hello::HelloRequest;
use weave_host_protocol::hello::HelloResponse;
use weave_host_protocol::pending::PendingAddedNotification;
use weave_host_protocol::pending::PendingChangedNotification;
use weave_host_protocol::pending::PendingResolvedNotification;
use weave_host_protocol::sessions::SessionEndedNotification;
use weave_host_protocol::sessions::SessionUpdatedNotification;
use weave_host_protocol::terminals::TerminalRemovedNotification;
use weave_host_protocol::terminals::TerminalUpdatedNotification;
use weave_host_protocol::threads::AttachThreadRequest;
use weave_host_protocol::threads::CreateThreadRequest;
use weave_host_protocol::threads::Replay;
use weave_host_protocol::threads::ThreadRemovedNotification;
use weave_host_protocol::threads::ThreadState;
use weave_host_protocol::threads::ThreadUpdatedNotification;
use weave_host_protocol::tools::HostCallNotification;
use weave_host_protocol::tools::ToolCallCancelledNotification;
use weave_host_protocol::tools::ToolCallNotification;
use weave_host_protocol::worktrees::CloneRepositoryProgressNotification;

pub use crate::remote::Credentials;

/// Everything the Host sends, in order.
#[derive(Debug)]
pub enum HostEvent {
    /// A journaled event of a thread this client is attached to.
    Event(Box<ThreadEventNotification>),
    Changed(ThreadChangedNotification),
    PendingAdded(Box<PendingAddedNotification>),
    PendingChanged(PendingChangedNotification),
    PendingResolved(PendingResolvedNotification),
    ElicitationCompleted(ElicitationCompletedNotification),
    /// What an attached thread's agent told the person outside the conversation; not journaled.
    AgentNotice(AgentNoticeNotification),
    /// A newer version of an attached thread's agent is out.
    UpdateAvailable(UpdateAvailableNotification),
    /// A thread appeared or changed, while this client watches the Host's threads.
    ThreadUpdated(Box<ThreadUpdatedNotification>),
    /// A thread went away, while this client watches the Host's threads.
    ThreadRemoved(ThreadRemovedNotification),
    /// A terminal started or changed, in a scope this client watches.
    TerminalUpdated(Box<TerminalUpdatedNotification>),
    /// A terminal ended, in a scope this client watches.
    TerminalRemoved(TerminalRemovedNotification),
    /// A Session was made or its layout set, while this client watches it.
    SessionUpdated(Box<SessionUpdatedNotification>),
    /// A Session ended, while this client watches it.
    SessionEnded(SessionEndedNotification),
    /// A thread's agent called a tool this service declared (`service/toolCall`); answer it
    /// with `service/answerTool`.
    ToolCall(Box<ToolCallNotification>),
    /// A thread's agent called a Host tool naming another Host, and this service said it
    /// reaches the person's Hosts (`service/hostCall`); answer it with `service/answerTool`.
    HostCall(Box<HostCallNotification>),
    /// The agent stopped waiting for a call to this service.
    ToolCallCancelled(ToolCallCancelledNotification),
    /// Progress while a `repos/clone` request is running on the Host.
    CloneProgress(CloneRepositoryProgressNotification),
    /// The answer to [`HostHandle::open`], ahead of the events that follow it.
    Opened {
        tag: u64,
        result: Result<Box<OpenedThread>, Error>,
    },
    /// The connection ended. Carries the reason unless it closed cleanly.
    Disconnected(Option<Error>),
}

/// A thread opened by [`HostHandle::open`], with this client attached.
#[derive(Clone, Debug)]
pub struct OpenedThread {
    pub state: ThreadState,
    /// What the replay that follows covers; none for a new thread.
    pub replay: Option<Replay>,
}

/// A thread to open: a new one, or one by id.
#[derive(Clone, Debug)]
pub enum Open {
    Create(CreateThreadRequest),
    Attach(AttachThreadRequest),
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
    events: mpsc::UnboundedSender<HostEvent>,
    hello: HelloResponse,
}

impl HostConnection {
    /// Connect over `transport` and say hello as `client`, authenticating as a local client.
    pub async fn connect(
        transport: impl ConnectTo<HostClient> + 'static,
        client: ClientInfo,
        capabilities: ClientCapabilities,
    ) -> Result<(Self, mpsc::UnboundedReceiver<HostEvent>), ConnectError> {
        Self::connect_with(transport, client, capabilities, Credentials::Local).await
    }

    /// Connect over `transport` and say hello as `client` with `credentials`: a paired
    /// device answers the Host's challenge first.
    pub async fn connect_with(
        transport: impl ConnectTo<HostClient> + 'static,
        client: ClientInfo,
        capabilities: ClientCapabilities,
        credentials: Credentials,
    ) -> Result<(Self, mpsc::UnboundedReceiver<HostEvent>), ConnectError> {
        let (events, mut event_rx) = mpsc::unbounded_channel();
        let on_event = events.clone();
        let on_changed = events.clone();
        let on_added = events.clone();
        let on_pending_changes = events.clone();
        let on_resolved = events.clone();
        let on_completed = events.clone();
        let on_notice = events.clone();
        let on_update = events.clone();
        let on_thread_updated = events.clone();
        let on_thread_removed = events.clone();
        let on_terminal_updated = events.clone();
        let on_terminal_removed = events.clone();
        let on_session_updated = events.clone();
        let on_session_ended = events.clone();
        let on_tool_call = events.clone();
        let on_tool_call_cancelled = events.clone();
        let on_host_call = events.clone();
        let on_clone_progress = events.clone();
        // Handlers run inside the dispatch loop, in the order messages arrived; each only
        // passes its message on.
        let builder = Builder::new(HostClient)
            .name("weave-host-client")
            .on_receive_notification(
                async move |notification: ThreadEventNotification, _cx| {
                    let _ = on_event.send(HostEvent::Event(Box::new(notification)));
                    Ok(())
                },
                agent_client_protocol::on_receive_notification!(),
            )
            .on_receive_notification(
                async move |notification: ThreadChangedNotification, _cx| {
                    let _ = on_changed.send(HostEvent::Changed(notification));
                    Ok(())
                },
                agent_client_protocol::on_receive_notification!(),
            )
            .on_receive_notification(
                async move |notification: PendingAddedNotification, _cx| {
                    let _ = on_added.send(HostEvent::PendingAdded(Box::new(notification)));
                    Ok(())
                },
                agent_client_protocol::on_receive_notification!(),
            )
            .on_receive_notification(
                async move |notification: PendingChangedNotification, _cx| {
                    let _ = on_pending_changes.send(HostEvent::PendingChanged(notification));
                    Ok(())
                },
                agent_client_protocol::on_receive_notification!(),
            )
            .on_receive_notification(
                async move |notification: PendingResolvedNotification, _cx| {
                    let _ = on_resolved.send(HostEvent::PendingResolved(notification));
                    Ok(())
                },
                agent_client_protocol::on_receive_notification!(),
            )
            .on_receive_notification(
                async move |notification: AgentNoticeNotification, _cx| {
                    let _ = on_notice.send(HostEvent::AgentNotice(notification));
                    Ok(())
                },
                agent_client_protocol::on_receive_notification!(),
            )
            .on_receive_notification(
                async move |notification: ElicitationCompletedNotification, _cx| {
                    let _ = on_completed.send(HostEvent::ElicitationCompleted(notification));
                    Ok(())
                },
                agent_client_protocol::on_receive_notification!(),
            )
            .on_receive_notification(
                async move |notification: UpdateAvailableNotification, _cx| {
                    let _ = on_update.send(HostEvent::UpdateAvailable(notification));
                    Ok(())
                },
                agent_client_protocol::on_receive_notification!(),
            )
            .on_receive_notification(
                async move |notification: ThreadUpdatedNotification, _cx| {
                    let _ =
                        on_thread_updated.send(HostEvent::ThreadUpdated(Box::new(notification)));
                    Ok(())
                },
                agent_client_protocol::on_receive_notification!(),
            )
            .on_receive_notification(
                async move |notification: ThreadRemovedNotification, _cx| {
                    let _ = on_thread_removed.send(HostEvent::ThreadRemoved(notification));
                    Ok(())
                },
                agent_client_protocol::on_receive_notification!(),
            )
            .on_receive_notification(
                async move |notification: TerminalUpdatedNotification, _cx| {
                    let _ = on_terminal_updated
                        .send(HostEvent::TerminalUpdated(Box::new(notification)));
                    Ok(())
                },
                agent_client_protocol::on_receive_notification!(),
            )
            .on_receive_notification(
                async move |notification: TerminalRemovedNotification, _cx| {
                    let _ = on_terminal_removed.send(HostEvent::TerminalRemoved(notification));
                    Ok(())
                },
                agent_client_protocol::on_receive_notification!(),
            )
            .on_receive_notification(
                async move |notification: SessionUpdatedNotification, _cx| {
                    let _ =
                        on_session_updated.send(HostEvent::SessionUpdated(Box::new(notification)));
                    Ok(())
                },
                agent_client_protocol::on_receive_notification!(),
            )
            .on_receive_notification(
                async move |notification: SessionEndedNotification, _cx| {
                    let _ = on_session_ended.send(HostEvent::SessionEnded(notification));
                    Ok(())
                },
                agent_client_protocol::on_receive_notification!(),
            )
            .on_receive_notification(
                async move |notification: ToolCallNotification, _cx| {
                    let _ = on_tool_call.send(HostEvent::ToolCall(Box::new(notification)));
                    Ok(())
                },
                agent_client_protocol::on_receive_notification!(),
            )
            .on_receive_notification(
                async move |notification: HostCallNotification, _cx| {
                    let _ = on_host_call.send(HostEvent::HostCall(Box::new(notification)));
                    Ok(())
                },
                agent_client_protocol::on_receive_notification!(),
            )
            .on_receive_notification(
                async move |notification: ToolCallCancelledNotification, _cx| {
                    let _ = on_tool_call_cancelled.send(HostEvent::ToolCallCancelled(notification));
                    Ok(())
                },
                agent_client_protocol::on_receive_notification!(),
            )
            .on_receive_notification(
                async move |notification: CloneRepositoryProgressNotification, _cx| {
                    let _ = on_clone_progress.send(HostEvent::CloneProgress(notification));
                    Ok(())
                },
                agent_client_protocol::on_receive_notification!(),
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
        let hello = match say_hello(&cx, client, capabilities, credentials).await {
            Ok(hello) => hello,
            Err(error) => {
                let _ = shutdown.send(());
                let _ = driver.await;
                return Err(error);
            }
        };
        Ok((
            Self {
                handle: HostHandle { cx, events, hello },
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
    capabilities: ClientCapabilities,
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
                .block_task()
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
        capabilities,
    };
    cx.send_request(request)
        .block_task()
        .await
        .map_err(hello_failed)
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
    // A Host from before this protocol answers nothing but ACP.
    if error.code == ErrorCode::METHOD_NOT_FOUND {
        return ConnectError::Incompatible(
            "the running weave Host is older than this weave; restart it with `weave daemon \
             restart`"
                .to_owned(),
        );
    }
    ConnectError::Refused(error)
}

impl HostHandle {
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
        self.cx.send_request(request).block_task().await
    }

    /// Open a thread; the answer arrives as [`HostEvent::Opened`] with `tag`, in order with
    /// the thread's events.
    pub fn open(&self, open: Open, tag: u64) -> Result<(), Error> {
        let events = self.events.clone();
        match open {
            Open::Create(request) => {
                self.cx
                    .send_request(request)
                    .on_receiving_result(async move |result| {
                        let result = result.map(|state| {
                            Box::new(OpenedThread {
                                state,
                                replay: None,
                            })
                        });
                        let _ = events.send(HostEvent::Opened { tag, result });
                        Ok(())
                    })
            }
            Open::Attach(request) => {
                self.cx
                    .send_request(request)
                    .on_receiving_result(async move |result| {
                        let result = result.map(|attached| {
                            Box::new(OpenedThread {
                                state: attached.state,
                                replay: Some(attached.replay),
                            })
                        });
                        let _ = events.send(HostEvent::Opened { tag, result });
                        Ok(())
                    })
            }
        }
    }
}
