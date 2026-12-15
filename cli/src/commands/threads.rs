//! `weave threads`: the threads open in the weave Host, and reading, prompting, steering,
//! stopping or closing one without attaching to it, from a shell or a script, any agent's
//! included (ADR 0023); and watching them all, or following one, as they change (WVE-108).

use std::io::Write;
use std::process::ExitCode;

use agent_client_protocol::JsonRpcMessage;
use anyhow::Context;
use anyhow::anyhow;
use anyhow::bail;
use clap::Args;
use clap::Subcommand;
use tokio::sync::mpsc::UnboundedReceiver;
use weave_acp_core::schema::ContentBlock;
use weave_acp_core::schema::StopReason;
use weave_host_client::HostConnection;
use weave_host_client::HostEvent;
use weave_host_client::runtime::ThreadRuntime;
use weave_host_protocol::dispatcher::CreateDurableThreadRequest;
use weave_host_protocol::dispatcher::DURABLE_PLACEMENT;
use weave_host_protocol::dispatcher::Project;
use weave_host_protocol::dispatcher::ThreadPlacementsRequest;
use weave_host_protocol::host::StatusRequest;
use weave_host_protocol::projects::containing;
use weave_host_protocol::queue::AddQueuedResponse;
use weave_host_protocol::threads::Activity;
use weave_host_protocol::threads::AttachThreadResponse;
use weave_host_protocol::threads::CloseThreadRequest;
use weave_host_protocol::threads::CloseWhen;
use weave_host_protocol::threads::DetachThreadRequest;
use weave_host_protocol::threads::GetThreadRequest;
use weave_host_protocol::threads::LABELS_FEATURE;
use weave_host_protocol::threads::LabelThreadRequest;
use weave_host_protocol::threads::LatestTurn;
use weave_host_protocol::threads::OBSERVE_FEATURE;
use weave_host_protocol::threads::SUCCESSORS_FEATURE;
use weave_host_protocol::threads::SetSuccessorRequest;
use weave_host_protocol::threads::ThreadId;
use weave_host_protocol::threads::ThreadListing;
use weave_host_protocol::threads::ThreadUpdatedNotification;
use weave_host_protocol::threads::TurnOrigin;
use weave_host_protocol::threads::TurnState;
use weave_host_protocol::threads::WATCH_FEATURE;
use weave_host_protocol::threads::WatchThreadsRequest;
use weave_host_protocol::turns::SteerOutcome;
use weave_host_protocol::turns::TURN_IDS_FEATURE;

use crate::args::prompt_text;
use crate::clock::ago;
use crate::clock::now_ms;
use crate::dispatcher;
use crate::exit;
use crate::exit::Status;
use crate::host::Again;
use crate::host::Target;
use crate::host::control_with_events;
use crate::host::paths;
use crate::projects;
use crate::turn::Follower;
use crate::turn::Link;
use crate::turn::Outcome;
use crate::turn::Output;
use crate::turn::Pick;
use crate::turn::Print;
use crate::turn::WaitArgs;
use crate::turn::describe_stop;
use crate::turn::report;

pub const LOG: &str = "warn";

#[derive(Args)]
pub struct ThreadsArgs {
    #[command(subcommand)]
    command: Option<ThreadsCommand>,

    /// The threads of another of your Hosts, by its id or name as `weave hosts` lists them,
    /// through the Dispatcher.
    #[arg(long, global = true, value_name = "HOST")]
    host: Option<String>,

    /// Use the Dispatcher's experimental Durable Threads (scripted model).
    #[arg(long, global = true, conflicts_with = "host")]
    durable: bool,

    /// List only the threads in this Project, as `weave threads list --project` does.
    #[arg(long, value_name = "PROJECT")]
    project: Option<String>,
}

/// The Project `weave threads list --project` lists the threads of, among all of them, which
/// [`containing`] needs to tell when a thread is in a Project inside it.
struct InProject {
    id: String,
    projects: Vec<Project>,
}

