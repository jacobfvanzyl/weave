use std::collections::BTreeMap;
use std::collections::HashMap;
use std::sync::Arc;
use std::sync::Mutex;
use std::sync::OnceLock;
use std::sync::atomic::AtomicU64;
use std::sync::atomic::Ordering;

use agent_client_protocol::AcpAgent;
use agent_client_protocol::Agent;
use agent_client_protocol::Client;
use agent_client_protocol::ConnectTo;
use agent_client_protocol::Error;
use agent_client_protocol::Handled;
use agent_client_protocol::LineDirection;
use agent_client_protocol::RequestCancellation;
use agent_client_protocol::UntypedMessage;
use agent_client_protocol::v1::ConnectionTo;
use agent_client_protocol::v1::schema::AuthCapabilities;
use agent_client_protocol::v1::schema::BooleanConfigOptionCapabilities;
use agent_client_protocol::v1::schema::ClientCapabilities;
use agent_client_protocol::v1::schema::ClientSessionCapabilities;
use agent_client_protocol::v1::schema::CompactionCapabilities;
use agent_client_protocol::v1::schema::CompleteElicitationNotification;
use agent_client_protocol::v1::schema::CreateElicitationRequest;
use agent_client_protocol::v1::schema::CreateTerminalRequest;
use agent_client_protocol::v1::schema::ElicitationCapabilities;
use agent_client_protocol::v1::schema::ElicitationFormCapabilities;
use agent_client_protocol::v1::schema::ElicitationId;
use agent_client_protocol::v1::schema::ElicitationMode;
use agent_client_protocol::v1::schema::ElicitationUrlCapabilities;
use agent_client_protocol::v1::schema::FileSystemCapabilities;
use agent_client_protocol::v1::schema::KillTerminalRequest;
use agent_client_protocol::v1::schema::McpError;
use agent_client_protocol::v1::schema::MessageMcpNotification;
use agent_client_protocol::v1::schema::MessageMcpRequest;
use agent_client_protocol::v1::schema::MessageMcpResponse;
use agent_client_protocol::v1::schema::Meta;
use agent_client_protocol::v1::schema::NoticeCapabilities;
use agent_client_protocol::v1::schema::PromptResponse;
use agent_client_protocol::v1::schema::ReadTextFileRequest;
use agent_client_protocol::v1::schema::ReleaseTerminalRequest;
use agent_client_protocol::v1::schema::RequestPermissionRequest;
use agent_client_protocol::v1::schema::SessionConfigOptionsCapabilities;
use agent_client_protocol::v1::schema::SessionId;
use agent_client_protocol::v1::schema::SessionNotification;
use agent_client_protocol::v1::schema::SubagentCapabilities;
use agent_client_protocol::v1::schema::TerminalExitStatus;
use agent_client_protocol::v1::schema::TerminalId;
use agent_client_protocol::v1::schema::TerminalOutputRequest;
use agent_client_protocol::v1::schema::WaitForTerminalExitRequest;
use agent_client_protocol::v1::schema::WriteTextFileRequest;
use tokio::sync::mpsc;
use tokio::sync::oneshot;
use tokio::task::JoinHandle;

use crate::AgentHandle;
use crate::AgentSpec;
use crate::ElicitationRequest;
use crate::PermissionRequest;
use crate::ProtocolTrace;
use crate::RequestKey;
use crate::SteerOutcome;
use crate::Traces;
use crate::exit::AgentExit;
use crate::exit::StderrTail;
use crate::fs;
use crate::mcp::McpCall;
use crate::mcp::McpNotifier;
use crate::mcp::McpOutcome;
use crate::mcp::McpProvider;
use crate::subagent_compat;
use crate::terminal_meta;
use crate::terminals::Terminals;

