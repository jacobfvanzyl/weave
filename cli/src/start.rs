//! Choosing and opening the first thread through the Host, signing in when the agent
//! requires it; and connecting to an agent directly, for `weave agents login` and `logout`.

use std::collections::BTreeMap;
use std::collections::VecDeque;
use std::io::BufRead;
use std::io::IsTerminal;
use std::io::Write;
use std::path::PathBuf;

use anyhow::Context;
use anyhow::bail;
use tokio::sync::mpsc::UnboundedReceiver;
use weave_acp_core::AgentConnection;
use weave_acp_core::AgentEvent;
use weave_acp_core::AgentSpec;
use weave_acp_core::ElicitationRequest;
use weave_acp_core::Error;
use weave_acp_core::ProtocolTrace;
use weave_acp_core::is_auth_required;
use weave_acp_core::schema::AuthMethod;
use weave_acp_core::schema::AuthMethodId;
use weave_acp_core::schema::AuthMethodTerminal;
use weave_acp_core::schema::ElicitationMode;
use weave_acp_core::schema::InitializeResponse;
use weave_host::RecordedChoice;
use weave_host_client::HostConnection;
use weave_host_client::HostEvent;
use weave_host_client::HostHandle;
use weave_host_client::OpenedThread;
use weave_host_protocol::agents::AuthenticateAgentRequest;
use weave_host_protocol::agents::GetAgentRequest;
use weave_host_protocol::agents::TerminalSignInRequest;
use weave_host_protocol::errors;
use weave_host_protocol::threads::AttachThreadRequest;
use weave_host_protocol::threads::CreateThreadRequest;
use weave_host_protocol::threads::GetThreadRequest;
use weave_host_protocol::threads::ListThreadsRequest;
use weave_host_protocol::threads::ThreadId;

use crate::args::AgentChoice;
use crate::args::HostLaunch;
use crate::args::Launch;
use crate::args::WorkspaceArgs;
use crate::host::Carry;
use crate::host::Host;
use crate::host::TUI;
use crate::host::Target;
use crate::recent::Recent;

/// The agent and directory to open a thread with.
pub struct Chosen {
    /// The agent; the config's `default_agent` without one.
    pub agent: Option<AgentChoice>,
    /// The directory; the workspace's without one.
    pub cwd: Option<PathBuf>,
    /// Why, when it isn't what the command line said.
    pub note: Option<String>,
}

/// The agent and directory for `mode`. `--resume <id>` reopens the thread with the agent and
/// directory it was started with, whatever `--agent` and `--cwd` say, when the Host's journal
/// records them, or another computer's Host says. `--continue` without an agent uses the one
/// last used in the directory. Otherwise it's what the command line says.
pub async fn choose(
    mode: &StartMode,
    explicit: Option<AgentChoice>,
    workspace: &WorkspaceArgs,
    target: &Target,
    recent: Option<&Recent>,
) -> anyhow::Result<Chosen> {
    let as_given = |agent| Chosen {
        agent,
        cwd: None,
        note: None,
    };
    match (mode, target) {
        (StartMode::Resume(thread_id), Target::Shared(paths)) => {
            let Some(recorded) = weave_host::recorded_thread(paths, thread_id) else {
                return Ok(as_given(explicit));
            };
            let here = workspace.cwd().ok();
            let elsewhere = if here.as_ref() == Some(&recorded.cwd) {
                String::new()
            } else {
                format!(" in {}", recorded.cwd.display())
            };
            let recorded_agent = recorded.choice.as_ref().map(|choice| match choice {
                RecordedChoice::Named(id) => AgentChoice::Named(id.clone()),
                RecordedChoice::Command(words) => AgentChoice::Command(words.clone()),
            });
            Ok(resumed(
                thread_id,
                recorded_agent,
                recorded.cwd,
                explicit,
                &elsewhere,
            ))
        }
        (StartMode::Resume(thread_id), Target::Carried(carry)) => {
            let Some((agent_id, cwd)) = carried_thread(carry, thread_id).await? else {
                return Ok(as_given(explicit));
            };
            let elsewhere = format!(" in {} on {}", cwd.display(), carry.name());
            Ok(resumed(
                thread_id,
                Some(AgentChoice::Named(agent_id)),
                cwd,
                explicit,
                &elsewhere,
            ))
        }
        (StartMode::Continue, _) if explicit.is_none() => {
            let remembered = match recent {
                Some(recent) => recent.last_in(&workspace.cwd()?),
                None => None,
            };
            let note = remembered.as_ref().map(|agent| {
                format!(
                    "Continuing with {}, the agent last used here",
                    agent.describe()
                )
            });
            Ok(Chosen {
                agent: remembered,
                cwd: None,
                note,
            })
        }
        _ => Ok(as_given(explicit)),
    }
}

