//! `weave projects` lists the selected Dispatcher's Projects. The paired
//! device can create a cloud Project, import files, use Git or sync a Mac
//! folder. `--host-locations` explicitly selects the Host catalog (ADR 0031)
//! when this computer's Host and device use different Dispatchers.
//!
//! `weave projects add` registers a directory on its Host. With `--host`
//! it asks another of the person's Hosts through the Dispatcher (WVE-195).
//! A repository is registered by its primary worktree and remote. For a
//! clone matching a known remote, use `--to` or `--name` outside a terminal.

use std::path::Path;
use std::path::PathBuf;
use std::process::ExitCode;

use anyhow::Context as _;
use anyhow::anyhow;
use anyhow::bail;
use clap::Args;
use clap::Subcommand;
use clap::ValueEnum;
use weave_dispatcher::client::DispatcherConnection;
use weave_host_client::HostConnection;
use weave_host_protocol::Empty;
use weave_host_protocol::dispatcher::AddProjectRequest;
use weave_host_protocol::dispatcher::CancelCloneProjectRequest;
use weave_host_protocol::dispatcher::CloneProjectRequest;
use weave_host_protocol::dispatcher::CloneProtocol;
use weave_host_protocol::dispatcher::NewLocation;
use weave_host_protocol::dispatcher::PROJECTS_CLONE_FEATURE;
use weave_host_protocol::dispatcher::Project;
use weave_host_protocol::dispatcher::ProjectKind;
use weave_host_protocol::dispatcher::RemoveProjectRequest;
use weave_host_protocol::dispatcher::UpdateProjectRequest;
use weave_host_protocol::errors;
use weave_host_protocol::files::ListFilesRequest;
use weave_host_protocol::worktrees;
use weave_host_protocol::worktrees::ListWorktreesRequest;

use crate::args::directory_on;
use crate::ask;
use crate::clock::now_ms;
use crate::dispatcher;
use crate::host;
use crate::host::Target;
use crate::projects;
use crate::projects::Listed;

#[cfg(unix)]
mod progress;
#[cfg(unix)]
mod sync;

#[cfg(unix)]
pub(super) async fn import(
    project: &str,
    folder: &Path,
    include_untracked: bool,
    approve: Option<String>,
) -> anyhow::Result<ExitCode> {
    use weave_host_client::project::Project;
    use weave_host_client::project::folder as import;
    let client = Project::paired(project)?;
    let report = match approve {
        Some(token) => import::approve(&client, &token, Some((folder, include_untracked))).await?,
        None => import::preview(&client, folder, include_untracked).await?,
    };
    println!("{}", serde_json::to_string_pretty(&report)?);
    Ok(ExitCode::SUCCESS)
}

pub const LOG: &str = "warn";

/// What this command says hello to Hosts as.
const CLIENT: &str = "weave-cli";

#[derive(Args)]
pub struct ProjectsArgs {
    /// Use the local or joined Host's catalog even when this device is paired elsewhere.
    #[arg(long)]
    host_locations: bool,
    #[command(subcommand)]
    command: Option<ProjectsCommand>,
}

