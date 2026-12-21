//! Drive exactly one PandoFS attachment per worktree. Files returned by a
//! command participate in subsequent syncs without a Git add. Other new
//! untracked files are private, including ones created during a command.
use std::collections::BTreeSet;
use std::io::Read as _;
use std::os::unix::fs::MetadataExt as _;

use anyhow::Context as _;
use anyhow::Result;
use anyhow::ensure;
use serde::Deserialize;
use serde::Serialize;
use serde_json::Value;
use serde_json::json;
use sha2::Digest as _;
use sha2::Sha256;

use super::Base;
use super::Checkout;
use super::Context;
use super::downloads::Downloads;
use super::hash;
use super::random;
use super::scan;
use super::sync;
use crate::project::folder::Entry;
use crate::project::ledger;

#[derive(Serialize, Deserialize)]
pub(in crate::project::folder::worktree) struct Replica {
    id: String,
    initial: Base,
    attached: bool,
    outputs: BTreeSet<String>,
}

// An interrupted no-replace install can leave new files on disk. Recover
// only the exact anticipated bytes and mode. Never silently adopt another
// untracked file just because its name appears in the remote manifest.
fn returned(local: &Checkout, entry: &Entry) -> Result<bool> {
    let Ok(mut file) = scan::reopen(&local.root, entry) else {
        return Ok(false);
    };
    let mut digest = Sha256::new();
    let bytes = std::io::copy(&mut (&mut file).take(entry.size + 1), &mut digest)?;
    Ok(bytes == entry.size && format!("{:x}", digest.finalize()) == entry.id)
}

impl Context {
    fn replica(&self) -> Result<&Replica> {
        self.record
            .replica
            .as_ref()
            .context("Missing worktree replica.")
    }

    fn incoming(&self) -> Result<Downloads> {
        Downloads::open(&self.local.state.with_extension("incoming"))
    }

    fn engine(&self, request: Value, opening: Option<&Base>) -> Result<(Value, String)> {
        self.verify()?;
        let r = self.replica()?;
        ensure!(ledger::valid(&r.id), "Invalid attachment identity.");
        let root = &self.local.root;
        let state = root.with_file_name(format!(".weave-sync-{}", &r.id[..32]));
        let index = Checkout::index_id(root)?;
        let meta = scan::root_file(root)?.metadata()?;
        let (tracked, extra) = scan::worktree_paths(root)?;
        let mut uploads = tracked.clone();
        let mut private = BTreeSet::new();
        let mut receiving = self.incoming()?;
        for path in extra {
            if r.outputs.contains(&path)
                || match receiving.expected.get(&path) {
                    Some(file) => returned(&self.local, file)?,
                    None => false,
                }
            {
                uploads.insert(path);
            } else {
                private.insert(path);
            }
        }
        // A new Project starts with an empty revision. Match that empty
        // selection once, then admit the tracked files as local additions.
        if request["kind"] == "attach" && r.initial.revision == 1 {
            private.extend(uploads.iter().cloned());
        }
        let engine = sync::Worktree {
            root,
            state: &state,
            id: &r.id,
            identity: (meta.dev(), meta.ino()),
            uploads,
            tracked,
            private,
        };
        // Edits to working bytes are reconciled by PandoFS. A change to
        // Git's selection requires a fresh scan before another transfer.
        let expected = index.clone();
        let checkout = root.to_owned();
        let id = self.local.id.clone();
        let branch = self.attempt()?.branch.clone();
        let verify = move || -> Result<()> {
            Self::verify_checkout(&checkout, &id, &branch)?;
            ensure!(
                Checkout::index_id(&checkout)? == expected,
                "Git index changed during sync. Resume the original request."
            );
            Ok(())
        };
        verify()?;
        let report = engine.run(
            &self.project,
            request,
            opening.map(|b| json!(b)),
            verify.clone(),
            |reply| receiving.record(reply, &engine.uploads),
        )?;
        verify()?;
        Ok((report, index))
    }

    pub(super) fn clean(&self, base: &Base) -> Result<bool> {
        let (status, _) = self.engine(json!({"kind":"status"}), None)?;
        Ok(status["state"] == "clean" && status["base"] == json!(base))
    }

    fn attach(&mut self, current: &Base) -> Result<()> {
        if self.record.replica.is_none() {
            let initial = self.rt.block_on(super::super::upgrade(
                &self.local,
                &self.record,
                &self.project,
                current,
            ))?;
            self.record.replica = Some(Replica {
                id: hash(format!(
                    "{} {} {}",
                    self.local.id,
                    self.project.id(),
                    random()?
                )),
                initial,
                attached: false,
                outputs: BTreeSet::new(),
            });
            self.save()?;
        }
        if !self.replica()?.attached {
            // Upgrading a one-way checkout may have published between open
            // and attach. Only reuse the authenticated head for that exact
            // base. Otherwise ask again before checking the manifest.
            let initial = &self.replica()?.initial;
            self.engine(
                json!({"kind":"attach","base":initial,"mode":"match","filter":scan::rules()?}),
                (initial == current).then_some(current),
            )?;
            self.record
                .replica
                .as_mut()
                .context("Missing replica.")?
                .attached = true;
            self.save()?;
        }
        Ok(())
    }

