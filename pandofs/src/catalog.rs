//! A Working Tree and its private Project record are created together.
//! Only the trusted supervisor reads the latter. An immutable slot for the
//! default fences concurrent importers even if their SQLite caches differ.
use std::path::Path;

use anyhow::Context;
use anyhow::Result;
use anyhow::ensure;
use pandofs::format::BlobId;
use pandofs::format::DirectoryId;
use pandofs::format::Node;
use pandofs::revisions::Change;
use pandofs::revisions::History;
use pandofs::revisions::Proposal;
use pandofs::store::PublicationStore;
use pandofs::store::read_verified_blob;
use serde::Deserialize;
use serde::Serialize;
use serde_json::Value;
use serde_json::json;

#[derive(Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "lowercase")]
pub enum Role {
    Default,
    Alternative,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Slot {
    pub project: String,
    pub role: Role,
    pub tree: String,
    pub metadata: DirectoryId,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Record {
    version: u8,
    project: String,
    role: Role,
    tree: String,
    provenance: Value,
}

fn prefix(project: &str) -> String {
    format!("weave-{}-", BlobId::hash(project.as_bytes()))
}

impl Slot {
    fn key(&self) -> String {
        let name = match self.role {
            Role::Default => "default",
            Role::Alternative => &self.tree,
        };
        format!("{}{name}", prefix(&self.project))
    }

    pub fn creation(&self, root: DirectoryId) -> Result<Proposal> {
        ensure!(
            self.tree.len() == 36
                && self
                    .tree
                    .bytes()
                    .all(|c| c.is_ascii_hexdigit() || c == b'-'),
            "invalid Working Tree"
        );
        let create = |tree, root| Change {
            tree,
            root,
            base: None,
            source: None,
        };
        Proposal::new(
            format!("import-{}", self.tree),
            vec![
                create(self.tree.clone(), root),
                create(self.key(), self.metadata),
            ],
        )
    }

    pub fn upload(&self, store: &dyn PublicationStore, directory: &Path) -> Result<()> {
        let preview = pandofs::preview(directory, &[])?;
        ensure!(preview.snapshot.root == self.metadata, "metadata changed");
        pandofs::import(directory, &preview, store)?;
        let record = read_record(store, self.metadata)?;
        ensure!(
            record.tree == self.tree && record.role == self.role && record.project == self.project,
            "wrong registration"
        );
        Ok(())
    }
}

fn read_record(store: &dyn PublicationStore, root: DirectoryId) -> Result<Record> {
    let snapshot = pandofs::inspect(store, root)?;
    let Some(Node::File { id, .. }) = snapshot
        .items
        .iter()
        .find(|item| item.path == "record.json")
        .map(|item| &item.node)
    else {
        anyhow::bail!("missing Project record")
    };
    let record: Record = serde_json::from_slice(&read_verified_blob(store, *id, 64 << 10)?)?;
    ensure!(record.version == 1, "unsupported Project record");
    Ok(record)
}

pub fn refresh(
    store: &dyn PublicationStore,
    project: &str,
    since: Option<BlobId>,
) -> Result<Value> {
    let history = History::load(store, since)?;
    let prefix = prefix(project);
    let mut rows = Vec::new();
    let mut default = false;
    for (key, head) in history
        .heads()
        .iter()
        .filter(|(key, _)| key.starts_with(&prefix))
    {
        let meta = history.revision(*head)?;
        let record = read_record(store, meta.change.root)?;
        ensure!(record.project == project, "wrong Project");
        let slot = Slot {
            project: record.project,
            role: record.role,
            tree: record.tree,
            metadata: meta.change.root,
        };
        ensure!(slot.key() == *key, "wrong registration");
        let receipt = history
            .receipt(&meta.operation)
            .context("missing receipt")?;
        let initial = receipt
            .revisions
            .get(&slot.tree)
            .context("missing initial revision")?;
        let root = history.revision(*initial)?.change.root;
        let expected = slot.creation(root)?;
        ensure!(
            receipt.operation == expected.operation
                && receipt.proposal == BlobId::hash(&expected.encode()?)
                && receipt.revisions.get(key) == Some(head),
            "invalid creation receipt"
        );
        default |= slot.role == Role::Default;
        rows.push(json!({"slot":slot,"root":root,"revision":initial,"proposal":receipt.proposal,"provenance":record.provenance}));
    }
    ensure!(rows.is_empty() || default, "missing default Working Tree");
    Ok(json!({"state":history.state(),"rows":rows}))
}

/// Restore exactly the selected revision and its original, out-of-band
/// Git base. Never take data from the caller's currently attached directory.
pub fn export_checkout(
    store: &dyn PublicationStore,
    slot: &Slot,
    revision: pandofs::format::RevisionId,
    since: Option<BlobId>,
    destination: &Path,
) -> Result<()> {
    let history = History::load(store, since)?;
    let version = history.revision(revision)?;
    ensure!(
        !version.conflicted() && version.change.tree == slot.tree,
        "not a clean revision of this Working Tree"
    );
    let key = slot.key();
    let meta = history.revision(
        *history
            .heads()
            .get(&key)
            .context("missing Project record")?,
    )?;
    ensure!(
        meta.change.root == slot.metadata && meta.operation == format!("import-{}", slot.tree),
        "wrong Git base"
    );
    let companion = pandofs::inspect(store, slot.metadata)?;
    ensure!(
        companion.items.len() == 3
            && companion
                .items
                .iter()
                .all(|item| matches!(item.node, Node::File { .. })
                    && matches!(item.path.as_str(), "record.json" | "git.json" | "base.pack")),
        "no approved Git base"
    );
    let snapshot = pandofs::inspect(store, version.change.root)?;
    ensure!(
        !snapshot.items.iter().any(|item| item
            .path
            .split('/')
            .any(|part| part.eq_ignore_ascii_case(".git"))),
        "unexpected Git metadata"
    );
    pandofs::restore(store, slot.metadata, &destination.join("archive"))?;
    pandofs::restore(store, version.change.root, &destination.join("checkout"))
}

/// Restore by publishing a new revision. The old head remains its parent.
/// Repeating the original intent after a lost reply returns its first receipt.
pub fn restore_revision(
    store: &dyn PublicationStore,
    tree: String,
    source: pandofs::format::RevisionId,
    expected: pandofs::format::RevisionId,
    operation: String,
    since: Option<BlobId>,
) -> Result<Value> {
    let history = History::load(store, since)?;
    let prior = history.revision(source)?;
    ensure!(
        !prior.conflicted() && prior.change.tree == tree,
        "invalid source revision"
    );
    let proposal = Proposal::new(
        operation,
        vec![Change {
            tree: tree.clone(),
            root: prior.change.root,
            base: Some(expected),
            source: Some(source),
        }],
    )?;
    let receipt = pandofs::revisions::publish(store, &proposal, history.state())?;
    Ok(json!(receipt.revisions[&tree]))
}
