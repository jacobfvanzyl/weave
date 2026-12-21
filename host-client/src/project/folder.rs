//! Review a complete local source against a fixed destination. Transfer only
//! changed files. PandoFS keeps staged pages invisible until publication.
use std::collections::BTreeMap;
use std::io::Read as _;
use std::io::Seek as _;
use std::io::SeekFrom;
use std::path::Path;
use std::path::PathBuf;

use anyhow::Context as _;
use anyhow::Result;
use anyhow::ensure;
use serde::Deserialize;
use serde::Serialize;
use serde_json::Value;
use serde_json::json;
use sha2::Digest as _;
use sha2::Sha256;

use super::Project;
use super::hash;
use super::ledger;
use scan::BLOCK;
use scan::Local;
use scan::Scan;

mod pages;
pub mod scan;
pub mod worktree;

#[derive(Serialize, Deserialize, PartialEq, Eq, Clone, Debug)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Base {
    pub revision: u64,
    pub revision_id: String,
}

impl Base {
    fn checked(value: Value) -> Result<Self> {
        let base: Self = serde_json::from_value(value)?;
        ensure!(
            base.revision > 0 && ledger::valid(&base.revision_id),
            "Invalid Working Tree revision."
        );
        Ok(base)
    }
}

#[derive(Clone, Serialize, Deserialize, PartialEq, Eq, Debug)]
#[serde(deny_unknown_fields)]
pub struct Entry {
    pub path: String,
    pub size: u64,
    pub executable: bool,
    pub id: String,
}

pub async fn head(project: &Project) -> Result<Base> {
    Base::checked(project.call(json!({"kind":"head"})).await?)
}

#[derive(Deserialize)]
struct Page {
    files: Vec<Entry>,
    next: Option<String>,
}

pub async fn manifest(project: &Project, base: &Base) -> Result<BTreeMap<String, Entry>> {
    let mut entries = BTreeMap::<String, Entry>::new();
    let mut cursor = None;
    loop {
        let page: Page = serde_json::from_value(
            project
                .call(json!({"kind":"manifest","base":base,"cursor":cursor}))
                .await?,
        )?;
        ensure!(
            page.files.len() <= 512 && entries.len() + page.files.len() <= scan::FILES_LIMIT,
            "Invalid manifest page."
        );
        ensure!(
            page.next.is_none() || (!page.files.is_empty() && page.next != cursor),
            "Invalid manifest cursor."
        );
        for entry in page.files {
            scan::validate_path(&entry.path)?;
            ensure!(
                entry.size <= scan::FILE_LIMIT
                    && ledger::valid(&entry.id)
                    && entries
                        .last_key_value()
                        .is_none_or(|(last, _)| last < &entry.path),
                "Invalid Project manifest."
            );
            entries.insert(entry.path.clone(), entry);
        }
        cursor = page.next;
        if cursor.is_none() {
            return Ok(entries);
        }
    }
}

#[derive(Serialize, Deserialize)]
struct Review {
    binding: String,
    root: PathBuf,
    base: Base,
    include: bool,
    source: String,
}

impl Review {
    fn matches(&self, project: &Project, approval: &str) -> Result<()> {
        ensure!(
            self.binding == project.binding() && hash(serde_json::to_vec(self)?) == approval,
            "Review this folder again with the original device and Project."
        );
        Ok(())
    }
}

#[derive(Default, Serialize, Deserialize)]
struct Progress {
    approval: String,
    at: usize,
    previous: Option<String>,
    parts: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    packs: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    outstanding: Vec<String>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pending: BTreeMap<usize, pages::Pending>,
    publishing: bool,
    published: Option<Base>,
}

pub(super) fn digest(scan: &Scan) -> Result<String> {
    let mut h = Sha256::new();
    serde_json::to_writer(&mut h, scan)?;
    Ok(format!("{:x}", h.finalize()))
}

/// A remote edit after import need not prevent attaching. Only consider
/// receipts for these exact selected bytes, root, pairing and Project.
pub(super) fn last_import(
    project: &Project,
    root: &Path,
    include: bool,
    source: &str,
) -> Result<Option<Base>> {
    let dir = ledger::directory("imports")?;
    let mut found = None;
    for entry in std::fs::read_dir(&dir)? {
        let path = entry?.path();
        if path.extension().and_then(|e| e.to_str()) != Some("receipt") {
            continue;
        }
        let Some(id) = path
            .file_stem()
            .and_then(|s| s.to_str())
            .filter(|id| ledger::valid(id))
        else {
            continue;
        };
        let Ok(review) = ledger::read::<Review>(&path.with_extension("review")) else {
            continue;
        };
        if review.root != root
            || review.include != include
            || review.source != source
            || review.matches(project, id).is_err()
        {
            continue;
        }
        let receipt: Progress = ledger::read(&path)?;
        if receipt.approval == id
            && let Some(base) = receipt.published
            && found
                .as_ref()
                .is_none_or(|b: &Base| b.revision < base.revision)
        {
            found = Some(base);
        }
    }
    Ok(found)
}