#[derive(Subcommand)]
enum ProjectsCommand {
    /// Create a cloud Project with its own private Working Tree. Prints its ID and retry key as JSON.
    Create {
        name: String,
        /// Reuse this key with the same name after an interrupted request.
        #[arg(long,default_value_t=format!("create-{}",weave_remote::pairing::random_id(16)),hide_default_value=true)]
        key: String,
    },
    /// Preview a GitHub repository and branch. The resulting review is applied with projects git.
    Github(super::api::git::Github),
    /// Inspect history and diffs, then review and approve local or remote Git changes.
    Git(super::api::git::Args),
    /// Attach a local folder to a cloud Project and manage bidirectional sync.
    #[cfg(unix)]
    Sync(sync::Args),
    /// Sync a Git worktree both ways around one command authorized through weave_worktree_run.
    #[cfg(unix)]
    Run {
        /// The Git worktree root. The index and branch stay local.
        #[arg(default_value = ".")]
        folder: PathBuf,
        /// Prepare a public request for the HTTPS origin of the trusted MCP link.
        #[arg(long, required_unless_present = "request", conflicts_with = "request")]
        origin: Option<String>,
        /// Run or recover the exact authorized command, then sync its published edits back.
        #[arg(long)]
        request: Option<String>,
        /// Show phases and acknowledged transfer counts on stderr. The final JSON stays on stdout.
        #[arg(long, value_enum, default_value_t = progress::Mode::Human)]
        progress: progress::Mode,
        /// Drop an unused request. Refuses if Compute has accepted a command. Keeps files and sync state.
        #[arg(long, requires = "request", conflicts_with_all = ["resolve","take"])]
        discard: bool,
        /// Resolve one exact conflict reported by this request. Review both versions first.
        #[arg(long, requires_all=["request","take"])]
        resolve: Option<String>,
        /// Keep this version. Choosing a missing file confirms deletion.
        #[arg(long, requires="resolve",value_parser=["local","remote"])]
        take: Option<String>,
    },
    /// Publish a Git worktree on demand through a trusted MCP link. No owner pairing is required.
    #[cfg(unix)]
    Publish {
        /// Root of the local Git checkout. Only tracked working files are selected.
        #[arg(default_value = ".")]
        folder: PathBuf,
        /// Prepare a publication for this Weave HTTPS origin. Send its public request to weave_publish.
        #[arg(long, required_unless_present = "request", conflicts_with = "request")]
        origin: Option<String>,
        /// Finish or recover an authorized publication. Returns tree and revision for weave_exec.
        #[arg(long)]
        request: Option<String>,
        /// Show phases and acknowledged transfer counts on stderr. The final JSON stays on stdout.
        #[arg(long, value_enum, default_value_t = progress::Mode::Human)]
        progress: progress::Mode,
    },
    /// Preview a local folder, then repeat with --approve to import its reviewed contents.
    #[cfg(unix)]
    Import {
        /// Destination cloud Project ID from weave projects.
        project: String,
        /// A folder or the root of a working copy. Git selects tracked working files by default.
        folder: PathBuf,
        /// Also select untracked files allowed by Git. Private files and generated directories stay local.
        #[arg(long)]
        include_untracked: bool,
        /// Approval from the JSON preview. Reuse after a lost response to recover the import.
        #[arg(long)]
        approve: Option<String>,
    },
    /// List Projects (the default). Offline, only use a cached list from this same catalog.
    List(JsonArgs),
    /// Register a directory as a Project, or as its location on another Host: a repository by
    /// its primary worktree, so all its worktrees are in it, or a directory outside one.
    Add(AddArgs),
    /// Clone a git Project onto a Host that doesn't have a location for it yet, and register it.
    Clone(CloneArgs),
    /// Show a Project by ID or name, including Host locations when available.
    Show(ProjectArgs),
    /// Rename a Project.
    Rename(RenameArgs),
    /// Change a Project: remove its location on one Host, or set or clear its git credential.
    Update(UpdateArgs),
    /// Forget a Project and all its locations. What's in its directories stays.
    Remove(ProjectArgs),
}

#[derive(Args, Default)]
struct JsonArgs {
    /// Print them as JSON.
    #[arg(long)]
    json: bool,
}

#[derive(Args)]
struct ProjectArgs {
    /// The Project's name or id.
    project: String,
    /// Print what the Dispatcher answered as JSON.
    #[arg(long)]
    json: bool,
}

#[derive(Args)]
struct AddArgs {
    /// The directory; this one when omitted. With --host, one on that computer, given whole or
    /// under ~, and this one's counterpart under the home there when omitted.
    dir: Option<PathBuf>,

    /// What to call a new Project; the directory's name, a repository's primary worktree's,
    /// when omitted.
    #[arg(long, conflicts_with = "to")]
    name: Option<String>,

    /// Add the directory to this Project, by its name or id, as its location on the Host, rather
    /// than making a new one.
    #[arg(long, value_name = "PROJECT")]
    to: Option<String>,

    /// The Host the directory is on, by its id or name as `weave hosts` lists them, reached
    /// through the Dispatcher; this computer's when omitted.
    #[arg(long, value_name = "HOST")]
    host: Option<String>,

    /// The token credential in `weave credentials` to give Hosts for this git Project's remote.
    #[arg(long, value_name = "CREDENTIAL", conflicts_with = "to")]
    git_credential: Option<String>,

    /// Print the Project as JSON. It asks nothing: a clone of a repository a Project has on
    /// other Hosts needs --to or --name.
    #[arg(long)]
    json: bool,
}

