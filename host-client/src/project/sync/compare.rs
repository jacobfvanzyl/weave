//! Only a registered and still-current conflict can release text to the
//! native view. The caller supplies neither a path nor a remote revision.
use std::io::Read as _;

use anyhow::Context as _;
use anyhow::Result;
use anyhow::ensure;
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use serde_json::Value;
use serde_json::json;

use super::super::Project;
use super::super::folder;
use super::super::folder::Entry;
use super::super::hash;
use super::super::ledger;
use super::engine;
use super::guard::Gate;
use super::registry;
use super::registry::Pair;
use super::selection::Review;

const TEXT_LIMIT: u64 = 256 << 10;
const STALE: &str = "A conflict version changed. Sync again to refresh this review.";

fn text(entry: &Entry, bytes: Vec<u8>) -> Result<Value> {
    ensure!(
        bytes.len() as u64 == entry.size && hash(&bytes) == entry.id,
        STALE
    );
    Ok(json!(
        String::from_utf8(bytes).ok().filter(|s| !s
            .chars()
            .any(|c| c.is_control() && !matches!(c, '\n' | '\r' | '\t')))
    ))
}

pub(super) fn read(project: &Project, attachment: &str, version: &str) -> Result<Value> {
    ensure!(ledger::valid(version), "Select the current conflict.");
    let review = Review::read(project, attachment)?;
    let _guard = ledger::lock(&registry::dir()?, attachment)?;
    let pair = Pair::load(project, attachment)?;
    ensure!(!pair.detached, "Select the active folder.");
    let status = engine::run(project, attachment, &review, json!({"kind":"status"}))?;
    let current = status["conflicts"]
        .as_array()
        .and_then(|xs| xs.iter().find(|c| c["id"] == version))
        .context(STALE)?;
    let base: folder::Base = serde_json::from_value(status["head"].clone())?;
    let rt = tokio::runtime::Handle::current();
    let mut gate = Gate::new(project, &review, attachment)?;
    let mut detail = json!({"kind":"comparison","attachment":attachment,"project":project.id(),"conflict":current,
        "macText":null,"projectText":null,"base":base});
    if let Some(local) = serde_json::from_value::<Option<Entry>>(current["local"].clone())?
        && local.size <= TEXT_LIMIT
    {
        let file = folder::scan::reopen(&review.root, &local)?;
        let mut bytes = Vec::new();
        file.take(TEXT_LIMIT + 1).read_to_end(&mut bytes)?;
        detail["macText"] = text(&local, bytes)?;
    }
    if let Some(remote) = serde_json::from_value::<Option<Entry>>(current["remote"].clone())?
        && remote.size <= TEXT_LIMIT
    {
        let page = rt.block_on(gate.call(json!({"kind":"readFiles","base":base,
           "requests":[{"path":remote.path,"id":remote.id,"offset":0,"length":remote.size}]})))?;
        let body = &page[0];
        ensure!(
            body["path"] == remote.path
                && body["id"] == remote.id
                && body["offset"] == 0
                && body["executable"] == remote.executable
                && body["size"] == remote.size,
            STALE
        );
        detail["projectText"] = text(
            &remote,
            STANDARD.decode(body["data"].as_str().context(STALE)?)?,
        )?;
    }
    ensure!(rt.block_on(folder::head(project))? == base, STALE);
    project.still_paired()?;
    Ok(detail)
}
