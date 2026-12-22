//! Opt-in Computer transport. This is a separate listener-free role of the Host.
//! It never reads the Host join, owner pairing, personal files or vendor keys.
mod direct;
mod replica;

use std::collections::BTreeMap;
use std::fs::File;
use std::fs::OpenOptions;
use std::os::unix::fs::MetadataExt as _;
use std::os::unix::fs::OpenOptionsExt as _;
use std::path::Path;
use std::path::PathBuf;
use std::time::Duration;
use std::time::SystemTime;
use std::time::UNIX_EPOCH;

use anyhow::Context;
use anyhow::Result;
use anyhow::ensure;
use futures::SinkExt;
use futures::StreamExt;
use serde::Deserialize;
use serde::Serialize;
use serde_json::Value;
use serde_json::json;
use tokio::time::timeout;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::protocol::WebSocketConfig;
use url::Url;
use weave_host_client::remote::DeviceKey;
use zeroize::Zeroizing;

use super::Action;
use super::Request;
use super::Service;
use super::create_private_dir;
use super::write_private;
use crate::storage::digest;

const MAX_FRAME: usize = 8 << 20;
const LIFETIME: Duration = Duration::from_secs(120);

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Registration {
    id: String,
    origin: String,
    public_key: String,
    os: String,
    arch: String,
    tools: Vec<String>,
    hardware: Vec<String>,
}

fn private(dir: &Path) -> Result<()> {
    create_private_dir(dir)?;
    let info = dir.symlink_metadata()?;
    // SAFETY: geteuid has no preconditions.
    ensure!(
        info.is_dir() && info.uid() == unsafe { libc::geteuid() } && info.mode() & 0o077 == 0,
        "private Computer directory required"
    );
    Ok(())
}

fn read(dir: &Path, name: &str) -> Result<Vec<u8>> {
    let file = dir.join(name);
    let info = file.symlink_metadata()?;
    // SAFETY: geteuid has no preconditions.
    ensure!(
        info.is_file()
            && info.uid() == unsafe { libc::geteuid() }
            && info.nlink() == 1
            && info.mode() & 0o077 == 0
            && info.len() < 8192,
        "private Computer identity required"
    );
    Ok(std::fs::read(file)?)
}

fn identity(dir: &Path) -> Result<DeviceKey> {
    let secret = Zeroizing::new(read(dir, "key")?);
    DeviceKey::from_bytes(&secret).context("invalid Computer identity")
}

fn endpoint(origin: &str) -> Result<String> {
    let url = Url::parse(origin)?;
    ensure!(
        url.origin().ascii_serialization() == origin
            && (url.scheme() == "https"
                || (url.scheme() == "http" && url.host_str() == Some("127.0.0.1"))),
        "use the HTTPS origin of the Dispatcher without a path"
    );
    Ok(format!("{}/compute/host", origin.replacen("http", "ws", 1)))
}

fn profile(id: String, origin: String, key: &DeviceKey) -> Result<Registration> {
    endpoint(&origin)?;
    ensure!(
        id.len() <= 48
            && id.starts_with(|c: char| c.is_ascii_lowercase())
            && id
                .bytes()
                .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'-')
            && !matches!(id.as_str(), "sprite" | "fly-sprite" | "local"),
        "choose a unique lowercase Computer ID"
    );
    let point = key.jwk();
    let mut tools = Vec::new();
    for name in [
        "bash",
        "sh",
        "zsh",
        "git",
        "make",
        "cc",
        "clang",
        "gcc",
        "swift",
        "xcrun",
        "xcodebuild",
        "python3",
        "node",
        "cmake",
        "go",
    ] {
        if ["/usr/local/bin", "/usr/bin", "/bin", "/opt/homebrew/bin"]
            .iter()
            .any(|root| {
                Path::new(root)
                    .join(name)
                    .metadata()
                    .is_ok_and(|m| m.is_file() && m.mode() & 0o111 != 0)
            })
        {
            tools.push(name.to_owned());
        }
    }
    ensure!(
        Path::new("/usr/bin/python3").is_file() && Path::new("/bin/bash").is_file(),
        "this Computer needs /usr/bin/python3 and /bin/bash"
    );
    if cfg!(target_os = "macos") {
        // The command in /usr/bin alone may just be a developer-tools shim.
        let developer = std::process::Command::new("/usr/bin/xcode-select")
            .arg("-p")
            .output()?;
        if developer.status.success()
            && Path::new(String::from_utf8_lossy(&developer.stdout).trim())
                .join("usr/bin/xcodebuild")
                .is_file()
        {
            tools.push("xcode".to_owned());
        } else {
            tools.retain(|t| t != "xcodebuild");
        }
    }
    let mut hardware = Vec::new();
    if cfg!(target_os = "macos") && cfg!(target_arch = "aarch64") {
        hardware.push("apple-silicon".to_owned());
    }
    Ok(Registration {
        id,
        origin,
        public_key: format!("{}{}", point.x, point.y),
        os: std::env::consts::OS.into(),
        arch: std::env::consts::ARCH.into(),
        tools,
        hardware,
    })
}

