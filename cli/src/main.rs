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
mod service;
mod ssh;
mod start;
mod turn;

use std::io::IsTerminal;
use std::path::PathBuf;
use std::process::ExitCode;

use anyhow::Context;
use clap::Parser;
use clap::Subcommand;
use tracing_subscriber::EnvFilter;
use tracing_subscriber::filter::filter_fn;
use tracing_subscriber::layer::SubscriberExt as _;
use tracing_subscriber::util::SubscriberInitExt as _;

use crate::commands::agents;
use crate::commands::daemon;
use crate::commands::devices;
use crate::commands::hosts;
use crate::commands::run;
use crate::commands::schedules;
use crate::commands::terminals;
use crate::commands::threads;
use crate::commands::worktrees;
use crate::exit::Status;

/// Inspect and control Weave. Without a command, show status.
#[derive(Parser)]
#[command(name = "weave", version)]
struct Cli {
    #[command(subcommand)]
    command: Option<Command>,
}

#[derive(Subcommand)]
enum Command {
    /// Discover and call Weave operations.
    #[command(subcommand)]
    Api(commands::api::Api),
    /// Work with native Threads by ID, through the Dispatcher.
    #[command(subcommand)]
    Thread(commands::api::Thread),
    /// Show your Dispatcher and authenticated device.
    Whoami,
    /// Run one prompt on a native Thread. Use host-run for legacy agent options.
    Run(commands::api::jobs::Run),
    /// Legacy ACP headless run on a Host.
    HostRun(run::RunArgs),
    /// Show the Dispatcher and connected Hosts.
    Status {
        /// Print machine-readable JSON.
        #[arg(long)]
        json: bool,
    },
    /// Threads open in the weave Host: list, read, prompt or steer them, stop a turn, or close
    /// one.
    #[command(name = "threads")]
    Threads(threads::ThreadsArgs),
    /// The agents weave launches: list them, move them to their newest releases, sign in to or
    /// out of one, or try one with a prompt.
    Agents(agents::AgentsArgs),
    /// Schedule a prompt for a Bot or Thread, run it now, or inspect earlier occurrences.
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
    /// Named long-lived Pi Threads for messages, schedules and webhook rules.
    Bots(commands::api::jobs::Bots),
    /// Legacy ACP Bots and their Host schedules.
    HostBots(commands::bots::BotsArgs),
    /// List requests waiting for you across your Hosts, without marking them seen.
    Inbox(commands::inbox::InboxArgs),
    /// Pair one of your devices, or another computer, with the Dispatcher, through which it
    /// reaches your Hosts. Run it where the Dispatcher runs.
    Pair(devices::PairArgs),
    /// Devices paired with the Dispatcher: list them, or revoke one.
    Devices(devices::DevicesArgs),
    /// List the Host's terminals or attach to one here.
    #[command(name = "terminals", alias = "terminal")]
    Terminals(terminals::TerminalsArgs),
    /// Check screen sharing on this Mac, or request access for its Host.
    Screens(commands::screens::ScreensArgs),
    /// Git worktrees: what worktrunk asks the weave Host before it removes one.
    Worktrees(worktrees::WorktreesArgs),
    /// Manage the weave Host, which runs agents so their threads outlive clients.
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

fn main() -> ExitCode {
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
    cli: Cli,
    restart: Option<weave_dispatcher::credentials::RestartStore>,
) -> anyhow::Result<ExitCode> {
    match cli.command.unwrap_or(Command::Status { json: false }) {
        Command::Status { json } => {
            log_to_stderr("warn");
            commands::dispatcher::status(&dispatcher::paths()?, json).await?;
            Ok(ExitCode::SUCCESS)
        }
        Command::Api(args) => logged("warn", commands::api::command(args)).await,
        Command::Thread(args) => logged("warn", commands::api::thread(args)).await,
        Command::Whoami => logged("warn", commands::api::whoami()).await,
        Command::Run(args) => logged("warn", commands::api::jobs::run(args)).await,
        Command::HostRun(args) => logged(run::LOG, run::command(args)).await,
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
        Command::Bots(args) => logged("warn", commands::api::jobs::bots(args)).await,
        Command::HostBots(args) => logged(commands::bots::LOG, commands::bots::command(args)).await,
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

#[cfg(test)]
mod tests {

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
            "host-run",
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
        assert!(parses(&["weave", "bots", "add", "odin"]));
        assert!(parses(&["weave", "bots", "send", "odin", "hello", "there"]));
        assert!(!parses(&[
            "weave", "bots", "add", "odin", "--agent", "fake"
        ]));
        assert!(!parses(&["weave", "run", "--agent", "fake", "hi"]));
        // Threads are named the same way everywhere.
        assert!(parses(&["weave", "run", "--resume", "s1", "again"]));
        assert!(parses(&["weave", "host-run", "--continue", "again"]));
        assert!(!parses(&["weave", "--continue"]));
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
        assert!(!parses(&[
            "weave",
            "--project",
            "odin",
            "--host",
            "homelab"
        ]));
        assert!(!parses(&["weave", "--project", "odin", "--cwd", "/tmp"]));
        assert!(parses(&["weave", "host-run", "--project", "odin", "hi"]));
        assert!(!parses(&[
            "weave",
            "host-run",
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
        assert!(schedule(&["--thread", "wt-test", "--cron", "@daily"]));
        assert!(!schedule(&[
            "--thread", "wt-test", "--agent", "claude", "--cron", "@daily"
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
            "host-bots",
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
        assert!(!parses(&["weave", "host-bots", "add", "odin"]), "an agent");
        assert!(parses(&[
            "weave",
            "host-bots",
            "send",
            "odin",
            "hello",
            "there"
        ]));
        assert!(parses(&["weave", "host-bots", "new-thread", "odin"]));
        assert!(!parses(&[
            "weave",
            "host-bots",
            "update",
            "odin",
            "--mode",
            "a",
            "--no-mode"
        ]));
        assert!(!parses(&[
            "weave",
            "host-bots",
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
        text.push_str(&format!("$ {name} --help\n"));
        for line in rendered.trim_end().lines() {
            text.push_str(line.trim_end());
            text.push('\n');
        }
        for command in command.get_subcommands_mut() {
            if !command.is_hide_set() && command.get_name() != "help" {
                text.push('\n');
                help(command, text);
            }
        }
    }
}
