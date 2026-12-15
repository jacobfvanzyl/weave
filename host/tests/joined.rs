//! The connection a Host opens to the Dispatcher it joined (ADR 0030), seen from the Dispatcher's
//! end: a fake Dispatcher on a Unix socket in the test, which the Host joins with a code, and
//! which then says hello with its key and asks what a service may (ADR 0027). The Dispatcher's
//! own tests (`dispatcher/tests/`) run the real one; these check what a Host lets it do, and that
//! the Host's socket takes nothing meant for it. And the Tailscale Serve entry a Host made for
//! remote clients before they reached it through the Dispatcher (WVE-197), which it removes, here
//! through a fake Serve, so no test runs `tailscale`.

#![allow(clippy::expect_used)]

use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::Mutex;
use std::time::Duration;

use weave_rpc::Error;

use futures::future::BoxFuture;
use pretty_assertions::assert_eq;
use tokio::sync::mpsc::UnboundedReceiver;
use weave_host::Daemon;
use weave_host::DaemonConfig;
use weave_host::DaemonPaths;
use weave_host::DispatcherSettings;
use weave_host::FormerServe;
use weave_host::RemoteConfig;
use weave_host::Serve;
use weave_host_client::ConnectError;
use weave_host_client::Credentials;
use weave_host_client::HostConnection;
use weave_host_client::HostEvent;
use weave_host_client::remote::DeviceKey;
use weave_host_protocol::errors;
use weave_host_protocol::hello::ChallengeRequest;
use weave_host_protocol::hello::ClientInfo;
use weave_host_protocol::host::StatusRequest;

/// The fake Dispatcher's id and name, which the Host keeps when it joins.
const DISPATCHER: &str = "D-test";
const DISPATCHER_NAME: &str = "Dispatcher";

struct World {
    dir: tempfile::TempDir,
}

impl World {
    fn new() -> Self {
        let dir = tempfile::tempdir().expect("tempdir");
        Self { dir }
    }
    fn daemon(&self) -> Daemon {
        Daemon::new(self.config())
    }

    fn devices(&self) -> PathBuf {
        self.dir.path().join("devices.json")
    }

    fn config(&self) -> DaemonConfig {
        DaemonConfig {
            devices: Some(self.devices()),
            dispatcher: Some(DispatcherSettings {
                secure_enclave: false,
                timeout: Duration::from_secs(2),
                retry: Duration::from_millis(100),
                retry_most: Duration::from_millis(500),
                websocket: RemoteConfig::default(),
                ..DispatcherSettings::in_dir(&DaemonPaths::in_dir(self.dir.path().to_path_buf()))
            }),
            ssh: Some(Arc::new(weave_host::remotes::AsWritten)),
            git_credentials_socket: None,
            ..DaemonConfig::in_process(None)
        }
    }
}

fn info(name: &str) -> ClientInfo {
    ClientInfo {
        name: name.to_owned(),
        version: "0".to_owned(),
    }
}

async fn local(daemon: &Daemon) -> (HostConnection, UnboundedReceiver<HostEvent>) {
    HostConnection::connect(daemon.connect_in_process(), info("weave"))
        .await
        .expect("a local client")
}

#[tokio::test]
async fn an_agent_era_client_gets_the_supported_range_before_it_can_start_work() {
    use weave_host_protocol::HostClient;
    use weave_host_protocol::VersionRange;
    use weave_host_protocol::hello::Auth;
    use weave_host_protocol::hello::HelloRequest;
    use weave_rpc::Builder;

    let world = World::new();
    let daemon = world.daemon();
    Builder::new(HostClient)
        .connect_with(daemon.connect_in_process(), |cx| async move {
            let error = cx
                .send_request(HelloRequest {
                    protocol: VersionRange { min: 3, max: 3 },
                    client: info("v3"),
                    auth: Auth::Local,
                })
                .await
                .expect_err("v3 must not negotiate a v4 Host");
            assert_eq!(error.code, errors::INCOMPATIBLE_PROTOCOL);
            assert_eq!(
                error.data,
                Some(serde_json::json!(VersionRange::supported()))
            );
            let refused = cx
                .send_request(StatusRequest {})
                .await
                .expect_err("no successful hello");
            assert_eq!(refused.code, errors::UNAUTHENTICATED);
            Ok(())
        })
        .await
        .expect("version negotiation");
}