/// Reopening `thread_id`, which was started with `recorded_agent` in `cwd`, `elsewhere` saying
/// where when it isn't here.
fn resumed(
    thread_id: &ThreadId,
    recorded_agent: Option<AgentChoice>,
    cwd: PathBuf,
    explicit: Option<AgentChoice>,
    elsewhere: &str,
) -> Chosen {
    let agent = recorded_agent.or(explicit.clone());
    let note = match (&agent, &explicit) {
        (Some(agent), Some(given)) if agent != given => Some(format!(
            "Resuming {thread_id} with {}, the agent it was started with (not {}){elsewhere}",
            agent.describe(),
            given.describe()
        )),
        (Some(agent), None) => Some(format!(
            "Resuming {thread_id} with {}{elsewhere}",
            agent.describe()
        )),
        _ if !elsewhere.is_empty() => Some(format!("Resuming {thread_id}{elsewhere}")),
        _ => None,
    };
    Chosen {
        agent,
        cwd: Some(cwd),
        note,
    }
}

/// The agent and directory of `thread_id` on another computer's Host, as the Host lists it;
/// none for a thread it doesn't know.
async fn carried_thread(
    carry: &Carry,
    thread_id: &ThreadId,
) -> anyhow::Result<Option<(String, PathBuf)>> {
    let (connection, _events) = carry.connect("weave-cli").await?;
    let got = connection
        .send(GetThreadRequest {
            thread_id: thread_id.clone(),
            turn_id: None,
        })
        .await;
    connection.shutdown().await;
    Ok(got
        .ok()
        .map(|got| (got.thread.agent_id, got.thread.info.cwd)))
}

/// Which thread to start in.
pub enum StartMode {
    New,
    Resume(ThreadId),
    /// The most recent thread in this directory, or a new one.
    Continue,
    /// Choose in the TUI's thread picker.
    Pick,
}

pub struct Started {
    pub connection: HostConnection,
    pub events: UnboundedReceiver<HostEvent>,
    /// What the agent said about itself.
    pub agent: InitializeResponse,
    pub opened: Option<OpenedThread>,
    pub notices: Vec<String>,
}

/// How many sign-in attempts to make before giving up.
const SIGN_IN_ATTEMPTS: usize = 3;

/// Launch the agent here, outside the Host, and initialize it: for signing in and out.
pub async fn connect_direct(
    launch: &Launch,
) -> anyhow::Result<(AgentConnection, UnboundedReceiver<AgentEvent>)> {
    let trace = launch
        .trace
        .as_deref()
        .map(|path| {
            ProtocolTrace::create(path)
                .with_context(|| format!("creating trace {}", path.display()))
        })
        .transpose()?;
    let (connection, events) = AgentConnection::spawn(&launch.spec, trace, launch.options).await?;
    if let Err(error) = connection.initialize().await {
        connection.shutdown().await;
        return Err(error.into());
    }
    Ok((connection, events))
}

/// Connect to the Host and open the thread `mode` asks for, signing in first if the agent
/// requires it.
pub async fn start(launch: &HostLaunch, host: &Host, mode: &StartMode) -> anyhow::Result<Started> {
    let (connection, events) = host.connect(TUI).await?;
    let handle = connection.handle();
    let mut attempts = 0;
    let (opened, notices) = loop {
        match establish(&handle, launch, mode).await {
            Ok(opened) => break opened,
            // An agent signs in on its Host's computer.
            Err(error)
                if is_auth_required(&error)
                    && let Some(elsewhere) = host.elsewhere() =>
            {
                connection.shutdown().await;
                let agent = launch.agent_id();
                bail!(
                    "{agent} needs you to sign in on {elsewhere}: run `weave agents login \
                     --agent {agent}` there, or `ssh -t <its computer> weave agents login \
                     --agent {agent}`"
                );
            }
            Err(error) if is_auth_required(&error) && attempts < SIGN_IN_ATTEMPTS => {
                attempts += 1;
                if let Err(error) = sign_in_through(&handle, launch.agent_id(), None).await {
                    connection.shutdown().await;
                    return Err(error);
                }
            }
            Err(error) => {
                connection.shutdown().await;
                if let Some(why) = errors::describe_agent_did_not_start(&error) {
                    bail!(why);
                }
                return Err(error.into());
            }
        }
    };
    let agent = match &opened {
        Some(opened) => opened.state.agent.initialize.clone(),
        None => {
            let request = GetAgentRequest {
                agent_id: launch.agent_id().to_owned(),
            };
            match handle.send(request).await {
                Ok(got) => got.initialize,
                Err(error) => {
                    connection.shutdown().await;
                    return Err(error.into());
                }
            }
        }
    };
    let mut notices = notices;
    notices.extend(launch.config.notice.clone());
    Ok(Started {
        connection,
        events,
        agent,
        opened,
        notices,
    })
}

