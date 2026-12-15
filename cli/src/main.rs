// The Host's handlers, which this binary instantiates for the Host it runs in-process, chain
// past the default limit of 128 in a release build on Linux (E0275), as weave-host's own do.
#![recursion_limit = "256"]

mod args;
mod ask;
mod background;
mod clock;
mod commands;
mod config;
mod dispatcher;
mod exit;
mod host;
mod paired;
mod projects;
mod recent;
mod rex_threads;
mod service;
mod ssh;
mod start;
mod turn;

use std::fs::File;
use std::io::IsTerminal;
use std::path::PathBuf;
use std::process::ExitCode;
use std::sync::Mutex;
use std::sync::OnceLock;

use anyhow::Context;
use clap::Parser;
use clap::Subcommand;
use tracing_subscriber::EnvFilter;
use tracing_subscriber::filter::filter_fn;
use tracing_subscriber::layer::SubscriberExt as _;
use tracing_subscriber::util::SubscriberInitExt as _;

use crate::args::AgentArgs;
use crate::args::AgentChoice;
use crate::args::ThreadArgs;
use crate::args::WorkspaceArgs;
use crate::commands::agents;
use crate::commands::daemon;
use crate::commands::devices;
use crate::commands::hosts;
use crate::commands::run;
use crate::commands::schedules;
use crate::commands::terminals;
use crate::commands::threads;
use crate::commands::worktrees;
use crate::config::AlternateScreen;
use crate::exit::Status;
use crate::host::Target;
use crate::recent::Recent;
use weave_host_protocol::threads::ThreadId;

/// Terminal client for ACP agents.
#[derive(Parser)]
#[command(name = "weave", version, args_conflicts_with_subcommands = true)]
struct Cli {
    #[command(subcommand)]
    command: Option<Command>,

    #[command(flatten)]
    agent: AgentArgs,

    #[command(flatten)]
    workspace: WorkspaceArgs,

    #[command(flatten)]
    thread: ThreadArgs,

    /// Write diagnostics to this file (with --no-daemon, agent stderr too).
    #[arg(long)]
    log_file: Option<PathBuf>,

    /// Run inline instead of fullscreen: a viewport below the prompt, with history in the
    /// terminal's own scrollback. Also `alternate_screen = "never"` under `[tui]` in the config.
    #[arg(long)]
    no_alt_screen: bool,

    /// Run the agent in a Host inside this process rather than the shared weave Host, so its
    /// threads end when weave does. Also `enabled = false` under `[daemon]` in the config.
    #[arg(long)]
    no_daemon: bool,

    /// Open the thread on another of your Hosts, by its id or name as `weave hosts` lists them,
    /// through the Dispatcher. A new thread works in this directory's counterpart under the
    /// home there, unless --cwd names one there.
    #[arg(long, value_name = "HOST", conflicts_with = "no_daemon")]
    host: Option<String>,

    /// Work in a Project, by its name or id as `weave projects` lists them: in its location on
    /// the Host, a repository's primary worktree. On this computer's Host unless --host names
    /// another; a Project with no location there is refused.
    #[arg(long, value_name = "PROJECT", conflicts_with = "cwd")]
    project: Option<String>,

    /// Show only the thread's transcript, for the composer in this Rex block: how a thread's
    /// TUI opens its transcript pane above itself in Rex (WVE-258).
    #[arg(long, value_name = "BLOCK", requires = "resume", hide = true)]
    transcript_for: Option<String>,

    /// Show the thread in detail, read-only, until Esc: what Ctrl+T opens over a thread's
    /// Rex panes (WVE-261).
    #[arg(
        long,
        requires = "resume",
        conflicts_with = "transcript_for",
        hide = true
    )]
    detail: bool,
}

