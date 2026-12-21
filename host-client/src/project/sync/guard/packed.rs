//! A new engine replays its entire saved selection before each commit,
//! including after restart. Keep the replay local. No path list, batch
//! envelope, progress callback or Git selection crosses the network.
use anyhow::Context as _;
use anyhow::Result;
use anyhow::ensure;
use serde::Deserialize;
use serde_json::Value;
use serde_json::json;

use super::Gate;
use super::field;
use super::registry;
use super::scan;
use super::token;
use crate::project::folder::Base;
use crate::project::ledger;

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct GuardPage {
    base: Base,
    operation: String,
    token: String,
    paths: Vec<String>,
    delete_count: usize,
    first: bool,
    last: bool,
}

#[derive(Default)]
pub(super) struct Selection {
    pages: Option<GuardPage>,
}

impl Selection {
    fn append(&mut self, mut page: GuardPage, selected: impl Fn(&str) -> Result<()>) -> Result<()> {
        ensure!(
            (1..=512).contains(&page.paths.len())
                && page.delete_count <= page.paths.len()
                && page.paths.iter().map(String::len).sum::<usize>() <= 128 << 10
                && page.base.revision > 0
                && ledger::valid(&page.base.revision_id)
                && ledger::valid(&page.token)
                && page
                    .operation
                    .strip_prefix("sync-")
                    .is_some_and(ledger::valid),
            "Invalid publication selection."
        );
        for (i, path) in page.paths.iter().enumerate() {
            scan::validate_path(path)?;
            if i >= page.delete_count {
                selected(path)?;
            }
        }
        if page.first {
            self.pages = Some(page);
        } else {
            let pending = self
                .pages
                .as_mut()
                .context("Missing initial publication selection.")?;
            ensure!(
                !pending.last
                    && pending.token == page.token
                    && pending.base == page.base
                    && pending.operation == page.operation
                    && (page.delete_count == 0 || pending.delete_count == pending.paths.len())
                    && pending.paths.len() + page.paths.len() <= 262144,
                "Publication selection changed."
            );
            pending.delete_count += page.delete_count;
            pending.paths.append(&mut page.paths);
            pending.last = page.last;
        }
        Ok(())
    }

    pub(super) fn take(&mut self, call: &Value) -> Result<Option<Vec<String>>> {
        let Some(page) = self.pages.take() else {
            return Ok(None);
        };
        ensure!(
            page.last
                && call["operation"] == page.operation
                && call["base"] == json!(page.base)
                && token(call, "token")? == page.token,
            "Incomplete or mismatched publication selection."
        );
        Ok(Some(page.paths))
    }
}

impl Gate<'_> {
    pub(super) fn guard(&mut self, request: Value) -> Result<()> {
        let mut selection = std::mem::take(&mut self.selection);
        selection.append(serde_json::from_value(request)?, |path| self.selected(path))?;
        self.selection = selection;
        Ok(())
    }

    pub(super) async fn batch(&self, mut request: Value) -> Result<Value> {
        let mut calls = request["calls"]
            .as_array_mut()
            .filter(|v| (1..=2).contains(&v.len()))
            .context("Invalid transfer batch.")?
            .iter_mut()
            .map(Value::take)
            .collect::<Vec<_>>();
        let kind = field(&calls[0], "kind")?;
        let upload = kind == "pack";
        ensure!(upload || kind == "readPack", "Unexpected transfer kind.");
        let mut paths = Vec::new();
        for call in &calls {
            ensure!(
                call["kind"] == kind
                    && call["base"] == calls[0]["base"]
                    && (!upload || call["operation"] == calls[0]["operation"]),
                "Mixed transfer batch."
            );
            let items = call[if upload { "changes" } else { "requests" }]
                .as_array()
                .filter(|items| (1..=512).contains(&items.len()))
                .context("Invalid transfer page.")?;
            for item in items {
                let path = field(item, "path")?;
                if upload && item["kind"] != "delete" {
                    self.selected(path)?;
                }
                if upload {
                    paths.extend(self.source(item)?);
                }
                paths.push(path);
            }
        }
        // Validate both halves before sending either. Wait for both replies
        // even if one fails. The engine probes uncertain packs on resume.
        self.check(paths.into_iter())?;
        ensure!(
            !registry::stopping(self.id)?,
            "Sync paused. The current operation is retained."
        );
        let first = calls[0].take();
        let result = if calls.len() == 2 {
            let (left, right) =
                tokio::join!(self.project.call(first), self.project.call(calls[1].take()));
            vec![left?, right?]
        } else {
            vec![self.project.call(first).await?]
        };
        self.active()?;
        Ok(Value::Array(result))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn page(first: bool, last: bool) -> GuardPage {
        GuardPage {
            base: Base {
                revision: 1,
                revision_id: "1".repeat(64),
            },
            token: "2".repeat(64),
            operation: format!("sync-{}", "3".repeat(64)),
            paths: vec!["gone".into(), "present".into()],
            delete_count: 1,
            first,
            last,
        }
    }

    #[test]
    fn guards_bind_every_page_including_on_recovery() -> Result<()> {
        let mut s = Selection::default();
        let selected = |path: &str| {
            ensure!(path == "present", "denied");
            Ok(())
        };
        let p = page(true, true);
        let call = json!({"base":p.base,"operation":p.operation,"token":p.token});
        assert!(s.append(page(false, true), selected).is_err());
        s.append(page(true, false), selected)?;
        assert!(s.take(&call).is_err());
        let mut next = page(false, true);
        next.paths.remove(0);
        next.delete_count = 0;
        s.append(page(true, false), selected)?;
        next.token = "4".repeat(64);
        assert!(s.append(next, selected).is_err());
        let mut private = page(true, true);
        private.delete_count = 0;
        assert!(s.append(private, selected).is_err());
        s.append(page(true, true), selected)?;
        let mut wrong = call.clone();
        wrong["base"]["revision"] = json!(2);
        assert!(s.take(&wrong).is_err());
        s.append(page(true, true), selected)?;
        assert_eq!(s.take(&call)?, Some(p.paths));
        Ok(())
    }
}