#[derive(Clone, Copy, ValueEnum)]
enum ProtocolArg {
    Https,
    Ssh,
}

impl From<ProtocolArg> for CloneProtocol {
    fn from(value: ProtocolArg) -> Self {
        match value {
            ProtocolArg::Https => Self::Https,
            ProtocolArg::Ssh => Self::Ssh,
        }
    }
}

#[derive(Args)]
struct CloneArgs {
    /// The git Project to clone, by its name or id.
    project: String,

    /// The Host to clone onto, by its id or name as `weave hosts` lists them; this computer's
    /// Host when omitted.
    #[arg(long, value_name = "HOST")]
    host: Option<String>,

    /// Destination directory on that Host (absolute or under `~`). Uses the Host's configured
    /// `projects_root`, the common parent of its git Projects, or `~/repos/<name>` when omitted.
    #[arg(long, value_name = "PATH")]
    dir: Option<PathBuf>,

    /// Override the derived clone protocol (`https` or `ssh`). Ignored when `--url` is given.
    #[arg(long, value_enum, conflicts_with = "url")]
    protocol: Option<ProtocolArg>,

    /// Explicit clone URL override.
    #[arg(long, value_name = "URL")]
    url: Option<String>,

    /// Print the result as JSON without progress output.
    #[arg(long)]
    json: bool,
}

#[derive(Args)]
struct RenameArgs {
    /// The Project's name or id.
    project: String,
    /// Its new name, unique among your Projects ignoring case.
    name: String,
    /// Print the Project as JSON.
    #[arg(long)]
    json: bool,
}

#[derive(Args)]
struct UpdateArgs {
    /// The Project's name or id.
    project: String,
    /// Remove its location on this Host, by its id or name. The Project stays, with its other
    /// locations.
    #[arg(long, value_name = "HOST")]
    remove_host: Option<String>,
    /// Attach this token credential in `weave credentials` to a git Project so Hosts where it
    /// has a location can authenticate git against its remote.
    #[arg(
        long,
        value_name = "CREDENTIAL",
        conflicts_with = "clear_git_credential"
    )]
    git_credential: Option<String>,
    /// Detach the Project's git credential so Hosts drop it.
    #[arg(long)]
    clear_git_credential: bool,
    /// Print the Project as JSON.
    #[arg(long)]
    json: bool,
}