#[derive(Subcommand)]
enum Command {
    /// Run one prompt in a headless thread in the weave Host, printing the reply.
    Run(run::RunArgs),
    /// Threads open in the weave Host: list, read, prompt or steer them, stop a turn, or close
    /// one.
    #[command(name = "threads")]
    Threads(threads::ThreadsArgs),
    /// The agents weave launches: list them, move them to their newest releases, sign in to or
    /// out of one, or try one with a prompt.
    Agents(agents::AgentsArgs),
    /// The Dispatcher's schedules, which start a headless turn on one of your Hosts, or prompt
    /// one of your Bots, at the times a cron expression gives or once: list, add, remove,
    /// pause, resume or run one, or see what they did.
    Schedules(schedules::SchedulesArgs),
    /// Connect the Dispatcher to an optional public webhook Edge.
    Edge(commands::edge::Edge),
    /// Manage external event sources and inspect their health.
    Connections(commands::ingress::Connections),
    /// Route signed events to a Bot, a thread or your inbox.
    Rules(commands::ingress::Rules),
    /// Your Hosts the Dispatcher starts work on: list them, have one join it, or remove one.
    Hosts(hosts::HostsArgs),
    /// Your Projects, which the Dispatcher keeps, each with a location on one or more of your
    /// Hosts: list them, register a directory as one, rename one, or remove one.
    Projects(commands::projects::ProjectsArgs),
    /// Your credentials, which the Dispatcher keeps encrypted: what lets your agents and git
    /// act as you. Unlock them after the Dispatcher starts, lock them, or keep, list and remove
    /// one.
    Credentials(commands::credentials::CredentialsArgs),
    /// Your terminal dotfiles repository, which the Dispatcher pulls from git and syncs across
    /// your Hosts as file-level symlinks.
    Dotfiles(commands::dotfiles::DotfilesArgs),
    /// Your Bots, which the Dispatcher keeps: assistants with a home of their own on one of
    /// your Hosts, working there in one thread at a time. List them, add, show, change or
    /// remove one, send one a prompt, or start its new thread.
    Bots(commands::bots::BotsArgs),
    /// List requests waiting for you across your Hosts, without marking them seen.
    Inbox(commands::inbox::InboxArgs),
    /// Pair one of your devices, or another computer, with the Dispatcher, through which it
    /// reaches your Hosts. Run it where the Dispatcher runs.
    Pair(devices::PairArgs),
    /// Devices paired with the Dispatcher: list them, or revoke one.
    Devices(devices::DevicesArgs),
    /// The weave Host's terminals: show one here, as the TUI does in a Rex pane.
    #[command(name = "terminals", alias = "terminal")]
    Terminals(terminals::TerminalsArgs),
    /// Check screen sharing on this Mac, or request access for its Host.
    Screens(commands::screens::ScreensArgs),
    /// Git worktrees: what worktrunk asks the weave Host before it removes one.
    Worktrees(worktrees::WorktreesArgs),
    /// Manage the weave Host, which runs agents so their threads outlive the TUI.
    Daemon(daemon::DaemonArgs),
    /// The Dispatcher, which starts work on your Hosts while you're away: run, start, stop or
    /// install it, or pair this computer with it where it runs on another.
    Dispatcher(commands::dispatcher::DispatcherArgs),
    /// `weave agents login`, by the name it had before `agents`, which the Host's and the app's
    /// sign-in messages gave.
    #[command(hide = true)]
    Login(agents::LoginArgs),
    /// `weave agents logout`, by the name it had before `agents`.
    #[command(hide = true)]
    Logout(agents::LogoutArgs),
    /// The weave Host's MCP server for an agent: relays MCP on stdio to the Host's MCP socket,
    /// which the environment names. The Host declares it to agents; it isn't for people.
    #[command(hide = true)]
    McpBridge,
    /// Git credential helper for the weave Host's agents and terminals (ADR 0036): asks the
    /// Host's local git credential socket for a Project's token. Configured by the Host via
    /// `GIT_CONFIG_*`; it isn't for people.
    #[command(hide = true)]
    GitCredential { action: Option<String> },
}

/// The terminal's Program Resume token, taken out of the environment before anything starts
/// (WVE-254).
static RESUME_TOKEN: OnceLock<Option<String>> = OnceLock::new();

fn main() -> ExitCode {
    // Taken before any thread starts, so that nothing weave runs, the Host it starts or the
    // agents there, can tell the terminal to resume in the TUI's place.
    let token = std::env::var(weave_tui::RESUME_TOKEN_VARIABLE)
        .ok()
        .filter(|token| !token.is_empty());
    // SAFETY: no other thread exists yet, so nothing reads the environment while it changes.
    unsafe { std::env::remove_var(weave_tui::RESUME_TOKEN_VARIABLE) };
    let _ = RESUME_TOKEN.set(token);
    // Take systemd's descriptor before the runtime or login shell can inherit it.
    // SAFETY: still single-threaded, and no other code takes activation descriptors.
    let restart = unsafe { weave_dispatcher::credentials::RestartStore::take() };
    let runtime = match tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
    {
        Ok(runtime) => runtime,
        Err(error) => {
            eprintln!("Error: starting the runtime: {error}");
            return ExitCode::FAILURE;
        }
    };
    runtime.block_on(async {
        match command(Cli::parse(), restart).await {
            Ok(code) => code,
            Err(error) => {
                eprintln!("Error: {error:?}");
                Status::of_error(&error).into()
            }
        }
    })
}

