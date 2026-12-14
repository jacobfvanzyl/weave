//! Outbound-only collection. The Edge sees opaque route IDs and public keys.
//! A new receipt still goes through the private webhook verifier and transaction.
use std::sync::Arc;
use std::sync::Mutex;
use std::time::Duration;

use agent_client_protocol::Error;
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use futures::SinkExt as _;
use futures::StreamExt as _;
use hmac::Hmac;
use hmac::Mac as _;
use hpke::Deserializable as _;
use hpke::Kem as _;
use hpke::OpModeR;
use hpke::Serializable as _;
use hpke::aead::AesGcm256;
use hpke::kdf::HkdfSha256;
use hpke::kem::DhP256HkdfSha256 as Kem;
use hyper::HeaderMap;
use hyper::header::HeaderName;
use p256::ecdsa::Signature;
use p256::ecdsa::SigningKey;
use p256::ecdsa::signature::Signer as _;
use serde::Deserialize;
use serde_json::Value;
use serde_json::json;
use sha2::Sha256;
use tokio::net::TcpStream;
use tokio::sync::Notify;
use tokio::time::timeout;
use tokio_tungstenite::MaybeTlsStream;
use tokio_tungstenite::WebSocketStream;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::tungstenite::protocol::WebSocketConfig;
use weave_host_protocol::ingress::EdgeStats;
use weave_host_protocol::ingress::EdgeStatus;
use zeroize::Zeroizing;

use crate::Shared;
use crate::ingress::Admission;
use crate::ingress::Reject;
use crate::internal;
use crate::invalid;
use crate::lock;
use crate::store::edge::Enrollment;

type Socket = WebSocketStream<MaybeTlsStream<TcpStream>>;
type ResultOf<T> = Result<T, &'static str>;
const WAIT: Duration = Duration::from_secs(15);
const INFO: &[u8] = b"weave-edge-receipt-v1";

#[derive(Default)]
pub(crate) struct Collector {
    pub changed: Notify,
    state: Mutex<Option<&'static str>>,
}

impl Collector {
    pub(crate) fn describe(&self, e: &mut EdgeStatus, unlocked: bool) {
        if e.state == "revoking" {
            if !unlocked {
                e.state = "revocationLocked".into();
            }
        } else {
            e.state = if unlocked {
                lock(&self.state).unwrap_or("connecting")
            } else {
                "locked"
            }
            .into();
        }
        e.synced &= e.state == "online";
    }
}

fn binding(origin: &str) -> String {
    format!("weave edge v1\n{origin}")
}

impl Shared {
    pub(crate) fn enroll_edge(&self, origin: String, token: String) -> Result<(), Error> {
        let token = Zeroizing::new(token);
        let url = reqwest::Url::parse(&origin).map_err(|_| invalid("Expected an HTTPS origin."))?;
        let local = url.scheme() == "http" && url.host_str() == Some("127.0.0.1");
        if !(url.scheme() == "https" || local)
            || url.host_str().is_none()
            || url.path() != "/"
            || url.query().is_some()
            || url.fragment().is_some()
            || url.password().is_some()
            || !url.username().is_empty()
        {
            return Err(invalid(
                "Supply an HTTPS origin without credentials, path, query or fragment.",
            ));
        }
        if !(32..=256).contains(&token.len()) || !token.bytes().all(|b| b.is_ascii_graphic()) {
            return Err(invalid("Expected a 32–256 byte enrollment secret."));
        }
        let origin = url.origin().ascii_serialization();
        // Independent signing scalar and HPKE input key material. Reuse the
        // pinned identity when correcting an unconfirmed enrollment token.
        let mut keys = Zeroizing::new(vec![0; 64]);
        let existing = self.store.enrollment().map_err(internal)?;
        if let Some(e) = &existing {
            if e.origin != origin {
                return Err(invalid(
                    "Revoke the current Edge before changing the origin.",
                ));
            }
            let prior = self
                .credentials
                .open_private(&e.sealed, binding(&origin).as_bytes())?;
            keys.copy_from_slice(
                prior
                    .get(..64)
                    .ok_or_else(|| invalid("Invalid Edge identity."))?,
            );
        } else {
            loop {
                getrandom::fill(&mut keys).map_err(|_| invalid("Cannot generate Edge keys."))?;
                if SigningKey::from_slice(&keys[..32]).is_ok() {
                    break;
                }
            }
        }
        keys.extend_from_slice(token.as_bytes());
        let sealed = self
            .credentials
            .seal_private(&keys, binding(&origin).as_bytes())?;
        self.store
            .enroll_edge(
                &origin,
                &sealed,
                existing.as_ref().map(|e| e.sealed.nonce.as_slice()),
            )
            .map_err(invalid)
    }