#[derive(Subcommand)]
enum ThreadsCommand {
    /// Create a Durable Thread with --durable. Only the named Host may run its operations.
    Create {
        /// The Host ID listed by weave threads list --durable for running tools.
        #[arg(long, value_name = "HOST_ID", allow_hyphen_values = true)]
        compute: String,
        /// A name for finding this Thread in the app and CLI.
        #[arg(long)]
        name: String,
        /// Reuse this key after a dropped response to recover the same Thread.
        #[arg(long, allow_hyphen_values = true)]
        key: Option<String>,
        /// Print the whole placement as JSON instead of the Thread ID.
        #[arg(long)]
        json: bool,
    },
    /// List the threads open in the weave Host (the default).
    List(ListArgs),
    /// Read a thread: how it lists and its latest turn on stderr, and the agent's last message
    /// in that turn on stdout.
    Read(ReadArgs),
    /// Send a thread a prompt: it starts a turn at once if none runs, or waits in the thread's
    /// queue for the running one to end. The prompt's id is its turn's.
    Prompt(PromptArgs),
    /// Send a message into a thread's running turn, without starting another; it fails when no
    /// turn runs.
    Steer(MessageArgs),
    /// Stop the turn a thread is running.
    Cancel(ThreadArg),
    /// Close a thread for everyone. Closing a Durable Thread is final.
    Close(ThreadArg),
    /// Print the Host's threads as they open, change and close, as JSON lines: a
    /// `threads/updated` for each at first, then one for every change, until stopped.
    Watch,
    /// Follow an open thread as it goes, without being one of its clients: the agent's reply
    /// as text, or with --json its journal events (`thread/event`) as JSON lines.
    Follow(FollowArgs),
    /// Name the thread an open thread's work goes on in, its successor: clients following it
    /// may follow that, and reports to it go there. Named once.
    SetSuccessor(SuccessorArgs),
    /// Add labels to an open thread and take others off, and print its labels. Labels mean
    /// nothing to the Host: they're for finding threads, and labelled threads are kept past
    /// the Host's two weeks.
    Label(LabelArgs),
}

#[derive(Args)]
struct LabelArgs {
    #[arg(value_name = "THREAD_ID")]
    thread_id: String,
    /// A label to add: letters, digits and - _ . : / only.
    #[arg(long, value_name = "LABEL")]
    add: Vec<String>,
    /// A label to take off.
    #[arg(long, value_name = "LABEL")]
    remove: Vec<String>,
}

#[derive(Args)]
struct SuccessorArgs {
    #[arg(value_name = "THREAD_ID")]
    thread_id: String,
    /// The thread its work goes on in.
    #[arg(value_name = "SUCCESSOR_ID")]
    successor: String,
}

#[derive(Args, Default)]
struct ListArgs {
    /// Only the threads doing this.
    #[arg(long, value_parser = ["idle", "running", "waiting"])]
    activity: Option<String>,

    /// Only the threads that carry this label; given again, those that carry every one.
    #[arg(long = "label", value_name = "LABEL")]
    labels: Vec<String>,

    /// Only the threads in this Project, by its name or id as `weave projects` lists them: in
    /// its location on the Host, a repository's worktrees included, and not in a Project inside
    /// it.
    #[arg(long, value_name = "PROJECT")]
    project: Option<String>,

    /// Print them as JSON.
    #[arg(long)]
    json: bool,
}

#[derive(Args)]
struct ThreadArg {
    #[arg(value_name = "THREAD_ID")]
    thread_id: String,
}

#[derive(Args)]
struct ReadArgs {
    #[arg(value_name = "THREAD_ID")]
    thread_id: String,

    /// Read this turn rather than the latest, as `threads prompt` named it.
    #[arg(long, value_name = "TURN_ID")]
    turn: Option<String>,

    /// Print the Host's answer (`threads/get`) as JSON.
    #[arg(long)]
    json: bool,
}

#[derive(Args)]
struct MessageArgs {
    #[arg(value_name = "THREAD_ID")]
    thread_id: String,

    /// The prompt; read from stdin when omitted or `-`.
    prompt: Vec<String>,

    /// Print the Host's answer (`queue/add`, or `turn/steer`) as JSON; with --wait, the turn's
    /// journal events as JSON lines.
    #[arg(long)]
    json: bool,
}

#[derive(Args)]
struct PromptArgs {
    #[command(flatten)]
    message: MessageArgs,

    /// A name of your choosing, such as a UUID: prompting again with it, after a dropped
    /// connection, queues nothing twice and answers as the first time did.
    #[arg(long)]
    key: Option<String>,

    /// Wait for the turn and print the agent's reply, exiting as `weave host-run` does.
    #[arg(long)]
    wait: bool,

    #[command(flatten)]
    waiting: WaitArgs,
}

#[derive(Args)]
struct FollowArgs {
    #[arg(value_name = "THREAD_ID")]
    thread_id: String,

    /// Follow this turn, as `threads prompt` or `host-run --detach` named it, from its start to its
    /// end, exiting as `weave host-run` does for it; one that has ended prints at once.
    #[arg(long, value_name = "TURN_ID", conflicts_with = "after")]
    turn: Option<String>,

    /// Start after this position in its journal rather than with what happens next.
    #[arg(long, value_name = "SEQ")]
    after: Option<u64>,

    /// Stop when a turn ends, exiting as `weave host-run` does for it: the next turn to start, or
    /// without --after, the one running now.
    #[arg(long)]
    until_turn_ends: bool,

    #[command(flatten)]
    waiting: WaitArgs,

