//! GitHub's outbound adapter. A rule may receive signed messages without
//! allowing any API access. Reads and the one permitted write use separate keys.
use std::collections::VecDeque;
use std::sync::Arc;
use std::time::Duration;

use agent_client_protocol::Error;
use futures::StreamExt as _;
use reqwest::Client;
use reqwest::RequestBuilder;
use serde::Deserialize;
use serde::Serialize;
use serde_json::Value;
use weave_host_protocol::ingress::Source;
use zeroize::Zeroizing;

use crate::Shared;
use crate::ingress::Admission;
use crate::ingress::Event;
use crate::ingress::revision;
use crate::internal;
use crate::invalid;
use crate::store::github::Access;
use crate::store::random_id;

const MINUTE: u64 = 60_000;
const LIMIT: usize = 4 * 1024 * 1024;

#[derive(Default, Serialize, Deserialize)]
#[serde(default)]
pub(crate) struct Cursor {
    head: Option<String>,
    compare: Option<Compare>,
    revisions: VecDeque<Revision>,
}

#[derive(Serialize, Deserialize)]
struct Compare {
    target: String,
    page: u32,
}

#[derive(Serialize, Deserialize)]
struct Revision {
    sha: String,
    since: u64,
    page: u32,
    pending: bool,
}

impl Cursor {
    fn watch(&mut self, sha: &str, now: u64) {
        if !self.revisions.iter().any(|r| r.sha == sha) {
            self.revisions.push_back(Revision {
                sha: sha.into(),
                since: now,
                page: 1,
                pending: false,
            });
        }
    }
}

fn binding(name: &str, generation: &str, role: &str) -> String {
    format!("weave github v1\n{name}\n{generation}\n{role}")
}

impl Shared {
    pub(crate) fn authorize_github(
        &self,
        name: String,
        branch: String,
        read: String,
        write: Option<String>,
        label: Option<String>,
    ) -> Result<(), Error> {
        let Source::Github {
            repository,
            repository_id,
        } = self.store.source(&name).map_err(invalid)?
        else {
            return Err(invalid("Only GitHub connections support API access."));
        };
        let generation = random_id();
        let seal = |token: String, role: &str| {
            let token = Zeroizing::new(token);
            if token.is_empty()
                || token.len() > 4096
                || !token.bytes().all(|v| v.is_ascii_graphic())
            {
                return Err(invalid("Expected a single GitHub token."));
            }
            self.credentials.seal_private(
                token.as_bytes(),
                binding(&name, &generation, role).as_bytes(),
            )
        };
        if branch.is_empty()
            || branch.len() > 255
            || branch.chars().any(|c| c.is_control() || c.is_whitespace())
        {
            return Err(invalid("Choose a branch to reconcile."));
        }
        let write = match (write, label) {
            (None, None) => None,
            (Some(token), Some(label))
                if token != read
                    && !label.trim().is_empty()
                    && label.len() <= 50
                    && !label.chars().any(char::is_control) =>
            {
                Some((seal(token, "write")?, label))
            }
            _ => {
                return Err(invalid(
                    "Supply a separate write token and one label, or omit both.",
                ));
            }
        };
        let read = seal(read, "read")?;
        self.store
            .authorize(&Access {
                name,
                generation,
                repository,
                repository_id,
                branch,
                read,
                write,
                cursor: Cursor::default(),
                failures: 0,
            })
            .map_err(internal)
    }

    pub(crate) fn connector_health(&self, name: &str, healthy: bool) {
        if self
            .store
            .connector_health(name, healthy, self.config.clock.now())
            .unwrap_or(false)
        {
            self.inbox_changed();
        }
    }
}

/// No remote URL, HTTP body, header or credential in errors or logs.
#[derive(Debug, PartialEq, Eq)]
enum Failure {
    Unavailable,
    Scope,
    Invalid,
    Rate(u64),
    Busy,
    Locked,
    Cancelled,
}
type ResultOf<T> = Result<T, Failure>;
impl Failure {
    fn health(&self) -> &'static str {
        match self {
            Self::Rate(_) => "rateLimited",
            Self::Scope => "accessDenied",
            Self::Locked => "locked",
            Self::Busy => "backlogged",
            Self::Invalid => "mismatch",
            Self::Unavailable | Self::Cancelled => "retrying",
        }
    }
}

struct Api {
    client: Client,
    #[cfg(test)]
    origin: String,
}

