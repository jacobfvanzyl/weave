//! A scripted ACP v1 agent that exercises the client end to end, in tests and in the real TUI.
//!
//! A prompt's first word picks a script (a leading `/` is accepted, as slash commands send):
//!
//! | Prompt | Script |
//! | --- | --- |
//! | `read <path>` | `fs/read_text_file` inside a read tool call |
//! | `write <path> <text>` | permission request, then `fs/write_text_file` with a diff |
//! | `run <shell command>` | `terminal/create` embedded in a tool call, waited for and released |
//! | `run-limited <bytes> <command>` | `run` with an output byte limit |
//! | `kill-after <ms> <command>` | `run` that kills the command after a delay |
//! | `plan` | a plan whose entries progress |
//! | `slow <n>` | `n` message chunks, slowly, honoring cancellation |
//! | `markdown` | [`MARKDOWN`], streamed a few words at a time |
//! | `ask` | a form elicitation using every field type |
//! | `questions [claude\|codex]` | form elicitations in the shapes Claude's and Codex's adapters ask in, each with its free-text companion |
//! | `connect` | a URL elicitation, completed shortly after consent |
//! | `mcp` | lists the MCP servers the session was given |
//! | `tool <name> <json>` | calls a tool on the session's `weave` MCP server, over ACP (`mcp/message`) or stdio |
//! | `mcp-legacy` | opens the `weave` MCP server with `initialize`, as a client before MCP 2026-07-28 |
//! | `think` | thought chunks, then a message |
//! | `work [fail]` | thinking, then five tool calls a moment apart (one failing with `fail`), then a message |
//! | `delegate` | two subagents (draft RFD) that report work in their own sessions |
//! | `delegate-legacy` | the same in the RFD's earlier draft, as some adapters send it |
//! | `compact` | a context compaction with a streamed summary (Preview), when the client asks for them |
//! | `switch-mode` | an agent-initiated mode change (`current_mode_update`, `config_option_update`) |
//! | `withdraw` | a permission request withdrawn with `$/cancel_request` |
//! | `extension` | a `_`-prefixed request (expects "method not found") and notification |
//! | `stop refusal\|max-tokens\|max-turn-requests` | ends the turn with that stop reason (not advertised) |
//! | `fail` | fails the prompt with an internal error (not advertised) |
//! | `narrate [fail]` | commentary, two tool calls, more commentary, two more, then an answer, a moment apart; a steered message gets a tool call of its own before the work goes on; with `fail`, fails the prompt after the work (not advertised) |
//!
//! Echoed prompts also list any non-text content blocks they carried.
//! | anything else | echoes the prompt |
//!
//! It supports the whole v1 session lifecycle (new, load with replay, resume, list with
//! pagination, close, delete), config options and modes, `agent` and `terminal` sign-in, and
//! logout, and the steering extension (`_session/steering`, see `steering`): a turn answers
//! messages steered into it before it ends, `slow` stops its chunks for them, and `narrate`
//! follows each up with a tool call before going on. With a state file, sessions and sign-in
//! survive across processes.

mod mcp;
mod questions;
mod state;
mod steering;
mod turn;

use std::path::PathBuf;
use std::sync::Arc;
use std::sync::Mutex;

