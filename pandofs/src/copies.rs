//! Private read-only pins and writable scratch copies. Neither can publish.
//! Only a reserved PandoReplica can return command edits to the Working Tree.
use std::os::unix::fs::MetadataExt;
use std::path::PathBuf;

use anyhow::Result;
use anyhow::ensure;
use pandofs::format::BlobId;
use pandofs::format::RevisionId;
use pandofs::replica;
use pandofs::revisions::History;
use pandofs::store::Local;
use serde::Deserialize;
use serde_json::Value;
use serde_json::json;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Copy {
    root: PathBuf,
    tree: String,
    revision: RevisionId,
    overlay: bool,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Binding {
    replica: String,
    device: String,
    inode: String,
}

impl Copy {
    fn state(&self) -> PathBuf {
        self.root.join("state")
    }

    pub fn attach(
        &self,
        store: &replica::Repository,
        seconds: Option<u64>,
        since: Option<BlobId>,
    ) -> Result<Value> {
        History::load(store, since)?;
        let pin = replica::attach(
            &self.state(),
            "pin",
            &self.tree,
            store,
            Some(self.revision),
            seconds,
        )?;
        if self.overlay {
            // Work from the verified cache. A later remote change cannot
            // affect the build, even between attachment and this restore.
            let cache = Local::open_unencrypted(&self.state())?;
            pandofs::restore(&cache, pin.local, &self.root.join("work"))?;
        }
        self.status(None, false)
    }

    pub fn status(&self, binding: Option<&Binding>, release: bool) -> Result<Value> {
        let pin = replica::status(&self.state())?;
        ensure!(
            pin.tree == self.tree
                && pin.pinned
                && pin.applied == self.revision
                && pin.base == self.revision
                && pin.pending.is_empty()
                && pin.writer.is_none()
                && pin.directory == self.root.join("pin"),
            "different pin"
        );
        let directory = if self.overlay {
            self.root.join("work")
        } else {
            pin.directory
        };
        let meta = directory.symlink_metadata()?;
        ensure!(meta.is_dir(), "invalid copy");
        let device = meta.dev().to_string();
        let inode = meta.ino().to_string();
        if let Some(b) = binding {
            ensure!(
                b.replica == pin.replica && b.device == device && b.inode == inode,
                "replaced copy"
            );
        } else {
            ensure!(!pin.dirty && !pin.detached && !release, "inactive pin");
        }
        let dirty = pin.dirty
            || (self.overlay && pandofs::preview(&directory, &[])?.snapshot.root != pin.local);
        if release && !pin.detached {
            // No writable binding, no publication queue and no disposal.
            replica::detach(&self.state())?;
        }
        Ok(
            json!({"binding":{"replica":pin.replica,"device":device,"inode":inode},
            "expires":pin.expires,"dirty":dirty,"released":pin.detached||release,"tampered":pin.dirty}),
        )
    }
}
