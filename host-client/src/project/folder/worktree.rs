//! On-demand publication and round trips from the checkout beside an MCP client.
//! Only a public challenge crosses the model. The stable identity, transient
//! proof and two manifests stay in private state outside the repository.
use std::collections::BTreeMap;
use std::fs::File;
use std::fs::Metadata;
use std::os::unix::fs::MetadataExt as _;
use std::path::Path;
use std::path::PathBuf;

use anyhow::Context as _;
use anyhow::Result;
use anyhow::bail;
use anyhow::ensure;
use reqwest::Url;
use reqwest::header::HeaderValue;
use serde::Deserialize;
use serde::Serialize;
use serde_json::Value;
use serde_json::json;

use super::Base;
use super::Change;
use super::Entry;
use super::Progress;
use super::Transfer;
use super::head;
use super::manifest;
use super::scan;
use super::scan::Scan;
use super::select;
use crate::download::valid_project;
use crate::project::Authority;
use crate::project::Project;
use crate::project::hash;
use crate::project::ledger;

type Files = BTreeMap<String, Entry>;

mod run;
pub use run::prepare_run;
pub use run::run;

#[derive(Serialize, Deserialize)]
struct Record {
    origin: String,
    identity: String,
    project: Option<String>,
    previous: Files,
    // Only set when previous described every path at this exact revision.
    // A filtered replica or an independent save invalidates the shortcut.
    #[serde(default)]
    complete: Option<Base>,
    pending: Option<Pending>,
    receipt: Option<Receipt>,
    #[serde(default)]
    replica: Option<run::Replica>,
    #[serde(default)]
    running: Option<run::Run>,
    #[serde(default)]
    completed: Option<Value>,
}

#[derive(Serialize, Deserialize)]
struct Pending {
    nonce: String,
    files: Files,
    base: Option<Base>,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Receipt {
    request: String,
    tree: String,
    revision: u64,
    revision_id: String,
    changes: usize,
}

impl Record {
    fn proof(&self, nonce: &str) -> String {
        format!("{}.{}", self.identity, nonce)
    }

    fn request(&self, nonce: &str) -> String {
        hash(format!("{} {}", self.origin, self.proof(nonce)))
    }
}

fn random() -> Result<String> {
    let mut bytes = [0u8; 32];
    getrandom::fill(&mut bytes).map_err(|_| anyhow::anyhow!("Unable to prepare publication."))?;
    Ok(hash(bytes))
}

fn endpoint(origin: &str) -> Result<Url> {
    let mut url = Url::parse(origin).context("Invalid Weave origin.")?;
    ensure!(
        (url.scheme() == "https"
            || (url.scheme() == "http" && url.host_str() == Some("127.0.0.1")))
            && origin.trim_end_matches('/') == url.origin().ascii_serialization()
            && url.path() == "/",
        "Use the HTTPS origin of your trusted Weave link, without a path, query or credentials."
    );
    url.set_path("/mcp/worktree");
    Ok(url)
}

// A publication from this checkout must not silently omit a return from
// the Computer. Hold the same local lock as the original run throughout
// preview or delivery. Ordinary folders have no Git worktree record.
pub(super) fn handoff(root: &Path) -> Result<Option<File>> {
    if !root.join(".git").try_exists()? {
        return Ok(None);
    }
    let local = Checkout::lock(root)?;
    if local.state.try_exists()? {
        let record: Record = ledger::read(&local.state)?;
        record.idle()?;
    }
    Ok(Some(local._guard))
}

struct Checkout {
    root: PathBuf,
    id: String,
    state: PathBuf,
    progress: PathBuf,
    _guard: File,
}

fn identity(meta: Metadata) -> (u64, u64, Option<std::time::SystemTime>) {
    (meta.dev(), meta.ino(), meta.created().ok())
}

impl Checkout {
    fn id(root: &Path) -> Result<String> {
        let git = root
            .join(".git")
            .symlink_metadata()
            .context("Select the root of a Git worktree.")?;
        ensure!(
            git.is_dir() || git.is_file(),
            "Select a Git worktree with local Git metadata."
        );
        Ok(hash(serde_json::to_vec(&(
            root,
            identity(root.metadata()?),
            identity(git),
        ))?))
    }

    fn lock(folder: &Path) -> Result<Self> {
        let root = scan::canonical(folder)?;
        let id = Self::id(&root)?;
        let dir = ledger::directory("worktrees")?;
        Ok(Self {
            root,
            state: dir.join(format!("{id}.json")),
            progress: dir.join(format!("{id}.transfer")),
            _guard: ledger::lock(&dir, &id)?,
            id,
        })
    }

