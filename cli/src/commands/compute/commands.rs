//! Paired Compute v1. Closing this client never sends a stop.
use std::io::IsTerminal as _;
use std::io::Write as _;
use std::os::unix::process::CommandExt as _;
use std::path::PathBuf;
use std::process::ExitCode;

use crate::commands::api::execute;
use crate::commands::process;
use crate::commands::terminals::filter::Filter;
use crate::exit::Status;
use anyhow::Context as _;
use anyhow::ensure;
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use clap::Subcommand;
use weave_remote::pairing::random_id;
use weave_thread_protocol::v2::CommandAction as Action;
use weave_thread_protocol::v2::CommandInfo;
use weave_thread_protocol::v2::CommandResult as Reply;
use weave_thread_protocol::v2::ProcessState as State;
use weave_thread_protocol::v2::ProcessStream;

fn fresh() -> String {
    format!("exec-{}", random_id(16))
}

#[derive(Subcommand)]
pub(super) enum Command {
    /// Show named Computers, including managed ones, without waking them.
    #[command(alias = "ls", alias = "inventory")]
    List,
    /// Use the independent local Compute registry. Try direct list or direct status ID.
    Direct {
        /// Standalone Compute arguments, passed literally.
        #[arg(trailing_var_arg = true, allow_hyphen_values = true, required = true)]
        args: Vec<String>,
    },
    /// Run once on a named Computer. Example: weave compute exec macbook -- uname -sm
    Exec {
        computer: String,
        /// Sync this folder with a Computer from direct list. Uses the local Compute registry.
        #[arg(long, conflicts_with_all = ["tree", "wait_ms"])]
        here: bool,
        /// Continue syncing while the program runs on a supported direct Computer.
        #[arg(long, requires = "here")]
        continuous: bool,
        /// Working Tree ID from weave trees ls. Omit to use private Computer storage.
        #[arg(long)]
        tree: Option<String>,
        /// Require this exact published Working Tree revision.
        #[arg(long, requires = "tree")]
        revision: Option<u64>,
        /// Allocate a Terminal. Reconnect with weave compute connect ID.
        #[arg(long, short = 't')]
        pty: bool,
        /// Wait up to this many milliseconds for a quick result. Zero returns a handle immediately.
        #[arg(long,value_parser=clap::value_parser!(u64).range(0..=10000))]
        wait_ms: Option<u64>,
        /// Return immediately with the command ID.
        #[arg(long, conflicts_with = "wait_ms")]
        detach: bool,
        /// Reuse this key and identical arguments to recover a lost reply.
        #[arg(long)]
        key: Option<String>,
        /// Literal program and arguments after --. For shell syntax use -- sh -c '...'.
        #[arg(last=true,required=true,num_args=1..)]
        argv: Vec<String>,
    },
    /// Synchronize a Working Tree to this Computer, without executing project code.
    Attach {
        computer: String,
        tree: String,
        #[arg(long)]
        revision: Option<u64>,
        #[arg(long,default_value_t=fresh(),hide_default_value=true)]
        key: String,
    },
    /// Disconnect an idle Working Tree. Its files stay in Weave.
    Detach {
        computer: String,
        tree: String,
        #[arg(long,default_value_t=fresh(),hide_default_value=true)]
        key: String,
    },
    /// Show synchronized Working Trees and their last verified revisions.
    Attachments { computer: Option<String> },
    /// List commands, optionally on one Computer.
    Commands {
        computer: Option<String>,
        #[arg(long)]
        before: Option<u64>,
    },
    /// Wait for a result. A timeout leaves the command running.
    Wait {
        id: String,
        /// Stop waiting after this many seconds. Omit for no timeout.
        #[arg(long)]
        timeout: Option<u64>,
    },
    /// Replay output from a byte cursor. Earlier bytes can expire.
    #[command(alias = "logs")]
    Output {
        id: String,
        #[arg(long, default_value_t = 0)]
        cursor: u64,
        #[arg(long, short)]
        follow: bool,
    },
    /// Reconnect to a Terminal. Type to take control, Ctrl-] to disconnect.
    Connect { id: String },
    /// Send UTF-8 stdin once at the specified ownership epoch.
    Input {
        id: String,
        #[arg(long)]
        epoch: u64,
        #[arg(long,default_value_t=fresh(),hide_default_value=true)]
        key: String,
    },
    /// Change Terminal dimensions.
    Resize {
        id: String,
        columns: u64,
        rows: u64,
        #[arg(long)]
        epoch: u64,
        #[arg(long,default_value_t=fresh(),hide_default_value=true)]
        key: String,
    },
    /// Hand Terminal input to the original agent or reclaim it with --take.
    Handoff {
        id: String,
        #[arg(long)]
        epoch: u64,
        #[arg(long)]
        take: bool,
        #[arg(long,default_value_t=fresh(),hide_default_value=true)]
        key: String,
    },
    /// Request cancellation and final publication.
    Stop {
        id: String,
        #[arg(long,default_value_t=fresh(),hide_default_value=true)]
        key: String,
    },
    /// Extend a managed command within its budget.
    Extend {
        id: String,
        #[arg(long, default_value_t = 1)]
        hours: u64,
        #[arg(long,default_value_t=fresh(),hide_default_value=true)]
        key: String,
    },
}

