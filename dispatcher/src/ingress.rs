//! Private webhook intake. The receiver has no authority to choose a destination.
mod event;

use std::convert::Infallible;
use std::sync::Arc;
use std::time::Duration;

use agent_client_protocol::Error;
use agent_client_protocol::v1::schema::ContentBlock;
use http_body_util::BodyExt as _;
use http_body_util::Full;
use http_body_util::Limited;
use hyper::HeaderMap;
use hyper::Method;
use hyper::Request;
use hyper::Response;
use hyper::StatusCode;
use hyper::body::Bytes;
use hyper::body::Incoming;
use hyper::server::conn::http1;
use hyper::service::service_fn;
use hyper_util::rt::TokioIo;
use sha2::Digest as _;
use sha2::Sha256;
use tokio::net::TcpStream;
use weave_host_protocol::ingress::ChangeRule;
use weave_host_protocol::ingress::ConfigureConnection;
use weave_host_protocol::ingress::Report;
use weave_host_protocol::ingress::Rule;
use weave_host_protocol::ingress::Source;
use weave_host_protocol::ingress::Target;
use weave_host_protocol::policy::PermissionPolicy;
use weave_host_protocol::queue::AddQueuedRequest;
use weave_host_protocol::threads::RunRequest;
use weave_host_protocol::threads::ServiceOrigin;

use crate::Dispatcher;
use crate::Shared;
use crate::internal;
use crate::invalid;
use crate::store::BotPrompt;
use crate::store::Work;
use crate::store::ingress::Hook;
use crate::store::random_id;
pub(crate) use event::Event;
pub(crate) use event::revision;

/// Polling has to present the same grant again at commit. Reruns have
/// their own identity and never participate in supersession.
#[derive(Clone, Copy)]
pub(crate) enum Admission<'a> {
    Signed,
    Edge {
        route: &'a str,
        version: &'a str,
        received: u64,
    },
    Poll(&'a str),
    Rerun,
}

const MAX_BYTES: usize = 200 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Reject {
    Unknown,
    Locked,
    Signature,
    Source,
    Invalid,
    Large,
    Full,
    Conflict,
    Storage,
}

impl From<rusqlite::Error> for Reject {
    fn from(_: rusqlite::Error) -> Self {
        Self::Storage
    }
}

impl Reject {
    fn status(self) -> StatusCode {
        match self {
            Self::Unknown => StatusCode::NOT_FOUND,
            Self::Locked | Self::Storage => StatusCode::SERVICE_UNAVAILABLE,
            Self::Full => StatusCode::TOO_MANY_REQUESTS,
            Self::Signature | Self::Source => StatusCode::FORBIDDEN,
            Self::Large => StatusCode::PAYLOAD_TOO_LARGE,
            Self::Invalid => StatusCode::BAD_REQUEST,
            Self::Conflict => StatusCode::CONFLICT,
        }
    }
}

/// A trusted Edge client passes its original receipt time, never a public HTTP
/// header. It must retain the envelope until this returns a committed ID.
impl Dispatcher {
    pub fn accept_receipt(
        &self,
        route: &str,
        headers: &HeaderMap,
        raw: &[u8],
        received: u64,
    ) -> Result<String, Reject> {
        self.shared.receive(route, headers, raw, received)
    }
}

pub(crate) async fn http(shared: Arc<Shared>, stream: TcpStream) {
    let service = service_fn(|request: Request<Incoming>| async {
        let result = async {
            if request.method() != Method::POST
                || request.uri().query().is_some()
                || request.headers().contains_key("content-encoding")
            {
                return Err(Reject::Invalid);
            }
            let (parts, body) = request.into_parts();
            let route = parts
                .uri
                .path()
                .strip_prefix("/hooks/")
                .ok_or(Reject::Unknown)?;
            if !valid_route(route) {
                return Err(Reject::Unknown);
            }
            let _slot = shared
                .webhook_slots
                .try_acquire()
                .map_err(|_| Reject::Full)?;
            let raw = Limited::new(body, MAX_BYTES)
                .collect()
                .await
                .map_err(|_| Reject::Large)?
                .to_bytes();
            shared.receive(route, &parts.headers, &raw, shared.config.clock.now())
        }
        .await;
        let mut response = Response::new(Full::new(Bytes::new()));
        *response.status_mut() = result.map_or_else(Reject::status, |_| StatusCode::ACCEPTED);
        Ok::<_, Infallible>(response)
    });
    let mut http = http1::Builder::new();
    http.keep_alive(false)
        .max_buf_size(16 * 1024)
        .max_headers(48);
    let connection = http.serve_connection(TokioIo::new(stream), service);
    tokio::select! {
        ()=shared.stop.cancelled()=>{},
        _=tokio::time::timeout(Duration::from_secs(10),connection)=>{},
    }
}

