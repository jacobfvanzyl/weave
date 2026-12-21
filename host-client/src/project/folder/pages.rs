//! Import and one-way publication don't require a replica. Continue from
//! the last saved page/part and never mix a legacy chain with pack receipts.
use std::collections::BTreeMap;
use std::collections::BTreeSet;

use anyhow::Context as _;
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
    if !(129..=16384).contains(&queue.len()) || remote.len() > 16384 {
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
            if bytes > BLOCK as u64 || (packed && paths > 128 << 10) {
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
    fn digest(&self, changes: &[Change<'_>], remote: &Remote) -> Result<String> {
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
                        json!([
                            "parts",
                            path,
                            f.id,
                            f.size,
                            f.executable,
                            self.progress.parts
                        ])
                    }
                }
            };
            rows.push(row);
        }
        Ok(hash(serde_json::to_vec(&rows)?))
    }

    async fn recover(
        &mut self,
        queue: &[Change<'_>],
        remote: &Remote,
        ends: &mut std::vec::IntoIter<usize>,
        meter: &mut Meter<'_>,
    ) -> Result<()> {
        ensure!(
            self.progress.outstanding.len() <= 2,
            "Invalid pending pack count."
        );
        while let Some(digest) = self.progress.outstanding.first() {
            let at = ends.next().context("Missing pending pack.")?;
            let changes = &queue[self.progress.at..at];
            ensure!(
                *digest == self.digest(changes, remote)?,
                "The pending batch changed."
            );
            let index = self
                .progress
                .packs
                .as_ref()
                .context("Missing pack checkpoint.")?
                .len();
            let receipt = self
                .project
                .call(json!({"kind":"probePack","operation":self.operation,
                "base":self.base,"index":index,"digest":digest}))
                .await?;
            // A missing first pack says nothing about the concurrent
            // second one. Repair only this gap, then probe the next.
            let confirmed = if receipt.get("pack") == Some(&Value::Null) {
                let entries = self.page(changes, remote, meter).await?;
                self.project
                    .call(json!({
                        "kind":"pack", "base":self.base, "operation":self.operation,
                        "index":index, "changes":entries
                    }))
                    .await?
            } else {
                meter.counts.resumed_files += changes.len() as u64;
                meter.counts.resumed_bytes += meter.offsets[at] - meter.completed(&self.progress);
                receipt
            };
            self.accept_pack(at, &confirmed, meter)?;
        }
        Ok(())
    }

    async fn page(
        &mut self,
        changes: &[Change<'_>],
        remote: &Remote,
        meter: &Meter<'_>,
    ) -> Result<Vec<Value>> {
        let mut entries = Vec::with_capacity(changes.len());
        let mut budget = Sources::default();
        for change in changes {
            let local = match change {
                Change::Delete(old) => {
                    entries.push(json!({"kind":"delete","path":old.path}));
                    continue;
                }
                Change::Save(local) => *local,
            };
            let f = &local.entry;
            let source = meter
                .sources
                .get(f.id.as_str())
                .filter(|s| s.size == f.size && budget.admit(&s.path));
            if remote.get(&f.path).is_some_and(|e| e.id == f.id) {
                entries.push(json!({"kind":"chmod","path":f.path,"executable":f.executable}));
            } else if local.parts.is_empty() {
                if let Some(source) = source {
                    entries.push(
                        json!({"kind":"reuse","path":f.path,"sourcePath":source.path,"id":f.id,
                        "size":f.size,"executable":f.executable}),
                    );
                } else {
                    entries.push(json!({"kind":"put","path":f.path,"executable":f.executable,"data":chunk(self.root,local,0)?}));
                }
            } else {
                ensure!(
                    changes.len() == 1 && self.progress.parts.len() <= local.parts.len(),
                    "Invalid part receipt."
                );
                for index in self.progress.parts.len()..local.parts.len() {
                    let mut part = json!({"kind":"part","operation":self.operation,"path":f.path,
                        "index":index,"base":self.base});
                    if let Some(source) = source {
                        part["sourcePath"] = json!(source.path);
                        part["id"] = json!(f.id);
                        part["size"] = json!(f.size);
                    } else {
                        part["data"] = json!(chunk(self.root, local, index)?);
                    }
                    let receipt = self.project.call(part).await?;
                    self.progress.parts.push(token(&receipt, "part")?);
                    self.save()?;
                    meter.emit(self, Phase::Upload)?;
                }
                entries.push(json!({"kind":"parts","path":f.path,"id":f.id,"size":f.size,
                    "executable":f.executable,"parts":self.progress.parts}));
            }
        }
        Ok(entries)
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
        let mut ends = ends.into_iter();
        let mut meter = Meter::new(queue, remote, &self.progress, self.project.reuse);
        meter.emit(self, Phase::Upload)?;
        self.recover(queue, remote, &mut ends, &mut meter).await?;
        let mut ends = ends.peekable();
        while let Some(end) = ends.next() {
            let changes = self
                .page(&queue[self.progress.at..end], remote, &meter)
                .await?;
            if packed {
                let index = self
                    .progress
                    .packs
                    .as_ref()
                    .context("Missing pack checkpoint.")?
                    .len();
                let first = json!({"kind":"pack","operation":self.operation,"base":self.base,"index":index,"changes":changes});
                // Never have two split files sharing a partial-page journal.
                let second = ends.peek().copied().filter(|_| {
                    self.progress.parts.is_empty() && queue[end].size(remote) <= BLOCK as u64
                });
                let mut pending = vec![self.digest(&queue[self.progress.at..end], remote)?];
                if let Some(next) = second {
                    pending.push(self.digest(&queue[end..next], remote)?);
                }
                self.progress.outstanding = pending;
                self.save()?;
                let (left, right) = if let Some(next) = second {
                    ends.next();
                    let changes = self.page(&queue[end..next], remote, &meter).await?;
                    let second = json!({"kind":"pack","operation":self.operation,"base":self.base,"index":index+1,"changes":changes});
                    let (left, right) =
                        tokio::join!(self.project.call(first), self.project.call(second));
                    (left, Some((next, right)))
                } else {
                    (self.project.call(first).await, None)
                };
                for (at, receipt) in std::iter::once((end, left)).chain(right) {
                    self.accept_pack(at, &receipt?, &meter)?;
                }
            } else {
                let receipt = self
                    .project
                    .call(json!({"kind":"stage","operation":self.operation,
                    "previous":self.progress.previous,"changes":changes,"base":self.base}))
                    .await?;
                self.progress.previous = Some(token(&receipt, "token")?);
                self.accept(end, &meter)?;
            }
        }
        if let Some(packs) = &self.progress.packs
            && self.progress.previous.is_none()
        {
            meter.emit(self, Phase::Seal)?;
            let result = self
                .project
                .call(json!({
                    "kind":"seal", "operation":self.operation, "base":self.base, "packs":packs
                }))
                .await?;
            let seal = token(&result, "token")?;
            ensure!(
                ledger::valid(&seal) && ledger::valid(&token(&result, "root")?),
                "Invalid seal."
            );
            self.progress.previous = Some(seal);
            self.save()?;
        }
        meter.emit(self, Phase::Publish)
    }

    fn accept_pack(&mut self, end: usize, receipt: &Value, meter: &Meter<'_>) -> Result<()> {
        let pack = token(receipt, "pack")?;
        ensure!(ledger::valid(&pack), "Invalid pack receipt.");
        self.progress
            .packs
            .as_mut()
            .context("Missing pack checkpoint.")?
            .push(pack);
        self.progress.outstanding.remove(0);
        self.accept(end, meter)
    }

    fn accept(&mut self, end: usize, meter: &Meter<'_>) -> Result<()> {
        self.progress.at = end;
        self.progress.parts.clear();
        self.save()?;
        meter.emit(self, Phase::Upload)
    }
}