#[tokio::test]
async fn the_socket_takes_no_device_pairing_or_dispatcher_and_gives_no_challenges() {
    let world = World::new();
    let daemon = world.daemon();
    let (local, _events) = local(&daemon).await;
    let challenge = local
        .send(ChallengeRequest {})
        .await
        .expect_err("no challenge for a local client");
    assert!(
        errors::is(&challenge, errors::UNAUTHENTICATED),
        "{challenge}"
    );
    // The Host pairs with nothing: devices pair with the Dispatcher (WVE-197).
    for (credentials, said) in [
        (
            Credentials::Pair {
                code: "x".to_owned(),
                name: "iPad".to_owned(),
                key: DeviceKey::generate(),
                service: false,
            },
            "pair with the Dispatcher",
        ),
        (Credentials::Dispatcher, "only a connection the Host opened"),
    ] {
        let refused =
            HostConnection::connect_with(daemon.connect_in_process(), info("weave"), credentials)
                .await
                .err()
                .expect("refused");
        assert!(matches!(refused, ConnectError::Refused(_)), "{refused}");
        assert!(refused.to_string().contains(said), "{refused}");
    }
    // Nor does it offer, list or revoke devices, or say it does.
    assert!(!local.hello().features.iter().any(|f| f == "devices"));
    for method in ["devices/offer", "devices/list", "devices/revoke"] {
        let error = local
            .request::<serde_json::Value>(method, &serde_json::json!({}))
            .await
            .expect_err(method);
        assert_eq!(
            error.code,
            Error::method_not_found().code,
            "{method}: {error}"
        );
    }
}

/// A Tailscale Serve that records which entries the Host removes, or refuses to.
#[derive(Default)]
struct FakeServe {
    removed: Mutex<Vec<SocketAddr>>,
    /// Why removing fails, while it should.
    refuse: Mutex<Option<String>>,
}

impl FakeServe {
    fn removed(&self) -> Vec<SocketAddr> {
        self.removed.lock().expect("removed").clone()
    }

    fn refuse(&self, why: Option<&str>) {
        *self.refuse.lock().expect("refuse") = why.map(str::to_owned);
    }
}

impl Serve for FakeServe {
    fn ensure(&self, listen: SocketAddr) -> BoxFuture<'_, Result<String, String>> {
        panic!("a Host makes no Serve entry, as for {listen}");
    }

    fn remove(&self, listen: SocketAddr) -> BoxFuture<'_, Result<(), String>> {
        Box::pin(async move {
            self.removed.lock().expect("removed").push(listen);
            match self.refuse.lock().expect("refuse").clone() {
                Some(why) => Err(why),
                None => Ok(()),
            }
        })
    }
}

/// Where a Host listened for remote clients before, as `weave daemon run` says it did.
fn listened() -> SocketAddr {
    "127.0.0.1:7341".parse().expect("an address")
}

impl World {
    /// A Host that removes the Serve entry it made through `serve`.
    fn daemon_with_serve(&self, serve: &Arc<FakeServe>) -> Daemon {
        Daemon::new(DaemonConfig {
            former_serve: Some(FormerServe {
                // Each status a local client asks for looks again.
                recheck_after: Duration::ZERO,
                ..FormerServe::new(listened(), Arc::clone(serve) as Arc<dyn Serve>)
            }),
            ..self.config()
        })
    }

