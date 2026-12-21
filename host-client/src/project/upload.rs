//! Only the parent sees the short-lived lease. Each operation gets its
//! own ticket and the original helper proof is still required on every page.
use std::sync::Arc;
use std::time::Duration;
use std::time::Instant;

use anyhow::Context as _;
use anyhow::Result;
use anyhow::ensure;
use reqwest::header::HeaderValue;
use serde_json::Value;
use serde_json::json;
use tokio::sync::Mutex;

use super::Project;
use super::wire;

pub(super) const WINDOW: usize = 6;

pub(super) struct Session {
    ticket: Mutex<Option<Ticket>>,
    empty: Mutex<Option<Value>>,
}

impl Session {
    pub fn new(empty: Option<Value>) -> Self {
        Self {
            ticket: Mutex::default(),
            empty: Mutex::new(empty),
        }
    }

    // Only the first page at the exact head certified empty by the open.
    // Never synthesize a head check, a cursor page or a proof of ancestry.
    pub fn empty_manifest(&self, request: &Value) -> bool {
        if let Ok(mut slot) = self.empty.try_lock()
            && let Some(base) = slot.take()
        {
            return request == &json!({"kind":"manifest", "base":base, "cursor":null});
        }
        false
    }
}

struct Ticket {
    scope: Value,
    until: Instant,
    header: HeaderValue,
}

impl Project {
    async fn ticket(&self, request: &Value) -> Result<HeaderValue> {
        let session = self.direct.as_ref().context("Direct upload unavailable.")?;
        let scope = json!({"kind":"lease","operation":request["operation"],"base":request["base"]});
        // Only the first page waits for admission. A later renewal always
        // uses the same origin, request proof and exact operation.
        let mut current = session.ticket.lock().await;
        let now = Instant::now();
        if let Some(ticket) = current.as_ref()
            && ticket.scope == scope
            && now < ticket.until
        {
            return Ok(ticket.header.clone());
        }
        let issued = self.call(scope.clone()).await?;
        let value = issued["ticket"]
            .as_str()
            .filter(|s| !s.is_empty() && s.len() <= 2048)
            .context("Invalid upload ticket.")?;
        let valid = issued["validMs"]
            .as_u64()
            .filter(|v| (1..=120_000).contains(v))
            .context("Invalid upload lifetime.")?;
        let mut header =
            HeaderValue::from_str(value).map_err(|_| anyhow::anyhow!("Invalid upload header."))?;
        header.set_sensitive(true);
        *current = Some(Ticket {
            scope,
            until: now + Duration::from_millis(valid.saturating_sub(15_000)),
            header: header.clone(),
        });
        Ok(header)
    }

    pub(super) async fn upload(&self, mut request: Value, bytes: Vec<u8>) -> Result<Value> {
        ensure!(
            matches!(request["kind"].as_str(), Some("pack" | "part" | "stage")),
            "Unexpected upload operation."
        );
        if self.direct.is_none() {
            // Only a pre-negotiation fallback. No retry on a denied lease.
            wire::legacy(&mut request, &bytes)?;
            return self.call(request).await;
        }
        if request["kind"] == "part" && request.get("sourcePath").is_some() {
            request["kind"] = json!("reusePart");
        }
        let ticket = self.ticket(&request).await?;
        let mut page = json!({"project":self.id});
        page["request"] = request;
        if let Some(snapshot) = self.tracker.snapshot() {
            page["progress"] = snapshot;
        }
        let body = wire::upload(page, bytes)?;
        self.send("application/vnd.weave.upload-v1", body, false, Some(ticket))
            .await?
            .get_mut("value")
            .map(Value::take)
            .context("Invalid upload receipt.")
    }
}

// Both publishers submit independent immutable pages. No caller may
// advance the visible revision or launch work while a receipt is missing.
#[derive(Default)]
pub(super) struct Window {
    jobs: tokio::task::JoinSet<Result<(u32, Value)>>,
    active: std::collections::BTreeSet<u32>,
    failed: Arc<std::sync::atomic::AtomicBool>,
}
impl Window {
    pub fn len(&self) -> usize {
        self.active.len()
    }
    pub fn submit(
        &mut self,
        project: &Project,
        slot: u32,
        request: Value,
        bytes: Vec<u8>,
    ) -> Result<()> {
        self.submit_after(project, slot, request, bytes, std::future::ready(Ok(())))
    }

    pub fn submit_after(
        &mut self,
        project: &Project,
        slot: u32,
        request: Value,
        bytes: Vec<u8>,
        verify: impl Future<Output = Result<()>> + Send + 'static,
    ) -> Result<()> {
        ensure!(
            self.len() < WINDOW && self.active.insert(slot),
            "Duplicate or excessive upload slot."
        );
        let project = project.clone();
        let failed = self.failed.clone();
        self.jobs.spawn(async move {
            use std::sync::atomic::Ordering;
            let result = async {
                verify.await?;
                ensure!(
                    !failed.load(Ordering::Acquire),
                    "Another upload failed. Resume the original request."
                );
                project.upload(request, bytes).await
            }
            .await;
            if result.is_err() {
                failed.store(true, Ordering::Release);
            }
            result.map(|reply| (slot, reply))
        });
        Ok(())
    }
    pub async fn reap(&mut self) -> Result<(u32, Value)> {
        let job = self.jobs.join_next().await.context("No pending upload.")?;
        let (slot, reply) = job.context("Upload task interrupted.")??;
        ensure!(self.active.remove(&slot), "Unexpected upload receipt.");
        Ok((slot, reply))
    }
    pub async fn settle(&mut self) {
        while self.jobs.join_next().await.is_some() {}
        self.active.clear();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::project::Authority;
    use reqwest::Url;

    #[test]
    fn an_empty_manifest_is_consumed_once_on_its_exact_initial_read() {
        let base = json!({"revision":1,"revisionId":"a".repeat(64)});
        let page = json!({"kind":"manifest","base":base,"cursor":null});
        let session = Session::new(Some(base.clone()));
        assert!(session.empty_manifest(&page));
        assert!(!session.empty_manifest(&page));
        for key in ["base", "cursor", "extra"] {
            let mut other = page.clone();
            other[key] = json!("another");
            let fresh = Session::new(Some(base.clone()));
            assert!(!fresh.empty_manifest(&other));
            assert!(!fresh.empty_manifest(&page));
        }
        assert!(!Session::new(None).empty_manifest(&page));
    }

    #[tokio::test]
    async fn queued_is_not_verified_and_slots_are_unique_and_bounded() -> Result<()> {
        let project = Project::connect(
            Authority::Worktree(HeaderValue::from_static("test")),
            Url::parse("http://127.0.0.1:1/unused")?,
            "",
            String::new(),
        )?;
        let mut window = Window::default();
        let check = || async { anyhow::bail!("git index changed") };
        // Even a frame with an unsupported operation must stop before
        // building the upload request when its Git selection has changed.
        window.submit_after(&project, 1, Value::Null, vec![], check())?;
        assert!(
            window
                .submit_after(&project, 1, Value::Null, vec![], check())
                .is_err()
        );
        for i in 2..=WINDOW {
            window.submit_after(&project, i as u32, Value::Null, vec![], check())?;
        }
        assert!(
            window
                .submit_after(&project, 0, Value::Null, vec![], check())
                .is_err()
        );
        assert_eq!(window.len(), WINDOW);
        assert_eq!(
            window.reap().await.unwrap_err().to_string(),
            "git index changed"
        );
        window.settle().await;
        assert_eq!(window.len(), 0);
        assert!(window.reap().await.is_err());
        Ok(())
    }
}