    fn progress(&self, request: &str) -> Result<Progress> {
        if self.progress.try_exists()? {
            let prior: Progress = ledger::read(&self.progress)?;
            if prior.approval == request {
                return Ok(prior);
            }
        }
        Ok(Progress {
            approval: request.to_owned(),
            ..Progress::default()
        })
    }

    async fn scan(&self) -> Result<Scan> {
        let root = self.root.clone();
        let binding = self.id.clone();
        let result = tokio::task::spawn_blocking(move || Self::tracked(&root, &binding)).await??;
        ensure!(
            Self::id(&self.root)? == self.id,
            "The Git worktree changed during publication."
        );
        Ok(result)
    }

    fn tracked(root: &Path, binding: &str) -> Result<Scan> {
        let index = Self::index_id(root)?;
        let result = scan::worktree(root, binding)?;
        ensure!(result.git, "Choose the root of a Git worktree.");
        ensure!(
            Self::index_id(root)? == index,
            "Git index changed during publication."
        );
        Ok(result)
    }

    fn index_id(root: &Path) -> Result<String> {
        // Sparse paths are not deletions. Never publish an incomplete view.
        let listing = scan::git_command(root)
            .args(["ls-files", "-t", "--stage", "-z"])
            .output()?;
        ensure!(
            listing.status.success()
                && !listing
                    .stdout
                    .split(|b| *b == 0)
                    .any(|row| row.starts_with(b"S ") || row.get(2..9) == Some(b"160000 ")),
            "Choose a complete Git checkout without submodules or skip-worktree entries."
        );
        Ok(hash(listing.stdout))
    }
}

fn matches(files: &Files, scan: &Scan) -> bool {
    files.len() == scan.files.len() && files.values().eq(scan.files.iter().map(|f| &f.entry))
}

fn load(folder: &Path, origin: &str) -> Result<(Checkout, Record)> {
    let origin = endpoint(origin)?.origin().ascii_serialization();
    let local = Checkout::lock(folder)?;
    let record: Record = if local.state.try_exists()? {
        ledger::read(&local.state)?
    } else {
        Record {
            origin: origin.clone(),
            identity: random()?,
            project: None,
            previous: Files::new(),
            complete: None,
            pending: None,
            receipt: None,
            replica: None,
            running: None,
            completed: None,
        }
    };
    ensure!(
        origin == record.origin,
        "This checkout already belongs to another Weave origin."
    );
    if let Some(pending) = &record.pending {
        let request = record.request(&pending.nonce);
        ensure!(
            !local.progress(&request)?.publishing,
            "Recover the earlier publication with --request {request} before preparing another."
        );
    }
    Ok((local, record))
}

pub async fn prepare(folder: &Path, origin: &str) -> Result<Value> {
    prepare_with_progress(folder, origin, |_| ()).await
}

pub async fn prepare_with_progress(
    folder: &Path,
    origin: &str,
    report: fn(&Value),
) -> Result<Value> {
    let (local, mut record) = load(folder, origin)?;
    record.idle()?;
    let origin = &record.origin;
    let scan = local.scan().await?;
    let preview = json!({
        "files":scan.files.len(),"bytes":scan.bytes,"untracked":scan.untracked.len(),
        "ignored":scan.ignored.len(),"missing":scan.missing.len()
    });
    let nonce = if let Some(pending) = &record.pending
        && pending.base.is_none()
        && matches(&pending.files, &scan)
    {
        pending.nonce.clone()
    } else {
        let nonce = random()?;
        let files = scan
            .files
            .into_iter()
            .map(|f| (f.entry.path.clone(), f.entry))
            .collect();
        record.pending = Some(Pending {
            nonce: nonce.clone(),
            files,
            base: None,
        });
        ledger::save(&local.state, &record)?;
        nonce
    };
    report(&json!({"phase":"scan","local":scan.reads}));
    Ok(
        json!({"kind":"prepared","origin":origin,"request":record.request(&nonce),"tree":record.project,
        "selection":preview,"next":"Call weave_publish with this public request, then run weave projects publish . --request REQUEST in the same checkout."}),
    )
}

// Only delete files this checkout previously supplied. Keep unrelated outputs
// from a build. A changed or removed tracked path must agree with the local
// bytes before we can advance. Never adopt a remote edit by overwriting it.
fn changes<'a>(
    previous: &'a Files,
    source: &'a Scan,
    remote: &mut Files,
) -> Result<Vec<Change<'a>>> {
    let mut queue = Vec::new();
    for (path, old) in previous {
        if source
            .files
            .binary_search_by(|f| f.entry.path.cmp(path))
            .is_ok()
        {
            continue;
        }
        if let Some(current) = remote.remove(path) {
            ensure!(
                current == *old,
                "Working Tree conflict at {path:?}. Review the remote edit before deleting."
            );
            queue.push(Change::Delete(old));
        }
    }
    for file in &source.files {
        let path = &file.entry.path;
        let current = remote.get(path);
        ensure!(
            current == previous.get(path) || current == Some(&file.entry),
            "Working Tree conflict at {path:?}. Reconcile the remote version locally before publishing."
        );
    }
    queue.extend(select(source, remote)?.into_iter().map(Change::Save));
    Ok(queue)
}

