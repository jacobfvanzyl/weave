//! The Host MCP server, `weave`, which every thread's agent gets (ADR 0009). Its tools are
//! client tools, which the client that sent the running turn runs on its device, as a pending
//! request the thread owns, and Host tools, which the Host answers itself (`host_tools`). Agents reach the server one of two ways, both MCP 2026-07-28 and
//! both answered by [`Mcp::handle`]:
//!
//! - over ACP itself (`"type": "acp"`), for agents that advertise `mcpCapabilities.acp`: their
//!   `mcp/message` requests come through `weave-acp-core`'s [`McpProvider`];
//! - otherwise as a stdio server, `weave mcp-bridge`, which relays bytes between the agent and
//!   the Host's MCP socket ([`relay`]), after a token that names the declaration.
//!
//! Every thread setup declares the server afresh, under a new `serverId` or token: a
//! [`Binding`]. It learns its thread's id once the agent has given it, since calls may come
//! before then, and its declaration goes when it's dropped. With the configured servers, it
//! makes up the thread's [`Servers`], whose statuses its clients are shown (WVE-160): the
//! Host's own server is connected once the agent has spoken to it.

use std::collections::HashMap;
use std::path::Path;
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::Mutex;
use std::sync::OnceLock;
use std::sync::Weak;
use std::sync::atomic::AtomicBool;
use std::sync::atomic::AtomicU64;
use std::sync::atomic::Ordering;
use std::time::Duration;

use serde_json::Map;
use serde_json::Value;
use serde_json::json;
use tokio::io::AsyncBufReadExt;
use tokio::io::AsyncRead;
use tokio::io::AsyncWrite;
use tokio::io::AsyncWriteExt;
use tokio::io::BufReader;
use tokio::net::UnixListener;
use tokio::net::UnixStream;
use tokio::sync::mpsc;
use tokio::sync::oneshot;
use tokio::sync::watch;
use weave_acp_core::mcp::BoxFuture;
use weave_acp_core::mcp::MCP_PROTOCOL_VERSION;
use weave_acp_core::mcp::McpCall;
use weave_acp_core::mcp::McpNotifier;
use weave_acp_core::mcp::McpOutcome;
use weave_acp_core::mcp::McpProvider;
use weave_acp_core::schema::EnvVariable;
use weave_acp_core::schema::McpCapabilities;
use weave_acp_core::schema::McpError;
use weave_acp_core::schema::McpServer;
use weave_acp_core::schema::McpServerAcp;
use weave_acp_core::schema::McpServerStdio;
use weave_agents::config::ConfiguredMcpServer;
use weave_host_protocol::mcp::McpServerSource;
use weave_host_protocol::mcp::McpServerState;
use weave_host_protocol::mcp::McpServerStatus;
use weave_host_protocol::mcp::McpTransport;
use weave_host_protocol::threads::ThreadId;
use weave_host_protocol::tools::ClientToolResult;
use weave_host_protocol::tools::Tool;

use crate::Shared;
use crate::service_tools::Offered;
use crate::socket::Peer;
use crate::thread::ClientToolCall;
use crate::thread::Command;

/// The bridge's environment: where the Host's MCP socket is.
pub const SOCKET_VARIABLE: &str = "WEAVE_MCP_SOCKET";
/// The bridge's environment: the token naming the declaration it serves.
pub const TOKEN_VARIABLE: &str = "WEAVE_MCP_TOKEN";
/// The server's name, as agents see it.
pub const SERVER_NAME: &str = "weave";
/// Codex's opt-in, per stdio server, to MCP 2026-07-28. Set for every agent, since the Host
/// doesn't branch on which agent it runs.
const CODEX_VERSION_VARIABLE: &str = "CODEX_MCP_PROTOCOL_VERSION";
/// How long a tool call waits for the agent to name the thread it's for.
const BIND_WAIT: Duration = Duration::from_secs(30);
/// How long the bridge has to send its token.
const TOKEN_WAIT: Duration = Duration::from_secs(5);
/// How long agents may keep a list: a thread's tools don't change.
const TTL_MS: u64 = 60 * 60 * 1000;
const UNSUPPORTED_PROTOCOL_VERSION: i32 = -32022;
const PARSE_ERROR: i32 = -32700;
const METHOD_NOT_FOUND: i32 = -32601;
const INVALID_PARAMS: i32 = -32602;
const INSTRUCTIONS: &str = "Tools of the weave Host this thread runs in. Client tools, such \
                            as clipboard_write, run on the device of the person who sent the \
                            current turn, and fail when nobody is connected, as in a headless \
                            run. Host tools, such as rename_thread, act on this thread in the \
                            Host and need nobody connected. Joining the person's Hosts to the \
                            Dispatcher and pairing their devices with it (weave hosts, weave \
                            pair, weave devices) is the person's to do: run those commands only \
                            when they ask.";