async fn command(
    mut cli: Cli,
    restart: Option<weave_dispatcher::credentials::RestartStore>,
) -> anyhow::Result<ExitCode> {
    let Some(command) = cli.command.take() else {
        return tui(cli).await;
    };
    match command {
        Command::Run(args) => logged(run::LOG, run::command(args)).await,
        Command::Threads(args) => logged(threads::LOG, threads::command(args)).await,
        Command::Agents(args) => logged(agents::LOG, agents::command(args)).await,
        Command::Edge(args) => logged("warn", commands::edge::command(args)).await,
        Command::Connections(args) => logged("warn", commands::ingress::connections(args)).await,
        Command::Rules(args) => logged("warn", commands::ingress::rules(args)).await,
        Command::Schedules(args) => logged(schedules::LOG, schedules::command(args)).await,
        Command::Hosts(args) => logged(hosts::LOG, hosts::command(args)).await,
        Command::Projects(args) => {
            logged(commands::projects::LOG, commands::projects::command(args)).await
        }
        Command::Credentials(args) => {
            logged(
                commands::credentials::LOG,
                commands::credentials::command(args),
            )
            .await
        }
        Command::Dotfiles(args) => {
            logged(commands::dotfiles::LOG, commands::dotfiles::command(args)).await
        }
        Command::Bots(args) => logged(commands::bots::LOG, commands::bots::command(args)).await,
        Command::Inbox(args) => logged(commands::inbox::LOG, commands::inbox::command(args)).await,
        Command::Pair(args) => logged(devices::LOG, devices::pair(args)).await,
        Command::Devices(args) => logged(devices::LOG, devices::command(args)).await,
        Command::Terminals(args) => logged(terminals::LOG, terminals::command(args)).await,
        Command::Screens(args) => {
            logged(commands::screens::LOG, commands::screens::command(args)).await
        }
        Command::Worktrees(args) => logged(worktrees::LOG, worktrees::command(args)).await,
        Command::Daemon(args) => logged(daemon::LOG, daemon::command(args)).await,
        Command::Dispatcher(args) => {
            logged(
                commands::dispatcher::LOG,
                commands::dispatcher::command(args, restart),
            )
            .await
        }
        Command::Login(args) => logged(agents::LOG, agents::login(args)).await,
        Command::Logout(args) => logged(agents::LOG, agents::logout(args)).await,
        // Stdout carries MCP; diagnostics go to stderr, the agent's to keep.
        Command::McpBridge => logged("warn", mcp_bridge()).await,
        // Stdout carries git's credential protocol; stay quiet on stderr.
        Command::GitCredential { action } => {
            weave_host::git_credentials::helper(
                action.as_deref(),
                tokio::io::stdin(),
                tokio::io::stdout(),
            )
            .await?;
            Ok(ExitCode::SUCCESS)
        }
    }
}

/// A subcommand, with its diagnostics on stderr at `level` unless `RUST_LOG` says otherwise.
async fn logged(
    level: &str,
    command: impl Future<Output = anyhow::Result<ExitCode>>,
) -> anyhow::Result<ExitCode> {
    log_to_stderr(level);
    command.await
}

/// The TUI, which owns the terminal, so diagnostics can only go to a file.
async fn tui(cli: Cli) -> anyhow::Result<ExitCode> {
    if let Some(path) = &cli.log_file {
        let file =
            File::create(path).with_context(|| format!("creating log {}", path.display()))?;
        tracing_subscriber::fmt()
            .with_env_filter(env_filter("info,agent_stderr=debug"))
            .with_writer(Mutex::new(file))
            .with_ansi(false)
            .finish()
            .with(filter_fn(keep_diagnostic))
            .init();
    }
    run_tui(cli).await.map(|()| ExitCode::SUCCESS)
}

/// `weave mcp-bridge`: relay the agent's MCP between stdio and the Host's MCP socket.
async fn mcp_bridge() -> anyhow::Result<ExitCode> {
    let socket = std::env::var_os(weave_host::mcp::SOCKET_VARIABLE)
        .map(PathBuf::from)
        .context("the weave Host starts this for its agents; it has no MCP socket to relay to")?;
    let token = std::env::var(weave_host::mcp::TOKEN_VARIABLE)
        .context("the weave Host starts this for its agents; it has no token to relay with")?;
    weave_host::mcp::relay(&socket, &token, tokio::io::stdin(), tokio::io::stdout())
        .await
        .with_context(|| format!("relaying to {}", socket.display()))?;
    Ok(ExitCode::SUCCESS)
}

