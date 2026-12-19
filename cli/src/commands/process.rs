//! Process views share the typed directory protocol with weave api call.
//! Leaving a view only closes its connection. Only stop sends cancellation.
mod attach;
pub(super) use attach::follow;

use std::io::Read as _;
use std::io::Write as _;
use std::process::ExitCode;

use anyhow::Context as _;
use anyhow::bail;
use anyhow::ensure;
use clap::Subcommand;
use weave_remote::pairing::random_id;
use weave_thread_protocol::v2::ProcessAction as Action;
use weave_thread_protocol::v2::ProcessInfo as Info;
use weave_thread_protocol::v2::ProcessResult as Reply;

use super::api::process as send;
use crate::ask;

pub const LOG: &str = "warn";

fn key() -> String {
    format!("proc-{}", random_id(16))
}

#[derive(clap::Args)]
pub struct Args {
    #[command(subcommand)]
    command: Option<Command>,
    /// Print structured receipts or output pages.
    #[arg(long, global = true)]
    json: bool,
}

#[derive(clap::Args)]
struct Launch {
    /// Run in this cloud Project ID from weave projects.
    #[arg(long, conflicts_with = "tree")]
    project: Option<String>,
    /// A short label for this Process.
    #[arg(long)]
    name: Option<String>,
    /// Use this accessible Working Tree instead of your default.
    #[arg(long)]
    tree: Option<String>,
    /// A Working Tree, Environment and Computer combination from process resources.
    #[arg(long, requires = "expected", conflicts_with = "tree")]
    choice: Option<String>,
    /// Inventory revision from process resources.
    #[arg(long, requires = "choice")]
    expected: Option<String>,
    /// Reuse the key to recover this exact plan or launch.
    #[arg(long, default_value_t = key(), hide_default_value = true)]
    key: String,
    /// Show the placement, deadline and price without accepting.
    #[arg(long, conflicts_with = "approve")]
    plan: bool,
    /// Accept the proposed launch without prompting.
    #[arg(long)]
    approve: bool,
}

#[derive(Subcommand)]
enum Command {
    /// Show authorized Working Tree, Environment and Computer choices without starting work.
    Resources {
        /// Show launch options for a cloud Project ID from weave projects.
        #[arg(long)]
        project: Option<String>,
    },
    /// List Processes across all Sessions and Threads.
    #[command(alias = "list")]
    Ls,
    /// Start a fresh command. Quote the shell program as one argument.
    Start {
        command: String,
        /// Keep stdin open and return immediately.
        #[arg(long)]
        background: bool,
        #[command(flatten)]
        launch: Launch,
    },
    /// Open a persistent interactive Terminal and print its Process ID.
    Terminal {
        /// Shell name (bash, sh or zsh).
        #[arg(long)]
        shell: Option<String>,
        #[command(flatten)]
        launch: Launch,
    },
    /// Show control, placement, spending, publication and exit details.
    Inspect { id: String },
    /// Read bounded output. Reports any bytes lost before your cursor.
    Logs {
        id: String,
        #[arg(long, default_value_t = 0)]
        cursor: u64,
        /// Keep reading until the Process ends.
        #[arg(long, short)]
        follow: bool,
    },
    /// Follow interactively. First input takes control. Ctrl-] detaches without stopping.
    Attach { id: String },
    /// Send text once without adding a newline. Reads stdin when omitted.
    Input {
        id: String,
        text: Option<String>,
        /// Require this input epoch. Defaults to the current epoch.
        #[arg(long)]
        epoch: Option<u64>,
        /// Reuse only for the same input at the same epoch.
        #[arg(long, default_value_t=key(), hide_default_value=true)]
        key: String,
    },
    /// Hand input to one Thread, or use --take to reclaim it.
    Handoff {
        id: String,
        #[arg(required_unless_present = "take", conflicts_with = "take")]
        thread_id: Option<String>,
        #[arg(long)]
        take: bool,
    },
    /// Keep an active command running after its turn ends.
    Background { id: String },
    /// Add time within the approved spending limit. Defaults to one hour.
    Extend {
        id: String,
        #[arg(long)]
        hours: Option<u64>,
        /// Automatically renew by one hour until the budget or provider limit is reached.
        #[arg(long)]
        keep_alive: Option<bool>,
        /// Reuse to recover a lost extension receipt without buying time twice.
        #[arg(long, default_value_t=key(), hide_default_value=true)]
        key: String,
    },
    /// Explicitly stop work and publish any edits.
    Stop { id: String },
}

async fn status(action: Action) -> anyhow::Result<Info> {
    let Reply::Status { process } = send(action).await? else {
        bail!("expected Process state")
    };
    Ok(process)
}
pub(super) async fn inspect(id: &str) -> anyhow::Result<Info> {
    status(Action::Inspect { id: id.into() }).await
}

fn safe(text: &str) -> String {
    text.chars()
        .map(|c| if c.is_control() { ' ' } else { c })
        .collect()
}

fn display(info: &Info, json: bool) -> anyhow::Result<()> {
    if json {
        println!("{}", serde_json::to_string(info)?);
    } else {
        println!(
            "{}  {:?}  {:?}  {}  {}  {}  {}",
            safe(&info.id),
            info.state,
            info.mode,
            safe(&info.name),
            safe(&info.computer),
            safe(&info.tree),
            safe(&info.detail)
        );
    }
    Ok(())
}