use agent_client_protocol::Agent;
use agent_client_protocol::Client;
use agent_client_protocol::ConnectTo;
use agent_client_protocol::Error;
use agent_client_protocol::v1::ConnectionTo;
use agent_client_protocol::v1::schema::AgentAuthCapabilities;
use agent_client_protocol::v1::schema::AgentCapabilities;
use agent_client_protocol::v1::schema::AuthMethod;
use agent_client_protocol::v1::schema::AuthMethodAgent;
use agent_client_protocol::v1::schema::AuthMethodTerminal;
use agent_client_protocol::v1::schema::AuthenticateRequest;
use agent_client_protocol::v1::schema::AuthenticateResponse;
use agent_client_protocol::v1::schema::AvailableCommand;
use agent_client_protocol::v1::schema::AvailableCommandInput;
use agent_client_protocol::v1::schema::AvailableCommandsUpdate;
use agent_client_protocol::v1::schema::CancelNotification;
use agent_client_protocol::v1::schema::CloseSessionRequest;
use agent_client_protocol::v1::schema::CloseSessionResponse;
use agent_client_protocol::v1::schema::CompleteElicitationNotification;
use agent_client_protocol::v1::schema::ContentBlock;
use agent_client_protocol::v1::schema::ContentChunk;
use agent_client_protocol::v1::schema::CreateElicitationRequest;
use agent_client_protocol::v1::schema::DeleteSessionRequest;
use agent_client_protocol::v1::schema::DeleteSessionResponse;
use agent_client_protocol::v1::schema::ElicitationAction;
use agent_client_protocol::v1::schema::ElicitationRequestScope;
use agent_client_protocol::v1::schema::ElicitationUrlMode;
use agent_client_protocol::v1::schema::Error as SchemaError;
use agent_client_protocol::v1::schema::Implementation;
use agent_client_protocol::v1::schema::InitializeRequest;
use agent_client_protocol::v1::schema::InitializeResponse;
use agent_client_protocol::v1::schema::ListSessionsRequest;
use agent_client_protocol::v1::schema::ListSessionsResponse;
use agent_client_protocol::v1::schema::LoadSessionRequest;
use agent_client_protocol::v1::schema::LoadSessionResponse;
use agent_client_protocol::v1::schema::LogoutCapabilities;
use agent_client_protocol::v1::schema::LogoutRequest;
use agent_client_protocol::v1::schema::LogoutResponse;
use agent_client_protocol::v1::schema::McpCapabilities;
use agent_client_protocol::v1::schema::NewSessionRequest;
use agent_client_protocol::v1::schema::NewSessionResponse;
use agent_client_protocol::v1::schema::PromptCapabilities;
use agent_client_protocol::v1::schema::PromptRequest;
use agent_client_protocol::v1::schema::RequestId;
use agent_client_protocol::v1::schema::ResumeSessionRequest;
use agent_client_protocol::v1::schema::ResumeSessionResponse;
use agent_client_protocol::v1::schema::SessionAdditionalDirectoriesCapabilities;
use agent_client_protocol::v1::schema::SessionCapabilities;
use agent_client_protocol::v1::schema::SessionCloseCapabilities;
use agent_client_protocol::v1::schema::SessionDeleteCapabilities;
use agent_client_protocol::v1::schema::SessionId;
use agent_client_protocol::v1::schema::SessionInfo;
use agent_client_protocol::v1::schema::SessionListCapabilities;
use agent_client_protocol::v1::schema::SessionResumeCapabilities;
use agent_client_protocol::v1::schema::SessionUpdate;
use agent_client_protocol::v1::schema::SetSessionConfigOptionRequest;
use agent_client_protocol::v1::schema::SetSessionConfigOptionResponse;
use agent_client_protocol::v1::schema::SetSessionModeRequest;
use agent_client_protocol::v1::schema::SetSessionModeResponse;
use agent_client_protocol::v1::schema::UnstructuredCommandInput;

pub use crate::mcp::StdioMcp;
pub use crate::mcp::StdioPipes;
pub use crate::questions::QuestionForm;
pub use crate::questions::question_forms;
use crate::state::Settings;
use crate::state::State;
use crate::state::StoredSession;
pub use crate::state::interactive_login;
use crate::state::new_session_id;
use crate::state::now;
use crate::steering::SteerRequest;
use crate::steering::SteerResponse;
use crate::turn::Turn;
use crate::turn::notify;
use crate::turn::prompt_text;

/// The `markdown` script's reply: the rich Markdown agents write, which clients render or fall
/// back on (WVE-122). Mermaid inside and outside a terminal renderer's subset and one that doesn't
/// parse; math in every delimiter beside money and a shell variable; each GitHub alert; a footnote,
/// a remote image, inline HTML and highlighted code.
pub const MARKDOWN: &str = include_str!("markdown.md");

