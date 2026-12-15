//! Keep the authenticated machine connection available for carry, clone, credentials and dotfiles.
use std::sync::Arc;
use std::sync::Mutex;
use std::time::Duration;

use agent_client_protocol::Error;
use tokio::sync::Notify;
use tokio::sync::mpsc;
use tokio::sync::oneshot;
use tokio::task::JoinHandle;
use tokio_util::sync::CancellationToken;
use weave_host_client::Credentials;
use weave_host_client::HostConnection;
use weave_host_client::HostEvent;
use weave_host_client::HostHandle;
use weave_host_protocol::dispatcher::Reachability;
use weave_host_protocol::errors;
use weave_host_protocol::hello::ClientCapabilities;
use weave_host_protocol::pending::WATCH_PENDING_FEATURE;
use weave_host_protocol::pending::WatchPendingRequest;
use weave_host_protocol::websocket::CLOSE_REVOKED;
use weave_host_protocol::websocket::CLOSE_UNAUTHENTICATED;
use weave_remote::websocket;

use crate::Shared;
use crate::client_info;
use crate::lock;
use crate::now_ms;
use crate::store::StoredHost;
use std::collections::HashMap;

pub(crate) struct Link {
    /// Rung when work is written down for the Host.
    wake: Arc<Notify>,
    stop: CancellationToken,
    seen: Arc<Mutex<Seen>>,
    /// The Host's connection, to close it with a code of the Dispatcher's choosing.
    closer: Arc<websocket::Link>,
    /// Told once the connection has closed.
    gone: Mutex<Option<oneshot::Receiver<()>>>,
    task: JoinHandle<()>,
}

/// How long stopping waits for a Host's connection to close, beyond the WebSocket's own grace.
const GONE_WAIT: Duration = Duration::from_secs(6);

/// A Host's own connection, once it has proved itself: what the Dispatcher says the Host
/// protocol over.
pub(crate) struct Arrival {
    pub(crate) transport: websocket::Transport,
    pub(crate) link: Arc<websocket::Link>,
    /// Told once the connection has closed, after the link is done with it.
    pub(crate) gone: oneshot::Receiver<()>,
}

/// How the link stands, and the Host's threads as it last saw them.
#[derive(Clone)]
pub(crate) struct Seen {
    pub(crate) connected: bool,
    pub(crate) status: Reachability,
    pub(crate) why: Option<String>,
    pub(crate) connected_at: Option<u64>,
    /// The connection, while there's one, for calls from other Hosts' agents.
    pub(crate) handle: Option<HostHandle>,
    pub(crate) watching_pending: bool,
}

impl Default for Seen {
    fn default() -> Self {
        Self {
            connected: false,
            status: Reachability::Unchecked,
            why: None,
            connected_at: None,
            handle: None,
            watching_pending: false,
        }
    }
}

/// How a connection ended.
enum Ended {
    /// The Dispatcher stopped, let the Host go, or took up a newer connection from it.
    Stopped,
    /// The Host left the Dispatcher.
    Revoked,
    /// It closed, or nothing came from it.
    Lost,
}

impl Link {
    /// Take up `arrival`, the connection `host` opened, until it closes or the link stops;
    /// `done` is told once it has, and the connection may close.
    pub(crate) fn start(
        shared: Arc<Shared>,
        host: StoredHost,
        arrival: Arrival,
        done: oneshot::Sender<()>,
    ) -> Self {
        let wake = Arc::new(Notify::new());
        let stop = shared.stop.child_token();
        let seen = Arc::new(Mutex::new(Seen::default()));
        let closer = Arc::clone(&arrival.link);
        let Arrival {
            transport,
            link,
            gone,
        } = arrival;
        let task = tokio::spawn(take(
            shared,
            host,
            transport,
            link,
            Arc::clone(&wake),
            stop.clone(),
            Arc::clone(&seen),
            done,
        ));
        Self {
            wake,
            stop,
            seen,
            closer,
            gone: Mutex::new(Some(gone)),
            task,
        }
    }

    pub(crate) fn wake(&self) {
        self.wake.notify_one();
    }

    pub(crate) fn stop(&self) {
        self.stop.cancel();
    }

