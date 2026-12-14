//! WVE-280. A stopped worker leaves short leases. On the next run the same
//! outbox is reconsidered against the live Host watches and the unlocked vault.
mod apns;
#[cfg(test)]
mod tests;

use std::sync::Arc;
use std::sync::Mutex;

use agent_client_protocol::Error;
use tokio::sync::Notify;
use weave_host_protocol::Empty;
use weave_host_protocol::dispatcher::ConfigurePushRequest;
use weave_host_protocol::dispatcher::PushKey;
use weave_host_protocol::dispatcher::RegisterPushRequest;
use zeroize::Zeroize as _;
use zeroize::Zeroizing;

use crate::Shared;
use crate::internal;
use crate::invalid;
use crate::link::Link;
use crate::lock;
use crate::store::push::Lease;
use crate::store::push::Outcome;
use crate::store::push::Target;

const TOPIC: &str = "com.veezee.weave";
const CONCURRENCY: u32 = 4;
const RENEW_MS: u64 = 45 * 60_000;

trait Sender: Sync {
    fn ready(&self, shared: &Shared, job: &Lease) -> Result<Option<Target>, String> {
        // Same order as link::update_inbox. No guard crosses the network await.
        let links = lock(&shared.links);
        let live = job
            .host
            .as_ref()
            .is_none_or(|host| links.get(host).is_some_and(Link::watching_pending));
        shared
            .store
            .begin_push(job, live, shared.config.clock.now())
    }

    fn send(&self, item: &str, target: &Target, jwt: &str) -> impl Future<Output = Outcome> + Send;
}

struct Bearer {
    issued: u64,
    jwt: Zeroizing<String>,
}

#[derive(Default)]
pub(crate) struct Provider {
    pub wake: Notify,
    token: Mutex<Option<Bearer>>,
}

impl Provider {
    pub fn clear(&self) {
        *lock(&self.token) = None;
        self.wake.notify_one();
    }
}

impl Shared {
    pub(crate) fn register_push(
        &self,
        device: &str,
        request: &RegisterPushRequest,
    ) -> Result<Empty, Error> {
        if request.topic != TOPIC
            || request.token.as_ref().is_some_and(|s| {
                s.is_empty()
                    || s.len() > 1024
                    || !s.len().is_multiple_of(2)
                    || !s.bytes().all(|c| c.is_ascii_hexdigit())
            })
        {
            return Err(invalid("invalid Weave push registration"));
        }
        self.store
            .register_push(device, request, self.config.clock.now())
            .map_err(|_| internal("could not save the push registration".to_owned()))?;
        self.push.wake.notify_one();
        Ok(Empty {})
    }

    pub(crate) fn configure_push(&self, request: ConfigurePushRequest) -> Result<Empty, Error> {
        let sealed = if let Some(mut key) = request.key {
            let valid = key.private_key.len() <= 8192
                && apns::sign(&key, self.config.clock.now()).is_some();
            let plain =
                Zeroizing::new(serde_json::to_vec(&key).map_err(|_| invalid("invalid APNs key"))?);
            key.private_key.zeroize();
            if !valid {
                return Err(invalid(
                    "expected Apple team and key IDs and a P-256 .p8 key",
                ));
            }
            Some(self.credentials.seal_provider(&plain)?)
        } else {
            None
        };
        self.store.set_push_key(sealed).map_err(internal)?;
        self.push.clear();
        Ok(Empty {})
    }

    fn authorization(&self, now: u64) -> Option<Zeroizing<String>> {
        let mut token = lock(&self.push.token);
        if !self.credentials.is_unlocked() {
            *token = None;
            return None;
        }
        if let Some(bearer) = token.as_ref()
            && (bearer.issued..bearer.issued.saturating_add(RENEW_MS)).contains(&now)
        {
            return Some(bearer.jwt.clone());
        }
        let sealed = self.store.push_key().ok()??;
        let plain = self.credentials.open_provider(&sealed).ok()?;
        let mut key: PushKey = serde_json::from_slice(&plain).ok()?;
        let signed = apns::sign(&key, now);
        key.private_key.zeroize();
        let jwt = signed?;
        *token = Some(Bearer {
            issued: now,
            jwt: jwt.clone(),
        });
        Some(jwt)
    }
}

async fn deliver(shared: &Shared, sender: &impl Sender, job: Lease) -> Result<(), String> {
    let now = shared.config.clock.now();
    let Some(jwt) = shared.authorization(now) else {
        shared.store.begin_push(&job, false, now)?;
        return Ok(());
    };
    if let Some(target) = sender.ready(shared, &job)? {
        let outcome = sender.send(&job.item, &target, &jwt).await;
        if outcome == Outcome::ExpiredBearer {
            let mut token = lock(&shared.push.token);
            if token.as_ref().is_some_and(|cached| cached.jwt == jwt) {
                *token = None;
            }
        }
        shared
            .store
            .finish_push(&job, &target, shared.config.clock.now(), outcome)?;
    }
    Ok(())
}

async fn batch(shared: &Shared, sender: &impl Sender) -> Result<(), String> {
    let leases = shared
        .store
        .claim_pushes(shared.config.clock.now(), CONCURRENCY)?;
    let work = leases.into_iter().map(|job| deliver(shared, sender, job));
    for result in futures::future::join_all(work).await {
        result?;
    }
    Ok(())
}

pub(crate) async fn run(shared: Arc<Shared>) {
    let mut apple = None;
    loop {
        let now = shared.config.clock.now();
        let mut wake = now.saturating_add(30_000);
        if let Ok(Some(due)) = shared.store.next_push() {
            if due > now {
                wake = wake.min(due);
            } else if shared.authorization(now).is_some() {
                if apple.is_none() {
                    apple = apns::Apple::new();
                }
                if let Some(sender) = apple.as_ref() {
                    tokio::select! {
                        () = shared.stop.cancelled() => return,
                        result = batch(&shared, sender) => {
                            if result.is_ok() {
                                continue;
                            }
                            tracing::warn!("could not update the push outbox");
                        }
                    }
                }
            }
        }
        tokio::select! {
            () = shared.stop.cancelled() => return,
            () = shared.push.wake.notified() => {},
            () = shared.config.clock.wait_until(wake) => {},
        }
    }
}