/// How a fake agent instance behaves.
#[derive(Clone, Debug)]
pub struct FakeAgentConfig {
    /// Persist sessions and sign-in here, so later processes see them.
    pub state_path: Option<PathBuf>,
    /// A repeatable provider ID for testing separate Hosts with overlapping histories.
    pub first_session_id: Option<String>,
    /// Refuse session work with `auth_required` until a sign-in method succeeds.
    pub require_auth: bool,
    /// Sessions per `session/list` page.
    pub page_size: usize,
    /// List sessions in every directory, whatever `session/list`'s `cwd` asks, as Claude's
    /// adapter lists a repository's other worktrees with the one asked for.
    pub list_every_directory: bool,
    /// Advertise only what every agent must support, to check a client gates the rest.
    pub minimal: bool,
    /// Advertise MCP servers over ACP (`mcpCapabilities.acp`, from the draft MCP-over-ACP RFD).
    pub mcp_over_acp: bool,
    /// How the `tool` script reaches a stdio MCP server.
    pub stdio_mcp: StdioMcp,
    /// A tool of the `weave` server to call over ACP while setting a session up, before
    /// answering `session/new`, as an agent loading its tools early may. Its answer is said
    /// in the session as "Early <tool>: …".
    pub call_on_new: Option<String>,
    /// Offer a `device-code` sign-in method that authenticates through a request-scoped URL
    /// elicitation, as Codex's adapter does for ChatGPT device-code sign-in.
    pub url_auth: bool,
}

impl Default for FakeAgentConfig {
    fn default() -> Self {
        Self {
            state_path: None,
            require_auth: false,
            page_size: 20,
            first_session_id: None,
            list_every_directory: false,
            minimal: false,
            mcp_over_acp: false,
            stdio_mcp: StdioMcp::default(),
            call_on_new: None,
            url_auth: false,
        }
    }
}

impl FakeAgentConfig {
    /// `WEAVE_FAKE_AGENT_STATE`, `WEAVE_FAKE_AGENT_REQUIRE_AUTH=1`, `WEAVE_FAKE_AGENT_PAGE_SIZE`.
    pub fn from_env() -> Self {
        let defaults = Self::default();
        Self {
            state_path: std::env::var_os("WEAVE_FAKE_AGENT_STATE").map(PathBuf::from),
            require_auth: std::env::var("WEAVE_FAKE_AGENT_REQUIRE_AUTH")
                .is_ok_and(|value| value == "1"),
            page_size: std::env::var("WEAVE_FAKE_AGENT_PAGE_SIZE")
                .ok()
                .and_then(|size| size.parse().ok())
                .unwrap_or(defaults.page_size),
            first_session_id: None,
            list_every_directory: false,
            minimal: std::env::var("WEAVE_FAKE_AGENT_MINIMAL").is_ok_and(|value| value == "1"),
            mcp_over_acp: std::env::var("WEAVE_FAKE_AGENT_MCP_ACP").is_ok_and(|value| value == "1"),
            stdio_mcp: StdioMcp::default(),
            call_on_new: None,
            url_auth: std::env::var("WEAVE_FAKE_AGENT_URL_AUTH").is_ok_and(|value| value == "1"),
        }
    }
}

/// Serve one client until it disconnects, configured from the environment.
pub async fn serve(transport: impl ConnectTo<Agent> + 'static) -> Result<(), Error> {
    serve_with(transport, FakeAgentConfig::from_env()).await
}

