//! The cache belongs to the local PandoFS engine. Keep its last verified
//! digest separately under Weave's private checkout lock. A missing proof,
//! policy change or abandoned invocation cannot enable reuse.
use std::os::unix::fs::MetadataExt as _;
use std::path::Path;
use std::path::PathBuf;
use std::process::Command;
use std::process::Stdio;

use anyhow::Context as _;
use anyhow::Result;
use anyhow::bail;
use anyhow::ensure;
use serde::Deserialize;
use serde::Serialize;
use serde_json::Value;
use serde_json::json;

use super::engine;
use super::schedule;
use crate::project::folder::scan;
use crate::project::folder::scan::Local;
use crate::project::hash;
use crate::project::ledger;
use crate::project::progress::LocalReads;

// Probe without a path, credentials or a journal. An older engine remains
// usable for sync. A standalone CLI still has its full publication scanner.
pub(super) fn features(program: &Path) -> Option<Value> {
    let probe = Command::new(program)
        .arg("--features")
        .current_dir("/")
        .env_clear()
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .output()
        .ok()?;
    probe.status.success().then_some(())?;
    serde_json::from_slice(&probe.stdout).ok()
}
fn supported() -> Option<PathBuf> {
    let program = schedule::engine().ok()?;
    (features(&program)?["tracking"] == 1).then_some(program)
}

// Upload-only mode can run without a sync engine. When available, use
// PandoFS itself to project every selected and retained file into a root.
// This process gets neither a path nor an authorization or a network verb.
pub(in crate::project) fn manifest_root(
    entries: impl Iterator<Item = crate::project::folder::Entry>,
) -> Result<Option<String>> {
    let Some(program) = schedule::engine()
        .ok()
        .filter(|p| features(p).is_some_and(|f| f["manifestRoot"] == 1))
    else {
        return Ok(None);
    };
    let result = engine::exchange(
        Command::new(program).arg("--manifest-root-v1"),
        serde_json::to_value(entries.collect::<Vec<_>>())?,
        32 << 20,
        |_| bail!("Unexpected service request during local verification."),
    )?;
    let root = result
        .as_str()
        .filter(|v| ledger::valid(v))
        .context("Invalid local Working Tree root.")?;
    Ok(Some(root.to_owned()))
}

#[derive(Serialize, Deserialize, PartialEq)]
struct Pin {
    scope: String,
    anchor: String,
}

pub(super) struct Proof {
    path: PathBuf,
    scope: String,
    prior: Option<Pin>,
}

impl Proof {
    fn path(mode: &str, binding: &str) -> Result<PathBuf> {
        ensure!(ledger::valid(binding), "Invalid tracking identity.");
        Ok(ledger::directory("worktrees")?.join(format!("{binding}.{mode}-proof")))
    }

    fn forget(path: &Path) -> Result<()> {
        // An untracked pass must not let an older pin enable reuse later.
        // Leave the PandoFS journal and cache themselves alone.
        if path.symlink_metadata().is_ok() {
            ledger::save(path, &Value::Null)?;
        }
        Ok(())
    }

    fn enabled(mode: &str, binding: &str) -> Result<Option<PathBuf>> {
        if std::env::var_os("WEAVE_FULL_SCAN").is_none()
            && let Some(path) = supported()
        {
            return Ok(Some(path));
        }
        Self::forget(&Self::path(mode, binding)?)?;
        Ok(None)
    }

    pub fn worktree(binding: &str, request: &mut Value) -> Result<Option<Self>> {
        if Self::enabled("run", binding)?.is_none() {
            return Ok(None);
        }
        Self::begin("run", binding, request).map(Some)
    }

    fn begin(mode: &str, binding: &str, request: &mut Value) -> Result<Self> {
        let path = Self::path(mode, binding)?;
        let scope = hash(serde_json::to_vec(&(
            mode,
            binding,
            scan::rules()?,
            &request["localPaths"],
        ))?);
        let prior = path
            .symlink_metadata()
            .ok()
            .filter(|m| {
                m.is_file()
                    && m.nlink() == 1
                    && m.len() < 512
                    && m.mode() & 0o077 == 0
                    && m.uid() == rustix::process::geteuid().as_raw()
            })
            .and_then(|_| ledger::read::<Pin>(&path).ok())
            .filter(|pin| pin.scope == scope && ledger::valid(&pin.anchor));
        // A null proof starts from file contents. The engine also checks
        // the mount, journal, file identity and timestamp resolution.
        request["tracking"] = json!(true);
        request["trackingAnchor"] = json!(prior.as_ref().map(|pin| &pin.anchor));
        Ok(Self { path, scope, prior })
    }

    pub fn confirm(self, result: &mut Value) -> Result<LocalReads> {
        let receipt = result["tracking"].take();
        let reads: LocalReads = serde_json::from_value(receipt.clone())?;
        ensure!(
            reads.scans <= 1024
                && reads.hashed_files.saturating_add(reads.reused_files)
                    <= reads.scans * scan::FILES_LIMIT as u64
                && reads.hashed_bytes.saturating_add(reads.reused_bytes)
                    <= reads.scans * scan::TOTAL_LIMIT,
            "Invalid local scan counts."
        );
        if receipt["anchor"].is_null() {
            Self::forget(&self.path)?;
        } else {
            let anchor = receipt["anchor"]
                .as_str()
                .filter(|id| ledger::valid(id))
                .context("Invalid tracking receipt.")?
                .to_owned();
            let pin = Pin {
                scope: self.scope,
                anchor,
            };
            if Some(&pin) != self.prior.as_ref() {
                ledger::save(&self.path, &pin)?;
            }
        }
        Ok(reads)
    }
}

pub(in crate::project) struct Selection(PathBuf);

impl Selection {
    pub fn available(binding: &str) -> Result<Option<Self>> {
        Ok(Proof::enabled("publish", binding)?.map(Self))
    }

    pub fn capture(
        &self,
        root: &Path,
        binding: &str,
        paths: &[String],
        size: u64,
    ) -> Result<(Vec<Local>, LocalReads)> {
        let mut request =
            json!({"kind":"capture","binding":binding,"paths":paths,"filter":scan::rules()?});
        let proof = Proof::begin("publish", binding, &mut request)?;
        let cache = ledger::directory("worktrees")?
            .canonicalize()?
            .join(format!("{binding}.selection"));
        let mut result = engine::exchange(
            Command::new(&self.0).arg("--selection-v1"),
            json!({"root":root,"state":cache,"request":request}),
            160 << 20,
            |_| bail!("Unexpected service request during local scan."),
        )?;
        let files: Vec<Local> = serde_json::from_value(result["inventory"].take())?;
        ensure!(
            result["files"] == paths.len() && files.len() == paths.len() && result["bytes"] == size,
            "Incomplete tracked selection."
        );
        let mut actual = 0;
        for (file, path) in files.iter().zip(paths) {
            let f = &file.entry;
            let parts = if f.size > scan::BLOCK as u64 {
                f.size.div_ceil(scan::BLOCK as u64)
            } else {
                0
            };
            ensure!(
                f.path == *path
                    && ledger::valid(&f.id)
                    && f.size <= scan::FILE_LIMIT
                    && file.parts.len() as u64 == parts
                    && file.parts.iter().all(|id| ledger::valid(id)),
                "Invalid tracked selection."
            );
            actual += f.size;
        }
        ensure!(actual == size, "Checkout changed while scanning.");
        let reads = proof.confirm(&mut result)?;
        Ok((files, reads))
    }
}
