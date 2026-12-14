//! A loopback provider. Tests never contact a GitHub account.
#![allow(clippy::unwrap_used)]
use std::sync::atomic::AtomicBool;
use std::sync::atomic::AtomicUsize;
use std::sync::atomic::Ordering::SeqCst;

use hmac::Mac as _;
use hyper::HeaderMap;
use tokio::io::AsyncReadExt as _;
use tokio::io::AsyncWriteExt as _;
use tokio::net::TcpListener;
use weave_host_protocol::ingress::ConfigureConnection;
use weave_host_protocol::ingress::Rule;
use weave_host_protocol::ingress::Target;

use super::*;
use crate::Dispatcher;
use crate::DispatcherConfig;
use crate::DispatcherPaths;
use crate::credentials::KdfCost;
use crate::ingress::Reject;
use crate::store::StoredHost;
use crate::store::Work;

const SIGNING: &str = "fixture signing secret";
const REPO: &str = "example/site";

#[derive(Default)]
struct Provider {
    second: AtomicBool,
    moved: AtomicBool,
    rate: AtomicBool,
    posts: AtomicUsize,
    labeled: AtomicBool,
    lost_read: AtomicBool,
    wrong_token: AtomicBool,
    time: String,
}
impl Provider {
    fn check(&self, second: bool) -> Value {
        json!({"id":if second{99}else{42},"app":{"id":5},"head_sha":if second{"b".repeat(40)}else{"a".repeat(40)},
            "name":"build","status":"completed","conclusion":"failure","completed_at":self.time,
            "pull_requests":[{"number":7}],"output":{"title":"Build failed","summary":"Review this."}})
    }

