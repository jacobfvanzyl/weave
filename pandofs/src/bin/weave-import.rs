//! The trusted import supervisor owns paths and Project policy. Only PandoFS
//! traverses file contents, verifies snapshots and publishes revisions.
use std::env;
use std::io;
use std::path::PathBuf;

use anyhow::Context;
use anyhow::Result;
use anyhow::ensure;
use pandofs::format::BlobId;
use pandofs::format::DirectoryId;
use pandofs::format::RevisionId;
use pandofs::revisions;
use serde::Deserialize;
use serde_json::json;
use weave_replica::catalog;
use weave_replica::catalog::Slot;
use weave_replica::connect;

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "camelCase", deny_unknown_fields)]
enum Request {
    Preview {
        source: PathBuf,
        exclude: Vec<String>,
    },
    Prepare {
        source: PathBuf,
        exclude: Vec<String>,
        approval: String,
        slot: Slot,
        directory: PathBuf,
    },
    Recover {
        slot: Slot,
        root: DirectoryId,
    },
    Publish {
        tree: String,
        proposal: BlobId,
        since: Option<BlobId>,
    },
    ExportCheckout {
        slot: Slot,
        revision: RevisionId,
        destination: PathBuf,
        since: Option<BlobId>,
    },
    Refresh {
        project: String,
        since: Option<BlobId>,
    },
}

fn main() -> Result<()> {
    let mut args = env::args().skip(1);
    ensure!(
        args.next().is_some_and(|m| m == "--unencrypted-dev"),
        "development fixtures only"
    );
    let spec = args.next().context("missing repository")?;
    ensure!(args.next().is_none(), "invalid repository");
    let store = connect(&spec)?;
    let request = serde_json::from_reader(io::stdin().lock())?;
    let result = match request {
        Request::ExportCheckout {
            slot,
            revision,
            destination,
            since,
        } => {
            catalog::export_checkout(&*store, &slot, revision, since, &destination)?;
            json!({"restored":revision})
        }
        Request::Preview { source, exclude } => json!(pandofs::preview(&source, &exclude)?),
        Request::Prepare {
            source,
            exclude,
            approval,
            slot,
            directory,
        } => {
            let preview = pandofs::preview(&source, &exclude)?;
            ensure!(preview.approval == approval, "selection changed");
            pandofs::import(&source, &preview, &*store)?;
            slot.upload(&*store, &directory)?;
            let proposal = slot.creation(preview.snapshot.root)?;
            json!(revisions::prepare(&*store, &proposal)?)
        }
        Request::Recover { slot, root } => {
            let expected = slot.creation(root)?;
            let (id, saved) = revisions::checkpoint(&*store, &expected.operation)?;
            ensure!(saved == expected, "wrong import checkpoint");
            json!(id)
        }
        Request::Refresh { project, since } => catalog::refresh(&*store, &project, since)?,
        Request::Publish {
            tree,
            proposal,
            since,
        } => {
            let receipt = revisions::resume(&*store, &format!("import-{tree}"), proposal, since)?;
            json!(receipt.revisions.get(&tree).context("missing tree")?)
        }
    };
    println!("{result}");
    Ok(())
}
