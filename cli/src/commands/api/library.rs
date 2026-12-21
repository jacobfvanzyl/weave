//! A Working Tree is an address, a Project is optional organization.
//! Only an authenticated device may change either.
use std::process::ExitCode;

use anyhow::Context as _;
use anyhow::bail;
use anyhow::ensure;
use clap::Args;
use clap::Subcommand;
use serde_json::json;
use weave_host_protocol::threads::ThreadId;
use weave_host_protocol::threads::is_weave_id;
use weave_remote::pairing::random_id;
use weave_thread_protocol::v2::DirectoryReply;
use weave_thread_protocol::v2::DirectoryRequest;
use weave_thread_protocol::v2::TreeLibraryAction as Action;
use weave_thread_protocol::v2::TreeLibraryResult as Reply;

use super::native::Directory;

#[derive(Args)]
pub struct Trees {
    #[command(subcommand)]
    command: Option<Change>,
}

#[derive(Args)]
struct Retry {
    /// Reuse this key only for an identical request after a lost reply.
    #[arg(long, default_value_t=format!("tree-{}",random_id(16)),hide_default_value=true)]
    key: String,
}

#[derive(Args)]
struct Edit {
    /// Metadata version shown by weave trees.
    #[arg(long)]
    expected: u64,
    #[command(flatten)]
    retry: Retry,
}

#[derive(Args)]
struct New {
    name: String,
    /// Optional group ID from weave trees.
    #[arg(long)]
    project: Option<String>,
    #[command(flatten)]
    retry: Retry,
}

#[derive(Subcommand)]
enum Change {
    /// List all Working Trees, Projects and Thread selections.
    #[command(alias = "list")]
    Ls,
    /// Get the exact revision and revision ID to fork.
    Head { tree: String },
    /// Create an empty Working Tree.
    Create(New),
    /// Preview a snapshot, then make it available in Weave with --approve. Ongoing sync is separate.
    #[cfg(unix)]
    MakeAvailable {
        /// Destination from weave trees create.
        tree: String,
        /// Local folder or Git worktree root. Use uncommitted working bytes and keep the Git index.
        #[arg(default_value = ".")]
        folder: std::path::PathBuf,
        /// Also include untracked files that pass Git and Weave exclusions.
        #[arg(long)]
        include_untracked: bool,
        /// Exact approval from the preview. Repeat to recover the same publication.
        #[arg(long)]
        approve: Option<String>,
    },
    /// Give one exact revision a new identity. Later edits stay independent.
    Fork {
        source: String,
        #[command(flatten)]
        destination: New,
        #[arg(long)]
        revision: u64,
        #[arg(long)]
        revision_id: String,
    },
    /// Rename a Working Tree without changing its address.
    Rename {
        tree: String,
        name: String,
        #[command(flatten)]
        edit: Edit,
    },
    /// Move a Working Tree to a Project, or use --ungroup. Access is unchanged.
    Move {
        tree: String,
        #[arg(long, required_unless_present = "ungroup", conflicts_with = "ungroup")]
        project: Option<String>,
        #[arg(long)]
        ungroup: bool,
        #[command(flatten)]
        edit: Edit,
    },
    /// Create an empty group for Working Trees.
    CreateProject {
        name: String,
        #[command(flatten)]
        retry: Retry,
    },
    /// Rename a group of Working Trees.
    RenameProject {
        project: String,
        name: String,
        #[command(flatten)]
        edit: Edit,
    },
    /// Remove only the group. All its Working Trees stay available.
    RemoveProject {
        project: String,
        #[command(flatten)]
        edit: Edit,
    },
}

fn key(a: &Action) -> Option<&str> {
    match a {
        Action::CreateProject { key, .. }
        | Action::RenameProject { key, .. }
        | Action::RemoveProject { key, .. }
        | Action::CreateTree { key, .. }
        | Action::ForkTree { key, .. }
        | Action::RenameTree { key, .. }
        | Action::Organize { key, .. }
        | Action::Thread { key, .. } => Some(key),
        Action::List {} | Action::Head { .. } | Action::ThreadFiles { .. } => None,
    }
}

