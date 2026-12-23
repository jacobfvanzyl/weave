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
mod service;
mod ssh;
mod turn;

use anyhow::Context as _;
use std::path::PathBuf;
use std::process::ExitCode;

use clap::Parser;
use clap::Subcommand;
use std::io::IsTerminal;
use tracing_subscriber::EnvFilter;
use tracing_subscriber::util::SubscriberInitExt as _;

use crate::commands::daemon;
use crate::commands::devices;
use crate::commands::hosts;
use crate::commands::schedules;
use crate::commands::terminals;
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
    /// Start or reattach to a local Weave Agent Thread.
    Agent(commands::agent::Args),
    /// Work with native Threads by ID, through the Dispatcher.
    #[command(subcommand)]
    Thread(commands::api::Thread),
    /// Publish and inspect immutable Thread configurations.
    #[command(subcommand)]
    Template(commands::api::templates::Template),
    /// List, group, fork and share Working Trees.
    Trees(commands::api::library::Trees),
    /// Browse and edit a Working Tree without starting a Computer.
    Tree {
        /// Select a Working Tree ID. Omit for the original tree.
        #[arg(long, visible_alias = "tree", global = true)]
        project: Option<String>,
        #[command(subcommand)]
        action: commands::api::tree::Tree,
    },
    /// Run commands, open Terminals, attach Working Trees and manage Computers.
    Compute(commands::compute::Args),
    /// List and control shared Processes and persistent Terminals.
    #[command(hide = true)]
    Process(commands::process::Args),
    /// Show your Dispatcher and authenticated device.
    Whoami,
    /// Run one prompt on a native Thread.
    Run(commands::api::jobs::Run),
    /// Show the Dispatcher and connected Hosts.
    Status {
        /// Print machine-readable JSON.
        #[arg(long)]
        json: bool,
    },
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
    /// List Projects, import files, work with Git and sync a folder. Use --host-locations for a separate Host catalog.
    Projects(commands::projects::ProjectsArgs),
    /// Manage encrypted Dispatcher credentials for Git and services.
    Credentials(commands::credentials::CredentialsArgs),
    /// Your terminal dotfiles repository, which the Dispatcher pulls from git and syncs across
    /// your Hosts as file-level symlinks.
    Dotfiles(commands::dotfiles::DotfilesArgs),
    /// Named long-lived Pi Threads for messages, schedules and webhook rules.
    Bots(commands::api::jobs::Bots),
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
    /// Manage machine services on this Host.
    Daemon(daemon::DaemonArgs),
    /// The Dispatcher, which starts work on your Hosts while you're away: run, start, stop or
    /// install it, or pair this computer with it where it runs on another.
    Dispatcher(commands::dispatcher::DispatcherArgs),
    /// Relay MCP over stdio to an explicitly configured socket.
    #[command(hide = true)]
    McpBridge,
    /// Git credential helper for the weave Host's terminals (ADR 0036): asks the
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
        Command::Agent(args) => commands::agent::command(args),
        Command::Thread(args) => logged("warn", commands::api::thread(args)).await,
        Command::Template(args) => logged("warn", commands::api::templates::command(args)).await,
        Command::Trees(args) => logged("warn", commands::api::library::command(args)).await,
        Command::Tree { project, action } => {
            let project = project.filter(|p| p != "working");
            logged("warn", commands::api::tree::command(project, action)).await
        }
        Command::Compute(args) => {
            logged(commands::compute::LOG, commands::compute::command(args)).await
        }
        Command::Process(args) => {
            logged(commands::process::LOG, commands::process::command(args)).await
        }
        Command::Whoami => logged("warn", commands::api::whoami()).await,
        Command::Run(args) => logged("warn", commands::api::jobs::run(args)).await,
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
        .context("MCP relay requires WEAVE_MCP_SOCKET")?;
    let token = std::env::var(weave_host::mcp::TOKEN_VARIABLE)
        .context("MCP relay requires WEAVE_MCP_TOKEN")?;
    weave_host::mcp::relay(&socket, &token, tokio::io::stdin(), tokio::io::stdout())
        .await
        .with_context(|| format!("relaying to {}", socket.display()))?;
    Ok(ExitCode::SUCCESS)
}

/// Diagnostics go to stderr.
fn log_to_stderr(default: &str) {
    tracing_subscriber::fmt()
        .with_env_filter(env_filter(default))
        .with_writer(std::io::stderr)
        // Colors only for a terminal: a background daemon's stderr is its log file.
        .with_ansi(std::io::stderr().is_terminal())
        .finish()
        .init();
}

fn env_filter(default: &str) -> EnvFilter {
    EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new(default))
}

#[cfg(test)]
mod tests {

    use super::*;

    #[test]
    fn the_command_line_is_well_formed() {
        use clap::CommandFactory;
        Cli::command().debug_assert();
        let parses = |line: &[&str]| Cli::try_parse_from(line).is_ok();
        for removed in ["agents", "host-run", "host-bots", "threads"] {
            assert!(!parses(&["weave", removed]));
        }
        assert!(!parses(&["weave", "credentials", "login", "codex"]));
        assert!(!parses(&["weave", "credentials", "renew"]));
        assert!(!parses(&[
            "weave",
            "credentials",
            "set",
            "test",
            "--kind",
            "sign-in"
        ]));
        assert!(parses(&["weave", "bots", "add", "odin"]));
        assert!(parses(&["weave", "bots", "send", "odin", "hello", "there"]));
        assert!(!parses(&[
            "weave", "bots", "add", "odin", "--agent", "fake"
        ]));
    }
    #[test]
    fn issuing_defaults_require_a_computer_and_file_only_grants_can_omit_it() {
        let mut issue = vec![
            "weave",
            "compute",
            "grants",
            "issue",
            "T3",
            "--project",
            "working",
            "--credential-out",
            "guest.key",
        ];
        assert!(matches!(
            Cli::try_parse_from(&issue),
            Err(e) if e.kind() == clap::error::ErrorKind::MissingRequiredArgument
        ));
        let mut files = issue.clone();
        files.extend([
            "--permission",
            "readFiles,editFiles",
            "--tree-access",
            "write",
        ]);
        assert!(Cli::try_parse_from(files).is_ok());
        issue.extend(["--computer", "one,two"]);
        assert!(Cli::try_parse_from(issue).is_ok());
        assert!(
            Cli::try_parse_from([
                "weave",
                "compute",
                "grants",
                "narrow",
                "grant",
                "--max-runs",
                "1",
            ])
            .is_ok()
        );
    }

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
