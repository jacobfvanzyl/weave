//! The trusted owner chooses a projection for every writable replica.
//! Only directories present in the reviewed import can override a
//! directory-name rule. Later uploads cannot expand the exception list.
use std::path::Path;

use anyhow::Context;
use anyhow::Result;
use anyhow::ensure;
use pandofs::replica;
use pandofs::replica::LocalPaths;
use pandofs::replica::Repository;
use pandofs::replica::Status;
use pandofs::revisions::History;

fn rules() -> Result<LocalPaths> {
    Ok(serde_json::from_str(include_str!("../paths.json"))?)
}

pub fn policy(store: &Repository, tree: &str) -> Result<LocalPaths> {
    let history = History::load(store, None)?;
    let initial = history
        .history(tree)?
        .last()
        .context("missing import")?
        .change
        .root;
    rules()?.with_shared_directories_from(store, initial)
}

pub fn attach(state: &Path, directory: &str, tree: &str, store: &Repository) -> Result<Status> {
    let policy = policy(store, tree)?;
    replica::attach_with_policy(state, directory, tree, store, None, None, policy)
}

// Work offline without fetching the tree again. The journal belongs to a
// specific replica and retains its reviewed directory exceptions. Never let
// an old unfiltered attachment publish using the current supervisor.
pub fn require_policy(state: &Path) -> Result<()> {
    let mut saved = replica::local_paths(state)?.context("unfiltered attachment")?;
    saved.shared_directories.clear();
    ensure!(saved == rules()?, "unexpected local path policy");
    Ok(())
}