/// Everything an agent sends, in the order the connection received it.
pub enum AgentEvent {
    /// A `session/update` notification.
    SessionUpdate(SessionNotification),
    /// A `session/request_permission` request awaiting an answer.
    PermissionRequested(PermissionRequest),
    /// An `elicitation/create` request awaiting the user.
    ElicitationRequested(ElicitationRequest),
    /// `elicitation/complete`: an accepted URL elicitation's external step finished.
    ElicitationCompleted(ElicitationId),
    /// The agent withdrew a pending permission or elicitation request with
    /// `$/cancel_request`; answer it with `withdrawn()` and stop showing it.
    RequestWithdrawn(RequestKey),
    /// The response to a prompt sent with [`AgentHandle::prompt`]. Updates
    /// the agent sent before responding are always delivered first.
    TurnEnded {
        session_id: SessionId,
        result: Result<PromptResponse, Error>,
    },
    /// The answer to a message sent with [`AgentHandle::steer`], with its `tag`. Updates the
    /// agent sent before answering are always delivered first.
    Steered {
        session_id: SessionId,
        tag: u64,
        result: Result<SteerOutcome, Error>,
    },
    /// New output from a command the agent started with `terminal/create`, or from one it
    /// runs itself and reports through the terminal output extension (see `terminal_meta`).
    TerminalOutput {
        terminal_id: TerminalId,
        text: String,
    },
    /// A command the agent started has exited.
    TerminalExited {
        terminal_id: TerminalId,
        status: TerminalExitStatus,
    },
    /// The connection ended. Carries the reason unless the agent closed it cleanly.
    Disconnected(Option<Error>),
}

/// Which client capabilities this connection offers the agent.
///
/// Only advertised services are answered; the agent must not call the others, and if it
/// does it gets "method not found".
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub struct ClientOptions {
    pub read_files: bool,
    pub write_files: bool,
    pub terminals: bool,
    /// Form and URL elicitation.
    pub elicitation: bool,
    /// Whether the client can rerun the agent's command interactively for `terminal` sign-in.
    pub terminal_auth: bool,
    /// Context compaction updates (`compaction_update`, `compaction_summary_chunk`); without
    /// them agents describe compaction in ordinary output.
    pub compaction: bool,
    /// Notices (`notice`): what an agent tells the person outside its own messages, such as
    /// a limit it is near; without them agents may say it in a message.
    pub notices: bool,
    /// Subagent sessions (`subagent_update`, session-directed messages, and the children's
    /// own updates), from ACP's draft Subagent Sessions RFD; without them agents report
    /// subagent work through the parent session.
    pub subagents: bool,
}

impl Default for ClientOptions {
    fn default() -> Self {
        Self {
            read_files: true,
            write_files: true,
            terminals: true,
            elicitation: true,
            terminal_auth: false,
            compaction: true,
            notices: true,
            subagents: true,
        }
    }
}

impl ClientOptions {
    pub(crate) fn capabilities(self) -> ClientCapabilities {
        let elicitation = self.elicitation.then(|| {
            ElicitationCapabilities::new()
                .form(ElicitationFormCapabilities::new())
                .url(ElicitationUrlCapabilities::new())
        });
        ClientCapabilities::new()
            .fs(FileSystemCapabilities::new()
                .read_text_file(self.read_files)
                .write_text_file(self.write_files))
            .terminal(self.terminals)
            .auth(AuthCapabilities::new().terminal(self.terminal_auth))
            .elicitation(elicitation)
            .session(
                ClientSessionCapabilities::new()
                    .config_options(
                        SessionConfigOptionsCapabilities::new()
                            .boolean(BooleanConfigOptionCapabilities::new()),
                    )
                    .compaction(self.compaction.then(CompactionCapabilities::new))
                    .notices(self.notices.then(NoticeCapabilities::new)),
            )
            .subagents(self.subagents.then(SubagentCapabilities::new))
            .meta(terminal_output_meta())
    }
}

/// `_meta` asking agents for their own commands' output as appended chunks.
fn terminal_output_meta() -> Meta {
    let mut meta = Meta::new();
    meta.insert(crate::CHECKPOINT.to_owned(), true.into());
    meta.insert(terminal_meta::CAPABILITY.to_owned(), true.into());
    meta
}

#[derive(Debug, thiserror::Error)]
pub enum SpawnError {
    #[error("agent failed to start: {0}")]
    Start(Error),
    #[error("agent exited before the connection was established{}", .0.details())]
    Exited(AgentExit),
}