/// Diagnostics (including agent stderr at `RUST_LOG=agent_stderr=debug`) go to stderr.
fn log_to_stderr(default: &str) {
    tracing_subscriber::fmt()
        .with_env_filter(env_filter(default))
        .with_writer(std::io::stderr)
        // Colors only for a terminal: a background daemon's stderr is its log file.
        .with_ansi(std::io::stderr().is_terminal())
        .finish()
        .with(filter_fn(keep_diagnostic))
        .init();
}

// ACP 5.2 formats a nested handler chain by quoting each previous description
// again. On the Dispatcher's chain, even the warning for invalid RPC parameters
// can exhaust memory before the client gets its error. Filter these events by
// metadata, before their arguments are evaluated. Keep other SDK diagnostics.
fn keep_diagnostic(metadata: &tracing::Metadata<'_>) -> bool {
    metadata.target() != "agent_client_protocol::jsonrpc::incoming_actor"
        || metadata.fields().field("handler").is_none()
}

fn env_filter(default: &str) -> EnvFilter {
    let filter = EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new(default));
    // At TRACE the SDK logs every line on the wire, with only environment and header values
    // taken out. A passphrase or a credential's value is on the Dispatcher's (ADR 0036), so
    // those lines are never logged, whatever `RUST_LOG` asks for.
    match WIRE_LINES_BELOW_TRACE.parse() {
        Ok(directive) => filter.add_directive(directive),
        Err(_) => filter,
    }
}

/// The filter directive that keeps the SDK's log of raw wire lines off.
const WIRE_LINES_BELOW_TRACE: &str = "agent_client_protocol::jsonrpc::transport_actor=debug";

async fn run_tui(mut cli: Cli) -> anyhow::Result<()> {
    let mode = cli.thread.mode();
    let explicit = cli.agent.choice();
    let recent = Recent::default_location();
    let disabled = cli.agent.load_config()?.daemon.enabled == Some(false);
    let host = cli.host.as_deref();
    let target = Target::choose(host.is_none() && (cli.no_daemon || disabled), host).await?;
    if let Some(project) = &cli.project {
        let dir = crate::projects::directory(project, target.on()).await?;
        cli.workspace.in_project(dir);
    }
    let chosen = start::choose(
        &mode,
        explicit.clone(),
        &cli.workspace,
        &target,
        recent.as_ref(),
    )
    .await?;
    let transcript_for = cli.transcript_for.take();
    // A pane of a thread's, which says nothing of its own on the way in or out.
    let pane = transcript_for.is_some() || cli.detail;
    if let Some(note) = chosen.note.as_ref().filter(|_| !pane) {
        eprintln!("{note}");
    }
    let elsewhere = target.carried().map(|carry| carry.host.clone());
    let launch = cli.agent.host_launch(
        &cli.workspace,
        chosen.agent,
        chosen.cwd,
        elsewhere.as_deref(),
    )?;
    let host = target.host(&launch, &cli.workspace, cli.agent.config_file())?;
    let no_alt_screen = cli.no_alt_screen;
    let screen = match (no_alt_screen, launch.config.tui.alternate_screen) {
        (true, _) | (false, AlternateScreen::Never) => weave_tui::ScreenMode::Inline,
        (false, AlternateScreen::Auto | AlternateScreen::Always) => {
            weave_tui::ScreenMode::Fullscreen
        }
    };
    let started = start::start(&launch, &host, &mode).await?;
    // Another computer's directories aren't this one's to remember.
    if let Some(recent) = recent.as_ref().filter(|_| elsewhere.is_none()) {
        recent.record(&launch.cwd, &launch.agent);
    }
    let (agent_name, agent_version) = match started.agent.agent_info.clone() {
        Some(info) => (info.title.unwrap_or(info.name), Some(info.version)),
        None => (launch.agent.describe(), None),
    };
    let (status_line, unknown) = status_line_items(&launch.config);
    let mut notices = started.notices;
    if !unknown.is_empty() {
        notices.push(format!(
            "Unknown status line items {}; expected some of {}",
            unknown.join(", "),
            weave_tui::StatusItem::names().join(", ")
        ));
    }
    if let Some(trace) = started
        .opened
        .as_ref()
        .and_then(|opened| opened.state.trace.as_ref())
    {
        notices.push(format!("Tracing the agent to {}", trace.display()));
    }
    let exit = weave_tui::run(
        weave_tui::Connected {
            connection: started.connection,
            events: started.events,
            agent_id: launch.agent_id().to_owned(),
            agent_name,
            agent_version,
            agent: started.agent,
            cwd: launch.cwd.clone(),
            additional_directories: launch.additional_directories.clone(),
            trace: launch.trace,
            opened: started.opened,
            notices,
            host: host.elsewhere(),
        },
        weave_tui::UiOptions {
            screen,
            status_line,
            notifications: launch.config.tui.notifications.unwrap_or(true),
            terminal_title: launch.config.tui.terminal_title.unwrap_or(true),
            vim: launch.config.tui.vim.unwrap_or(false),
            images: launch.config.tui.images != config::Images::Never,
            rendering: weave_tui::Rendering {
                mermaid: launch.config.tui.mermaid.unwrap_or(true),
                math: launch.config.tui.math.unwrap_or(true),
            },
            detachable: host.is_shared(),
            reconnect: host.reconnector(),
            dismissed_updates: weave_tui::dismissed_updates_file(),
            split_in_rex: launch.config.tui.split_in_rex.unwrap_or(true),
            transcript_for: transcript_for.clone(),
            detail: cli.detail,
            resume_token: RESUME_TOKEN.get().cloned().flatten(),
            log_file: cli.log_file.clone(),
        },
    )
    .await;
    host.finish().await;
    let exit = exit?;
    // A transcript pane closes with its thread or its composer, which says how to come back,
    // and starts again, quietly, to replay the thread at a new width (WVE-261).
    if pane {
        return if exit.reload {
            reload(None, None, true)
        } else {
            Ok(())
        };
    }
    // Name the agent when the command line didn't, or named another, so a resume reopens the
    // thread with its own.
    let agent = (explicit.as_ref() != Some(&launch.agent)).then_some(&launch.agent);
    if exit.reload {
        return reload(exit.active_thread.as_ref(), agent, false);
    }
    // Fullscreen leaves nothing behind in the terminal, so say how to get back, as Codex does.
    if let Some(thread_id) = exit.resumable_thread {
        let command = resume_command(std::env::args().skip(1), &thread_id.to_string(), agent);
        if exit.turn_running && host.is_shared() {
            println!("The turn carries on in the weave Host. To attach again, run: {command}");
        } else {
            println!("To continue this thread, run: {command}");
        }
    }
    Ok(())
}