    /// Print its journal events as JSON lines.
    #[arg(long)]
    json: bool,
}

// Never run a Durable command through the local daemon, even if a Host has
// been given the same display name as the route.
async fn durable(command: &ThreadsCommand) -> anyhow::Result<Option<String>> {
    let api = dispatcher::connect(&dispatcher::paths()?).await?;
    if !api.hello().features.iter().any(|f| f == DURABLE_PLACEMENT) {
        bail!("This Dispatcher has no Durable placements configured");
    }
    let id = match command {
        ThreadsCommand::Create {
            compute,
            name,
            key,
            json,
        } => {
            let key = key
                .clone()
                .unwrap_or_else(|| weave_remote::pairing::random_id(16));
            let result = api
                .send(CreateDurableThreadRequest {
                    compute_host_id: compute.clone(),
                    name: name.clone(),
                    key: key.clone(),
                })
                .await
                .with_context(|| format!("creating a Durable Thread (retry with --key {key})"))?;
            if *json {
                println!("{}", serde_json::to_string_pretty(&result)?);
            } else {
                println!("{}", result.authority.thread_id);
            }
            return Ok(None);
        }
        ThreadsCommand::List(list) => {
            if list.activity.is_some() || !list.labels.is_empty() || list.project.is_some() {
                bail!("The Durable inventory does not filter by activity, label or Project");
            }
            let mut placements = api.send(ThreadPlacementsRequest {}).await?;
            placements
                .threads
                .retain(|t| t.authority.runtime_version == 1);
            if list.json {
                println!("{}", serde_json::to_string_pretty(&placements)?);
            } else {
                for d in placements.destinations {
                    println!("Compute {}   {} available", d.compute_host_id, d.available);
                }
                for t in placements.threads {
                    println!(
                        "{}   {}   compute {}",
                        t.authority.thread_id, t.name, t.compute_host_id
                    );
                }
            }
            return Ok(None);
        }
        ThreadsCommand::Read(a) => &a.thread_id,
        ThreadsCommand::Prompt(a) => &a.message.thread_id,
        ThreadsCommand::Follow(a) => &a.thread_id,
        ThreadsCommand::Cancel(a) | ThreadsCommand::Close(a) => &a.thread_id,
        _ => bail!("This command is unavailable for Durable Threads"),
    };
    let mut placements = api.send(ThreadPlacementsRequest {}).await?;
    placements
        .threads
        .retain(|t| t.authority.runtime_version == 1);
    let t = placements
        .threads
        .into_iter()
        .find(|t| t.authority.thread_id.to_string() == *id)
        .context("Unknown or closed Durable Thread")?;
    Ok(Some(t.authority.host_id))
}

pub async fn command(args: ThreadsArgs) -> anyhow::Result<ExitCode> {
    let command = args
        .command
        .unwrap_or_else(|| ThreadsCommand::List(ListArgs::default()));
    let target = if args.durable {
        if args.project.is_some() {
            bail!("Durable Threads have no Project directory");
        }
        let Some(route) = durable(&command).await? else {
            return Ok(ExitCode::SUCCESS);
        };
        Target::Carried(crate::host::Carry::to(&route).await?)
    } else if matches!(command, ThreadsCommand::Create { .. }) {
        bail!("use weave threads create --durable --compute HOST_ID --name NAME");
    } else {
        match args.host.as_deref() {
            Some(host) => Target::choose(false, Some(host)).await?,
            None => Target::Shared(paths()?),
        }
    };
    let project = match &command {
        ThreadsCommand::List(list) => list.project.as_ref().or(args.project.as_ref()),
        _ => args.project.as_ref(),
    };
    let in_project = match (project, &command) {
        (None, _) => None,
        (Some(project), ThreadsCommand::List(_)) => {
            let listed = projects::list(&dispatcher::paths()?).await?;
            if let Some(note) = listed.going_by(now_ms()) {
                eprintln!("weave: {note}");
            }
            Some(InProject {
                id: listed.find(project)?.id.clone(),
                projects: listed.projects,
            })
        }
        (Some(_), _) => bail!("--project picks the threads `weave threads list` lists"),
    };
    let (connected, again) = match target {
        Target::Shared(paths) => (control_with_events(&paths).await?, Again::Shared(paths)),
        Target::Carried(carry) => (
            Some(carry.connect("weave-cli").await?),
            Again::Carried(carry),
        ),
        Target::InProcess => bail!("a Host inside this process has no threads to list"),
    };
    let Some((connection, events)) = connected else {
        return match command {
            ThreadsCommand::List(ListArgs { json: true, .. }) => {
                println!("[]");
                Ok(ExitCode::SUCCESS)
            }
            ThreadsCommand::List(_) => {
                println!("The weave Host isn't running, so no threads are open.");
                Ok(ExitCode::SUCCESS)
            }
            ThreadsCommand::Create { .. }
            | ThreadsCommand::Read(_)
            | ThreadsCommand::Prompt(_)
            | ThreadsCommand::Steer(_)
            | ThreadsCommand::Cancel(_)
            | ThreadsCommand::Close(_)
            | ThreadsCommand::SetSuccessor(_)
            | ThreadsCommand::Label(_)
            | ThreadsCommand::Watch
            | ThreadsCommand::Follow(_) => Err(exit::unreachable(anyhow!(
                "the weave Host isn't running, so no threads are open"
            ))),
        };
    };
    // Following a turn waits for a Host that goes away to come back.
    let (connection, events) = match command {
        ThreadsCommand::Follow(args) => {
            let mut link = Link::new(connection, events, Some(again));
            let result = follow(&mut link, args).await;
            link.connection.shutdown().await;
            return result.map(ExitCode::from);
        }
        ThreadsCommand::Prompt(args) if args.wait => {
            let mut link = Link::new(connection, events, Some(again));
            let result = prompt_and_wait(&mut link, args).await;
            link.connection.shutdown().await;
            return result.map(ExitCode::from);
        }
        _ => (connection, events),
    };
    let result = match command {
        ThreadsCommand::Watch => watch(&connection, events).await,
        command => run(&connection, command, in_project.as_ref())
            .await
            .map(|()| Status::Success),
    };
    connection.shutdown().await;
    result.map(ExitCode::from)
}