#[derive(Deserialize)]
struct Opened {
    project: String,
    base: Base,
    #[serde(default)]
    empty: bool,
}

async fn open(record: &Record, pending: &Pending, request: &str) -> Result<(Project, Base)> {
    let url = endpoint(&record.origin)?;
    let mut proof =
        HeaderValue::from_str(&format!("WeaveWorktree {}", record.proof(&pending.nonce)))?;
    proof.set_sensitive(true);
    connect(record, request, Authority::Worktree(proof), url).await
}

async fn connect(
    record: &Record,
    request: &str,
    authority: Authority,
    url: Url,
) -> Result<(Project, Base)> {
    let mut project = Project::connect(authority, url, "", request.to_owned())?;
    let mut response = project
        .post(json!({"kind":"open","project":record.project}))
        .await?;
    project.packed = response["features"]["packed"] == true;
    project.reuse = project.packed && response["features"]["reuse"] == true;
    let direct = project.reuse
        && project.binary.load(std::sync::atomic::Ordering::Relaxed)
        && response["features"]["upload"] == 1;
    project.tracker.share = response["features"]["progress"] == true;
    let opened: Opened = serde_json::from_value(
        response
            .get_mut("value")
            .context("Missing worktree destination.")?
            .take(),
    )?;
    ensure!(
        valid_project(&opened.project)
            && record
                .project
                .as_ref()
                .is_none_or(|id| *id == opened.project)
            && opened.base.revision > 0
            && ledger::valid(&opened.base.revision_id),
        "Invalid worktree destination."
    );
    if direct {
        let empty = (opened.empty && opened.base.revision == 1).then(|| json!(opened.base));
        project.direct = Some(crate::project::upload::Session::new(empty).into());
    }
    project.id = opened.project;
    Ok((project, opened.base))
}

pub async fn publish(folder: &Path, request: &str, report: fn(&Value)) -> Result<Value> {
    ensure!(
        ledger::valid(request),
        "Use the public request from weave projects publish."
    );
    let local = Checkout::lock(folder)?;
    let mut record: Record =
        ledger::read(&local.state).context("Prepare this Git worktree first.")?;
    record.idle()?;
    if let Some(receipt) = &record.receipt
        && receipt.request == request
    {
        return Ok(serde_json::to_value(receipt)?);
    }
    let pending = record
        .pending
        .as_ref()
        .context("Prepare the checkout with --origin first.")?;
    ensure!(
        record.request(&pending.nonce) == request,
        "Use the latest request for this Git worktree."
    );
    let progress = local.progress(request)?;
    // Recover a lost reply even when the caller has since edited the source.
    let scan = if progress.publishing {
        None
    } else {
        let scan = local.scan().await?;
        ensure!(
            matches(&pending.files, &scan),
            "The checkout changed. Prepare another publication."
        );
        Some(scan)
    };
    let (mut project, current) = open(&record, pending, request).await?;
    if let Some(capture) = &scan {
        project.tracker.scanned(capture.reads);
    }
    project.tracker.begin(report);
    let base = pending.base.clone().unwrap_or_else(|| current.clone());
    record.project = Some(project.id().to_string());
    record
        .pending
        .as_mut()
        .context("Missing publication.")?
        .base = Some(base.clone());
    ledger::save(&local.state, &record)?;
    let pending = record.pending.take().context("Missing publication.")?;
    let mut transfer = Transfer {
        project: &project,
        root: &local.root,
        base: &base,
        progress,
        path: local.progress.clone(),
        operation: format!("sync-{request}"),
    };
    let result = finish(
        &local,
        &record,
        &pending.files,
        scan,
        current,
        &mut transfer,
    )
    .await;
    if result.is_err() {
        project.report("blocked").await;
    }
    let (result, complete) = result?;
    record.complete = complete.then(|| result.clone());
    record.previous = pending.files;
    let receipt = Receipt {
        request: request.to_owned(),
        tree: project.id().to_owned(),
        revision: result.revision,
        revision_id: result.revision_id,
        changes: transfer.progress.at,
    };
    let reply = serde_json::to_value(&receipt)?;
    record.receipt = Some(receipt);
    ledger::save(&local.state, &record)?;
    project.report("published").await;
    Ok(reply)
}