    // A clean inventory is the exact final scan that matched PandoFS's
    // common revision. Intersect it with this checkout's paths. Never put
    // generated outputs in the one-way publisher's deletion baseline.
    fn remember_inventory(&mut self, base: &Base, report: &mut Value, index: &str) -> Result<bool> {
        let (tracked, extras) = scan::worktree_paths(&self.local.root)?;
        let incoming = self.incoming()?;
        let rules = scan::rules()?;
        let r = self.replica()?;
        let mut previous = super::super::Files::new();
        let mut outputs = BTreeSet::new();
        let mut bytes = 0;
        let Value::Array(files) = report["inventory"].take() else {
            anyhow::bail!("Invalid verified inventory.")
        };
        ensure!(
            files.len() <= scan::FILES_LIMIT && report["files"] == files.len(),
            "Incomplete verified inventory."
        );
        for file in files {
            let f: Entry = serde_json::from_value(file)?;
            scan::validate_path(&f.path)?;
            ensure!(
                rules.allows_file(&f.path) && ledger::valid(&f.id) && f.size <= scan::FILE_LIMIT,
                "Invalid file in verified inventory."
            );
            bytes += f.size;
            if tracked.contains(&f.path) {
                ensure!(
                    previous.insert(f.path.clone(), f).is_none(),
                    "Duplicate tracked file."
                );
            } else {
                if !extras.contains(&f.path)
                    || !(r.outputs.contains(&f.path) || incoming.expected.get(&f.path) == Some(&f))
                {
                    return Ok(false);
                }
                ensure!(outputs.insert(f.path), "Duplicate output.");
            }
        }
        ensure!(
            bytes <= scan::TOTAL_LIMIT && report["bytes"] == bytes,
            "Incomplete verified inventory."
        );
        self.verify()?;
        ensure!(
            Checkout::index_id(&self.local.root)? == index,
            "Git index changed during sync. Resume the original request."
        );
        // Only a clean inventory consisting entirely of tracked files is
        // reusable as the full manifest for a subsequent upload-only request.
        let complete = outputs.is_empty().then(|| base.clone());
        if r.outputs == outputs
            && self.record.complete == complete
            && self.record.previous == previous
        {
            incoming.clear()?;
            return Ok(true);
        }
        self.record
            .replica
            .as_mut()
            .context("Missing replica.")?
            .outputs = outputs;
        self.record.complete = complete;
        self.record.previous = previous;
        self.save()?;
        incoming.clear()?;
        Ok(true)
    }

    // Keep the one-way publisher's baseline in step with verified syncs.
    // A local edit while this scan is in flight forces another pass.
    fn remember(&mut self, base: &Base, report: &mut Value, index: &str) -> Result<bool> {
        if report.get("inventory").is_some() && report["head"] == report["base"] {
            return self.remember_inventory(base, report, index);
        }
        let scan = Checkout::tracked(&self.local.root, &self.local.id)?;
        self.project.tracker.scanned(scan.reads);
        let incoming = self.incoming()?;
        if !self.clean(base)? {
            return Ok(false);
        }
        let r = self.record.replica.as_mut().context("Missing replica.")?;
        r.outputs = scan
            .untracked
            .into_iter()
            .filter(|path| r.outputs.contains(path) || incoming.expected.contains_key(path))
            .collect();
        self.record.complete = None;
        self.record.previous = scan
            .files
            .into_iter()
            .map(|f| (f.entry.path.clone(), f.entry))
            .collect();
        self.save()?;
        incoming.clear()?;
        Ok(true)
    }

    pub(super) fn reconcile(&mut self, current: Base, mut choice: Option<Value>) -> Result<Value> {
        let mut opening = self
            .record
            .replica
            .as_ref()
            .is_some_and(|r| r.attached)
            .then_some(&current);
        self.attach(&current)?;
        // Recovery can consume a whole engine pass. Bound catch-up if
        // another writer keeps editing instead of chasing a moving head.
        for pass in 0..3 {
            let action = choice.take().unwrap_or_else(
                || json!({"kind":"sync","treeHint":self.project.id(),"browse":true}),
            );
            // The open (or post-command read) and the first sync refer to
            // the same observation. Never reuse it after recovery or on a
            // later pass. Always re-read head before returning clean.
            let observed = opening.take().filter(|_| action["kind"] == "sync");
            let (mut report, index) = self.engine(action, observed)?;
            match report["state"].as_str() {
                Some("clean") => {
                    let base = Base::checked(report["base"].clone())?;
                    if self.remember(&base, &mut report, &index)?
                        && self.rt.block_on(super::super::head(&self.project))? == base
                    {
                        return Ok(report);
                    }
                }
                Some("pending" | "dirty") => {}
                _ => return Ok(report),
            }
            if pass == 2 {
                return Ok(json!({"state":"dirty","base":report["base"],"head":report["head"]}));
            }
        }
        unreachable!()
    }
}
