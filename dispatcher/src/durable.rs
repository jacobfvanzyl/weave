//! WVE-292. One outbound collector per explicitly authorized Thread. The
//! object owns the pending call, and the executing Host owns its receipt.
//! Neither a reconnect nor a Dispatcher restart needs a third copy of either.
use std::fs::OpenOptions;
use std::io::Read as _;
use std::os::unix::fs::OpenOptionsExt as _;
use std::os::unix::fs::PermissionsExt as _;
use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use agent_client_protocol::Error;
use base64::Engine as _;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use futures::SinkExt as _;
use futures::StreamExt as _;
use hmac::Hmac;
use hmac::Mac as _;
use serde::Deserialize;
use serde_json::Value;
use serde_json::json;
use sha2::Sha256;
use tokio::net::TcpStream;
use tokio::task::JoinHandle;
use tokio::time::sleep;
use tokio::time::timeout;
use tokio_tungstenite::MaybeTlsStream;
use tokio_tungstenite::WebSocketStream;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::tungstenite::protocol::WebSocketConfig;
use weave_host_protocol::operations::FEATURE;
use weave_host_protocol::operations::OperationAction;
use weave_host_protocol::operations::OperationRequest;
use weave_host_protocol::operations::OperationState;
use weave_host_protocol::threads::ThreadId;
use weave_host_protocol::threads::is_weave_id;
use weave_host_protocol::turns::MAX_KEY;
use weave_remote::pairing::random_id;
use zeroize::Zeroizing;

use crate::Shared;
use crate::internal;
use crate::invalid;
use weave_host_protocol::dispatcher::CreateDurableThreadRequest;
use weave_host_protocol::dispatcher::DurableDestination;
use weave_host_protocol::dispatcher::DurableThread;
use weave_host_protocol::dispatcher::ThreadAuthority;
use weave_host_protocol::dispatcher::ThreadPlacements;

pub(crate) type Socket = WebSocketStream<MaybeTlsStream<TcpStream>>;
type ResultOf<T> = Result<T, &'static str>;
const WAIT: Duration = Duration::from_secs(15);
pub(crate) const ORIGIN: &str = "runtime:durable";
const INVALID: &str = "invalid durable.json";

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Grant {
    #[serde(skip)]
    placement: bool,
    #[serde(default)]
    directory: bool,
    origin: String,
    pub(crate) thread_id: ThreadId,
    #[serde(default = "legacy_version")]
    pub(crate) runtime_version: u32,
    #[serde(default)]
    host_id: String,
    #[serde(default)]
    operations: Vec<String>,
    #[serde(default, deserialize_with = "secret")]
    secret: Zeroizing<String>,
    // Absent in an operations-only installation.
    #[serde(default, deserialize_with = "optional_secret")]
    client_secret: Option<Zeroizing<String>>,
}

fn legacy_version() -> u32 {
    1
}

fn secret<'de, D: serde::Deserializer<'de>>(de: D) -> Result<Zeroizing<String>, D::Error> {
    String::deserialize(de).map(Zeroizing::new)
}

fn optional_secret<'de, D: serde::Deserializer<'de>>(
    de: D,
) -> Result<Option<Zeroizing<String>>, D::Error> {
    secret(de).map(Some)
}

fn valid_secret(value: &str) -> bool {
    value.len() == 43
        && value
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_'))
}

