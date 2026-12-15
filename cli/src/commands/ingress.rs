//! Setup secrets only cross the Dispatcher's local socket. Inspection uses the pairing.
use std::path::PathBuf;
use std::process::ExitCode;

use anyhow::Context as _;
use clap::Args;
use clap::Subcommand;
use weave_host_protocol::ingress::ChangeRule;
use weave_host_protocol::ingress::ConfigureConnection;
use weave_host_protocol::ingress::FEATURE;
use weave_host_protocol::ingress::ListConnections;
use weave_host_protocol::ingress::Report;
use weave_host_protocol::ingress::Rule;
use weave_host_protocol::ingress::Source;
use weave_host_protocol::ingress::Target;

use crate::ask;
use crate::dispatcher;

#[derive(Args)]
pub struct Connections {
    #[command(subcommand)]
    command: Option<ConnectionCommand>,
    /// Print the result as JSON.
    #[arg(long, global = true)]
    json: bool,
}

#[derive(Subcommand)]
enum ConnectionCommand {
    /// Show permissions, health and queue counts.
    List,
    /// Define an account on this Dispatcher.
    Add {
        /// A short local name for this connection.
        name: String,
        /// GitHub repository as owner/name.
        #[arg(
            long,
            required_unless_present = "standard",
            requires = "repository_id",
            conflicts_with = "standard"
        )]
        github: Option<String>,
        /// The numeric repository ID from GitHub.
        #[arg(long, requires = "github")]
        repository_id: Option<u64>,
        /// Accept signed events from a Standard Webhooks sender.
        #[arg(long)]
        standard: bool,
    },
    /// Replace GitHub API permissions. Omit both write options for read-only access.
    Authorize {
        /// The GitHub connection to update.
        name: String,
        /// Branch whose check runs to reconcile.
        #[arg(long)]
        branch: String,
        /// File containing a GitHub App token with read access.
        #[arg(long)]
        read_token_file: PathBuf,
        /// File containing a separate token for the chosen label.
        #[arg(long, requires = "label")]
        write_token_file: Option<PathBuf>,
        /// The only label a verified failed check may add to its open PR.
        #[arg(long, requires = "write_token_file")]
        label: Option<String>,
    },
    /// Stop reconciliation and remove both API grants. Webhooks keep working.
    Revoke {
        /// The connection name.
        name: String,
    },
    /// Remove an account once all its rules have been removed.
    Remove {
        /// The connection name.
        name: String,
    },
}

#[derive(Args)]
pub struct Rules {
    #[command(subcommand)]
    command: Option<RuleCommand>,
    /// Print the result as JSON.
    #[arg(long, global = true)]
    json: bool,
}

#[derive(Subcommand)]
enum RuleCommand {
    /// Show webhook URLs, event filters and paused rules.
    List,
    /// Bind a private URL and a signing key to one saved destination.
    Add(AddRule),
    /// Request a separate public URL on the enrolled Edge.
    Publish {
        /// The existing private rule to publish.
        name: String,
    },
    /// Revoke a public URL. The private rule keeps working.
    Unpublish {
        /// The published rule to make private again.
        name: String,
    },
    /// Evaluate an unsigned JSON fixture without starting work.
    DryRun {
        /// The rule name.
        name: String,
        /// The local JSON file to evaluate.
        #[arg(long)]
        file: PathBuf,
    },
    /// Stop new attempts and skip incoming events.
    Pause {
        /// The rule name.
        name: String,
    },
    /// Continue queued work and accept new events.
    Resume {
        /// The rule name.
        name: String,
    },
    /// Replace the secret and revoke the old URL immediately.
    Rotate {
        /// The rule name.
        name: String,
        /// File containing the replacement signing key.
        #[arg(long)]
        secret_file: Option<PathBuf>,
    },
    /// Show the last hundred receipts, including skips and retries.
    History,
    /// Deliberately start fresh work for an earlier receipt.
    Rerun {
        /// A receipt ID from weave rules history.
        receipt: String,
    },
    /// Revoke this URL and cancel pending work.
    Remove {
        /// The rule name.
        name: String,
    },
}