async fn run(
    connection: &HostConnection,
    command: ThreadsCommand,
    in_project: Option<&InProject>,
) -> anyhow::Result<()> {
    match command {
        ThreadsCommand::List(ListArgs {
            activity,
            labels,
            json,
            project: _,
        }) => {
            let mut threads = open(connection).await?;
            if let Some(activity) = activity {
                threads.retain(|thread| thread.activity.is_some_and(|is| name(is) == activity));
            }
            threads.retain(|thread| labels.iter().all(|label| thread.labels.contains(label)));
            if let Some(in_project) = in_project {
                let host_id = &connection.hello().host.id;
                threads.retain(|thread| {
                    containing(&in_project.projects, host_id, thread)
                        .is_some_and(|project| project.id == in_project.id)
                });
            }
            if json {
                println!("{}", serde_json::to_string_pretty(&threads)?);
            } else {
                print!("{}", describe(&threads, now_ms()));
            }
        }
        ThreadsCommand::Read(ReadArgs {
            thread_id,
            turn,
            json,
        }) => {
            if turn.is_some() {
                offers(connection, TURN_IDS_FEATURE)?;
            }
            let asked = turn.is_some();
            let got = connection
                .send(GetThreadRequest {
                    thread_id: ThreadId::new(thread_id),
                    turn_id: turn,
                })
                .await
                .context("reading the thread")?;
            if json {
                println!("{}", serde_json::to_string_pretty(&got)?);
                return Ok(());
            }
            eprint!("{}", describe(std::slice::from_ref(&got.thread), now_ms()));
            match &got.latest_turn {
                Some(latest) => {
                    eprint!("{}", describe_turn(latest, asked));
                    if let Some(message) = &latest.message {
                        println!("{message}");
                    }
                }
                None => eprintln!("No turns yet."),
            }
        }
        ThreadsCommand::Prompt(args) => {
            let thread_id = args.message.thread_id.clone();
            let json = args.message.json;
            let queued = add_prompt(connection, args).await?;
            let turn = &queued.queued_id;
            if json {
                println!("{}", serde_json::to_string_pretty(&queued)?);
            } else if queued.started {
                eprintln!("Started turn {turn} in {thread_id}.");
            } else {
                eprintln!("Queued turn {turn} for {thread_id}, after the turn it's running.");
            }
        }
        ThreadsCommand::Steer(MessageArgs {
            thread_id,
            prompt,
            json,
        }) => {
            let prompt = prompt_text(&prompt)?;
            find(&open(connection).await?, &thread_id)?;
            let steered = connection
                .thread(ThreadId::new(thread_id.clone()))
                .steer(vec![ContentBlock::from(prompt)])
                .await
                .context("steering the thread")?;
            if json {
                println!("{}", serde_json::to_string_pretty(&steered)?);
            }
            match steered.outcome {
                SteerOutcome::Steered if json => {}
                SteerOutcome::Steered => eprintln!("Steered the turn in {thread_id}."),
                SteerOutcome::NotRunning => bail!(
                    "no turn is running in {thread_id}, so nothing was sent; `weave threads \
                     prompt {thread_id}` starts one"
                ),
            }
        }
        ThreadsCommand::Cancel(ThreadArg { thread_id }) => {
            let threads = open(connection).await?;
            let thread = find(&threads, &thread_id)?;
            if thread.activity == Some(Activity::Idle) {
                eprintln!("No turn is running in {thread_id}.");
                return Ok(());
            }
            connection
                .thread(ThreadId::new(thread_id.clone()))
                .cancel()
                .await?;
            eprintln!("Asked the agent to stop the turn in {thread_id}.");
        }
        ThreadsCommand::Close(ThreadArg { thread_id }) => {
            find(&open(connection).await?, &thread_id)?;
            connection
                .send(CloseThreadRequest {
                    thread_id: ThreadId::new(thread_id.clone()),
                })
                .await
                .context("closing the thread")?;
            if connection.hello().host.id.starts_with("runtime:durable") {
                eprintln!("Closed Durable Thread {thread_id} permanently.");
            } else {
                eprintln!("Closed {thread_id}; weave host-run --resume {thread_id} reopens it.");
            }
        }
        ThreadsCommand::SetSuccessor(SuccessorArgs {
            thread_id,
            successor,
        }) => {
            offers(connection, SUCCESSORS_FEATURE)?;
            connection
                .send(SetSuccessorRequest {
                    thread_id: ThreadId::new(thread_id.clone()),
                    successor: ThreadId::new(successor.clone()),
                })
                .await
                .context("naming the thread's successor")?;
            eprintln!("Thread {thread_id} continues in thread {successor}.");
        }
        ThreadsCommand::Label(LabelArgs {
            thread_id,
            add,
            remove,
        }) => {
            offers(connection, LABELS_FEATURE)?;
            let labelled = connection
                .send(LabelThreadRequest {
                    thread_id: ThreadId::new(thread_id.clone()),
                    add,
                    remove,
                })
                .await
                .context("labelling the thread")?;
            match labelled.labels.as_slice() {
                [] => eprintln!("Thread {thread_id} carries no labels."),
                labels => println!("{}", labels.join("\n")),
            }
        }
        ThreadsCommand::Create { .. } | ThreadsCommand::Watch | ThreadsCommand::Follow(_) => {}
    }
    Ok(())
}

