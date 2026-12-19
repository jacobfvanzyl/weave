//! Only a paired person can issue grants and authorize guest plans.
//! A connection secret is never a command argument or a directory payload.
mod commands;

use std::fs::OpenOptions;
use std::io::Read as _;
use std::io::Write as _;
use std::os::unix::fs::OpenOptionsExt as _;
use std::path::Path;
use std::path::PathBuf;
use std::process::ExitCode;
use std::time::SystemTime;
use std::time::UNIX_EPOCH;

use anyhow::Context as _;
use anyhow::bail;
use anyhow::ensure;
use clap::Subcommand;
use sha2::Digest as _;
use sha2::Sha256;
use weave_host::compute::outbound;
use weave_remote::pairing::random_id;
use weave_thread_protocol::v2::ComputeAction as Action;
use weave_thread_protocol::v2::ComputeBilling;
use weave_thread_protocol::v2::ComputeGrant;
use weave_thread_protocol::v2::ComputePermission as Permission;
use weave_thread_protocol::v2::ComputePolicy as Policy;
use weave_thread_protocol::v2::ComputeResult as Reply;
use weave_thread_protocol::v2::TreeAccess;
use zeroize::Zeroizing;

use super::api::compute as send;

pub const LOG: &str = "warn";

#[derive(clap::Args)]
pub struct Args {
    #[command(subcommand)]
    command: Command,
    /// Print the typed receipt. No connection credential is returned.
    #[arg(long, global = true)]
    json: bool,
}

#[derive(Subcommand)]
enum Command {
    #[command(flatten)]
    Execution(commands::Command),
    /// Prepare this Computer for one Dispatcher. Print only the public registration.
    Prepare {
        /// Stable lowercase Computer ID. Revoked IDs cannot be reused.
        id: String,
        /// HTTPS origin of your Weave Dispatcher.
        #[arg(long)]
        url: String,
    },
    /// Authorize a Computer on the paired Dispatcher from its public JSON on stdin.
    Register {
        /// Allow approved commands to run as the Computer's OS account.
        #[arg(long, required = true)]
        allow_local_account: bool,
    },
    /// Inspect a command, or show registered Computer connections without an ID.
    Status { id: Option<String> },
    /// Disconnect this Computer and permanently retire its identity. Running programs can continue locally.
    Unregister {
        id: String,
        /// Public identity from compute status, to prevent removing a different Computer.
        #[arg(long)]
        public_key: String,
    },
    /// Ask a Computer to reconnect without restarting its programs.
    Reconnect { id: String },
    /// Install the outbound Computer service for this user, separate from the Host join.
    Install,
    /// Remove the local outbound service. Keep the key, permanent directories and Host join.
    Disable,
    /// Serve this Computer in the foreground until interrupted.
    Serve,
    /// Manage one grant per authenticated connection. Sessions sharing it share all limits.
    #[command(subcommand)]
    Grants(Box<Grants>),
    /// Review a sign-in code from your browser. Only --trust-all grants access.
    Link {
        /// The short code shown when signing in to Weave.
        code: String,
        /// Trust every session to edit all Projects and run commands as your OS user on all Computers until unlinked.
        #[arg(long)]
        trust_all: bool,
        /// A name you will recognize when unlinking, such as T3 Cloud.
        #[arg(long, requires = "trust_all")]
        name: Option<String>,
    },
    /// List linked clients and scoped grants.
    Links {
        /// Continue before the cursor in the previous page.
        #[arg(long)]
        before: Option<u64>,
    },
    /// Revoke a connection immediately. Commands already started can finish.
    Unlink { id: String },
    /// List proposed commands, immutable targets, prices and approval references.
    Approvals {
        /// Continue before the cursor in the previous page.
        #[arg(long)]
        before: Option<u64>,
    },
    /// Approve the exact proposal and submit it for execution once.
    Approve {
        #[command(flatten)]
        decision: Decision,
        /// Explicitly authorize interactive input for a Terminal that requests control.
        #[arg(long)]
        allow_control: bool,
    },
    /// Permanently reject this proposal.
    Deny(Decision),
}