#[derive(Args)]
#[command(group(clap::ArgGroup::new("destination").required(true).args(["bot","inbox","thread","agent"])))]
struct AddRule {
    /// A unique name for this rule.
    name: String,
    /// The connection that receives these events.
    #[arg(long)]
    connection: String,
    /// check_run.failed, push, or the signed script event type.
    #[arg(long)]
    event: String,
    /// Prompt a named Bot. A native directory pins its Thread ID at subscription.
    #[arg(long)]
    bot: Option<String>,
    /// Create a private review in the inbox.
    #[arg(long)]
    inbox: bool,
    /// Queue a prompt on this native Thread ID. Only a legacy Thread needs --host.
    #[arg(long)]
    thread: Option<String>,
    /// Start a new headless thread with this agent.
    #[arg(long,requires_all=["host","cwd"])]
    agent: Option<String>,
    /// The Host for a thread or agent.
    #[arg(long,conflicts_with_all=["inbox","bot"])]
    host: Option<String>,
    /// Absolute working directory on the chosen Host.
    #[arg(long, requires = "agent")]
    cwd: Option<PathBuf>,
    /// Trusted instructions saved separately from incoming data.
    #[arg(long)]
    prompt: String,
    /// Read the per-rule secret here instead of the terminal or stdin.
    #[arg(long)]
    secret_file: Option<PathBuf>,
    /// Maximum event age in seconds, from 1 to 604800. Defaults to 86400 (one day).
    #[arg(long, default_value_t = 86400, hide_default_value = true)]
    max_age_seconds: u32,
    /// Supersede earlier unsent work for the same subject.
    #[arg(long)]
    coalesce: bool,
}

fn secret(path: Option<PathBuf>) -> anyhow::Result<String> {
    match path {
        Some(path) => Ok(std::fs::read_to_string(path)?
            .trim_end_matches(['\r', '\n'])
            .to_owned()),
        None => ask::secret("Signing secret: ")?
            .map(|s| s.to_string())
            .context("No secret supplied."),
    }
}

enum Action {
    List,
    Local(ConfigureConnection),
    Change(ChangeRule),
}

pub async fn connections(args: Connections) -> anyhow::Result<ExitCode> {
    let action = match args.command.unwrap_or(ConnectionCommand::List) {
        ConnectionCommand::List => Action::List,
        ConnectionCommand::Add {
            name,
            github,
            repository_id,
            ..
        } => {
            let source = match (github, repository_id) {
                (Some(repository), Some(repository_id)) => Source::Github {
                    repository,
                    repository_id,
                },
                (None, None) => Source::Standard,
                _ => anyhow::bail!("Supply --github and --repository-id together."),
            };
            Action::Local(ConfigureConnection::Add { name, source })
        }
        ConnectionCommand::Authorize {
            name,
            branch,
            read_token_file,
            write_token_file,
            label,
        } => Action::Local(ConfigureConnection::Authorize {
            name,
            branch,
            read_token: secret(Some(read_token_file))?,
            write_token: write_token_file
                .map(|file| secret(Some(file)))
                .transpose()?,
            label,
        }),
        ConnectionCommand::Revoke { name } => Action::Local(ConfigureConnection::Revoke { name }),
        ConnectionCommand::Remove { name } => Action::Local(ConfigureConnection::Remove { name }),
    };
    let report = execute(action).await?;
    if args.json {
        println!("{}", serde_json::to_string_pretty(&report.connections)?);
    } else {
        for c in report.connections {
            let source = match c.source {
                Source::Standard => "Standard Webhooks".to_owned(),
                Source::Github { repository, .. } => format!("GitHub {repository}"),
            };
            let mut grants = match c.branch {
                Some(branch) => format!("read checks on {branch}"),
                None => "receive only".into(),
            };
            if let Some(label) = c.label {
                grants.push_str(&format!(", add label {label:?}"));
            }
            println!(
                "{}  {source}  {}  {grants}  {} rules ({} paused)",
                c.name, c.health, c.rules, c.paused
            );
            println!(
                "  {} pending  {} retries  {} expired  {} failed  {} unconfirmed",
                c.backlog, c.retries, c.expired, c.failed, c.uncertain
            );
            if let Some(at) = c.last_poll {
                println!("  Last sync {}", timestamp(at));
            }
            if let Some(at) = c.retry_at {
                println!("  Retry after {}", timestamp(at));
            }
        }
    }
    Ok(ExitCode::SUCCESS)
}

pub(super) fn timestamp(ms: u64) -> String {
    match i64::try_from(ms)
        .ok()
        .and_then(|n| jiff::Timestamp::from_millisecond(n).ok())
    {
        Some(t) => t.to_string(),
        None => ms.to_string(),
    }
}