async fn launch(
    options: Launch,
    command: Option<String>,
    background: Option<bool>,
    shell: Option<String>,
    json: bool,
) -> anyhow::Result<ExitCode> {
    let Launch {
        project,
        name,
        tree,
        choice,
        expected,
        key,
        plan,
        approve,
    } = options;
    let proposal = super::api::project_process(
        project,
        Action::Plan {
            command,
            background,
            shell,
            script: None,
            name,
            tree,
            choice,
            expected,
            key: key.clone(),
        },
    )
    .await?;
    let Reply::Plan {
        id,
        approval,
        summary,
    } = &proposal
    else {
        bail!("expected launch plan")
    };
    if plan {
        if json {
            println!("{}", serde_json::to_string(&proposal)?)
        } else {
            println!(
                "{}\nRepeat with --key {} --approve to start this Process.",
                safe(summary),
                safe(&key)
            );
        }
        return Ok(ExitCode::SUCCESS);
    }
    if !approve {
        eprintln!("{}", safe(summary));
        ensure!(
            ask::can(),
            "approval required, repeat with --key {} --approve",
            safe(&key)
        );
        eprint!("Start this Process? [y/N] ");
        std::io::stderr().flush()?;
        let mut answer = String::new();
        std::io::stdin().read_line(&mut answer)?;
        if !matches!(answer.trim().to_ascii_lowercase().as_str(), "y" | "yes") {
            return Ok(ExitCode::FAILURE);
        }
    }
    let info = status(Action::Start {
        id: id.clone(),
        approval: approval.clone(),
    })
    .await
    .with_context(|| format!("inspect {id} or retry the same launch with --key {key:?}"))?;
    display(&info, json)?;
    if background == Some(false) {
        return attach::follow(id, 0, true, false, json).await;
    }
    Ok(ExitCode::SUCCESS)
}

pub async fn command(args: Args) -> anyhow::Result<ExitCode> {
    let json = args.json;
    let action = match args.command.unwrap_or(Command::Ls) {
        Command::Resources { project } => {
            let Reply::Resources { choices } =
                super::api::project_process(project, Action::Resources {}).await?
            else {
                bail!("expected Computer options")
            };
            if json {
                println!("{}", serde_json::to_string(&choices)?);
            } else {
                for option in &choices.options {
                    println!(
                        "{}  {}  {}/{}  {}@{}  {}  {}",
                        safe(&option.id),
                        safe(&option.label),
                        safe(&option.tree),
                        safe(&option.directory),
                        safe(option.environment.as_deref().unwrap_or_default()),
                        safe(option.version.as_deref().unwrap_or_default()),
                        safe(option.profile.as_deref().unwrap_or_default()),
                        safe(option.computer.as_deref().unwrap_or("Automatic"))
                    );
                }
                println!("Revision  {}", safe(&choices.revision));
            }
            return Ok(ExitCode::SUCCESS);
        }
        Command::Ls => {
            let mut before = None;
            loop {
                let Reply::List {
                    processes,
                    before: next,
                } = send(Action::List { before }).await?
                else {
                    bail!("expected Process list")
                };
                for process in processes {
                    display(&process, json)?;
                }
                let Some(cursor) = next else {
                    return Ok(ExitCode::SUCCESS);
                };
                ensure!(
                    cursor < before.unwrap_or(u64::MAX),
                    "invalid Process cursor"
                );
                before = Some(cursor);
            }
        }
        Command::Start {
            command,
            background,
            launch: options,
        } => return launch(options, Some(command), Some(background), None, json).await,
        Command::Terminal {
            shell,
            launch: options,
        } => return launch(options, None, None, shell, json).await,
        Command::Inspect { id } => {
            let info = inspect(&id).await?;
            if json {
                display(&info, true)?;
            } else {
                println!("{}", serde_json::to_string_pretty(&info)?);
            }
            return Ok(ExitCode::SUCCESS);
        }
        Command::Logs { id, cursor, follow } => {
            return attach::follow(&id, cursor, follow, false, json).await;
        }
        Command::Attach { id } => return attach::follow(&id, 0, true, true, json).await,
        Command::Input {
            id,
            text,
            epoch,
            key,
        } => {
            let epoch = match epoch {
                Some(n) => n,
                None => inspect(&id).await?.epoch,
            };
            let text = match text {
                Some(s) => s,
                None => {
                    let mut s = String::new();
                    std::io::stdin().take(12001).read_to_string(&mut s)?;
                    ensure!(s.len() <= 12000, "send at most 12000 bytes per input");
                    s
                }
            };
            Action::Input {
                id,
                key,
                epoch,
                text,
            }
        }
        Command::Handoff { id, thread_id, .. } => Action::Handoff {
            epoch: inspect(&id).await?.epoch,
            id,
            key: key(),
            thread_id,
        },
        Command::Stop { id } => Action::Stop { id, key: key() },
        Command::Background { id } => Action::Background { id, key: key() },
        Command::Extend {
            id,
            hours,
            keep_alive,
            key,
        } => Action::Extend {
            id,
            hours: hours.or_else(|| keep_alive.is_none().then_some(1)),
            keep_alive,
            key,
        },
    };
    let info = status(action).await?;
    display(&info, json)?;
    Ok(ExitCode::SUCCESS)
}