/// The configured status line items, and any names that aren't items.
fn status_line_items(config: &config::Config) -> (Vec<weave_tui::StatusItem>, Vec<String>) {
    let Some(names) = &config.tui.status_line else {
        return (weave_tui::StatusItem::DEFAULT.to_vec(), Vec::new());
    };
    let mut items = Vec::new();
    let mut unknown = Vec::new();
    for name in names {
        match weave_tui::StatusItem::parse(name) {
            Some(item) => items.push(item),
            None => unknown.push(name.clone()),
        }
    }
    (items, unknown)
}

/// `/reload`: replace this process with whatever weave binary is at its path now (a rebuilt
/// one, say), reattaching to `thread` (or starting as this one did, without one). The Host
/// and its agents carry on regardless. A Rex `pane` says nothing, and has its width already.
fn reload(
    thread: Option<&ThreadId>,
    agent: Option<&AgentChoice>,
    pane: bool,
) -> anyhow::Result<()> {
    let args: Vec<String> = match thread {
        Some(thread_id) => resume_args(std::env::args().skip(1), &thread_id.to_string(), agent),
        None => std::env::args().skip(1).collect(),
    };
    let executable = std::env::current_exe().context("finding the weave executable")?;
    let mut command = std::process::Command::new(&executable);
    command.args(&args);
    if pane {
        command.env_remove(weave_tui::PANE_COLUMNS_VARIABLE);
    } else {
        eprintln!("Reloading weave…");
    }
    // The reloaded weave is the same program in the same terminal, which resumes it.
    if let Some(token) = RESUME_TOKEN.get().cloned().flatten() {
        command.env(weave_tui::RESUME_TOKEN_VARIABLE, token);
    }
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        // Only returns if it couldn't.
        Err(command.exec()).with_context(|| format!("reloading {}", executable.display()))
    }
    #[cfg(not(unix))]
    {
        let status = command
            .status()
            .with_context(|| format!("reloading {}", executable.display()))?;
        std::process::exit(status.code().unwrap_or(1));
    }
}