/// What a client is told when its thread's agent can't use the server.
pub(crate) const REFUSED: &str = "This agent's MCP client predates MCP 2026-07-28, so it can't \
                                  use weave's tools.";

/// One thread setup's declaration of the server.
struct Declared {
    /// What `tools/list` gives: the client tools, then the Host tools, then the services'.
    tools: Vec<Tool>,
    /// Which of them the Host answers itself.
    host_tools: Vec<String>,
    /// The services' tools among them, which the services that declared them answer.
    service_tools: Vec<Offered>,
    /// The thread's id, once the agent has given it.
    thread: watch::Sender<Option<ThreadId>>,
    /// How the agent reaches it.
    transport: McpTransport,
    /// The agent has spoken to it in 2026-07-28.
    connected: AtomicBool,
    /// The agent spoke an MCP revision before 2026-07-28.
    refused: AtomicBool,
    /// Its thread was told so.
    told: AtomicBool,
}

impl Declared {
    /// Only the tool list sent to this agent knows whether private preview is available.
    /// Keep MCP hints off the protocol that also carries client and service declarations.
    fn tool_list(&self) -> Vec<Value> {
        use weave_host_protocol::tools::HTML_PREVIEW;
        use weave_host_protocol::tools::HTML_RENDER;

        let preview = self.host_tools.iter().any(|tool| tool == HTML_PREVIEW);
        self.tools.iter().map(|tool| {
            let mut item = json!(tool);
            if matches!(tool.name.as_str(), HTML_RENDER | HTML_PREVIEW) && self.host_tools.contains(&tool.name) {
                item["_meta"] = json!({ "anthropic/alwaysLoad": true });
                item["annotations"] = json!({
                    "readOnlyHint": tool.name == HTML_PREVIEW, "destructiveHint": false, "openWorldHint": false
                });
                if tool.name == HTML_RENDER {
                    item["description"] = json!(crate::visuals::instructions(&tool.description, preview));
                }
            }
            item
        }).collect()
    }
}

pub(crate) struct Mcp {
    shared: Weak<Shared>,
    /// Declarations, by `serverId` or bridge token.
    declared: Mutex<HashMap<String, Arc<Declared>>>,
    /// Where the bridge connects, once the Host listens there.
    socket: OnceLock<Result<PathBuf, String>>,
    /// A directory made for the socket, removed with the Host.
    made: Mutex<Option<PathBuf>>,
    next_call: AtomicU64,
}

/// A thread setup's declaration of the server, removed when dropped.
pub(crate) struct Binding {
    key: String,
    declared: Arc<Declared>,
    mcp: Weak<Mcp>,
}

impl Binding {
    /// The agent named the thread this declaration serves.
    pub(crate) fn bind(&self, thread_id: &ThreadId) {
        self.declared.thread.send_replace(Some(thread_id.clone()));
        if let Some(mcp) = self.mcp.upgrade() {
            mcp.tell_if_refused(&self.declared);
            if self.declared.connected.load(Ordering::Relaxed) {
                mcp.tell_changed(&self.declared);
            }
        }
    }

    /// How the server is.
    fn status(&self) -> McpServerStatus {
        let (state, reason) = if self.declared.refused.load(Ordering::Relaxed) {
            (McpServerState::Unavailable, Some(REFUSED.to_owned()))
        } else if self.declared.connected.load(Ordering::Relaxed) {
            (McpServerState::Connected, None)
        } else {
            (McpServerState::Declared, None)
        };
        McpServerStatus {
            name: SERVER_NAME.to_owned(),
            source: McpServerSource::Host,
            transport: Some(self.declared.transport),
            state,
            reason,
        }
    }
}