/// Open the thread `mode` asks for, and anything worth telling the user about it.
async fn establish(
    handle: &HostHandle,
    launch: &HostLaunch,
    mode: &StartMode,
) -> Result<(Option<OpenedThread>, Vec<String>), Error> {
    let create = || CreateThreadRequest {
        agent_id: launch.agent_id().to_owned(),
        cwd: launch.cwd.clone(),
        additional_directories: launch.additional_directories.clone(),
        mode: None,
        policy: None,
        trace: launch.trace,
        labels: Vec::new(),
    };
    let attach = |thread_id: ThreadId| AttachThreadRequest {
        thread_id,
        after: None,
        agent_id: Some(launch.agent_id().to_owned()),
        cwd: Some(launch.cwd.clone()),
        trace: launch.trace,
        observe: false,
    };
    let created = async |handle: &HostHandle| {
        handle.send(create()).await.map(|state| OpenedThread {
            state,
            replay: None,
        })
    };
    let attached = async |handle: &HostHandle, thread_id| {
        handle
            .send(attach(thread_id))
            .await
            .map(|attached| OpenedThread {
                state: attached.state,
                replay: Some(attached.replay),
            })
    };
    match mode {
        StartMode::New => Ok((Some(created(handle).await?), Vec::new())),
        StartMode::Resume(thread_id) => {
            Ok((Some(attached(handle, thread_id.clone()).await?), Vec::new()))
        }
        StartMode::Continue => {
            // The Host lists the threads it has here first; headless runs aren't for
            // continuing interactively, so `weave threads` and `--resume <id>` reach those.
            let listed = handle
                .send(ListThreadsRequest {
                    agent_id: Some(launch.agent_id().to_owned()),
                    cwd: Some(launch.cwd.clone()),
                    repo: None,
                    activity: None,
                    cursor: None,
                    labels: Vec::new(),
                })
                .await?;
            match listed.threads.into_iter().find(|listing| !listing.headless) {
                Some(latest) => Ok((
                    Some(attached(handle, latest.info.session_id).await?),
                    Vec::new(),
                )),
                None => Ok((
                    Some(created(handle).await?),
                    vec!["No earlier thread here; started a new one".to_owned()],
                )),
            }
        }
        StartMode::Pick => {
            // Listing here surfaces sign-in requirements before the TUI starts.
            handle
                .send(ListThreadsRequest {
                    agent_id: Some(launch.agent_id().to_owned()),
                    cwd: Some(launch.cwd.clone()),
                    repo: None,
                    activity: None,
                    cursor: None,
                    labels: Vec::new(),
                })
                .await?;
            Ok((None, Vec::new()))
        }
    }
}

/// Sign in to `agent_id` through the Host, with `method` or one the user picks: in this
/// terminal for a terminal method, otherwise through the agent.
pub async fn sign_in_through(
    handle: &HostHandle,
    agent_id: &str,
    method: Option<&str>,
) -> anyhow::Result<()> {
    let got = handle
        .send(GetAgentRequest {
            agent_id: agent_id.to_owned(),
        })
        .await?;
    let name = got.agent.name.clone();
    let methods = &got.initialize.auth_methods;
    let chosen = pick_method(&name, methods, method, in_terminal())?;
    match chosen {
        AuthMethod::Terminal(terminal) => {
            let login = handle
                .send(TerminalSignInRequest {
                    agent_id: agent_id.to_owned(),
                    method_id: terminal.id.clone(),
                })
                .await?;
            run_command(&login.command, &login.args, &login.env)
        }
        other => {
            eprintln!("Signing in with {}…", other.name());
            handle
                .send(AuthenticateAgentRequest {
                    agent_id: agent_id.to_owned(),
                    method_id: other.id().clone(),
                })
                .await?;
            Ok(())
        }
    }
}

pub enum SignedIn {
    /// Signed in on this connection; retry.
    Ready,
    /// Signed in through a separate process; the protocol requires reconnecting.
    Reconnect,
}

/// Offer the agent's sign-in methods (or use `method`) and run the chosen one, talking to
/// the agent directly.
pub async fn sign_in(
    connection: &AgentConnection,
    events: &mut UnboundedReceiver<AgentEvent>,
    spec: &AgentSpec,
    method: Option<&str>,
) -> anyhow::Result<SignedIn> {
    let agent = connection
        .agent()
        .context("the connection is not initialized")?;
    let name = agent.agent_info.as_ref().map_or_else(
        || spec.command.clone(),
        |info| info.title.clone().unwrap_or_else(|| info.name.clone()),
    );
    let terminal = in_terminal();
    match pick_method(&name, &agent.auth_methods, method, terminal)? {
        AuthMethod::Terminal(terminal_method) => {
            run_terminal_sign_in(spec, terminal_method)?;
            Ok(SignedIn::Reconnect)
        }
        other => {
            eprintln!("Signing in with {}…", other.name());
            let mut stderr = std::io::stderr();
            let mut input = LineInput::Stdin(None);
            authenticate_with_ui(
                connection,
                events,
                &name,
                other.id().clone(),
                terminal,
                &mut stderr,
                &mut input,
                open_in_browser,
            )
            .await?;
            Ok(SignedIn::Ready)
        }
    }
}

struct UrlSummary {
    host: Option<String>,
    openable: bool,
    warnings: Vec<String>,
}

