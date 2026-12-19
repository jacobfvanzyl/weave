//! Local registrations are separate from the replica journal. Neither a
//! stale approval nor a new login can take over another pair of directories.
use std::fs;
use std::path::Path;
use std::path::PathBuf;

use anyhow::Context as _;
use anyhow::Result;
use anyhow::bail;
use anyhow::ensure;
use serde::Deserialize;
use serde::Serialize;
use serde_json::Value;
use serde_json::json;

use super::super::Project;
use super::super::ledger;
use super::selection::Review;
use crate::paired::now_ms;

pub(super) fn dir() -> Result<PathBuf> {
    ledger::directory("project-sync")
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Pair {
    pub attachment: String,
    pub project: String,
    scope: String,
    pub folder: PathBuf,
    state_folder: PathBuf,
    pub automatic: bool,
    pub paused: bool,
    pub detached: bool,
    pub initialized: bool,
    pub snapshot: Value,
    pub observed_at: Option<u64>,
    pub last_sync: Option<u64>,
    pub retry_at: Option<u64>,
    pub error: Option<String>,
    failures: u32,
    pub rescued: Option<PathBuf>,
    created: u64,
}

impl Pair {
    pub fn new(project: &Project, id: &str, review: &Review) -> Self {
        Self {
            attachment: id.to_owned(),
            project: project.id().to_owned(),
            scope: project.binding().to_owned(),
            folder: review.root.clone(),
            state_folder: review.state.clone(),
            automatic: review.automatic,
            paused: false,
            detached: false,
            initialized: false,
            snapshot: Value::Null,
            observed_at: None,
            last_sync: None,
            retry_at: None,
            error: None,
            failures: 0,
            rescued: None,
            created: now_ms(),
        }
    }
    pub fn save(&self) -> Result<()> {
        ledger::save(&dir()?.join(format!("{}.pair", self.attachment)), self)
    }
    pub fn load(project: &Project, id: &str) -> Result<Self> {
        ensure!(ledger::valid(id), "Choose an attachment from sync status.");
        let path = dir()?.join(format!("{id}.pair"));
        let mut pair: Self =
            ledger::read(&path).context("Unknown attachment. Check sync status.")?;
        ensure!(
            pair.attachment == id
                && pair.scope == project.binding()
                && pair.project == project.id(),
            "The attachment belongs to another device or Project."
        );
        if stopping(id)? {
            pair.paused = true;
        }
        Ok(pair)
    }

    pub fn matches(&self, review: &Review) -> Result<()> {
        ensure!(
            self.folder == review.root
                && self.state_folder == review.state
                && self.automatic == review.automatic,
            "The registered folder or sync policy changed. Keep both folders."
        );
        Ok(())
    }
    pub fn observe(&mut self, mut result: Value, online: bool) -> Result<()> {
        ensure!(
            matches!(
                result["state"].as_str(),
                Some("clean" | "dirty" | "blocked" | "pending" | "conflict" | "detached")
            ) && result["detached"].is_boolean()
                && result["dirty"].is_boolean(),
            "Missing sync status. The attachment is retained."
        );
        if result["state"] == "clean" {
            ensure!(
                result["base"].is_object()
                    && result["base"] == result["head"]
                    && result["pending"].is_null()
                    && result["dirty"] == false
                    && result["installing"] == false,
                "Inconsistent Working Tree status."
            );
        }
        // Review one bounded batch. After a choice, the engine returns all
        // outstanding conflicts again, including those beyond this page.
        for key in ["conflicts", "blocked"] {
            let entries = result[key].as_array_mut().context("Invalid sync status.")?;
            let count = entries.len();
            entries.truncate(100);
            for entry in entries {
                if let Some(obj) = entry.as_object_mut() {
                    obj.remove("slot");
                }
            }
            result[format!("{key}Count")] = json!(count);
        }
        result["pending"] = json!(!result["pending"].is_null());
        self.observed_at = Some(now_ms());
        self.detached = result["detached"] == true;
        self.snapshot = result;
        self.initialized = true;
        if online {
            if self.snapshot["state"] == "clean" {
                self.last_sync = self.observed_at;
            }
            self.success();
        }
        Ok(())
    }

    pub fn success(&mut self) {
        self.error = None;
        self.failures = 0;
        self.retry_at = None;
    }

    pub fn fail(&mut self, error: &anyhow::Error) {
        self.failures = self.failures.saturating_add(1);
        self.error = Some(format!("{error:#}").chars().take(1000).collect());
        self.retry_at = if self.automatic && !self.paused && !self.detached {
            Some(now_ms() + (15_000u64 << self.failures.saturating_sub(1).min(5)).min(300_000))
        } else {
            None
        };
    }
    pub fn due(&self) -> bool {
        self.automatic
            && !self.paused
            && !self.detached
            && self.retry_at.is_none_or(|t| t <= now_ms())
            && !matches!(
                self.snapshot["state"].as_str(),
                Some("blocked" | "conflict")
            )
    }
    pub fn view(&self, running: bool) -> Result<Value> {
        let mut value = serde_json::to_value(self)?;
        if let Some(obj) = value.as_object_mut() {
            obj.remove("scope");
            obj.remove("failures");
        }
        value["running"] = json!(running);
        Ok(value)
    }
}

fn all() -> Result<Vec<Pair>> {
    let mut pairs: Vec<Pair> = Vec::new();
    for entry in fs::read_dir(dir()?)? {
        let path = entry?.path();
        if path.extension().and_then(|e| e.to_str()) != Some("pair") {
            continue;
        }
        let pair: Pair = ledger::read(&path)?;
        ensure!(
            ledger::valid(&pair.attachment)
                && path.file_stem().and_then(|s| s.to_str()) == Some(&pair.attachment),
            "Unexpected attachment record. Keep all folders."
        );
        pairs.push(pair);
    }
    pairs.sort_by_key(|p| (p.detached, std::cmp::Reverse(p.created)));
    Ok(pairs)
}

pub(super) fn stopping(id: &str) -> Result<bool> {
    Ok(dir()?.join(format!("{id}.pause")).try_exists()?)
}

pub(super) fn list(project: &Project) -> Result<Vec<Pair>> {
    Ok(all()?
        .into_iter()
        .filter(|p| p.scope == project.binding())
        .collect())
}

pub(super) fn active(project: &Project) -> Result<String> {
    list(project)?
        .into_iter()
        .find(|p| !p.detached)
        .map(|p| p.attachment)
        .context("No active folder for this Project. Check sync status.")
}

// Check again under the registry lock before writing a new registration.
// Keep detached paths reserved for the original journal and offline saves.
pub(super) fn admit(project: &Project, root: &Path) -> Result<()> {
    let metadata = fs::metadata(root)?;
    use std::os::unix::fs::MetadataExt as _;
    for pair in all()? {
        if pair.scope == project.binding() && !pair.detached {
            bail!(
                "This Project already has a folder. Review sync status before attaching another."
            );
        }
        if pair.detached && !pair.initialized {
            continue;
        }
        for path in [&pair.folder, &pair.state_folder] {
            ensure!(
                !root.starts_with(path)
                    && !path.starts_with(root)
                    && !fs::symlink_metadata(path)
                        .is_ok_and(|m| m.ino() == metadata.ino() && m.dev() == metadata.dev()),
                "This folder overlaps a retained attachment. Use its existing sync controls or a separate folder."
            );
        }
    }
    Ok(())
}