    fn authenticate(&self, e: &Enrollment, nonce: &str) -> ResultOf<Value> {
        if !uuid(nonce) {
            return Err("invalid");
        }
        let keys = self
            .credentials
            .open_private(&e.sealed, binding(&e.origin).as_bytes())
            .map_err(|_| "locked")?;
        let signing =
            SigningKey::from_slice(keys.get(..32).ok_or("invalid")?).map_err(|_| "invalid")?;
        let (_, public) = Kem::derive_keypair(keys.get(32..64).ok_or("invalid")?);
        let recipient = STANDARD.encode(public.to_bytes());
        let public = STANDARD.encode(signing.verifying_key().to_sec1_point(false).as_bytes());
        let challenge = format!("weave-edge-v1\n{nonce}\n{public}\n{recipient}");
        let signature: Signature = signing.sign(challenge.as_bytes());
        let mut auth = json!({"type":"auth","signing":public,"recipient":recipient,
            "signature":STANDARD.encode(signature.to_bytes())});
        if keys.len() > 64 {
            let mut mac = Hmac::<Sha256>::new_from_slice(&keys[64..]).map_err(|_| "invalid")?;
            mac.update(challenge.as_bytes());
            auth["proof"] = Value::String(STANDARD.encode(mac.finalize().into_bytes()));
        }
        Ok(auth)
    }

    // Erase the one-time proof secret once the Worker has pinned the identity.
    fn pinned(&self, e: &mut Enrollment) -> ResultOf<()> {
        let aad = binding(&e.origin);
        let keys = self
            .credentials
            .open_private(&e.sealed, aad.as_bytes())
            .map_err(|_| "locked")?;
        if keys.len() > 64 {
            let key = self
                .credentials
                .seal_private(&keys[..64], aad.as_bytes())
                .map_err(|_| "locked")?;
            self.store
                .pinned(&e.sealed.nonce, &key)
                .map_err(|_| "storage")?;
            e.sealed = key;
        }
        Ok(())
    }

    fn take_receipt(&self, e: &Enrollment, item: &Envelope) -> Result<String, Reject> {
        let private = self
            .store
            .edge_route(&item.route, &item.version)?
            .ok_or(Reject::Unknown)?;
        let keys = self
            .credentials
            .open_private(&e.sealed, binding(&e.origin).as_bytes())
            .map_err(|_| Reject::Locked)?;
        let (secret, _) = Kem::derive_keypair(keys.get(32..64).ok_or(Reject::Storage)?);
        let enc = STANDARD.decode(&item.enc).map_err(|_| Reject::Invalid)?;
        let enc = <Kem as hpke::Kem>::EncappedKey::from_bytes(&enc).map_err(|_| Reject::Invalid)?;
        let ciphertext = STANDARD
            .decode(&item.ciphertext)
            .map_err(|_| Reject::Invalid)?;
        let aad = format!(
            "{}\n{}\n{}\n{}",
            item.id, item.route, item.version, item.received
        );
        let mut context =
            hpke::setup_receiver::<AesGcm256, HkdfSha256, Kem>(&OpModeR::Base, &secret, &enc, INFO)
                .map_err(|_| Reject::Invalid)?;
        let plain = Zeroizing::new(
            context
                .open(&ciphertext, aad.as_bytes())
                .map_err(|_| Reject::Signature)?,
        );
        let mut parts = plain.splitn(2, |b| *b == b'\n');
        let map: std::collections::BTreeMap<String, String> = serde_json::from_slice(
            parts
                .next()
                .filter(|v| v.len() <= 8192)
                .ok_or(Reject::Invalid)?,
        )
        .map_err(|_| Reject::Invalid)?;
        let mut headers = HeaderMap::new();
        for (k, v) in map {
            if !matches!(
                k.as_str(),
                "webhook-id"
                    | "webhook-signature"
                    | "webhook-timestamp"
                    | "x-github-delivery"
                    | "x-hub-signature-256"
            ) {
                return Err(Reject::Invalid);
            }
            headers.insert(
                HeaderName::from_bytes(k.as_bytes()).map_err(|_| Reject::Invalid)?,
                v.parse().map_err(|_| Reject::Invalid)?,
            );
        }
        self.receive_via(
            &private,
            &headers,
            parts.next().ok_or(Reject::Invalid)?,
            item.received,
            Admission::Edge {
                route: &item.route,
                version: &item.version,
                received: item.received,
            },
        )
    }
}

#[derive(Deserialize)]
struct Envelope {
    id: String,
    route: String,
    version: String,
    received: u64,
    enc: String,
    ciphertext: String,
}

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
enum MessageIn {
    Challenge {
        nonce: String,
    },
    Ready,
    Available,
    Batch {
        items: Vec<Envelope>,
        stats: EdgeStats,
    },
    Revoked,
}

fn uuid(s: &str) -> bool {
    s.len() == 36
        && s.bytes().enumerate().all(|(i, c)| {
            if matches!(i, 8 | 13 | 18 | 23) {
                c == b'-'
            } else {
                c.is_ascii_hexdigit()
            }
        })
}

async fn read(socket: &mut Socket) -> ResultOf<MessageIn> {
    loop {
        match socket.next().await {
            Some(Ok(Message::Text(raw))) => {
                return serde_json::from_str(&raw).map_err(|_| "invalid");
            }
            Some(Ok(Message::Ping(_) | Message::Pong(_))) => continue,
            Some(Ok(Message::Close(Some(reason)))) if u16::from(reason.code) == 1008 => {
                return Err("accessDenied");
            }
            _ => return Err("offline"),
        }
    }
}