/// Inspect a URL locally without ever fetching it: extract its host, check whether it can be
/// opened in a browser, and surface the same safety warnings the TUI shows.
fn inspect_url(raw: &str) -> UrlSummary {
    let parsed = url::Url::parse(raw).ok();
    let host = parsed
        .as_ref()
        .and_then(|parsed| parsed.host_str().map(str::to_owned));
    let openable = parsed.as_ref().is_some_and(|parsed| {
        matches!(parsed.scheme(), "http" | "https") && parsed.host_str().is_some()
    });
    let mut warnings = Vec::new();
    match &parsed {
        None => warnings.push("This is not a valid URL.".to_owned()),
        Some(parsed) => {
            if parsed.scheme() != "https" {
                warnings.push(format!("Not encrypted: uses {}.", parsed.scheme()));
            }
            if host
                .as_deref()
                .is_some_and(|host| host.split('.').any(|label| label.starts_with("xn--")))
            {
                warnings.push("The host uses Punycode; it may imitate another site.".to_owned());
            }
            if matches!(parsed.host(), Some(url::Host::Ipv4(_) | url::Host::Ipv6(_))) {
                warnings.push("The host is a bare IP address.".to_owned());
            }
            if !parsed.username().is_empty() || parsed.password().is_some() {
                warnings.push("The URL embeds credentials before the host.".to_owned());
            }
        }
    }
    UrlSummary {
        host,
        openable,
        warnings,
    }
}

enum LineInput {
    /// Spawn a detached stdin reader thread only if an interactive prompt is actually needed.
    Stdin(Option<UnboundedReceiver<std::io::Result<Option<String>>>>),
    #[cfg(test)]
    Channel(UnboundedReceiver<std::io::Result<Option<String>>>),
}

impl LineInput {
    fn receiver(&mut self) -> &mut UnboundedReceiver<std::io::Result<Option<String>>> {
        match self {
            Self::Stdin(receiver) => receiver.get_or_insert_with(|| {
                let (tx, rx) = tokio::sync::mpsc::unbounded_channel();
                // Detached OS thread so a blocked stdin read does not hold up Tokio runtime
                // shutdown when the agent finishes sign-in before the user presses Enter.
                std::thread::spawn(move || {
                    let stdin = std::io::stdin();
                    let mut lock = stdin.lock();
                    loop {
                        let mut line = String::new();
                        match lock.read_line(&mut line) {
                            Ok(0) => {
                                let _ = tx.send(Ok(None));
                                break;
                            }
                            Ok(_) => {
                                if tx.send(Ok(Some(line))).is_err() {
                                    break;
                                }
                            }
                            Err(error) => {
                                let _ = tx.send(Err(error));
                                break;
                            }
                        }
                    }
                });
                rx
            }),
            #[cfg(test)]
            Self::Channel(receiver) => receiver,
        }
    }
}

fn write_url_prompt<W: Write>(out: &mut W, openable: bool) {
    if openable {
        let _ = write!(
            out,
            "Open in browser [o], open it yourself [c], or cancel [q] (default q): "
        );
    } else {
        let _ = write!(out, "Decline [n] or cancel [q] (default q): ");
    }
    let _ = out.flush();
}

/// Open a URL the user explicitly consented to, in their default browser. Nothing here fetches it.
fn open_in_browser(url: &str) -> std::io::Result<()> {
    #[cfg(all(unix, not(target_os = "macos")))]
    if std::env::var_os("DISPLAY").is_none() && std::env::var_os("WAYLAND_DISPLAY").is_none() {
        return Err(std::io::Error::new(
            std::io::ErrorKind::NotFound,
            "no graphical display",
        ));
    }
    #[cfg(target_os = "macos")]
    let mut command = std::process::Command::new("open");
    #[cfg(all(unix, not(target_os = "macos")))]
    let mut command = std::process::Command::new("xdg-open");
    #[cfg(windows)]
    let mut command = {
        let mut command = std::process::Command::new("cmd");
        command.args(["/C", "start", ""]);
        command
    };
    command
        .arg(url)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn()
        .map(drop)
}