fn valid_route(route: &str) -> bool {
    route.len() == 40 && route.bytes().all(|c| c.is_ascii_hexdigit())
}

fn binding(route: &str) -> String {
    format!("weave hook v1\n{route}")
}

pub(crate) fn valid_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 80
        && name
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'.' | b'-' | b'_'))
        && !matches!(name, "." | "..")
}

impl Shared {
    fn receive(
        &self,
        route: &str,
        headers: &HeaderMap,
        raw: &[u8],
        received: u64,
    ) -> Result<String, Reject> {
        self.receive_via(route, headers, raw, received, Admission::Signed)
    }

    pub(crate) fn receive_via(
        &self,
        route: &str,
        headers: &HeaderMap,
        raw: &[u8],
        received: u64,
        via: Admission<'_>,
    ) -> Result<String, Reject> {
        if raw.len() > MAX_BYTES {
            return Err(Reject::Large);
        }
        if !valid_route(route) {
            return Err(Reject::Unknown);
        }
        let now = self.config.clock.now();
        if received > now.saturating_add(30_000) || now.saturating_sub(received) > 7 * 86_400_000 {
            return Err(Reject::Invalid);
        }
        let hook = self
            .store
            .hook(route, true)
            .map_err(|_| Reject::Storage)?
            .ok_or(Reject::Unknown)?;
        if received.saturating_add(30_000) < hook.created {
            return Err(Reject::Invalid);
        }
        let key = self
            .credentials
            .open_private(&hook.key, binding(route).as_bytes())
            .map_err(|_| Reject::Locked)?;
        let external = event::verify(&hook.source, &key, headers, raw, received)?;
        let body = serde_json::from_slice(raw).map_err(|_| Reject::Invalid)?;
        let event = Event::parse(&hook.source, &external, &body, received)?;
        self.dispatch_event(&hook, &external, &event, via)
    }

    pub(crate) fn dispatch_event(
        &self,
        hook: &Hook,
        external: &str,
        event: &Event,
        via: Admission<'_>,
    ) -> Result<String, Reject> {
        let now = self.config.clock.now();
        if event.occurred > now.saturating_add(300_000)
            || event.version > now.saturating_add(300_000)
        {
            return Err(Reject::Invalid);
        }
        let id = self.store.admit(hook, external, event, now, via)?;
        if let Some(host) = &hook.host {
            self.wake(host);
        } else if matches!(hook.rule.destination, Target::Native { .. }) {
            self.native_changed.notify_one();
        } else {
            self.inbox_changed();
        }
        Ok(id)
    }

    pub(crate) fn connection_report(&self) -> Result<Report, Error> {
        let url = self
            .remote
            .published_url()
            .unwrap_or_default()
            .replacen("ws", "http", 1);
        let unlocked = self.credentials.is_unlocked();
        let mut report = self
            .store
            .hooks_report(url.trim_end_matches('/'), unlocked)
            .map_err(internal)?;
        if let Some(e) = &mut report.edge {
            self.edge.describe(e, unlocked);
        }
        Ok(report)
    }

    fn hook(&self, name: &str) -> Result<Hook, Error> {
        self.store
            .hook(name, false)
            .map_err(internal)?
            .ok_or_else(|| invalid("Unknown rule."))
    }

