//! The CLI on a computer whose Host joined the Dispatcher proving that Host's key (WVE-260),
//! instead of pairing as a device: what it may ask, a key that isn't the Host's, a Host the
//! Dispatcher doesn't know, and removing the Host closing its connections.

#![allow(clippy::expect_used)]

mod common;

use std::net::SocketAddr;
use std::sync::Arc;
use std::time::Duration;

use futures::future::BoxFuture;
use pretty_assertions::assert_eq;
use weave_dispatcher::Dispatcher;
use weave_dispatcher::client::DispatcherConnection;
use weave_dispatcher::socket;
use weave_host::DaemonPaths;
use weave_host::JoinedKey;
use weave_host_client::Credentials;
use weave_host_client::remote::CloseReason;
use weave_host_client::remote::DeviceKey;
use weave_host_client::remote::connect_websocket_as;
use weave_host_protocol::devices::ListDevicesRequest;
use weave_host_protocol::dispatcher::DISPATCHER_SUBPROTOCOL;
use weave_host_protocol::dispatcher::DispatcherAddress;
use weave_host_protocol::dispatcher::JoinDispatcherRequest;
use weave_host_protocol::dispatcher::ListHostsRequest;
use weave_host_protocol::errors;
use weave_host_protocol::hello::ClientInfo;
use weave_host_protocol::websocket::CLOSE_REVOKED;
use weave_remote::access::RemoteSettings;
use weave_remote::access::Serve;

use crate::common::WAIT;
use crate::common::World;
use crate::common::dispatcher_config;
use crate::common::host_until;

#[derive(Default)]
struct FakeServe;

impl Serve for FakeServe {
    fn ensure(&self, listen: SocketAddr) -> BoxFuture<'_, Result<String, String>> {
        Box::pin(async move { Ok(format!("ws://{listen}")) })
    }

    fn remove(&self, _listen: SocketAddr) -> BoxFuture<'_, Result<(), String>> {
        Box::pin(async { Ok(()) })
    }
}

/// A Dispatcher with its WebSocket on.
fn start_remote(dir: &std::path::Path) -> (Dispatcher, tokio::task::JoinHandle<()>) {
    let remote = RemoteSettings::new(
        "127.0.0.1:0".parse().expect("an address"),
        Arc::new(FakeServe) as Arc<dyn Serve>,
    );
    let config = weave_dispatcher::DispatcherConfig {
        remote: Some(remote),
        ..dispatcher_config(dir)
    };
    let listening = socket::listen(&config.paths).expect("its socket");
    let dispatcher = Dispatcher::open(config).expect("opened");
    let serving = {
        let dispatcher = dispatcher.clone();
        tokio::spawn(async move {
            let _ = dispatcher.serve(listening.listener).await;
        })
    };
    (dispatcher, serving)
}

/// Join `world`'s Host to `dispatcher` over its WebSocket as `name`, and wait until it's connected.
async fn join(world: &World, dispatcher: &Dispatcher, name: &str) {
    let offer = dispatcher.offer_host(false).await.expect("a code");
    world
        .daemon
        .join_dispatcher(JoinDispatcherRequest {
            address: offer.address,
            code: offer.code,
            name: Some(name.to_owned()),
        })
        .await
        .expect("joined over the WebSocket");
    let host_id = world.host_id().await;
    host_until(dispatcher, &host_id, |host| host.connected).await;
}

/// A Dispatcher with its WebSocket, and `studio`'s Host joined to it over it.
async fn joined(
    studio: &World,
    dir: &std::path::Path,
) -> (Dispatcher, tokio::task::JoinHandle<()>) {
    let (dispatcher, serving) = start_remote(dir);
    join(studio, &dispatcher, "studio").await;
    (dispatcher, serving)
}

/// Say hello to the Dispatcher at `joined`'s address with `credentials`.
async fn connect(
    joined: &JoinedKey,
    credentials: Credentials,
) -> Result<DispatcherConnection, agent_client_protocol::Error> {
    connect_closing(joined, credentials)
        .await
        .map(|(connection, _closed)| connection)
}

/// As [`connect`], with how the Dispatcher closes the WebSocket once it does.
async fn connect_closing(
    joined: &JoinedKey,
    credentials: Credentials,
) -> Result<(DispatcherConnection, CloseReason), agent_client_protocol::Error> {
    let DispatcherAddress::Url(url) = &joined.address else {
        panic!("a URL for a Host elsewhere: {:?}", joined.address);
    };
    let (transport, closed) = connect_websocket_as(url, DISPATCHER_SUBPROTOCOL)
        .await
        .expect("the WebSocket");
    let client = ClientInfo {
        name: "weave-cli".to_owned(),
        version: "test".to_owned(),
    };
    DispatcherConnection::connect_with(transport, client, credentials)
        .await
        .map(|connection| (connection, closed))
}