fn load(dir: &Path) -> ResultOf<Option<Vec<Grant>>> {
    let file = match OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(dir.join("durable.json"))
    {
        Ok(file) => file,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err(INVALID),
    };
    let meta = file.metadata().map_err(|_| INVALID)?;
    if !meta.is_file() || meta.permissions().mode() & 0o077 != 0 || meta.len() > 16384 {
        return Err("expected a private durable.json (mode 0600)");
    }
    let mut bytes = Zeroizing::new(Vec::new());
    file.take(16385)
        .read_to_end(&mut bytes)
        .map_err(|_| INVALID)?;
    // The original single grant must never implicitly authorize creation.
    let pool = bytes.iter().find(|b| !b.is_ascii_whitespace()) == Some(&b'[');
    let mut grants: Vec<Grant> = if pool {
        serde_json::from_slice(&bytes).map_err(|_| INVALID)?
    } else {
        vec![serde_json::from_slice(&bytes).map_err(|_| INVALID)?]
    };
    if grants.is_empty() || grants.len() > 32 {
        return Err(INVALID);
    }
    // A directory key grants access to a whole namespace. Never infer
    // this scope from an existing client grant or mix it into a pool.
    if grants
        .iter()
        .any(|g| g.directory && (pool || g.runtime_version != 2))
    {
        return Err(INVALID);
    }
    let mut ids = std::collections::HashSet::new();
    let mut keys = std::collections::HashSet::new();
    for grant in &mut grants {
        // Native grants bind only a client channel. They never authorize the
        // legacy Host operation collector or advertise allocatable compute.
        let native = grant.runtime_version == 2;
        if !matches!(grant.runtime_version, 1 | 2)
            || (native
                && (!grant.host_id.is_empty()
                    || !grant.operations.is_empty()
                    || !grant.secret.is_empty()))
        {
            return Err(INVALID);
        }
        grant.placement = pool && !native;
        if !ids.insert(grant.thread_id.clone())
            || (!native && !keys.insert(grant.secret.as_str()))
            || ((pool || native) && grant.client_secret.is_none())
            || grant
                .client_secret
                .as_ref()
                .is_some_and(|k| !keys.insert(k.as_str()))
        {
            return Err(INVALID);
        }
        let url = reqwest::Url::parse(&grant.origin).map_err(|_| INVALID)?;
        let local = url.scheme() == "ws" && url.host_str() == Some("127.0.0.1");
        if !(local || url.scheme() == "wss")
            || url.host_str().is_none()
            || !url.username().is_empty()
            || url.password().is_some()
            || url.path() != "/"
            || url.query().is_some()
            || url.fragment().is_some()
            || !is_weave_id(&grant.thread_id)
            || (!native && (grant.host_id.is_empty() || grant.operations.is_empty()))
            || grant
                .operations
                .iter()
                .any(|s| s.trim().is_empty() || s.len() > 128 || s.chars().any(char::is_control))
            || (!native && !valid_secret(&grant.secret))
            || grant
                .client_secret
                .as_ref()
                .is_some_and(|key| !valid_secret(key) || key == &grant.secret)
        {
            return Err(INVALID);
        }
        grant.origin = url.origin().ascii_serialization();
    }
    Ok(Some(grants))
}

pub(crate) fn configured(dir: &Path) -> Vec<Grant> {
    match load(dir) {
        Ok(grants) => grants.unwrap_or_default(),
        Err(reason) => {
            tracing::warn!(reason, "Durable Thread disabled");
            Vec::new()
        }
    }
}

pub(crate) fn is_route(id: &str) -> bool {
    id == ORIGIN || id.starts_with("runtime:durable:")
}

impl Grant {
    pub(crate) fn route(&self) -> String {
        if self.placement || self.runtime_version == 2 {
            format!("{ORIGIN}:{}", self.thread_id)
        } else {
            ORIGIN.to_owned()
        }
    }

    fn description(&self, name: String) -> DurableThread {
        DurableThread {
            authority: ThreadAuthority {
                thread_id: self.thread_id.clone(),
                host_id: self.route(),
                runtime_version: self.runtime_version,
            },
            compute_host_id: self.host_id.clone(),
            name,
        }
    }
}

impl Shared {
    pub(crate) fn directory(&self) -> Option<&Grant> {
        self.durable.iter().find(|g| g.directory)
    }