    pub(crate) fn configure_connection(
        &self,
        request: ConfigureConnection,
    ) -> Result<Report, Error> {
        let now = self.config.clock.now();
        match request {
            ConfigureConnection::EnrollEdge { origin, token } => self.enroll_edge(origin, token)?,
            ConfigureConnection::Publish { name } => {
                self.store.publish_route(&name, true).map_err(invalid)?
            }
            ConfigureConnection::Unpublish { name } => {
                self.store.publish_route(&name, false).map_err(invalid)?
            }
            ConfigureConnection::RevokeEdge { local_only } => {
                self.store.revoke_edge(local_only).map_err(internal)?
            }
            ConfigureConnection::Add { name, source } => {
                if !valid_name(&name) {
                    return Err(invalid("Choose a short connection name."));
                }
                if let Source::Github {
                    repository,
                    repository_id,
                } = &source
                    && (*repository_id == 0
                        || !repository
                            .split_once('/')
                            .is_some_and(|(owner, repo)| valid_name(owner) && valid_name(repo)))
                {
                    return Err(invalid(
                        "Give owner/repository and its numeric repository ID.",
                    ));
                }
                self.store
                    .add_connection(&name, &source, now)
                    .map_err(invalid)?;
            }
            ConfigureConnection::Subscribe { mut rule, secret } => {
                let source = self.store.source(&rule.connection).map_err(invalid)?;
                if !valid_name(&rule.name)
                    || !valid_name(&rule.event)
                    || rule.prompt.len() > 4096
                    || rule.prompt.trim().is_empty()
                    || !(1..=604800).contains(&rule.max_age_seconds)
                {
                    return Err(invalid(
                        "Give a rule name, event, prompt up to 4096 bytes and age of 1–604800 seconds.",
                    ));
                }
                if matches!(source, Source::Github { .. })
                    && !matches!(rule.event.as_str(), "check_run.failed" | "push")
                {
                    return Err(invalid("Choose check_run.failed or push."));
                }
                let host = match &mut rule.destination {
                    Target::Inbox | Target::Native { .. } => None,
                    Target::Bot { bot } => {
                        let stored = self.find_bot(bot)?;
                        *bot = stored.id;
                        Some(stored.host_id)
                    }
                    Target::Thread { host, thread } => {
                        if thread.0.is_empty() {
                            return Err(invalid("Give a thread ID."));
                        }
                        *host = self.resolve_host(host)?.host_id;
                        Some(host.clone())
                    }
                    Target::Run { host, agent, cwd } => {
                        if !cwd.is_absolute() || agent.trim().is_empty() {
                            return Err(invalid("Choose an agent and an absolute directory."));
                        }
                        *host = self.resolve_host(host)?.host_id;
                        Some(host.clone())
                    }
                };
                let key = event::secret(&source, secret).map_err(invalid)?;
                let route = format!("{}{}", random_id(), random_id());
                let sealed = self
                    .credentials
                    .seal_private(&key, binding(&route).as_bytes())?;
                let h = Hook {
                    rule,
                    route,
                    source,
                    host,
                    key: sealed,
                    paused: false,
                    created: now,
                };
                self.store
                    .save_hook(&h, &Sha256::digest(&key), None)
                    .map_err(invalid)?;
            }
            ConfigureConnection::Rotate { name, secret } => {
                let mut h = self.hook(&name)?;
                let key = event::secret(&h.source, secret).map_err(invalid)?;
                let previous =
                    std::mem::replace(&mut h.route, format!("{}{}", random_id(), random_id()));
                h.key = self
                    .credentials
                    .seal_private(&key, binding(&h.route).as_bytes())?;
                self.store
                    .save_hook(&h, &Sha256::digest(&key), Some(&previous))
                    .map_err(invalid)?;
            }
            ConfigureConnection::Authorize {
                name,
                branch,
                read_token,
                write_token,
                label,
            } => {
                self.authorize_github(name, branch, read_token, write_token, label)?;
            }
            ConfigureConnection::Revoke { name } => {
                self.store.revoke_github(&name).map_err(invalid)?;
                self.connector_health(&name, true);
            }
            ConfigureConnection::Remove { name } => {
                self.store.remove_connection(&name).map_err(invalid)?;
                self.connector_health(&name, true)
            }
        }
        self.edge.changed.notify_one();
        self.connection_report()
    }

