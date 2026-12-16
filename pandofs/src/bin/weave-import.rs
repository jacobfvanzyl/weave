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
use pandofs::revisions;
use pandofs::revisions::Change;
use pandofs::revisions::Proposal;
use pandofs::store::Local;
use serde::Deserialize;
use serde_json::json;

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
        tree: String,
    },
    Recover {
        tree: String,
        root: DirectoryId,
    },
    Publish {
        tree: String,
        proposal: BlobId,
    },
}

fn creation(tree: String, root: DirectoryId) -> Result<Proposal> {
    Proposal::new(
        format!("import-{tree}"),
        vec![Change {
            tree,
            root,
            base: None,
            source: None,
        }],
    )
}

fn main() -> Result<()> {
    let mut args = env::args_os().skip(1);
    ensure!(
        args.next().is_some_and(|m| m == "--unencrypted-dev"),
        "development fixtures only"
    );
    let repository = PathBuf::from(args.next().context("missing repository")?);
    ensure!(
        repository.is_absolute() && args.next().is_none(),
        "invalid repository"
    );
    let store = Local::open_unencrypted(&repository)?;
    let request = serde_json::from_reader(io::stdin().lock())?;
    let result = match request {
        Request::Preview { source, exclude } => json!(pandofs::preview(&source, &exclude)?),
        Request::Prepare {
            source,
            exclude,
            approval,
            tree,
        } => {
            let preview = pandofs::preview(&source, &exclude)?;
            ensure!(preview.approval == approval, "selection changed");
            pandofs::import(&source, &preview, &store)?;
            let proposal = creation(tree, preview.snapshot.root)?;
            json!(revisions::prepare(&store, &proposal)?)
        }
        Request::Recover { tree, root } => {
            let expected = creation(tree, root)?;
            let (id, saved) = revisions::checkpoint(&store, &expected.operation)?;
            ensure!(saved == expected, "wrong import checkpoint");
            json!(id)
        }
        Request::Publish { tree, proposal } => {
            let receipt = revisions::resume(&store, &format!("import-{tree}"), proposal, None)?;
            json!(receipt.revisions.get(&tree).context("missing tree")?)
        }
    };
    println!("{result}");
    Ok(())
}
