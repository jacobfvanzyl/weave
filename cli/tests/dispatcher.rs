//! `weave dispatcher connect` (WVE-176) against a Dispatcher in the test, on a loopback
//! WebSocket with a fake Tailscale Serve, as a Dispatcher on another computer: then `weave hosts`
//! and `weave schedules` reach it through the pairing, and `disconnect` forgets it. With a Host
//! on this computer, also in the test, `connect` offers to have it join the Dispatcher too, and
//! `weave hosts add` has it join, here, over SSH, or with a code (ADR 0030). `weave projects` registers
//! directories on both (WVE-189).

#![allow(clippy::expect_used)]

use std::net::SocketAddr;
use std::path::PathBuf;
use std::process::Command;
use std::process::Output;
use std::sync::Arc;
use std::time::Duration;

use futures::future::BoxFuture;
use pretty_assertions::assert_eq;
use tokio::runtime::Runtime;
use weave_dispatcher::Dispatcher;
use weave_dispatcher::DispatcherConfig;
use weave_dispatcher::DispatcherPaths;
use weave_dispatcher::client::DispatcherConnection;
use weave_dispatcher::socket;
use weave_host::Daemon;
use weave_host::DaemonConfig;
use weave_host::DispatcherSettings;
use weave_host_protocol::devices::Device;
use weave_host_protocol::devices::ListDevicesRequest;
use weave_host_protocol::devices::OfferDeviceRequest;
use weave_host_protocol::devices::RevokeDeviceRequest;
use weave_host_protocol::dispatcher::JoinDispatcherRequest;
use weave_host_protocol::dispatcher::JoinedDispatcher;
use weave_host_protocol::dispatcher::OfferHostRequest;
use weave_host_protocol::hello::ClientInfo;
use weave_remote::access::RemoteSettings;
use weave_remote::access::Serve;

/// A Serve that hands out `ws://` URLs to the listener itself.
struct FakeServe;

impl Serve for FakeServe {
    fn ensure(&self, listen: SocketAddr) -> BoxFuture<'_, Result<String, String>> {
        Box::pin(async move { Ok(format!("ws://{listen}")) })
    }

    fn remove(&self, _listen: SocketAddr) -> BoxFuture<'_, Result<(), String>> {
        Box::pin(async { Ok(()) })
    }
}

/// A Dispatcher in a directory of its own, as on another computer, and a computer's state for
/// `weave` apart from it.
struct World {
    dir: tempfile::TempDir,
    paths: DispatcherPaths,
    dispatcher: Dispatcher,
    /// This computer's Host, when the test runs one.
    host: Option<Daemon>,
    /// A Host on another computer, with the fake agent, when the test runs one.
    elsewhere: Option<Daemon>,
    runtime: Runtime,
}

impl World {
    fn new() -> Self {
        let dir = tempfile::tempdir().expect("tempdir");
        let paths = DispatcherPaths::in_dir(dir.path().join("elsewhere/dispatcher"));
        let runtime = tokio::runtime::Builder::new_multi_thread()
            .enable_all()
            .build()
            .expect("runtime");
        let remote = RemoteSettings::new(
            "127.0.0.1:0".parse().expect("an address"),
            Arc::new(FakeServe),
        );
        let config = DispatcherConfig {
            name: "Dispatcher".to_owned(),
            secure_enclave: false,
            remote: Some(remote),
            ..DispatcherConfig::new(paths.clone())
        };
        let dispatcher = runtime.block_on(async {
            let listening = socket::listen(&config.paths).expect("its socket");
            let dispatcher = Dispatcher::open(config).expect("opened");
            let serving = dispatcher.clone();
            tokio::spawn(async move { serving.serve(listening.listener).await });
            dispatcher
        });
        Self {
            dir,
            paths,
            dispatcher,
            host: None,
            elsewhere: None,
            runtime,
        }
    }

    /// Run a Host as on another computer, whose agent `fake` is the fake agent and whose home
    /// is `elsewhere/home`, and have it join the Dispatcher as `name`.
    fn start_host_elsewhere(&mut self, name: &str) {
        let dir = self.dir.path().join("elsewhere");
        std::fs::create_dir_all(dir.join("home/work")).expect("its home");
        std::fs::write(dir.join("config.toml"), "").expect("its config");
        let paths = weave_host::DaemonPaths::in_dir(dir.join("host"));
        paths.prepare().expect("its directory");
        let mut config = DaemonConfig::in_process(Some(dir.join("config.toml")));
        config.devices = Some(paths.devices());
        config.home = Some(dir.join("home"));
        isolate_git(&mut config);
        config.dispatcher = Some(DispatcherSettings {
            secure_enclave: false,
            ..DispatcherSettings::in_dir(&paths)
        });
        let host = Daemon::new(config);
        // Going through the CLI socket waits for serve to bind the Host
        // socket. A direct call can return a code before that socket exists.
        let local = self.local();
        self.runtime.block_on(async {
            let offer = local
                .send(OfferHostRequest { here: true })
                .await
                .expect("hosts/offer");
            local.shutdown().await;
            host.join_dispatcher(JoinDispatcherRequest {
                address: offer.address,
                code: offer.code,
                name: Some(name.to_owned()),
            })
            .await
            .expect("joined");
        });
        let deadline = std::time::Instant::now() + Duration::from_secs(10);
        while !self
            .dispatcher
            .hosts()
            .expect("its Hosts")
            .iter()
            .any(|host| host.name == name && host.connected)
        {
            assert!(std::time::Instant::now() < deadline, "connected in time");
            std::thread::sleep(Duration::from_millis(20));
        }
        self.elsewhere = Some(host);
    }

