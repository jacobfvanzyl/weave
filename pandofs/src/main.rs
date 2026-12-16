//! Trusted development adapter. Never run inside the workload.
//! Weave persists the writer and checkpoint records before the next call.
mod permanent;

use std::env;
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
use pandofs::store::Local;
use serde::Deserialize;
use serde_json::Value;
use serde_json::json;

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
    repository: &Path,
    tree: &str,
    identity: &str,
    action: Action,
) -> Result<Value> {
    let open = || Local::open_unencrypted(repository);
    if matches!(action, Action::Attach) {
        ensure!(identity.is_empty(), "existing binding");
        let s = replica::attach(state, "work", tree, &open()?, None, None)?;
        return Ok(json!({"replica":s.replica, "directory":s.directory}));
    }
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
            let status = replica::sync(state, &open()?)?;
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
            // A lost release response is recoverable before any sync. The
            // supervisor serializes all access, including ordinary watch.
            let captured = if final_capture && s.writer.is_none() {
                s
            } else if final_capture {
                writer.release(state)?
            } else {
                writer.checkpoint(state)?
            };
            Ok(json!({"pending":captured.pending.back()}))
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
            let store = open()?;
            let status = if final_capture {
                ensure!(s.writer.is_none(), "writer remains");
                replica::sync(state, &store)?
            } else {
                writer.publish(state, &store)?
            };
            if status.conflict || !status.pending.is_empty() {
                return Ok(json!({"conflict":true}));
            }
            if let Some(pending) = pending {
                replica::publication(&store, tree, identity, &pending, None)?
                    .context("unverified publication")?;
            }
            if final_capture {
                ensure!(
                    !status.dirty
                        && status.base == status.published
                        && status.applied == status.published,
                    "unverified checkout"
                );
            }
            Ok(json!({"revision":status.base}))
        }
        Action::Detach { revision } => {
            // An ordinary detach has no publication evidence. Only a
            // successful detach_verified reply authorizes disposal.
            ensure!(!s.detached, "detachment proof missing");
            replica::detach_verified(state, &open()?, identity, revision)?;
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
    let response = run(
        Path::new(&args[1]),
        Path::new(&args[2]),
        &args[3],
        &args[4],
        action,
    )?;
    println!("{response}");
    Ok(())
}