    fn respond(&self, line: &str, raw: &str) -> Option<String> {
        if self.rate.load(SeqCst) {
            return Some(
                "HTTP/1.1 429 Slow\r\nRetry-After: 120\r\nContent-Length: 0\r\n\r\n".into(),
            );
        }
        let post = line.starts_with("POST ");
        let expected = if post {
            "write-fixture"
        } else {
            "read-fixture"
        };
        if !raw
            .to_ascii_lowercase()
            .contains(&format!("authorization: bearer {expected}\r\n"))
        {
            self.wrong_token.store(true, SeqCst);
            return None;
        }
        let second = self.second.load(SeqCst);
        let first = "a".repeat(40);
        let next = "b".repeat(40);
        let value = if line == "GET /repos/example/site HTTP/1.1" {
            json!({"id":123,"full_name":REPO})
        } else if line.contains("/commits?sha=main&per_page=1 ") {
            json!([{"sha":if second{&next}else{&first}}])
        } else if line.contains(&format!("/compare/{first}...{next}?")) {
            json!({"total_commits":1,"commits":[{"sha":next}]})
        } else if line.contains("/check-runs?filter=all") {
            json!({"total_count":1,"check_runs":[self.check(line.contains(&next))]})
        } else if line == "GET /repos/example/site/check-runs/42 HTTP/1.1" {
            self.check(false)
        } else if line == "GET /repos/example/site/pulls/7 HTTP/1.1" {
            if self.lost_read.swap(false, SeqCst) {
                return Some("HTTP/1.1 503 Busy\r\nContent-Length: 0\r\n\r\n".into());
            }
            let labels = if self.labeled.load(SeqCst) {
                json!([{"name":"review"}])
            } else {
                json!([])
            };
            json!({"number":7,"state":"open","labels":labels,"head":{"repo":{"id":123},"sha":if self.moved.load(SeqCst){next}else{first}},
                "base":{"repo":{"id":123}}})
        } else if line == "POST /repos/example/site/issues/7/labels HTTP/1.1"
            && raw.ends_with(r#"{"labels":["review"]}"#)
        {
            self.posts.fetch_add(1, SeqCst);
            self.labeled.store(true, SeqCst);
            self.lost_read.store(true, SeqCst);
            // Commit the label but lose the HTTP acknowledgement.
            return None;
        } else {
            return None;
        };
        let body = value.to_string();
        Some(format!(
            "HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Length: {}\r\n\r\n{body}",
            body.len()
        ))
    }
}

async fn provider() -> (Api, Arc<Provider>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let origin = format!("http://{}", listener.local_addr().unwrap());
    let data = Arc::new(Provider {
        time: jiff::Timestamp::now().to_string(),
        ..Default::default()
    });
    let server = data.clone();
    tokio::spawn(async move {
        while let Ok((mut socket, _)) = listener.accept().await {
            let mut bytes = vec![0; 8192];
            let mut n = 0;
            loop {
                let len = socket.read(&mut bytes[n..]).await.unwrap();
                if len == 0 {
                    break;
                }
                n += len;
                let raw = String::from_utf8_lossy(&bytes[..n]);
                let Some((headers, body)) = raw.split_once("\r\n\r\n") else {
                    continue;
                };
                if headers.starts_with("POST") && !body.ends_with('}') {
                    continue;
                }
                if let Some(answer) = server.respond(headers.lines().next().unwrap(), &raw) {
                    socket.write_all(answer.as_bytes()).await.unwrap();
                }
                break;
            }
        }
    });
    (
        Api {
            origin,
            client: Client::builder()
                .no_proxy()
                .timeout(Duration::from_secs(2))
                .build()
                .unwrap(),
        },
        data,
    )
}

fn signed(d: &Dispatcher, route: &str, data: &Value) -> Result<String, Reject> {
    let mut mac = hmac::Hmac::<sha2::Sha256>::new_from_slice(SIGNING.as_bytes()).unwrap();
    let raw = serde_json::to_vec(data).unwrap();
    mac.update(&raw);
    let mut headers = HeaderMap::new();
    headers.insert("x-github-delivery", "test".parse().unwrap());
    headers.insert(
        "x-hub-signature-256",
        format!("sha256={:x}", mac.finalize().into_bytes())
            .parse()
            .unwrap(),
    );
    d.accept_receipt(route, &headers, &raw, crate::now_ms())
}

#[tokio::test]
async fn reconcile_exact_revisions_and_recover_lost_label_ack() {
    let dir = tempfile::tempdir().unwrap();
    let config = DispatcherConfig {
        secure_enclave: false,
        credential_cost: KdfCost {
            memory_kib: 64,
            passes: 1,
            lanes: 1,
        },
        ..DispatcherConfig::new(DispatcherPaths::in_dir(dir.path().into()))
    };
    let d = Dispatcher::open(config).unwrap();
    d.unlock_credentials("isolated test passphrase".into(), true)
        .await
        .unwrap();
    let s = &d.shared;
    s.store
        .put_host(&StoredHost {
            host_id: "h".into(),
            name: "studio".into(),
            url: String::new(),
            device_id: "device".into(),
            paired_at: 1,
            refused: None,
            public_key: None,
            joined_at: None,
            here: false,
        })
        .unwrap();
    s.configure_connection(ConfigureConnection::Add {
        name: "ci".into(),
        source: Source::Github {
            repository: REPO.into(),
            repository_id: 123,
        },
    })
    .unwrap();
    let report = s
        .configure_connection(ConfigureConnection::Subscribe {
            rule: Rule {
                name: "review".into(),
                connection: "ci".into(),
                event: "check_run.failed".into(),
                prompt: "Review this failure".into(),
                coalesce: false,
                max_age_seconds: 600,
                destination: Target::Thread {
                    host: "h".into(),
                    thread: "thread".into(),
                },
            },
            secret: SIGNING.into(),
        })
        .unwrap();
    let route = report.rules[0].path.rsplit('/').next().unwrap();
    let (api, fake) = provider().await;
    let mut body = json!({"action":"completed","repository":{"id":222,"full_name":REPO},"check_run":fake.check(false)});
    assert_eq!(signed(&d, route, &body), Err(Reject::Source));
    body["repository"]["id"] = json!(123);
    let id = signed(&d, route, &body).unwrap();
    let delivery = s.store.pending("h").unwrap().remove(0);
    let Work::Queue(request) = delivery.work else {
        panic!("expected thread")
    };
    assert_eq!(request.thread_id.0.to_string(), "thread");
    assert!(
        serde_json::to_string(&request.prompt)
            .unwrap()
            .contains(&"a".repeat(40))
    );
    assert!(
        s.store
            .begin_delivery(&delivery.id, crate::now_ms())
            .unwrap()
    );
    s.store
        .delivered(&delivery.id, &json!({"queuedId":"turn"}))
        .unwrap();
    let caller = Caller {
        handle: None,
        host: "h",
        thread: "thread",
        turn: "turn",
        receipt: &id,
    };
    assert_eq!(api.tool(s, &caller, false).await, Err(Failure::Scope));
    let authorize = |write_token: Option<String>, label: Option<String>| {
        s.configure_connection(ConfigureConnection::Authorize {
            name: "ci".into(),
            branch: "main".into(),
            read_token: "read-fixture".into(),
            write_token,
            label,
        })
    };
    assert!(authorize(Some("write-fixture".into()), None).is_err());
    assert!(authorize(Some("read-fixture".into()), Some("review".into())).is_err());
    let status = authorize(None, None).unwrap();
    assert_eq!(status.connections[0].branch.as_deref(), Some("main"));
    assert_eq!(status.connections[0].label, None);
    api.poll(s, "ci").await;
    assert_eq!(
        s.store.github("ci").unwrap().cursor.head,
        Some("a".repeat(40))
    );
    assert_eq!(s.connection_report().unwrap().receipts.len(), 1);
    assert_eq!(
        api.tool(s, &caller, false).await.unwrap()["check"]["checkId"],
        42
    );
    assert_eq!(api.tool(s, &caller, true).await, Err(Failure::Scope));
    let old = s.store.github("ci").unwrap();
    let status = authorize(Some("write-fixture".into()), Some("review".into())).unwrap();
    assert_eq!(status.connections[0].label.as_deref(), Some("review"));
    assert!(!s.store.grant_current(&old.generation));
    let rule = s.store.hook("review", false).unwrap().unwrap();
    let unseen = Event::check(123, REPO, &fake.check(true)).unwrap();
    assert_eq!(
        s.dispatch_event(
            &rule,
            "poll:stale",
            &unseen,
            Admission::Poll(&old.generation)
        ),
        Err(Reject::Unknown)
    );

    fake.second.store(true, SeqCst);
    api.poll(s, "ci").await;
    assert_eq!(
        s.store.github("ci").unwrap().cursor.head,
        Some("b".repeat(40))
    );
    let missed = s.store.pending("h").unwrap();
    assert_eq!(missed.len(), 1);
    assert!(
        serde_json::to_string(&missed[0].work)
            .unwrap()
            .contains(&"b".repeat(40))
    );
    fake.moved.store(true, SeqCst);
    assert_eq!(api.tool(s, &caller, true).await, Err(Failure::Invalid));
    assert_eq!(fake.posts.load(SeqCst), 0);
    fake.moved.store(false, SeqCst);
    // The response and the immediate reconciliation both fail. A second
    // invocation must inspect the PR again before even considering a POST.
    assert_eq!(api.tool(s, &caller, true).await, Err(Failure::Unavailable));
    assert_eq!(fake.posts.load(SeqCst), 1);
    for _ in 0..2 {
        assert_eq!(api.tool(s, &caller, true).await.unwrap()["applied"], true);
    }
    assert_eq!(fake.posts.load(SeqCst), 1);
    assert!(!fake.wrong_token.load(SeqCst));
    assert!(
        !serde_json::to_string(&s.connection_report().unwrap())
            .unwrap()
            .contains("-fixture")
    );
    body.as_object_mut().unwrap().remove("check_run");
    body["action"] = json!("labeled");
    assert_eq!(
        Event::parse(
            &report.connections[0].source,
            "label",
            &body,
            crate::now_ms()
        )
        .unwrap()
        .kind,
        "ignored"
    );
    fake.rate.store(true, SeqCst);
    let now = crate::now_ms();
    api.poll(s, "ci").await;
    let failed = s.store.github("ci").unwrap();
    assert!(failed.next_poll >= now + 120_000);
    assert_eq!(
        s.connection_report().unwrap().connections[0].health,
        "rateLimited"
    );
    // The saved provider deadline also applies to tool calls. Rotating
    // the grant explicitly resets it, but keeps the branch cursor.
    assert!(matches!(
        api.tool(s, &caller, false).await,
        Err(Failure::Rate(_))
    ));
    assert!(
        !s.store
            .checkpoint(&failed, "ready", now, now + 60_000)
            .unwrap()
    );
    s.authorize_github(
        "ci".into(),
        "main".into(),
        "read-fixture".into(),
        None,
        None,
    )
    .unwrap();
    assert_eq!(
        s.store.github("ci").unwrap().cursor.head,
        Some("b".repeat(40))
    );
    fake.rate.store(false, SeqCst);
    api.poll(s, "ci").await;
    assert_eq!(
        s.connection_report().unwrap().connections[0].health,
        "ready"
    );
    let report = s
        .configure_connection(ConfigureConnection::Revoke { name: "ci".into() })
        .unwrap();
    assert_eq!(report.connections[0].branch, None);
    assert_eq!(report.rules.len(), 1);
    assert_eq!(api.tool(s, &caller, false).await, Err(Failure::Scope));
    d.stop().await;
}
