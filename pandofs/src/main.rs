//! Trusted development adapter. Never run inside the workload.
//! Weave persists the writer and checkpoint records before the next call.
mod permanent;
mod release;

use std::env;
use std::fs::File;
use std::io;
use std::os::unix::fs::MetadataExt;
use std::path::Path;
use std::time::Duration;

use anyhow::Context;
use anyhow::Result;
use anyhow::ensure;
use pandofs::format::RevisionId;
use pandofs::replica;
use pandofs::replica::Pending;
use pandofs::replica::Writer;
use release::Release;
use serde::Deserialize;
use serde_json::Value;
use serde_json::json;
use weave_replica::connect;
use weave_replica::paths;

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "camelCase", deny_unknown_fields)]
enum Action {
    Attach,
    Ready {
        approved: RevisionId,
    },
    Reserve {
        approved: RevisionId,
    },
    Capture {
        writer: Writer,
        final_capture: bool,
    },
    Publish {
        writer: Writer,
        pending: Option<Pending>,
        final_capture: bool,
    },
    Detach {
        revision: RevisionId,
    },
}

fn run(
    state: &Path,
    repository: &str,
    tree: &str,
    identity: &str,
    action: Action,
) -> Result<Value> {
    let open = || connect(repository);
    if matches!(action, Action::Attach) {
        ensure!(identity.is_empty(), "existing binding");
        let s = paths::attach(state, "work", tree, &*open()?)?;
        return Ok(json!({"replica":s.replica, "directory":s.directory}));
    }
    // Serialize each journal transition with its Weave release receipt.
    // PandoFS holds its own journal lock within these operations.
    let guard = File::open(state)?;
    guard.try_lock()?;
    paths::require_policy(state)?;
    let s = replica::status(state)?;
    ensure!(s.replica == identity && s.tree == tree, "wrong replica");
    ensure!(
        !s.pinned && s.expires.is_none(),
        "expected permanent writable replica"
    );
    match action {
        Action::Attach => unreachable!(),
        Action::Ready { approved } | Action::Reserve { approved } => {
            ensure!(
                !s.detached && s.writer.is_none(),
                "inactive or reserved replica"
            );
            let status = replica::sync(state, &*open()?)?;
            if status.conflict
                || status.dirty
                || !status.pending.is_empty()
                || status.applied != approved
                || status.published != approved
                || status.base != approved
            {
                return Ok(json!({"stale":true}));
            }
            replica::wait(state, approved, Duration::ZERO)?;
            if matches!(action, Action::Ready { .. }) {
                return Ok(json!({"ready":true}));
            }
            let meta = status.directory.symlink_metadata()?;
            ensure!(meta.is_dir(), "invalid work root");
            let writer = replica::acquire_writer(state, identity, approved)?;
            Ok(
                json!({"writer":writer, "root":{"device":meta.dev().to_string(), "inode":meta.ino().to_string()}}),
            )
        }
        Action::Capture {
            writer,
            final_capture,
        } => {
            ensure!(writer.replica == identity && !s.detached, "wrong writer");
            let pending = if final_capture {
                Release::capture(state, writer, &s)?.pending
            } else {
                writer.checkpoint(state)?.pending.pop_back()
            };
            Ok(json!({"pending":pending}))
        }
        Action::Publish {
            writer,
            pending,
            final_capture,
        } => {
            ensure!(
                writer.replica == identity && !s.detached,
                "invalid attachment"
            );
            let mut release = if final_capture {
                let record = Release::load(state, &writer)?;
                record.check(&s, pending.as_ref())?;
                if let Some(revision) = record.published {
                    return Ok(json!({"revision":revision}));
                }
                Some(record)
            } else {
                None
            };
            let store = open()?;
            let status = if final_capture {
                replica::sync(state, &*store)?
            } else {
                writer.publish(state, &*store)?
            };
            if status.conflict || !status.pending.is_empty() {
                return Ok(json!({"conflict":true}));
            }
            if let Some(pending) = pending {
                replica::publication(&*store, tree, identity, &pending, None)?
                    .context("unverified publication")?;
            }
            if let Some(record) = &mut release {
                ensure!(
                    !status.dirty
                        && status.base == status.published
                        && status.applied == status.published,
                    "unverified checkout"
                );
                record.confirm(state, status.base)?;
            }
            Ok(json!({"revision":status.base}))
        }
        Action::Detach { revision } => {
            // An ordinary detach has no publication evidence. Only a
            // successful detach_verified reply authorizes disposal.
            ensure!(!s.detached, "detachment proof missing");
            replica::detach_verified(state, &*open()?, identity, revision)?;
            Ok(json!({"detached":true}))
        }
    }
}

fn main() -> Result<()> {
    let args: Vec<_> = env::args().skip(1).collect();
    ensure!(
        (5..=7).contains(&args.len()) && args[0] == "--unencrypted-dev",
        "development fixtures only"
    );
    if args.len() > 5 {
        return permanent::run(&args);
    }
    let action = serde_json::from_reader(io::stdin().lock())?;
    let response = run(Path::new(&args[1]), &args[2], &args[3], &args[4], action)?;
    println!("{response}");
    Ok(())
}
