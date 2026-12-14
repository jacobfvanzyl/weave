//! A real outbound WebSocket, an isolated Host and a fake Edge that loses an ACK.
#![allow(clippy::expect_used)]

mod common;

use std::time::Duration;

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use futures::SinkExt as _;
use futures::StreamExt as _;
use hmac::Hmac;
use hmac::Mac as _;
use hpke::Deserializable as _;
use hpke::OpModeS;
use hpke::Serializable as _;
use hpke::aead::AesGcm256;
use hpke::kdf::HkdfSha256;
use hpke::kem::DhP256HkdfSha256 as Kem;
use p256::ecdsa::Signature;
use p256::ecdsa::VerifyingKey;
use p256::ecdsa::signature::Verifier as _;
use serde_json::Value;
use serde_json::json;
use sha2::Sha256;
use tokio::net::TcpListener;
use tokio::net::TcpStream;
use tokio::time::timeout;
use tokio_tungstenite::WebSocketStream;
use tokio_tungstenite::tungstenite::Message;
use weave_host_protocol::ingress::ConfigureConnection as Configure;
use weave_host_protocol::ingress::ListConnections;
use weave_host_protocol::ingress::Rule;
use weave_host_protocol::ingress::Source;
use weave_host_protocol::ingress::Target;

use common::WAIT;
use common::World;
use common::ask;
use common::host_until;
use common::start;
use common::threads;

const TOKEN: &str = "fixture-enrollment-secret-only-for-this-test";
const KEY: &str = "private webhook key for this test";
const PASS: &str = "fixture credential passphrase";
type Socket = WebSocketStream<TcpStream>;

async fn read(ws: &mut Socket) -> Value {
    let msg = timeout(WAIT, ws.next())
        .await
        .expect("collector sent")
        .expect("open")
        .expect("frame");
    serde_json::from_str(msg.to_text().expect("text")).expect("message")
}

async fn send(ws: &mut Socket, msg: Value) {
    ws.send(Message::text(msg.to_string())).await.expect("send");
}

async fn handshake(listener: &TcpListener, n: u8) -> (Socket, Value, Value) {
    let (stream, _) = timeout(WAIT, listener.accept())
        .await
        .expect("outbound dial")
        .expect("accepted");
    let mut ws = tokio_tungstenite::accept_async(stream)
        .await
        .expect("upgrade");
    let nonce = format!("deadbeef-1234-1234-1234-{n:012}");
    send(&mut ws, json!({"type":"challenge","nonce":nonce})).await;
    let auth = read(&mut ws).await;
    let bytes = |key: &str| {
        STANDARD
            .decode(auth[key].as_str().expect("string"))
            .expect("base64")
    };
    let public = VerifyingKey::from_sec1_bytes(&bytes("signing")).expect("point");
    let challenge = format!(
        "weave-edge-v1\n{nonce}\n{}\n{}",
        auth["signing"].as_str().expect("signing"),
        auth["recipient"].as_str().expect("recipient")
    );
    public
        .verify(
            challenge.as_bytes(),
            &Signature::from_slice(&bytes("signature")).expect("signature"),
        )
        .expect("signed challenge");
    if n == 1 {
        let mut mac = Hmac::<Sha256>::new_from_slice(TOKEN.as_bytes()).expect("key");
        mac.update(challenge.as_bytes());
        mac.verify_slice(&bytes("proof")).expect("enrollment proof");
    }
    send(&mut ws, json!({"type":"ready"})).await;
    let request = read(&mut ws).await;
    assert_eq!(request["type"], "pull");
    let transcript = format!("{auth} {request}");
    for private in [TOKEN, KEY, PASS, "studio/site", "Review this revision"] {
        assert!(!transcript.contains(private));
    }
    (ws, auth, request)
}

fn batch(items: &[Value]) -> Value {
    json!({"type":"batch","items":items,"stats":{"pending":items.len(),"bytes":0,
        "oldest":null,"rejected":0,"retries":0,"expired":0,"overloaded":0}})
}