async fn finish(
    local: &Checkout,
    record: &Record,
    selected: &Files,
    source: Option<Scan>,
    current: Base,
    transfer: &mut Transfer<'_>,
) -> Result<(Base, bool)> {
    if transfer.progress.publishing
        && let Some(confirmed) = transfer.proof().await?
    {
        return Ok((confirmed, false));
    }
    if current != *transfer.base {
        return conflict(transfer);
    }
    let mut complete = false;
    if let Some(scan) = source {
        // The scan verified the prepared selection, reusing trusted digests
        // where possible, before opening the revision. If it also matches
        // the complete published manifest, there is no transfer to guard
        // with a second scan. Still confirm the head before acknowledging.
        if record.complete.as_ref() == Some(transfer.base)
            && selected == &record.previous
            && transfer.progress.at == 0
            && transfer.progress.previous.is_none()
            && transfer.progress.parts.is_empty()
            && transfer.progress.packs.is_none()
        {
            ensure!(
                head(transfer.project).await? == *transfer.base,
                "Working Tree conflict. Prepare another publication."
            );
            return Ok((transfer.base.clone(), true));
        }
        let mut remote = if record.complete.as_ref() == Some(transfer.base) {
            record.previous.clone()
        } else {
            manifest(transfer.project, transfer.base).await?
        };
        let queue = changes(&record.previous, &scan, &mut remote)?;
        complete = remote.keys().all(|name| selected.contains_key(name));
        ensure!(
            transfer.progress.at <= queue.len(),
            "Invalid worktree checkpoint."
        );
        transfer.stage(&queue, &remote).await?;
        let verification = local.scan().await?;
        transfer.project.tracker.scanned(verification.reads);
        ensure!(
            matches(selected, &verification),
            "The checkout changed during transfer. Prepare another publication."
        );
    }
    if transfer.progress.previous.is_none() {
        ensure!(
            head(transfer.project).await? == *transfer.base,
            "Working Tree conflict. Prepare another publication."
        );
        return Ok((transfer.base.clone(), complete));
    }
    match transfer.commit().await? {
        Some(confirmed) => Ok((confirmed, complete)),
        None => conflict(transfer),
    }
}

// Upgrade an upload-only checkout once. Prefer the exact receipt so the
// first reconciliation pulls all later changes, including deletions. If
// only the checkout changed, finish a guarded upload to establish a real
// matching revision. Never invent an ancestor if both sides have moved.
async fn upgrade(
    local: &Checkout,
    record: &Record,
    project: &Project,
    current: &Base,
) -> Result<Base> {
    let Some(receipt) = &record.receipt else {
        ensure!(
            current.revision == 1,
            "Missing the original import receipt. Keep both copies and verify the worktree."
        );
        return Ok(current.clone());
    };
    let scan = local.scan().await?;
    project.tracker.scanned(scan.reads);
    if matches(&record.previous, &scan) {
        return Ok(Base {
            revision: receipt.revision,
            revision_id: receipt.revision_id.clone(),
        });
    }
    let remote = manifest(project, current).await?;
    // Also covers loss of the acknowledgement for the upgrade upload.
    if matches(&remote, &scan) {
        return Ok(current.clone());
    }
    ensure!(
        remote == record.previous,
        "Both copies changed since the last upload. Preserve local edits and restore the last uploaded selection before the first sync. No command has run."
    );
    drop(remote);
    let selected: Files = scan
        .files
        .iter()
        .map(|f| (f.entry.path.clone(), f.entry.clone()))
        .collect();
    let id = hash(serde_json::to_vec(&(
        "upgrade",
        project.id(),
        current,
        &selected,
    ))?);
    let mut transfer = Transfer {
        project,
        root: &local.root,
        base: current,
        progress: local.progress(&id)?,
        path: local.progress.clone(),
        operation: format!("sync-{id}"),
    };
    finish(
        local,
        record,
        &selected,
        Some(scan),
        current.clone(),
        &mut transfer,
    )
    .await
    .map(|(base, _)| base)
}

fn conflict<T>(transfer: &mut Transfer<'_>) -> Result<T> {
    transfer.progress.publishing = false;
    transfer.save()?;
    bail!("Working Tree conflict. Review the newer revision and prepare another publication.")
}