    // Ask the directory about an ID before opening its object. An outage
    // must never be mistaken for evidence that another owner is safe.
    pub(crate) async fn directory_grant(&self, id: &ThreadId) -> Result<Option<Grant>, Error> {
        let Some(directory) = self.directory() else {
            return Ok(None);
        };
        if !is_weave_id(id) || !id.to_string().starts_with("wt-d_") {
            return Ok(None);
        }
        let unavailable = || invalid("Native directory unavailable");
        let wait = self.config.reach_timeout;
        let mut socket = directory.client(wait).await.map_err(|_| unavailable())?;
        send(&mut socket, json!({"kind":"owns","threadId":id}))
            .await
            .map_err(|_| unavailable())?;
        let Reply::Ownership { owns } = timeout(wait, receive(&mut socket))
            .await
            .map_err(|_| unavailable())?
            .map_err(|_| unavailable())?
        else {
            return Err(unavailable());
        };
        let _ = socket.close(None).await;
        Ok(owns.then(|| Grant {
            directory: false,
            thread_id: id.clone(),
            ..directory.clone()
        }))
    }

    pub(crate) fn has_placements(&self) -> bool {
        self.durable.iter().any(|g| g.placement)
    }

    pub(crate) fn durable_grant(&self, id: &ThreadId) -> Result<Option<&Grant>, Error> {
        let Some(grant) = self.durable.iter().find(|g| g.owns(id)) else {
            return Ok(None);
        };
        if !grant.placement {
            return Ok(Some(grant));
        }
        self.store.allocations(|rows| {
            let row = rows.iter().find(|r| r.id == *id);
            match row {
                Some(r) if r.host != grant.host_id => Err(invalid("Durable compute Host mismatch")),
                Some(r) if r.closed => Err(invalid("Durable Thread closed")),
                Some(_) => Ok(Some(grant)),
                None => Ok(None),
            }
        })
    }

    pub(crate) fn placements(&self) -> Result<ThreadPlacements, Error> {
        let mut destinations = Vec::<DurableDestination>::new();
        let mut threads: Vec<_> = self
            .durable
            .iter()
            .filter(|g| g.runtime_version == 2 && !g.directory)
            .map(|g| g.description(g.thread_id.to_string()))
            .collect();
        let hosts = self.store.hosts().map_err(internal)?;
        self.store.allocations(|rows| {
            for grant in self.durable.iter().filter(|g| g.placement) {
                if let Some(row) = rows.iter().find(|r| r.id == grant.thread_id) {
                    if !row.closed && row.host == grant.host_id {
                        threads.push(grant.description(row.name.clone()));
                    }
                } else if hosts.iter().any(|h| h.host_id == grant.host_id) {
                    if let Some(d) = destinations
                        .iter_mut()
                        .find(|d| d.compute_host_id == grant.host_id)
                    {
                        d.available += 1;
                    } else {
                        destinations.push(DurableDestination {
                            compute_host_id: grant.host_id.clone(),
                            available: 1,
                        });
                    }
                }
            }
            Ok(ThreadPlacements {
                destinations,
                threads,
            })
        })
    }

    pub(crate) fn create_durable(
        &self,
        request: CreateDurableThreadRequest,
    ) -> Result<DurableThread, Error> {
        if request.key.trim().is_empty()
            || request.key.len() > MAX_KEY
            || request.key.chars().any(char::is_control)
            || request.name.trim().is_empty()
            || request.name.chars().count() > 128
            || request.name.chars().any(char::is_control)
        {
            return Err(invalid("Expected a Durable Thread name and request key"));
        }
        if self
            .store
            .host(&request.compute_host_id)
            .map_err(internal)?
            .is_none()
        {
            return Err(invalid("Unknown compute Host"));
        }
        let candidates: Vec<_> = self
            .durable
            .iter()
            .filter(|g| g.placement && g.host_id == request.compute_host_id)
            .map(|g| &g.thread_id)
            .collect();
        let id = self.store.allocate(&request, &candidates)?;
        self.durable_changed.notify_waiters();
        self.durable
            .iter()
            .find(|g| g.thread_id == id)
            .map(|g| g.description(request.name))
            .ok_or_else(|| invalid("Durable Thread unavailable"))
    }
}