    /// Run a Host on this computer, where `weave` finds it, which can join the Dispatcher, and
    /// whose agent `fake` is the fake agent and whose home is `here/home`, as [`Self::home`]
    /// gives it to `weave`.
    fn start_host(&mut self) {
        let dir = self.dir.path().join("here");
        std::fs::create_dir_all(dir.join("home")).expect("its home");
        std::fs::write(dir.join("config.toml"), "").expect("its config");
        let paths = weave_host::DaemonPaths::in_dir(dir.join("host"));
        let mut config = DaemonConfig::in_process(Some(dir.join("config.toml")));
        config.devices = Some(paths.devices());
        config.home = Some(self.home());
        isolate_git(&mut config);
        config.dispatcher = Some(DispatcherSettings {
            secure_enclave: false,
            ..DispatcherSettings::in_dir(&paths)
        });
        let host = self.runtime.block_on(async {
            let listening = weave_host::socket::listen(&paths).expect("the Host's socket");
            let host = Daemon::new(config);
            let serving = host.clone();
            tokio::spawn(async move {
                let listener = listening.listener;
                serving.serve(listener, None).await;
            });
            host
        });
        self.host = Some(host);
    }

    /// The Dispatcher this computer's Host joined.
    fn joined(&self) -> Option<JoinedDispatcher> {
        self.host.as_ref().expect("a Host here").dispatcher()
    }

    /// Revocation clears the Host's live connection before removing the record the
    /// next CLI process reads. Wait for both views of that change.
    fn forgotten(&self) {
        let paths = weave_host::DaemonPaths::in_dir(self.dir.path().join("here/host"));
        let record = paths.dispatcher();
        let deadline = std::time::Instant::now() + Duration::from_secs(10);
        while self.joined().is_some() || record.exists() {
            assert!(std::time::Instant::now() < deadline, "forgotten in time");
            std::thread::sleep(Duration::from_millis(20));
        }
    }

    /// The names of the Hosts that joined the Dispatcher.
    fn names(&self) -> Vec<String> {
        self.dispatcher
            .hosts()
            .expect("its Hosts")
            .into_iter()
            .map(|host| host.name)
            .collect()
    }

    /// The Dispatcher's own CLI, on its socket.
    fn local(&self) -> DispatcherConnection {
        self.runtime.block_on(async {
            DispatcherConnection::connect(
                socket::connect(&self.paths.socket())
                    .await
                    .expect("the socket"),
                ClientInfo {
                    name: "test".to_owned(),
                    version: "0".to_owned(),
                },
            )
            .await
            .expect("hello")
        })
    }

    /// A code from the Dispatcher's computer, and the URL to pair at.
    fn offer(&self) -> (String, String) {
        let local = self.local();
        let offer = self.runtime.block_on(async {
            let offer = local
                .send(OfferDeviceRequest { name: None })
                .await
                .expect("devices/offer");
            local.shutdown().await;
            offer
        });
        (offer.url.expect("a URL"), offer.code)
    }

    /// This computer's state, where its pairing goes; no Dispatcher runs from it.
    fn state(&self) -> PathBuf {
        self.dir.path().join("here/state")
    }

    /// This computer's home directory, for what `weave` puts under `~`.
    fn home(&self) -> PathBuf {
        self.dir.path().join("here/home")
    }

    fn command(&self, args: &[&str]) -> Command {
        let mut command = Command::new(env!("CARGO_BIN_EXE_weave"));
        command
            .args(args)
            .env("XDG_STATE_HOME", self.state())
            .env("XDG_CONFIG_HOME", self.dir.path().join("here/config"))
            .env("WEAVE_DAEMON_DIR", self.dir.path().join("here/host"))
            .env_remove("WEAVE_DISPATCHER_DIR")
            .env_remove("WEAVE_AGENT_PROCESS")
            .env_remove("RUST_LOG");
        command
    }

    fn weave(&self, args: &[&str]) -> Output {
        self.command(args).output().expect("run weave")
    }

    /// Wait until the Dispatcher is connected to every Host that joined it. A Host that has
    /// just joined is connected a moment later, once it has answered the Dispatcher's hello.
    fn hosts_connected(&self) {
        let deadline = std::time::Instant::now() + Duration::from_secs(30);
        loop {
            let hosts = json(&self.weave(&["hosts", "list", "--json"]));
            let hosts = hosts.as_array().expect("the Hosts");
            if !hosts.is_empty() && hosts.iter().all(|host| host["connected"] == true) {
                return;
            }
            assert!(std::time::Instant::now() < deadline, "{hosts:?}");
            std::thread::sleep(Duration::from_millis(20));
        }
    }

    /// `weave args…` on the Dispatcher's own computer.
    fn weave_there(&self, args: &[&str]) -> Output {
        self.command(args)
            .env("WEAVE_DISPATCHER_DIR", &self.paths.dir)
            .output()
            .expect("run weave")
    }
}

impl Drop for World {
    fn drop(&mut self) {
        let dispatcher = self.dispatcher.clone();
        self.runtime
            .block_on(async move { dispatcher.stop().await });
        if let Some(host) = &self.host {
            host.stop();
        }
        if let Some(host) = &self.elsewhere {
            host.stop();
        }
    }
}