pub async fn serve_with(
    transport: impl ConnectTo<Agent> + 'static,
    config: FakeAgentConfig,
) -> Result<(), Error> {
    let state = Arc::new(Mutex::new(State::new(config)));
    let on_init = Arc::clone(&state);
    let on_auth = Arc::clone(&state);
    let on_logout = Arc::clone(&state);
    let on_new = Arc::clone(&state);
    let on_load = Arc::clone(&state);
    let on_resume = Arc::clone(&state);
    let on_list = Arc::clone(&state);
    let on_close = Arc::clone(&state);
    let on_delete = Arc::clone(&state);
    let on_mode = Arc::clone(&state);
    let on_config = Arc::clone(&state);
    let on_prompt = Arc::clone(&state);
    let on_steer = Arc::clone(&state);
    let on_cancel = state;
    Agent
        .v1()
        .name("weave-fake-agent")
        .on_receive_request(
            async move |request: InitializeRequest, responder, _cx| {
                let mut state = lock(&on_init);
                state.client = request.client_capabilities;
                let mut methods = vec![AuthMethod::Agent(
                    AuthMethodAgent::new("token", "Token").description("Sign in immediately"),
                )];
                if state.client.auth.terminal {
                    methods.push(AuthMethod::Terminal(
                        AuthMethodTerminal::new("terminal-login", "Terminal login")
                            .description("Confirm sign-in in a terminal")
                            .args(vec!["--login".to_owned()])
                            .env(std::collections::HashMap::from([(
                                "WEAVE_FAKE_LOGIN".to_owned(),
                                "1".to_owned(),
                            )])),
                    ));
                }
                if state.config.url_auth
                    && state
                        .client
                        .elicitation
                        .as_ref()
                        .is_some_and(|elicitation| elicitation.url.is_some())
                {
                    methods.push(AuthMethod::Agent(
                        AuthMethodAgent::new("device-code", "Device code").description(
                            "Sign in by opening a verification page and entering a one-time code",
                        ),
                    ));
                }
                let capabilities = if state.config.minimal {
                    AgentCapabilities::new()
                } else {
                    AgentCapabilities::new()
                        .load_session(true)
                        .prompt_capabilities(
                            PromptCapabilities::new()
                                .image(true)
                                .audio(true)
                                .embedded_context(true),
                        )
                        .mcp_capabilities(
                            McpCapabilities::new()
                                .http(true)
                                .acp(state.config.mcp_over_acp),
                        )
                        .auth(AgentAuthCapabilities::new().logout(LogoutCapabilities::new()))
                        .session_capabilities(
                            SessionCapabilities::new()
                                .list(SessionListCapabilities::new())
                                .resume(SessionResumeCapabilities::new())
                                .close(SessionCloseCapabilities::new())
                                .delete(SessionDeleteCapabilities::new())
                                .additional_directories(
                                    SessionAdditionalDirectoriesCapabilities::new(),
                                ),
                        )
                };
                let meta = (!state.config.minimal).then(steering::capability);
                responder.respond(
                    InitializeResponse::new(request.protocol_version)
                        .agent_capabilities(capabilities)
                        .auth_methods(methods)
                        .agent_info(
                            Implementation::new("weave-fake-agent", env!("CARGO_PKG_VERSION"))
                                .title("Fake Agent"),
                        )
                        .meta(meta),
                )
            },
            agent_client_protocol::on_receive_request!(),
        )
        .on_receive_request(
            async move |request: AuthenticateRequest, responder, cx: ConnectionTo<Client>| {
                let method = request.method_id.to_string();
                if method == "token" {
                    let mut state = lock(&on_auth);
                    state.authenticated = true;
                    state.persist();
                    return responder.respond(AuthenticateResponse::new());
                }
                if method == "device-code" {
                    let enabled = {
                        let state = lock(&on_auth);
                        state.config.url_auth
                            && state
                                .client
                                .elicitation
                                .as_ref()
                                .is_some_and(|elicitation| elicitation.url.is_some())
                    };
                    if !enabled {
                        return responder.respond_with_error(
                            Error::invalid_params().data("device-code sign-in is not available"),
                        );
                    }
                    let shared = Arc::clone(&on_auth);
                    let client = cx.clone();
                    return cx.spawn(async move {
                        let elicitation_id = "device-login".to_owned();
                        let elicitation = CreateElicitationRequest::new(
                            ElicitationUrlMode::new(
                                ElicitationRequestScope::new(RequestId::Str("auth-device".into())),
                                elicitation_id.clone(),
                                "https://example.com/device",
                            ),
                            "Sign in to Fake Agent and enter this code: TEST-1234",
                        );
                        match client.send_request(elicitation).block_task().await {
                            Ok(response)
                                if matches!(response.action, ElicitationAction::Accept(_)) =>
                            {
                                let _ = client.send_notification(
                                    CompleteElicitationNotification::new(elicitation_id),
                                );
                                let mut state = lock(&shared);
                                state.authenticated = true;
                                state.persist();
                                responder.respond(AuthenticateResponse::new())
                            }
                            Ok(_) => responder.respond_with_error(
                                Error::auth_required().data("Sign-in did not complete"),
                            ),
                            Err(error) => responder.respond_with_error(error),
                        }
                    });
                }
                responder
                    .respond_with_error(Error::invalid_params().data("unknown or non-agent method"))
            },
            agent_client_protocol::on_receive_request!(),
        )
        .on_receive_request(
            async move |_request: LogoutRequest, responder, _cx| {
                let mut state = lock(&on_logout);
                state.authenticated = false;
                state.persist();
                responder.respond(LogoutResponse::new())
            },
            agent_client_protocol::on_receive_request!(),
        )
        .on_receive_request(
            async move |request: NewSessionRequest, responder, cx: ConnectionTo<Client>| {
                let (session_id, early) = {
                    let mut state = lock(&on_new);
                    if let Err(error) = state.require_auth() {
                        return responder.respond_with_error(error);
                    }
                    // Sent before the answer, so it reaches the client first.
                    let early = state.config.call_on_new.clone().and_then(|tool| {
                        mcp::send_call(&cx, &request.mcp_servers, &tool)
                            .map(|answer| (tool, answer))
                    });
                    let session_id = state
                        .config
                        .first_session_id
                        .take()
                        .map(SessionId::new)
                        .unwrap_or_else(new_session_id);
                    state.sessions.push(StoredSession {
                        id: session_id.to_string(),
                        cwd: request.cwd,
                        title: None,
                        updated_at: now(),
                        history: Vec::new(),
                    });
                    let (modes, options) = state.open(&session_id, request.mcp_servers);
                    state.persist();
                    responder.respond(
                        NewSessionResponse::new(session_id.clone())
                            .modes(modes)
                            .config_options(options),
                    )?;
                    (session_id, early)
                };
                if let Some((tool, answer)) = early {
                    let said = cx.clone();
                    let session = session_id.clone();
                    cx.spawn(async move {
                        let text = match answer.await {
                            Ok(result) => mcp::result_text(&result),
                            Err(why) => why,
                        };
                        let chunk =
                            ContentChunk::new(ContentBlock::from(format!("Early {tool}: {text}")));
                        turn::notify(&said, &session, SessionUpdate::AgentMessageChunk(chunk))
                    })?;
                }
                advertise_commands(&cx, &session_id)
            },
            agent_client_protocol::on_receive_request!(),
        )
        .on_receive_request(
            async move |request: LoadSessionRequest, responder, cx: ConnectionTo<Client>| {
                let mut state = lock(&on_load);
                state.merge_saved();
                if let Err(error) = state.require_auth() {
                    return responder.respond_with_error(error);
                }
                let Some(history) = state
                    .stored(&request.session_id)
                    .map(|session| session.history.clone())
                else {
                    return responder.respond_with_error(
                        SchemaError::resource_not_found(Some(request.session_id.to_string()))
                            .into(),
                    );
                };
                // Replay everything before responding, as the protocol requires. Compactions
                // go only to a client that asked for them.
                let compaction = state.client_supports_compaction();
                for update in history {
                    let update = match update {
                        SessionUpdate::CompactionUpdate(_) if !compaction => {
                            SessionUpdate::AgentMessageChunk(ContentChunk::new(ContentBlock::from(
                                "Context compacted.",
                            )))
                        }
                        update => update,
                    };
                    notify(&cx, &request.session_id, update)?;
                }
                let (modes, options) = state.open(&request.session_id, request.mcp_servers);
                responder.respond(
                    LoadSessionResponse::new()
                        .modes(modes)
                        .config_options(options),
                )?;
                advertise_commands(&cx, &request.session_id)
            },
            agent_client_protocol::on_receive_request!(),
        )
        .on_receive_request(
            async move |request: ResumeSessionRequest, responder, cx: ConnectionTo<Client>| {
                let mut state = lock(&on_resume);
                state.merge_saved();
                if let Err(error) = state.require_auth() {
                    return responder.respond_with_error(error);
                }
                if state.stored(&request.session_id).is_none() {
                    return responder.respond_with_error(
                        SchemaError::resource_not_found(Some(request.session_id.to_string()))
                            .into(),
                    );
                }
                let (modes, options) = state.open(&request.session_id, request.mcp_servers);
                responder.respond(
                    ResumeSessionResponse::new()
                        .modes(modes)
                        .config_options(options),
                )?;
                advertise_commands(&cx, &request.session_id)
            },
            agent_client_protocol::on_receive_request!(),
        )
        .on_receive_request(
            async move |request: ListSessionsRequest, responder, _cx| {
                let mut state = lock(&on_list);
                state.merge_saved();
                if let Err(error) = state.require_auth() {
                    return responder.respond_with_error(error);
                }
                let cwd = request
                    .cwd
                    .as_ref()
                    .filter(|_| !state.config.list_every_directory);
                let mut sessions: Vec<&StoredSession> = state
                    .sessions
                    .iter()
                    .filter(|session| cwd.is_none_or(|cwd| *cwd == session.cwd))
                    .collect();
                sessions.sort_by(|left, right| right.updated_at.cmp(&left.updated_at));
                let Some(start) = request
                    .cursor
                    .as_deref()
                    .map_or(Some(0), |cursor| cursor.parse::<usize>().ok())
                else {
                    return responder
                        .respond_with_error(Error::invalid_params().data("invalid cursor"));
                };
                let page_size = state.config.page_size.max(1);
                let page = sessions
                    .iter()
                    .skip(start)
                    .take(page_size)
                    .map(|session| {
                        SessionInfo::new(session.id.clone(), session.cwd.clone())
                            .title(session.title.clone())
                            .updated_at(session.updated_at.clone())
                    })
                    .collect();
                let next =
                    (start + page_size < sessions.len()).then(|| (start + page_size).to_string());
                responder.respond(ListSessionsResponse::new(page).next_cursor(next))
            },
            agent_client_protocol::on_receive_request!(),
        )
        .on_receive_request(
            async move |request: CloseSessionRequest, responder, _cx| {
                let mut state = lock(&on_close);
                match state.live.remove(&request.session_id) {
                    // Closing cancels any running turn, as session/cancel would.
                    Some(session) => {
                        session.cancel.cancel();
                        responder.respond(CloseSessionResponse::new())
                    }
                    None => responder
                        .respond_with_error(Error::invalid_params().data("session is not active")),
                }
            },
            agent_client_protocol::on_receive_request!(),
        )
        .on_receive_request(
            async move |request: DeleteSessionRequest, responder, _cx| {
                let mut state = lock(&on_delete);
                let id = request.session_id.to_string();
                state.sessions.retain(|session| session.id != id);
                state.deleted.insert(id);
                if let Some(session) = state.live.remove(&request.session_id) {
                    session.cancel.cancel();
                }
                state.persist();
                responder.respond(DeleteSessionResponse::new())
            },
            agent_client_protocol::on_receive_request!(),
        )
        .on_receive_request(
            async move |request: SetSessionModeRequest, responder, _cx| {
                let mut state = lock(&on_mode);
                let Some(session) = state.live.get_mut(&request.session_id) else {
                    return responder
                        .respond_with_error(Error::invalid_params().data("unknown session"));
                };
                if !Settings::is_mode(&request.mode_id.to_string()) {
                    return responder
                        .respond_with_error(Error::invalid_params().data("unknown mode"));
                }
                session.settings.mode = request.mode_id.to_string();
                responder.respond(SetSessionModeResponse::new())
            },
            agent_client_protocol::on_receive_request!(),
        )
        .on_receive_request(
            async move |request: SetSessionConfigOptionRequest, responder, _cx| {
                let mut state = lock(&on_config);
                let booleans = state.client_supports_booleans();
                let Some(session) = state.live.get_mut(&request.session_id) else {
                    return responder
                        .respond_with_error(Error::invalid_params().data("unknown session"));
                };
                match session
                    .settings
                    .set(&request.config_id.to_string(), &request.value, booleans)
                {
                    Ok(()) => responder.respond(SetSessionConfigOptionResponse::new(
                        session.settings.config_options(booleans),
                    )),
                    Err(error) => responder.respond_with_error(error),
                }
            },
            agent_client_protocol::on_receive_request!(),
        )
        .on_receive_request(
            async move |request: PromptRequest, responder, cx: ConnectionTo<Client>| {
                let turn = {
                    let state = lock(&on_prompt);
                    let Some(session) = state.live.get(&request.session_id) else {
                        return responder.respond_with_error(
                            Error::invalid_params().data("session is not active"),
                        );
                    };
                    session.cancel.reset();
                    session.steering.start();
                    Turn {
                        session_id: request.session_id.clone(),
                        client: state.client.clone(),
                        cancel: Arc::clone(&session.cancel),
                        steering: Arc::clone(&session.steering),
                        mcp_servers: session.mcp_servers.clone(),
                        state: Arc::clone(&on_prompt),
                    }
                };
                let script_cx = cx.clone();
                cx.spawn(async move {
                    let steering = Arc::clone(&turn.steering);
                    let result = turn.run(&script_cx, request).await;
                    steering.stop();
                    responder.respond_with_result(result)
                })
            },
            agent_client_protocol::on_receive_request!(),
        )
        .on_receive_request(
            async move |request: SteerRequest, responder, _cx| {
                let state = lock(&on_steer);
                let Some(session) = state.live.get(&request.session_id) else {
                    return responder
                        .respond_with_error(Error::invalid_params().data("session is not active"));
                };
                let prompt_required = request.prompt_required();
                session
                    .steering
                    .offer(prompt_text(&request.prompt), |running| {
                        let outcome = if running {
                            "injected"
                        } else if prompt_required {
                            "promptRequired"
                        } else {
                            "failed"
                        };
                        responder.respond(SteerResponse {
                            outcome: outcome.to_owned(),
                        })
                    })
            },
            agent_client_protocol::on_receive_request!(),
        )
        .on_receive_notification(
            async move |notification: CancelNotification, _cx| {
                if let Some(session) = lock(&on_cancel).live.get(&notification.session_id) {
                    session.cancel.cancel();
                }
                Ok(())
            },
            agent_client_protocol::on_receive_notification!(),
        )
        .connect_to(transport)
        .await
}