pub async fn command(args: ProjectsArgs) -> anyhow::Result<ExitCode> {
    let host_locations = args.host_locations;
    let command = args
        .command
        .unwrap_or_else(|| ProjectsCommand::List(JsonArgs::default()));
    let uses_device = match &command {
        ProjectsCommand::Github(_) | ProjectsCommand::Git(_) | ProjectsCommand::Create { .. } => {
            true
        }
        #[cfg(unix)]
        ProjectsCommand::Sync(_)
        | ProjectsCommand::Run { .. }
        | ProjectsCommand::Import { .. }
        | ProjectsCommand::Publish { .. } => true,
        _ => false,
    };
    if host_locations && uses_device {
        bail!("Cloud Project commands cannot use --host-locations.");
    }
    #[cfg(unix)]
    if matches!(
        command,
        ProjectsCommand::Import { .. } | ProjectsCommand::Sync(_)
    ) && dispatcher::remote_pairing()?.is_none()
    {
        bail!("A folder transfer requires a paired device outside a local Dispatcher override.");
    }
    let done = match command {
        #[cfg(unix)]
        ProjectsCommand::Sync(args) => return sync::command(args).await,
        #[cfg(unix)]
        ProjectsCommand::Run {
            folder,
            origin,
            request,
            progress,
            discard,
            resolve,
            take,
        } => {
            use crate::exit::Status;
            use weave_host_client::project::folder::worktree;
            let result = match (origin, request) {
                (Some(origin), None) => worktree::prepare_run(&folder, &origin).await?,
                (None, Some(request)) => {
                    worktree::run(
                        &folder,
                        &request,
                        resolve.as_deref().zip(take.as_deref()),
                        discard,
                        progress.sink(),
                    )
                    .await?
                }
                _ => bail!("Choose --origin to prepare or --request to resume."),
            };
            println!("{}", serde_json::to_string_pretty(&result)?);
            return Ok(match result["kind"].as_str() {
                Some("prepared" | "pending" | "discarded") => Status::Success,
                Some("completed")
                    if result["info"]["exitCode"] == 0
                        && result["info"]["state"] == "succeeded" =>
                {
                    Status::Success
                }
                Some("completed") if result["info"]["state"] == "cancelled" => Status::Cancelled,
                Some("waiting") => Status::Waiting,
                Some("execution") => Status::TimedOut,
                _ => Status::Error,
            }
            .into());
        }
        #[cfg(unix)]
        ProjectsCommand::Publish {
            folder,
            origin,
            request,
            progress,
        } => {
            use weave_host_client::project::folder::worktree;
            let result = match (origin, request) {
                (Some(origin), None) if matches!(progress, progress::Mode::Json) => {
                    worktree::prepare_with_progress(&folder, &origin, progress.sink()).await?
                }
                (Some(origin), None) => worktree::prepare(&folder, &origin).await?,
                (None, Some(request)) => {
                    worktree::publish(&folder, &request, progress.sink()).await?
                }
                _ => bail!("Choose --origin to prepare or --request to publish."),
            };
            println!("{}", serde_json::to_string_pretty(&result)?);
            return Ok(ExitCode::SUCCESS);
        }
        ProjectsCommand::Github(args) => return super::api::git::github(args).await,
        ProjectsCommand::Git(args) => return super::api::git::command(args).await,
        ProjectsCommand::Create { name, key } => {
            return super::api::create_project(key, name).await;
        }
        #[cfg(unix)]
        ProjectsCommand::Import {
            project,
            folder,
            include_untracked,
            approve,
        } => {
            return import(&project, &folder, include_untracked, approve).await;
        }
        ProjectsCommand::List(JsonArgs { json }) => list(json, host_locations).await,
        ProjectsCommand::Add(args) => add(args, host_locations).await,
        ProjectsCommand::Clone(args) => clone(args, host_locations).await,
        ProjectsCommand::Show(args) => show(args, host_locations).await,
        ProjectsCommand::Rename(RenameArgs {
            project,
            name,
            json,
        }) => {
            let request = UpdateProjectRequest {
                project: project.clone(),
                name: Some(name),
                remove_host: None,
                add: None,
                git_credential: None,
            };
            change(host_locations, request, json, |renamed| {
                format!("Renamed {project} to {}.", renamed.name)
            })
            .await
        }
        ProjectsCommand::Update(UpdateArgs {
            project,
            remove_host,
            git_credential,
            clear_git_credential,
            json,
        }) => {
            let git_credential = if clear_git_credential {
                Some(None)
            } else {
                git_credential.map(Some)
            };
            if remove_host.is_none() && git_credential.is_none() {
                bail!(
                    "say what to change: --remove-host <host>, --git-credential <credential>, or \
                     --clear-git-credential"
                );
            }
            let removed_host = remove_host.clone();
            let credential_change = git_credential.clone();
            let request = UpdateProjectRequest {
                project,
                name: None,
                remove_host,
                add: None,
                git_credential,
            };
            change(host_locations, request, json, |changed| {
                let mut parts = Vec::new();
                if let Some(host) = &removed_host {
                    parts.push(match changed.locations.len() {
                        0 => format!(
                            "Removed {}'s location on {host}; it has none left.",
                            changed.name
                        ),
                        _ => format!("Removed {}'s location on {host}.", changed.name),
                    });
                }
                match &credential_change {
                    Some(Some(name)) => parts.push(format!(
                        "Attached git credential {name} to {}. Hosts with a location for it are \
                         synced now.",
                        changed.name
                    )),
                    Some(None) => parts.push(format!(
                        "Cleared {}'s git credential. Hosts are synced now.",
                        changed.name
                    )),
                    None => {}
                }
                parts.join(" ")
            })
            .await
        }
        ProjectsCommand::Remove(args) => remove(args, host_locations).await,
    };
    done.map(|()| ExitCode::SUCCESS)
}

async fn list(json: bool, host_locations: bool) -> anyhow::Result<()> {
    let listed = projects::list(host_locations).await?;
    if let Some(note) = listed.note(now_ms()) {
        eprintln!("{note}");
    }
    if json {
        println!("{}", serde_json::to_string_pretty(&listed.projects)?);
    } else {
        print!("{}", describe(&listed));
    }
    Ok(())
}

