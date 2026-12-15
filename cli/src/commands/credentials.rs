//! `weave credentials`: the person's credentials, which the Dispatcher keeps encrypted and
//! reads only while it is unlocked (ADR 0036, WVE-239).
//! A value is typed without showing, piped in, or read from a file, never given
//! as an argument, and nothing here prints one back.

use std::path::PathBuf;
use std::process::ExitCode;

use anyhow::Context as _;
use anyhow::bail;
use clap::Args;
use clap::Subcommand;
use clap::ValueEnum;
use weave_dispatcher::credentials::SHORTEST_PASSPHRASE;
use weave_host_protocol::dispatcher::CREDENTIALS_FEATURE;
use weave_host_protocol::dispatcher::ConfigurePushRequest;
use weave_host_protocol::dispatcher::Credential;
use weave_host_protocol::dispatcher::CredentialKind;
use weave_host_protocol::dispatcher::CredentialsState;
use weave_host_protocol::dispatcher::CredentialsStatus;
use weave_host_protocol::dispatcher::CredentialsStatusRequest;
use weave_host_protocol::dispatcher::ListCredentialsRequest;
use weave_host_protocol::dispatcher::LockCredentialsRequest;
use weave_host_protocol::dispatcher::PUSH_FEATURE;
use weave_host_protocol::dispatcher::PushKey;
use weave_host_protocol::dispatcher::RemoveCredentialRequest;
use weave_host_protocol::dispatcher::SetCredentialRequest;
use weave_host_protocol::dispatcher::UnlockCredentialsRequest;
use zeroize::Zeroizing;

use crate::ask;
use crate::clock::ago;
use crate::clock::now_ms;
use crate::dispatcher;
use crate::dispatcher::connect;
use crate::dispatcher::require;

pub const LOG: &str = "warn";

#[derive(Args)]
pub struct CredentialsArgs {
    #[command(subcommand)]
    command: Option<CredentialsCommand>,
}

#[derive(Subcommand)]
enum CredentialsCommand {
    /// The credentials the Dispatcher keeps, without their values, and whether it can read
    /// them (the default).
    List(ListArgs),
    /// Unlock the credential store, setting its passphrase the first time.
    Unlock {
        /// Keep the key in memory across systemd restarts on this computer.
        /// Locking, stopping the service or rebooting clears it.
        #[arg(long)]
        remember_until_reboot: bool,
    },
    /// Forget the key, including any copy kept across service restarts.
    Lock,
    /// Keep a credential, in place of one of that name. Its value is typed without showing,
    /// piped in, or read from a file.
    Set(SetArgs),
    /// Install a Dispatcher-only APNs signing key on this computer.
    Apns {
        /// Apple Developer team ID that owns the app.
        #[arg(long)]
        team_id: String,
        /// Apple key ID for this .p8 file.
        #[arg(long)]
        key_id: String,
        /// Apple's .p8 file. Its contents never appear on the command line.
        #[arg(long)]
        file: PathBuf,
    },
    /// Disable push delivery and forget the APNs signing key on this computer.
    RemoveApns,
    /// Forget a credential.
    Remove(RemoveArgs),
}

#[derive(Args, Default)]
struct ListArgs {
    /// Print them as JSON.
    #[arg(long)]
    json: bool,
}

#[derive(Clone, Copy, ValueEnum)]
enum Kind {
    /// A value that doesn't change until you replace it, such as a git token.
    Token,
}

#[derive(Args)]
struct SetArgs {
    /// What the credential is called.
    name: String,
    #[arg(long, value_enum, default_value = "token")]
    kind: Kind,
    /// Read the token from this file.
    #[arg(long)]
    file: Option<PathBuf>,
}

#[derive(Args)]
struct RemoveArgs {
    name: String,
}

