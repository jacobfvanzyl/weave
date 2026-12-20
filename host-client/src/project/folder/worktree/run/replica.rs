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

    fn engine(&self, request: Value) -> Result<Value> {
        self.verify()?;
        let r = self.replica()?;
        ensure!(ledger::valid(&r.id), "Invalid attachment identity.");
        let root = &self.local.root;
        let state = root.with_file_name(format!(".weave-sync-{}", &r.id[..32]));
        let index = Checkout::index_id(root)?;
        let meta = scan::root_file(root)?.metadata()?;
        let (mut uploads, extra) = scan::worktree_paths(root)?;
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
            private,
        };
        // Edits to working bytes are reconciled by PandoFS. A change to
        // Git's selection requires a fresh scan before another transfer.
        let verify = || -> Result<()> {
            self.verify()?;
            ensure!(
                Checkout::index_id(root)? == index,
                "Git index changed during sync. Resume the original request."
            );
            Ok(())
        };
        verify()?;
        let report = engine.run(&self.project, request, verify, |reply| {
            receiving.record(reply, &engine.uploads)
        })?;
        verify()?;
        Ok(report)
    }

    pub(super) fn clean(&self, base: &Base) -> Result<bool> {
        let status = self.engine(json!({"kind":"status"}))?;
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
            self.engine(json!({"kind":"attach","base":self.replica()?.initial,"mode":"match","filter":scan::rules()?}))?;
            self.record
                .replica
                .as_mut()
                .context("Missing replica.")?
                .attached = true;
            self.save()?;
        }
        Ok(())
    }

    // Keep the one-way publisher's baseline in step with verified syncs.
    // A local edit while this scan is in flight forces another pass.
    fn remember(&mut self, base: &Base) -> Result<bool> {
        let scan = Checkout::tracked(&self.local.root)?;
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
        self.attach(&current)?;
        // Recovery can consume a whole engine pass. Bound catch-up if
        // another writer keeps editing instead of chasing a moving head.
        for pass in 0..3 {
            let action = choice.take().unwrap_or_else(
                || json!({"kind":"sync","treeHint":self.project.id(),"browse":true}),
            );
            let report = self.engine(action)?;
            match report["state"].as_str() {
                Some("clean") => {
                    let base = Base::checked(report["base"].clone())?;
                    if self.remember(&base)?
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