// This service takes a shell script. Quote every word, including empty
// strings. Passing a single argument must not opt into shell evaluation.
fn shell(argv: &[String]) -> String {
    argv.iter()
        .map(|s| format!("'{}'", s.replace('\'', "'\\''")))
        .collect::<Vec<_>>()
        .join(" ")
}

fn safe(s: &str) -> String {
    s.chars()
        .map(|c| if c.is_control() { ' ' } else { c })
        .collect()
}
fn active(info: &CommandInfo) -> bool {
    matches!(
        info.state,
        State::Queued | State::Starting | State::Running | State::Stopping | State::Publishing
    )
}
fn describe(info: &CommandInfo) {
    println!(
        "{}  {}  {:?}  {}{}  {}  {}  epoch {}{}{}",
        safe(&info.id),
        safe(&info.computer),
        info.state,
        info.tree
            .as_deref()
            .map(safe)
            .unwrap_or_else(|| "Computer only".into()),
        info.revision.map(|n| format!(" @ {n}")).unwrap_or_default(),
        safe(&info.name),
        if info.pty { "PTY" } else { "Command" },
        info.epoch,
        info.published
            .map(|revision| format!("  published {revision}"))
            .unwrap_or_default(),
        info.exit_code
            .map(|n| format!("  exit {n}"))
            .unwrap_or_default()
    );
    if !info.detail.is_empty() {
        println!("  {}", safe(&info.detail));
    }
}

async fn request(action: Action) -> anyhow::Result<Reply> {
    let key = match &action {
        Action::Exec { key: Some(k), .. }
        | Action::Attach { key: k, .. }
        | Action::Detach { key: k, .. } => Some(k.clone()),
        _ => None,
    };
    execute(action).await.with_context(|| {
        key.map_or_else(
            || "Compute request failed".to_owned(),
            |k| {
                format!(
                    "Reply lost. Recover with the identical arguments and --key {}",
                    safe(&k)
                )
            },
        )
    })
}

pub(super) async fn status(id: String, json: bool) -> anyhow::Result<ExitCode> {
    show(request(Action::Status { id }).await?, json, false, false).await
}

// The registry is selected explicitly. Never let the checkout or PATH
// substitute its own executable, or retry a direct command through a pairing.
fn direct(json: bool, args: Vec<String>) -> anyhow::Result<ExitCode> {
    let helper = match std::env::var_os("WEAVE_COMPUTE_BIN") {
        Some(path) => PathBuf::from(path),
        None => std::env::current_exe()?.with_file_name("compute"),
    };
    ensure!(
        helper.is_absolute() && helper.is_file(),
        "Direct Compute needs the compute executable beside weave or an absolute WEAVE_COMPUTE_BIN path."
    );
    let mut command = std::process::Command::new(helper);
    if json {
        command.arg("--json");
    }
    Err(command.args(args).exec()).context("starting standalone Compute")
}