/// The MCP servers one thread setup gives its agent: the Host's own, declared or not, and the
/// configured ones, passed on or skipped.
pub(crate) struct Servers {
    /// The Host's own server's declaration, which goes with the agent's process.
    binding: Option<Binding>,
    /// Why the Host's own server couldn't be declared, when it couldn't.
    undeclared: Option<String>,
    configured: Vec<McpServerStatus>,
}

impl Servers {
    pub(crate) fn new(
        declared: Result<Binding, String>,
        configured: &[ConfiguredMcpServer],
    ) -> Self {
        let (binding, undeclared) = match declared {
            Ok(binding) => (Some(binding), None),
            Err(why) => (None, Some(why)),
        };
        let configured = configured
            .iter()
            .map(|server| match &server.server {
                Ok(declared) => McpServerStatus {
                    name: server.name.clone(),
                    source: McpServerSource::Config,
                    transport: Some(transport(declared)),
                    state: McpServerState::Passed,
                    reason: None,
                },
                Err(why) => McpServerStatus {
                    name: server.name.clone(),
                    source: McpServerSource::Config,
                    transport: None,
                    state: McpServerState::Skipped,
                    reason: Some(why.clone()),
                },
            })
            .collect();
        Self {
            binding,
            undeclared,
            configured,
        }
    }

    /// The agent named the thread these servers serve.
    pub(crate) fn bind(&self, thread_id: &ThreadId) {
        if let Some(binding) = &self.binding {
            binding.bind(thread_id);
        }
    }

    /// Each server's status: the Host's own first, then the configured ones in order.
    pub(crate) fn statuses(&self) -> Vec<McpServerStatus> {
        let own = match (&self.binding, &self.undeclared) {
            (Some(binding), _) => Some(binding.status()),
            (None, Some(why)) => Some(McpServerStatus {
                name: SERVER_NAME.to_owned(),
                source: McpServerSource::Host,
                transport: None,
                state: McpServerState::Unavailable,
                reason: Some(why.clone()),
            }),
            (None, None) => None,
        };
        own.into_iter()
            .chain(self.configured.iter().cloned())
            .collect()
    }
}

/// How the agent reaches `server`.
fn transport(server: &McpServer) -> McpTransport {
    match server {
        McpServer::Stdio(_) => McpTransport::Stdio,
        McpServer::Http(_) => McpTransport::Http,
        McpServer::Sse(_) => McpTransport::Sse,
        McpServer::Acp(_) => McpTransport::Acp,
        _ => McpTransport::Other,
    }
}

impl Drop for Binding {
    fn drop(&mut self) {
        if let Some(mcp) = self.mcp.upgrade() {
            crate::thread::lock(&mcp.declared).remove(&self.key);
        }
    }
}

impl Drop for Mcp {
    fn drop(&mut self) {
        if let Some(dir) = crate::thread::lock(&self.made).take() {
            let _ = std::fs::remove_dir_all(dir);
        }
    }
}

impl Mcp {
    pub(crate) fn new(shared: Weak<Shared>) -> Self {
        Self {
            shared,
            declared: Mutex::new(HashMap::new()),
            socket: OnceLock::new(),
            made: Mutex::new(None),
            next_call: AtomicU64::new(1),
        }
    }

    /// What answers `mcp/message` for the agents this Host starts.
    pub(crate) fn provider(self: &Arc<Self>) -> Arc<dyn McpProvider> {
        Arc::new(Provider(Arc::downgrade(self)))
    }