async fn show(args: ProjectArgs, host_locations: bool) -> anyhow::Result<()> {
    let listed = projects::list(host_locations).await?;
    if let Some(note) = listed.note(now_ms()) {
        eprintln!("{note}");
    }
    let project = listed.find(&args.project)?;
    if args.json {
        println!("{}", serde_json::to_string_pretty(project)?);
    } else {
        print!("{}", describe_one(project, &listed));
        if !listed.cloud {
            println!("  {}", project.id);
        }
    }
    Ok(())
}

/// `projects/update`, saying what it did with `said`.
async fn change(
    host_locations: bool,
    request: UpdateProjectRequest,
    json: bool,
    said: impl FnOnce(&Project) -> String,
) -> anyhow::Result<()> {
    let (dispatcher, scope) = projects::locations(host_locations).await?;
    let changed = async {
        projects::offered(&dispatcher)?;
        let project = dispatcher.send(request).await?.project;
        refresh(&dispatcher, &scope).await;
        anyhow::Ok(project)
    }
    .await;
    dispatcher.shutdown().await;
    let project = changed?;
    if json {
        println!("{}", serde_json::to_string_pretty(&project)?);
    } else {
        println!("{}", said(&project));
    }
    Ok(())
}

async fn remove(args: ProjectArgs, host_locations: bool) -> anyhow::Result<()> {
    let (dispatcher, scope) = projects::locations(host_locations).await?;
    let removed = async {
        projects::offered(&dispatcher)?;
        let removed = dispatcher
            .send(RemoveProjectRequest {
                project: args.project.clone(),
            })
            .await?;
        refresh(&dispatcher, &scope).await;
        anyhow::Ok(removed)
    }
    .await;
    dispatcher.shutdown().await;
    let removed: Empty = removed?;
    if args.json {
        println!("{}", serde_json::to_string_pretty(&removed)?);
    } else {
        println!(
            "Removed the Project {}. What's in its directories stays as it was.",
            args.project
        );
    }
    Ok(())
}

async fn clone(args: CloneArgs, host_locations: bool) -> anyhow::Result<()> {
    let (mut dispatcher, scope) = projects::locations(host_locations).await?;
    let host_target = match args.host {
        Some(host) => host,
        None => {
            let (connection, _events) = HostConnection::connect(
                host::open(&host::paths()?).await?,
                host::client_info(CLIENT),
            )
            .await
            .map_err(anyhow::Error::from)?;
            let id = connection.hello().host.id.clone();
            connection.shutdown().await;
            id
        }
    };

    let mut progress_rx = dispatcher.take_clone_progress();
    let clone_id = format!("cli-{}", now_ms());

    let outcome = async {
        projects::offered(&dispatcher)?;
        if !dispatcher
            .hello()
            .features
            .iter()
            .any(|feature| feature == PROJECTS_CLONE_FEATURE)
        {
            bail!(
                "the Dispatcher runs weave {}, which can't clone Projects yet: update it",
                dispatcher.hello().version
            );
        }

        let request = CloneProjectRequest {
            project: args.project.clone(),
            host: host_target.clone(),
            clone_id: Some(clone_id.clone()),
            path: args.dir,
            protocol: args.protocol.map(CloneProtocol::from),
            url: args.url,
        };

        let clone_fut = dispatcher.send(request);
        tokio::pin!(clone_fut);
        let mut cancel_sent = false;
        let mut last_printed = false;

        let result = loop {
            tokio::select! {
                res = &mut clone_fut => break res,
                progress = async {
                    match &mut progress_rx {
                        Some(rx) => rx.recv().await,
                        None => std::future::pending().await,
                    }
                } => {
                    if let Some(progress) = progress
                        && progress.clone_id == clone_id
                        && !args.json
                    {
                        use std::io::Write as _;
                        let mut stderr = std::io::stderr();
                        let _ = write!(stderr, "\r\x1b[K{}", progress.message);
                        let _ = stderr.flush();
                        last_printed = true;
                    }
                }
                _ = tokio::signal::ctrl_c(), if !cancel_sent => {
                    cancel_sent = true;
                    if !args.json {
                        if last_printed {
                            eprintln!();
                            last_printed = false;
                        }
                        eprintln!("Cancelling clone…");
                    }
                    let _ = dispatcher
                        .send(CancelCloneProjectRequest {
                            clone_id: clone_id.clone(),
                        })
                        .await;
                }
            }
        };

        if last_printed && !args.json {
            eprintln!();
        }
        let cloned = result?;
        refresh(&dispatcher, &scope).await;
        anyhow::Ok(cloned)
    }
    .await;

    dispatcher.shutdown().await;
    let cloned = outcome?;
    if args.json {
        println!("{}", serde_json::to_string_pretty(&cloned)?);
    } else {
        println!(
            "Cloned {} onto {} at {}.",
            cloned.project.name,
            host_target,
            cloned.location.path.display()
        );
    }
    Ok(())
}