    /// Close the Host's connection telling it it was removed, so it forgets the Dispatcher,
    /// and stop.
    pub(crate) fn revoke(&self) {
        self.closer.close(CLOSE_REVOKED);
        self.stop.cancel();
    }

    /// Wait for the link to end, once it's been stopped, and for its connection to close.
    pub(crate) async fn stopped(self) {
        self.stop.cancel();
        let _ = self.task.await;
        let gone = lock(&self.gone).take();
        if let Some(gone) = gone {
            let _ = tokio::time::timeout(GONE_WAIT, gone).await;
        }
    }

    pub(crate) fn seen(&self) -> Seen {
        lock(&self.seen).clone()
    }

    /// Whether the Host is connected now.
    pub(crate) fn connected(&self) -> bool {
        lock(&self.seen).connected
    }

    pub(crate) fn watching_pending(&self) -> bool {
        lock(&self.seen).watching_pending
    }
}

/// Say hello to `host` over the connection it opened, and follow it until it ends.
#[allow(clippy::too_many_arguments)]
async fn take(
    shared: Arc<Shared>,
    host: StoredHost,
    transport: websocket::Transport,
    closer: Arc<websocket::Link>,
    wake: Arc<Notify>,
    stop: CancellationToken,
    seen: Arc<Mutex<Seen>>,
    done: oneshot::Sender<()>,
) {
    let credentials = Credentials::Device {
        device_id: shared.id.clone(),
        key: shared.key.clone(),
        host_id: Some(host.host_id.clone()),
    };
    let hello = tokio::time::timeout(
        shared.config.reach_timeout,
        HostConnection::connect_with(
            transport,
            client_info(),
            ClientCapabilities::default(),
            credentials,
        ),
    );
    let said = tokio::select! {
        said = hello => said,
        () = stop.cancelled() => {
            let _ = done.send(());
            return;
        }
    };
    match said {
        Ok(Ok((connection, events))) => {
            tracing::info!(host = %host.host_id, "a Host connected");
            match follow(
                &shared, &host, &wake, &stop, &seen, connection, events, &closer,
            )
            .await
            {
                Ended::Stopped => {}
                Ended::Revoked => refused(&shared, &host, &seen, "it left the Dispatcher"),
                Ended::Lost => {
                    tracing::info!(host = %host.host_id, "lost a Host's connection");
                    note(
                        &seen,
                        Reachability::Unreachable,
                        Some("its connection closed; it connects again when it can".to_owned()),
                    );
                }
            }
        }
        Ok(Err(error)) => {
            tracing::warn!(host = %host.host_id, %error, "a Host refused the Dispatcher's hello");
            note(
                &seen,
                Reachability::Refused,
                Some(format!("it refused the Dispatcher's hello: {error}")),
            );
            closer.close(CLOSE_UNAUTHENTICATED);
        }
        Err(_) => note(
            &seen,
            Reachability::Unreachable,
            Some(format!(
                "it didn't answer the Dispatcher's hello within {} seconds",
                shared.config.reach_timeout.as_secs_f32()
            )),
        ),
    }
    let _ = done.send(());
}

/// Only the current link may change the inbox. A replaced link can still have events queued.
/// Serialize the short database write with link replacement, then release the links before
/// notifying clients. A failed write needs a new snapshot, never a partially live watch.
fn update_inbox(
    shared: &Shared,
    host: &StoredHost,
    seen: &Mutex<Seen>,
    apply: impl FnOnce() -> Result<bool, String>,
) -> bool {
    let result = {
        let links = lock(&shared.links);
        if !links
            .get(&host.host_id)
            .is_some_and(|link| std::ptr::eq(link.seen.as_ref(), seen))
        {
            return false;
        }
        apply()
    };
    match result {
        Ok(changed) => {
            if changed {
                shared.push.wake.notify_one();
                shared.inbox_watchers.changed();
            }
            true
        }
        Err(why) => {
            tracing::warn!(host = %host.host_id, %why, "saving outstanding requests failed, reconnecting");
            false
        }
    }
}

