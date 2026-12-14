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
    #[arg(long, global = true)]
    json: bool,
}

#[derive(Subcommand)]
enum ConnectionCommand {
    /// Show permissions, health and queue counts.
    List,
    /// Define an account on this Dispatcher.
    Add {
        name: String,
        /// GitHub repository as owner/name.
        #[arg(
            long,
            required_unless_present = "standard",
            requires = "repository_id",
            conflicts_with = "standard"
        )]
        github: Option<String>,
        #[arg(long, requires = "github")]
        repository_id: Option<u64>,
        /// Accept signed events from a Standard Webhooks sender.
        #[arg(long)]
        standard: bool,
    },
    /// Remove an account once all its rules have been removed.
    Remove { name: String },
}

#[derive(Args)]
pub struct Rules {
    #[command(subcommand)]
    command: Option<RuleCommand>,
    #[arg(long, global = true)]
    json: bool,
}

#[derive(Subcommand)]
enum RuleCommand {
    List,
    /// Bind a private URL and a signing key to one saved destination.
    Add(AddRule),
    /// Evaluate an unsigned JSON fixture without starting work.
    DryRun {
        name: String,
        #[arg(long)]
        file: PathBuf,
    },
    Pause {
        name: String,
    },
    Resume {
        name: String,
    },
    /// Replace the secret and revoke the old URL immediately.
    Rotate {
        name: String,
        #[arg(long)]
        secret_file: Option<PathBuf>,
    },
    /// Show the last hundred receipts, including skips and retries.
    History,
    /// Deliberately start fresh work for an earlier receipt.
    Rerun {
        receipt: String,
    },
    Remove {
        name: String,
    },
}

#[derive(Args)]
#[command(group(clap::ArgGroup::new("destination").required(true).args(["bot","inbox","thread","agent"])))]
struct AddRule {
    name: String,
    #[arg(long)]
    connection: String,
    /// check_run.failed, push, or the signed script event type.
    #[arg(long)]
    event: String,
    #[arg(long)]
    bot: Option<String>,
    #[arg(long)]
    inbox: bool,
    #[arg(long, requires = "host")]
    thread: Option<String>,
    #[arg(long,requires_all=["host","cwd"])]
    agent: Option<String>,
    #[arg(long,conflicts_with_all=["inbox","bot"])]
    host: Option<String>,
    #[arg(long, requires = "agent")]
    cwd: Option<PathBuf>,
    /// Trusted instructions saved separately from incoming data.
    #[arg(long)]
    prompt: String,
    /// Read the per-rule secret here instead of the terminal or stdin.
    #[arg(long)]
    secret_file: Option<PathBuf>,
    /// How long a delivery can wait for a Host.
    #[arg(long, default_value_t = 86400)]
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
            println!(
                "{}  {source}  {}  {} pending  {} retries  {} expired",
                c.name, c.health, c.backlog, c.retries, c.expired
            );
        }
    }
    Ok(ExitCode::SUCCESS)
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
    let report = execute(action).await?;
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
                r.id, r.rule, r.state, r.attempts, r.expires_at
            );
        }
    } else {
        for r in report.rules {
            let status = if r.paused { "paused" } else { "active" };
            println!(
                "{}  {}  {}  {status}  {}",
                r.rule.name, r.rule.connection, r.rule.event, r.path
            );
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
    let answer = match action {
        Action::List => client.send(ListConnections {}).await,
        Action::Local(request) => client.send(request).await,
        Action::Change(request) => client.send(request).await,
    };
    client.shutdown().await;
    Ok(answer?)
}