/// Once the driver finishes, the disconnect is its last event, even if the agent
/// sent notifications before the SDK handed us the connection.
fn disconnect_error(events: &mut mpsc::UnboundedReceiver<AgentEvent>) -> Option<Error> {
    while let Ok(event) = events.try_recv() {
        if let AgentEvent::Disconnected(error) = event {
            return error;
        }
    }
    None
}

/// One ACP v1 connection to an agent. Dereferences to its [`AgentHandle`].
pub struct AgentConnection {
    handle: AgentHandle,
    shutdown: oneshot::Sender<()>,
    driver: JoinHandle<()>,
    /// The last lines the agent's process wrote to stderr; empty for other transports.
    stderr: StderrTail,
}

/// Report a user-facing request as withdrawn if the agent cancels it before it is answered.
async fn watch_withdrawal(
    cancellation: RequestCancellation,
    answered: oneshot::Receiver<()>,
    key: RequestKey,
    events: mpsc::UnboundedSender<AgentEvent>,
) -> Result<(), Error> {
    tokio::select! {
        () = cancellation.cancelled() => {
            let _ = events.send(AgentEvent::RequestWithdrawn(key));
        }
        _ = answered => {}
    }
    Ok(())
}

impl std::ops::Deref for AgentConnection {
    type Target = AgentHandle;

    fn deref(&self) -> &AgentHandle {
        &self.handle
    }
}

impl AgentConnection {
    /// Launch the agent process and connect to it. Nothing is sent until `initialize`.
    pub async fn spawn(
        spec: &AgentSpec,
        trace: Option<ProtocolTrace>,
        options: ClientOptions,
    ) -> Result<(Self, mpsc::UnboundedReceiver<AgentEvent>), SpawnError> {
        // A spawned agent's command can be rerun interactively for terminal sign-in.
        let options = ClientOptions {
            terminal_auth: true,
            ..options
        };
        let traces = Traces::default();
        if let Some(trace) = trace {
            traces.add(0, trace);
        }
        Self::spawn_exactly(spec, Arc::new(traces), options).await
    }

    /// [`Self::spawn`], advertising exactly `options`, and tracing into whatever `traces`
    /// holds as it changes: for the weave Host, which offers an agent what its configuration
    /// offers, terminal sign-in included, and traces for each client that asks.
    pub async fn spawn_exactly(
        spec: &AgentSpec,
        traces: Arc<Traces>,
        options: ClientOptions,
    ) -> Result<(Self, mpsc::UnboundedReceiver<AgentEvent>), SpawnError> {
        let (agent, stderr) = Self::process_transport(spec, traces);
        // Its terminals start in the environment it does.
        Self::connect_with_stderr(agent, options, spec.env.clone(), stderr).await
    }

    fn process_transport(spec: &AgentSpec, traces: Arc<Traces>) -> (AcpAgent, StderrTail) {
        let stderr = StderrTail::default();
        let tail = stderr.clone();
        let agent = AcpAgent::new(spec.to_config()).with_debug(move |line, direction| {
            if matches!(direction, LineDirection::Stderr) {
                tracing::debug!(target: "agent_stderr", "{line}");
                tail.push(line);
            }
            traces.record(direction, line);
        });
        (agent, stderr)
    }

    /// Connect over any transport, such as an in-process agent in tests.
    pub async fn connect(
        transport: impl ConnectTo<Client> + 'static,
        options: ClientOptions,
    ) -> Result<(Self, mpsc::UnboundedReceiver<AgentEvent>), SpawnError> {
        Self::connect_in(transport, options, BTreeMap::new()).await
    }

    /// [`Self::connect`], starting the commands the agent runs in client terminals with
    /// `environment` over this process's own: what the agent itself was started with.
    pub async fn connect_in(
        transport: impl ConnectTo<Client> + 'static,
        options: ClientOptions,
        environment: BTreeMap<String, String>,
    ) -> Result<(Self, mpsc::UnboundedReceiver<AgentEvent>), SpawnError> {
        Self::connect_with_stderr(transport, options, environment, StderrTail::default()).await
    }

