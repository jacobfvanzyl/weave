//! The Dispatcher against in-process Hosts that join it (ADR 0030): joining with a code its
//! socket gave, connecting again after a Host restarts, and starting work once across its own
//! restarts.

#![allow(clippy::expect_used)]

mod common;

use pretty_assertions::assert_eq;
use weave_host_protocol::dispatcher::LeaveDispatcherRequest;
use weave_host_protocol::dispatcher::Reachability;

use crate::common::World;
use crate::common::host_until;
use crate::common::start;

#[tokio::test(flavor = "multi_thread")]
async fn a_host_that_leaves_the_dispatcher_is_left_until_it_joins_again() {
    let studio = World::new().await;
    let dir = tempfile::tempdir().expect("tempdir");
    let (dispatcher, serving) = start(dir.path());
    studio.join(&dispatcher, dir.path(), "studio").await;
    let host_id = studio.host_id().await;
    host_until(&dispatcher, &host_id, |host| host.connected).await;

    let local = studio.local().await;
    local
        .send(LeaveDispatcherRequest {})
        .await
        .expect("dispatcher/leave");
    local.shutdown().await;
    assert_eq!(studio.daemon.dispatcher(), None);
    let left = host_until(&dispatcher, &host_id, |host| {
        host.status == Reachability::Refused
    })
    .await;
    assert!(!left.connected);
    assert_eq!(left.why.as_deref(), Some("it left the Dispatcher"));

    // Leaving stands across a restart, and work waits for the Host meanwhile.
    dispatcher.stop().await;
    serving.abort();
    let _ = serving.await;
    let (dispatcher, serving) = start(dir.path());
    let still = host_until(&dispatcher, &host_id, |host| {
        host.status == Reachability::Refused
    })
    .await;
    assert!(!still.connected);
    studio.join(&dispatcher, dir.path(), "studio").await;
    host_until(&dispatcher, &host_id, |h| h.connected).await;
    dispatcher.stop().await;
    serving.abort();
}