/// Run `authenticate` while driving `events` so request-scoped URL elicitations (such as
/// Codex's device-code sign-in) are displayed and answered instead of hanging.
#[expect(clippy::too_many_arguments)]
async fn authenticate_with_ui<W, F>(
    connection: &AgentConnection,
    events: &mut UnboundedReceiver<AgentEvent>,
    agent_name: &str,
    method_id: AuthMethodId,
    terminal: bool,
    out: &mut W,
    input: &mut LineInput,
    mut open_url: F,
) -> Result<(), Error>
where
    W: Write,
    F: FnMut(&str) -> std::io::Result<()>,
{
    let auth = connection.authenticate(method_id);
    tokio::pin!(auth);
    let mut queued: VecDeque<ElicitationRequest> = VecDeque::new();
    loop {
        if let Some(request) = queued.pop_front() {
            let ElicitationMode::Url(url_mode) = &request.request.mode else {
                let _ = writeln!(
                    out,
                    "{agent_name} asked for input during sign-in that `weave agents login` does \
                     not support."
                );
                let _ = out.flush();
                let _ = request.cancel();
                continue;
            };
            let url = url_mode.url.clone();
            let summary = inspect_url(&url);
            let _ = writeln!(out);
            if !request.request.message.is_empty() {
                let _ = writeln!(out, "{}", request.request.message);
            }
            let _ = writeln!(out, "  URL:  {url}");
            if let Some(host) = &summary.host {
                let _ = writeln!(out, "  Host: {host}");
            }
            for warning in &summary.warnings {
                let _ = writeln!(out, "  Warning: {warning}");
            }
            if !terminal {
                let _ = writeln!(
                    out,
                    "Sign-in requires confirming this URL in a terminal; run interactively \
                     (e.g. `ssh -t`)."
                );
                let _ = out.flush();
                let _ = request.cancel();
                continue;
            }
            write_url_prompt(out, summary.openable);
            let pending_key = request.key;
            let mut pending = Some(request);
            loop {
                tokio::select! {
                    result = &mut auth => {
                        let _ = writeln!(out);
                        let _ = out.flush();
                        return result;
                    }
                    event = events.recv() => match event {
                        Some(AgentEvent::RequestWithdrawn(key)) if key == pending_key => {
                            if let Some(req) = pending.take() {
                                let _ = req.withdrawn();
                            }
                            let _ = writeln!(out);
                            let _ = out.flush();
                            break;
                        }
                        Some(AgentEvent::RequestWithdrawn(key)) => {
                            if let Some(index) = queued.iter().position(|req| req.key == key)
                                && let Some(withdrawn) = queued.remove(index)
                            {
                                let _ = withdrawn.withdrawn();
                            }
                        }
                        Some(AgentEvent::ElicitationRequested(other)) => {
                            queued.push_back(other);
                        }
                        Some(AgentEvent::PermissionRequested(perm)) => {
                            let _ = perm.cancel();
                        }
                        Some(AgentEvent::Disconnected(_)) | None => {
                            drop(pending);
                            let _ = writeln!(out);
                            let _ = out.flush();
                            return auth.await;
                        }
                        Some(_) => {}
                    },
                    line = input.receiver().recv() => match line {
                        None | Some(Err(_)) | Some(Ok(None)) => {
                            let _ = writeln!(out);
                            let _ = out.flush();
                            if let Some(req) = pending.take() {
                                let _ = req.cancel();
                            }
                            break;
                        }
                        Some(Ok(Some(raw))) => {
                            let answer = raw.trim().to_ascii_lowercase();
                            match answer.as_str() {
                                "" | "q" | "quit" | "cancel" => {
                                    if let Some(req) = pending.take() {
                                        let _ = req.cancel();
                                    }
                                    break;
                                }
                                "n" | "no" | "d" | "decline" => {
                                    if let Some(req) = pending.take() {
                                        let _ = req.decline();
                                    }
                                    break;
                                }
                                "c" | "continue" if summary.openable => {
                                    if let Some(req) = pending.take() {
                                        let _ = req.accept(None);
                                    }
                                    let _ = writeln!(out, "Waiting for sign-in to complete…");
                                    let _ = out.flush();
                                    break;
                                }
                                "o" | "open" if summary.openable => {
                                    if let Err(error) = open_url(&url) {
                                        let _ = writeln!(
                                            out,
                                            "Could not open a browser ({error}); open the URL \
                                             above yourself."
                                        );
                                    }
                                    if let Some(req) = pending.take() {
                                        let _ = req.accept(None);
                                    }
                                    let _ = writeln!(out, "Waiting for sign-in to complete…");
                                    let _ = out.flush();
                                    break;
                                }
                                _ => write_url_prompt(out, summary.openable),
                            }
                        }
                    },
                }
            }
            continue;
        }
        tokio::select! {
            result = &mut auth => return result,
            event = events.recv() => match event {
                Some(AgentEvent::ElicitationRequested(request)) => {
                    queued.push_back(request);
                }
                Some(AgentEvent::PermissionRequested(request)) => {
                    let _ = request.cancel();
                }
                Some(AgentEvent::Disconnected(_)) | None => return auth.await,
                Some(_) => {}
            },
        }
    }
}

/// Whether there's a person at a terminal to ask, rather than a script or an SSH command run
/// without one.
fn in_terminal() -> bool {
    std::io::stdin().is_terminal()
}

/// `method`, or the one the user chooses from `methods`, when there's a `terminal` to ask in.
fn pick_method<'a>(
    name: &str,
    methods: &'a [AuthMethod],
    method: Option<&str>,
    terminal: bool,
) -> anyhow::Result<&'a AuthMethod> {
    if methods.is_empty() {
        bail!("{name} requires sign-in but offers no sign-in methods; sign in with its own CLI");
    }
    match method {
        Some(id) => methods
            .iter()
            .find(|candidate| candidate.id().to_string() == id)
            .with_context(|| format!("{name} has no sign-in method {id:?}")),
        None if terminal => choose_method(name, methods),
        None => {
            let ids = methods
                .iter()
                .map(|method| format!("{} ({})", method.id(), method.name()))
                .collect::<Vec<_>>()
                .join(", ");
            bail!(
                "{name} needs you to sign in, and with no terminal to choose how in, name the \
                 method: --method <id>, one of {ids}"
            )
        }
    }
}