fn said(output: &Output) -> String {
    format!(
        "{}{}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    )
}

fn json(output: &Output) -> serde_json::Value {
    assert!(output.status.success(), "{}", said(output));
    serde_json::from_slice(&output.stdout).expect("JSON")
}

#[test]
fn a_computer_paired_with_the_dispatcher_asks_it_from_there() {
    let world = World::new();
    let (url, code) = world.offer();
    let connected = world.weave(&["dispatcher", "connect", &url, &code, "--name", "laptop"]);
    assert!(connected.status.success(), "{}", said(&connected));
    assert!(
        said(&connected).contains("Paired this computer"),
        "{}",
        said(&connected)
    );
    assert!(
        said(&connected).contains("No weave Host runs here"),
        "{}",
        said(&connected)
    );

    let local = world.local();
    let devices = world.runtime.block_on(async {
        local
            .send(ListDevicesRequest {})
            .await
            .expect("devices/list")
            .devices
    });
    assert_eq!(
        devices
            .iter()
            .map(|device| device.name.as_str())
            .collect::<Vec<_>>(),
        vec!["laptop"]
    );
    let device_id = devices[0].id.clone();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt as _;
        for file in ["dispatcher.json", "key.json"] {
            let path = world.state().join("weave/client").join(file);
            let mode = std::fs::metadata(&path).expect(file).permissions().mode();
            assert_eq!(mode & 0o777, 0o600, "{file}");
        }
    }

    // No Dispatcher runs here, so commands reach the paired one.
    assert_eq!(
        json(&world.weave(&["hosts", "list", "--json"])),
        serde_json::json!([])
    );
    assert_eq!(
        json(&world.weave(&["schedules", "list", "--json"])),
        serde_json::json!([])
    );
    assert_eq!(
        json(&world.weave(&["inbox", "list", "--json"])),
        serde_json::json!([])
    );
    let inbox = world.weave(&["inbox"]);
    assert!(inbox.status.success(), "{}", said(&inbox));
    assert!(said(&inbox).contains("No outstanding requests."));
    let status = json(&world.weave(&["dispatcher", "status", "--json"]));
    assert_eq!(status["paired"]["deviceId"], serde_json::json!(device_id));
    assert_eq!(status["status"]["devices"], serde_json::json!(1));
    let shown = world.weave(&["dispatcher"]);
    assert!(
        said(&shown).contains("which this computer is paired with"),
        "{}",
        said(&shown)
    );

    // What only the Dispatcher's own computer does is refused from here.
    let start = world.weave(&["dispatcher", "start"]);
    assert!(!start.status.success());
    assert!(
        said(&start).contains("is for that computer"),
        "{}",
        said(&start)
    );
    for asked in [
        &["devices"][..],
        &["pair"],
        &["devices", "revoke", &device_id],
    ] {
        let refused = world.weave(asked);
        assert!(!refused.status.success(), "{asked:?}");
        assert!(
            said(&refused).contains("managed there"),
            "{asked:?}: {}",
            said(&refused)
        );
    }

    // A development Dispatcher directory never reaches the paired one.
    let development = world
        .command(&["hosts"])
        .env("WEAVE_DISPATCHER_DIR", world.dir.path().join("here/dev"))
        .output()
        .expect("run weave");
    assert!(!development.status.success(), "{}", said(&development));
    assert!(
        said(&development).contains("isn't running"),
        "{}",
        said(&development)
    );

    // Revoked there, it's refused, and says where it tried.
    world.runtime.block_on(async {
        local
            .send(RevokeDeviceRequest {
                device_id: device_id.clone(),
            })
            .await
            .expect("devices/revoke");
    });
    let revoked = world.weave(&["hosts"]);
    assert!(!revoked.status.success());
    assert!(
        said(&revoked).contains("didn't answer"),
        "{}",
        said(&revoked)
    );

    // Forgotten here, commands look for a Dispatcher here only.
    let disconnected = world.weave(&["dispatcher", "disconnect"]);
    assert!(disconnected.status.success(), "{}", said(&disconnected));
    assert!(
        said(&disconnected).contains("devices revoke"),
        "{}",
        said(&disconnected)
    );
    assert!(!world.state().join("weave/client/dispatcher.json").exists());
    let alone = world.weave(&["hosts"]);
    assert!(said(&alone).contains("isn't running"), "{}", said(&alone));
    world.runtime.block_on(local.shutdown());
}

#[test]
fn pair_and_devices_are_the_dispatchers_on_its_computer() {
    let world = World::new();
    let offered = json(&world.weave_there(&["pair", "--json"]));
    let url = offered["url"].as_str().expect("a URL");
    let code = offered["code"].as_str().expect("a code");
    assert!(offered["expiresAt"].as_u64().is_some(), "{offered}");
    let connected = world.weave(&["dispatcher", "connect", url, code, "--name", "laptop"]);
    assert!(connected.status.success(), "{}", said(&connected));

    let devices: Vec<Device> =
        serde_json::from_value(json(&world.weave_there(&["devices", "list", "--json"])))
            .expect("the Dispatcher's Devices");
    assert_eq!(
        devices
            .iter()
            .map(|device| device.name.as_str())
            .collect::<Vec<_>>(),
        vec!["laptop"]
    );
    let listed = world.weave_there(&["devices"]);
    assert!(said(&listed).contains("laptop"), "{}", said(&listed));
    let revoked = world.weave_there(&["devices", "revoke", &devices[0].id]);
    assert!(revoked.status.success(), "{}", said(&revoked));
    assert!(said(&revoked).contains("Revoked"), "{}", said(&revoked));
    let none = world.weave_there(&["devices"]);
    assert!(
        said(&none).contains("No device is paired"),
        "{}",
        said(&none)
    );
}

#[test]
fn a_code_pairs_one_computer_once_and_a_failed_pairing_keeps_the_last() {
    let world = World::new();
    let (url, code) = world.offer();
    let first = world.weave(&["dispatcher", "connect", &url, &code]);
    assert!(first.status.success(), "{}", said(&first));
    let again = world.weave(&["dispatcher", "connect", &url, &code]);
    assert!(!again.status.success());
    assert!(
        said(&again).contains("couldn't be authenticated"),
        "{}",
        said(&again)
    );
    // The pairing that failed leaves the one before it working.
    assert_eq!(
        json(&world.weave(&["hosts", "list", "--json"])),
        serde_json::json!([])
    );
}