    async fn connect_with_stderr(
        transport: impl ConnectTo<Client> + 'static,
        options: ClientOptions,
        environment: BTreeMap<String, String>,
        stderr: StderrTail,
    ) -> Result<(Self, mpsc::UnboundedReceiver<AgentEvent>), SpawnError> {
        let (events, mut event_rx) = mpsc::unbounded_channel();
        let session_dirs = Arc::new(Mutex::new(HashMap::new()));
        let terminals = Arc::new(Terminals::new(
            events.clone(),
            Arc::clone(&session_dirs),
            environment,
        ));

        let notifications = events.clone();
        let earlier_drafts = events.clone();
        let permissions = events.clone();
        let elicitations = events.clone();
        let keys = Arc::new(AtomicU64::new(1));
        let permission_keys = Arc::clone(&keys);
        let elicitation_keys = keys;
        let completions = events.clone();
        let create = Arc::clone(&terminals);
        let output = Arc::clone(&terminals);
        let wait = Arc::clone(&terminals);
        let kill = Arc::clone(&terminals);
        let release = terminals;
        let providers: Arc<OnceLock<Arc<dyn McpProvider>>> = Arc::new(OnceLock::new());
        let mcp = Arc::clone(&providers);
        let builder = Client
            .v1()
            .name("weave")
            // Before the typed handler, which rejects them: subagent updates in the earlier
            // draft that today's adapters still send, read as the current draft's.
            .on_receive_notification(
                async move |message: UntypedMessage, cx| {
                    let Some(updates) =
                        subagent_compat::translate(&message.method, &message.params)
                    else {
                        return Ok(Handled::No {
                            message: (message, cx),
                            retry: false,
                        });
                    };
                    for notification in updates {
                        let _ = earlier_drafts.send(AgentEvent::SessionUpdate(notification));
                    }
                    Ok(Handled::Yes)
                },
                agent_client_protocol::on_receive_notification!(),
            )
            .on_receive_notification(
                async move |notification: SessionNotification, _cx| {
                    // Output of commands the agent runs itself arrives in `_meta`; deliver it
                    // first, so a tool call this update finishes already has it.
                    for event in terminal_meta::terminal_events(&notification.update) {
                        let _ = notifications.send(event);
                    }
                    let _ = notifications.send(AgentEvent::SessionUpdate(notification));
                    Ok(())
                },
                agent_client_protocol::on_receive_notification!(),
            )
            .on_receive_request(
                async move |request: RequestPermissionRequest, responder, cx| {
                    let key = RequestKey(permission_keys.fetch_add(1, Ordering::Relaxed));
                    let (answered, done) = oneshot::channel();
                    let cancellation = responder.cancellation();
                    let pending = PermissionRequest {
                        key,
                        request,
                        responder: Some(responder),
                        _answered: answered,
                    };
                    if let Err(mpsc::error::SendError(AgentEvent::PermissionRequested(pending))) =
                        permissions.send(AgentEvent::PermissionRequested(pending))
                    {
                        // Nobody is listening any more, so nobody can answer.
                        return pending.cancel();
                    }
                    cx.spawn(watch_withdrawal(
                        cancellation,
                        done,
                        key,
                        permissions.clone(),
                    ))
                },
                agent_client_protocol::on_receive_request!(),
            )
            .on_receive_request(
                async move |request: CreateElicitationRequest, responder, cx| {
                    if !options.elicitation {
                        return responder.respond_with_error(Error::method_not_found());
                    }
                    // Only the advertised form and URL modes are accepted.
                    if !matches!(
                        request.mode,
                        ElicitationMode::Form(_) | ElicitationMode::Url(_)
                    ) {
                        return responder.respond_with_error(
                            Error::invalid_params().data("unsupported elicitation mode"),
                        );
                    }
                    let key = RequestKey(elicitation_keys.fetch_add(1, Ordering::Relaxed));
                    let (answered, done) = oneshot::channel();
                    let cancellation = responder.cancellation();
                    let pending = ElicitationRequest {
                        key,
                        request,
                        responder: Some(responder),
                        _answered: answered,
                    };
                    if let Err(mpsc::error::SendError(AgentEvent::ElicitationRequested(pending))) =
                        elicitations.send(AgentEvent::ElicitationRequested(pending))
                    {
                        return pending.cancel();
                    }
                    cx.spawn(watch_withdrawal(
                        cancellation,
                        done,
                        key,
                        elicitations.clone(),
                    ))
                },
                agent_client_protocol::on_receive_request!(),
            )
            .on_receive_notification(
                async move |notification: CompleteElicitationNotification, _cx| {
                    let _ = completions.send(AgentEvent::ElicitationCompleted(
                        notification.elicitation_id,
                    ));
                    Ok(())
                },
                agent_client_protocol::on_receive_notification!(),
            )
            // Handlers run inside the dispatch loop, so file I/O and waiting move to tasks.
            .on_receive_request(
                async move |request: ReadTextFileRequest, responder, cx| {
                    if !options.read_files {
                        return responder.respond_with_error(Error::method_not_found());
                    }
                    let cancellation = responder.cancellation();
                    cx.spawn(async move {
                        let read = cancellation.run_until_cancelled(fs::read_text_file(request));
                        responder.respond_with_result(read.await)
                    })
                },
                agent_client_protocol::on_receive_request!(),
            )
            .on_receive_request(
                async move |request: WriteTextFileRequest, responder, cx| {
                    if !options.write_files {
                        return responder.respond_with_error(Error::method_not_found());
                    }
                    let cancellation = responder.cancellation();
                    cx.spawn(async move {
                        let write = cancellation.run_until_cancelled(fs::write_text_file(request));
                        responder.respond_with_result(write.await)
                    })
                },
                agent_client_protocol::on_receive_request!(),
            )
            .on_receive_request(
                async move |request: CreateTerminalRequest, responder, _cx| {
                    if !options.terminals {
                        return responder.respond_with_error(Error::method_not_found());
                    }
                    responder.respond_with_result(create.create(request))
                },
                agent_client_protocol::on_receive_request!(),
            )
            .on_receive_request(
                async move |request: TerminalOutputRequest, responder, _cx| {
                    responder.respond_with_result(output.output(&request))
                },
                agent_client_protocol::on_receive_request!(),
            )
            .on_receive_request(
                async move |request: WaitForTerminalExitRequest, responder, cx| match wait
                    .wait_for_exit(&request)
                {
                    Ok(exited) => {
                        let cancellation = responder.cancellation();
                        cx.spawn(async move {
                            let exited = cancellation.run_until_cancelled(exited);
                            responder.respond_with_result(exited.await)
                        })
                    }
                    Err(error) => responder.respond_with_error(error),
                },
                agent_client_protocol::on_receive_request!(),
            )
            .on_receive_request(
                async move |request: KillTerminalRequest, responder, _cx| {
                    responder.respond_with_result(kill.kill(&request))
                },
                agent_client_protocol::on_receive_request!(),
            )
            .on_receive_request(
                async move |request: ReleaseTerminalRequest, responder, _cx| {
                    responder.respond_with_result(release.release(&request))
                },
                agent_client_protocol::on_receive_request!(),
            )
            // MCP-over-ACP: a request for an MCP server this client declared with `"type":
            // "acp"`, answered by the provider the connection's owner installed.
            .on_receive_request(
                async move |request: MessageMcpRequest, responder, cx| {
                    let Some(provider) = mcp.get().cloned() else {
                        return responder.respond(MessageMcpResponse::error(McpError::new(
                            -32601,
                            "this client provides no MCP servers",
                        )));
                    };
                    let MessageMcpRequest {
                        server_id,
                        request_id,
                        method,
                        params,
                        ..
                    } = request;
                    let call = McpCall {
                        server: server_id.0.to_string(),
                        request: request_id.0.to_string().into(),
                        method,
                        params,
                    };
                    let agent = cx.clone();
                    let notifier = McpNotifier::new(move |method, params| {
                        let notification = MessageMcpNotification::new(
                            server_id.clone(),
                            request_id.clone(),
                            method,
                        )
                        .params(params);
                        let _ = agent.send_notification(notification);
                    });
                    let cancellation = responder.cancellation();
                    let cancelled = Box::pin(async move { cancellation.cancelled().await });
                    cx.spawn(async move {
                        match provider.call(call, notifier, cancelled).await {
                            McpOutcome::Result(result) => {
                                responder.respond(MessageMcpResponse::success(result))
                            }
                            McpOutcome::Error(error) => {
                                responder.respond(MessageMcpResponse::error(error))
                            }
                            McpOutcome::Cancelled => {
                                responder.respond_with_error(Error::request_cancelled())
                            }
                        }
                    })
                },
                agent_client_protocol::on_receive_request!(),
            );

        let (cx_tx, cx_rx) = oneshot::channel();
        let (shutdown, shutdown_rx) = oneshot::channel::<()>();
        let disconnected = events.clone();
        let driver = tokio::spawn(async move {
            let result = builder
                .connect_with(transport, async move |cx: ConnectionTo<Agent>| {
                    let closed = cx.clone();
                    let _ = cx_tx.send(cx);
                    tokio::select! {
                        _ = shutdown_rx => {}
                        () = closed.incoming_closed() => {}
                    }
                    Ok(())
                })
                .await;
            let _ = disconnected.send(AgentEvent::Disconnected(result.err()));
        });

        match cx_rx.await {
            Ok(cx) => Ok((
                Self {
                    handle: AgentHandle::new(cx, options, events, session_dirs, providers),
                    shutdown,
                    driver,
                    stderr,
                },
                event_rx,
            )),
            // The SDK's process driver can finish before connect_with runs its
            // foreground. Report that exit just like one during initialize.
            Err(_) => {
                let _ = driver.await;
                let error = disconnect_error(&mut event_rx);
                let exit = stderr.exit(error.as_ref());
                match error {
                    Some(error) if exit.status.is_none() => Err(SpawnError::Start(error)),
                    _ => Err(SpawnError::Exited(exit)),
                }
            }
        }
    }

