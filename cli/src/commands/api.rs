//! Human commands and machine calls share the generated decoder and execution path.
mod call;
pub mod git;
pub mod jobs;
pub mod library;
mod native;
pub mod templates;
pub mod tree;

use std::io::Read as _;
use std::process::ExitCode;

use anyhow::Context as _;
use anyhow::ensure;
use clap::Args;
use clap::Subcommand;
use serde_json::Value;
use serde_json::json;
use weave_remote::pairing::random_id;

use crate::args::prompt_text;
use call::Call;
use weave_thread_protocol::v2::CommandAction;
use weave_thread_protocol::v2::CommandResult;
use weave_thread_protocol::v2::ComputeAction;
use weave_thread_protocol::v2::ComputeResult;
use weave_thread_protocol::v2::DirectoryReply;
use weave_thread_protocol::v2::DirectoryRequest;
use weave_thread_protocol::v2::ProcessAction;
use weave_thread_protocol::v2::ProcessResult;

pub(super) async fn execute(action: CommandAction) -> anyhow::Result<CommandResult> {
    let DirectoryReply::Command { result } =
        native::request(DirectoryRequest::Command { action }).await?
    else {
        anyhow::bail!("expected a command receipt")
    };
    Ok(*result)
}

pub(super) async fn compute(action: ComputeAction) -> anyhow::Result<ComputeResult> {
    let request = DirectoryRequest::Compute {
        action: Box::new(action),
    };
    let DirectoryReply::Compute { result } = native::request(request).await? else {
        anyhow::bail!("expected a Compute receipt")
    };
    Ok(*result)
}

pub(super) async fn process(action: ProcessAction) -> anyhow::Result<ProcessResult> {
    project_process(None, action).await
}

pub(super) async fn create_project(key: String, name: String) -> anyhow::Result<ExitCode> {
    native::execute(Call::ProjectCreate { key, name }).await
}

pub(super) async fn project_process(
    project: Option<String>,
    action: ProcessAction,
) -> anyhow::Result<ProcessResult> {
    let request = match project {
        Some(project) => DirectoryRequest::ProjectProcess { project, action },
        None => DirectoryRequest::Process { action },
    };
    let DirectoryReply::Process { result } = native::request(request).await? else {
        anyhow::bail!("expected a Process receipt")
    };
    Ok(*result)
}

#[derive(Subcommand)]
pub enum Api {
    /// List operations supported by this client, even offline.
    List {
        /// Include input schemas and access requirements as JSON.
        #[arg(long)]
        json: bool,
    },
    /// Show an operation's input schema and access requirements.
    Describe { method: String },
    /// Invoke an operation. Results are JSON or a stream of JSON lines.
    Call {
        method: String,
        /// JSON object, @file or - for stdin.
        #[arg(long, default_value = "{}")]
        args: String,
    },
}

#[derive(Args)]
pub struct Mutation {
    thread_id: String,
    /// Require this Thread generation, especially when retrying.
    #[arg(long)]
    generation: Option<String>,
    /// Reuse this unique key only when retrying the same command.
    // The key doubles as a positional turn ID. Keep a leading '-' from a
    // random base64url string from being interpreted as a flag on reuse.
    #[arg(long, default_value_t = format!("cmd-{}", random_id(16)), hide_default_value = true)]
    key: String,
}