/// `weave threads watch`: `threads/watch`, a line a notification, until the Host goes or
/// whatever reads the lines does.
async fn watch(
    connection: &HostConnection,
    mut events: UnboundedReceiver<HostEvent>,
) -> anyhow::Result<Status> {
    offers(connection, WATCH_FEATURE)?;
    let watched = connection
        .send(WatchThreadsRequest::default())
        .await
        .context("watching the threads")?;
    for thread in watched.threads {
        if !line(&ThreadUpdatedNotification { thread })? {
            return Ok(Status::Success);
        }
    }
    loop {
        let printed = match events.recv().await {
            Some(HostEvent::ThreadUpdated(updated)) => line(&*updated)?,
            Some(HostEvent::ThreadRemoved(removed)) => line(&removed)?,
            Some(HostEvent::Disconnected(_)) | None => {
                return Err(exit::unreachable(anyhow!("lost the weave Host")));
            }
            Some(_) => true,
        };
        if !printed {
            return Ok(Status::Success);
        }
    }
}

/// `weave threads follow`: observe the thread (`thread/attach` with `observe`), printing what
/// happens in it after `--after`, or from now, or the turn `--turn` names.
async fn follow(link: &mut Link, args: FollowArgs) -> anyhow::Result<Status> {
    if args.turn.is_some() {
        offers(&link.connection, TURN_IDS_FEATURE)?;
    }
    let thread_id = ThreadId::new(args.thread_id);
    let observed = observe(&link.connection, &thread_id).await?;
    let head = observed.state.journal.head;
    let running = observed
        .state
        .turns
        .iter()
        .find(|turn| turn.thread_id == thread_id)
        .and_then(|turn| turn.turn_id.clone());
    let (pick, print) = match (args.turn.clone(), args.after) {
        (Some(turn), _) => (Pick::Turn(turn), Print::Turn),
        (None, Some(after)) => (Pick::After(after), Print::After(after)),
        // From now: the turn running, or else the next to start.
        (None, None) => match running {
            Some(turn) => (Pick::Turn(turn), Print::After(head)),
            None => (Pick::After(head), Print::After(head)),
        },
    };
    let until_ends = args.until_turn_ends || args.turn.is_some();
    let mut follower = Follower::new(&observed.state, pick, print);
    if until_ends {
        follower = follower.until_ends(args.waiting.keep_waiting);
    }
    let mut out = Output::new(args.json);
    let deadline = args.waiting.deadline();
    let mut thread_id = thread_id;
    let mut outcome = follower.follow(link, &mut out, deadline).await?;
    // Its work goes on in a successor: follow that, from its start (WVE-168).
    while let Outcome::Succeeded(successor) = outcome {
        if !args.json {
            eprintln!("weave: thread {thread_id} continues in thread {successor}; following it");
        }
        let _ = link
            .connection
            .send(DetachThreadRequest {
                thread_id: thread_id.clone(),
                close: CloseWhen::Never,
            })
            .await;
        thread_id = successor;
        let observed = observe(&link.connection, &thread_id).await?;
        follower = Follower::new(&observed.state, Pick::After(0), Print::After(0));
        outcome = follower.follow(link, &mut out, deadline).await?;
    }
    out.finish()?;
    report(outcome, &thread_id, follower.turn(), args.json, !until_ends)
}