#[allow(clippy::too_many_arguments)]
async fn follow(
    shared: &Arc<Shared>,
    host: &StoredHost,
    _wake: &Notify,
    stop: &CancellationToken,
    seen: &Mutex<Seen>,
    connection: HostConnection,
    mut events: mpsc::UnboundedReceiver<HostEvent>,
    closer: &websocket::Link,
) -> Ended {
    let handle = connection.handle();
    {
        let mut seen = lock(seen);
        seen.connected = true;
        seen.status = Reachability::Reachable;
        seen.why = None;
        seen.connected_at = Some(now_ms());
        seen.handle = Some(handle.clone());
    }
    if handle
        .hello()
        .features
        .iter()
        .any(|feature| feature == WATCH_PENDING_FEATURE)
    {
        let watching = match connection.send(WatchPendingRequest {}).await {
            Ok(snapshot) => update_inbox(shared, host, seen, || {
                shared.store.sync_pending(
                    &host.host_id,
                    &snapshot.requests,
                    shared.config.clock.now(),
                    &HashMap::new(),
                )?;
                lock(seen).watching_pending = true;
                // An empty snapshot can retire items answered while disconnected.
                Ok(true)
            }),
            Err(error) => {
                tracing::warn!(host = %host.host_id, %error, "watching human requests failed, reconnecting");
                false
            }
        };
        if !watching {
            return disconnect(shared, seen, connection, closer, None).await;
        }
    }
    // What the Host is to hold of the person's credentials (ADR 0036), if they're unlocked.
    shared.sync_credentials_to(&host.host_id, &handle).await;
    // Sync the person's dotfiles in the background so a cold transfer never blocks watch/carry
    // (ADR 0037).
    {
        let shared = Arc::clone(shared);
        let host_id = host.host_id.clone();
        let handle = handle.clone();
        tokio::spawn(async move { shared.sync_dotfiles_to(&host_id, &handle).await });
    }
    let ended = loop {
        tokio::select! {
            event = events.recv() => match event {
                Some(HostEvent::PendingChanged(change)) if lock(seen).watching_pending => {
                    if !update_inbox(shared, host, seen, || {
                        shared.store.change_pending(
                            &host.host_id, &change, shared.config.clock.now(),
                            None,
                        )
                    }) {
                        break None;
                    }
                }
                Some(HostEvent::CloneProgress(progress)) => {
                    shared.clone_progress(&host.host_id, progress);
                }
                Some(HostEvent::Disconnected(_)) | None => break None,
                Some(_) => {}
            },
            () = stop.cancelled() => break Some(Ended::Stopped),
        }
    };
    disconnect(shared, seen, connection, closer, ended).await
}

/// A Host can leave during the initial watch as well as while we follow it. In either
/// case preserve its close code so an explicit departure survives a Dispatcher restart.
async fn disconnect(
    shared: &Shared,
    seen: &Mutex<Seen>,
    connection: HostConnection,
    closer: &websocket::Link,
    ended: Option<Ended>,
) -> Ended {
    {
        let mut seen = lock(seen);
        seen.connected = false;
        seen.handle = None;
        seen.watching_pending = false;
    }
    shared.inbox_watchers.changed();
    shared.schedules_changed.notify_one();
    connection.shutdown().await;
    match ended {
        Some(ended) => ended,
        None if closer.peer_closed() == Some(CLOSE_REVOKED) => Ended::Revoked,
        None => Ended::Lost,
    }
}

pub(crate) fn again(error: &Error) -> bool {
    errors::is(error, errors::HOST_STOPPING) || error.code == Error::internal_error().code
}

/// The Host refused the Dispatcher: say why until it's paired again, which a restart keeps.
fn refused(shared: &Shared, host: &StoredHost, seen: &Mutex<Seen>, why: &str) {
    tracing::warn!(host = %host.host_id, %why, "a Host left the Dispatcher; it has to join again");
    shared.carries.close_host(&host.host_id);
    if let Err(error) = shared.store.set_refused(&host.host_id, Some(why)) {
        tracing::warn!(host = %host.host_id, %error, "recording a refusal failed");
    }
    note(seen, Reachability::Refused, Some(why.to_owned()));
}

fn note(seen: &Mutex<Seen>, status: Reachability, why: Option<String>) {
    let mut seen = lock(seen);
    seen.status = status;
    seen.why = why;
}