#[derive(clap::Args)]
struct Decision {
    /// Command ID shown by weave compute approvals.
    id: String,
    /// Exact reference from the same review.
    #[arg(long)]
    approval: String,
}

#[derive(Subcommand)]
enum Grants {
    /// List active and historical grants with reserved usage.
    List {
        /// Continue before the cursor in the previous page.
        #[arg(long)]
        before: Option<u64>,
    },
    /// Show the current scope, version and shared usage.
    Show { id: String },
    /// Create a new connection. Defaults to inspection only for one hour.
    Issue {
        /// A label for the owner, for example T3.
        name: String,
        /// Cloud Project ID, or working for the original Working Tree.
        #[arg(long)]
        project: String,
        /// Computer IDs to allow, separated by commas. Omit for file-only permissions.
        #[arg(long, value_delimiter = ',', required_unless_present = "permission")]
        computer: Vec<String>,
        /// Create a new private credential file here. Keep it outside all Working Trees.
        #[arg(long, required_unless_present = "connect", conflicts_with = "connect")]
        credential_out: Option<PathBuf>,
        /// Link a request ID from your Weave MCP consent page. Use only a sign-in you started.
        #[arg(long, required_unless_present = "credential_out")]
        connect: Option<String>,
        #[command(flatten)]
        scope: Scope,
        /// Permit commands without further review. Terminals always require approval.
        #[arg(long)]
        automatic: bool,
        /// Permit metered charges. Grant reservations cannot cap the provider's invoice.
        #[arg(long)]
        allow_metered: bool,
        /// Trust commands on a shared machine, including its other Project directories.
        #[arg(long)]
        trust_shared: bool,
    },
    /// Reduce limits or replace lists with subsets. Retain usage and withdraw old proposals.
    Narrow {
        id: String,
        /// Refuse a change if the grant was edited since this version.
        #[arg(long)]
        if_version: Option<u64>,
        /// Keep only these Computer IDs. Separate multiple values with commas.
        #[arg(long, value_delimiter = ',')]
        computer: Vec<String>,
        #[command(flatten)]
        scope: Scope,
        /// Require an independent owner decision on every future command.
        #[arg(long)]
        require_approval: bool,
        /// Disallow metered Computers.
        #[arg(long)]
        no_metered: bool,
        /// Disallow shared machines.
        #[arg(long)]
        no_shared: bool,
    },
    /// End access permanently. Already running work can finish and publish.
    Revoke { id: String },
}

#[derive(clap::Args)]
struct Scope {
    /// Comma-separated permissions. Direct file tools require readFiles or editFiles.
    #[arg(long, value_delimiter=',', value_parser=["inspect","logs","run","background","stop","terminal","control","readFiles","editFiles"])]
    permission: Vec<String>,
    /// Working Tree authority. Shells and editFiles require write. readFiles needs at least read.
    #[arg(long, value_parser=["none","read","write"])]
    tree_access: Option<String>,
    /// Seconds from now until access expires. Issue defaults to 3600.
    #[arg(long, value_parser=clap::value_parser!(u64).range(1..))]
    expires_in: Option<u64>,
    /// Concurrent admissions including queued and unpublished work. Issue defaults to 1.
    #[arg(long, value_parser=clap::value_parser!(u64).range(1..=64))]
    max_concurrent: Option<u64>,
    /// Maximum run time per command in seconds. Issue defaults to 300.
    #[arg(long, value_parser=clap::value_parser!(u64).range(1..=3600))]
    max_seconds: Option<u64>,
    /// Total lifetime admissions across this connection. Issue defaults to 1.
    #[arg(long, value_parser=clap::value_parser!(u64).range(1..))]
    max_runs: Option<u64>,
    /// Total reservations in millionths of account currency. Issue defaults to zero.
    #[arg(long)]
    budget_micros: Option<u64>,
}

fn expiry(seconds: u64) -> anyhow::Result<u64> {
    let now = u64::try_from(SystemTime::now().duration_since(UNIX_EPOCH)?.as_millis())?;
    seconds
        .checked_mul(1000)
        .and_then(|ms| now.checked_add(ms))
        .filter(|n| *n <= 8_640_000_000_000_000)
        .context("invalid expiry")
}

