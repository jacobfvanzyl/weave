//! An editor may still hold an older, displaced file. Copy the exact
//! reported version into a new private sibling, flush and check it before
//! the engine acknowledges that version. Never consume the held file.
use std::fs::File;
use std::fs::Permissions;
use std::io::Read as _;
use std::io::Seek as _;
use std::os::unix::fs::PermissionsExt as _;
use std::path::Path;
use std::path::PathBuf;

use anyhow::Context as _;
use anyhow::Result;
use anyhow::ensure;
use serde_json::Value;
use serde_json::json;
use sha2::Digest as _;
use sha2::Sha256;

use super::super::Project;
use super::super::folder::Entry;
use super::super::folder::scan;
use super::super::ledger;
use super::engine;
use super::registry::Pair;
use super::selection::Review;

fn verify(file: &mut File, entry: &Entry) -> Result<()> {
    file.rewind()?;
    let mut digest = Sha256::new();
    let size = std::io::copy(&mut file.take(entry.size + 1), &mut digest)?;
    ensure!(
        size == entry.size && format!("{:x}", digest.finalize()) == entry.id,
        "Rescued bytes changed. Check the retained versions."
    );
    Ok(())
}

fn copy(state: &Path, entry: &Entry) -> Result<PathBuf> {
    let mut source = scan::reopen(state, entry)?;
    let parent = state.parent().context("Missing attachment parent.")?;
    let dir = tempfile::Builder::new()
        .prefix(".weave-rescue-")
        .permissions(Permissions::from_mode(0o700))
        .tempdir_in(parent)?
        .keep();
    let path = dir.join("saved-file");
    let mut file = File::options()
        .read(true)
        .write(true)
        .create_new(true)
        .open(&path)?;
    file.set_permissions(Permissions::from_mode(if entry.executable {
        0o700
    } else {
        0o600
    }))?;
    let copied = std::io::copy(&mut (&mut source).take(entry.size + 1), &mut file)?;
    ensure!(
        copied == entry.size,
        "The retained file changed. Stop its writer and retry."
    );
    file.sync_all()?;
    File::open(&dir)?.sync_all()?;
    File::open(parent)?.sync_all()?;
    verify(&mut file, entry)?;
    Ok(path)
}

pub(super) fn preserve(
    project: &Project,
    pair: &mut Pair,
    review: &Review,
    version: &str,
) -> Result<Value> {
    ensure!(
        ledger::valid(version),
        "Choose the saved version shown in sync status."
    );
    let snapshot = engine::run(project, &pair.attachment, review, json!({"kind":"status"}))?;
    let held = snapshot["blocked"]
        .as_array()
        .and_then(|a| a.iter().find(|v| v["id"] == version))
        .context("That retained save changed. Review the latest version.")?;
    let slot = held["slot"].as_str().context("Missing retained file.")?;
    ensure!(
        slot.strip_prefix(".pfs-")
            .is_some_and(|s| s.len() == 32 && s.bytes().all(|b| b.is_ascii_hexdigit())),
        "Invalid retained file."
    );
    let mut current = held["current"].clone();
    current["path"] = json!(slot);
    let entry: Entry = serde_json::from_value(current)?;
    ensure!(
        entry.size <= scan::FILE_LIMIT && ledger::valid(&entry.id),
        "Invalid retained version."
    );
    pair.rescued = Some(copy(&review.state, &entry)?);
    pair.save()?;
    engine::run(
        project,
        &pair.attachment,
        review,
        json!({"kind":"preserve","slot":slot,"id":version}),
    )
}