fn github(public: &Value, route: &Value, n: u8, valid: bool, age: u64) -> Value {
    let received = weave_remote::now_ms();
    let completed = jiff::Timestamp::from_millisecond((received - age) as i64)
        .expect("timestamp")
        .to_string();
    let data = json!({"repository":{"id":55,"full_name":"studio/site"},"action":"completed",
        "check_run":{"id":n,"head_sha":"d".repeat(40),"app":{"id":9},"name":"lint",
            "conclusion":"failure","status":"completed","completed_at":completed}});
    let body = format!(" {data}\r\n");
    let mut mac = Hmac::<Sha256>::new_from_slice(KEY.as_bytes()).expect("key");
    mac.update(if valid { body.as_bytes() } else { b"tampered" });
    let headers = json!({"x-github-delivery":format!("delivery-{n}"),
        "x-hub-signature-256":format!("sha256={:x}",mac.finalize().into_bytes())});
    let id = format!("a1111111-2222-3333-4444-{n:012}");
    let version = route["version"].as_str().expect("version");
    let route = route["route"].as_str().expect("public URL");
    let aad = format!("{id}\n{route}\n{version}\n{received}");
    let pk = <Kem as hpke::Kem>::PublicKey::from_bytes(
        &STANDARD
            .decode(public.as_str().expect("key"))
            .expect("base64"),
    )
    .expect("public key");
    let (enc, mut context) = hpke::setup_sender::<AesGcm256, HkdfSha256, Kem>(
        &OpModeS::Base,
        &pk,
        b"weave-edge-receipt-v1",
    )
    .expect("seal");
    let ct = context
        .seal(format!("{headers}\n{body}").as_bytes(), aad.as_bytes())
        .expect("encrypted");
    json!({"id":id,"route":route,"version":version,"received":received,
        "enc":STANDARD.encode(enc.to_bytes()),"ciphertext":STANDARD.encode(ct)})
}