    /// Declare the server for one thread setup, with `client_tools`, `host_tools` and
    /// `service_tools`: over ACP when the agent takes that, otherwise as the stdio bridge. `Err`
    /// says why it can't be declared.
    pub(crate) fn declare(
        self: &Arc<Self>,
        client_tools: Vec<Tool>,
        host_tools: Vec<Tool>,
        service_tools: Vec<Offered>,
        capabilities: &McpCapabilities,
        bridge: &[String],
    ) -> Result<(McpServer, Binding), String> {
        let key = crate::devices::random_id(32);
        let server = if capabilities.acp {
            McpServer::Acp(McpServerAcp::new(SERVER_NAME, key.clone()))
        } else {
            let (command, args) = bridge
                .split_first()
                .ok_or_else(|| "there's no command to run weave's MCP bridge".to_owned())?;
            let socket = self.socket()?;
            McpServer::Stdio(
                McpServerStdio::new(SERVER_NAME, command)
                    .args(args.to_vec())
                    .env(vec![
                        EnvVariable::new(SOCKET_VARIABLE, socket.display().to_string()),
                        EnvVariable::new(TOKEN_VARIABLE, key.clone()),
                        EnvVariable::new(CODEX_VERSION_VARIABLE, MCP_PROTOCOL_VERSION),
                    ]),
            )
        };
        let declared = Arc::new(Declared {
            host_tools: host_tools.iter().map(|tool| tool.name.clone()).collect(),
            tools: client_tools
                .into_iter()
                .chain(host_tools)
                .chain(service_tools.iter().map(|offered| offered.tool.clone()))
                .collect(),
            service_tools,
            thread: watch::Sender::new(None),
            transport: transport(&server),
            connected: AtomicBool::new(false),
            refused: AtomicBool::new(false),
            told: AtomicBool::new(false),
        });
        crate::thread::lock(&self.declared).insert(key.clone(), Arc::clone(&declared));
        Ok((
            server,
            Binding {
                key,
                declared,
                mcp: Arc::downgrade(self),
            },
        ))
    }

    fn declared(&self, key: &str) -> Option<Arc<Declared>> {
        crate::thread::lock(&self.declared).get(key).cloned()
    }

    /// The socket the bridge connects to, listened on from the first time it's needed.
    fn socket(self: &Arc<Self>) -> Result<PathBuf, String> {
        self.socket.get_or_init(|| self.listen()).clone()
    }

    fn listen(self: &Arc<Self>) -> Result<PathBuf, String> {
        let shared = self
            .shared
            .upgrade()
            .ok_or_else(|| "the Host is stopping".to_owned())?;
        let path = match &shared.config.mcp_socket {
            Some(path) => path.clone(),
            None => {
                let dir = std::env::temp_dir().join(format!(
                    "weave-mcp-{}-{}",
                    std::process::id(),
                    crate::devices::random_id(6)
                ));
                crate::journal::create_private_dir(&dir)
                    .map_err(|error| format!("creating {}: {error}", dir.display()))?;
                *crate::thread::lock(&self.made) = Some(dir.clone());
                dir.join("mcp.sock")
            }
        };
        let listener = crate::socket::bind_private(&path)
            .map_err(|error| format!("{}: {error}", path.display()))?;
        tokio::spawn(accept(
            Arc::downgrade(self),
            listener,
            shared.stop.subscribe(),
        ));
        Ok(path)
    }

    /// The agent behind `declared` can't speak 2026-07-28: tell its thread, once.
    fn refused(&self, declared: &Declared) {
        if !declared.refused.swap(true, Ordering::Relaxed) {
            self.tell_changed(declared);
        }
        self.tell_if_refused(declared);
    }

    /// The agent behind `declared` spoke to it in 2026-07-28.
    fn connected(&self, declared: &Declared) {
        if !declared.connected.swap(true, Ordering::Relaxed) {
            self.tell_changed(declared);
        }
    }

    /// Tell `declared`'s thread, once it's known, that its servers' statuses changed.
    fn tell_changed(&self, declared: &Declared) {
        let Some(thread_id) = declared.thread.borrow().clone() else {
            return;
        };
        let thread = self
            .shared
            .upgrade()
            .and_then(|shared| shared.registry().live(&thread_id));
        if let Some(thread) = thread {
            let _ = thread.send(Command::SummaryChanged);
        }
    }

    fn tell_if_refused(&self, declared: &Declared) {
        if !declared.refused.load(Ordering::Relaxed) {
            return;
        }
        let Some(thread_id) = declared.thread.borrow().clone() else {
            return;
        };
        if declared.told.swap(true, Ordering::Relaxed) {
            return;
        }
        let thread = self
            .shared
            .upgrade()
            .and_then(|shared| shared.registry().live(&thread_id));
        if let Some(thread) = thread {
            let _ = thread.send(Command::Notice {
                text: REFUSED.to_owned(),
            });
        }
    }