fn choose_method<'a>(agent: &str, methods: &'a [AuthMethod]) -> anyhow::Result<&'a AuthMethod> {
    let mut stderr = std::io::stderr();
    writeln!(stderr, "{agent} needs you to sign in.")?;
    for (index, method) in methods.iter().enumerate() {
        let kind = if matches!(method, AuthMethod::Terminal(_)) {
            " (in this terminal)"
        } else {
            ""
        };
        let description = method
            .description()
            .map(|text| format!(" — {text}"))
            .unwrap_or_default();
        writeln!(
            stderr,
            "  {}. {}{kind}{description}",
            index + 1,
            method.name()
        )?;
    }
    loop {
        write!(
            stderr,
            "Choose a method [1-{}], or q to quit: ",
            methods.len()
        )?;
        stderr.flush()?;
        let mut answer = String::new();
        if std::io::stdin().lock().read_line(&mut answer)? == 0 {
            bail!("sign-in cancelled");
        }
        let answer = answer.trim();
        if answer.eq_ignore_ascii_case("q") {
            bail!("sign-in cancelled");
        }
        if let Some(method) = answer
            .parse::<usize>()
            .ok()
            .and_then(|choice| methods.get(choice.wrapping_sub(1)))
        {
            return Ok(method);
        }
    }
}

/// Run the agent's own command with the method's arguments, interactively, as the spec defines.
fn run_terminal_sign_in(spec: &AgentSpec, method: &AuthMethodTerminal) -> anyhow::Result<()> {
    let login = spec.for_terminal_sign_in(method);
    run_command(&login.command, &login.args, &login.env)
}