impl Api {
    fn new() -> ResultOf<Self> {
        let client = Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_secs(12))
            .user_agent("weave-dispatcher")
            .build()
            .map_err(|_| Failure::Unavailable)?;
        Ok(Self {
            client,
            #[cfg(test)]
            origin: "http://127.0.0.1:1".into(),
        })
    }

    fn url(&self, a: &Access, path: &str) -> String {
        #[cfg(not(test))]
        let origin = "https://api.github.com";
        #[cfg(test)]
        let origin = &self.origin;
        format!("{origin}/repos/{}{path}", a.repository)
    }

    async fn send(
        &self,
        s: &Shared,
        a: &Access,
        request: RequestBuilder,
        write: bool,
    ) -> ResultOf<Value> {
        if !s.store.grant_current(&a.generation) {
            return Err(Failure::Cancelled);
        }
        let (sealed, role) = if write {
            (&a.write.as_ref().ok_or(Failure::Scope)?.0, "write")
        } else {
            (&a.read, "read")
        };
        let key = s
            .credentials
            .open_private(sealed, binding(&a.name, &a.generation, role).as_bytes())
            .map_err(|_| Failure::Locked)?;
        let request = request
            .header("Accept", "application/vnd.github+json")
            .bearer_auth(std::str::from_utf8(&key).map_err(|_| Failure::Locked)?);
        drop(key);
        let mut response = request.send().await.map_err(|_| Failure::Unavailable)?;
        let code = response.status().as_u16();
        if !response.status().is_success() {
            let header = |k: &str| {
                response
                    .headers()
                    .get(k)
                    .and_then(|v| v.to_str().ok())
                    .and_then(|s| s.parse::<u64>().ok())
            };
            let after = header("retry-after");
            if code == 429
                || (code == 403 && (after.is_some() || header("x-ratelimit-remaining") == Some(0)))
            {
                let now = s.config.clock.now();
                let reset = header("x-ratelimit-reset")
                    .unwrap_or_default()
                    .saturating_mul(1000);
                let at =
                    reset.max(now.saturating_add(after.unwrap_or(60).max(1).saturating_mul(1000)));
                // Tool calls and reconciliation share the provider's budget.
                if s.store
                    .checkpoint(a, "rateLimited", now, at)
                    .unwrap_or(false)
                {
                    s.connector_health(&a.name, false);
                }
                return Err(Failure::Rate(at));
            }
            return Err(if matches!(code, 401 | 403 | 404) {
                Failure::Scope
            } else {
                Failure::Unavailable
            });
        }
        let mut bytes = Vec::new();
        while let Some(chunk) = response.chunk().await.map_err(|_| Failure::Unavailable)? {
            if bytes.len() + chunk.len() > LIMIT {
                return Err(Failure::Invalid);
            }
            bytes.extend_from_slice(&chunk);
        }
        serde_json::from_slice(&bytes).map_err(|_| Failure::Invalid)
    }

    async fn get(&self, s: &Shared, a: &Access, path: &str) -> ResultOf<Value> {
        self.send(s, a, self.client.get(self.url(a, path)), false)
            .await
    }

    async fn verify_repository(&self, s: &Shared, a: &Access) -> ResultOf<()> {
        let repo = self.get(s, a, "").await?;
        if repo["id"] != a.repository_id
            || !repo["full_name"]
                .as_str()
                .is_some_and(|name| name.eq_ignore_ascii_case(&a.repository))
        {
            return Err(Failure::Invalid);
        }
        Ok(())
    }
}

fn sha(value: &Value) -> ResultOf<&str> {
    value["sha"]
        .as_str()
        .filter(|v| revision(v))
        .ok_or(Failure::Invalid)
}

impl Api {
    /// Follow one configured branch. Pin comparisons and pages to immutable
    /// SHAs, so movement while paging is picked up on the next pass.
    async fn discover(&self, s: &Shared, a: &mut Access, now: u64) -> ResultOf<()> {
        if a.cursor.revisions.len() >= 256 {
            return Ok(());
        }
        if a.cursor.compare.is_none() {
            let mut url =
                reqwest::Url::parse(&self.url(a, "/commits")).map_err(|_| Failure::Invalid)?;
            url.query_pairs_mut()
                .append_pair("sha", &a.branch)
                .append_pair("per_page", "1");
            let commits = self.send(s, a, self.client.get(url), false).await?;
            let target = sha(&commits[0])?.to_owned();
            a.cursor.watch(&target, now);
            match a.cursor.head.as_deref() {
                None => a.cursor.head = Some(target),
                Some(head) if head != target => {
                    a.cursor.compare = Some(Compare { target, page: 1 })
                }
                _ => {}
            }
        }
        if let Some(Compare { target, page }) = a.cursor.compare.take() {
            let base = a.cursor.head.as_deref().ok_or(Failure::Invalid)?;
            let path = format!("/compare/{base}...{target}?per_page=100&page={page}");
            let result = self.get(s, a, &path).await?;
            let commits = result["commits"]
                .as_array()
                .filter(|c| c.len() <= 100)
                .ok_or(Failure::Invalid)?;
            let total = result["total_commits"].as_u64().ok_or(Failure::Invalid)?;
            for commit in commits {
                a.cursor.watch(sha(commit)?, now);
            }
            if total > 100 * u64::from(page) {
                if commits.is_empty() {
                    return Err(Failure::Invalid);
                }
                a.cursor.compare = Some(Compare {
                    target,
                    page: page.checked_add(1).ok_or(Failure::Invalid)?,
                });
            } else {
                a.cursor.head = Some(target);
            }
        }
        Ok(())
    }