pub(crate) fn start(shared: &Arc<Shared>) -> Option<JoinHandle<()>> {
    if shared.durable.is_empty() {
        return None;
    }
    let shared = Arc::clone(shared);
    Some(tokio::spawn(async move {
        let legacy = futures::future::join_all(
            shared
                .durable
                .iter()
                .filter(|g| g.runtime_version == 1)
                .map(|grant| run(&shared, grant)),
        );
        tokio::join!(legacy, crate::triggers::run(&shared));
    }))
}

async fn run(shared: &Shared, grant: &Grant) {
    if grant.placement {
        loop {
            let changed = shared.durable_changed.notified();
            let state = shared.store.allocations(|rows| {
                Ok(rows
                    .iter()
                    .find(|r| r.id == grant.thread_id && r.host == grant.host_id)
                    .map(|r| r.closed))
            });
            match state {
                Ok(Some(false)) => break,
                Ok(Some(true)) => return,
                Ok(None) => tokio::select! {
                    () = shared.stop.cancelled() => return,
                    () = changed => {}
                },
                Err(_) => {
                    tracing::warn!("Cannot read Durable Thread placements");
                    return;
                }
            }
        }
    }
    let mut delay = 1;
    loop {
        tokio::select! {
            () = shared.stop.cancelled() => return,
            result = collect(shared, grant, &mut delay) => {
                if result.is_ok() { return; }
                if let Err(reason) = result {
                    tracing::warn!(reason, delay, "retrying Durable Thread connection");
                }
            }
        }
        tokio::select! {
            () = shared.stop.cancelled() => return,
            () = sleep(Duration::from_secs(delay)) => delay = (delay * 2).min(60),
        }
    }
}

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "camelCase", deny_unknown_fields)]
enum Reply {
    Challenge { nonce: String },
    Authenticated { proof: String },
    Ownership { owns: bool },
    Idle,
    Closed,
    Operation { task: u64, args: Args },
    Ack,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Args {
    name: String,
    host: String,
    key: String,
}

pub(crate) async fn send(socket: &mut Socket, value: Value) -> ResultOf<()> {
    timeout(WAIT, socket.send(Message::text(value.to_string())))
        .await
        .map_err(|_| "timeout")?
        .map_err(|_| "offline")
}

// Idle control frames detect dead links without polling the object's queue.
// Requests and authentication have a separate overall deadline.
async fn receive(socket: &mut Socket) -> ResultOf<Reply> {
    read(socket).await
}

pub(crate) async fn read<T: serde::de::DeserializeOwned>(socket: &mut Socket) -> ResultOf<T> {
    loop {
        let frame = match timeout(Duration::from_secs(60), socket.next()).await {
            Ok(frame) => frame,
            Err(_) => {
                timeout(WAIT, socket.send(Message::Ping(Default::default())))
                    .await
                    .map_err(|_| "timeout")?
                    .map_err(|_| "offline")?;
                timeout(WAIT, socket.next()).await.map_err(|_| "timeout")?
            }
        };
        match frame {
            Some(Ok(Message::Text(text))) => {
                return serde_json::from_str(&text).map_err(|_| "invalid reply");
            }
            Some(Ok(Message::Ping(_) | Message::Pong(_))) => continue,
            _ => return Err("disconnected"),
        }
    }
}

enum Channel {
    Operations,
    Client,
}

async fn connect(grant: &Grant, channel: Channel) -> ResultOf<Socket> {
    let (route, domain, key, limit) = match channel {
        Channel::Operations => ("operations", "weave-operation-v1", &grant.secret, 16384),
        Channel::Client if grant.directory => (
            "directory",
            "weave-directory-v1",
            grant.client_secret.as_ref().ok_or(INVALID)?,
            1024 * 1024,
        ),
        Channel::Client => (
            "client",
            "weave-client-v1",
            grant.client_secret.as_ref().ok_or(INVALID)?,
            1024 * 1024,
        ),
    };
    let url = format!("{}/v1/threads/{}/{route}", grant.origin, grant.thread_id);
    let limits = WebSocketConfig::default()
        .max_frame_size(Some(limit))
        .max_message_size(Some(limit));
    let (mut socket, _) = tokio_tungstenite::connect_async_with_config(url, Some(limits), true)
        .await
        .map_err(|_| "offline")?;
    let Reply::Challenge { nonce } = receive(&mut socket).await? else {
        return Err("missing challenge");
    };
    if nonce.len() != 36 || !nonce.bytes().all(|c| c.is_ascii_hexdigit() || c == b'-') {
        return Err("invalid challenge");
    }
    // Both peers contribute freshness. Never send the shared key, even to a
    // loopback listener which might have taken the development port.
    let client = random_id(32);
    let proof = |role: &str| -> ResultOf<Hmac<Sha256>> {
        let mut mac = Hmac::<Sha256>::new_from_slice(key.as_bytes()).map_err(|_| INVALID)?;
        mac.update(format!("{domain}\n{role}\n{}\n{nonce}\n{client}", grant.thread_id).as_bytes());
        Ok(mac)
    };
    let signature = URL_SAFE_NO_PAD.encode(proof("dispatcher")?.finalize().into_bytes());
    send(
        &mut socket,
        json!({"type":"authenticate", "nonce":client, "proof":signature}),
    )
    .await?;
    let Reply::Authenticated { proof: response } = receive(&mut socket).await? else {
        return Err("missing proof");
    };
    let bytes = URL_SAFE_NO_PAD
        .decode(response)
        .map_err(|_| "invalid proof")?;
    proof("worker")?
        .verify_slice(&bytes)
        .map_err(|_| "invalid proof")?;
    Ok(socket)
}

async fn collect(shared: &Shared, grant: &Grant, delay: &mut u64) -> ResultOf<()> {
    let mut socket = timeout(WAIT, connect(grant, Channel::Operations))
        .await
        .map_err(|_| "timeout")??;
    loop {
        send(&mut socket, json!({"type":"pull"})).await?;
        let mut response = timeout(WAIT, receive(&mut socket))
            .await
            .map_err(|_| "timeout")??;
        if matches!(response, Reply::Idle) {
            *delay = 1;
            response = receive(&mut socket).await?;
        }
        if matches!(response, Reply::Closed) && grant.placement {
            return shared
                .store
                .retire_durable(&grant.thread_id)
                .map_err(|_| "could not retire Thread");
        }
        let Reply::Operation { task, args } = response else {
            return Err("expected operation");
        };
        // Stop following a long-running job if its waiter disconnects. A
        // reconnect pulls the current intent and uses the same receipt key.
        let receipt = tokio::select! {
            status = execute(shared, grant, &args) => status?,
            _ = receive(&mut socket) => return Err("operation interrupted"),
        };
        send(
            &mut socket,
            json!({"type":"complete", "task":task, "receipt":receipt}),
        )
        .await?;
        let Reply::Ack = timeout(WAIT, receive(&mut socket))
            .await
            .map_err(|_| "timeout")??
        else {
            return Err("expected receipt acknowledgement");
        };
        *delay = 1;
    }
}

impl Grant {
    pub(crate) fn owns(&self, id: &ThreadId) -> bool {
        !self.directory && self.client_secret.is_some() && self.thread_id == *id
    }