fn load(dir: &Path) -> Result<(DeviceKey, Registration)> {
    private(dir)?;
    let key = identity(dir)?;
    let info: Registration = serde_json::from_slice(&read(dir, "registration.json")?)?;
    let current = profile(info.id.clone(), info.origin.clone(), &key)?;
    ensure!(
        digest(&info) == digest(&current),
        "Computer identity or tools changed. Review and prepare a new registration"
    );
    Ok((key, info))
}

/// Create a private signing key once. Only the public registration is portable.
pub fn prepare(dir: &Path, id: String, origin: String) -> Result<Value> {
    private(dir)?;
    let path = dir.join("key");
    let key = if path.try_exists()? {
        identity(dir)?
    } else {
        let key = DeviceKey::generate();
        profile(id.clone(), origin.clone(), &key)?;
        let mut f = OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(&path)?;
        let bytes = Zeroizing::new(key.to_bytes().context("no Computer key")?);
        std::io::Write::write_all(&mut f, &bytes)?;
        f.sync_all()?;
        key
    };
    let registration = profile(id, origin, &key)?;
    let path = dir.join("registration.json");
    if path.try_exists()? {
        let (_, stored) = load(dir)?;
        ensure!(
            digest(&stored) == digest(&registration),
            "this Computer is already bound to a different installation"
        );
    } else {
        write_private(&path, &registration)?;
        File::open(dir)?.sync_all()?;
    }
    Ok(serde_json::to_value(registration)?)
}

/// Check local setup before asking the service manager to run the connector.
pub fn check(dir: &Path) -> Result<()> {
    load(dir)?;
    ensure!(
        std::env::current_exe()?
            .with_file_name("weave-holder")
            .is_file(),
        "install weave-holder beside weave"
    );
    Ok(())
}

/// Do not tear down a connector with live or unconfirmed work.
pub fn idle(dir: &Path) -> Result<()> {
    let runs = dir.join("runs");
    if runs.try_exists()? {
        for entry in std::fs::read_dir(runs)? {
            ensure!(
                !entry?.path().join("writer").try_exists()?,
                "Computer still has work or unpublished edits"
            );
        }
    }
    Ok(())
}