/// Run a sign-in command in this terminal.
fn run_command(
    command: &str,
    args: &[String],
    env: &BTreeMap<String, String>,
) -> anyhow::Result<()> {
    let line = std::iter::once(command)
        .chain(args.iter().map(String::as_str))
        .collect::<Vec<_>>()
        .join(" ");
    if !in_terminal() {
        bail!(
            "signing in runs {line}, which needs a terminal; over SSH, give it one with `ssh -t`"
        );
    }
    eprintln!("Running {line} to sign in…");
    let status = std::process::Command::new(command)
        .args(args)
        .envs(env)
        .status()
        .with_context(|| format!("starting {command}"))?;
    if !status.success() {
        bail!("sign-in did not succeed ({status})");
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use pretty_assertions::assert_eq;
    use weave_host::DaemonPaths;

    use super::*;

    #[test]
    fn without_a_terminal_signing_in_names_its_method_rather_than_asking() {
        use weave_acp_core::schema::AuthMethodAgent;

        let methods = [
            AuthMethod::Agent(AuthMethodAgent::new("token", "Token")),
            AuthMethod::Terminal(AuthMethodTerminal::new("login", "Log in")),
        ];
        let error = pick_method("Fake", &methods, None, false)
            .err()
            .map(|error| error.to_string())
            .unwrap_or_default();
        assert!(error.contains("--method"), "{error}");
        assert!(error.contains("token (Token), login (Log in)"), "{error}");
        let named = pick_method("Fake", &methods, Some("login"), false).map(AuthMethod::id);
        assert_eq!(
            named.ok().map(ToString::to_string),
            Some("login".to_owned())
        );
    }

    /// A journal header as the Host writes one.
    fn record(paths: &DaemonPaths, thread_id: &str, choice: &str, cwd: &str) {
        let dir = paths.journals();
        std::fs::create_dir_all(&dir).expect("journals");
        let header = serde_json::json!({
            "type": "header",
            "version": 1,
            "threadId": thread_id,
            "agent": {"command": "npx", "args": [choice]},
            "choice": {"named": choice},
            "cwd": cwd,
            "policy": {},
            "createdMs": 0,
        });
        std::fs::write(
            dir.join(format!("{thread_id}.jsonl")),
            format!("{header}\n"),
        )
        .expect("journal");
    }

    #[tokio::test]
    async fn resuming_a_thread_uses_the_agent_and_directory_it_started_with() {
        let dir = tempfile::tempdir().expect("tempdir");
        let paths = DaemonPaths::in_dir(dir.path().to_path_buf());
        record(&paths, "s1", "codex", "/elsewhere/repo");
        let target = Target::Shared(paths);
        let resume = StartMode::Resume("s1".into());
        let claude = Some(AgentChoice::Named("claude".into()));
        let workspace = WorkspaceArgs::default();

        let chosen = choose(&resume, claude.clone(), &workspace, &target, None)
            .await
            .expect("choose");
        assert_eq!(chosen.agent, Some(AgentChoice::Named("codex".into())));
        assert_eq!(chosen.cwd, Some(PathBuf::from("/elsewhere/repo")));
        assert_eq!(
            chosen.note.as_deref(),
            Some(
                "Resuming s1 with codex, the agent it was started with (not claude) in \
                 /elsewhere/repo"
            )
        );

        // A thread weave has no record of opens as the command line says.
        let unknown = StartMode::Resume("s2".into());
        let chosen = choose(&unknown, claude.clone(), &workspace, &target, None)
            .await
            .expect("choose");
        assert_eq!(
            (chosen.agent, chosen.cwd, chosen.note),
            (claude, None, None)
        );
    }

    #[tokio::test]
    async fn continuing_uses_the_agent_last_used_here_unless_one_is_given() {
        let dir = tempfile::tempdir().expect("tempdir");
        let recent = Recent::at(dir.path().join("recent.json"));
        let workspace = WorkspaceArgs::default();
        let here = workspace.cwd().expect("cwd");
        recent.record(&here, &AgentChoice::Named("gemini".into()));
        let target = Target::Shared(DaemonPaths::in_dir(dir.path().to_path_buf()));

        let chosen = choose(
            &StartMode::Continue,
            None,
            &workspace,
            &target,
            Some(&recent),
        )
        .await
        .expect("choose");
        assert_eq!(chosen.agent, Some(AgentChoice::Named("gemini".into())));
        let given = Some(AgentChoice::Named("claude".into()));
        let chosen = choose(
            &StartMode::Continue,
            given.clone(),
            &workspace,
            &target,
            Some(&recent),
        )
        .await
        .expect("choose");
        assert_eq!(chosen.agent, given);
    }

    async fn connect_url_auth_fake() -> (AgentConnection, UnboundedReceiver<AgentEvent>) {
        use agent_client_protocol::Channel;
        use weave_acp_core::ClientOptions;
        use weave_fake_agent::FakeAgentConfig;

        let (client_side, agent_side) = Channel::duplex();
        let config = FakeAgentConfig {
            require_auth: true,
            url_auth: true,
            ..FakeAgentConfig::default()
        };
        tokio::spawn(weave_fake_agent::serve_with(agent_side, config));
        let (connection, events) = AgentConnection::connect(client_side, ClientOptions::default())
            .await
            .expect("connect");
        connection.initialize().await.expect("initialize");
        (connection, events)
    }

    #[tokio::test]
    async fn url_elicitation_continue_without_opening_completes_sign_in() {
        let (connection, mut events) = connect_url_auth_fake().await;
        let (tx, rx) = tokio::sync::mpsc::unbounded_channel();
        tx.send(Ok(Some("c\n".to_owned()))).expect("send");
        let mut input = LineInput::Channel(rx);
        let mut output = Vec::new();
        let mut opened = Vec::new();

        authenticate_with_ui(
            &connection,
            &mut events,
            "Fake Agent",
            "device-code".into(),
            true,
            &mut output,
            &mut input,
            |url| {
                opened.push(url.to_owned());
                Ok(())
            },
        )
        .await
        .expect("sign-in succeeds");

        assert!(opened.is_empty(), "continue must not launch a browser");
        let rendered = String::from_utf8(output).expect("utf-8");
        assert!(rendered.contains("TEST-1234"), "{rendered}");
        assert!(
            rendered.contains("https://example.com/device"),
            "{rendered}"
        );
        assert!(rendered.contains("Host: example.com"), "{rendered}");
        connection.shutdown().await;
    }

    #[tokio::test]
    async fn url_elicitation_open_calls_browser_and_completes_sign_in() {
        let (connection, mut events) = connect_url_auth_fake().await;
        let (tx, rx) = tokio::sync::mpsc::unbounded_channel();
        tx.send(Ok(Some("o\n".to_owned()))).expect("send");
        let mut input = LineInput::Channel(rx);
        let mut output = Vec::new();
        let mut opened = Vec::new();

        authenticate_with_ui(
            &connection,
            &mut events,
            "Fake Agent",
            "device-code".into(),
            true,
            &mut output,
            &mut input,
            |url| {
                opened.push(url.to_owned());
                Ok(())
            },
        )
        .await
        .expect("sign-in succeeds");

        assert_eq!(opened, vec!["https://example.com/device"]);
        connection.shutdown().await;
    }

    #[tokio::test]
    async fn url_elicitation_default_enter_cancels_without_opening() {
        let (connection, mut events) = connect_url_auth_fake().await;
        let (tx, rx) = tokio::sync::mpsc::unbounded_channel();
        tx.send(Ok(Some("\n".to_owned()))).expect("send");
        let mut input = LineInput::Channel(rx);
        let mut output = Vec::new();
        let mut opened = Vec::new();

        let error = authenticate_with_ui(
            &connection,
            &mut events,
            "Fake Agent",
            "device-code".into(),
            true,
            &mut output,
            &mut input,
            |url| {
                opened.push(url.to_owned());
                Ok(())
            },
        )
        .await
        .expect_err("default enter cancels sign-in");

        assert!(is_auth_required(&error), "{error}");
        assert!(opened.is_empty(), "default must not open a browser");
        connection.shutdown().await;
    }

    #[tokio::test]
    async fn url_elicitation_without_terminal_cancels_without_hanging() {
        let (connection, mut events) = connect_url_auth_fake().await;
        let (_tx, rx) = tokio::sync::mpsc::unbounded_channel();
        let mut input = LineInput::Channel(rx);
        let mut output = Vec::new();
        let mut opened = Vec::new();

        let error = authenticate_with_ui(
            &connection,
            &mut events,
            "Fake Agent",
            "device-code".into(),
            false,
            &mut output,
            &mut input,
            |url| {
                opened.push(url.to_owned());
                Ok(())
            },
        )
        .await
        .expect_err("non-terminal cancels sign-in");

        assert!(is_auth_required(&error), "{error}");
        assert!(opened.is_empty());
        let rendered = String::from_utf8(output).expect("utf-8");
        assert!(
            rendered.contains("https://example.com/device"),
            "{rendered}"
        );
        assert!(rendered.contains("requires confirming"), "{rendered}");
        connection.shutdown().await;
    }

    #[tokio::test]
    async fn url_elicitation_completes_automatically_when_agent_finishes_before_answer() {
        use std::time::Duration;

        use agent_client_protocol::Agent;
        use agent_client_protocol::Channel;
        use agent_client_protocol::Client;
        use agent_client_protocol::v1::ConnectionTo;
        use agent_client_protocol::v1::schema::AuthMethodAgent;
        use agent_client_protocol::v1::schema::AuthenticateRequest;
        use agent_client_protocol::v1::schema::AuthenticateResponse;
        use agent_client_protocol::v1::schema::CompleteElicitationNotification;
        use agent_client_protocol::v1::schema::CreateElicitationRequest;
        use agent_client_protocol::v1::schema::ElicitationRequestScope;
        use agent_client_protocol::v1::schema::ElicitationUrlMode;
        use agent_client_protocol::v1::schema::InitializeRequest;
        use agent_client_protocol::v1::schema::RequestId;
        use weave_acp_core::ClientOptions;

        let (client_side, agent_side) = Channel::duplex();
        tokio::spawn(async move {
            let _ = Agent
                .v1()
                .name("auto-complete-agent")
                .on_receive_request(
                    async move |request: InitializeRequest, responder, _cx| {
                        responder.respond(
                            InitializeResponse::new(request.protocol_version).auth_methods(vec![
                                AuthMethod::Agent(AuthMethodAgent::new(
                                    "device-code",
                                    "Device code",
                                )),
                            ]),
                        )
                    },
                    agent_client_protocol::on_receive_request!(),
                )
                .on_receive_request(
                    async move |_request: AuthenticateRequest,
                                responder,
                                cx: ConnectionTo<Client>| {
                        let client = cx.clone();
                        cx.spawn(async move {
                            let elicitation_id = "auto-1".to_owned();
                            let pending = client.send_request(CreateElicitationRequest::new(
                                ElicitationUrlMode::new(
                                    ElicitationRequestScope::new(RequestId::Str(
                                        "auth-auto".into(),
                                    )),
                                    elicitation_id.clone(),
                                    "https://example.com/device",
                                ),
                                "Enter code AUTO-9999",
                            ));
                            tokio::time::sleep(Duration::from_millis(50)).await;
                            drop(pending);
                            let _ = client.send_notification(CompleteElicitationNotification::new(
                                elicitation_id,
                            ));
                            responder.respond(AuthenticateResponse::new())
                        })
                    },
                    agent_client_protocol::on_receive_request!(),
                )
                .connect_with(agent_side, async move |cx: ConnectionTo<Client>| {
                    cx.incoming_closed().await;
                    Ok(())
                })
                .await;
        });

        let (connection, mut events) =
            AgentConnection::connect(client_side, ClientOptions::default())
                .await
                .expect("connect");
        connection.initialize().await.expect("initialize");

        // Never send any line on `input`; the agent finishes out of band while waiting.
        let (_tx, rx) = tokio::sync::mpsc::unbounded_channel();
        let mut input = LineInput::Channel(rx);
        let mut output = Vec::new();

        tokio::time::timeout(
            Duration::from_secs(5),
            authenticate_with_ui(
                &connection,
                &mut events,
                "Auto Agent",
                "device-code".into(),
                true,
                &mut output,
                &mut input,
                |_| Ok(()),
            ),
        )
        .await
        .expect("must not hang")
        .expect("out-of-band completion succeeds");

        let rendered = String::from_utf8(output).expect("utf-8");
        assert!(rendered.contains("AUTO-9999"), "{rendered}");
        assert!(rendered.ends_with('\n'), "{rendered:?}");
        connection.shutdown().await;
    }

    #[test]
    fn url_inspection_flags_suspicious_urls_and_refuses_invalid_ones() {
        let ok = inspect_url("https://auth.openai.com/codex/device");
        assert_eq!(ok.host.as_deref(), Some("auth.openai.com"));
        assert!(ok.openable);
        assert!(ok.warnings.is_empty());

        let http_ip = inspect_url("http://user:pass@127.0.0.1:8080/login");
        assert!(http_ip.openable);
        assert_eq!(http_ip.warnings.len(), 3, "{:?}", http_ip.warnings);

        let punycode = inspect_url("https://xn--pypal-4ve.com/login");
        assert!(punycode.openable);
        assert!(punycode.warnings.iter().any(|w| w.contains("Punycode")));

        let invalid = inspect_url("not a url");
        assert!(!invalid.openable);
        assert!(invalid.host.is_none());
        assert_eq!(invalid.warnings, vec!["This is not a valid URL."]);

        let js = inspect_url("javascript:alert(1)");
        assert!(!js.openable);
    }
}