/// Keep what the Dispatcher lists now, after a change, for when it's away.
async fn refresh(dispatcher: &DispatcherConnection, scope: &projects::Catalog) {
    let kept = match projects::from(dispatcher).await {
        Ok(listed) => projects::keep(scope, &listed),
        Err(error) => Err(error),
    };
    if let Err(error) = kept {
        tracing::warn!(error = %format!("{error:#}"), "keeping the Projects for when the Dispatcher is away");
    }
}

async fn add(args: AddArgs, host_locations: bool) -> anyhow::Result<()> {
    let (dispatcher, scope) = projects::locations(host_locations).await?;
    let AddArgs {
        dir,
        name,
        to,
        host,
        git_credential,
        json,
    } = args;
    let target = match host.as_deref() {
        Some(host) => Target::choose(false, Some(host)).await?,
        None => Target::Shared(host::paths()?),
    };
    let (connection, _events) = match &target {
        Target::Shared(paths) => {
            HostConnection::connect(host::open(paths).await?, host::client_info(CLIENT))
                .await
                .map_err(anyhow::Error::from)?
        }
        Target::Carried(carry) => carry.connect(CLIENT).await?,
        Target::InProcess => bail!("a Host inside this process has no directories to register"),
    };
    let elsewhere = target.carried().map(host::Carry::name);
    let found = locate(&connection, elsewhere.as_deref(), dir.as_deref()).await;
    let host_id = connection.hello().host.id.clone();
    connection.shutdown().await;
    let (path, kind, remote) = found?;
    let location = NewLocation {
        host_id,
        path,
        kind,
        remote,
    };
    let registered = async {
        let registered = register(&dispatcher, location, name, to, git_credential, json).await?;
        refresh(&dispatcher, &scope).await;
        anyhow::Ok(registered)
    }
    .await;
    dispatcher.shutdown().await;
    let (project, said) = registered?;
    if json {
        println!("{}", serde_json::to_string_pretty(&project)?);
    } else {
        println!("{said}");
    }
    Ok(())
}

/// Where `dir` lies on the Host `connection` reaches, which is on another computer, `elsewhere`,
/// when it's named: a repository by its primary worktree and remote, or a directory outside one,
/// with symlinks resolved here, as the Host compares paths.
async fn locate(
    connection: &HostConnection,
    elsewhere: Option<&str>,
    dir: Option<&Path>,
) -> anyhow::Result<(PathBuf, ProjectKind, Option<String>)> {
    let path = match elsewhere {
        None => {
            let dir = dir.unwrap_or(Path::new("."));
            let path = dir
                .canonicalize()
                .with_context(|| format!("directory {}", dir.display()))?;
            if !path.is_dir() {
                bail!("{} isn't a directory", path.display());
            }
            path
        }
        Some(host) => there(connection, host, dir).await?,
    };
    if !connection
        .hello()
        .features
        .iter()
        .any(|feature| feature == worktrees::FEATURE)
    {
        bail!(
            "the Host there runs weave {}, which can't say where a directory lies in git: update \
             it",
            connection.hello().host.version
        );
    }
    match connection
        .send(ListWorktreesRequest { repo: path.clone() })
        .await
    {
        Ok(found) => Ok((found.repo, ProjectKind::Git, found.remote)),
        Err(error) if errors::is(&error, errors::NOT_A_REPOSITORY) => {
            Ok((path, ProjectKind::Directory, None))
        }
        Err(error) => Err(anyhow!(
            "asking where {} lies in git: {error}",
            path.display()
        )),
    }
}