/// A stand-in for `ssh` that runs the command it's given here, as on the Dispatcher's computer:
/// `weave` is this build, and its Dispatcher is the test's.
fn fake_ssh(world: &World) -> PathBuf {
    let bin = world.dir.path().join("bin");
    std::fs::create_dir_all(&bin).expect("bin");
    #[cfg(unix)]
    std::os::unix::fs::symlink(env!("CARGO_BIN_EXE_weave"), bin.join("weave")).expect("weave");
    let script = bin.join("fake-ssh");
    std::fs::write(
        &script,
        format!(
            "#!/bin/sh\n# -o BatchMode=yes <destination> <command>\nexport PATH='{}':\"$PATH\"\n\
             export WEAVE_DISPATCHER_DIR='{}'\neval \"$4\"\n",
            bin.display(),
            world.paths.dir.display()
        ),
    )
    .expect("the script");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt as _;
        std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).expect("mode");
    }
    script
}

#[test]
fn connect_pairs_over_ssh_with_the_code_pair_shows_there() {
    let world = World::new();
    let connected = world
        .command(&["dispatcher", "connect", "me@homelab"])
        .env("WEAVE_SSH", fake_ssh(&world))
        .output()
        .expect("run weave");
    assert!(connected.status.success(), "{}", said(&connected));
    assert!(
        said(&connected).contains("the Dispatcher on homelab"),
        "{}",
        said(&connected)
    );
    let status = json(&world.weave(&["dispatcher", "status", "--json"]));
    assert_eq!(status["paired"]["computer"], serde_json::json!("homelab"));
}

#[test]
fn connect_offers_to_have_this_computers_host_join_too() {
    let mut world = World::new();
    world.start_host();

    // With no terminal to ask in, it only says how.
    let (url, code) = world.offer();
    let asked = world.weave(&["dispatcher", "connect", &url, &code, "--name", "laptop"]);
    assert!(asked.status.success(), "{}", said(&asked));
    assert!(
        said(&asked).contains("`weave hosts add` has this computer's Host join the Dispatcher"),
        "{}",
        said(&asked)
    );
    assert!(world.names().is_empty());

    // Told to, this computer's Host joins, by the same name, over the Dispatcher's WebSocket.
    let (url, code) = world.offer();
    let both = world.weave(&[
        "dispatcher",
        "connect",
        &url,
        &code,
        "--name",
        "laptop",
        "--host",
    ]);
    assert!(both.status.success(), "{}", said(&both));
    assert!(
        said(&both).contains("This computer's Host joined the Dispatcher as laptop"),
        "{}",
        said(&both)
    );
    assert_eq!(world.names(), vec!["laptop"]);
    let joined = world.joined().expect("joined");
    assert_eq!(joined.host_name, "laptop");

    // Joined already, it leaves it.
    let (url, code) = world.offer();
    let again = world.weave(&["dispatcher", "connect", &url, &code, "--host"]);
    assert!(again.status.success(), "{}", said(&again));
    assert!(
        said(&again).contains("already joined the Dispatcher, as laptop"),
        "{}",
        said(&again)
    );

    // Removed, it forgets the Dispatcher; `weave hosts add` alone has it join again, through
    // the pairing.
    let removed = world.weave(&["hosts", "remove", "laptop"]);
    assert!(removed.status.success(), "{}", said(&removed));
    world.forgotten();
    let added = json(&world.weave(&["hosts", "add", "--name", "studio", "--json"]));
    assert_eq!(added["hostName"], serde_json::json!("studio"));
    assert_eq!(world.names(), vec!["studio"]);
}

#[test]
fn a_computer_whose_host_joined_asks_the_dispatcher_with_the_hosts_key() {
    let mut world = World::new();
    world.start_host();

    // Unpaired and unjoined, it says how to join.
    let alone = world.weave(&["hosts", "list"]);
    assert!(!alone.status.success());
    assert!(said(&alone).contains("weave hosts add"), "{}", said(&alone));

    // This computer's Host joins with a code from the Dispatcher's computer; this computer
    // never pairs.
    let offer = json(&world.weave_there(&["hosts", "add", "--code", "--json"]));
    let joined = world.weave(&[
        "hosts",
        "add",
        offer["address"]["url"].as_str().expect("a URL"),
        offer["code"].as_str().expect("a code"),
        "--name",
        "laptop",
    ]);
    assert!(joined.status.success(), "{}", said(&joined));
    assert!(!world.state().join("weave/client/dispatcher.json").exists());

    // Then the Dispatcher's commands reach it with the Host's key.
    world.hosts_connected();
    let hosts = json(&world.weave(&["hosts", "list", "--json"]));
    assert_eq!(hosts[0]["name"], serde_json::json!("laptop"));
    let projects = world.weave(&["projects", "list", "--json"]);
    assert!(projects.status.success(), "{}", said(&projects));
    let status = world.weave(&["dispatcher", "status"]);
    assert!(status.status.success(), "{}", said(&status));
    assert!(
        said(&status).contains("which this computer's Host joined as laptop"),
        "{}",
        said(&status)
    );
    let status = json(&world.weave(&["dispatcher", "status", "--json"]));
    assert_eq!(status["host"]["hostName"], serde_json::json!("laptop"));
    assert_eq!(status["paired"], serde_json::Value::Null);

    // Removed from the Dispatcher, the Host forgets it, and so does this computer's CLI.
    let removed = world.weave_there(&["hosts", "remove", "laptop"]);
    assert!(removed.status.success(), "{}", said(&removed));
    world.forgotten();
    let gone = world.weave(&["hosts", "list"]);
    assert!(!gone.status.success());
    assert!(said(&gone).contains("weave hosts add"), "{}", said(&gone));
}

