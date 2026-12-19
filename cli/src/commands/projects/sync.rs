//! Local, paired-person operations. Pi and remote callers cannot start
//! a watcher, select a folder or answer a file conflict.
use clap::Subcommand;
use std::path::PathBuf;
use std::process::ExitCode;
use weave_host_client::project::Project;
use weave_host_client::project::sync;
use weave_host_client::project::sync::Action;
use weave_host_client::project::sync::Choice;
use weave_host_client::project::sync::Step;

#[derive(clap::Args)]
pub(super) struct Args {
    /// A cloud Project ID from weave projects.
    project: String,
    #[command(subcommand)]
    command: Command,
}

#[derive(Subcommand)]
enum Command {
    /// Review a matching checkout or an empty folder, including local exclusions. Never uploads.
    Preview {
        folder: PathBuf,
        /// Match a folder imported with --include-untracked. Future unexcluded files sync either way.
        #[arg(long)]
        include_untracked: bool,
        /// Reconcile on retry only. By default macOS installs a per-user login job after approval.
        #[arg(long)]
        manual: bool,
    },
    /// Approve this preview, including both directions of edits and deletions. Keep the private sibling.
    Attach { approval: String },
    /// Inspect local files, pending changes, conflicts and detached folders without network access.
    Status {
        /// Skip the local filesystem scan and show the last observed state.
        #[arg(long)]
        cached: bool,
    },
    /// Stop scheduled transfers. Local edits remain on disk.
    Pause,
    /// Resume the original sync policy and reconcile now.
    Resume,
    /// Reconcile once or recover an interrupted transfer, including on a manual attachment.
    Retry,
    /// Compare both exact versions. Includes UTF-8 text up to 256 KiB per file.
    Compare { conflict: String },
    /// Choose one exact version for a conflict. A missing side means delete.
    Resolve {
        conflict: String,
        #[arg(value_enum)]
        choice: Side,
    },
    /// After stopping the editor, copy and verify a displaced save from the blocked list.
    Preserve { version: String },
    /// Stop syncing, retaining local files and history. Pending publications must be resolved first.
    Detach,
    /// Resume a retained folder by its attachment ID, including offline edits.
    Reattach { attachment: String },
    #[command(hide = true)]
    Tick { attachment: String },
}

#[derive(Clone, clap::ValueEnum)]
enum Side {
    Local,
    Remote,
}

pub(super) async fn command(args: Args) -> anyhow::Result<ExitCode> {
    let project = Project::paired(&args.project)?;
    let control = |step| -> anyhow::Result<Action> {
        Ok(Action::Control {
            attachment: sync::active(&project)?,
            step,
        })
    };
    let action = match args.command {
        Command::Preview {
            folder,
            include_untracked,
            manual,
        } => {
            let value = sync::preview(
                &project,
                &folder,
                include_untracked,
                cfg!(target_os = "macos") && !manual,
            )
            .await?;
            println!("{}", serde_json::to_string_pretty(&value)?);
            return Ok(ExitCode::SUCCESS);
        }
        Command::Status { cached } => Action::Status { refresh: !cached },
        Command::Attach { approval } => Action::Attach { approval },
        Command::Pause => control(Step::Pause)?,
        Command::Resume => control(Step::Resume)?,
        Command::Compare { conflict } => Action::Compare {
            attachment: sync::active(&project)?,
            conflict,
        },
        Command::Retry => control(Step::Retry)?,
        Command::Resolve { conflict, choice } => control(Step::Resolve {
            conflict,
            choice: match choice {
                Side::Local => Choice::Local,
                Side::Remote => Choice::Remote,
            },
        })?,
        Command::Preserve { version } => control(Step::Preserve { version })?,
        Command::Detach => control(Step::Detach)?,
        Command::Reattach { attachment } => Action::Control {
            attachment,
            step: Step::Reattach,
        },
        Command::Tick { attachment } => {
            sync::tick(project, attachment).await?;
            return Ok(ExitCode::SUCCESS);
        }
    };
    let report = sync::run(project, action).await?;
    println!("{}", serde_json::to_string_pretty(&report)?);
    Ok(ExitCode::SUCCESS)
}