/// This invocation's command line, reopening `thread_id` in place of any thread choice.
fn resume_command(
    args: impl IntoIterator<Item = String>,
    thread_id: &str,
    agent: Option<&AgentChoice>,
) -> String {
    let mut words = vec!["weave".to_owned()];
    words.extend(resume_args(args, thread_id, agent));
    args::shell_words(&words)
}

/// This invocation's arguments, reopening `thread_id` in place of any thread choice, and
/// naming `agent` in place of the one given, when there's one to name.
fn resume_args(
    args: impl IntoIterator<Item = String>,
    thread_id: &str,
    agent: Option<&AgentChoice>,
) -> Vec<String> {
    let mut words = Vec::new();
    let mut agent_command = Vec::new();
    match agent {
        Some(AgentChoice::Named(id)) => words.extend(["--agent".to_owned(), id.clone()]),
        Some(AgentChoice::Command(command)) => {
            agent_command.push("--".to_owned());
            agent_command.extend(command.iter().cloned());
        }
        None => {}
    }
    let mut args = args.into_iter().peekable();
    while let Some(arg) = args.next() {
        match arg.as_str() {
            // The agent named instead replaces the one the command line gave.
            "--agent" if agent.is_some() => {
                args.next();
            }
            _ if agent.is_some() && arg.starts_with("--agent=") => {}
            "--" if agent.is_some() => break,
            "--" => {
                agent_command.push(arg);
                agent_command.extend(args.by_ref());
            }
            "--continue" => {}
            // The optional id is the next word, unless that is another option.
            "--resume" => {
                args.next_if(|next| !next.starts_with('-'));
            }
            _ if arg.starts_with("--resume=") => {}
            _ => words.push(arg),
        }
    }
    words.extend(["--resume".to_owned(), thread_id.to_owned()]);
    words.extend(agent_command);
    words
}

#[cfg(test)]
mod tests {
    use pretty_assertions::assert_eq;

    use super::*;

    #[test]
    fn an_invalid_request_does_not_format_the_sdk_handler_chain() {
        let subscriber = tracing_subscriber::registry().with(filter_fn(keep_diagnostic));
        let evaluated = std::cell::Cell::new(false);
        let describe = || {
            evaluated.set(true);
            "chain"
        };
        tracing::subscriber::with_default(subscriber, || {
            tracing::warn!(target: "agent_client_protocol::jsonrpc::incoming_actor",
                handler = ?describe(), "Handler errored");
            assert!(!evaluated.get());
            tracing::warn!(target: "agent_client_protocol::jsonrpc::incoming_actor",
                method = ?describe(), "Other diagnostic");
            assert!(evaluated.get());
        });
    }