/// `dir` on another computer's Host, `host`, as a whole path there: `~/…` under the home there,
/// which its `files/list` gives, and it a directory there.
async fn there(
    connection: &HostConnection,
    host: &str,
    dir: Option<&Path>,
) -> anyhow::Result<PathBuf> {
    let named = directory_on(dir, host, "DIR")?;
    let path = match named.strip_prefix("~") {
        Ok(under) => {
            let home = connection
                .send(ListFilesRequest {
                    path: None,
                    hidden: false,
                })
                .await
                .map_err(|error| anyhow!("finding the home directory on {host}: {error}"))?
                .home;
            match under.as_os_str().is_empty() {
                true => home,
                false => home.join(under),
            }
        }
        Err(_) => named,
    };
    let listed = connection
        .send(ListFilesRequest {
            path: Some(path),
            hidden: false,
        })
        .await
        .map_err(|error| anyhow!("on {host}, {error}"))?;
    Ok(listed.path)
}

/// Register `location` with the Dispatcher: as the location of the Project `to` names, or of the
/// one whose repository it is, when the person agrees, or as a new Project called `name` or
/// after its directory. What it did, and what to say about it.
async fn register(
    dispatcher: &DispatcherConnection,
    location: NewLocation,
    name: Option<String>,
    to: Option<String>,
    git_credential: Option<String>,
    json: bool,
) -> anyhow::Result<(Project, String)> {
    let listed = projects::from(dispatcher).await?;
    let place = format!(
        "{} on {}",
        location.path.display(),
        listed.host_name(&location.host_id)
    );
    let already = listed.projects.iter().find(|project| {
        project
            .location(&location.host_id)
            .is_some_and(|there| there.path == location.path)
    });
    if let Some(project) = already {
        let asked = to.as_deref().or(name.as_deref());
        if asked.is_none_or(|asked| listed.find(asked).is_ok_and(|named| named.id == project.id)) {
            return Ok((
                project.clone(),
                format!("{place} is {}'s already.", project.name),
            ));
        }
    }
    if let Some(to) = to {
        let project = join(dispatcher, &listed, &to, location).await?;
        let said = format!("Added {place} to {}.", project.name);
        return Ok((project, said));
    }
    if name.is_none() && location.kind == ProjectKind::Git && location.remote.is_some() {
        let matching: Vec<&Project> = listed
            .projects
            .iter()
            .filter(|project| {
                project.kind == ProjectKind::Git
                    && project.remote == location.remote
                    && project.location(&location.host_id).is_none()
            })
            .collect();
        match matching[..] {
            [] => {}
            [project] => {
                let hosts = hosts_of(project, &listed);
                let name = &project.name;
                if !json && ask::can() {
                    if ask::ask(&format!(
                        "{name} has this repository on {hosts}; add this clone to {name}? [Y/n] "
                    ))? {
                        let project = join(dispatcher, &listed, &project.id, location).await?;
                        let said = format!("Added {place} to {}.", project.name);
                        return Ok((project, said));
                    }
                    bail!(
                        "left {place} alone: `weave projects add --name <name>` makes a Project of \
                         its own of it"
                    );
                }
                bail!(
                    "{name} has this repository on {hosts}: `weave projects add --to {name}` adds \
                     this clone to it, or `--name <name>` makes a Project of its own of it"
                );
            }
            ref several => {
                let names: Vec<&str> = several
                    .iter()
                    .map(|project| project.name.as_str())
                    .collect();
                bail!(
                    "{} have this repository: `weave projects add --to <project>` adds this clone \
                     to one of them, or `--name <name>` makes a Project of its own of it",
                    names.join(" and ")
                );
            }
        }
    }
    let name = match name {
        Some(name) => name,
        None => location
            .path
            .file_name()
            .and_then(|name| name.to_str())
            .map(str::to_owned)
            .with_context(|| {
                format!(
                    "{} has no name to give a Project: give one with --name",
                    location.path.display()
                )
            })?,
    };
    let kind = location.kind;
    let project = dispatcher
        .send(AddProjectRequest {
            name,
            location,
            git_credential,
        })
        .await?
        .project;
    let what = match kind {
        ProjectKind::Git => "a git Project",
        ProjectKind::Directory => "a directory Project",
    };
    let said = format!("Added {}, {what}, at {place}.", project.name);
    Ok((project, said))
}

/// Add `location` to the Project `to` names.
async fn join(
    dispatcher: &DispatcherConnection,
    listed: &Listed,
    to: &str,
    location: NewLocation,
) -> anyhow::Result<Project> {
    let project = listed.find(to)?;
    Ok(dispatcher
        .send(UpdateProjectRequest {
            project: project.id.clone(),
            name: None,
            remove_host: None,
            add: Some(location),
            git_credential: None,
        })
        .await?
        .project)
}