impl Scope {
    fn apply(self, mut p: Policy) -> anyhow::Result<Policy> {
        if !self.permission.is_empty() {
            p.permissions = serde_json::from_value(serde_json::to_value(self.permission)?)?;
        }
        if let Some(access) = self.tree_access {
            p.tree_access = serde_json::from_value(access.into())?;
        }
        if let Some(seconds) = self.expires_in {
            p.expires_at = expiry(seconds)?;
        }
        if let Some(n) = self.max_concurrent {
            p.max_concurrent = n;
        }
        if let Some(n) = self.max_seconds {
            p.max_seconds = n;
        }
        if let Some(n) = self.max_runs {
            p.max_runs = n;
        }
        if let Some(n) = self.budget_micros {
            p.budget_micros = n;
        }
        let shell = p.permissions.contains(&Permission::Run);
        ensure!(
            !p.computers.is_empty()
                || (!p.permissions.is_empty()
                    && p.permissions.iter().all(|permission| {
                        matches!(permission, Permission::ReadFiles | Permission::EditFiles)
                    })),
            "specify at least one --computer for command or Computer permissions"
        );
        ensure!(
            !p.permissions.contains(&Permission::ReadFiles) || p.tree_access != TreeAccess::None,
            "readFiles requires --tree-access read or write"
        );
        ensure!(
            !p.permissions.contains(&Permission::EditFiles) || p.tree_access == TreeAccess::Write,
            "editFiles requires --tree-access write"
        );
        let terminal = p.permissions.contains(&Permission::Terminal);
        ensure!(
            !(shell || terminal) || p.tree_access == TreeAccess::Write,
            "run and terminal require --tree-access write"
        );
        ensure!(
            terminal || !p.permissions.contains(&Permission::Control),
            "control requires terminal"
        );
        ensure!(
            shell || !p.permissions.contains(&Permission::Background),
            "background requires run"
        );
        ensure!(shell || !p.automatic, "automatic requires run");
        ensure!(
            p.max_runs <= 9_007_199_254_740_991 && p.budget_micros <= 9_007_199_254_740_991,
            "limit out of range"
        );
        Ok(p)
    }
}

// Write and flush before requesting authority. After a lost response the
// file still corresponds to the accepted connection. Never overwrite it.
fn create_credential(path: &Path) -> anyhow::Result<String> {
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(path)
        .context("choose a new private --credential-out file")?;
    let mut secret = Zeroizing::new(String::from("weave_compute_"));
    secret.push_str(&Zeroizing::new(random_id(32)));
    file.write_all(secret.as_bytes())?;
    file.write_all(b"\n")?;
    file.sync_all()?;
    Ok(format!("{:x}", Sha256::digest(secret.as_bytes())))
}

async fn manage(cmd: Grants) -> anyhow::Result<Reply> {
    let action = match cmd {
        Grants::List { before } => Action::Grants { before },
        Grants::Show { id } => Action::Grant { id },
        Grants::Revoke { id } => Action::Revoke { id },
        Grants::Issue {
            name,
            project,
            computer,
            scope,
            credential_out,
            connect,
            automatic,
            allow_metered,
            trust_shared,
        } => {
            let policy = scope.apply(Policy {
                computers: computer,
                permissions: vec![Permission::Inspect],
                tree_access: TreeAccess::None,
                expires_at: expiry(3600)?,
                max_concurrent: 1,
                max_seconds: 300,
                max_runs: 1,
                budget_micros: 0,
                automatic,
                allow_metered,
                trust_shared,
            })?;
            ensure!(
                !name.trim().is_empty()
                    && name.trim() == name
                    && name.len() <= 80
                    && !name.contains(char::is_control),
                "use a short connection name"
            );
            if let Some(request) = connect {
                return send(Action::Connect {
                    name,
                    project,
                    request,
                    policy,
                })
                .await
                .context("check the MCP request and grant list before retrying");
            }
            let path = credential_out.context("choose --credential-out or --connect")?;
            let fingerprint = create_credential(&path)?;
            return send(Action::Issue {
                name,
                project,
                fingerprint,
                policy,
            })
            .await
            .context(
                "credential file retained. Check weave compute grants list before issuing another grant",
            );
        }
        Grants::Narrow {
            id,
            scope,
            if_version,
            computer,
            require_approval,
            no_metered,
            no_shared,
        } => {
            let Reply::Grant { grant } = send(Action::Grant { id: id.clone() }).await? else {
                bail!("expected a grant")
            };
            ensure!(
                grant.personal != Some(true),
                "unlink this client and issue a scoped grant instead"
            );
            let version = grant.version;
            ensure!(
                if_version.is_none_or(|v| v == version),
                "grant changed since review"
            );
            let mut policy = grant.policy;
            if !computer.is_empty() {
                policy.computers = computer;
            }
            policy.automatic &= !require_approval
                && (scope.permission.is_empty() || scope.permission.iter().any(|p| p == "run"));
            policy.allow_metered &= !no_metered;
            policy.trust_shared &= !no_shared;
            Action::Narrow {
                id,
                version,
                policy: scope.apply(policy)?,
            }
        }
    };
    send(action).await
}