    #[test]
    fn the_command_line_is_well_formed() {
        use clap::CommandFactory;
        Cli::command().debug_assert();
        let parses = |line: &[&str]| Cli::try_parse_from(line).is_ok();
        // Prompts come first and the custom agent command last, in run and smoke alike.
        assert!(parses(&[
            "weave",
            "run",
            "--approve",
            "read,edit",
            "fix",
            "it",
            "--",
            "agent",
            "--acp"
        ]));
        assert!(parses(&[
            "weave",
            "agents",
            "smoke",
            "hi",
            "--approve",
            "all"
        ]));
        // Threads are named the same way everywhere.
        assert!(parses(&["weave", "run", "--resume", "s1", "again"]));
        assert!(parses(&["weave", "run", "--continue", "again"]));
        assert!(parses(&["weave", "--continue"]));
        assert!(!parses(&["weave", "run", "--session", "s1", "again"]));
        // Signing in takes no workspace.
        assert!(parses(&[
            "weave", "agents", "login", "--agent", "claude", "--trace", "t.jsonl"
        ]));
        assert!(!parses(&["weave", "agents", "login", "--cwd", "/tmp"]));
        assert!(parses(&["weave", "inbox", "--json"]));
        assert!(parses(&["weave", "inbox", "list", "--json"]));
        // What a command lists by default, it lists by name too.
        for noun in [
            "threads",
            "agents",
            "schedules",
            "hosts",
            "devices",
            "projects",
            "bots",
            "inbox",
            "credentials",
        ] {
            assert!(parses(&["weave", noun]), "{noun}");
            assert!(parses(&["weave", noun, "list"]), "{noun}");
        }
        // And the Host and the Dispatcher say how they are.
        assert!(parses(&["weave", "daemon"]));
        assert!(parses(&["weave", "dispatcher"]));
        assert!(!parses(&["weave", "worktrees"]));
        assert!(parses(&["weave", "threads"]));
        assert!(parses(&["weave", "threads", "close", "s1"]));
        assert!(parses(&["weave", "threads", "list", "--json"]));
        // "Session" names ADR 0031's Sessions now, so threads' old name is gone (WVE-200).
        assert!(!parses(&["weave", "sessions", "list"]));
        // Pairing is the Dispatcher's alone, by the names the person manages (WVE-197).
        assert!(!parses(&["weave", "dispatcher", "pair"]));
        assert!(!parses(&["weave", "dispatcher", "devices"]));
        assert!(parses(&["weave", "pair", "--json"]));
        assert!(parses(&["weave", "devices", "revoke", "d-1"]));
        // A Project names the directory, so it can't be given one too (WVE-189).
        assert!(parses(&["weave", "--project", "odin", "--host", "homelab"]));
        assert!(!parses(&["weave", "--project", "odin", "--cwd", "/tmp"]));
        assert!(parses(&["weave", "run", "--project", "odin", "hi"]));
        assert!(!parses(&[
            "weave",
            "run",
            "--project",
            "odin",
            "--cwd",
            "/tmp",
            "hi"
        ]));
        assert!(parses(&["weave", "threads", "--project", "odin"]));
        assert!(parses(&[
            "weave",
            "threads",
            "list",
            "--project",
            "odin",
            "--json"
        ]));
        assert!(parses(&[
            "weave", "projects", "add", "--to", "odin", "--host", "homelab"
        ]));
        assert!(!parses(&[
            "weave", "projects", "add", "--to", "odin", "--name", "x"
        ]));
        assert!(parses(&[
            "weave",
            "projects",
            "update",
            "odin",
            "--remove-host",
            "homelab"
        ]));
        assert!(parses(&[
            "weave",
            "projects",
            "update",
            "odin",
            "--git-credential",
            "personal-git"
        ]));
        assert!(parses(&[
            "weave",
            "projects",
            "update",
            "odin",
            "--clear-git-credential"
        ]));
        assert!(!parses(&[
            "weave",
            "projects",
            "update",
            "odin",
            "--git-credential",
            "personal-git",
            "--clear-git-credential"
        ]));
        assert!(parses(&[
            "weave",
            "projects",
            "add",
            "--git-credential",
            "personal-git"
        ]));
        assert!(!parses(&[
            "weave",
            "projects",
            "add",
            "--to",
            "odin",
            "--git-credential",
            "personal-git"
        ]));
        assert!(parses(&["weave", "git-credential", "get"]));
        assert!(parses(&["weave", "hosts", "launch", "--name", "cloud-1"]));
        assert!(parses(&["weave", "hosts", "machines"]));
        assert!(parses(&[
            "weave",
            "hosts",
            "machines",
            "config",
            "--fly-app",
            "weave-hosts",
            "--tailscale-client-id",
            "k123456CNTRL"
        ]));
        assert!(!parses(&[
            "weave",
            "hosts",
            "machines",
            "config",
            "--tailscale-client-id",
            "k123456CNTRL",
            "--clear-tailscale-client-id"
        ]));
        assert!(parses(&["weave", "hosts", "destroy", "cloud-1"]));
        // A Bot is named in place of where a schedule runs, and a time in place of a cron
        // expression (WVE-118).
        let schedule = |more: &[&str]| {
            let mut line = vec!["weave", "schedules", "add", "tick"];
            line.extend_from_slice(more);
            line.extend_from_slice(&["--", "hi"]);
            parses(&line)
        };
        assert!(schedule(&["--bot", "odin", "--cron", "0 9 * * *"]));
        assert!(schedule(&["--bot", "odin", "--at", "2026-11-12 09:00"]));
        assert!(schedule(&[
            "--host",
            "studio",
            "--agent",
            "claude",
            "--at",
            "2026-11-12 09:00"
        ]));
        assert!(!schedule(&["--bot", "odin"]), "a time is needed");
        assert!(!schedule(&["--host", "studio", "--agent", "claude"]));
        assert!(!schedule(&["--cron", "0 9 * * *", "--host", "studio"]));
        assert!(!schedule(&[
            "--bot",
            "odin",
            "--cron",
            "0 9 * * *",
            "--at",
            "2026-11-12 09:00"
        ]));
        for alongside in [
            &["--host", "studio"][..],
            &["--agent", "claude"],
            &["--cwd", "/tmp"],
            &["--project", "odin"],
            &["--thread", "t-1"],
            &["--mode", "plan"],
            &["--approve", "read"],
            &["--allow-overlap"],
        ] {
            let mut more = vec!["--bot", "odin", "--cron", "0 9 * * *"];
            more.extend_from_slice(alongside);
            assert!(!schedule(&more), "--bot with {alongside:?}");
        }
        assert!(parses(&[
            "weave",
            "bots",
            "add",
            "odin",
            "--agent",
            "claude",
            "--approve",
            "read,edit",
            "--new-thread-at",
            "04:00",
            "--pause-after",
            "6h"
        ]));
        assert!(!parses(&["weave", "bots", "add", "odin"]), "an agent");
        assert!(parses(&["weave", "bots", "send", "odin", "hello", "there"]));
        assert!(parses(&["weave", "bots", "new-thread", "odin"]));
        assert!(!parses(&[
            "weave",
            "bots",
            "update",
            "odin",
            "--mode",
            "a",
            "--no-mode"
        ]));
        assert!(!parses(&[
            "weave",
            "bots",
            "update",
            "odin",
            "--approve",
            "read",
            "--no-approve"
        ]));
    }