/// The Hosts `project` is on, by name: "mac and homelab".
fn hosts_of(project: &Project, listed: &Listed) -> String {
    let names: Vec<&str> = project
        .locations
        .iter()
        .map(|location| listed.host_name(&location.host_id))
        .collect();
    names.join(" and ")
}

/// Each Project, its kind and where it is on each Host.
fn describe(listed: &Listed) -> String {
    if listed.cloud && listed.projects.is_empty() {
        return "No cloud Projects yet. Use `weave projects create NAME` to start one.\n"
            .to_owned();
    }
    if listed.projects.is_empty() {
        return "You have no Projects; `weave projects add` in a directory makes one of it.\n"
            .to_owned();
    }
    listed
        .projects
        .iter()
        .map(|project| describe_one(project, listed))
        .collect()
}

/// "odin  git, github.com/j/odin, git credential personal-git" and a line for each location:
/// "  homelab  /home/jaco/odin".
fn describe_one(project: &Project, listed: &Listed) -> String {
    if listed.cloud {
        return format!("{}  {}  Working Tree\n", project.name, project.id);
    }
    let remote = project
        .remote
        .as_deref()
        .map(|remote| format!(", {remote}"))
        .unwrap_or_default();
    let git_credential = project
        .git_credential
        .as_deref()
        .map(|name| format!(", git credential {name}"))
        .unwrap_or_default();
    let mut text = format!(
        "{}  {}{remote}{git_credential}\n",
        project.name,
        project.kind.name()
    );
    if project.locations.is_empty() {
        text.push_str("  on no Host: those it was on have left the Dispatcher\n");
        return text;
    }
    let width = project
        .locations
        .iter()
        .map(|location| listed.host_name(&location.host_id).chars().count())
        .max()
        .unwrap_or(0);
    for location in &project.locations {
        text.push_str(&format!(
            "  {:width$}  {}\n",
            listed.host_name(&location.host_id),
            location.path.display()
        ));
    }
    text
}

#[cfg(test)]
mod tests {
    use pretty_assertions::assert_eq;
    use weave_host_protocol::dispatcher::ProjectLocation;

    use super::*;
    use crate::projects::HostName;

    #[test]
    fn projects_are_listed_with_where_each_is() {
        let location = |host_id: &str, path: &str| ProjectLocation {
            host_id: host_id.to_owned(),
            path: path.into(),
        };
        let listed = Listed {
            cloud: false,
            projects: vec![
                Project {
                    id: "p-1".to_owned(),
                    name: "odin".to_owned(),
                    kind: ProjectKind::Git,
                    remote: Some("github.com/j/odin".to_owned()),
                    git_credential: Some("personal-git".to_owned()),
                    locations: vec![
                        location("h-lab", "/home/jaco/odin"),
                        location("h-mac", "/Users/jaco/odin"),
                    ],
                    created_at: 0,
                    updated_at: 0,
                },
                Project {
                    id: "p-2".to_owned(),
                    name: "notes".to_owned(),
                    kind: ProjectKind::Directory,
                    remote: None,
                    git_credential: None,
                    locations: Vec::new(),
                    created_at: 0,
                    updated_at: 0,
                },
            ],
            hosts: vec![
                HostName {
                    host_id: "h-lab".to_owned(),
                    name: "homelab".to_owned(),
                },
                HostName {
                    host_id: "h-mac".to_owned(),
                    name: "mac".to_owned(),
                },
            ],
            listed_at: 0,
            offline: None,
        };
        assert_eq!(
            describe(&listed),
            "odin  git, github.com/j/odin, git credential personal-git\n  \
             homelab  /home/jaco/odin\n  \
             mac      /Users/jaco/odin\n\
             notes  directory\n  \
             on no Host: those it was on have left the Dispatcher\n"
        );
        assert_eq!(hosts_of(&listed.projects[0], &listed), "homelab and mac");
        assert_eq!(
            listed.whereabouts(&listed.projects[0]),
            "on homelab (/home/jaco/odin) and mac (/Users/jaco/odin)"
        );
        assert!(
            describe(&Listed {
                projects: Vec::new(),
                ..listed
            })
            .starts_with("You have no Projects")
        );
    }
}