async fn send(socket: &mut Socket, value: Value) -> ResultOf<()> {
    timeout(WAIT, socket.send(Message::text(value.to_string())))
        .await
        .map_err(|_| "offline")?
        .map_err(|_| "offline")
}

async fn connect(s: &Shared, e: &Enrollment) -> ResultOf<Socket> {
    let url = format!("{}/v1/collect", e.origin.replacen("http", "ws", 1));
    let limits = WebSocketConfig::default()
        .max_frame_size(Some(3 * 1024 * 1024))
        .max_message_size(Some(3 * 1024 * 1024));
    let (mut socket, _) = tokio_tungstenite::connect_async_with_config(url, Some(limits), true)
        .await
        .map_err(|_| "offline")?;
    let MessageIn::Challenge { nonce } = read(&mut socket).await? else {
        return Err("invalid");
    };
    send(&mut socket, s.authenticate(e, &nonce)?).await?;
    Ok(socket)
}

async fn collect(s: &Shared, e: &mut Enrollment) -> ResultOf<()> {
    let mut socket = timeout(WAIT, connect(s, e))
        .await
        .map_err(|_| "offline")??;
    match timeout(WAIT, read(&mut socket))
        .await
        .map_err(|_| "offline")??
    {
        MessageIn::Ready => s.pinned(e)?,
        MessageIn::Revoked
            if s.store
                .routes(&e.sealed.nonce)
                .map_err(|_| "storage")?
                .is_none() =>
        {
            return s
                .store
                .finish_revoke(&e.sealed.nonce)
                .map_err(|_| "storage");
        }
        MessageIn::Revoked => return Err("accessDenied"),
        _ => return Err("invalid"),
    }
    let mut acks = Vec::new();
    loop {
        if !s.credentials.is_unlocked() {
            return Err("locked");
        }
        let Some((revision, routes)) = s.store.routes(&e.sealed.nonce).map_err(|_| "storage")?
        else {
            send(&mut socket, json!({"type":"revoke"})).await?;
            return timeout(WAIT, async {
                loop {
                    match read(&mut socket).await? {
                        MessageIn::Available => continue,
                        MessageIn::Revoked => {
                            return s
                                .store
                                .finish_revoke(&e.sealed.nonce)
                                .map_err(|_| "storage");
                        }
                        _ => return Err("invalid"),
                    }
                }
            })
            .await
            .map_err(|_| "offline")?;
        };
        send(
            &mut socket,
            json!({"type":"pull","acks":acks,"routes":routes}),
        )
        .await?;
        acks.clear();
        let (items, stats) = timeout(WAIT, async {
            loop {
                match read(&mut socket).await? {
                    MessageIn::Available => continue,
                    MessageIn::Batch { items, stats } if items.len() <= 8 => {
                        return Ok((items, stats));
                    }
                    _ => return Err("invalid"),
                }
            }
        })
        .await
        .map_err(|_| "offline")??;
        s.store
            .edge_sync(&e.sealed.nonce, revision, &stats, s.config.clock.now())
            .map_err(|_| "storage")?;
        *lock(&s.edge.state) = Some("online");
        for item in items {
            if !uuid(&item.id) || item.ciphertext.len() > 300_000 {
                return Err("invalid");
            }
            let result = match s.take_receipt(e, &item) {
                Ok(_) => "accepted",
                Err(Reject::Locked) => return Err("locked"),
                Err(Reject::Storage | Reject::Full) => "retry",
                Err(_) => {
                    s.store.reject_edge(&item.id).map_err(|_| "storage")?;
                    "rejected"
                }
            };
            acks.push(json!({"id":item.id,"result":result}));
        }
        if acks.is_empty() {
            tokio::select! {
                ()=s.edge.changed.notified()=>{},
                ()=tokio::time::sleep(Duration::from_secs(30))=>{},
                msg=read(&mut socket)=>if !matches!(msg?,MessageIn::Available){return Err("invalid");},
            }
        }
    }
}

pub(crate) async fn run(s: Arc<Shared>) {
    tokio::select! {
        ()=s.stop.cancelled()=>{},
        ()=maintain(&s)=>{},
    }
}

async fn maintain(s: &Shared) {
    let mut delay = 1;
    loop {
        let enrollment = s.store.enrollment();
        if matches!(enrollment, Ok(None)) || !s.credentials.is_unlocked() {
            *lock(&s.edge.state) = None;
            s.edge.changed.notified().await;
            delay = 1;
            continue;
        }
        let result = match enrollment {
            Ok(Some(mut e)) => collect(s, &mut e).await,
            _ => Err("storage"),
        };
        {
            let mut state = lock(&s.edge.state);
            if *state == Some("online") {
                delay = 1;
            }
            *state = result.err();
        }
        if result.is_ok() {
            continue;
        }
        tokio::select! {
            ()=s.edge.changed.notified()=>delay=1,
            ()=tokio::time::sleep(Duration::from_secs(delay))=>delay=(delay*2).min(60),
        }
    }
}