/// `weave threads prompt --wait`: follow the thread, so nothing of its turn is missed, then
/// prompt it, and wait for that turn as `follow --turn` does.
async fn prompt_and_wait(link: &mut Link, args: PromptArgs) -> anyhow::Result<Status> {
    let connection = &link.connection;
    offers(connection, TURN_IDS_FEATURE)?;
    let thread_id = ThreadId::new(args.message.thread_id.clone());
    let json = args.message.json;
    let deadline = args.waiting.deadline();
    let keep_waiting = args.waiting.keep_waiting;
    let observed = observe(connection, &thread_id).await?;
    let queued = add_prompt(connection, args).await?;
    let mut follower = Follower::new(
        &observed.state,
        Pick::Turn(queued.queued_id.clone()),
        Print::Turn,
    )
    .until_ends(keep_waiting);
    let mut out = Output::new(json);
    let outcome = follower.follow(link, &mut out, deadline).await?;
    out.finish()?;
    report(outcome, &thread_id, Some(&queued.queued_id), json, false)
}

/// `queue/add` for `weave threads prompt`, to a thread that's open.
async fn add_prompt(
    connection: &HostConnection,
    args: PromptArgs,
) -> anyhow::Result<AddQueuedResponse> {
    let prompt = prompt_text(&args.message.prompt)?;
    let thread_id = args.message.thread_id;
    find(&open(connection).await?, &thread_id)?;
    connection
        .thread(ThreadId::new(thread_id))
        .enqueue(vec![ContentBlock::from(prompt)], args.key)
        .await
        .context("prompting the thread")
}

/// Observe the thread: its journal so far, and what happens next, as a follower that isn't one
/// of its clients.
async fn observe(
    connection: &HostConnection,
    thread_id: &ThreadId,
) -> anyhow::Result<AttachThreadResponse> {
    offers(connection, OBSERVE_FEATURE)?;
    connection
        .thread(thread_id.clone())
        .observe(None)
        .await
        .context("following the thread")
}

/// Fail unless the Host offers `feature`, as one older than this weave may not.
fn offers(connection: &HostConnection, feature: &str) -> anyhow::Result<()> {
    if connection.hello().features.iter().any(|f| f == feature) {
        return Ok(());
    }
    bail!(
        "the weave Host running is older than this weave and can't do that; `weave daemon \
         restart` runs this one's"
    )
}

/// Print `notification` as a line of JSON, `{"method", "params"}`. False once nothing reads
/// stdout any more, as when a pipe's reader has gone.
fn line(notification: &impl JsonRpcMessage) -> anyhow::Result<bool> {
    let message = notification
        .to_untyped_message()
        .map_err(|error| anyhow!("{error}"))?;
    let text = serde_json::json!({"method": message.method, "params": message.params});
    let mut stdout = std::io::stdout().lock();
    match writeln!(stdout, "{text}").and_then(|()| stdout.flush()) {
        Ok(()) => Ok(true),
        Err(error) if error.kind() == std::io::ErrorKind::BrokenPipe => Ok(false),
        Err(error) => Err(error.into()),
    }
}

/// The threads open in the Host.
async fn open(connection: &HostConnection) -> anyhow::Result<Vec<ThreadListing>> {
    Ok(connection.send(StatusRequest {}).await?.threads)
}

fn find<'a>(threads: &'a [ThreadListing], thread_id: &str) -> anyhow::Result<&'a ThreadListing> {
    threads
        .iter()
        .find(|thread| thread.info.session_id.to_string() == thread_id)
        .with_context(|| {
            format!(
                "{thread_id} isn't open in the weave Host (`weave threads` lists those that are)"
            )
        })
}

