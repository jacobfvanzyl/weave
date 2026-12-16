//! The supervisor owns the lifetime. PandoFS owns scanning, journalling,
//! publication, reconciliation and the native filesystem watcher.
use std::fs::File;
use std::io;
use std::io::Read;
use std::path::Path;
use std::sync::Arc;
use std::sync::atomic::AtomicBool;
use std::sync::atomic::Ordering;
use std::thread;
use std::time::Duration;

use anyhow::Result;
use anyhow::ensure;
use pandofs::format::RevisionId;
use pandofs::replica;
use pandofs::replica::Status;
use pandofs::revisions;
use pandofs::revisions::History;
use pandofs::revisions::Side;
use serde::Deserialize;
use serde_json::Value;
use serde_json::json;
use weave_replica::connect;
use weave_replica::paths;

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "camelCase", deny_unknown_fields)]
enum Action {
    Attach,
    Inspect,
    Wait {
        revision: RevisionId,
        timeout_ms: u64,
    },
    Sync,
    Detach,
    Review {
        revision: RevisionId,
    },
    Resolve {
        revision: RevisionId,
        take: Side,
    },
}

// Disclose a relative path only to this machine's private supervisor.
// Other errors can contain credentials or full paths and stay opaque.
fn report(s: &Status, failure: Option<&anyhow::Error>) -> Value {
    let blocked = failure.and_then(|e| e.downcast_ref::<replica::LocalPathConflict>());
    json!({
        "replica":s.replica, "base":s.base, "published":s.published, "applied":s.applied,
        "dirty":s.dirty, "pending":s.pending.len(), "conflict":s.conflict,
        "detached":s.detached, "transferred":s.transferred, "failed":failure.is_some(),"blocked":blocked
    })
}

fn observed(state: &Path, result: Result<Status>) -> Result<(Status, Option<anyhow::Error>)> {
    match result {
        Ok(status) => Ok((status, None)),
        Err(error) => Ok((replica::status(state)?, Some(error))),
    }
}

fn follow(state: &Path, repository: &str, replica: &str) -> Result<()> {
    // EOF also covers supervisor death. Stop at a scan boundary, even when
    // the upstream head stays unchanged and watch would skip its callback.
    let stopping = Arc::new(AtomicBool::new(false));
    let stop = stopping.clone();
    thread::spawn(move || {
        let _ = io::stdin().read(&mut [0]);
        stop.store(true, Ordering::Release);
    });
    replica::watch(
        state,
        || {
            // A disconnected pass captures unsent changes locally.
            ensure!(!stopping.load(Ordering::Acquire), "stopping");
            connect(repository)
        },
        Duration::from_secs(1),
        |_, result| {
            if stopping.load(Ordering::Acquire) {
                return false;
            }
            let Ok((s, failure)) = observed(state, result) else {
                return false;
            };
            if s.replica != replica || s.writer.is_some() || s.detached {
                return false;
            }
            println!("{}", report(&s, failure.as_ref()));
            true
        },
    )
}

pub fn run(args: &[String]) -> Result<()> {
    let state = Path::new(&args[1]);
    let repository = &args[2];
    let tree = &args[3];
    let identity = &args[4];
    let directory = &args[5];
    pandofs::format::component(directory)?;
    let action = match args.get(6) {
        Some(flag) if flag == "--follow" => None,
        Some(_) => anyhow::bail!("invalid worker mode"),
        None => Some(serde_json::from_reader(io::stdin().lock())?),
    };
    let open = || connect(repository);
    if matches!(action, Some(Action::Attach)) {
        ensure!(identity.is_empty(), "existing binding");
        let s = paths::attach(state, directory, tree, &*open()?)?;
        println!("{}", report(&s, None));
        return Ok(());
    }

    // Serialize mutating workers, including the tail of an orphaned watch.
    // PandoFS separately locks each access to the actual journal.
    let guard = File::open(state)?;
    if !matches!(action, Some(Action::Inspect | Action::Wait { .. })) {
        guard.try_lock()?;
    }
    paths::require_policy(state)?;
    let s = if let Some(Action::Wait {
        revision,
        timeout_ms,
    }) = action
    {
        ensure!(timeout_ms <= 60_000, "invalid wait");
        let applied = replica::wait(state, revision, Duration::from_millis(timeout_ms))?;
        ensure!(
            !applied.detached
                && !applied.conflict
                && !applied.dirty
                && applied.pending.is_empty()
                && applied.base == revision,
            "checkout has other work"
        );
        applied
    } else {
        replica::status(state)?
    };
    ensure!(
        s.replica == *identity && s.tree == *tree && s.directory == state.with_file_name(directory),
        "wrong permanent attachment"
    );
    ensure!(
        !s.pinned && s.expires.is_none() && s.writer.is_none(),
        "not an ordinary permanent attachment"
    );
    if matches!(action, Some(Action::Inspect | Action::Wait { .. })) {
        println!("{}", report(&s, None));
        return Ok(());
    }
    ensure!(!s.detached, "detached replica");
    let Some(action) = action else {
        return follow(state, repository, identity);
    };
    let response = match action {
        Action::Attach | Action::Inspect | Action::Wait { .. } => unreachable!(),
        Action::Sync | Action::Detach => {
            let pass = replica::reconnect(state, connect(repository));
            let (mut synced, failure) = observed(state, pass)?;
            if matches!(action, Action::Detach) && failure.is_none() && !synced.conflict {
                replica::detach_verified(state, &*open()?, identity, synced.applied)?;
                synced.detached = true;
            }
            report(&synced, failure.as_ref())
        }
        Action::Review { revision } => {
            let store = open()?;
            let history = History::load(&*store, None)?;
            ensure!(
                history.heads().get(tree) == Some(&revision),
                "stale conflict"
            );
            serde_json::to_value(revisions::conflict(&*store, &history, revision)?)?
        }
        Action::Resolve { revision, take } => {
            let receipt = revisions::resolve(&*open()?, tree, revision, take, None)?;
            json!({"revision":receipt.revisions[tree]})
        }
    };
    println!("{response}");
    Ok(())
}