    /// Names commands had before, which messages, scripts and open panes still give.
    #[test]
    fn commands_answer_to_their_earlier_names() {
        let command = |line: &[&str]| Cli::try_parse_from(line).ok().and_then(|cli| cli.command);
        // As the TUI's Rex panes ran it.
        assert!(matches!(
            command(&["weave", "terminal", "attach", "t-1"]),
            Some(Command::Terminals(_))
        ));
        // As the Host's sign-in error and the app gave it; both run `agents::login`.
        assert!(matches!(
            command(&["weave", "login", "--agent", "claude", "--method", "m"]),
            Some(Command::Login(_))
        ));
        assert!(matches!(
            command(&["weave", "logout", "--agent", "claude"]),
            Some(Command::Logout(_))
        ));
    }

    /// Every command's `--help`, depth first, so a change to the command line shows in review.
    #[test]
    fn every_command_says_what_it_does() {
        use clap::CommandFactory;
        let mut command = Cli::command();
        command.build();
        let mut text = String::new();
        help(&mut command, &mut text);
        insta::assert_snapshot!(text);
    }

    fn help(command: &mut clap::Command, text: &mut String) {
        let name = command
            .get_bin_name()
            .unwrap_or(command.get_name())
            .to_owned();
        let rendered = command.render_long_help().to_string();
        text.push_str(&format!("$ {name} --help\n{}\n", rendered.trim_end()));
        for command in command.get_subcommands_mut() {
            if !command.is_hide_set() && command.get_name() != "help" {
                text.push('\n');
                help(command, text);
            }
        }
    }

    fn words(line: &str) -> Vec<String> {
        line.split(' ').map(str::to_owned).collect()
    }

    #[test]
    fn the_resume_command_replaces_the_thread_choice() {
        assert_eq!(
            resume_command(words("--agent claude --continue"), "s1", None),
            "weave --agent claude --resume s1"
        );
        assert_eq!(
            resume_command(words("--resume old --no-fs"), "s1", None),
            "weave --no-fs --resume s1"
        );
        assert_eq!(
            resume_command(words("--resume --cwd /tmp/repo"), "s1", None),
            "weave --cwd /tmp/repo --resume s1"
        );
        assert_eq!(
            resume_command(words("--resume=old -- ./agent --acp"), "s1", None),
            "weave --resume s1 -- ./agent --acp"
        );
        let quoted = resume_command(vec!["--cwd".into(), "it's here".into()], "s1", None);
        assert_eq!(quoted, "weave --cwd 'it'\\''s here' --resume s1");
        // An agent the command line didn't name, such as the one `--continue` found, is named.
        let codex = AgentChoice::Named("codex".into());
        assert_eq!(
            resume_command(words("--continue --no-fs"), "s1", Some(&codex)),
            "weave --agent codex --no-fs --resume s1"
        );
        let custom = AgentChoice::Command(vec!["./agent".into(), "--acp".into()]);
        assert_eq!(
            resume_command(words("--continue"), "s1", Some(&custom)),
            "weave --resume s1 -- ./agent --acp"
        );
        // As arguments, for /reload to start again with.
        assert_eq!(
            resume_args(words("--continue --no-alt-screen"), "s1", Some(&codex)),
            words("--agent codex --no-alt-screen --resume s1")
        );
        // A resumed thread's own agent replaces the one given.
        assert_eq!(
            resume_command(words("--agent claude --resume s1"), "s1", Some(&codex)),
            "weave --agent codex --resume s1"
        );
        assert_eq!(
            resume_command(words("--resume s1 -- ./other"), "s1", Some(&codex)),
            "weave --agent codex --resume s1"
        );
    }
}