    pub(crate) async fn client(&self, wait: Duration) -> ResultOf<Socket> {
        timeout(wait, connect(self, Channel::Client))
            .await
            .map_err(|_| "timeout")?
    }

    fn permits(&self, args: &Args) -> bool {
        args.host == self.host_id
            && self.operations.contains(&args.name)
            && !args.key.trim().is_empty()
            && args.key.len() <= MAX_KEY
            && !args.key.chars().any(char::is_control)
    }
}

async fn execute(shared: &Shared, grant: &Grant, args: &Args) -> ResultOf<Value> {
    let refused = || json!({"host":args.host, "key":args.key, "name":args.name, "state":"refused"});
    if !grant.permits(args) {
        return Ok(refused());
    }
    let mut action = OperationAction::Start {
        name: args.name.clone(),
    };
    loop {
        let handle = shared.handle(&grant.host_id).ok_or("Host offline")?;
        if !handle.hello().features.iter().any(|f| f == FEATURE) {
            return Ok(refused());
        }
        let request = OperationRequest {
            // Host IDs are base64url. Keep this namespace distinct from all
            // joined Hosts, including the one running the configured command.
            origin_host: ORIGIN.into(),
            thread_id: grant.thread_id.clone(),
            key: args.key.clone(),
            action,
        };
        let status = match timeout(shared.config.reach_timeout, handle.send(request)).await {
            Ok(Ok(status)) => status,
            Ok(Err(e)) if e.code == Error::invalid_params().code => return Ok(refused()),
            _ => return Err("Host unavailable"),
        };
        if status.key != args.key || status.name != args.name {
            return Err("mismatched Host receipt");
        }
        if !matches!(
            status.state,
            OperationState::Running | OperationState::Cancelling
        ) {
            let mut receipt = json!(status);
            receipt["host"] = json!(grant.host_id);
            return Ok(receipt);
        }
        sleep(Duration::from_secs(1)).await;
        action = OperationAction::Get;
    }
}

#[cfg(test)]
#[allow(clippy::expect_used)]
mod tests {
    use std::fs;
    use std::os::unix::fs::PermissionsExt as _;