fn advertise_commands(cx: &ConnectionTo<Client>, session_id: &SessionId) -> Result<(), Error> {
    let command =
        |name: &str, description: &str, hint: Option<&str>| {
            AvailableCommand::new(name, description).input(hint.map(|hint| {
                AvailableCommandInput::Unstructured(UnstructuredCommandInput::new(hint))
            }))
        };
    let commands = vec![
        command(
            "read",
            "Read a file through the client",
            Some("absolute path"),
        ),
        command(
            "write",
            "Write a file through the client",
            Some("absolute path, then text"),
        ),
        command(
            "run",
            "Run a shell command in a client terminal",
            Some("shell command"),
        ),
        command(
            "kill-after",
            "Run a command and kill it after a delay",
            Some("milliseconds, then command"),
        ),
        command("plan", "Show a plan that progresses", None),
        command("slow", "Stream chunks slowly", Some("number of chunks")),
        command(
            "markdown",
            "Write diagrams, math, alerts and other rich Markdown",
            None,
        ),
        command("ask", "Ask a few questions with a form", None),
        command(
            "questions",
            "Ask as Claude's and Codex's adapters do, with Other and a note",
            Some("claude or codex, to ask only that one"),
        ),
        command("connect", "Connect an account through a URL", None),
        command("mcp", "List the MCP servers this session has", None),
        command("think", "Reason out loud, then answer", None),
        command(
            "work",
            "Think, then make five tool calls a moment apart",
            Some("fail, to fail one"),
        ),
        command("compact", "Compact the context, keeping a summary", None),
        command(
            "notice",
            "Tell the person something outside the conversation",
            None,
        ),
        command("delegate", "Delegate to two subagents", None),
        command(
            "delegate-legacy",
            "Delegate in the subagent RFD's earlier draft",
            None,
        ),
        command(
            "switch-mode",
            "Switch modes on the agent's own initiative",
            None,
        ),
        command(
            "withdraw",
            "Ask permission, then withdraw the request",
            None,
        ),
        command(
            "extension",
            "Send the client an extension request and notification",
            None,
        ),
    ];
    notify(
        cx,
        session_id,
        SessionUpdate::AvailableCommandsUpdate(AvailableCommandsUpdate::new(commands)),
    )
}

pub(crate) fn lock<T>(mutex: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    mutex
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}