    /// `devices.json` as a Host before WVE-197 left it, an iPad and the Dispatcher it joined in
    /// it.
    fn served_remote_clients(&self) {
        let jwk = DeviceKey::generate().jwk();
        let file = serde_json::json!({
            "hostId": "h-1",
            "devices": [
                {"id": "d-ipad", "name": "iPad", "publicKey": jwk, "pairedAt": 1},
                {"id": DISPATCHER, "name": DISPATCHER_NAME, "publicKey": jwk, "pairedAt": 1,
                 "service": true, "joined": true}
            ]
        });
        std::fs::write(self.devices(), file.to_string()).expect("devices.json");
    }

    fn written(&self) -> serde_json::Value {
        serde_json::from_slice(&std::fs::read(self.devices()).expect("devices.json")).expect("JSON")
    }
}

#[tokio::test]
async fn a_host_in_a_new_directory_never_touches_serve() {
    let world = World::new();
    let serve = Arc::new(FakeServe::default());
    let daemon = world.daemon_with_serve(&serve);
    daemon.remove_serve_entry().await;
    let (local, _events) = local(&daemon).await;
    let status = local.send(StatusRequest {}).await.expect("host/status");
    assert_eq!(status.serve_entry, None);
    assert_eq!(serve.removed(), Vec::new());
    assert_eq!(world.written().get("serveEntryLeft"), None);
    local.shutdown().await;
    daemon.shutdown().await;
}

#[tokio::test]
async fn a_host_that_served_remote_clients_forgets_their_devices_and_removes_its_entry_once() {
    let world = World::new();
    world.served_remote_clients();
    let serve = Arc::new(FakeServe::default());
    let daemon = world.daemon_with_serve(&serve);

    // Loading, it drops the iPad and keeps the Dispatcher it joined, noting the entry is left.
    let written = world.written();
    assert_eq!(written["hostId"], "h-1");
    assert_eq!(written["devices"].as_array().map(Vec::len), Some(1));
    assert_eq!(written["devices"][0]["id"], DISPATCHER);
    assert_eq!(written["serveEntryLeft"], true);

    daemon.remove_serve_entry().await;
    assert_eq!(serve.removed(), vec![listened()]);
    assert_eq!(world.written().get("serveEntryLeft"), None);
    let (local, _events) = local(&daemon).await;
    let status = local.send(StatusRequest {}).await.expect("host/status");
    assert_eq!(status.serve_entry, None);
    local.shutdown().await;
    daemon.shutdown().await;

    // Once.
    let daemon = world.daemon_with_serve(&serve);
    daemon.remove_serve_entry().await;
    assert_eq!(serve.removed(), vec![listened()]);
    daemon.shutdown().await;
}

#[tokio::test]
async fn a_host_that_cant_remove_its_entry_says_how_and_looks_again_when_asked() {
    let world = World::new();
    world.served_remote_clients();
    let serve = Arc::new(FakeServe::default());
    serve.refuse(Some("only root may"));
    let daemon = world.daemon_with_serve(&serve);
    daemon.remove_serve_entry().await;
    let (local, _events) = local(&daemon).await;
    let status = local.send(StatusRequest {}).await.expect("host/status");
    let left = status.serve_entry.expect("the entry left");
    assert_eq!(left.port, 7341);
    assert_eq!(left.command, "sudo tailscale serve --https=7341 off");
    assert_eq!(left.why, "only root may");
    // A local client's status looked again.
    assert_eq!(serve.removed().len(), 2);
    local.shutdown().await;
    daemon.shutdown().await;

    // It tries again when it starts, and once the person has removed it, it's gone.
    let daemon = world.daemon_with_serve(&serve);
    daemon.remove_serve_entry().await;
    assert_eq!(serve.removed().len(), 3);
    serve.refuse(None);
    let (local, _events) = self::local(&daemon).await;
    let status = local.send(StatusRequest {}).await.expect("host/status");
    assert_eq!(status.serve_entry, None);
    assert_eq!(world.written().get("serveEntryLeft"), None);
    local.shutdown().await;
    daemon.shutdown().await;
}