fn exclusive(dir: &Path) -> Result<File> {
    let guard = OpenOptions::new()
        .create(true)
        .append(true)
        .mode(0o600)
        .custom_flags(libc::O_NOFOLLOW)
        .open(dir.join("serving"))?;
    guard
        .try_lock()
        .context("another Computer connector is already serving")?;
    Ok(guard)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Frame {
    serial: String,
    folder: String,
    request: Value,
}

struct Computer {
    dir: PathBuf,
    service: Option<Service>,
    helper: Option<replica::Session>,
    sealed: Option<String>,
    transfers: direct::Transfers,
}

impl Computer {
    fn open(&mut self, folder: &str) -> Result<()> {
        let name = folder
            .strip_prefix("weave-work-")
            .or_else(|| folder.strip_prefix("weave-local-"))
            .context("unknown replica")?;
        ensure!(
            name.len() == 36 && name.bytes().all(|b| b.is_ascii_hexdigit() || b == b'-'),
            "invalid replica"
        );
        let root = self.dir.join("work").join(folder);
        if let Some(current) = &self.service {
            if current.root == root {
                private(&root)?;
                return Ok(());
            }
            ensure!(
                current.writers()?.is_none(),
                "another Project owns this Host"
            );
        }
        let state = self.dir.join("runs").join(&digest(&folder)[..16]);
        private(&self.dir.join("runs"))?;
        private(&state)?;
        private(&self.dir.join("work"))?;
        private(&root)?;
        let binding = state.join("folder");
        if binding.try_exists()? {
            let stored: String = serde_json::from_slice(&read(&state, "folder")?)?;
            ensure!(stored == folder, "wrong replica");
        } else {
            write_private(&binding, &folder)?;
        }
        self.service = Some(Service {
            identity: folder.to_owned(),
            state,
            root,
            launcher: None,
            verified: None,
            live: BTreeMap::new(),
            controllers: BTreeMap::new(),
        });
        self.helper = None;
        self.sealed = None;
        Ok(())
    }

    async fn handle(&mut self, frame: Frame) -> Result<Value> {
        let Frame {
            serial: _,
            folder,
            mut request,
        } = frame;
        self.open(&folder)?;
        let service = self.service.as_mut().context("no Computer")?;
        let writers = service.writers()?;
        let local = folder.starts_with("weave-local-");
        let mut checkout = None;
        match request["action"].as_str() {
            Some("direct" | "abortDirect") => {
                ensure!(local, "wrong transfer channel");
                return self
                    .transfers
                    .exchange(&self.dir, &request, writers.as_ref())
                    .await;
            }
            Some("spawnDirect") => {
                ensure!(local && request["start"]["directory"] == "", "wrong launch");
                let result = self
                    .transfers
                    .verify(&self.dir, request["direct"].take(), writers.as_ref())
                    .await;
                let Ok((name, path)) = result else {
                    return Ok(json!({"refused":true}));
                };
                request["action"] = json!("spawn");
                request["start"]["directory"] = json!(name);
                checkout = Some(path);
            }
            Some("replica") => {
                ensure!(!local, "machine storage cannot be synchronized");
                let packet = &request["packet"];
                if packet["kind"] == "open" {
                    ensure!(packet["name"] == folder, "wrong checkout");
                    if packet["mode"] == "install" {
                        ensure!(writers.is_none(), "checkout busy");
                        self.sealed = None;
                    } else {
                        ensure!(
                            packet["mode"] == "capture"
                                && writers.is_some_and(|w| w.ids.len() == 1
                                    && w.ids.iter().all(|id| service
                                        .state
                                        .join(format!("{id}.json"))
                                        .is_file())),
                            "missing exit receipt"
                        );
                    }
                    self.helper = Some(replica::Session::open(&self.dir.join("work"))?);
                }
                let helper = self.helper.as_mut().context("no transfer")?;
                let r = helper
                    .exchange(packet, request["data"].as_str().unwrap_or(""))
                    .await?;
                if packet["kind"] == "seal" && r["value"]["digest"] == packet["digest"] {
                    self.sealed = packet["digest"].as_str().map(String::from);
                }
                return Ok(r);
            }
            Some("closeReplica") => {
                self.helper
                    .take()
                    .context("missing replica")?
                    .close()
                    .await?;
                return Ok(Value::Null);
            }
            _ => {}
        }
        let mut req: Request = serde_json::from_value(request)?;
        match &mut req.action {
            Action::GitClient { .. } | Action::GitForward { .. } => anyhow::bail!("no broker"),
            Action::Bootstrap { grant, .. } => {
                ensure!(
                    grant.is_none() && (local || writers.is_none()),
                    "checkout busy"
                )
            }
            Action::Spawn { start } => {
                ensure!(
                    start.git.is_none()
                        && start.root.is_none()
                        && (local || start.shared.is_none())
                        && self.helper.is_none(),
                    "invalid launch"
                );
                let meta = service.root.symlink_metadata()?;
                if !local {
                    let Some(expected) = self.sealed.take() else {
                        return Ok(json!({"refused":true}));
                    };
                    if writers.is_some()
                        || replica::digest(&self.dir.join("work"), &folder).await? != expected
                    {
                        return Ok(json!({"refused":true}));
                    }
                    // An attached tree admits only the single verified writer.
                    start.shared = Some(req.id.clone());
                }
                start.root = Some(super::Root {
                    device: meta.dev().to_string(),
                    inode: meta.ino().to_string(),
                });
            }
            _ => {}
        }
        service.request_at(1, req, checkout).await
    }

    async fn serve(&mut self, info: &Registration, key: &DeviceKey) -> Result<()> {
        let mut request = endpoint(&info.origin)?.into_client_request()?;
        let nonce = weave_remote::pairing::random_id(24);
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)?
            .as_secs()
            .to_string();
        let mut msg = format!(
            "weave-computer-v1\n{}\n{}\n{}\n{}\n{}\n{}\n{}\n{}",
            info.origin,
            info.id,
            now,
            nonce,
            info.os,
            info.arch,
            info.tools.join(","),
            info.hardware.join(",")
        );
        if direct::verifier().is_ok() {
            msg.push_str("\ndirect-v1");
            request.headers_mut().insert("x-weave-direct", "1".parse()?);
        }
        let signature = key.sign(&msg).map_err(anyhow::Error::msg)?;
        for (k, v) in [
            ("x-weave-id", &info.id),
            ("x-weave-time", &now),
            ("x-weave-nonce", &nonce),
            ("x-weave-proof", &signature),
        ] {
            request.headers_mut().insert(k, v.parse()?);
        }
        let config = WebSocketConfig::default()
            .max_frame_size(Some(MAX_FRAME))
            .max_message_size(Some(MAX_FRAME));
        let (socket, _) = timeout(
            Duration::from_secs(20),
            tokio_tungstenite::connect_async_with_config(request, Some(config), true),
        )
        .await??;
        let (mut tx, mut rx) = socket.split();
        let mut interval = tokio::time::interval(Duration::from_secs(30));
        interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        let mut pending = false;
        loop {
            tokio::select! {
                _=interval.tick()=>{
                    self.transfers.expire();
                    ensure!(!pending,"Computer heartbeat timed out");
                    tx.send(Message::Text("weave-ping".into())).await?;
                    pending=true;
                }
                input=rx.next()=>{
                    match input.context("connection closed")?? {
                        Message::Text(text) if text=="weave-pong"=>pending=false,
                        Message::Text(text)=>{
                            let frame:Frame=serde_json::from_str(&text)?;
                            let serial=frame.serial.clone();
                            ensure!(serial.len()<=64,"unknown request");
                            let result=timeout(LIFETIME,self.handle(frame)).await?;
                            let reply=match result {
                                Ok(value)=>json!({"serial":serial,"value":value}),
                                Err(_)=>{self.helper=None;json!({"serial":serial,"refused":true})}
                            };
                            let encoded=serde_json::to_string(&reply)?;
                            ensure!(encoded.len()<=MAX_FRAME,"response too large");
                            tx.send(Message::Text(encoded.into())).await?;
                        }
                        Message::Ping(data)=>tx.send(Message::Pong(data)).await?,
                        Message::Pong(_)=>{},
                        _=>break
                    }
                }
            }
        }
        Ok(())
    }
}