pub async fn command(args: CredentialsArgs) -> anyhow::Result<ExitCode> {
    let paths = dispatcher::paths()?;
    let dispatcher = if matches!(
        &args.command,
        Some(
            CredentialsCommand::Apns { .. }
                | CredentialsCommand::RemoveApns
                | CredentialsCommand::Unlock {
                    remember_until_reboot: true
                }
        )
    ) {
        dispatcher::connect_here(&paths).await?
    } else {
        connect(&paths).await?
    };
    let done = async {
        require(&dispatcher, CREDENTIALS_FEATURE, "credentials")?;
        match args
            .command
            .unwrap_or_else(|| CredentialsCommand::List(ListArgs::default()))
        {
            CredentialsCommand::List(ListArgs { json }) => {
                let status = dispatcher.send(CredentialsStatusRequest {}).await;
                let status = status.map_err(said)?;
                let listed = dispatcher.send(ListCredentialsRequest {}).await;
                let credentials = listed.map_err(said)?.credentials;
                if json {
                    println!(
                        "{}",
                        serde_json::to_string_pretty(&serde_json::json!({
                            "state": status.state,
                            "rememberedUntilReboot": status.remembered_until_reboot,
                            "credentials": credentials,
                        }))?
                    );
                } else {
                    print!("{}", describe(&status, &credentials, now_ms()));
                }
            }
            CredentialsCommand::Unlock { remember_until_reboot } => {
                let status = dispatcher.send(CredentialsStatusRequest {}).await.map_err(said)?;
                if remember_until_reboot && status.remembered_until_reboot.is_none() {
                    bail!("Remembering a key needs an updated local systemd Dispatcher with file descriptor storage. Run `weave dispatcher install` on Linux to update its unit.");
                }
                let create = match status.state {
                    CredentialsState::Unlocked if remember_until_reboot && status.remembered_until_reboot != Some(true) => false,
                    CredentialsState::Unlocked => {
                        println!("The credentials are unlocked already.");
                        return Ok(());
                    }
                    CredentialsState::Unset => true,
                    CredentialsState::Locked => false,
                };
                let Some(passphrase) = passphrase(create)? else {
                    bail!("no passphrase given");
                };
                let unlocked = dispatcher
                    .send(UnlockCredentialsRequest {
                        passphrase: passphrase.to_string(),
                        create,
                        remember_until_reboot,
                    })
                    .await;
                let status = unlocked.map_err(said)?;
                if remember_until_reboot && status.remembered_until_reboot != Some(true) {
                    bail!("The Dispatcher did not retain a key for restarts. Check `weave credentials list`.");
                }
                let until = if status.remembered_until_reboot == Some(true) {
                    "across service restarts until lock, a full stop or reboot"
                } else {
                    "until it stops or `weave credentials lock`"
                };
                println!(
                    "{} The Dispatcher reads its {} {until}.",
                    if create {
                        "The passphrase is set."
                    } else {
                        "Unlocked."
                    },
                    counted(status.count)
                );
            }
            CredentialsCommand::Lock => {
                let locked = dispatcher.send(LockCredentialsRequest {}).await;
                locked.map_err(said)?;
                println!("Locked: the Dispatcher reads no credential until it's unlocked.");
            }
            CredentialsCommand::Apns {
                team_id,
                key_id,
                file,
            } => {
                require(&dispatcher, PUSH_FEATURE, "push")?;
                let private_key =
                    std::fs::read_to_string(file).context("reading the APNs signing key")?;
                dispatcher
                    .send(ConfigurePushRequest {
                        key: Some(PushKey {
                            team_id,
                            key_id,
                            private_key,
                        }),
                    })
                    .await
                    .map_err(said)?;
                println!("APNs signing key stored on this Dispatcher.");
            }
            CredentialsCommand::RemoveApns => {
                require(&dispatcher, PUSH_FEATURE, "push")?;
                dispatcher
                    .send(ConfigurePushRequest { key: None })
                    .await
                    .map_err(said)?;
                println!("APNs signing key removed.");
            }
            CredentialsCommand::Set(SetArgs {
                name,
                kind,
                file,
            }) => {
                let value = match file {
                    Some(file) => Zeroizing::new(
                        std::fs::read_to_string(&file)
                            .with_context(|| format!("reading {}", file.display()))?,
                    ),
                    None => match ask::secret(&format!("Value for {name}: "))? {
                        Some(value) => value,
                        None => bail!("no value given"),
                    },
                };
                if value.is_empty() {
                    bail!("no value given");
                }
                let kept = dispatcher
                    .send(SetCredentialRequest {
                        name,
                        kind: match kind {
                            Kind::Token => CredentialKind::Token,

                        },
                        value: value.to_string(),
                        agent: None,
                    })
                    .await;
                let credential = kept.map_err(said)?.credential;
                let suffix = match credential.kind {
                    CredentialKind::Token => format!(
                        " Attach it to a git Project with `weave projects update <project> \
                         --git-credential {}`.",
                        credential.name
                    ),
                    CredentialKind::SignIn => " Your Hosts are given it now.".to_owned(),
                };
                println!(
                    "Kept {}, {}{}.{suffix}",
                    credential.name,
                    kind_of(&credential),
                    expiry_clause(&credential, now_ms()),
                );
            }
            CredentialsCommand::Remove(RemoveArgs { name }) => {
                let removed = dispatcher
                    .send(RemoveCredentialRequest { name: name.clone() })
                    .await;
                removed.map_err(said)?;
                println!("Removed {name}.");
            }
        }
        Ok(())
    }
    .await;
    dispatcher.shutdown().await;
    done.map(|()| ExitCode::SUCCESS)
}

fn said(error: agent_client_protocol::Error) -> anyhow::Error {
    anyhow::anyhow!("{}", error.message)
}