fn describe(threads: &[ThreadListing], now_ms: u64) -> String {
    if threads.is_empty() {
        return "No threads open.\n".to_owned();
    }
    let mut out = String::new();
    for thread in threads {
        let activity = match thread.activity {
            Some(Activity::Running) => "running",
            Some(Activity::Waiting) => "waiting on you",
            Some(Activity::Idle) | None => "idle",
        };
        let clients = match thread.clients {
            0 => "no clients".to_owned(),
            1 => "1 client".to_owned(),
            count => format!("{count} clients"),
        };
        let headless = if thread.headless { ", headless" } else { "" };
        let agent = &thread.agent_id;
        let about = match &thread.info.title {
            Some(title) => format!("{title} · {agent}"),
            None => agent.clone(),
        };
        let branch = thread
            .git
            .as_ref()
            .and_then(|git| git.branch.as_ref())
            .map(|branch| format!(" on {branch}"))
            .unwrap_or_default();
        out.push_str(&format!(
            "{}  {activity}, {clients}{headless}, active {} ago\n  {about}\n  in {}{branch}\n",
            thread.info.session_id,
            ago(now_ms, thread.last_activity_at.unwrap_or(now_ms)),
            thread.info.cwd.display(),
        ));
        if let Some(starter) = &thread.started_by {
            out.push_str(&format!("  started by thread {starter}\n"));
        }
        if !thread.labels.is_empty() {
            out.push_str(&format!("  labelled {}\n", thread.labels.join(", ")));
        }
        if let Some(context) = thread.context {
            let percent = (context.used * 100)
                .checked_div(context.size)
                .map_or_else(String::new, |percent| format!(" ({percent}%)"));
            let compacted = thread
                .last_compaction
                .map(|last| format!(", compacted {} ago", ago(now_ms, last.at)))
                .unwrap_or_default();
            out.push_str(&format!(
                "  context {} of {} tokens{percent}{compacted}\n",
                thousands(context.used),
                thousands(context.size)
            ));
        }
    }
    out
}

/// What `--activity` calls `activity`.
fn name(activity: Activity) -> &'static str {
    match activity {
        Activity::Idle => "idle",
        Activity::Running => "running",
        Activity::Waiting => "waiting",
    }
}

/// A thread's latest turn, or the one `asked` for: where it came from, how it stands, and its
/// prompt.
/// `n` with its thousands apart: 68,000.
fn thousands(n: u64) -> String {
    let digits = n.to_string();
    let mut out = String::new();
    for (index, digit) in digits.chars().enumerate() {
        if index > 0 && (digits.len() - index).is_multiple_of(3) {
            out.push(',');
        }
        out.push(digit);
    }
    out
}

fn describe_turn(latest: &LatestTurn, asked: bool) -> String {
    let from = match &latest.origin {
        TurnOrigin::Client { name, device, .. } => device.clone().unwrap_or_else(|| name.clone()),
        TurnOrigin::Run {} => "a headless run".to_owned(),
        TurnOrigin::Service { name, label, .. } => format!("{label}, via {name}"),
        TurnOrigin::Thread {
            thread_id,
            host,
            host_name,
            report,
        } => {
            let on = match (host_name, host) {
                (Some(name), _) => format!(" on {name}"),
                (None, Some(host)) => format!(" on Host {host}"),
                (None, None) => String::new(),
            };
            if *report {
                format!("the Host's report on thread {thread_id}{on}")
            } else {
                format!("thread {thread_id}{on}")
            }
        }
    };
    let stopped = |latest: &LatestTurn| {
        let reason = latest
            .response
            .as_ref()
            .map_or(StopReason::EndTurn, |response| response.stop_reason);
        format!("stopped: {}", describe_stop(reason))
    };
    let how = match latest.state {
        TurnState::Queued => "queued".to_owned(),
        TurnState::Running => "running".to_owned(),
        TurnState::Waiting => "waiting on a person".to_owned(),
        TurnState::Ended => "finished".to_owned(),
        TurnState::Stopped | TurnState::Cancelled => stopped(latest),
        TurnState::Failed => match &latest.error {
            Some(error) => format!("failed: {}", error.message),
            None => "ended unexplained".to_owned(),
        },
        TurnState::Interrupted => "interrupted: the weave Host stopped while it ran".to_owned(),
    };
    let prompt: Vec<String> = latest
        .prompt
        .iter()
        .filter_map(|block| match block {
            ContentBlock::Text(text) => Some(text.text.clone()),
            _ => None,
        })
        .collect();
    let which = match (&latest.turn_id, asked) {
        (Some(turn), true) => format!("Turn {turn}"),
        (Some(turn), false) => format!("Latest turn {turn}"),
        (None, _) => "Latest turn".to_owned(),
    };
    let mut out = format!("{which}, from {from}, {how}:\n");
    for line in prompt.join("\n").lines() {
        out.push_str(&format!("  > {line}\n"));
    }
    out
}

#[cfg(test)]
mod tests {
    use pretty_assertions::assert_eq;
    use weave_acp_core::schema::PromptResponse;
    use weave_acp_core::schema::SessionInfo;
    use weave_host_protocol::threads::ContextUsage;
    use weave_host_protocol::threads::LastCompaction;
    use weave_host_protocol::threads::ThreadStatus;
    use weave_host_protocol::worktrees::GitLocation;