    use super::*;

    fn settings() -> Value {
        json!({
            "threadId":format!("wt-{}",random_id(16)), "hostId":"fixture",
            "operations":["build"], "secret":random_id(32), "origin":"ws://127.0.0.1:7348"
        })
    }

    #[test]
    fn native_grants_are_client_only_and_cannot_allocate_compute() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("durable.json");
        let save = |value: &Value| {
            fs::write(&path, value.to_string()).expect("write");
            fs::set_permissions(&path, fs::Permissions::from_mode(0o600)).expect("permissions");
        };
        let mut v2 = json!({"runtimeVersion":2, "threadId":format!("wt-{}",random_id(16)),
            "origin":"ws://127.0.0.1:7348"});
        save(&v2);
        assert!(load(dir.path()).is_err());
        v2["clientSecret"] = json!(random_id(32));
        save(&json!([v2]));
        let grants = configured(dir.path());
        assert_eq!(grants.len(), 1);
        assert!(!grants[0].placement);
        assert!(
            grants[0]
                .route()
                .ends_with(&grants[0].thread_id.to_string())
        );
        v2["directory"] = json!(true);
        save(&json!([v2]));
        assert!(load(dir.path()).is_err());
        save(&v2);
        let directory = configured(dir.path());
        assert!(!directory[0].owns(&directory[0].thread_id));
        v2["operations"] = json!(["build"]);
        save(&v2);
        assert!(load(dir.path()).is_err());
        let mut old = settings();
        old["runtimeVersion"] = json!(3);
        save(&old);
        assert!(load(dir.path()).is_err());
    }