#[test]
fn hosts_add_joins_a_host_with_a_code_or_over_ssh() {
    let mut world = World::new();
    world.start_host();
    let (url, code) = world.offer();
    let paired = world.weave(&["dispatcher", "connect", &url, &code, "--no-host"]);
    assert!(paired.status.success(), "{}", said(&paired));

    // A code for a computer SSH doesn't reach, which `weave hosts add` there takes.
    let shown = world.weave(&["hosts", "add", "--code"]);
    assert!(shown.status.success(), "{}", said(&shown));
    assert!(
        said(&shown).contains("weave hosts add ws://127.0.0.1:"),
        "{}",
        said(&shown)
    );
    let offer = json(&world.weave(&["hosts", "add", "--code", "--json"]));
    let joined = json(&world.weave(&[
        "hosts",
        "add",
        offer["address"]["url"].as_str().expect("a URL"),
        offer["code"].as_str().expect("a code"),
        "--name",
        "mini",
        "--json",
    ]));
    assert_eq!(joined["hostName"], serde_json::json!("mini"));
    assert_eq!(world.names(), vec!["mini"]);
    let refused = world.weave(&[
        "hosts",
        "add",
        offer["address"]["url"].as_str().expect("a URL"),
        offer["code"].as_str().expect("a code"),
    ]);
    assert!(!refused.status.success(), "a code joins once");

    // Over SSH, it runs that there with a code of its own.
    let removed = world.weave(&["hosts", "remove", "mini"]);
    assert!(removed.status.success(), "{}", said(&removed));
    world.forgotten();
    let over_ssh = world
        .command(&["hosts", "add", "me@studio"])
        .env("WEAVE_SSH", fake_ssh(&world))
        .output()
        .expect("run weave");
    assert!(over_ssh.status.success(), "{}", said(&over_ssh));
    assert!(
        said(&over_ssh).contains("me@studio's Host joined the Dispatcher as studio"),
        "{}",
        said(&over_ssh)
    );
    assert_eq!(world.names(), vec!["studio"]);
}

fn repository(dir: &std::path::Path, remote: &str) {
    std::fs::create_dir_all(dir).expect("its directory");
    for args in [
        &["init", "-q", "-b", "main"][..],
        &["remote", "add", "origin", remote],
        &["commit", "-q", "--allow-empty", "-m", "start"],
    ] {
        let status = Command::new("git")
            .args(args)
            .current_dir(dir)
            .env("GIT_CONFIG_GLOBAL", "/dev/null")
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env("GIT_AUTHOR_NAME", "Test")
            .env("GIT_AUTHOR_EMAIL", "test@example.com")
            .env("GIT_COMMITTER_NAME", "Test")
            .env("GIT_COMMITTER_EMAIL", "test@example.com")
            .status()
            .expect("git");
        assert!(status.success(), "git {args:?}");
    }
}

/// `output`'s stdout as `T`, the protocol type `--json` claims to print.
fn parsed<T: serde::de::DeserializeOwned>(output: &Output) -> T {
    assert!(output.status.success(), "{}", said(output));
    serde_json::from_slice(&output.stdout)
        .unwrap_or_else(|error| panic!("{error}: {}", String::from_utf8_lossy(&output.stdout)))
}

fn same_place(left: &std::path::Path, right: &std::path::Path) -> bool {
    left.canonicalize().ok() == right.canonicalize().ok()
}

/// `weave projects` (WVE-189) against a Dispatcher in the test, through this computer's
/// pairing: a repository on another computer's Host registered there with `--host`, a clone of
/// it here offered to it and joined with `--to`, a plain directory, renaming, removing a
/// location and a Project, and the last listing while the Dispatcher is away.
#[test]
fn projects_name_directories_on_your_hosts() {
    use weave_host_protocol::dispatcher::Project;
    use weave_host_protocol::dispatcher::ProjectKind;

    let mut world = World::new();
    world.start_host();
    world.start_host_elsewhere("studio");
    let (url, code) = world.offer();
    let paired = world.weave(&[
        "dispatcher",
        "connect",
        &url,
        &code,
        "--name",
        "laptop",
        "--host",
    ]);
    assert!(paired.status.success(), "{}", said(&paired));
    let elsewhere = world.dir.path().join("elsewhere/home");
    repository(&elsewhere.join("odin"), "https://github.com/j/odin.git");
    std::fs::create_dir_all(elsewhere.join("notes")).expect("notes there");
    let here = world.dir.path().join("here/code/odin");
    repository(&here, "git@github.com:j/odin.git");
    std::fs::create_dir_all(here.join("src")).expect("a directory in the clone");
    let weave_in = |cwd: &std::path::Path, args: &[&str]| {
        world
            .command(args)
            .current_dir(cwd)
            .output()
            .expect("run weave")
    };

    // None yet.
    let none = world.weave(&["projects"]);
    assert!(none.status.success(), "{}", said(&none));
    assert!(
        said(&none).contains("You have no Projects"),
        "{}",
        said(&none)
    );

    // A repository on studio, registered from here, by its primary worktree there.
    let odin: Project =
        parsed(&world.weave(&["projects", "add", "--host", "studio", "~/odin", "--json"]));
    assert_eq!(
        (odin.name.as_str(), odin.kind, odin.remote.as_deref()),
        ("odin", ProjectKind::Git, Some("github.com/j/odin"))
    );
    assert_eq!(odin.locations.len(), 1);
    assert!(
        same_place(&odin.locations[0].path, &elsewhere.join("odin")),
        "{odin:?}"
    );
    let notes: Project = parsed(&world.weave(&[
        "projects", "add", "--host", "studio", "~/notes", "--name", "Notes", "--json",
    ]));
    assert_eq!(notes.kind, ProjectKind::Directory);
    assert_eq!(notes.locations[0].path, elsewhere.join("notes"));

    // Its clone here, from a directory in it: with nobody to ask, it says how; with --to, it
    // joins, by its primary worktree here.
    let unasked = weave_in(&here.join("src"), &["projects", "add"]);
    assert!(!unasked.status.success());
    assert!(
        said(&unasked)
            .contains("odin has this repository on studio: `weave projects add --to odin`"),
        "{}",
        said(&unasked)
    );
    let joined: Project = parsed(&weave_in(
        &here.join("src"),
        &["projects", "add", "--to", "ODIN", "--json"],
    ));
    assert_eq!(joined.id, odin.id);
    assert_eq!(joined.locations.len(), 2);
    assert!(same_place(&joined.locations[1].path, &here), "{joined:?}");
    let again = weave_in(&here, &["projects", "add"]);
    assert!(again.status.success(), "{}", said(&again));
    assert!(
        said(&again).contains("is odin's already"),
        "{}",
        said(&again)
    );
    // A second location on one Host, and a directory for a git Project, are refused.
    let second = weave_in(
        world.dir.path(),
        &[
            "projects", "add", "--host", "studio", "~/notes", "--to", "odin",
        ],
    );
    assert!(!second.status.success());
    assert!(
        said(&second).contains("on studio already"),
        "{}",
        said(&second)
    );

    let listed: Vec<Project> = parsed(&world.weave(&["projects", "list", "--json"]));
    assert_eq!(
        listed
            .iter()
            .map(|project| project.name.as_str())
            .collect::<Vec<_>>(),
        vec!["Notes", "odin"]
    );
    let shown = world.weave(&["projects"]);
    assert!(
        said(&shown).contains("odin  git, github.com/j/odin"),
        "{}",
        said(&shown)
    );
    assert!(said(&shown).contains("  studio  "), "{}", said(&shown));
    let one: Project = parsed(&world.weave(&["projects", "show", "odin", "--json"]));
    assert_eq!(one, joined);
}