pub async fn rules(args: Rules) -> anyhow::Result<ExitCode> {
    let history = matches!(
        args.command,
        Some(RuleCommand::History | RuleCommand::Rerun { .. })
    );
    let action = match args.command.unwrap_or(RuleCommand::List) {
        RuleCommand::List | RuleCommand::History => Action::List,
        RuleCommand::Add(a) => {
            let destination = match (a.bot, a.thread, a.agent, a.host, a.cwd) {
                (Some(bot), ..) => Target::Bot { bot },
                (_, Some(id), _, None, _) => Target::Native { thread: id.into() },
                (_, Some(id), _, Some(host), _) => Target::Thread {
                    host,
                    thread: id.into(),
                },
                (_, _, Some(agent), Some(host), Some(cwd)) => Target::Run { host, agent, cwd },
                _ if a.inbox => Target::Inbox,
                _ => anyhow::bail!("Choose a Bot, a thread, a new run or the inbox."),
            };
            let rule = Rule {
                name: a.name,
                connection: a.connection,
                event: a.event,
                destination,
                prompt: a.prompt,
                max_age_seconds: a.max_age_seconds,
                coalesce: a.coalesce,
            };
            Action::Local(ConfigureConnection::Subscribe {
                rule,
                secret: secret(a.secret_file)?,
            })
        }
        RuleCommand::Publish { name } => Action::Local(ConfigureConnection::Publish { name }),
        RuleCommand::Unpublish { name } => Action::Local(ConfigureConnection::Unpublish { name }),
        RuleCommand::Rotate { name, secret_file } => Action::Local(ConfigureConnection::Rotate {
            name,
            secret: secret(secret_file)?,
        }),
        RuleCommand::Pause { name } => Action::Change(ChangeRule::Pause { name }),
        RuleCommand::Resume { name } => Action::Change(ChangeRule::Resume { name }),
        RuleCommand::Remove { name } => Action::Change(ChangeRule::Remove { name }),
        RuleCommand::Rerun { receipt } => Action::Change(ChangeRule::Rerun { receipt }),
        RuleCommand::DryRun { name, file } => {
            let payload = serde_json::from_slice(&std::fs::read(file)?)?;
            Action::Change(ChangeRule::Preview { name, payload })
        }
    };
    let routing = matches!(
        &action,
        Action::Local(ConfigureConnection::Publish { .. } | ConfigureConnection::Unpublish { .. })
    );
    let report = execute(action).await?;
    if routing && report.edge.as_ref().is_some_and(|e| !e.synced) {
        eprintln!(
            "Route change saved locally. Check `weave edge status` for confirmation from the Edge."
        );
    }
    if args.json {
        if let Some(result) = report.preview {
            println!("{}", serde_json::json!({"preview":result}));
        } else if history {
            println!("{}", serde_json::to_string_pretty(&report.receipts)?);
        } else {
            println!("{}", serde_json::to_string_pretty(&report.rules)?);
        }
    } else if let Some(result) = report.preview {
        println!("Dry run — {result}");
    } else if history {
        for r in report.receipts {
            println!(
                "{}  {}  {}  {} attempts  expires {}",
                r.id,
                r.rule,
                r.state,
                r.attempts,
                timestamp(r.expires_at)
            );
        }
    } else {
        for r in report.rules {
            let status = if r.paused { "paused" } else { "active" };
            println!(
                "{}  {}  {}  {status}  {}",
                r.rule.name, r.rule.connection, r.rule.event, r.path
            );
            if let Some(public) = r.public_url {
                println!("  Public URL  {public}");
            }
        }
    }
    Ok(ExitCode::SUCCESS)
}

async fn execute(action: Action) -> anyhow::Result<Report> {
    let paths = dispatcher::paths()?;
    let client = if matches!(action, Action::Local(_)) {
        dispatcher::connect_here(&paths).await?
    } else {
        dispatcher::connect(&paths).await?
    };
    dispatcher::require(&client, FEATURE, "webhook rules")?;
    if let Action::Local(ConfigureConnection::Subscribe { rule, .. }) = &action
        && (matches!(rule.destination, Target::Native { .. })
            || matches!(rule.destination, Target::Bot { .. })
                && client
                    .hello()
                    .features
                    .iter()
                    .any(|f| f == weave_host_protocol::dispatcher::NATIVE_THREADS))
    {
        dispatcher::require(
            &client,
            weave_host_protocol::dispatcher::NATIVE_TRIGGERS,
            "native webhook rules",
        )?;
    }
    if matches!(
        &action,
        Action::Local(ConfigureConnection::Publish { .. } | ConfigureConnection::Unpublish { .. })
    ) {
        dispatcher::require(
            &client,
            weave_host_protocol::ingress::EDGE_FEATURE,
            "the public Edge",
        )?;
    }
    let answer = match action {
        Action::List => client.send(ListConnections {}).await,
        Action::Local(request) => client.send(request).await,
        Action::Change(request) => client.send(request).await,
    };
    client.shutdown().await;
    Ok(answer?)
}