    use super::*;

    #[test]
    fn durable_creation_accepts_leading_hyphens_in_generated_ids_and_keys() {
        use clap::Parser as _;

        assert!(
            crate::Cli::try_parse_from([
                "weave",
                "threads",
                "create",
                "--durable",
                "--compute",
                "-123456789abcdefghijkl",
                "--name",
                "Build",
                "--key",
                "-retry",
            ])
            .is_ok()
        );
    }

    #[test]
    fn each_thread_says_what_its_doing() {
        assert_eq!(describe(&[], 0), "No threads open.\n");
        let thread = ThreadListing {
            info: SessionInfo::new("s1", "/repo").title("Fix the build".to_owned()),
            agent_id: "claude".into(),
            state: ThreadStatus::Open,
            activity: Some(Activity::Waiting),
            clients: 0,
            headless: true,
            last_activity_at: Some(30_000),
            git: None,
            started_by: None,
            started_by_host: None,
            opened_by: None,
            opened_at: None,
            continued_in: None,
            labels: Vec::new(),
            context: None,
            last_compaction: None,
            last_message: None,
            last_message_at: None,
        };
        assert_eq!(
            describe(std::slice::from_ref(&thread), 7_230_000),
            "s1  waiting on you, no clients, headless, active 2h ago\n  Fix the build · claude\n  in \
             /repo\n"
        );
        let on_a_branch = ThreadListing {
            git: Some(GitLocation {
                repo: "/repo".into(),
                worktree: "/repo".into(),
                branch: Some("main".to_owned()),
                remote: None,
            }),
            ..thread.clone()
        };
        assert!(describe(&[on_a_branch], 7_230_000).ends_with("  in /repo on main\n"));
        let delegated = ThreadListing {
            started_by: Some("s0".into()),
            ..thread.clone()
        };
        assert!(describe(&[delegated], 7_230_000).ends_with("  started by thread s0\n"));
        let using = ThreadListing {
            context: Some(ContextUsage {
                used: 68_000,
                size: 200_000,
            }),
            last_compaction: Some(LastCompaction {
                at: 3_630_000,
                used: Some(40_000),
            }),
            ..thread.clone()
        };
        assert!(
            describe(&[using], 7_230_000)
                .ends_with("  context 68,000 of 200,000 tokens (34%), compacted 1h ago\n")
        );
        assert_eq!(thousands(999), "999");
        assert_eq!(thousands(1_234_567), "1,234,567");
        assert!(find(&[thread], "s2").is_err());
    }

    #[test]
    fn a_latest_turn_says_where_it_came_from_and_how_it_stands() {
        let turn = LatestTurn {
            turn_id: None,
            state: TurnState::Running,
            continues: None,
            continued_in: None,
            prompt: vec![ContentBlock::from(
                "address the review\non the PR".to_owned(),
            )],
            origin: TurnOrigin::Thread {
                thread_id: "s0".into(),
                report: false,
                host: None,
                host_name: None,
            },
            started_at: 0,
            running: true,
            response: None,
            error: None,
            message: None,
        };
        assert_eq!(
            describe_turn(&turn, false),
            "Latest turn, from thread s0, running:\n  > address the review\n  > on the PR\n"
        );
        let waiting = LatestTurn {
            turn_id: Some("q-1".to_owned()),
            state: TurnState::Waiting,
            ..turn.clone()
        };
        assert!(
            describe_turn(&waiting, false)
                .starts_with("Latest turn q-1, from thread s0, waiting on a person:")
        );
        assert!(describe_turn(&waiting, true).starts_with("Turn q-1, from thread s0,"));
        let finished = LatestTurn {
            state: TurnState::Ended,
            origin: TurnOrigin::Run {},
            running: false,
            response: Some(PromptResponse::new(StopReason::EndTurn)),
            ..turn
        };
        assert!(
            describe_turn(&finished, false)
                .starts_with("Latest turn, from a headless run, finished:")
        );
        let cancelled = LatestTurn {
            state: TurnState::Cancelled,
            origin: TurnOrigin::Thread {
                thread_id: "s2".into(),
                report: true,
                host: None,
                host_name: None,
            },
            response: Some(PromptResponse::new(StopReason::Cancelled)),
            ..finished
        };
        assert!(
            describe_turn(&cancelled, false).starts_with(
                "Latest turn, from the Host's report on thread s2, stopped: cancelled:"
            )
        );
        let queued = LatestTurn {
            state: TurnState::Queued,
            response: None,
            ..cancelled
        };
        assert!(describe_turn(&queued, false).contains(", queued:"));
    }
}