/// `command` as the person runs it here: with `world`'s home directory as theirs, and git
/// knowing them only from what's given here, as `identity` says, never from the computer's own
/// configuration.
/// A Host in the test runs git as the person would, away from the configuration of whoever runs
/// the tests, as `Test`, and takes SSH hosts as written, never reading their SSH configuration.
fn isolate_git(config: &mut DaemonConfig) {
    config.ssh = Some(std::sync::Arc::new(weave_host::remotes::AsWritten));
    let mut environment = config.environment.get();
    for (name, value) in [
        ("GIT_CONFIG_GLOBAL", "/dev/null"),
        ("GIT_CONFIG_NOSYSTEM", "1"),
        ("GIT_AUTHOR_NAME", "Test"),
        ("GIT_AUTHOR_EMAIL", "test@example.com"),
        ("GIT_COMMITTER_NAME", "Test"),
        ("GIT_COMMITTER_EMAIL", "test@example.com"),
    ] {
        environment.vars.insert(name.to_owned(), value.to_owned());
    }
    config.environment = environment.into();
}

#[test]
fn git_credential_helper_authenticates_only_the_projects_remote() {
    use std::collections::BTreeMap;
    use std::io::Write as _;
    use std::process::Stdio;

    let mut world = World::new();
    world.start_host();
    // Connect the CLI and join this computer's Host to the Dispatcher.
    let (url, code) = world.offer();
    let connected = world.weave(&[
        "dispatcher",
        "connect",
        &url,
        &code,
        "--name",
        "laptop",
        "--host",
    ]);
    assert!(connected.status.success(), "{}", said(&connected));
    let host = world.host.as_ref().expect("host").clone();
    let git_socket = world.dir.path().join("here/host/git-credentials.sock");
    let server_socket = git_socket.clone();
    let server_host = host.clone();
    world.runtime.spawn(async move {
        let _ = server_host.serve_git_credentials(&server_socket).await;
    });
    let deadline = std::time::Instant::now() + Duration::from_secs(5);
    while !git_socket.exists() {
        assert!(std::time::Instant::now() < deadline, "git socket bound");
        std::thread::sleep(Duration::from_millis(10));
    }

    // Unlock credentials and store a token via the CLI.
    let run_with_stdin = |args: &[&str], input: &str| {
        let mut child = world
            .command(args)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .expect("spawn weave");
        child
            .stdin
            .as_mut()
            .expect("stdin")
            .write_all(input.as_bytes())
            .expect("write stdin");
        let output = child.wait_with_output().expect("wait");
        assert!(output.status.success(), "{args:?}: {}", said(&output));
        output
    };
    run_with_stdin(&["credentials", "unlock"], "correct horse battery staple\n");
    run_with_stdin(&["credentials", "set", "personal-git"], "ghp_e2e_secret\n");

    // Register a git repository as a Project and attach `personal-git`.
    let repo = world.home().join("code/odin");
    repository(&repo, "https://github.com/j/odin.git");
    let added = world
        .command(&["projects", "add"])
        .current_dir(&repo)
        .output()
        .expect("projects add");
    assert!(added.status.success(), "{}", said(&added));
    let updated = world.weave(&[
        "projects",
        "update",
        "odin",
        "--git-credential",
        "personal-git",
    ]);
    assert!(updated.status.success(), "{}", said(&updated));
    let shown = world.weave(&["projects", "show", "odin"]);
    assert!(
        said(&shown).contains("git credential personal-git"),
        "{}",
        said(&shown)
    );

    // Wait until the Host has synced the git credential.
    let deadline = std::time::Instant::now() + Duration::from_secs(10);
    while host.git_credential("github.com", "j/odin").is_none() {
        assert!(std::time::Instant::now() < deadline, "Host received token");
        std::thread::sleep(Duration::from_millis(20));
    }

    // Configure a decoy global git config with a fallback helper returning `global-user`/`global-pass`.
    let global_cfg = world.dir.path().join("gitconfig");
    std::fs::write(
        &global_cfg,
        "[credential]\n\thelper = \"!f() { echo username=global-user; echo password=global-pass; }; f\"\n",
    )
    .expect("gitconfig");

    let mut env = BTreeMap::new();
    weave_host::git_credentials::apply_environment(
        &mut env,
        &git_socket,
        std::path::Path::new(env!("CARGO_BIN_EXE_weave")),
        &["github.com/j/odin".to_owned()],
    );

    let git_fill = |url: &str| {
        let mut child = Command::new("git")
            .args(["credential", "fill"])
            .env("GIT_CONFIG_GLOBAL", &global_cfg)
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env("GIT_TERMINAL_PROMPT", "0")
            .envs(&env)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .expect("spawn git");
        child
            .stdin
            .as_mut()
            .expect("stdin")
            .write_all(format!("url={url}\n\n").as_bytes())
            .expect("write url");
        let output = child.wait_with_output().expect("git fill");
        assert!(output.status.success(), "{url}: {}", said(&output));
        String::from_utf8(output.stdout).expect("utf8")
    };

    // Project's remote uses the Host's scoped token, overriding the global helper.
    let odin = git_fill("https://github.com/j/odin.git");
    assert!(odin.contains("username=x-access-token\n"), "{odin}");
    assert!(odin.contains("password=ghp_e2e_secret\n"), "{odin}");
    assert!(!odin.contains("global-pass"), "{odin}");

    // Another repo on github.com is untouched and still uses the global helper.
    let other = git_fill("https://github.com/j/other.git");
    assert!(other.contains("username=global-user\n"), "{other}");
    assert!(other.contains("password=global-pass\n"), "{other}");
    assert!(!other.contains("ghp_e2e_secret"), "{other}");

    // Clearing the Project's git credential drops it from the Host.
    let cleared = world.weave(&["projects", "update", "odin", "--clear-git-credential"]);
    assert!(cleared.status.success(), "{}", said(&cleared));
    let deadline = std::time::Instant::now() + Duration::from_secs(10);
    while host.git_credential("github.com", "j/odin").is_some() {
        assert!(std::time::Instant::now() < deadline, "Host dropped token");
        std::thread::sleep(Duration::from_millis(20));
    }
}

