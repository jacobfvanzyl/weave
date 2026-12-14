//! Only a person on the Dispatcher can enroll or revoke an Edge.
use std::path::PathBuf;
use std::process::ExitCode;

use anyhow::Context as _;
use clap::Args;
use clap::Subcommand;
use weave_host_protocol::ingress::ConfigureConnection;
use weave_host_protocol::ingress::EDGE_FEATURE;
use weave_host_protocol::ingress::ListConnections;

use super::ingress::timestamp;
use crate::ask;
use crate::dispatcher;

#[derive(Args)]
pub struct Edge {
    #[command(subcommand)]
    command: Option<Command>,
    /// Print the Edge status as JSON.
    #[arg(long, global = true)]
    json: bool,
}

#[derive(Subcommand)]
enum Command {
    /// Show the connection, publication state and last known queue counts.
    Status,
    /// Connect to an existing Worker. This never deploys anything or publishes rules.
    Enroll {
        /// The Worker's HTTPS origin, without a path.
        origin: String,
        /// Read the one-time enrollment secret from this file instead of prompting.
        #[arg(long)]
        token_file: Option<PathBuf>,
    },
    /// Disable public routes locally and ask the Edge to discard its queue and revoke the keys.
    Revoke {
        /// Forget the keys immediately if the Worker is gone. Remote routes and data may remain.
        #[arg(long)]
        local_only: bool,
    },
}

pub async fn command(args: Edge) -> anyhow::Result<ExitCode> {
    let request = match args.command.unwrap_or(Command::Status) {
        Command::Enroll { origin, token_file } => {
            let token = match token_file {
                Some(path) => std::fs::read_to_string(path)?
                    .trim_end_matches(['\r', '\n'])
                    .to_owned(),
                None => ask::secret("One-time enrollment secret: ")?
                    .context("No secret supplied.")?
                    .to_string(),
            };
            Some(ConfigureConnection::EnrollEdge { origin, token })
        }
        Command::Revoke { local_only } => {
            if local_only {
                eprintln!(
                    "Local removal only. The Worker may still accept deliveries and hold its encrypted queue."
                );
            }
            Some(ConfigureConnection::RevokeEdge { local_only })
        }
        Command::Status => None,
    };
    let paths = dispatcher::paths()?;
    let client = if request.is_some() {
        dispatcher::connect_here(&paths).await?
    } else {
        dispatcher::connect(&paths).await?
    };
    dispatcher::require(&client, EDGE_FEATURE, "the public Edge")?;
    let result = match request {
        Some(request) => client.send(request).await,
        None => client.send(ListConnections {}).await,
    };
    client.shutdown().await;
    let edge = result?.edge;
    if args.json {
        println!("{}", serde_json::to_string_pretty(&edge)?);
    } else if let Some(e) = edge {
        let stats = e.stats;
        println!("{}  {}", e.origin, e.state);
        println!(
            "{} published  {}",
            e.published,
            if e.synced {
                "confirmed"
            } else {
                "awaiting confirmation"
            }
        );
        if let Some(last) = e.last_sync {
            println!("Last sync {}", timestamp(last));
            println!(
                "{} pending  {} bytes  {} retries",
                stats.pending, stats.bytes, stats.retries
            );
            if let Some(oldest) = stats.oldest {
                println!("Oldest receipt {}", timestamp(oldest));
            }
            println!(
                "{} rejected  {} expired  {} refused for overload",
                stats.rejected, stats.expired, stats.overloaded
            );
        }
    } else {
        println!("No public Edge enrolled.");
    }
    Ok(ExitCode::SUCCESS)
}
