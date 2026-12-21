//! Import and one-way publication don't require a replica. Continue from
//! the last saved page/part and never mix a legacy chain with pack receipts.
use std::collections::BTreeMap;
use std::collections::BTreeSet;

use anyhow::Result;
use anyhow::ensure;
use serde_json::Value;
use serde_json::json;

use super::BLOCK;
use super::Change;
use super::Entry;
use super::Progress;
use super::Transfer;
use super::chunk;
use super::token;
use crate::project::hash;
use crate::project::ledger;
use crate::project::progress::Counters;
use crate::project::progress::Phase;

mod pipeline;
pub(super) use pipeline::Pending;

type Remote = BTreeMap<String, Entry>;

impl Change<'_> {
    fn path(&self) -> &str {
        match self {
            Self::Delete(old) => &old.path,
            Self::Save(file) => &file.entry.path,
        }
    }
    fn size(&self, remote: &Remote) -> u64 {
        match self {
            Self::Delete(_) => 0,
            Self::Save(f)
                if remote
                    .get(&f.entry.path)
                    .is_some_and(|r| r.id == f.entry.id) =>
            {
                0
            }
            Self::Save(f) => f.entry.size,
        }
    }
}

// Use conservative bounds for the union of the two selections. A large
// existing tree with just a few edits is faster on the incremental path.
fn fits(queue: &[Change<'_>], remote: &Remote) -> bool {
    // A few large files can span many independent packs too. Preserve
    // the cheap serial path only for an actual single small page.
    if queue.len() > 16384
        || remote.len() > 16384
        || (queue.len() <= 128 && queue.iter().map(|c| c.size(remote)).sum::<u64>() <= BLOCK as u64)
    {
        return false;
    }
    let mut dirs = BTreeSet::from([""]);
    let mut files = BTreeSet::new();
    let mut bytes = 0;
    for path in remote
        .keys()
        .map(String::as_str)
        .chain(queue.iter().map(Change::path))
    {
        if !files.insert(path) {
            continue;
        }
        bytes += path.len();
        let mut key = path;
        while let Some((parent, _)) = key.rsplit_once('/') {
            if !dirs.insert(parent) {
                break;
            }
            bytes += parent.len();
            key = parent;
        }
        if files.len() > 16384 || dirs.len() > 8192 || bytes > 4 << 20 {
            return false;
        }
    }
    true
}

fn pages(queue: &[Change<'_>], remote: &Remote, packed: bool, start: usize) -> Vec<usize> {
    let mut at = start;
    let mut ends = vec![];
    while at < queue.len() {
        let mut dirs = BTreeSet::from([""]);
        let (mut bytes, mut paths) = (0, 0);
        let start = at;
        for change in queue
            .iter()
            .skip(start)
            .take(if packed { 512 } else { 128 })
        {
            let mut key = change.path();
            paths += key.len();
            bytes += change.size(remote);
            if bytes > BLOCK as u64 || paths > 128 << 10 {
                break;
            }
            if !packed {
                while let Some((parent, _)) = key.rsplit_once('/') {
                    if !dirs.insert(parent) {
                        break;
                    }
                    key = parent;
                }
                if dirs.len() > 256 {
                    break;
                }
            }
            at += 1;
        }
        // A split file occupies one whole page of part receipts.
        at = at.max(start + 1);
        ends.push(at);
    }
    ends
}

struct Meter<'a> {
    // Only explicit paths verified in this exact base are candidates. The
    // page digest and logical progress stay identical on retry without reuse.
    sources: BTreeMap<&'a str, &'a Entry>,
    offsets: Vec<u64>,
    counts: Counters,
}
impl<'a> Meter<'a> {
    fn new(queue: &[Change<'a>], remote: &'a Remote, p: &Progress, reuse: bool) -> Self {
        let mut sources = BTreeMap::new();
        if reuse {
            // changes() removed each authorized deletion from the projected
            // layout, but its contents are still readable at the pinned base.
            for source in remote.values().chain(queue.iter().filter_map(|c| match c {
                Change::Delete(old) => Some(*old),
                Change::Save(_) => None,
            })) {
                sources.entry(source.id.as_str()).or_insert(source);
            }
        }
        let mut offsets = vec![0];
        for change in queue {
            offsets.push(offsets[offsets.len() - 1] + change.size(remote));
        }
        let mut meter = Self {
            sources,
            counts: Counters {
                phase: Phase::Upload,
                total_files: queue.len() as u64,
                total_bytes: offsets[queue.len()],
                completed_files: 0,
                completed_bytes: 0,
                resumed_bytes: 0,
                resumed_files: p.at as u64,
            },
            offsets,
        };
        meter.counts.resumed_bytes = meter.completed(p);
        meter
    }
    fn completed(&self, p: &Progress) -> u64 {
        (self.offsets[p.at] + (p.parts.len() * BLOCK) as u64).min(
            self.offsets
                .get(p.at + 1)
                .copied()
                .unwrap_or(self.counts.total_bytes),
        )
    }
    fn emit(&self, transfer: &Transfer<'_>, phase: Phase) -> Result<()> {
        transfer.project.tracker.sample(Counters {
            phase,
            completed_bytes: self.completed(&transfer.progress),
            completed_files: transfer.progress.at as u64,
            ..self.counts
        })
    }
}

// Reuse reads obey the packed reader's path and directory budgets. Once
// full, send the original bytes without changing any page boundaries.
#[derive(Default)]
struct Sources<'a> {
    bytes: usize,
    directories: BTreeSet<&'a str>,
}
impl<'a> Sources<'a> {
    fn admit(&mut self, path: &'a str) -> bool {
        if self.bytes + path.len() > 128 << 10 || self.directories.len() >= 512 {
            return false;
        }
        for (i, _) in path.rmatch_indices('/') {
            if !self.directories.insert(&path[..i]) {
                break;
            }
        }
        if self.directories.len() >= 512 {
            return false;
        }
        self.bytes += path.len();
        true
    }
}

impl Transfer<'_> {
    // PandoFS probes use the digest of the canonical change tuples. Hash
    // the already verified file IDs. No user bytes enter the checkpoint.
    fn digest(changes: &[Change<'_>], remote: &Remote, parts: &[String]) -> Result<String> {
        let mut rows = vec![];
        for change in changes {
            let path = change.path();
            let row = match change {
                Change::Delete(_) => json!(["delete", path]),
                Change::Save(file) => {
                    let f = &file.entry;
                    if remote.get(path).is_some_and(|r| r.id == f.id) {
                        json!(["chmod", path, f.executable])
                    } else if file.parts.is_empty() {
                        json!(["put", path, f.id, f.size, f.executable])
                    } else {
                        json!(["parts", path, f.id, f.size, f.executable, parts])
                    }
                }
            };
            rows.push(row);
        }
        Ok(hash(serde_json::to_vec(&rows)?))
    }

    fn part(
        &self,
        file: &super::Local,
        index: usize,
        meter: &Meter<'_>,
    ) -> Result<(Value, Vec<u8>)> {
        let f = &file.entry;
        let mut part = json!({"kind":"part","operation":self.operation,"path":f.path,
            "index":index,"base":self.base});
        if let Some(source) = meter
            .sources
            .get(f.id.as_str())
            .filter(|s| s.size == f.size)
        {
            part["sourcePath"] = json!(source.path);
            part["id"] = json!(f.id);
            part["size"] = json!(f.size);
            return Ok((part, Vec::new()));
        }
        let bytes = chunk(self.root, file, index)?;
        part["id"] = json!(file.parts[index]);
        part["size"] = json!(bytes.len());
        Ok((part, bytes))
    }

    fn entries(
        &self,
        changes: &[Change<'_>],
        remote: &Remote,
        meter: &Meter<'_>,
        parts: &[String],
    ) -> Result<(Vec<Value>, Vec<u8>)> {
        let mut body = Vec::new();
        let mut entries = Vec::with_capacity(changes.len());
        let mut budget = Sources::default();
        for change in changes {
            let local = match change {
                Change::Delete(old) => {
                    entries.push(json!({"kind":"delete","path":old.path}));
                    continue;
                }
                Change::Save(file) => *file,
            };
            let f = &local.entry;
            if remote.get(&f.path).is_some_and(|r| r.id == f.id) {
                entries.push(json!({"kind":"chmod","path":f.path,"executable":f.executable}));
            } else if !local.parts.is_empty() {
                ensure!(
                    changes.len() == 1 && parts.len() == local.parts.len(),
                    "Invalid part selection."
                );
                entries.push(json!({"kind":"parts","path":f.path,"id":f.id,"size":f.size,
                    "executable":f.executable,"parts":parts}));
            } else if let Some(source) = meter
                .sources
                .get(f.id.as_str())
                .filter(|s| s.size == f.size && budget.admit(&s.path))
            {
                entries.push(
                    json!({"kind":"reuse","path":f.path,"sourcePath":source.path,"id":f.id,
                    "size":f.size,"executable":f.executable}),
                );
            } else {
                entries.push(json!({"kind":"put","path":f.path,"executable":f.executable,"id":f.id,"size":f.size}));
                body.extend_from_slice(&chunk(self.root, local, 0)?);
            }
        }
        Ok((entries, body))
    }

    pub(super) async fn stage(&mut self, queue: &[Change<'_>], remote: &Remote) -> Result<()> {
        if queue.is_empty() {
            return Ok(());
        }
        let begin = self.progress.at;
        let legacy =
            self.progress.packs.is_none() && (begin > 0 || !self.progress.parts.is_empty());
        let mut packed = self.progress.packs.is_some()
            || (self.project.packed
                && !legacy
                && self.operation.starts_with("sync-")
                && fits(queue, remote)
                && queue
                    .iter()
                    .map(|c| c.size(remote))
                    .filter(|b| *b > BLOCK as u64)
                    .map(|b| b.div_ceil(BLOCK as u64))
                    .sum::<u64>()
                    <= 128);
        let mut ends = pages(queue, remote, packed, begin);
        if packed && ends.len() > 128 && self.progress.packs.is_none() {
            packed = false;
            ends = pages(queue, remote, false, begin);
        }
        if packed {
            ensure!(
                self.project.packed,
                "Resume using a Dispatcher with packed transfers."
            );
            let packs = self.progress.packs.get_or_insert_with(Vec::new);
            ensure!(
                packs.len() + ends.len() <= 128 && packs.iter().all(|t| ledger::valid(t)),
                "Invalid packed upload checkpoint."
            );
        }
        let mut meter = Meter::new(queue, remote, &self.progress, self.project.reuse);
        meter.emit(self, Phase::Upload)?;
        if packed {
            self.pipeline(queue, remote, ends, &mut meter).await?;
        } else {
            ensure!(
                self.progress.pending.is_empty() && self.progress.outstanding.is_empty(),
                "Missing packed checkpoint."
            );
            for end in ends {
                let changes = &queue[self.progress.at..end];
                if let [Change::Save(file)] = changes
                    && changes[0].size(remote) > BLOCK as u64
                {
                    ensure!(
                        self.progress.parts.len() <= file.parts.len(),
                        "Invalid part receipt."
                    );
                    for index in self.progress.parts.len()..file.parts.len() {
                        let (part, body) = self.part(file, index, &meter)?;
                        let receipt = self.project.upload(part, body).await?;
                        self.progress.parts.push(token(&receipt, "part")?);
                        self.save()?;
                        meter.emit(self, Phase::Upload)?;
                    }
                }
                let (entries, body) =
                    self.entries(changes, remote, &meter, &self.progress.parts)?;
                let receipt = self
                    .project
                    .upload(
                        json!({"kind":"stage","operation":self.operation,
                    "previous":self.progress.previous,"changes":entries,"base":self.base}),
                        body,
                    )
                    .await?;
                self.progress.previous = Some(token(&receipt, "token")?);
                self.progress.at = end;
                self.progress.parts.clear();
                self.save()?;
                meter.emit(self, Phase::Upload)?;
            }
        }
        if let Some(packs) = &self.progress.packs
            && self.progress.previous.is_none()
        {
            meter.emit(self, Phase::Seal)?;
            // Compare the service's sealed root with the complete intended
            // tree, including remote-only files. The root must match before
            // the token is recorded or a conditional commit can be sent.
            let mut projected = remote.clone();
            for change in queue {
                match change {
                    Change::Delete(old) => {
                        projected.remove(&old.path);
                    }
                    Change::Save(file) => {
                        projected.insert(file.entry.path.clone(), file.entry.clone());
                    }
                }
            }
            let local = tokio::task::spawn_blocking(move || {
                crate::project::sync::manifest_root(projected.into_values())
            });
            let (result, expected) = tokio::join!(
                self.project.call(json!({
                    "kind":"seal", "operation":self.operation, "base":self.base, "packs":packs
                })),
                local
            );
            let result = result?;
            let seal = token(&result, "token")?;
            let root = token(&result, "root")?;
            ensure!(
                ledger::valid(&seal) && ledger::valid(&root),
                "Invalid seal."
            );
            ensure!(
                expected??.is_none_or(|value| value == root),
                "Sealed Working Tree differs from the selected files. Keep the checkout and transfer state."
            );
            self.progress.previous = Some(seal);
            self.save()?;
        }
        meter.emit(self, Phase::Publish)
    }
}