pub(super) async fn run(cmd: Command, json: bool) -> anyhow::Result<ExitCode> {
    let mut result = false;
    let mut stream = false;
    let action = match cmd {
        Command::List => Action::Inventory {},
        Command::Direct { args } => return direct(json, args),
        Command::Attach {
            computer,
            tree,
            key,
            revision,
        } => Action::Attach {
            computer,
            tree,
            key,
            revision,
        },
        Command::Detach {
            computer,
            tree,
            key,
        } => Action::Detach {
            computer,
            tree,
            key,
        },
        Command::Attachments { computer } => Action::Attachments { computer },
        Command::Commands { computer, before } => Action::Commands { computer, before },
        Command::Exec {
            computer,
            here,
            continuous,
            tree,
            revision,
            pty,
            wait_ms,
            detach,
            key,
            argv,
        } => {
            if here {
                // Let the standalone client generate and print its own retry
                // key before dispatch when the caller supplied none.
                let mut args = vec!["exec".into(), computer, "--here".into()];
                if let Some(key) = key {
                    args.extend(["--key".into(), key]);
                }
                for (enabled, flag) in [
                    (pty, "--pty"),
                    (detach, "--detach"),
                    (continuous, "--continuous"),
                ] {
                    if enabled {
                        args.push(flag.into());
                    }
                }
                args.push("--".into());
                args.extend(argv);
                return direct(json, args);
            }
            result = true;
            stream = true;
            Action::Exec {
                computer,
                tree,
                revision,
                command: shell(&argv),
                pty: Some(pty),
                key: Some(key.unwrap_or_else(fresh)),
                wait_ms: if detach { Some(0) } else { wait_ms },
            }
        }
        Command::Connect { id } => return process::follow(&id, 0, true, true, json).await,
        Command::Output { id, cursor, follow } => {
            if follow {
                return process::follow(&id, cursor, true, false, json).await;
            }
            stream = true;
            Action::Output {
                id,
                cursor: Some(cursor),
                screen: None,
            }
        }
        Command::Wait { id, timeout } => {
            let start = std::time::Instant::now();
            let timeout = timeout.map(std::time::Duration::from_secs);
            loop {
                let left = timeout.map(|d| d.saturating_sub(start.elapsed()));
                let wait_ms = left.map_or(10000, |d| d.as_millis().min(10000) as u64);
                let reply = request(Action::Wait {
                    id: id.clone(),
                    wait_ms: Some(wait_ms),
                })
                .await?;
                if !matches!(&reply,Reply::Execution{info,..} if active(info)) {
                    return show(reply, json, true, true).await;
                }
                if timeout.is_some_and(|d| start.elapsed() >= d) {
                    show(reply, json, false, false).await?;
                    return Ok(ExitCode::from(Status::TimedOut as u8));
                }
            }
        }
        Command::Stop { id, key } => Action::Stop { id, key },
        Command::Resize {
            id,
            key,
            epoch,
            columns,
            rows,
        } => Action::Resize {
            id,
            key,
            epoch,
            columns,
            rows,
        },
        Command::Input { id, key, epoch } => {
            use std::io::Read as _;
            let mut text = String::new();
            std::io::stdin().take(11001).read_to_string(&mut text)?;
            ensure!(
                !text.is_empty() && text.len() <= 11000,
                "expected 1–11000 bytes on stdin"
            );
            Action::Input {
                id,
                key,
                epoch,
                text,
            }
        }
        Command::Handoff {
            id,
            key,
            epoch,
            take,
        } => {
            let thread_id = if take {
                None
            } else {
                Some(
                    process::inspect(&id)
                        .await?
                        .thread_id
                        .context("no originating Thread")?,
                )
            };
            Action::Handoff {
                id,
                key,
                epoch,
                thread_id,
            }
        }
        Command::Extend { id, key, hours } => Action::Extend {
            id,
            key,
            hours: Some(hours),
            keep_alive: None,
        },
    };
    show(request(action).await?, json, stream, result).await
}