#[derive(Subcommand)]
pub enum Thread {
    /// List accessible native Thread IDs.
    #[command(alias = "list")]
    Ls,
    /// Show this Thread's Working Tree, Environment and Computer choices as JSON.
    Resources {
        thread_id: String,
        /// Include a specific Working Tree in the selection page.
        #[arg(long)]
        tree: Option<String>,
    },
    /// Choose resources for future operations. Existing approvals keep their original targets.
    UseResources {
        #[command(flatten)]
        target: Mutation,
        /// An ID from thread resources, or "inherit" for Session or personal defaults.
        choice: String,
        /// Use the same focus as thread resources --tree.
        #[arg(long)]
        tree: Option<String>,
        /// Inventory revision returned by thread resources.
        #[arg(long)]
        expected: String,
    },
    /// Create an independent Thread without a home or compute.
    Create {
        /// Start with an existing tree from weave trees. By default the first write creates one.
        #[arg(long, conflicts_with = "project")]
        tree: Option<String>,
        /// Use a legacy Project address from weave projects.
        #[arg(long)]
        project: Option<String>,
        /// Pin this exact Template revision (name@version).
        #[arg(long)]
        template: Option<String>,
        /// Reuse the key to recover the same Thread after a lost reply.
        #[arg(long, default_value_t = format!("create-{}", random_id(16)), hide_default_value = true)]
        key: String,
    },
    /// Change an idle Thread's Template. Queued and pending work blocks the change.
    UseTemplate {
        #[command(flatten)]
        target: Mutation,
        /// Exact revision to apply.
        template: String,
        /// Current revision, omitted only for a Thread with no Template.
        #[arg(long)]
        from: Option<String>,
    },
    /// Assign or move the home Session for future work.
    SetHome {
        #[command(flatten)]
        target: Mutation,
        session_id: String,
    },
    /// Detach the home without stopping work.
    DetachHome(Mutation),
    /// Permanently stop the Thread. Keep its history readable.
    Close(Mutation),
    /// Show current state, including the original pending request.
    Inspect { thread_id: String },
    /// Replay public events and replacement state as JSON lines.
    Events {
        thread_id: String,
        /// Resume after a JSON cursor from an entry or state.
        #[arg(long)]
        after: Option<String>,
        /// Keep streaming as work continues.
        #[arg(long)]
        follow: bool,
    },
    /// Queue a turn and return its receipt. Reads stdin without text.
    Prompt {
        #[command(flatten)]
        target: Mutation,
        text: Vec<String>,
    },
    /// Steer a running turn.
    Steer {
        #[command(flatten)]
        target: Mutation,
        turn_id: String,
        text: Vec<String>,
    },
    /// Stop a turn without closing the Thread.
    Cancel {
        #[command(flatten)]
        target: Mutation,
        turn_id: String,
    },
    /// Answer a question.
    Answer {
        #[command(flatten)]
        target: Mutation,
        turn_id: String,
        request_id: String,
        text: Vec<String>,
    },
    /// Decide a pending approval on its original target.
    Decide {
        #[command(flatten)]
        target: Mutation,
        turn_id: String,
        request_id: String,
        #[arg(value_enum)]
        decision: Decision,
    },
}

#[derive(Clone, clap::ValueEnum)]
pub enum Decision {
    Allow,
    Deny,
}

