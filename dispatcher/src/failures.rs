//! Watch opted-in turns across restarts. Never scan idle threads on initial
//! connection or keep prompt content, agent errors or responses in the inbox.
use std::sync::Mutex;

use weave_host_client::HostHandle;
use weave_host_protocol::dispatcher::NotificationKind;
use weave_host_protocol::errors;
use weave_host_protocol::threads::Activity;
use weave_host_protocol::threads::GetThreadRequest;
use weave_host_protocol::threads::ThreadId;
use weave_host_protocol::threads::ThreadListing;
use weave_host_protocol::threads::TurnState;

use crate::Shared;
use crate::link::Seen;
use crate::lock;
use crate::store::directory;
use crate::store::notifications::Origin;

pub(crate) fn active(thread: &ThreadListing) -> bool {
    matches!(thread.activity, Some(Activity::Running | Activity::Waiting))
}

pub(crate) async fn resume(shared: &Shared, host: &str, handle: &HostHandle, seen: &Mutex<Seen>) {
    let watches = shared.store.watched_turns(host).unwrap_or_else(|why| {
        tracing::warn!(%why, "restoring watched turns");
        Vec::new()
    });
    for (thread, turn) in watches {
        check(shared, host, handle, ThreadId::new(thread), Some(turn)).await;
    }
    let running = lock(seen)
        .threads
        .values()
        .filter(|t| active(t))
        .cloned()
        .collect::<Vec<_>>();
    for thread in &running {
        observe(shared, host, handle, thread, false).await;
    }
}

pub(crate) async fn observe(
    shared: &Shared,
    host: &str,
    handle: &HostHandle,
    thread: &ThreadListing,
    ended: bool,
) {
    let id = &thread.info.session_id;
    let source = Origin {
        host,
        thread: &id.0,
        directory: directory(thread),
    };
    let turn = if ended {
        match shared.store.watched_turn(host, &id.0) {
            Ok(turn) => turn,
            Err(why) => {
                tracing::warn!(%why, "reading the watched turn");
                return;
            }
        }
    } else {
        None
    };
    match shared.store.wants_failures(&source) {
        Ok(true) => {}
        Ok(false) => {
            if turn.is_some() {
                track(shared, host, id, None);
            }
            return;
        }
        Err(why) => {
            tracing::warn!(%why, "reading failure preferences");
            return;
        }
    }
    check(shared, host, handle, id.clone(), turn).await;
}

fn track(shared: &Shared, host: &str, id: &ThreadId, turn: Option<&str>) {
    if let Err(why) = shared.store.track_turn(host, &id.0, turn) {
        tracing::warn!(%why, "saving the watched turn");
    }
}

async fn check(
    shared: &Shared,
    host: &str,
    handle: &HostHandle,
    id: ThreadId,
    mut turn_id: Option<String>,
) {
    for _ in 0..64 {
        let result = handle
            .send(GetThreadRequest {
                thread_id: id.clone(),
                turn_id: turn_id.clone(),
            })
            .await;
        let got = match result {
            Ok(got) => got,
            Err(e)
                if errors::is(&e, errors::UNKNOWN_THREAD)
                    || errors::is(&e, errors::UNKNOWN_TURN) =>
            {
                track(shared, host, &id, None);
                return;
            }
            Err(_) => return,
        };
        let Some(turn) = got.latest_turn else { return };
        let Some(turn_key) = turn.turn_id else { return };
        if let Some(next) = turn.continued_in {
            turn_id = Some(next);
            continue;
        }
        if !turn.state.is_over() || (turn.state == TurnState::Interrupted && got.thread.headless) {
            track(shared, host, &id, Some(&turn_key));
            return;
        }
        if turn.state == TurnState::Failed {
            let origin = Origin {
                host,
                thread: &id.0,
                directory: directory(&got.thread),
            };
            match shared.store.thread_notice(
                origin,
                NotificationKind::Failure,
                &turn_key,
                None,
                shared.config.clock.now(),
            ) {
                Ok((_, true)) => shared.inbox_changed(),
                Ok(_) => {}
                Err(why) => {
                    tracing::warn!(%why,"recording a failed turn");
                    return;
                }
            }
        }
        track(shared, host, &id, None);
        return;
    }
}