/// The service, holders, exit proofs and checkout survive a socket change.
pub async fn serve(dir: &Path) -> Result<()> {
    let (key, info) = load(dir)?;
    let _guard = exclusive(dir)?;
    let mut computer = Computer {
        dir: dir.canonicalize()?,
        service: None,
        helper: None,
        sealed: None,
        transfers: direct::Transfers::default(),
    };
    let mut backoff = 1;
    loop {
        let started = std::time::Instant::now();
        let _ = computer.serve(&info, &key).await;
        computer.helper = None;
        computer.transfers = direct::Transfers::default();
        computer.sealed = None;
        if let Some(s) = &mut computer.service {
            s.verified = None;
        }
        if started.elapsed() > Duration::from_secs(30) {
            backoff = 1;
        }
        tokio::time::sleep(Duration::from_secs(backoff)).await;
        backoff = (backoff * 2).min(60);
    }
}

#[cfg(test)]
mod tests {
    use std::os::unix::fs::PermissionsExt;

    use super::*;

    #[test]
    fn origin_and_local_scope_are_fixed_and_not_paths() {
        assert_eq!(
            endpoint("https://example.test").unwrap(),
            "wss://example.test/compute/host"
        );
        assert_eq!(
            endpoint("http://127.0.0.1:443").unwrap(),
            "ws://127.0.0.1:443/compute/host"
        );
        for value in [
            "http://example.test",
            "https://user:secret@example.test",
            "https://example.test/anything",
            "https://example.test?x=1",
            "file:///tmp/start",
        ] {
            assert!(endpoint(value).is_err());
        }
        let dir = tempfile::tempdir().unwrap();
        let mut c = Computer {
            dir: dir.path().to_owned(),
            service: None,
            helper: None,
            sealed: None,
            transfers: direct::Transfers::default(),
        };
        assert!(c.open("../another").is_err());
        assert!(c.open("weave-work-../../other").is_err());
        let folder = "weave-work-67bf4e8d-e45e-4017-8564-b714a22568c2";
        c.open(folder).unwrap();
        let state = &c.service.as_ref().unwrap().state;
        std::fs::write(state.join("writer"), "uncertain").unwrap();
        assert!(idle(dir.path()).is_err());
        assert!(
            c.open("weave-work-67bf4e8d-e45e-4017-8564-b714a22568c3")
                .is_err()
        );
        assert!(dir.path().join("work").join(folder).exists());
    }

    #[test]
    fn one_private_key_one_registration_and_one_serving_process() {
        let dir = tempfile::tempdir().unwrap();
        let state = dir.path().join("computer");
        let origin = "https://example.test";
        for id in [
            "",
            "with/slash",
            "fly-sprite",
            "sprite",
            "local",
            "Mixed",
            "untrusted\nmore",
        ] {
            assert!(prepare(&state, id.to_owned(), origin.into()).is_err());
        }
        assert!(!state.join("key").exists());
        let registration = prepare(&state, "desk".into(), origin.into()).unwrap();
        assert_eq!(registration["publicKey"].as_str().unwrap().len(), 86);
        assert_eq!(
            prepare(&state, "desk".into(), origin.into()).unwrap(),
            registration
        );
        assert!(prepare(&state, "other".into(), origin.into()).is_err());
        assert!(prepare(&state, "desk".into(), "https://other.test".into()).is_err());
        let lock = exclusive(&state).unwrap();
        assert!(exclusive(&state).is_err());
        drop(lock);
        assert!(exclusive(&state).is_ok());
        let key = state.join("key");
        std::fs::set_permissions(&key, std::fs::Permissions::from_mode(0o644)).unwrap();
        assert!(load(&state).is_err());
    }
}