pub async fn thread(command: Thread) -> anyhow::Result<ExitCode> {
    let call = match command {
        Thread::Ls => Call::ThreadList {},
        Thread::Resources { thread_id, tree } => Call::ThreadResources { thread_id, tree },
        Thread::UseResources {
            target,
            tree,
            choice,
            expected,
        } => Call::ThreadUseResources {
            tree,
            thread_id: target.thread_id,
            generation: target.generation,
            key: target.key,
            choice,
            expected,
        },
        Thread::Create {
            tree: Some(tree),
            key,
            template,
            ..
        } => return library::thread(key, Some(tree), template).await,
        Thread::Create {
            tree: None,
            key,
            template,
            project,
        } => match project {
            Some(project) => Call::ProjectThread {
                project,
                key,
                template,
            },
            None => Call::ThreadCreate { key, template },
        },
        Thread::UseTemplate {
            target:
                Mutation {
                    thread_id,
                    key,
                    generation,
                },
            template,
            from,
        } => Call::ThreadUseTemplate {
            thread_id,
            key,
            generation,
            template,
            expected: from,
        },
        Thread::SetHome {
            target:
                Mutation {
                    thread_id,
                    key,
                    generation,
                },
            session_id,
        } => Call::ThreadSetHome {
            thread_id,
            key,
            generation,
            session_id,
        },
        Thread::DetachHome(Mutation {
            thread_id,
            key,
            generation,
        }) => Call::ThreadDetachHome {
            thread_id,
            key,
            generation,
        },
        Thread::Close(Mutation {
            thread_id,
            key,
            generation,
        }) => Call::ThreadClose {
            thread_id,
            key,
            generation,
        },
        Thread::Inspect { thread_id } => Call::ThreadInspect { thread_id },
        Thread::Events {
            thread_id,
            after,
            follow,
        } => Call::ThreadEvents {
            thread_id,
            after: after.map(|s| serde_json::from_str(&s)).transpose()?,
            follow: Some(follow),
        },
        Thread::Prompt {
            target:
                Mutation {
                    thread_id,
                    key,
                    generation,
                },
            text,
        } => Call::ThreadPrompt {
            thread_id,
            key,
            generation,
            text: prompt_text(&text)?,
        },
        Thread::Steer {
            target:
                Mutation {
                    thread_id,
                    key,
                    generation,
                },
            turn_id,
            text,
        } => Call::ThreadSteer {
            thread_id,
            key,
            generation,
            turn_id,
            text: prompt_text(&text)?,
        },
        Thread::Cancel {
            target:
                Mutation {
                    thread_id,
                    key,
                    generation,
                },
            turn_id,
        } => Call::ThreadCancel {
            thread_id,
            key,
            generation,
            turn_id,
        },
        Thread::Answer {
            target:
                Mutation {
                    thread_id,
                    key,
                    generation,
                },
            turn_id,
            request_id,
            text,
        } => Call::ThreadAnswer {
            thread_id,
            key,
            generation,
            turn_id,
            request_id,
            text: prompt_text(&text)?,
        },
        Thread::Decide {
            target:
                Mutation {
                    thread_id,
                    key,
                    generation,
                },
            turn_id,
            request_id,
            decision,
        } => Call::ThreadDecide {
            thread_id,
            key,
            generation,
            turn_id,
            request_id,
            allow: matches!(decision, Decision::Allow),
        },
    };
    native::execute(call).await
}

pub async fn whoami() -> anyhow::Result<ExitCode> {
    native::execute(Call::Whoami {}).await
}

fn decode(method: &str, source: &str) -> anyhow::Result<Call> {
    let input = if source == "-" {
        let mut text = String::new();
        std::io::stdin().read_to_string(&mut text)?;
        text
    } else if let Some(path) = source.strip_prefix('@') {
        std::fs::read_to_string(path).with_context(|| format!("reading {path}"))?
    } else {
        source.to_owned()
    };
    let args: Value = serde_json::from_str(&input)?;
    ensure!(args.is_object(), "--args must be a JSON object");
    ensure!(
        args.as_object()
            .is_some_and(|o| o.iter().all(|(name, v)| !v.is_null()
                && (v.as_str() != Some("") || (method == "tree.write" && name == "data")))),
        "omit absent arguments and supply nonempty strings"
    );
    serde_json::from_value(json!({"method":method,"args":args}))
        .with_context(|| format!("check weave api describe {method}"))
}

pub async fn command(command: Api) -> anyhow::Result<ExitCode> {
    let mut catalog: Vec<Value> =
        serde_json::from_str(include_str!("../../../protocol/api/catalog.json"))?;
    // Old clients may still invoke or describe a stored Process operation.
    // New clients discover only the named Computer command surface.
    if matches!(command, Api::List { .. }) {
        catalog.retain(|item| {
            !item["name"]
                .as_str()
                .is_some_and(|name| name.starts_with("process."))
        });
    }
    match command {
        Api::List { json: true } => println!("{}", serde_json::to_string(&catalog)?),
        Api::List { json: false } => {
            for item in catalog {
                println!(
                    "{:20} {}",
                    item["name"].as_str().unwrap_or_default(),
                    item["description"].as_str().unwrap_or_default()
                );
            }
        }
        Api::Describe { method } => {
            let item = catalog
                .iter()
                .find(|item| item["name"] == method)
                .context("unknown operation, see weave api list")?;
            println!("{}", serde_json::to_string_pretty(item)?);
        }
        Api::Call { method, args } => return native::execute(decode(&method, &args)?).await,
    }
    Ok(ExitCode::SUCCESS)
}