    /// Answer one MCP request for `declared`'s server.
    async fn handle(
        self: Arc<Self>,
        declared: Arc<Declared>,
        call: McpCall,
        notifier: McpNotifier,
        cancelled: BoxFuture<()>,
    ) -> McpOutcome {
        let McpCall {
            request,
            method,
            params,
            ..
        } = call;
        if method == "initialize" {
            self.refused(&declared);
            let requested = params
                .as_ref()
                .and_then(|params| params.get("protocolVersion"))
                .cloned();
            return McpOutcome::Error(unsupported(requested));
        }
        let requested = params
            .as_ref()
            .and_then(|params| params.get("_meta"))
            .and_then(|meta| meta.get("io.modelcontextprotocol/protocolVersion"))
            .cloned();
        if requested.as_ref().and_then(Value::as_str) != Some(MCP_PROTOCOL_VERSION) {
            return McpOutcome::Error(unsupported(requested));
        }
        self.connected(&declared);
        match method.as_str() {
            "server/discover" => McpOutcome::Result(complete(json!({
                "supportedVersions": [MCP_PROTOCOL_VERSION],
                "capabilities": {"tools": {"listChanged": false}},
                "instructions": INSTRUCTIONS,
                "ttlMs": TTL_MS,
                "cacheScope": "private",
            }))),
            "tools/list" => McpOutcome::Result(complete(json!({
                "tools": declared.tool_list(),
                "ttlMs": TTL_MS,
                "cacheScope": "private",
            }))),
            "resources/list" => McpOutcome::Result(complete(json!({
                "resources": [],
                "ttlMs": TTL_MS,
                "cacheScope": "private",
            }))),
            "tools/call" => self.call_tool(&declared, params, cancelled).await,
            // Agents open one whatever the server says; it honors nothing, and stays open
            // until it's cancelled.
            "subscriptions/listen" => {
                let mut acknowledged = Map::new();
                acknowledged.insert(
                    "_meta".to_owned(),
                    json!({"io.modelcontextprotocol/subscriptionId": request}),
                );
                acknowledged.insert("notifications".to_owned(), json!({}));
                notifier.notify(
                    "notifications/subscriptions/acknowledged",
                    Some(acknowledged),
                );
                cancelled.await;
                McpOutcome::Cancelled
            }
            _ => McpOutcome::Error(McpError::new(
                METHOD_NOT_FOUND,
                format!("method not found: {method}"),
            )),
        }
    }

    /// `tools/call`: a Host tool the Host answers, or a client tool, which is a pending request
    /// for the client that sent the running turn.
    async fn call_tool(
        &self,
        declared: &Declared,
        params: Option<Map<String, Value>>,
        mut cancelled: BoxFuture<()>,
    ) -> McpOutcome {
        let params = params.unwrap_or_default();
        let Some(tool) = params.get("name").and_then(Value::as_str) else {
            return McpOutcome::Error(McpError::new(INVALID_PARAMS, "a tool call needs a name"));
        };
        if !declared.tools.iter().any(|known| known.name == tool) {
            return McpOutcome::Error(McpError::new(
                INVALID_PARAMS,
                format!("unknown tool: {tool}"),
            ));
        }
        let arguments = params
            .get("arguments")
            .and_then(Value::as_object)
            .cloned()
            .unwrap_or_default();
        let mut named = declared.thread.subscribe();
        let thread_id = tokio::select! {
            named = tokio::time::timeout(BIND_WAIT, named.wait_for(Option::is_some)) => {
                named.ok().and_then(|named| named.ok().and_then(|id| id.clone()))
            }
            () = &mut cancelled => return McpOutcome::Cancelled,
        };
        let thread = thread_id.and_then(|thread_id| {
            self.shared
                .upgrade()
                .and_then(|shared| shared.registry().live(&thread_id))
        });
        let Some(thread) = thread else {
            return tool_result(ClientToolResult::error("The thread isn't open."));
        };
        if declared.host_tools.iter().any(|known| known == tool) {
            let Some(shared) = self.shared.upgrade() else {
                return tool_result(ClientToolResult::error("The Host is stopping."));
            };
            return match crate::host_tools::call(&shared, &thread, tool, &arguments, cancelled)
                .await
            {
                Some(result) => tool_result(result),
                None => McpOutcome::Cancelled,
            };
        }
        if let Some(offered) = declared
            .service_tools
            .iter()
            .find(|offered| offered.tool.name == tool)
        {
            let Some(shared) = self.shared.upgrade() else {
                return tool_result(ClientToolResult::error("The Host is stopping."));
            };
            let summary = thread.summary();
            let may_reach_hosts = crate::host_tools::from_other_host(&shared, &summary).is_none();
            let caller = crate::service_tools::caller(&summary);
            return match shared
                .service_tools
                .call(offered, arguments, caller, may_reach_hosts, cancelled)
                .await
            {
                Some(result) => tool_result(result),
                None => McpOutcome::Cancelled,
            };
        }
        let call = self.next_call.fetch_add(1, Ordering::Relaxed);
        let (reply, answered) = oneshot::channel();
        let sent = thread.send(Command::ClientTool(ClientToolCall {
            call,
            tool: tool.to_owned(),
            arguments,
            reply,
        }));
        if sent.is_err() {
            return tool_result(ClientToolResult::error("The thread has ended."));
        }
        tokio::select! {
            answer = answered => tool_result(answer.unwrap_or_else(|_| {
                ClientToolResult::error("The thread ended before the tool ran.")
            })),
            () = cancelled => {
                let _ = thread.send(Command::WithdrawClientTool { call });
                McpOutcome::Cancelled
            }
        }
    }
}

