//! Authenticated v2 client routes to the Pi authority and its directory.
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
use tokio::time::timeout;
use tokio_tungstenite::MaybeTlsStream;
use tokio_tungstenite::WebSocketStream;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::tungstenite::protocol::WebSocketConfig;
use weave_host_protocol::threads::ThreadId;
use weave_host_protocol::threads::is_weave_id;
use weave_remote::pairing::random_id;
use zeroize::Zeroizing;

use crate::Shared;
use crate::invalid;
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
    #[serde(default)]
    directory: bool,
    origin: String,
    pub(crate) thread_id: ThreadId,
    pub(crate) runtime_version: u32,
    #[serde(deserialize_with = "secret")]
    client_secret: Zeroizing<String>,
}

fn secret<'de, D: serde::Deserializer<'de>>(de: D) -> Result<Zeroizing<String>, D::Error> {
    String::deserialize(de).map(Zeroizing::new)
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
        if grant.runtime_version != 2
            || !ids.insert(grant.thread_id.clone())
            || !valid_secret(&grant.client_secret)
            || !keys.insert(grant.client_secret.as_str())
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
        format!("{ORIGIN}:{}", self.thread_id)
    }

    fn description(&self, name: String) -> DurableThread {
        DurableThread {
            authority: ThreadAuthority {
                thread_id: self.thread_id.clone(),
                host_id: self.route(),
                runtime_version: self.runtime_version,
            },
            compute_host_id: String::new(),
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

    pub(crate) fn durable_grant(&self, id: &ThreadId) -> Result<Option<&Grant>, Error> {
        Ok(self.durable.iter().find(|g| g.owns(id)))
    }
    pub(crate) fn placements(&self) -> Result<ThreadPlacements, Error> {
        let threads = self
            .durable
            .iter()
            .filter(|g| !g.directory)
            .map(|g| g.description(g.thread_id.to_string()))
            .collect();
        Ok(ThreadPlacements {
            threads,
            destinations: Vec::new(),
        })
    }
}
pub(crate) fn start(shared: &Arc<Shared>) -> Option<JoinHandle<()>> {
    if shared.durable.is_empty() {
        return None;
    }
    let shared = Arc::clone(shared);
    Some(tokio::spawn(async move {
        crate::triggers::run(&shared).await;
    }))
}
#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "camelCase", deny_unknown_fields)]
enum Reply {
    Challenge { nonce: String },
    Authenticated { proof: String },
    Ownership { owns: bool },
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

async fn connect(grant: &Grant) -> ResultOf<Socket> {
    let (route, domain) = if grant.directory {
        ("directory", "weave-directory-v1")
    } else {
        ("client", "weave-client-v1")
    };
    let key = &grant.client_secret;
    let limit = 1024 * 1024;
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
impl Grant {
    pub(crate) fn owns(&self, id: &ThreadId) -> bool {
        !self.directory && self.thread_id == *id
    }

    pub(crate) async fn client(&self, wait: Duration) -> ResultOf<Socket> {
        timeout(wait, connect(self)).await.map_err(|_| "timeout")?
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
        save(&settings());
        assert!(load(dir.path()).is_err());
        v2.as_object_mut().expect("settings").remove("operations");
        for version in [1, 3] {
            v2["runtimeVersion"] = json!(version);
            save(&v2);
            assert!(load(dir.path()).is_err());
        }
        v2.as_object_mut()
            .expect("settings")
            .remove("runtimeVersion");
        save(&v2);
        assert!(load(dir.path()).is_err());
    }
}