    #[test]
    fn placements_require_distinct_thread_ids_and_channel_keys() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("durable.json");
        let save = |value: &Value| {
            fs::write(&path, value.to_string()).expect("write");
            fs::set_permissions(&path, fs::Permissions::from_mode(0o600)).expect("permissions");
        };
        let mut a = settings();
        save(&json!([a]));
        assert!(load(dir.path()).is_err());
        a["clientSecret"] = json!(random_id(32));
        let mut b = settings();
        b["clientSecret"] = json!(random_id(32));
        save(&json!([a, b]));
        let grants = configured(dir.path());
        assert_eq!(grants.len(), 2);
        assert_ne!(grants[0].route(), grants[1].route());
        for (field, other) in [
            ("threadId", "threadId"),
            ("secret", "secret"),
            ("clientSecret", "secret"),
            ("secret", "clientSecret"),
            ("clientSecret", "clientSecret"),
        ] {
            let mut duplicate = b.clone();
            duplicate[field] = a[other].clone();
            save(&json!([a, duplicate]));
            assert!(load(dir.path()).is_err());
        }
    }

    #[test]
    fn opt_in_is_private_and_cleartext_is_loopback_only() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("durable.json");
        assert!(matches!(load(dir.path()), Ok(None)));
        let mut config = settings();
        let save = |value: &Value| fs::write(&path, value.to_string()).expect("write");
        save(&config);
        fs::set_permissions(&path, fs::Permissions::from_mode(0o644)).expect("permissions");
        assert!(load(dir.path()).is_err());
        fs::set_permissions(&path, fs::Permissions::from_mode(0o600)).expect("permissions");
        assert!(matches!(load(dir.path()), Ok(Some(_))));
        for origin in [
            "ws://example.com",
            "wss://secret@example.com",
            "wss://example.com/hooks",
            "wss://example.com?token=wrong",
        ] {
            config["origin"] = json!(origin);
            save(&config);
            assert!(load(dir.path()).is_err());
        }
        config["origin"] = json!("wss://example.com");
        save(&config);
        assert!(matches!(load(dir.path()), Ok(Some(_))));
        let grant = &load(dir.path()).expect("valid").expect("configured")[0];
        assert!(!grant.owns(&grant.thread_id));
        config["clientSecret"] = config["secret"].clone();
        save(&config);
        assert!(load(dir.path()).is_err());
        config["clientSecret"] = json!(random_id(32));
        save(&config);
        let grant = &load(dir.path()).expect("valid").expect("configured")[0];
        assert!(grant.owns(&grant.thread_id));
        config["threadId"] = json!("legacy");
        save(&config);
        assert!(load(dir.path()).is_err());
    }

    #[test]
    fn only_named_operations_on_the_pinned_host_without_extra_arguments() {
        let grant: Grant = serde_json::from_value(settings()).expect("grant");
        let mut args = Args {
            host: "fixture".into(),
            name: "build".into(),
            key: "check".into(),
        };
        assert!(grant.permits(&args));
        args.host = "other".into();
        assert!(!grant.permits(&args));
        args.host = "fixture".into();
        args.name = "deploy".into();
        assert!(!grant.permits(&args));
        assert!(
            serde_json::from_value::<Reply>(json!({
                "type":"operation", "task":1,
                "args":{"host":"fixture","name":"build","key":"check","args":["extra"]}
            }))
            .is_err()
        );
    }

    #[tokio::test]
    async fn a_listener_cannot_reflect_the_dispatchers_proof() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("listen");
        let mut grant: Grant = serde_json::from_value(settings()).expect("grant");
        grant.origin = format!("ws://{}", listener.local_addr().expect("address"));
        let server = async {
            let (stream, _) = listener.accept().await.expect("connect");
            let mut socket = tokio_tungstenite::accept_async(stream)
                .await
                .expect("upgrade");
            socket
                .send(Message::text(
                    json!({"type":"challenge","nonce":"a".repeat(36)}).to_string(),
                ))
                .await
                .expect("challenge");
            let response = socket.next().await.expect("response").expect("message");
            let response: Value =
                serde_json::from_str(response.to_text().expect("text")).expect("JSON");
            socket
                .send(Message::text(
                    json!({"type":"authenticated","proof":response["proof"]}).to_string(),
                ))
                .await
                .expect("reflection");
        };
        let (result, ()) = timeout(WAIT, async {
            tokio::join!(connect(&grant, Channel::Operations), server)
        })
        .await
        .expect("handshake");
        assert!(matches!(result, Err("invalid proof")));
    }
}