/// Answers `mcp/message` for the agents the Host starts.
struct Provider(Weak<Mcp>);

impl McpProvider for Provider {
    fn call(
        &self,
        call: McpCall,
        notifier: McpNotifier,
        cancelled: BoxFuture<()>,
    ) -> BoxFuture<McpOutcome> {
        let mcp = self.0.upgrade();
        Box::pin(async move {
            let Some(mcp) = mcp else {
                return McpOutcome::Error(McpError::new(METHOD_NOT_FOUND, "the Host is stopping"));
            };
            let Some(declared) = mcp.declared(&call.server) else {
                return McpOutcome::Error(McpError::new(
                    INVALID_PARAMS,
                    format!("no MCP server {}", call.server),
                ));
            };
            mcp.handle(declared, call, notifier, cancelled).await
        })
    }
}

fn unsupported(requested: Option<Value>) -> McpError {
    McpError::new(UNSUPPORTED_PROTOCOL_VERSION, "Unsupported protocol version").data(json!({
        "supported": [MCP_PROTOCOL_VERSION],
        "requested": requested.unwrap_or(Value::Null),
    }))
}

/// A complete result, saying which server it's from.
fn complete(mut result: Value) -> Value {
    if let Some(object) = result.as_object_mut() {
        object.insert("resultType".to_owned(), json!("complete"));
        object.insert(
            "_meta".to_owned(),
            json!({"io.modelcontextprotocol/serverInfo": {
                "name": SERVER_NAME,
                "version": env!("CARGO_PKG_VERSION"),
            }}),
        );
    }
    result
}

fn tool_result(result: ClientToolResult) -> McpOutcome {
    McpOutcome::Result(complete(serde_json::to_value(result).unwrap_or_default()))
}

/// Accept bridges until the Host stops. Only the Host's own user may connect.
async fn accept(mcp: Weak<Mcp>, listener: UnixListener, mut stop: watch::Receiver<bool>) {
    let owner = crate::socket::owner(&listener);
    loop {
        let stream = tokio::select! {
            accepted = listener.accept() => match accepted {
                Ok((stream, _)) => stream,
                Err(error) => {
                    tracing::warn!(%error, "the MCP socket stopped accepting");
                    return;
                }
            },
            _ = stop.changed() => return,
        };
        match crate::socket::peer(&stream, owner) {
            Peer::Owner => {}
            Peer::Other(uid) => {
                tracing::warn!(uid, "refused an MCP bridge of another user");
                continue;
            }
            Peer::Unknown => continue,
        }
        tokio::spawn(serve_bridge(mcp.clone(), stream));
    }
}