#[test]
fn dotfiles_cli_sets_syncs_overrides_and_clears() {
    use weave_host_protocol::dispatcher::DotfilesStatus;
    use weave_host_protocol::dotfiles::DotfilesActiveMode;
    use weave_host_protocol::dotfiles::DotfilesMode;

    let mut world = World::new();
    world.start_host_elsewhere("cloud");
    let (url, code) = world.offer();
    let connected = world.weave(&[
        "dispatcher",
        "connect",
        &url,
        &code,
        "--name",
        "laptop",
        "--no-host",
    ]);
    assert!(connected.status.success(), "{}", said(&connected));

    let repo_root = world.dir.path().join("dotfiles-src");
    let bare = repo_root.join("remote.git");
    let work = repo_root.join("work");
    std::fs::create_dir_all(&bare).expect("bare");
    std::fs::create_dir_all(&work).expect("work");
    let git = |dir: &std::path::Path, args: &[&str]| {
        let out = Command::new("git")
            .arg("-C")
            .arg(dir)
            .args(args)
            .env("GIT_CONFIG_GLOBAL", "/dev/null")
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env("GIT_AUTHOR_NAME", "Test")
            .env("GIT_AUTHOR_EMAIL", "test@example.com")
            .env("GIT_COMMITTER_NAME", "Test")
            .env("GIT_COMMITTER_EMAIL", "test@example.com")
            .output()
            .expect("git");
        assert!(out.status.success(), "{}: {}", args.join(" "), said(&out));
    };
    git(&bare, &["init", "--bare", "--initial-branch=main"]);
    git(&work, &["init", "--initial-branch=main"]);
    git(
        &work,
        &["remote", "add", "origin", bare.to_str().expect("utf8")],
    );
    std::fs::write(work.join(".zshrc"), b"export CLI_TEST=1\n").expect("zshrc");
    git(&work, &["add", "-A"]);
    git(&work, &["commit", "-m", "v1"]);
    git(&work, &["push", "-u", "origin", "main"]);

    let set = world.weave(&[
        "dotfiles",
        "set",
        bare.to_str().expect("utf8"),
        "--poll",
        "0",
        "--json",
    ]);
    assert!(set.status.success(), "{}", said(&set));
    let parsed: DotfilesStatus = serde_json::from_slice(&set.stdout).expect("json");
    assert!(parsed.settings.commit.is_some());
    assert_eq!(parsed.hosts.len(), 1);
    assert_eq!(
        parsed.hosts[0].active_mode,
        Some(DotfilesActiveMode::Synced)
    );
    assert_eq!(parsed.hosts[0].linked, 1);

    let cloud_home = world.dir.path().join("elsewhere/home");
    assert_eq!(
        std::fs::read(cloud_home.join(".zshrc")).expect("zshrc"),
        b"export CLI_TEST=1\n"
    );

    // Push a second commit and run `weave dotfiles sync`.
    std::fs::write(work.join(".zshrc"), b"export CLI_TEST=2\n").expect("zshrc2");
    git(&work, &["add", "-A"]);
    git(&work, &["commit", "-m", "v2"]);
    git(&work, &["push"]);
    let synced = world.weave(&["dotfiles", "sync"]);
    assert!(synced.status.success(), "{}", said(&synced));
    assert_eq!(
        std::fs::read(cloud_home.join(".zshrc")).expect("zshrc2"),
        b"export CLI_TEST=2\n"
    );

    // Override mode to off -> unlinks `.zshrc`.
    let off = world.weave(&["dotfiles", "host", "cloud", "--mode", "off", "--json"]);
    assert!(off.status.success(), "{}", said(&off));
    let off_status: DotfilesStatus = serde_json::from_slice(&off.stdout).expect("json");
    assert_eq!(off_status.hosts[0].configured_mode, DotfilesMode::Off);
    assert_eq!(
        off_status.hosts[0].active_mode,
        Some(DotfilesActiveMode::Off)
    );
    assert!(!cloud_home.join(".zshrc").exists());

    // Status and clear work cleanly.
    let status = world.weave(&["dotfiles"]);
    assert!(status.status.success(), "{}", said(&status));
    let cleared = world.weave(&["dotfiles", "clear", "--json"]);
    assert!(cleared.status.success(), "{}", said(&cleared));
    let cleared_status: DotfilesStatus = serde_json::from_slice(&cleared.stdout).expect("json");
    assert_eq!(cleared_status.settings.repo, None);
}