fn time(ms: u64) -> String {
    i64::try_from(ms)
        .ok()
        .and_then(|v| jiff::Timestamp::from_millisecond(v).ok())
        .map_or_else(|| ms.to_string(), |t| t.to_string())
}

fn display_grant(g: &ComputeGrant) {
    let p = &g.policy;
    if g.personal == Some(true) {
        if let Some(until) = g.sign_in_until
            && g.state == weave_thread_protocol::v2::ComputeGrantState::Active
        {
            println!(
                "{}  {:?}  Waiting for sign-in until {}",
                g.id,
                g.name,
                time(until)
            );
        } else {
            println!("{}  {:?}  {:?}  Personal link", g.id, g.name, g.state);
        }
        println!(
            "  All Projects and Computers, including new ones. File edits and commands run without review."
        );
        println!("  Personal Computers use your OS account. Terminal control requires approval.");
        println!(
            "  {} runs, {} active. Provider spending limits apply.",
            g.admitted, g.active
        );
        if g.state == weave_thread_protocol::v2::ComputeGrantState::Active {
            println!("  To withdraw access, run weave compute unlink {}", g.id);
        }
        return;
    }
    println!(
        "{}  {:?}  {:?} v{}  expires {}",
        g.id,
        g.name,
        g.state,
        g.version,
        time(p.expires_at)
    );
    println!(
        "  Project {:?} ({})  Tree {} {:?}  Computers {:?}",
        g.project_name, g.project, g.tree, p.tree_access, p.computers
    );
    println!(
        "  {:?}  {}  {}s per command",
        p.permissions,
        if p.automatic {
            "automatic"
        } else {
            "paired approval"
        },
        p.max_seconds
    );
    println!(
        "  Runs {}/{}  Active {}/{}  Reserved {}/{} micros",
        g.admitted, p.max_runs, g.active, p.max_concurrent, g.reserved_micros, p.budget_micros
    );
    if p.permissions.contains(&Permission::ReadFiles) {
        println!("  Direct reads include earlier published revisions of this Project.");
    }
    if p.permissions.contains(&Permission::EditFiles) {
        println!("  Direct file changes publish without per-save approval.");
    }
    if p.permissions.contains(&Permission::Terminal) {
        println!("  Terminals require separate approval.");
        if p.permissions.contains(&Permission::Control) {
            println!("  Approval allows interactive commands until owner takeover.");
        }
    }
    if p.allow_metered {
        println!(
            "  Metered charges allowed. The reservation limit does not cap the provider invoice."
        );
    }
    if p.trust_shared {
        println!("  Shared machine trusted. Shells may reach other Project directories.");
    }
}
fn next(before: &Option<u64>) {
    if let Some(n) = before {
        println!("Continue with --before {n}");
    }
}
fn display(reply: &Reply) {
    match reply {
        Reply::LinkRequest {
            name,
            callback,
            expires_at,
            ..
        } => {
            println!("Client {name:?} supplied its own name. Browser callback {callback}.");
            println!(
                "Only continue if you started this sign-in. The code expires {}.",
                time(*expires_at)
            );
            println!(
                "Every session can read and edit all current and future Projects and run commands on all Computers until unlinked."
            );
            println!(
                "Commands run as your OS user and may reach files outside the Project. Provider charges apply."
            );
            println!(
                "To confirm, repeat this command with --trust-all. To limit access, use weave compute grants issue."
            );
        }
        Reply::Computers { computers } => {
            if computers.is_empty() {
                println!("No registered Computers.")
            }
            for computer in computers {
                let r = &computer.registration;
                let state = if computer.revoked {
                    "revoked"
                } else if computer.online {
                    "online"
                } else {
                    "offline"
                };
                println!("{}  {}  {} {}  {}", r.id, state, r.os, r.arch, r.origin);
                println!("  Local OS account. Tools {}", r.tools.join(", "));
                if !r.hardware.is_empty() {
                    println!("  Hardware {}", r.hardware.join(", "));
                }
                if let Some(when) = computer.last_connected {
                    println!("  Last connected {}", time(when));
                }
                println!("  --public-key {}", r.public_key);
            }
        }
        Reply::Grant { grant } => display_grant(grant),
        Reply::Grants { grants, before } => {
            if grants.is_empty() {
                println!("No Compute grants.");
            }
            for g in grants {
                display_grant(g);
            }
            next(before);
        }
        Reply::Approvals { approvals, before } => {
            if approvals.is_empty() {
                println!("No commands awaiting approval.");
            }
            for r in approvals {
                println!(
                    "{}  {:?} ({}, v{})  expires {}",
                    r.id,
                    r.name,
                    r.grant,
                    r.version,
                    time(r.expires_at)
                );
                if r.tree == "computer-only" {
                    println!("  Computer only. No files sync to Weave.");
                } else {
                    println!(
                        "  Project {:?} ({})  Tree {} r{}  directory {:?}",
                        r.project_name,
                        r.project,
                        r.tree,
                        r.revision,
                        if r.directory.is_empty() {
                            "."
                        } else {
                            &r.directory
                        }
                    );
                }
                println!(
                    "  {:?}  {:?}  profile {:?}  {}  {}s",
                    r.computer,
                    r.environment,
                    r.profile,
                    if r.background {
                        "background"
                    } else {
                        "command"
                    },
                    r.limit_ms / 1000
                );
                if r.profile == "personal" {
                    println!(
                        "  Runs as the local OS account. Its files and services are accessible."
                    );
                }
                if r.shared {
                    println!("  Shared machine. This command may reach other Project directories.");
                }
                match r.billing {
                    ComputeBilling::Simulated => {
                        println!("  Simulated reservation {} micros", r.cost_micros)
                    }
                    ComputeBilling::Fixed => {
                        println!("  Fixed reservation {} micros", r.cost_micros)
                    }
                    ComputeBilling::Metered => {
                        if let Some(n) = r.monthly_limit_micros {
                            println!(
                                "  Metered. Shared monthly limit USD {}.{:02}. No fixed command price.",
                                n / 1_000_000,
                                n % 1_000_000 / 10_000
                            );
                        } else {
                            println!("  Metered. Reservation {} USD micros.", r.cost_micros);
                        }
                        println!("  Billing can lag. Cold storage is extra.");
                    }
                }
                // Debug escaping keeps embedded control characters visible.
                if let Some(control) = r.terminal_control {
                    println!("  Open persistent Terminal {:?}", r.command);
                    if control {
                        println!(
                            "  This connection can send commands without further approval until you take over. To approve, include --allow-control."
                        );
                    } else {
                        println!("  Only the owner has input.");
                    }
                } else {
                    println!("  Command {:?}", r.command);
                }
                println!("  --approval {}", r.approval);
            }
            next(before);
        }
        Reply::Decision { id, allow } => {
            println!("{} {}", if *allow { "Approved" } else { "Denied" }, id)
        }
    }
}

