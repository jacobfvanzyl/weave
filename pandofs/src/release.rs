//! The PandoFS journal retires a writer at release. Only this last handoff
//! may be replayed after that, before a new writer replaces it. The store
//! and the native journal remain authoritative for content and publication.
use std::fs::File;
use std::path::Path;

use anyhow::Result;
use anyhow::ensure;
use pandofs::format::RevisionId;
use pandofs::replica::LiveWriter;
use pandofs::replica::Pending;
use pandofs::replica::Status;
use pandofs::replica::Writer;
use serde::Deserialize;
use serde::Serialize;
use serde::de::DeserializeOwned;
use tempfile::NamedTempFile;

const NAME: &str = "weave-release.json";

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Release<W = Writer> {
    writer: W,
    pub pending: Option<Pending>,
    pub published: Option<RevisionId>,
}

fn same(a: &Pending, b: &Pending) -> bool {
    a.operation == b.operation && a.root == b.root
}

impl<W: Serialize + DeserializeOwned + PartialEq> Release<W> {
    fn save(&self, state: &Path) -> Result<()> {
        let mut temp = NamedTempFile::new_in(state)?;
        serde_json::to_writer(&mut temp, self)?;
        temp.as_file().sync_all()?;
        temp.persist(state.join(NAME))?;
        File::open(state)?.sync_all()?;
        Ok(())
    }

    pub fn load(state: &Path, writer: &W) -> Result<Self> {
        let saved: Self = serde_json::from_reader(File::open(state.join(NAME))?)?;
        ensure!(&saved.writer == writer, "superseded writer");
        Ok(saved)
    }
}

impl Release {
    pub fn capture(state: &Path, writer: Writer, current: &Status) -> Result<Self> {
        if current.writer.is_none() {
            return Self::load(state, &writer);
        }
        // Save the exact intent while the reservation is still held. Either
        // the writer can retry, or its own durable handoff proves the release.
        let captured = writer.checkpoint(state)?;
        let release = Self {
            writer,
            pending: captured.pending.back().cloned(),
            published: None,
        };
        release.save(state)?;
        let released = release.writer.release(state)?;
        release.check(&released, release.pending.as_ref())?;
        Ok(release)
    }
}

impl Release<LiveWriter> {
    pub fn stopped(state: &Path, writer: LiveWriter, current: &Status) -> Result<Self> {
        if current.live.is_none() {
            return Self::load(state, &writer);
        }
        writer.recover(state)?;
        let captured = writer.checkpoint(state)?;
        let release = Self {
            writer,
            pending: captured.pending.back().cloned(),
            published: None,
        };
        release.save(state)?;
        let released = release.writer.release_after_stop(state)?;
        release.check(&released, release.pending.as_ref())?;
        Ok(release)
    }
}

impl<W: Serialize + DeserializeOwned + PartialEq> Release<W> {
    pub fn check(&self, s: &Status, provided: Option<&Pending>) -> Result<()> {
        ensure!(s.writer.is_none() && s.live.is_none(), "writer remains");
        if let Some(expected) = &self.pending {
            ensure!(
                provided.is_some_and(|p| same(expected, p)),
                "wrong release checkpoint"
            );
        }
        // Local editing must be quiescent until publication. A late save is
        // recoverable local work, never part of this command's final snapshot.
        match s.pending.back() {
            Some(last) => ensure!(
                self.pending.as_ref().is_some_and(|p| same(p, last)) && s.local == last.root,
                "checkpoint changed"
            ),
            None => ensure!(!s.dirty, "changes after release"),
        }
        Ok(())
    }

    pub fn confirm(&mut self, state: &Path, revision: RevisionId) -> Result<()> {
        self.published = Some(revision);
        self.save(state)
    }
}