async fn send_on(dir: &mut Directory, action: Action) -> anyhow::Result<Reply> {
    let retry = key(&action).map(str::to_owned);
    let DirectoryReply::Library { result } = dir
        .request(DirectoryRequest::Library {
            action: action.clone(),
        })
        .await
        .with_context(|| {
            retry.map_or_else(
                || "could not read the tree library".to_owned(),
                |k| format!("retry the identical operation with --key {k:?}"),
            )
        })?
    else {
        bail!("expected a Working Tree library reply")
    };
    let valid = match (&action, &result) {
        (Action::List {}, Reply::List { .. }) => true,
        (Action::Head { tree }, Reply::Head { tree: id, .. }) => tree == id,
        (
            Action::Thread { tree, .. },
            Reply::Thread {
                tree: id,
                thread_id,
            },
        ) => tree == id && is_weave_id(&ThreadId::new(thread_id.clone())),
        (Action::CreateTree { name, .. } | Action::ForkTree { name, .. }, Reply::Tree { tree }) => {
            name == &tree.name && weave_host_client::download::valid_project(&tree.id)
        }
        (Action::RenameTree { tree, name, .. }, Reply::Tree { tree: updated }) => {
            tree == &updated.id && name == &updated.name
        }
        (Action::Organize { tree, project, .. }, Reply::Tree { tree: updated }) => {
            tree == &updated.id && project == &updated.project
        }
        (Action::CreateProject { name, .. }, Reply::Project { project }) => name == &project.name,
        (Action::RenameProject { project, name, .. }, Reply::Project { project: updated }) => {
            project == &updated.id && name == &updated.name
        }
        (Action::RemoveProject { project, .. }, Reply::Removed { project: removed }) => {
            project == removed
        }
        _ => false,
    };
    ensure!(valid, "Working Tree receipt does not match the request");
    Ok(result)
}

pub(super) async fn send(a: Action) -> anyhow::Result<Reply> {
    send_on(&mut Directory::connect().await?, a).await
}

pub(super) async fn thread_on(
    dir: &mut Directory,
    key: String,
    tree: Option<String>,
    template: Option<String>,
) -> anyhow::Result<ExitCode> {
    let Reply::Thread { thread_id, .. } = send_on(
        dir,
        Action::Thread {
            key: key.clone(),
            tree,
            template,
        },
    )
    .await?
    else {
        bail!("missing Thread receipt")
    };
    println!("{}", json!({"threadId":thread_id,"key":key}));
    Ok(ExitCode::SUCCESS)
}
pub(super) async fn thread(
    key: String,
    tree: Option<String>,
    template: Option<String>,
) -> anyhow::Result<ExitCode> {
    thread_on(&mut Directory::connect().await?, key, tree, template).await
}

pub async fn command(args: Trees) -> anyhow::Result<ExitCode> {
    let action = match args.command.unwrap_or(Change::Ls) {
        Change::Ls => Action::List {},
        #[cfg(unix)]
        Change::MakeAvailable {
            tree,
            folder,
            include_untracked,
            approve,
        } => {
            return super::super::projects::import(&tree, &folder, include_untracked, approve)
                .await;
        }
        Change::Head { tree } => Action::Head { tree },
        Change::Create(New {
            name,
            project,
            retry,
        }) => Action::CreateTree {
            key: retry.key,
            name,
            project,
        },
        Change::Fork {
            source,
            destination:
                New {
                    name,
                    project,
                    retry,
                },
            revision,
            revision_id,
        } => Action::ForkTree {
            key: retry.key,
            name,
            project,
            source,
            revision,
            revision_id,
        },
        Change::Rename { tree, name, edit } => Action::RenameTree {
            tree,
            name,
            key: edit.retry.key,
            expected: edit.expected,
        },
        Change::Move {
            tree,
            project,
            ungroup: _,
            edit,
        } => Action::Organize {
            key: edit.retry.key,
            tree,
            project,
            expected: edit.expected,
        },
        Change::CreateProject { name, retry } => Action::CreateProject {
            key: retry.key,
            name,
        },
        Change::RenameProject {
            project,
            name,
            edit,
        } => Action::RenameProject {
            project,
            name,
            key: edit.retry.key,
            expected: edit.expected,
        },
        Change::RemoveProject { project, edit } => Action::RemoveProject {
            project,
            key: edit.retry.key,
            expected: edit.expected,
        },
    };
    let request = key(&action).map(str::to_owned);
    let mut json = serde_json::to_value(send(action).await?)?;
    if let Some(key) = request {
        json["key"] = json!(key);
    }
    println!("{json}");
    Ok(ExitCode::SUCCESS)
}