    async fn reconcile(&self, s: &Shared, a: &mut Access) -> ResultOf<()> {
        let rules = s
            .store
            .github_rules(&a.name)
            .map_err(|_| Failure::Unavailable)?;
        self.verify_repository(s, a).await?;
        if rules.is_empty() {
            return Ok(());
        }
        let now = s.config.clock.now();
        self.discover(s, a, now).await?;
        // Fair round robin. Don't block new revisions behind one long check.
        for _ in 0..a.cursor.revisions.len().min(8) {
            let Some(mut r) = a.cursor.revisions.pop_front() else {
                break;
            };
            let path = format!(
                "/commits/{}/check-runs?filter=all&per_page=100&page={}",
                r.sha, r.page
            );
            let result = self.get(s, a, &path).await?;
            let runs = result["check_runs"]
                .as_array()
                .filter(|v| v.len() <= 100)
                .ok_or(Failure::Invalid)?;
            let total = result["total_count"].as_u64().ok_or(Failure::Invalid)?;
            for run in runs {
                if run["head_sha"] != r.sha {
                    return Err(Failure::Invalid);
                }
                if run["status"] != "completed" {
                    r.pending = true;
                    continue;
                }
                let event = Event::check(a.repository_id, &a.repository, run)
                    .map_err(|_| Failure::Invalid)?;
                for name in &rules {
                    let hook = s
                        .store
                        .hook(name, false)
                        .map_err(|_| Failure::Unavailable)?
                        .ok_or(Failure::Cancelled)?;
                    if hook.rule.connection != a.name || !s.store.grant_current(&a.generation) {
                        return Err(Failure::Cancelled);
                    }
                    if event.occurred.saturating_add(1000) < hook.created
                        || s.store
                            .seen_event(name, &event.id)
                            .map_err(|_| Failure::Unavailable)?
                    {
                        continue;
                    }
                    s.dispatch_event(
                        &hook,
                        &format!("poll:{}", event.id),
                        &event,
                        Admission::Poll(&a.generation),
                    )
                    .map_err(|_| Failure::Busy)?;
                }
            }
            if total > 100 * u64::from(r.page) {
                if runs.is_empty() {
                    return Err(Failure::Invalid);
                }
                r.page = r.page.checked_add(1).ok_or(Failure::Invalid)?;
            } else {
                let age = now.saturating_sub(r.since);
                if a.cursor.head.as_ref() != Some(&r.sha)
                    && age
                        > if r.pending {
                            7 * 86_400_000
                        } else {
                            10 * MINUTE
                        }
                {
                    continue;
                }
                r.page = 1;
                r.pending = false;
            }
            a.cursor.revisions.push_back(r);
        }
        Ok(())
    }

    async fn poll(&self, s: &Shared, name: &str) {
        let Ok(mut a) = s.store.github(name) else {
            return;
        };
        let result = self.reconcile(s, &mut a).await;
        let now = s.config.clock.now();
        let (health, next) = match result {
            Ok(()) => {
                let busy = a.cursor.compare.is_some()
                    || a.cursor.revisions.len() > 8
                    || a.cursor.revisions.iter().any(|r| r.page > 1);
                (
                    "ready",
                    now.saturating_add(if busy { 10_000 } else { MINUTE }),
                )
            }
            Err(Failure::Cancelled | Failure::Locked) => return,
            Err(Failure::Rate(_)) => return,
            Err(e) => (e.health(), now.saturating_add(MINUTE << a.failures.min(5))),
        };
        if s.store.checkpoint(&a, health, now, next).unwrap_or(false) {
            s.connector_health(name, health == "ready");
        }
    }
}

pub(crate) async fn run(s: Arc<Shared>) {
    let Ok(api) = Api::new() else {
        return;
    };
    let poll = async {
        loop {
            tokio::time::sleep(Duration::from_secs(10)).await;
            if !s.credentials.is_unlocked() {
                continue;
            }
            let Ok(names) = s.store.due_github(s.config.clock.now()) else {
                continue;
            };
            let shared = &s;
            let api = &api;
            futures::stream::iter(names)
                .for_each_concurrent(4, |name| async move { api.poll(shared, &name).await })
                .await;
        }
    };
    tokio::select! {()=s.stop.cancelled()=>{},()=poll=>{}}
}

#[cfg(test)]
mod tests;
