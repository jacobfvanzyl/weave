//! The CLI and supervisor ship together. Only the local user can start the
//! private controller or choose the directory visible to the stdio client.
use std::env;
use std::io::Seek;
use std::os::fd::AsRawFd;
use std::os::unix::process::CommandExt;
use std::path::PathBuf;
use std::process::Command;

use anyhow::Context;
use anyhow::Result;
use anyhow::ensure;
use clap::Args;
use clap::Parser;
use clap::Subcommand;
use serde::Serialize;

mod supervise;

#[derive(Parser, Serialize)]
#[command(
    name = "compute",
    version,
    about = "Run commands on named Computers and recover their results"
)]
struct Cli {
    /// Return one JSON result (base64 output chunks) instead of streaming bytes.
    #[arg(long, global = true)]
    json: bool,
    #[command(subcommand)]
    action: Action,
}

#[derive(Args, Serialize)]
#[serde(rename_all = "camelCase")]
struct Target {
    /// Exact name from compute list.
    computer: String,
    /// Retry the same command with this unique key.
    #[arg(long)]
    key: Option<String>,
    /// Synchronize this directory directly before and after execution.
    #[arg(long, conflicts_with = "tree")]
    here: bool,
    /// Keep synchronizing during execution on supported Computers.
    #[arg(long, requires = "here")]
    continuous: bool,
    /// Attach an existing hosted Working Tree at the exact supplied revision.
    #[arg(long,requires_all=["revision","revision_id"])]
    tree: Option<String>,
    #[arg(long, requires = "tree")]
    revision: Option<u64>,
    #[arg(long, requires = "tree")]
    revision_id: Option<String>,
    /// Return the command ID immediately. Disconnecting never stops it.
    #[arg(long)]
    detach: bool,
}

#[derive(Subcommand, Serialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
enum Action {
    /// Show availability and capabilities without waking a Computer.
    List,
    /// Show permissions, wake behaviour and cost constraints.
    Inspect { computer: String },
    /// Run literal arguments after --, or explicitly request a shell script.
    Exec {
        #[command(flatten)]
        #[serde(flatten)]
        target: Target,
        /// Allocate a PTY. Use Ctrl-] to detach locally.
        #[arg(long)]
        pty: bool,
        #[arg(long, conflicts_with = "argv", required_unless_present = "argv")]
        script: Option<String>,
        #[arg(last=true,num_args=1..,value_name="PROGRAM [ARG]...")]
        argv: Vec<String>,
    },
    /// Open a PTY. Press Ctrl-] to detach without closing it.
    Shell {
        #[command(flatten)]
        #[serde(flatten)]
        target: Target,
    },
    /// Show durable command history.
    History {
        computer: Option<String>,
        #[arg(long)]
        before: Option<u64>,
    },
    /// Report process outcome and file delivery separately.
    Status { id: String },
    /// Replay output and follow new bytes. A detached viewer leaves work running.
    Follow {
        id: String,
        #[arg(long, default_value_t = 0)]
        cursor: u64,
        /// Read one page without waiting.
        #[arg(long)]
        once: bool,
        /// Send local keystrokes to an existing PTY.
        #[arg(long, conflicts_with = "once")]
        interactive: bool,
    },
    /// Stop the original command and collect any final edits.
    Stop {
        id: String,
        #[arg(long)]
        key: Option<String>,
    },
    /// Retry file delivery and read the original receipt. Never launch again.
    Resume {
        id: String,
        /// Keep this caller-side variant. Repeat with each conflict ID from status.
        #[arg(long, value_name = "CONFLICT")]
        local: Vec<String>,
        /// Use this Computer variant, including deletion if it was deleted.
        #[arg(long, value_name = "CONFLICT")]
        remote: Vec<String>,
    },
    /// Permanently discard a secured temporary return after comparing its result root.
    Discard {
        id: String,
        #[arg(long)]
        root: String,
    },
    /// Write literal input to an existing terminal.
    Input {
        id: String,
        text: String,
        #[arg(long)]
        epoch: u64,
        #[arg(long)]
        key: Option<String>,
    },
    /// Resize an existing terminal.
    Resize {
        id: String,
        columns: u16,
        rows: u16,
        #[arg(long)]
        epoch: u64,
        #[arg(long)]
        key: Option<String>,
    },
    /// Start a trusted local MCP server on stdio.
    Mcp {
        /// Allow requests to sync this one directory.
        #[arg(long)]
        here: bool,
        /// Allow interactive terminals and input.
        #[arg(long)]
        terminal_control: bool,
    },
    /// Run the private controller in the foreground, including configured listeners.
    Serve,
    /// Print this machine's registration descriptor for a controller.
    Identify { computer: String },
    /// Connect this Computer outbound to a trusted controller.
    Connect {
        computer: String,
        #[arg(long)]
        url: String,
        /// Private file containing a 32-byte random key in hexadecimal.
        #[arg(long)]
        key_file: PathBuf,
    },
}

fn main() -> Result<()> {
    if env::args_os().nth(1).as_deref() == Some(std::ffi::OsStr::new("__supervise")) {
        return supervise::run();
    }
    let request = Cli::parse();
    let binary = env::current_exe()?;
    let bin = binary.parent().context("missing executable directory")?;
    let mut entry = bin.join("../dist/node/main.js");
    if !entry.is_file() && bin.parent().is_some_and(|p| p.ends_with("target")) {
        entry = bin.join("../../../dist/node/main.js");
    }
    ensure!(
        entry.is_file(),
        "Compute runtime is missing. Build the package before starting the CLI."
    );
    // A private, unnamed descriptor keeps input out of the bridge command
    // line and leaves stdin available to terminal and MCP transports.
    let mut file = tempfile::tempfile()?;
    serde_json::to_writer(&mut file, &request)?;
    file.rewind()?;
    let fd = file.as_raw_fd();
    let mut cmd = Command::new("node");
    cmd.arg("--disable-warning=ExperimentalWarning")
        .arg(entry)
        .arg("client")
        .arg(binary);
    // SAFETY: exec follows immediately. dup2 and fcntl are async-signal-safe.
    unsafe {
        cmd.pre_exec(move || {
            if libc::dup2(fd, 3) < 0 || libc::fcntl(3, libc::F_SETFD, 0) < 0 {
                return Err(std::io::Error::last_os_error());
            }
            Ok(())
        });
    }
    Err(cmd.exec()).context("start the Compute runtime using Node 22.19 or later")
}

#[cfg(test)]
mod tests {
    use super::*;
    use clap::CommandFactory as _;
    #[test]
    fn literal_arguments_and_explicit_sources() -> Result<()> {
        Cli::command().debug_assert();
        let args = Cli::try_parse_from(["compute", "exec", "mac", "--", "uname", "-sm"])?;
        assert!(matches!(args.action,Action::Exec{argv,..} if argv==["uname","-sm"]));
        for bad in [
            &["exec", "mac"][..],
            &["exec", "mac", "--tree", "x", "--", "run"],
            &["exec", "mac", "--script", "hi", "--", "run"],
            &["exec", "mac", "--continuous", "--", "run"],
        ] {
            assert!(
                Cli::try_parse_from(std::iter::once("compute").chain(bad.iter().copied())).is_err()
            );
        }
        Ok(())
    }
}