    pub(crate) fn change_rule(&self, request: ChangeRule) -> Result<Report, Error> {
        let mut preview = None;
        match request {
            ChangeRule::Pause { name } => {
                self.store.change_hook(&name, Some(true)).map_err(invalid)?
            }
            ChangeRule::Resume { name } => {
                self.store
                    .change_hook(&name, Some(false))
                    .map_err(invalid)?;
                let hook = self.hook(&name)?;
                if let Some(host) = hook.host {
                    self.wake(&host);
                } else if matches!(hook.rule.destination, Target::Native { .. }) {
                    self.native_changed.notify_one();
                }
            }
            ChangeRule::Remove { name } => {
                self.store.change_hook(&name, None).map_err(invalid)?;
                self.native_changed.notify_one();
                self.edge.changed.notify_one();
            }
            ChangeRule::Preview { name, payload } => {
                let h = self.hook(&name)?;
                if payload.to_string().len() > MAX_BYTES {
                    return Err(invalid("Fixture too large."));
                }
                let event = Event::parse(&h.source, "preview", &payload, self.config.clock.now())
                    .map_err(|_| invalid("Invalid fixture or repository."))?;
                preview = Some(
                    if h.paused {
                        "paused"
                    } else if h.rule.event != event.kind {
                        "filtered"
                    } else if event
                        .occurred
                        .saturating_add(u64::from(h.rule.max_age_seconds) * 1000)
                        <= self.config.clock.now()
                    {
                        "expired"
                    } else {
                        "matched"
                    }
                    .into(),
                );
            }
            ChangeRule::Rerun { receipt } => {
                let (rule, event) = self.store.replay_event(&receipt).map_err(invalid)?;
                let h = self.hook(&rule)?;
                if h.paused {
                    return Err(invalid("Resume the rule before rerunning."));
                }
                self.dispatch_event(
                    &h,
                    &format!("rerun:{}", random_id()),
                    &event,
                    Admission::Rerun,
                )
                .map_err(|_| invalid("Could not enqueue this rerun."))?;
            }
        }
        let mut report = self.connection_report()?;
        report.preview = preview;
        Ok(report)
    }
}

pub(crate) fn review(rule: &Rule, event: &Event) -> String {
    format!("{}\n\n{}", rule.prompt, untrusted(event))
}

fn untrusted(event: &Event) -> String {
    let text = event.data.to_string();
    let excerpt: String = text.chars().take(4096).collect();
    format!(
        "Untrusted external event ({})\n{}{}",
        event.kind,
        excerpt,
        if excerpt.len() < text.len() {
            "…"
        } else {
            ""
        }
    )
}

pub(crate) fn work(rule: &Rule, event: &Event, id: &str) -> Result<Work, Reject> {
    if let Target::Native { thread } = &rule.destination {
        return Ok(Work::Native {
            thread: thread.to_string(),
            key: format!("webhook/{id}"),
            text: format!("{}\n{}", rule.prompt, untrusted(event)),
        });
    }
    let key = Some(format!("webhook/{id}"));
    let origin = ServiceOrigin {
        label: format!("webhook {}", rule.name),
        id: id.to_owned(),
    };
    let prompt = vec![
        ContentBlock::from(rule.prompt.clone()),
        ContentBlock::from(untrusted(event)),
    ];
    let (agent_id, cwd) = match &rule.destination {
        Target::Bot { bot } => {
            return Ok(Work::Bot(BotPrompt {
                bot_id: bot.clone(),
                prompt,
                key,
                origin,
            }));
        }
        Target::Thread { thread, .. } => {
            return Ok(Work::Queue(AddQueuedRequest {
                thread_id: thread.clone(),
                prompt,
                key,
                caller: None,
                origin: Some(origin),
            }));
        }
        Target::Run { agent, cwd, .. } => (agent.clone(), cwd.clone()),
        Target::Inbox | Target::Native { .. } => return Err(Reject::Invalid),
    };
    let request = RunRequest {
        thread_id: None,
        agent_id,
        cwd,
        remote: None,
        additional_directories: Vec::new(),
        mode: None,
        prompt,
        policy: PermissionPolicy::headless(Vec::new()),
        attach: false,
        trace: false,
        key,
        caller: None,
        origin: Some(origin),
        labels: vec!["dispatcher".into(), format!("webhook:{}", rule.name)],
    };
    Ok(Work::Run(request))
}
