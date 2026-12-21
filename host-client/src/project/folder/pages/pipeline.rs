//! Until every page is ready the durable prefix remains unchanged. Page
//! indices, part indices and probe digests refer to the immutable plan.
//! Never use completion order to infer which split file owns a receipt.
use std::collections::BTreeMap;
use std::collections::VecDeque;
use std::ops::Range;

use anyhow::Context as _;
use anyhow::Result;
use anyhow::ensure;
use serde::Deserialize;
use serde::Serialize;
use serde_json::json;

use super::BLOCK;
use super::Change;
use super::Meter;
use super::Remote;
use super::Transfer;
use super::ledger;
use super::token;
use crate::project::upload::WINDOW;
use crate::project::upload::Window;

const STRIDE: u32 = 128;

#[derive(Default, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(in crate::project::folder) struct Pending {
    parts: BTreeMap<usize, String>,
    digest: Option<String>,
    pack: Option<String>,
}

fn split(changes: &[Change<'_>], remote: &Remote) -> usize {
    match changes {
        [Change::Save(local)] if changes[0].size(remote) > BLOCK as u64 => local.parts.len(),
        _ => 0,
    }
}

impl Transfer<'_> {
    // Convert any old unconfirmed pair on first use. The first pending
    // page alone could have a partial split file on those versions.
    fn upgrade(&mut self, first: usize, end: usize) -> Result<()> {
        let p = &mut self.progress;
        if !p.parts.is_empty() || !p.outstanding.is_empty() {
            ensure!(
                p.pending.is_empty() && p.outstanding.len() <= 2,
                "Mixed upload checkpoints."
            );
            for (i, digest) in p.outstanding.drain(..).enumerate() {
                p.pending.entry(first + i).or_default().digest = Some(digest);
            }
            if !p.parts.is_empty() {
                p.pending.entry(first).or_default().parts = p.parts.drain(..).enumerate().collect();
            }
        }
        ensure!(
            p.pending.keys().all(|i| (first..end).contains(i)),
            "Invalid upload checkpoint."
        );
        Ok(())
    }

    fn account(
        &self,
        first: usize,
        plan: &[Range<usize>],
        meter: &mut Meter<'_>,
        resumed: bool,
    ) -> Result<()> {
        let mut files = self.progress.at as u64;
        let mut bytes = meter.offsets[self.progress.at];
        for (&index, row) in &self.progress.pending {
            let range = &plan[index - first];
            let size = meter.offsets[range.end] - meter.offsets[range.start];
            if row.pack.is_some() {
                files += range.len() as u64;
                bytes += size;
            } else {
                for part in row.parts.keys() {
                    bytes += size.saturating_sub((part * BLOCK) as u64).min(BLOCK as u64);
                }
            }
        }
        if resumed {
            meter.counts.resumed_files = files;
            meter.counts.resumed_bytes = bytes;
        }
        meter.counts.completed_files = files;
        meter.counts.completed_bytes = bytes;
        self.project.tracker.sample(meter.counts)
    }

    pub(super) async fn pipeline(
        &mut self,
        queue: &[Change<'_>],
        remote: &Remote,
        ends: Vec<usize>,
        meter: &mut Meter<'_>,
    ) -> Result<()> {
        let first = self
            .progress
            .packs
            .as_ref()
            .context("Missing packed checkpoint.")?
            .len();
        let mut start = self.progress.at;
        let plan: Vec<_> = ends
            .into_iter()
            .map(|end| {
                let range = start..end;
                start = end;
                range
            })
            .collect();
        self.upgrade(first, first + plan.len())?;
        let mut todo = VecDeque::new();
        for (offset, range) in plan.iter().enumerate() {
            let index = first + offset;
            let page = &queue[range.clone()];
            let n = split(page, remote);
            let saved = self.progress.pending.entry(index).or_default();
            ensure!(
                saved
                    .parts
                    .iter()
                    .all(|(i, v)| *i < n && !v.is_empty() && v.len() <= 8192)
                    && (saved.pack.is_none() || saved.digest.is_some()),
                "Invalid split checkpoint."
            );
            if let Some(digest) = &saved.digest {
                let parts = saved.parts.values().cloned().collect::<Vec<_>>();
                ensure!(
                    parts.len() == n && *digest == Self::digest(page, remote, &parts)?,
                    "Pending upload changed."
                );
                if saved.pack.is_none() {
                    // A missing early page says nothing about subsequent
                    // pages. Probe every uncertain receipt independently.
                    let response = self
                        .project
                        .call(json!({"kind":"probePack","operation":self.operation,
                        "base":self.base,"index":index,"digest":digest}))
                        .await?;
                    if !response.get("pack").is_some_and(serde_json::Value::is_null) {
                        saved.pack = Some(token(&response, "pack")?);
                    }
                }
                if let Some(pack) = &saved.pack {
                    ensure!(ledger::valid(pack), "Invalid pack receipt.");
                    continue;
                }
            }
            if saved.parts.len() == n {
                todo.push_back((index, None));
            } else {
                todo.extend(
                    (0..n)
                        .filter(|i| !saved.parts.contains_key(i))
                        .map(|i| (index, Some(i))),
                );
            }
        }
        self.account(first, &plan, meter, true)?;
        let mut window = Window::default();
        let limit = if self.project.direct.is_some() {
            WINDOW
        } else {
            2
        };
        let result: Result<()> = async {
            while window.len() > 0 || !todo.is_empty() {
                while window.len() < limit {
                    let Some((index, part)) = todo.pop_front() else {
                        break;
                    };
                    let changes = &queue[plan[index - first].clone()];
                    let slot = index as u32 * STRIDE;
                    if let Some(i) = part {
                        let [Change::Save(file)] = changes else {
                            anyhow::bail!("Invalid split page.")
                        };
                        let (request, bytes) = self.part(file, i, meter)?;
                        window.submit(self.project, slot + 1 + i as u32, request, bytes)?;
                    } else {
                        let row = self
                            .progress
                            .pending
                            .get_mut(&index)
                            .context("Missing pending page.")?;
                        let parts = row.parts.values().cloned().collect::<Vec<_>>();
                        row.digest = Some(Self::digest(changes, remote, &parts)?);
                        let (entries, body) = self.entries(changes, remote, meter, &parts)?;
                        // Save the exact digest before the first byte can
                        // leave the machine. A crash needs only a probe.
                        self.save()?;
                        let page = json!({"kind":"pack","operation":self.operation,"base":self.base,
                            "index":index,"changes":entries});
                        window.submit(self.project, slot, page, body)?;
                    }
                }
                let (slot, response) = window.reap().await?;
                let index = (slot / STRIDE) as usize;
                let row = self
                    .progress
                    .pending
                    .get_mut(&index)
                    .context("Invalid upload slot.")?;
                if slot % STRIDE == 0 {
                    let pack = token(&response, "pack")?;
                    ensure!(ledger::valid(&pack), "Invalid pack receipt.");
                    row.pack = Some(pack);
                } else {
                    let part = (slot % STRIDE - 1) as usize;
                    ensure!(
                        row.parts.insert(part, token(&response, "part")?).is_none(),
                        "Duplicate part receipt."
                    );
                    if row.parts.len() == split(&queue[plan[index - first].clone()], remote) {
                        todo.push_front((index, None));
                    }
                }
                self.save()?;
                self.account(first, &plan, meter, false)?;
            }
            Ok(())
        }
        .await;
        window.settle().await;
        result?;
        let packs = self
            .progress
            .packs
            .as_mut()
            .context("Missing packed checkpoint.")?;
        for row in std::mem::take(&mut self.progress.pending).into_values() {
            packs.push(row.pack.context("Incomplete packed upload.")?);
        }
        ensure!(
            packs.len() == first + plan.len(),
            "Incomplete packed selection."
        );
        self.progress.at = queue.len();
        self.save()
    }
}