/// The passphrase, typed without showing; a new one twice.
fn passphrase(create: bool) -> anyhow::Result<Option<Zeroizing<String>>> {
    if !create {
        return ask::secret("Passphrase: ");
    }
    if ask::can() {
        eprintln!(
            "The Dispatcher keeps no credentials yet. Choose a passphrase of at least \
             {SHORTEST_PASSPHRASE} characters. It is asked for each time the Dispatcher starts, \
             and nothing can recover it."
        );
    }
    let Some(first) = ask::secret("New passphrase: ")? else {
        return Ok(None);
    };
    // Piped in, it is given once.
    if ask::can() {
        let Some(again) = ask::secret("Again: ")? else {
            return Ok(None);
        };
        if *first != *again {
            bail!("the two didn't match");
        }
    }
    Ok(Some(first))
}

fn kind_word(kind: CredentialKind) -> &'static str {
    match kind {
        CredentialKind::Token => "a token",
        CredentialKind::SignIn => "a sign-in",
    }
}

/// A credential's kind, and the agent a sign-in is for.
fn kind_of(credential: &Credential) -> String {
    match &credential.agent {
        Some(agent) => format!("{} for {agent}", kind_word(credential.kind)),
        None => kind_word(credential.kind).to_owned(),
    }
}

fn expiry_clause(credential: &Credential, now_ms: u64) -> String {
    let Some(expires_at) = credential.expires_at else {
        return String::new();
    };
    if expires_at > now_ms {
        format!(", expires in {}", ago(expires_at, now_ms))
    } else {
        format!(", expired {} ago", ago(now_ms, expires_at))
    }
}

fn counted(count: u32) -> String {
    match count {
        1 => "1 credential".to_owned(),
        count => format!("{count} credentials"),
    }
}

fn describe(status: &CredentialsStatus, credentials: &[Credential], now_ms: u64) -> String {
    let mut said = match status.state {
        CredentialsState::Unset => {
            "The Dispatcher keeps no credentials yet; `weave credentials unlock` sets the \
             passphrase they're encrypted under.\n"
                .to_owned()
        }
        CredentialsState::Locked => {
            "Locked: `weave credentials unlock` lets the Dispatcher read them.\n".to_owned()
        }
        CredentialsState::Unlocked if status.remembered_until_reboot == Some(true) => {
            "Unlocked across service restarts until lock, a full stop or reboot.\n".to_owned()
        }
        CredentialsState::Unlocked => "Unlocked.\n".to_owned(),
    };
    if credentials.is_empty() && status.state != CredentialsState::Unset {
        said.push_str("Use `weave credentials set <name>` to store a token.\n");
    }
    let width = credentials
        .iter()
        .map(|credential| credential.name.chars().count())
        .max()
        .unwrap_or(0);
    for credential in credentials {
        let error = credential
            .renewal_error
            .as_deref()
            .map(|why| format!(", renewal failed: {why}"))
            .unwrap_or_default();
        said.push_str(&format!(
            "{:width$}  {}, set {} ago{}{error}\n",
            credential.name,
            kind_of(credential),
            ago(now_ms, credential.updated_at),
            expiry_clause(credential, now_ms),
        ));
    }
    said
}

#[cfg(test)]
mod tests {
    use pretty_assertions::assert_eq;

    use super::*;

    #[test]
    fn credentials_are_listed_with_whether_they_can_be_read() {
        let status = |state, count| CredentialsStatus {
            state,
            count,
            remembered_until_reboot: None,
        };
        assert_eq!(
            describe(&status(CredentialsState::Unset, 0), &[], 0),
            "The Dispatcher keeps no credentials yet; `weave credentials unlock` sets the \
             passphrase they're encrypted under.\n"
        );
        assert_eq!(
            describe(&status(CredentialsState::Unlocked, 0), &[], 0),
            "Unlocked.\nUse `weave credentials set <name>` to store a token.\n"
        );
        let credentials = [
            Credential {
                name: "claude".to_owned(),
                kind: CredentialKind::SignIn,
                agent: Some("claude".to_owned()),
                expires_at: Some(7 * 3_600_000),
                renewal_error: None,
                created_at: 0,
                updated_at: 0,
            },
            Credential {
                name: "codex".to_owned(),
                kind: CredentialKind::SignIn,
                agent: Some("codex".to_owned()),
                expires_at: Some(1_000),
                renewal_error: Some("token revoked".to_owned()),
                created_at: 0,
                updated_at: 0,
            },
            Credential {
                name: "git".to_owned(),
                kind: CredentialKind::Token,
                agent: None,
                expires_at: None,
                renewal_error: None,
                created_at: 0,
                updated_at: 0,
            },
        ];
        let listed = describe(&status(CredentialsState::Locked, 3), &credentials, 61_000);
        assert!(
            listed.starts_with("Locked: `weave credentials unlock`"),
            "{listed}"
        );
        assert!(
            listed.contains("claude  a sign-in for claude, set 1m ago, expires in 6h"),
            "{listed}"
        );
        assert!(
            listed.contains(
                "codex   a sign-in for codex, set 1m ago, expired 1m ago, renewal failed: token \
                 revoked"
            ),
            "{listed}"
        );
        assert!(listed.contains("git     a token, set 1m ago\n"), "{listed}");
    }
}
