//! A local workerd, the Dispatcher and a joined Host, with no live credentials.
#![allow(clippy::expect_used)]
mod common;

use std::path::Path;
use std::process::Stdio;
use std::time::Duration;

use serde_json::Value;
use serde_json::json;
use tokio::io::AsyncBufReadExt as _;
use tokio::io::AsyncWriteExt as _;
use tokio::io::BufReader;
use tokio::io::Lines;
use tokio::process::Child;
use tokio::process::ChildStdout;
use tokio::process::Command;
use tokio::time::sleep;
use tokio::time::timeout;

use common::World;
use common::host_until;
use common::start;

const WAIT: Duration = Duration::from_secs(30);

struct Worker {
    child: Child,
    lines: Lines<BufReader<ChildStdout>>,
}

impl Worker {
    async fn new(dir: &Path, host: &str) -> Self {
        let mut child = Command::new("node")
            .arg(concat!(
                env!("CARGO_MANIFEST_DIR"),
                "/../durable/worker/local.mjs"
            ))
            .arg(dir.join("dispatcher"))
            .arg(host)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .kill_on_drop(true)
            .spawn()
            .expect("Node");
        let lines = BufReader::new(child.stdout.take().expect("stdout")).lines();
        let mut worker = Self { child, lines };
        let ready = worker.next().await;
        assert!(
            ready["threadId"]
                .as_str()
                .expect("Thread ID")
                .starts_with("wt-")
        );
        worker
    }

    async fn next(&mut self) -> Value {
        let line = timeout(WAIT, self.lines.next_line())
            .await
            .expect("Worker replied")
            .expect("stdout")
            .expect("Worker running");
        serde_json::from_str(&line).expect("JSON reply")
    }

    async fn ask(&mut self, request: Value) -> Value {
        self.child
            .stdin
            .as_mut()
            .expect("stdin")
            .write_all(format!("{request}\n").as_bytes())
            .await
            .expect("private RPC");
        self.next().await
    }

    async fn until(&mut self, request: Value, ready: impl Fn(&Value) -> bool) -> Value {
        timeout(WAIT, async {
            loop {
                let response = self.ask(request.clone()).await;
                if ready(&response) {
                    return response;
                }
                sleep(Duration::from_millis(50)).await;
            }
        })
        .await
        .expect("Thread progressed")
    }

    async fn stop(mut self) {
        drop(self.child.stdin.take());
        assert!(
            timeout(WAIT, self.child.wait())
                .await
                .expect("stopped")
                .expect("status")
                .success()
        );
    }
}

#[tokio::test]
#[ignore = "needs npm ci --prefix durable --ignore-scripts and Node"]
async fn durable_operation_survives_a_lost_reply_and_dispatcher_restart() {
    let dir = tempfile::tempdir().expect("isolated Dispatcher");
    let host = World::new().await;
    let id = host.host_id().await;
    let mut worker = Worker::new(dir.path(), &id).await;
    let count = host.dir.path().join("count");
    host.configure(&format!(
        r#"
[host.operations.build]
program = "/bin/sh"
args = ["-c", "echo built >> count && printf done"]
cwd = "{}"
"#,
        host.dir.path().display()
    ));
    let (dispatcher, serving) = start(dir.path());
    host.join(&dispatcher, dir.path(), "studio").await;
    host_until(&dispatcher, &id, |h| h.connected).await;
    worker
        .until(json!({"type":"waiting"}), |waiting| waiting == true)
        .await;

    // Drop the Host's first reply. Wait for the real effect before taking the
    // Dispatcher down so a retry with any other key would duplicate it.
    host.relay.deafen();
    let submit = json!({"type":"submit","id":"turn-1","content":"build check"});
    let first = worker.ask(submit.clone()).await;
    timeout(WAIT, async {
        while !count.exists() {
            sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("the joined Host ran the operation");
    host.relay.cut();
    dispatcher.stop().await;
    serving.abort();
    let _ = serving.await;
    let pending = worker.ask(json!({"type":"read"})).await;
    assert_eq!(pending["pending"][0]["args"]["key"], "check");
    assert_eq!(worker.ask(submit).await, first);
    worker
        .ask(json!({"type":"submit","id":"turn-2","content":"follow-up"}))
        .await;

    let (dispatcher, serving) = start(dir.path());
    host.relay.resume();
    host_until(&dispatcher, &id, |h| h.connected).await;
    let after = pending["entries"]
        .as_array()
        .expect("entries")
        .last()
        .expect("cursor")["id"]
        .clone();
    let view = worker
        .until(json!({"type":"read","after":after}), |v| {
            v["pending"][0]["name"] == "weave_ask"
        })
        .await;
    let ask = &view["pending"][0];
    assert_eq!(ask["args"]["question"], "done. Approve release?");
    assert_eq!(
        worker
            .ask(json!({"type":"answer","task":ask["task"],"content":"yes"}))
            .await,
        "delivered"
    );
    let done = worker.ask(json!({"type":"read"})).await;
    assert_eq!(done["pending"], json!([]));
    let messages: Vec<_> = done["entries"]
        .as_array()
        .expect("entries")
        .iter()
        .filter_map(|entry| entry["model"][0]["content"][0]["text"].as_str())
        .collect();
    assert!(messages.ends_with(&["Received yes", "Echo follow-up"]));

    // Cancelling a parked call while the Host is unavailable must prevent a
    // future start. A fresh operation afterwards proves collection resumed.
    host.relay.cut();
    host_until(&dispatcher, &id, |h| !h.connected).await;
    worker
        .ask(json!({"type":"submit","id":"turn-3","content":"build cancelled"}))
        .await;
    worker.ask(json!({"type":"cancel"})).await;
    host.relay.resume();
    host_until(&dispatcher, &id, |h| h.connected).await;
    worker
        .ask(json!({"type":"submit","id":"turn-4","content":"build check"}))
        .await;
    worker
        .until(json!({"type":"read"}), |v| {
            v["pending"][0]["name"] == "weave_ask"
        })
        .await;
    assert_eq!(std::fs::read_to_string(count).expect("effect"), "built\n");
    dispatcher.stop().await;
    serving.abort();
    worker.stop().await;
}
