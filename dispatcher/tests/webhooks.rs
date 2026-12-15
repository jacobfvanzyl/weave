//! An Edge is only a spool. All trust and idempotency live in the Dispatcher.
#![allow(clippy::expect_used)]

mod common;

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use hmac::Hmac;
use hmac::Mac as _;
use hyper::HeaderMap;
use sha2::Sha256;
use weave_dispatcher::Dispatcher;
use weave_dispatcher::ingress::Reject;
use weave_host_protocol::ingress::ChangeRule;
use weave_host_protocol::ingress::ConfigureConnection;
use weave_host_protocol::ingress::Rule;
use weave_host_protocol::ingress::Source;
use weave_host_protocol::ingress::Target;

use common::ask;
use common::start;

const KEY: &[u8] = b"only for an isolated webhook fixture";
const PASS: &str = "a temporary credential passphrase";
const BODY: &[u8] = br#"{ "type": "build.done", "data": {"host":"other","agent":"other"} }"#;

struct Edge {
    at: u64,
    headers: HeaderMap,
    route: String,
}
impl Edge {
    fn signed(route: String, id: &str, body: &[u8], at: u64) -> Self {
        let timestamp = at / 1000;
        let mut mac = Hmac::<Sha256>::new_from_slice(KEY).expect("key");
        mac.update(format!("{id}.{timestamp}.").as_bytes());
        mac.update(body);
        let sig = STANDARD.encode(mac.finalize().into_bytes());
        let mut headers = HeaderMap::new();
        headers.insert("webhook-id", id.parse().expect("id"));
        headers.insert("webhook-timestamp", timestamp.into());
        headers.insert(
            "webhook-signature",
            format!("v1,ignored v1,{sig}").parse().expect("signature"),
        );
        Self { at, headers, route }
    }
    fn send(&self, d: &Dispatcher) -> Result<String, Reject> {
        d.accept_receipt(&self.route, &self.headers, BODY, self.at)
    }
}

async fn setup(d: &Dispatcher, dir: &std::path::Path, target: Target) -> String {
    d.unlock_credentials(PASS.into(), true)
        .await
        .expect("unlock");
    let cli = ask(dir).await;
    cli.send(ConfigureConnection::Add {
        name: "build".into(),
        source: Source::Standard,
    })
    .await
    .expect("source");
    let report = cli
        .send(ConfigureConnection::Subscribe {
            rule: Rule {
                name: "alert".into(),
                connection: "build".into(),
                event: "build.done".into(),
                destination: target,
                prompt: "Review the result.".into(),
                max_age_seconds: 3600,
                coalesce: true,
            },
            secret: format!("whsec_{}", STANDARD.encode(KEY)),
        })
        .await
        .expect("subscribe");
    report.rules[0]
        .path
        .rsplit('/')
        .next()
        .expect("route")
        .to_owned()
}

#[tokio::test]
async fn preview_pause_rerun_and_rotation_are_distinct_from_retry() {
    let dir = tempfile::tempdir().expect("dir");
    let (d, _task) = start(dir.path());
    let route = setup(&d, dir.path(), Target::Inbox).await;
    let cli = ask(dir.path()).await;
    let name = String::from("alert");
    let preview = cli
        .send(ChangeRule::Preview {
            name: name.clone(),
            payload: serde_json::from_slice(BODY).expect("json"),
        })
        .await
        .expect("dry run");
    assert_eq!(preview.preview.as_deref(), Some("matched"));
    assert!(preview.receipts.is_empty());
    cli.send(ChangeRule::Pause { name: name.clone() })
        .await
        .expect("pause");
    let edge = Edge::signed(route, "first", BODY, weave_remote::now_ms());
    let id = edge.send(&d).expect("receipt");
    let report = cli
        .send(ChangeRule::Resume { name: name.clone() })
        .await
        .expect("resume");
    assert_eq!(report.receipts[0].state, "paused");
    assert_eq!(edge.send(&d), Ok(id.clone()));
    let report = cli
        .send(ChangeRule::Rerun { receipt: id })
        .await
        .expect("explicit rerun");
    assert_eq!(report.receipts.len(), 2);
    assert_eq!(report.receipts[0].state, "inbox");
    cli.send(ConfigureConnection::Rotate {
        name: name.clone(),
        secret: format!("whsec_{}", STANDARD.encode([9; 32])),
    })
    .await
    .expect("rotate");
    assert_eq!(edge.send(&d), Err(Reject::Unknown));
    assert!(
        cli.send(ChangeRule::Remove { name })
            .await
            .expect("remove")
            .receipts
            .is_empty()
    );
    d.stop().await;
}
