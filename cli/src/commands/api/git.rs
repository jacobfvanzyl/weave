//! Git is a device operation on a Project. Approval always names the
//! exact review. No repository credential or machine path crosses the CLI.
use std::process::ExitCode;

use anyhow::Context as _;
use anyhow::bail;
use anyhow::ensure;
use clap::Subcommand;
use weave_thread_protocol::v2::DirectoryReply;
use weave_thread_protocol::v2::DirectoryRequest;
use weave_thread_protocol::v2::GitAction;
use weave_thread_protocol::v2::GitResult;
use weave_thread_protocol::v2::GitSummary;

#[derive(clap::Args)]
pub struct Github {
    /// A cloud Project ID from weave projects.
    project: String,
    /// OWNER/NAME on github.com, using the Project's read access.
    repository: String,
    /// Defaults to the repository's default branch.
    #[arg(long)]
    branch: Option<String>,
    /// Link this commit as the baseline and preserve all current files. Absent files become local deletions.
    #[arg(long)]
    keep_local: bool,
}

#[derive(clap::Args)]
pub struct Args {
    /// A cloud Project ID from weave projects.
    project: String,
    #[command(subcommand)]
    operation: Option<Operation>,
}

#[derive(Subcommand)]
enum Operation {
    /// Show local branches, pending work and changes in this Working Tree.
    Status {
        /// Read another page using the next offset and revision in the previous reply.
        #[arg(long, requires = "revision")]
        offset: Option<u64>,
        #[arg(long)]
        revision: Option<String>,
    },
    /// Print a file's current diff against the local commit as JSON.
    Diff { path: String },
    /// Review all changes for a local commit. Set your author and email on the first commit.
    Commit {
        #[arg(short, long)]
        message: String,
        #[arg(long)]
        author: Option<String>,
        #[arg(long)]
        email: Option<String>,
    },
    /// Review creating a local branch and keeping the current edits.
    Branch { name: String },
    /// Review switching this Project and all its clients to a local branch.
    Switch { name: String },
    /// Review a fast-forward from the linked GitHub branch.
    Pull,
    /// Review the exact GitHub branch and commits. Nothing is pushed until apply.
    Push,
    /// Inspect a Git review, including its later pages of affected paths.
    Review {
        approval: String,
        #[arg(long, default_value_t = 0)]
        offset: u64,
    },
    /// Approve this exact review or resume it after interruption. A push review publishes to GitHub.
    Apply { approval: String },
    /// Discard unpublished preparation. A completed operation returns its saved receipt.
    Abandon { approval: String },
}

pub(super) async fn send(project: &str, action: GitAction) -> anyhow::Result<GitResult> {
    ensure!(
        weave_host_client::download::valid_project(project),
        "Use a cloud Project ID from weave projects."
    );
    let request = DirectoryRequest::ProjectGit {
        project: project.to_owned(),
        action,
    };
    let DirectoryReply::ProjectGit {
        project: id,
        result,
    } = super::native::request(request).await?
    else {
        bail!("Expected a Project Git reply.")
    };
    ensure!(id == project, "Git reply belongs to another Project.");
    Ok(*result)
}

async fn run(project: &str, action: GitAction) -> anyhow::Result<GitResult> {
    let result = send(project, action).await?;
    if let GitResult::Refused { reason, .. } = &result {
        bail!("Git request refused. {reason}");
    }
    Ok(result)
}

async fn current(project: &str) -> anyhow::Result<GitSummary> {
    let GitResult::Status { summary, .. } = run(
        project,
        GitAction::Status {
            offset: None,
            revision: None,
        },
    )
    .await?
    else {
        bail!("Expected Git status.")
    };
    Ok(*summary)
}

async fn print(project: &str, action: GitAction) -> anyhow::Result<ExitCode> {
    let result = run(project, action).await?;
    println!("{}", serde_json::to_string_pretty(&result)?);
    Ok(ExitCode::SUCCESS)
}

pub async fn github(args: Github) -> anyhow::Result<ExitCode> {
    print(
        &args.project,
        GitAction::Github {
            repository: args.repository,
            branch: args.branch,
            keep_local: Some(args.keep_local),
        },
    )
    .await
}

pub async fn command(args: Args) -> anyhow::Result<ExitCode> {
    let project = &args.project;
    let action = match args.operation.unwrap_or(Operation::Status {
        offset: None,
        revision: None,
    }) {
        Operation::Status { offset, revision } => GitAction::Status { offset, revision },
        Operation::Review { approval, offset } => GitAction::Review { approval, offset },
        Operation::Abandon { approval } => GitAction::Abandon { approval },
        Operation::Apply { approval } => {
            let mut previous = None;
            loop {
                let result = run(
                    project,
                    GitAction::Apply {
                        approval: approval.clone(),
                    },
                )
                .await?;
                match &result {
                    GitResult::Done { approval: id, .. } if *id == approval => {
                        println!("{}", serde_json::to_string_pretty(&result)?);
                        return Ok(ExitCode::SUCCESS);
                    }
                    GitResult::Progress {
                        phase,
                        completed,
                        total,
                        approval: id,
                    } if *id == approval => {
                        let position = (phase.clone(), *completed, *total);
                        ensure!(
                            previous.as_ref() != Some(&position),
                            "Git made no progress. Check this review before resuming."
                        );
                        previous = Some(position);
                        eprintln!("{phase} ({completed}/{total})");
                    }
                    _ => bail!("Missing approval receipt. Inspect the original review."),
                }
            }
        }
        operation => {
            let summary = current(project).await?;
            let revision = summary.base.revision_id;
            match operation {
                Operation::Diff { path } => GitAction::Diff {
                    path,
                    revision,
                    head: summary.branch.head,
                },
                Operation::Commit {
                    message,
                    author,
                    email,
                } => GitAction::Commit {
                    message,
                    author: author
                        .or(summary.author)
                        .context("Set --author and --email for the first commit.")?,
                    email: email
                        .or(summary.email)
                        .context("Set --author and --email for the first commit.")?,
                    revision,
                },
                Operation::Branch { name } => GitAction::Branch { name, revision },
                Operation::Switch { name } => GitAction::Switch { name, revision },
                Operation::Pull => GitAction::Pull { revision },
                Operation::Push => GitAction::Push { revision },
                _ => bail!("Unknown Git operation."),
            }
        }
    };
    print(project, action).await
}