/// One bridge: its token, then newline-delimited MCP from the agent, answered in any order.
async fn serve_bridge(mcp: Weak<Mcp>, stream: UnixStream) {
    let (read, mut write) = stream.into_split();
    let mut lines = BufReader::new(read).lines();
    let token = match tokio::time::timeout(TOKEN_WAIT, lines.next_line()).await {
        Ok(Ok(Some(token))) => token,
        _ => return,
    };
    let Some(declared) = mcp.upgrade().and_then(|mcp| mcp.declared(token.trim())) else {
        tracing::debug!("refused an MCP bridge with an unknown token");
        return;
    };
    let (out, mut outgoing) = mpsc::unbounded_channel::<Value>();
    let writer = tokio::spawn(async move {
        while let Some(message) = outgoing.recv().await {
            let mut line = message.to_string();
            line.push('\n');
            if write.write_all(line.as_bytes()).await.is_err() {
                break;
            }
        }
    });
    // Requests running, by id, with what cancels them.
    let mut running: HashMap<String, oneshot::Sender<()>> = HashMap::new();
    let (finished, mut done) = mpsc::unbounded_channel::<String>();
    loop {
        tokio::select! {
            line = lines.next_line() => {
                let Ok(Some(line)) = line else { break };
                if line.trim().is_empty() {
                    continue;
                }
                let Ok(message) = serde_json::from_str::<Value>(&line) else {
                    let _ = out.send(json!({
                        "jsonrpc": "2.0",
                        "id": null,
                        "error": {"code": PARSE_ERROR, "message": "Parse error"},
                    }));
                    continue;
                };
                let method = message.get("method").and_then(Value::as_str).map(str::to_owned);
                let params = message.get("params").and_then(Value::as_object).cloned();
                match (method, message.get("id").cloned()) {
                    (Some(method), Some(id)) => {
                        let Some(mcp) = mcp.upgrade() else { break };
                        let key = id.to_string();
                        let (cancel, cancelled) = oneshot::channel::<()>();
                        running.insert(key.clone(), cancel);
                        let notifications = out.clone();
                        let notifier = McpNotifier::new(move |method, params| {
                            let mut notification = json!({"jsonrpc": "2.0", "method": method});
                            if let Some(params) = params {
                                notification["params"] = Value::Object(params);
                            }
                            let _ = notifications.send(notification);
                        });
                        let call = McpCall {
                            server: SERVER_NAME.to_owned(),
                            request: id.clone(),
                            method,
                            params,
                        };
                        let declared = Arc::clone(&declared);
                        let responses = out.clone();
                        let finished = finished.clone();
                        tokio::spawn(async move {
                            let cancelled = Box::pin(async move {
                                let _ = cancelled.await;
                            });
                            let outcome = mcp.handle(declared, call, notifier, cancelled).await;
                            let response = match outcome {
                                McpOutcome::Result(result) => {
                                    Some(json!({"jsonrpc": "2.0", "id": id, "result": result}))
                                }
                                McpOutcome::Error(error) => {
                                    Some(json!({"jsonrpc": "2.0", "id": id, "error": error}))
                                }
                                McpOutcome::Cancelled => None,
                            };
                            if let Some(response) = response {
                                let _ = responses.send(response);
                            }
                            let _ = finished.send(key);
                        });
                    }
                    (Some(method), None) if method == "notifications/cancelled" => {
                        let request = params
                            .as_ref()
                            .and_then(|params| params.get("requestId"))
                            .map(Value::to_string);
                        if let Some(cancel) = request.and_then(|request| running.remove(&request)) {
                            let _ = cancel.send(());
                        }
                    }
                    // Other notifications, and responses: the Host asks the agent nothing.
                    _ => {}
                }
            }
            Some(key) = done.recv() => {
                running.remove(&key);
            }
        }
    }
    // The agent or its bridge went away: what it was waiting for is withdrawn.
    for (_, cancel) in running.drain() {
        let _ = cancel.send(());
    }
    drop(out);
    let _ = writer.await;
}

/// `weave mcp-bridge`: relay an agent's MCP messages between its stdio (`input`, `output`)
/// and the Host's MCP socket, after the token that names the server's declaration. Returns
/// when either side closes.
pub async fn relay(
    socket: &Path,
    token: &str,
    mut input: impl AsyncRead + Unpin,
    mut output: impl AsyncWrite + Unpin,
) -> std::io::Result<()> {
    let stream = UnixStream::connect(socket).await?;
    let (mut from_host, mut to_host) = stream.into_split();
    to_host.write_all(token.as_bytes()).await?;
    to_host.write_all(b"\n").await?;
    tokio::select! {
        sent = tokio::io::copy(&mut input, &mut to_host) => sent.map(drop),
        received = tokio::io::copy(&mut from_host, &mut output) => {
            output.flush().await?;
            received.map(drop)
        }
    }
}