fn as_host(joined: &JoinedKey) -> Credentials {
    Credentials::Host {
        host_id: joined.host_id.clone(),
        key: joined.key.clone(),
        dispatcher_id: Some(joined.dispatcher_id.clone()),
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn the_cli_beside_a_joined_host_asks_what_a_device_may_with_its_key() {
    let studio = World::new().await;
    let dir = tempfile::tempdir().expect("tempdir");
    let (dispatcher, serving) = joined(&studio, dir.path()).await;
    let paths = DaemonPaths::in_dir(studio.dir.path().to_owned());
    let joined = JoinedKey::load(&paths)
        .expect("readable")
        .expect("the Host joined");
    assert_eq!(joined.host_id, studio.host_id().await);
    assert_eq!(joined.host_name, "studio");
    assert_eq!(
        joined.dispatcher_id,
        dispatcher.status().expect("status").id
    );

    let cli = connect(&joined, as_host(&joined)).await.expect("proved");
    assert_eq!(cli.hello().device, None);
    let hosts = cli.send(ListHostsRequest {}).await.expect("hosts").hosts;
    assert_eq!(
        hosts.into_iter().map(|host| host.name).collect::<Vec<_>>(),
        vec!["studio"]
    );
    let refused = cli
        .send(ListDevicesRequest {})
        .await
        .expect_err("devices stay on the Dispatcher's computer");
    assert!(errors::is(&refused, errors::FORBIDDEN), "{refused}");
    cli.shutdown().await;
    dispatcher.stop().await;
    serving.abort();
}

#[tokio::test(flavor = "multi_thread")]
async fn a_key_that_isnt_the_hosts_or_a_host_it_doesnt_know_is_refused() {
    let studio = World::new().await;
    let dir = tempfile::tempdir().expect("tempdir");
    let (dispatcher, serving) = joined(&studio, dir.path()).await;
    let joined = JoinedKey::load(&DaemonPaths::in_dir(studio.dir.path().to_owned()))
        .expect("readable")
        .expect("the Host joined");

    let wrong_key = Credentials::Host {
        host_id: joined.host_id.clone(),
        key: DeviceKey::generate(),
        dispatcher_id: None,
    };
    let refused = connect(&joined, wrong_key).await.err().expect("refused");
    assert!(errors::is(&refused, errors::UNAUTHENTICATED), "{refused}");

    let unknown = Credentials::Host {
        host_id: "nobody".to_owned(),
        key: joined.key.clone(),
        dispatcher_id: None,
    };
    let refused = connect(&joined, unknown).await.err().expect("refused");
    assert!(errors::is(&refused, errors::UNAUTHENTICATED), "{refused}");

    let elsewhere = Credentials::Host {
        host_id: joined.host_id.clone(),
        key: joined.key.clone(),
        dispatcher_id: Some("another".to_owned()),
    };
    let refused = connect(&joined, elsewhere).await.err().expect("refused");
    assert!(refused.message.contains("another Dispatcher"), "{refused}");
    dispatcher.stop().await;
    serving.abort();
}

#[tokio::test(flavor = "multi_thread")]
async fn removing_the_host_closes_its_clis_connections_and_refuses_its_key() {
    let studio = World::new().await;
    let mini = World::new().await;
    let dir = tempfile::tempdir().expect("tempdir");
    let (dispatcher, serving) = joined(&studio, dir.path()).await;
    // Another Host keeps the WebSocket on once studio goes.
    join(&mini, &dispatcher, "mini").await;
    // Read before the Host forgets the Dispatcher, as a CLI started earlier would have.
    let joined = JoinedKey::load(&DaemonPaths::in_dir(studio.dir.path().to_owned()))
        .expect("readable")
        .expect("the Host joined");
    let (cli, closed) = connect_closing(&joined, as_host(&joined))
        .await
        .expect("proved");

    dispatcher.remove_host("studio").await.expect("removed");
    tokio::time::timeout(WAIT, async {
        while closed.get().is_none() {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("closed in time");
    assert_eq!(closed.get().map(|(code, _)| code), Some(CLOSE_REVOKED));
    assert!(dispatcher.status().expect("status").remote.is_some());

    let refused = connect(&joined, as_host(&joined))
        .await
        .err()
        .expect("refused");
    assert!(errors::is(&refused, errors::UNAUTHENTICATED), "{refused}");
    cli.shutdown().await;
    dispatcher.stop().await;
    serving.abort();
}