async fn show(
    mut reply: Reply,
    json: bool,
    stream: bool,
    result: bool,
) -> anyhow::Result<ExitCode> {
    let mut filters = [Filter::default(), Filter::default()];
    let mut cursor = 0;
    let mut incomplete = false;
    loop {
        if json {
            println!("{}", serde_json::to_string(&reply)?);
        }
        match &reply {
            Reply::Waiting { id, message } => {
                if !json {
                    eprintln!("{}  {}", safe(id), safe(message));
                }
                return Ok(ExitCode::from(Status::Waiting as u8));
            }
            Reply::Refused { message } => {
                if !json {
                    eprintln!("{}", safe(message));
                }
                return Ok(ExitCode::FAILURE);
            }
            Reply::Execution {
                info,
                output,
                gap,
                next,
                ..
            } => {
                if !json {
                    if !stream {
                        describe(info);
                    } else {
                        if *gap {
                            eprintln!("Output gap. Earlier bytes are unavailable.");
                            incomplete = true;
                        }
                        for chunk in output {
                            let bytes = STANDARD.decode(&chunk.data)?;
                            let err = chunk.stream == ProcessStream::Stderr;
                            if err {
                                let mut out = std::io::stderr().lock();
                                if out.is_terminal() {
                                    out.write_all(&filters[1].feed(&bytes))?
                                } else {
                                    out.write_all(&bytes)?
                                }
                            } else {
                                let mut out = std::io::stdout().lock();
                                if out.is_terminal() {
                                    out.write_all(&filters[0].feed(&bytes))?
                                } else {
                                    out.write_all(&bytes)?
                                }
                            }
                        }
                        if result && active(info) {
                            eprintln!(
                                "{}  {:?} on {}. Resume with weave compute wait {}",
                                safe(&info.id),
                                info.state,
                                safe(&info.computer),
                                safe(&info.id)
                            );
                        } else if result && !info.detail.is_empty() {
                            eprintln!("{}", safe(&info.detail));
                        }
                        if result && !active(info) && *next > cursor && !output.is_empty() {
                            cursor = *next;
                            let id = info.id.clone();
                            reply = request(Action::Output {
                                id,
                                cursor: Some(cursor),
                                screen: None,
                            })
                            .await?;
                            continue;
                        }
                    }
                }
                if result && !active(info) && (info.state != State::Succeeded || incomplete) {
                    return Ok(ExitCode::from(
                        info.exit_code
                            .and_then(|n| u8::try_from(n).ok())
                            .filter(|n| *n != 0)
                            .unwrap_or(1),
                    ));
                }
            }
            _ if json => {}
            Reply::Inventory { computers } => {
                for c in computers {
                    println!(
                        "{}  {} {}  {}{}",
                        safe(&c.id),
                        safe(&c.os),
                        safe(&c.arch),
                        if c.available { "available" } else { "offline" },
                        c.limit_cents
                            .map(|n| format!("  monthly limit ${}.{:02}", n / 100, n % 100))
                            .unwrap_or_default()
                    );
                }
            }
            Reply::Commands { commands, before } => {
                for info in commands {
                    describe(info);
                }
                if let Some(n) = before {
                    eprintln!("More commands with --before {n}");
                }
            }
            Reply::Attachments { attachments } => {
                for a in attachments {
                    mount(a)
                }
            }
            Reply::Attached { attachment } => mount(attachment),
            Reply::Detached { computer, tree } => {
                println!("Detached {} from {}", safe(tree), safe(computer))
            }
        }
        return Ok(ExitCode::SUCCESS);
    }
}
fn mount(a: &weave_thread_protocol::v2::TreeAttachment) {
    println!(
        "{}  {}  {} @ {}  {}{}",
        safe(&a.computer),
        safe(&a.tree),
        safe(&a.name),
        a.revision,
        if a.explicit { "attached" } else { "on demand" },
        if a.busy { " · busy" } else { "" }
    );
}

#[cfg(test)]
mod tests {
    #[test]
    fn words_are_literal() {
        let args = ["printf", "%s\\n", "two words", "a'b", "$(false)", ""].map(String::from);
        let out = std::process::Command::new("/bin/bash")
            .args(["-c", &super::shell(&args)])
            .output()
            .unwrap();
        assert_eq!(out.stdout, b"two words\na'b\n$(false)\n\n");
    }
}