    pub fn handle(&self) -> AgentHandle {
        self.handle.clone()
    }

    /// Close the connection, terminate the agent's process group and any commands it started.
    pub async fn shutdown(self) {
        let _ = self.shutdown.send(());
        let _ = self.driver.await;
    }

    /// [`Self::shutdown`] a connection the agent closed, as when a request failed with
    /// [`agent_client_protocol::is_incoming_transport_closed`] or
    /// [`agent_client_protocol::is_connection_terminated`], and say how its process ended:
    /// the exit status from the connection's last event in `events`, and its last stderr lines.
    pub async fn exited(self, events: &mut mpsc::UnboundedReceiver<AgentEvent>) -> AgentExit {
        let stderr = self.stderr.clone();
        self.shutdown().await;
        stderr.exit(disconnect_error(events).as_ref())
    }
}

#[cfg(all(test, unix))]
mod tests {
    use agent_client_protocol::Channel;

    use super::*;

    struct AlreadyExited(Error);

    impl ConnectTo<Client> for AlreadyExited {
        async fn connect_to(self, _client: impl ConnectTo<Agent>) -> Result<(), Error> {
            Err(self.0)
        }
    }

    #[tokio::test]
    async fn an_exit_before_the_connection_runs_keeps_the_process_diagnostics() {
        // Finish a real SDK process driver first. Its error is then ready on the first
        // poll, before connect_with can hand the connection to the caller.
        let spec = AgentSpec::new(
            "/bin/sh",
            ["-c", "echo starting >&2; echo gone >&2; exit 127"],
        );
        let (agent, stderr) = AgentConnection::process_transport(&spec, Arc::default());
        let (channel, _peer) = Channel::duplex();
        let error = ConnectTo::<Client>::connect_to(agent, channel)
            .await
            .expect_err("the process failed");
        let result = AgentConnection::connect_with_stderr(
            AlreadyExited(error),
            ClientOptions::default(),
            BTreeMap::new(),
            stderr,
        )
        .await;
        let Err(error) = result else {
            panic!("the driver should have exited before connection");
        };
        assert!(error.to_string().ends_with("(exit 127)\nstarting\ngone"));
        let SpawnError::Exited(exit) = error else {
            panic!("the agent ran: {error:?}");
        };
        assert_eq!(exit.status.as_deref(), Some("exit 127"));
        assert_eq!(exit.stderr, ["starting", "gone"]);
    }

    #[tokio::test]
    async fn a_command_that_cannot_be_started_is_still_a_launch_error() {
        let spec = AgentSpec::new("/dev/null/no-such-agent", ["--acp"]);
        let result = AgentConnection::spawn(&spec, None, ClientOptions::default()).await;
        assert!(matches!(result, Err(SpawnError::Start(_))));
    }
}
