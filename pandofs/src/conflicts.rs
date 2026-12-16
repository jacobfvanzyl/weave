//! Recovery belongs to the Working Tree owner. A Computer with the original
//! directory or replica journal need not be online, or even still exist.
use anyhow::Context;
use anyhow::Result;
use anyhow::ensure;
use pandofs::edits;
use pandofs::format::BlobId;
use pandofs::format::Node;
use pandofs::format::RevisionId;
use pandofs::revisions;
use pandofs::revisions::History;
use pandofs::revisions::Reconciliation;
use pandofs::revisions::Side;
use pandofs::store::PublicationStore;
use serde::Deserialize;
use serde_json::Value;
use serde_json::json;

#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Variant {
    Base,
    Local,
    Remote,
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase", deny_unknown_fields)]
pub enum Request {
    Review {
        revision: Option<RevisionId>,
    },
    Read {
        revision: RevisionId,
        variant: Variant,
        path: String,
        offset: u64,
        length: usize,
    },
    Resolve {
        revision: RevisionId,
        take: Side,
    },
}

pub fn run(
    store: &dyn PublicationStore,
    tree: &str,
    since: Option<BlobId>,
    request: Request,
) -> Result<Value> {
    if let Request::Resolve { revision, take } = request {
        // PandoFS fences a resolution against this exact unresolved head.
        let receipt = revisions::resolve(store, tree, revision, take, since)?;
        return Ok(json!({"revision":receipt.revisions.get(tree).context("missing resolution")?}));
    }
    let history = History::load(store, since)?;
    let head = *history.heads().get(tree).context("unknown tree")?;
    let revision = match &request {
        Request::Review { revision: None } if !history.revision(head)?.conflicted() => {
            return Ok(Value::Null);
        }
        Request::Review { revision } => revision.unwrap_or(head),
        Request::Read { revision, .. } => *revision,
        Request::Resolve { .. } => unreachable!(),
    };
    ensure!(
        history.revision(revision)?.change.tree == tree,
        "wrong tree"
    );
    let conflict = revisions::conflict(store, &history, revision)?;
    if let Request::Read {
        variant,
        path,
        offset,
        length,
        ..
    } = request
    {
        // Neither a blob ID nor a directory ID supplied by a caller is authority.
        let root = match variant {
            Variant::Local => conflict.local,
            Variant::Remote => conflict.remote,
            Variant::Base => conflict.base,
        };
        let entry = pandofs::inspect(store, root)?
            .items
            .into_iter()
            .find(|item| item.path == path)
            .context("absent path")?;
        let Node::File { id, size, .. } = entry.node else {
            anyhow::bail!("expected regular file")
        };
        ensure!(
            length <= edits::MAX_TRANSFER && offset <= size,
            "invalid range"
        );
        let count = (length as u64).min(size - offset) as usize;
        return Ok(json!({"size":size,"bytes":edits::range(store,id,size,offset,count)?}));
    }
    // A delayed owner can recover the exact decision without repeating it,
    // even if an unrelated save has since advanced the tree.
    let mut review = serde_json::to_value(conflict)?;
    review["resolution"] = if head == revision {
        Value::Null
    } else {
        let child = history
            .history(tree)?
            .into_iter()
            .find(|r| r.change.base == Some(revision))
            .context("missing resolution")?;
        let Some(Reconciliation::Resolve { take }) = child.reconciliation.as_ref() else {
            anyhow::bail!("unresolved history")
        };
        json!({"revision":child.id,"take":take})
    };
    Ok(review)
}