#[tokio::test]
async fn offline_github_survives_locked_restart_and_lost_ack() {
    let world = World::new().await;
    let dir = tempfile::tempdir().expect("dir");
    let (d, task) = start(dir.path());
    world.join(&d, dir.path(), "studio").await;
    let host = world.host_id().await;
    host_until(&d, &host, |h| h.connected).await;
    d.unlock_credentials(PASS.into(), true)
        .await
        .expect("unlock");
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("listen");
    let origin = format!("http://{}", listener.local_addr().expect("local"));
    let cli = ask(dir.path()).await;
    cli.send(Configure::Add {
        name: "ci".into(),
        source: Source::Github {
            repository: "studio/site".into(),
            repository_id: 55,
        },
    })
    .await
    .expect("connection");
    let private = cli
        .send(Configure::Subscribe {
            rule: Rule {
                name: "lint".into(),
                connection: "ci".into(),
                event: "check_run.failed".into(),
                prompt: "Review this revision.".into(),
                destination: Target::Run {
                    host: host.clone(),
                    cwd: world.dir.path().to_owned(),
                    agent: "fake".into(),
                },
                max_age_seconds: 86400,
                coalesce: false,
            },
            secret: KEY.into(),
        })
        .await
        .expect("subscribe");
    assert!(private.rules[0].public_url.is_none());
    for bad in [
        "http://example.com",
        "https://example.com/?secret",
        "https://user@example.com",
    ] {
        assert!(
            cli.send(Configure::EnrollEdge {
                origin: bad.into(),
                token: TOKEN.into()
            })
            .await
            .is_err()
        );
    }
    cli.send(Configure::EnrollEdge {
        origin: origin.clone(),
        token: TOKEN.into(),
    })
    .await
    .expect("enroll");
    let published = cli
        .send(Configure::Publish {
            name: "lint".into(),
        })
        .await
        .expect("publish");
    let (mut ws, auth, request) = handshake(&listener, 1).await;
    let route = &request["routes"][0];
    assert_eq!(
        published.rules[0].public_url,
        Some(format!(
            "{origin}/hooks/{}",
            route["route"].as_str().expect("route")
        ))
    );
    assert_eq!(private.rules[0].path, published.rules[0].path);
    send(&mut ws, batch(&[])).await;
    d.stop().await;
    task.abort();
    let _ = task.await;
    drop(d);
    drop(ws);
    let key = &auth["recipient"];
    let event = github(key, route, 1, true, 0);
    let invalid = github(key, route, 2, false, 0);
    let expired = github(key, route, 3, true, 2 * 86_400_000);
    let (d, _task) = start(dir.path());
    let cli = ask(dir.path()).await;
    assert_eq!(
        cli.send(ListConnections {})
            .await
            .expect("locked")
            .edge
            .expect("edge")
            .state,
        "locked"
    );
    assert!(
        timeout(Duration::from_millis(100), listener.accept())
            .await
            .is_err()
    );
    d.unlock_credentials(PASS.into(), false)
        .await
        .expect("unlock");
    let (mut ws, next, _) = handshake(&listener, 2).await;
    assert!(
        next.get("proof").is_none(),
        "one-time enrollment secret retired"
    );
    assert_eq!(next["signing"], auth["signing"]);
    assert_eq!(next["recipient"], *key);
    send(&mut ws, batch(&[event.clone(), invalid, expired])).await;
    let reply = read(&mut ws).await;
    assert_eq!(reply["acks"][0]["result"], "accepted");
    assert_eq!(reply["acks"][1]["result"], "rejected");
    assert_eq!(reply["acks"][2]["result"], "accepted");
    drop(ws); // lose the ACK before applying it
    let (mut ws, _, _) = handshake(&listener, 3).await;
    send(&mut ws, batch(&[event])).await;
    assert_eq!(read(&mut ws).await["acks"][0]["result"], "accepted");
    cli.send(Configure::Unpublish {
        name: "lint".into(),
    })
    .await
    .expect("unpublish");
    send(&mut ws, batch(&[github(key, route, 4, true, 0)])).await;
    let reply = read(&mut ws).await;
    assert_eq!(reply["acks"][0]["result"], "rejected");
    assert_eq!(reply["routes"], json!([]));
    send(&mut ws, batch(&[])).await;
    timeout(WAIT, async {
        loop {
            let report = cli.send(ListConnections {}).await.expect("list");
            assert_eq!(report.receipts.len(), 2);
            assert!(report.receipts.iter().any(|r| r.state == "expired"));
            if report.receipts.iter().any(|r| r.state == "delivered") {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("delivered");
    assert_eq!(threads(&world).await.len(), 1);
    cli.send(Configure::RevokeEdge { local_only: false })
        .await
        .expect("revoke");
    loop {
        let msg = read(&mut ws).await;
        if msg["type"] == "revoke" {
            break;
        }
        send(&mut ws, batch(&[])).await;
    }
    send(&mut ws, json!({"type":"revoked"})).await;
    timeout(WAIT, async {
        while cli
            .send(ListConnections {})
            .await
            .expect("report")
            .edge
            .is_some()
        {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("revocation confirmed");
    d.stop().await;
}

#[tokio::test]
async fn rotate_and_revoke_without_waiting_for_an_unreachable_edge() {
    let dir = tempfile::tempdir().expect("dir");
    let (d, _task) = start(dir.path());
    d.unlock_credentials(PASS.into(), true)
        .await
        .expect("unlock");
    // Keep the port reserved without accepting the WebSocket handshake.
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("listen");
    let origin = format!("http://{}", listener.local_addr().expect("local"));
    let cli = ask(dir.path()).await;
    cli.send(Configure::Add {
        name: "build".into(),
        source: Source::Standard,
    })
    .await
    .expect("source");
    cli.send(Configure::Subscribe {
        rule: Rule {
            name: "alert".into(),
            connection: "build".into(),
            event: "build.done".into(),
            destination: Target::Inbox,
            prompt: "Review the result.".into(),
            max_age_seconds: 3600,
            coalesce: false,
        },
        secret: format!("whsec_{}", STANDARD.encode([1; 32])),
    })
    .await
    .expect("subscribe");
    let enroll = || Configure::EnrollEdge {
        origin: origin.clone(),
        token: TOKEN.into(),
    };
    let publish = || Configure::Publish {
        name: "alert".into(),
    };
    cli.send(enroll()).await.expect("enroll");
    cli.send(enroll()).await.expect("retry pending enrollment");
    let original = cli.send(publish()).await.expect("publish");
    assert!(!original.edge.expect("pending").synced);
    assert!(original.rules[0].public_url.is_some());
    let rotated = cli
        .send(Configure::Rotate {
            name: "alert".into(),
            secret: format!("whsec_{}", STANDARD.encode([2; 32])),
        })
        .await
        .expect("rotate");
    assert!(rotated.rules[0].public_url.is_none());
    assert_ne!(original.rules[0].path, rotated.rules[0].path);
    let fresh = cli.send(publish()).await.expect("republish");
    assert_ne!(original.rules[0].public_url, fresh.rules[0].public_url);

    d.lock_credentials().expect("lock");
    let pending = cli
        .send(Configure::RevokeEdge { local_only: false })
        .await
        .expect("revoke");
    assert!(pending.rules[0].public_url.is_none());
    assert_eq!(pending.edge.expect("revoking").state, "revocationLocked");
    assert!(cli.send(publish()).await.is_err());
    let forgotten = cli
        .send(Configure::RevokeEdge { local_only: true })
        .await
        .expect("forget");
    assert!(forgotten.edge.is_none());
    assert_eq!(forgotten.rules[0].path, rotated.rules[0].path);
    assert_eq!(forgotten.rules[0].rule.max_age_seconds, 3600);
    d.stop().await;
}