pub async fn capture(root: &Path, include: bool) -> Result<Scan> {
    let path = root.to_owned();
    tokio::task::spawn_blocking(move || scan::scan(&path, include)).await?
}

fn select<'a>(source: &'a Scan, remote: &BTreeMap<String, Entry>) -> Result<Vec<&'a Local>> {
    let mut layout = BTreeMap::new();
    let mut bytes = 0;
    for entry in remote.values().chain(source.files.iter().map(|f| &f.entry)) {
        let mut key = entry.path.as_str();
        let mut directory = false;
        loop {
            if let Some(old) = layout.insert(scan::fold(key), (key, directory)) {
                ensure!(
                    old == (key, directory),
                    "The folder and Project have incompatible paths at {key:?}."
                );
                break;
            }
            let Some((parent, _)) = key.rsplit_once('/') else {
                break;
            };
            key = parent;
            directory = true;
        }
    }
    let mut count = remote.len();
    for file in remote.values() {
        bytes += file.size;
    }
    let mut queue = Vec::new();
    for file in &source.files {
        if let Some(existing) = remote.get(&file.entry.path) {
            if existing == &file.entry {
                continue;
            }
            bytes -= existing.size;
        } else {
            count += 1;
        }
        bytes += file.entry.size;
        queue.push(file);
    }
    ensure!(
        count <= scan::FILES_LIMIT && bytes <= scan::TOTAL_LIMIT,
        "The result would exceed the available Working Tree capacity."
    );
    Ok(queue)
}

// The optional standalone directory adapter keeps a small durable marker
// across disconnects. Never ask a cloud authority for the source path.
fn check_return(root: &Path) -> Result<()> {
    let home = std::env::var_os("COMPUTE_HOME")
        .map(PathBuf::from)
        .or_else(|| {
            std::env::var_os("HOME").map(|home| PathBuf::from(home).join(".local/state/compute"))
        });
    if let Some(home) = home {
        let marker = home
            .join("returns")
            .join(hash(root.as_os_str().as_encoded_bytes()));
        ensure!(
            !marker.try_exists()?,
            "This folder has outstanding Compute work. Inspect compute history and resume the original command to return its files first."
        );
    }
    Ok(())
}

/// Nothing about the local selection leaves this device during preview.
pub async fn preview(project: &Project, root: &Path, include: bool) -> Result<Value> {
    let root = scan::canonical(root)?;
    let _worktree = worktree::handoff(&root)?;
    check_return(&root)?;
    let base = head(project).await?;
    let (source, remote) = tokio::try_join!(capture(&root, include), manifest(project, &base))?;
    ensure!(
        head(project).await? == base,
        "The destination changed. Preview again."
    );
    let selection = select(&source, &remote)?;
    let review = Review {
        binding: project.binding().to_owned(),
        root,
        base,
        include,
        source: digest(&source)?,
    };
    let approval = hash(serde_json::to_vec(&review)?);
    let state = ledger::directory("imports")?;
    ledger::save(&state.join(format!("{approval}.review")), &review)?;
    let mut replacements = 0;
    let files: Vec<_> = source
        .files
        .iter()
        .map(|local| {
            let f = &local.entry;
            let action = match remote.get(&f.path) {
                None => "add",
                Some(old) if old == f => "keep",
                Some(_) => {
                    replacements += 1;
                    "replace"
                }
            };
            json!({"path":f.path,"size":f.size,"executable":f.executable,"action":action})
        })
        .collect();
    let kept: Vec<_> = remote
        .keys()
        .filter(|name| {
            source
                .files
                .binary_search_by(|f| f.entry.path.cmp(name))
                .is_err()
        })
        .collect();
    Ok(
        json!({"project":project.id(),"folder":review.root,"base":review.base,"git":source.git,
        "head":source.head,"includeUntracked":include,"files":files,"kept":kept,
        "ignored":source.ignored,"missing":source.missing,"untracked":source.untracked,
        "bytes":source.bytes,"additions":selection.len()-replacements,"replacements":replacements,
        "approval":approval}),
    )
}

fn chunk(root: &Path, file: &Local, index: usize) -> Result<Vec<u8>> {
    let at = index * BLOCK;
    let expected = if file.parts.is_empty() {
        &file.entry.id
    } else {
        &file.parts[index]
    };
    let mut reader = scan::reopen(root, &file.entry)?;
    reader.seek(SeekFrom::Start(at as u64))?;
    let mut bytes = vec![0; (file.entry.size as usize - at).min(BLOCK)];
    reader.read_exact(&mut bytes)?;
    ensure!(
        hash(&bytes) == *expected,
        "The selected contents changed. Preview the folder again."
    );
    Ok(bytes)
}

fn token(value: &Value, key: &str) -> Result<String> {
    value
        .get(key)
        .and_then(Value::as_str)
        .filter(|t| !t.is_empty() && t.len() <= 8192)
        .map(str::to_owned)
        .context("Invalid upload receipt.")
}