#[test]
fn a_webhook_rule_has_a_private_key_and_a_side_effect_free_preview() {
    let world = World::new();
    world
        .runtime
        .block_on(
            world
                .dispatcher
                .unlock_credentials("fixture passphrase for an isolated Dispatcher".into(), true),
        )
        .expect("unlock");
    let key = world.dir.path().join("key");
    let body = world.dir.path().join("body");
    std::fs::write(&key, "whsec_AAECAwQFBgcICQoLDA0ODw==\n").expect("key");
    std::fs::write(&body, r#"{"type":"example","data":{}}"#).expect("body");
    let cmd = |args: &[&str]| json(&world.weave_there(args));
    assert_eq!(
        cmd(&["connections", "add", "ci", "--standard", "--json"])[0]["name"],
        "ci"
    );
    let rules = cmd(&[
        "rules",
        "add",
        "alert",
        "--connection",
        "ci",
        "--inbox",
        "--event",
        "example",
        "--prompt",
        "Check",
        "--secret-file",
        key.to_str().expect("path"),
        "--json",
    ]);
    assert!(rules[0]["path"].as_str().expect("url").contains("/hooks/"));
    assert!(!rules.to_string().contains("whsec_"));
    assert_eq!(
        cmd(&[
            "rules",
            "dry-run",
            "alert",
            "--file",
            body.to_str().expect("path"),
            "--json"
        ])["preview"],
        "matched"
    );
    assert_eq!(cmd(&["rules", "history", "--json"]), serde_json::json!([]));
    assert_eq!(
        cmd(&["rules", "pause", "alert", "--json"])[0]["paused"],
        true
    );
}

#[test]
fn project_commands_follow_the_paired_device_when_the_host_joined_elsewhere() {
    let mut mac = World::new();
    mac.start_host();
    let offer = json(&mac.weave_there(&["hosts", "add", "--code", "--json"]));
    let joined = mac.weave(&[
        "hosts",
        "add",
        offer["address"]["url"].as_str().expect("address"),
        offer["code"].as_str().expect("code"),
        "--name",
        "laptop",
    ]);
    assert!(joined.status.success(), "{}", said(&joined));
    mac.hosts_connected();
    let dir = mac.home().join("on-this-host");
    std::fs::create_dir_all(&dir).expect("local folder");
    let old = json(&mac.weave(&["projects", "add", dir.to_str().expect("path"), "--json"]));
    let id = old["id"].as_str().expect("Host Project");
    let service = World::new();
    let (url, code) = service.offer();
    let paired = mac.weave(&[
        "dispatcher",
        "connect",
        &url,
        &code,
        "--no-host",
        "--name",
        "Mac",
    ]);
    assert!(paired.status.success(), "{}", said(&paired));

    let projects = || mac.weave(&["projects", "list", "--json"]);
    let locations = || json(&mac.weave(&["projects", "--host-locations", "list", "--json"]));
    assert_eq!(json(&projects()), serde_json::json!([]));
    assert!(!mac.weave(&["projects", "show", id]).status.success());
    assert!(!mac.weave(&["projects", "remove", id]).status.success());
    assert_eq!(locations(), serde_json::json!([old]));
    assert_eq!(
        json(&mac.weave(&["projects", "--host-locations", "show", id, "--json"])),
        old
    );
    assert!(
        !mac.weave(&["projects", "--host-locations", "create", "Confused"])
            .status
            .success()
    );

    // The still-online Host must not substitute for the offline pairing,
    // and its last successful listing must not replace the device's cache.
    drop(service);
    let offline = projects();
    assert_eq!(json(&offline), serde_json::json!([]));
    assert!(String::from_utf8_lossy(&offline.stderr).contains("didn't answer"));
    assert_eq!(locations(), serde_json::json!([old]));

    // No development command can use the personal device or its cache.
    let dev = mac.dir.path().join("dev-dispatcher");
    for args in [
        &["projects", "list", "--json"][..],
        &["projects", "sync", "p-00000000000000000000", "status"][..],
    ] {
        let command = mac
            .command(args)
            .env("WEAVE_DISPATCHER_DIR", &dev)
            .output()
            .expect("dev");
        assert!(!command.status.success(), "{}", said(&command));
    }

    // Even a new pairing on this same Mac needs its own first listing.
    let second = World::new();
    let (url, code) = second.offer();
    let connected = mac.weave(&[
        "dispatcher",
        "connect",
        &url,
        &code,
        "--no-host",
        "--name",
        "Mac",
    ]);
    assert!(connected.status.success(), "{}", said(&connected));
    drop(second);
    assert!(!projects().status.success());
    assert_eq!(locations(), serde_json::json!([old]));
}