pub async fn command(args: Args) -> anyhow::Result<ExitCode> {
    let dir =
        || -> anyhow::Result<PathBuf> { Ok(crate::paired::dir()?.with_file_name("computer")) };
    let result = match args.command {
        Command::Prepare { id, url } => {
            let registration = outbound::prepare(&dir()?, id, url)?;
            println!("{}", serde_json::to_string(&registration)?);
            return Ok(ExitCode::SUCCESS);
        }
        Command::Install => {
            let path = dir()?;
            outbound::check(&path)?;
            crate::service::computer(&path, true)?;
            return Ok(ExitCode::SUCCESS);
        }
        Command::Disable => {
            let path = dir()?;
            outbound::idle(&path)?;
            crate::service::computer(&path, false)?;
            return Ok(ExitCode::SUCCESS);
        }
        Command::Serve => {
            outbound::serve(&dir()?).await?;
            return Ok(ExitCode::SUCCESS);
        }
        Command::Status { id: None } => send(Action::Computers {}).await?,
        Command::Status { id: Some(id) } => return commands::status(id, args.json).await,
        Command::Execution(cmd) => return commands::run(cmd, args.json).await,
        Command::Register {
            allow_local_account,
        } => {
            ensure!(allow_local_account, "confirmation required");
            let mut input = Vec::new();
            std::io::stdin().lock().take(8193).read_to_end(&mut input)?;
            ensure!(input.len() <= 8192, "registration too large");
            let registration = serde_json::from_slice(&input)
                .context("pipe the output of weave compute prepare")?;
            send(Action::Register { registration })
                .await
                .context("check the origin, capabilities and registered identities")?
        }
        Command::Unregister { id, public_key } => {
            send(Action::Unregister { id, public_key }).await?
        }
        Command::Reconnect { id } => send(Action::Reconnect { id }).await?,
        Command::Links { before } => send(Action::Grants { before }).await?,
        Command::Unlink { id } => send(Action::Revoke { id }).await?,
        Command::Link {
            code,
            trust_all,
            name,
        } => {
            let preview = send(Action::Lookup { code })
                .await
                .context("check the code, its expiry and weave compute links")?;
            if trust_all {
                let Reply::LinkRequest {
                    request,
                    name: suggested,
                    ..
                } = preview
                else {
                    bail!("expected a pending sign-in");
                };
                let name = name.unwrap_or(suggested).trim().to_owned();
                ensure!(
                    (1..=80).contains(&name.encode_utf16().count()),
                    "choose a short label with --name"
                );
                let result = send(Action::Link { request, name })
                    .await
                    .context("check weave compute links before retrying")?;
                ensure!(
                    matches!(&result, Reply::Grant { grant } if grant.personal == Some(true)),
                    "personal link unconfirmed"
                );
                if !args.json {
                    println!("Return to your browser and choose Connect.");
                }
                result
            } else {
                preview
            }
        }
        Command::Grants(cmd) => manage(*cmd).await?,
        Command::Approvals { before } => send(Action::Approvals { before }).await?,
        Command::Approve {
            decision: Decision { id, approval },
            allow_control,
        } => {
            send(Action::Decide {
                id,
                approval,
                allow: true,
                allow_control: allow_control.then_some(true),
            })
            .await?
        }
        Command::Deny(Decision { id, approval }) => {
            send(Action::Decide {
                id,
                approval,
                allow: false,
                allow_control: None,
            })
            .await?
        }
    };
    if args.json {
        println!("{}", serde_json::to_string(&result)?);
    } else {
        display(&result);
    }
    Ok(ExitCode::SUCCESS)
}

#[cfg(test)]
mod tests {
    use std::os::unix::fs::PermissionsExt as _;

    use super::*;

    #[test]
    fn credential_is_private_and_never_replaced() -> anyhow::Result<()> {
        let dir = tempfile::tempdir()?;
        let path = dir.path().join("access");
        let hash = create_credential(&path)?;
        assert_eq!(path.metadata()?.permissions().mode() & 0o777, 0o600);
        let value = std::fs::read_to_string(&path)?;
        assert!(value.starts_with("weave_compute_"));
        assert_eq!(value.trim().len(), 57);
        assert_eq!(
            format!("{:x}", Sha256::digest(value.trim().as_bytes())),
            hash
        );
        assert!(create_credential(&path).is_err());
        assert_eq!(std::fs::read_to_string(&path)?, value);
        let link = dir.path().join("link");
        std::os::unix::fs::symlink(&path, &link)?;
        assert!(create_credential(&link).is_err());
        Ok(())
    }
}