struct Transfer<'a> {
    project: &'a Project,
    root: &'a Path,
    base: &'a Base,
    progress: Progress,
    path: PathBuf,
    operation: String,
}

// PandoFS requires all individual deletions before the first write. Both
// subsequences are byte-sorted and resume by the same durable page offset.
enum Change<'a> {
    Delete(&'a Entry),
    Save(&'a Local),
}

impl Transfer<'_> {
    fn save(&self) -> Result<()> {
        ledger::save(&self.path, &self.progress)
    }
    fn finish(&mut self, head: Base) -> Result<Value> {
        self.progress.published = Some(head);
        self.save()?;
        Ok(self.receipt())
    }
    fn receipt(&self) -> Value {
        json!({"project":self.project.id(),"published":self.progress.published,"operation":self.operation,
            "changes":self.progress.at})
    }
    async fn proof(&self) -> Result<Option<Base>> {
        let reply = self
            .project
            .call(json!({"kind":"proof","base":self.base,
            "operation":self.operation,"token":self.progress.previous}))
            .await?;
        if reply.is_null() {
            Ok(None)
        } else {
            Ok(Some(Base::checked(reply)?))
        }
    }

    async fn commit(&mut self) -> Result<Option<Base>> {
        self.progress.publishing = true;
        self.save()?;
        let outcome = self
            .project
            .call(json!({"kind":"publish","base":self.base,
            "operation":self.operation,"token":self.progress.previous}))
            .await;
        match outcome {
            Ok(value) if value["kind"] == "published" => {
                Ok(Some(Base::checked(value["head"].clone())?))
            }
            Ok(value) if value["kind"] == "conflict" => Ok(None),
            _ => self
                .proof()
                .await?
                .map(Some)
                .context("Publication is unconfirmed. Retry with the same approval or request."),
        }
    }
}

/// Recover only a previously reviewed path on this same local device.
pub fn reviewed_folder(project: &Project, approval: &str) -> Result<PathBuf> {
    ensure!(ledger::valid(approval), "Use the folder preview.");
    let review: Review =
        ledger::read(&ledger::directory("imports")?.join(format!("{approval}.review")))?;
    review.matches(project, approval)?;
    Ok(review.root)
}

/// Repeat an uncertain publication with exactly the same operation and
/// staged token. Check proof first, even if a later save advanced the head.
pub async fn approve(
    project: &Project,
    approval: &str,
    expected: Option<(&Path, bool)>,
) -> Result<Value> {
    ensure!(
        ledger::valid(approval),
        "Use the exact approval from the folder preview."
    );
    let root = ledger::directory("imports")?;
    let _guard = ledger::lock(&root, approval)?;
    let review: Review = ledger::read(&root.join(format!("{approval}.review")))
        .context("Preview this folder on this device first.")?;
    review.matches(project, approval)?;
    if let Some((path, include)) = expected {
        ensure!(
            include == review.include
                && (path == review.root || path.canonicalize().ok().as_ref() == Some(&review.root)),
            "Reuse the reviewed folder and untracked selection."
        );
    }
    let path = root.join(format!("{approval}.receipt"));
    let progress: Progress = if path.try_exists()? {
        ledger::read(&path)?
    } else {
        Progress {
            approval: approval.to_owned(),
            ..Progress::default()
        }
    };
    ensure!(progress.approval == approval, "Wrong import receipt.");
    let mut transfer = Transfer {
        project,
        root: &review.root,
        base: &review.base,
        progress,
        path,
        operation: format!("import-{approval}"),
    };
    if transfer.progress.published.is_some() {
        return Ok(transfer.receipt());
    }
    if transfer.progress.publishing
        && let Some(base) = transfer.proof().await?
    {
        return transfer.finish(base);
    }
    let _worktree = worktree::handoff(&review.root)?;
    check_return(&review.root)?;
    ensure!(
        head(project).await? == review.base,
        "The destination changed. Review a new import."
    );
    let (scan, remote) = tokio::try_join!(
        capture(&review.root, review.include),
        manifest(project, &review.base)
    )?;
    ensure!(
        digest(&scan)? == review.source,
        "The folder changed. Review a new import."
    );
    check_return(&review.root)?;
    let queue = select(&scan, &remote)?;
    if queue.is_empty() {
        return transfer.finish(review.base.clone());
    }
    ensure!(
        transfer.progress.at <= queue.len(),
        "Invalid import checkpoint."
    );
    let changes: Vec<_> = queue.into_iter().map(Change::Save).collect();
    transfer.stage(&changes, &remote).await?;
    ensure!(
        digest(&capture(&review.root, review.include).await?)? == review.source,
        "The source changed during upload. Review a new import."
    );
    let published = transfer
        .commit()
        .await?
        .context("The Project changed before publication. Review a new import.")?;
    transfer.finish(published)
}
