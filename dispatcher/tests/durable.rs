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

use weave_acp_core::schema::ContentBlock;
use weave_acp_core::schema::SessionUpdate;
use weave_host_client::HostEvent;
use weave_host_client::carry;
use weave_host_client::carry::Reached;
use weave_host_client::carry::Via;
use weave_host_protocol::dispatcher::CreateDurableThreadRequest;
use weave_host_protocol::dispatcher::DURABLE_PLACEMENT;
use weave_host_protocol::dispatcher::ResolveThreadRequest;
use weave_host_protocol::dispatcher::ThreadPlacementsRequest;
use weave_host_protocol::errors;
use weave_host_protocol::events::ThreadEvent;
use weave_host_protocol::hello::ClientCapabilities;
use weave_host_protocol::host::StatusRequest;
use weave_host_protocol::pending::AnswerPendingRequest;
use weave_host_protocol::queue::AddQueuedRequest;
use weave_host_protocol::threads::AttachThreadRequest;
use weave_host_protocol::threads::CloseThreadRequest;
use weave_host_protocol::threads::CloseWhen;
use weave_host_protocol::threads::DetachThreadRequest;
use weave_host_protocol::threads::GetThreadRequest;
use weave_host_protocol::threads::JournalPosition;
use weave_host_protocol::threads::RUNTIME_V1;
use weave_host_protocol::threads::ThreadId;
use weave_host_protocol::threads::TurnState;
use weave_host_protocol::turns::CancelTurnRequest;
use weave_host_protocol::turns::StartTurnRequest;

use common::World;
use common::host_until;
use common::start;

const WAIT: Duration = Duration::from_secs(30);

struct Worker {
    thread_id: Option<ThreadId>,
    child: Child,
    lines: Lines<BufReader<ChildStdout>>,
}

impl Worker {
    async fn new(dir: &Path, host: &str, clients: bool) -> Self {
        Self::launch(dir, host, (!clients).then_some("--operations-only")).await
    }

    async fn launch(dir: &Path, host: &str, option: Option<&str>) -> Self {
        let mut child = Command::new("node")
            .arg(concat!(
                env!("CARGO_MANIFEST_DIR"),
                "/../durable/worker/local.mjs"
            ))
            .arg(dir.join("dispatcher"))
            .arg(host)
            .args(option)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .kill_on_drop(true)
            .spawn()
            .expect("Node");
        let mut lines = BufReader::new(child.stdout.take().expect("stdout")).lines();
        let ready = Self::next(&mut lines).await;
        let thread_id = serde_json::from_value(ready["threadId"].clone()).expect("Thread ID");
        Self {
            child,
            lines,
            thread_id,
        }
    }

    async fn next(lines: &mut Lines<BufReader<ChildStdout>>) -> Value {
        let line = timeout(WAIT, lines.next_line())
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
        Self::next(&mut self.lines).await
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
    let mut worker = Worker::new(dir.path(), &id, false).await;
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

async fn reach(dir: &Path, id: &ThreadId) -> Reached {
    let api = common::ask(dir).await;
    let request = |host_id| ResolveThreadRequest {
        thread_id: id.clone(),
        host_id,
    };
    let authority = api.send(request(None)).await.expect("resolve");
    assert_eq!(authority.host_id, "runtime:durable");
    assert!(api.send(request(Some("wrong".into()))).await.is_err());
    carry::reach(
        &Via::Socket(common::dispatcher_config(dir).paths.socket()),
        common::info("weave-test"),
        ClientCapabilities::default(),
        &authority.host_id,
        WAIT,
    )
    .await
    .expect("hosts/open and host/hello")
}

#[tokio::test]
#[ignore = "needs npm ci --prefix durable --ignore-scripts and Node"]
async fn host_client_reattaches_to_an_approval_and_replays_only_unseen_events() {
    let dir = tempfile::tempdir().expect("isolated Dispatcher");
    let host = World::new().await;
    let id = host.host_id().await;
    let mut worker = Worker::new(dir.path(), &id, true).await;
    let thread = worker.thread_id.clone().expect("legacy Thread");
    host.configure(&format!(
        r#"
[host.operations.build]
program = "/bin/sh"
args = ["-c", "echo built >> count && printf passed"]
cwd = "{}"
"#,
        host.dir.path().display()
    ));
    let (dispatcher, serving) = start(dir.path());
    host.join(&dispatcher, dir.path(), "studio").await;
    host_until(&dispatcher, &id, |h| h.connected).await;
    let attach = |after| AttachThreadRequest {
        thread_id: thread.clone(),
        after,
        agent_id: None,
        cwd: None,
        trace: false,
        observe: false,
    };
    let Reached {
        connection,
        mut events,
        ..
    } = reach(dir.path(), &thread).await;
    assert!(connection.hello().features.iter().any(|f| f == RUNTIME_V1));
    let status = connection
        .send(StatusRequest {})
        .await
        .expect("host/status");
    assert_eq!(status.threads[0].info.session_id, thread);
    let opened = connection.send(attach(None)).await.expect("attach");
    assert!(opened.state.blank);
    let prompt = |text: &str| StartTurnRequest {
        thread_id: thread.clone(),
        prompt: vec![ContentBlock::from(text.to_owned())],
        key: Some("first".into()),
    };
    let turn = connection.send(prompt("build check")).await.expect("start");
    let pending = timeout(WAIT, async {
        loop {
            if let HostEvent::PendingAdded(added) = events.recv().await.expect("still connected") {
                break added.pending;
            }
        }
    })
    .await
    .expect("human approval");
    let queued = connection
        .send(AddQueuedRequest {
            thread_id: thread.clone(),
            prompt: vec![ContentBlock::from("follow-up".to_owned())],
            key: Some("queued".into()),
            caller: None,
            origin: None,
        })
        .await
        .expect("queue/add");
    assert!(!queued.started);
    connection
        .send(DetachThreadRequest {
            thread_id: thread.clone(),
            close: CloseWhen::IfUnused,
        })
        .await
        .expect("detach view");
    connection.shutdown().await;
    dispatcher.stop().await;
    serving.abort();
    let _ = serving.await;
    // Replace workerd as well. Only the object's SQLite directory survives.
    assert_eq!(worker.ask(json!({"type":"restart"})).await, true);

    let (dispatcher, serving) = start(dir.path());
    host_until(&dispatcher, &id, |h| h.connected).await;
    let Reached {
        connection,
        mut events,
        ..
    } = reach(dir.path(), &thread).await;
    let position = JournalPosition {
        journal: opened.state.journal.id,
        seq: turn.seq,
    };
    let rejoined = connection
        .send(attach(Some(position)))
        .await
        .expect("rejoin");
    assert!(!rejoined.replay.reset);
    assert_eq!(rejoined.replay.from, turn.seq + 1);
    assert_eq!(rejoined.state.pending, std::slice::from_ref(&pending));
    assert_eq!(rejoined.state.queue[0].id, queued.queued_id);
    assert_eq!(
        connection
            .send(prompt("build check"))
            .await
            .expect("deduplicated"),
        turn
    );
    let reused = connection
        .send(prompt("other"))
        .await
        .expect_err("key reused");
    assert!(errors::is(&reused, errors::KEY_REUSED));
    let answer: AnswerPendingRequest = serde_json::from_value(json!({
        "threadId": thread,
        "pendingId": pending.id,
        "elicitation": {"action": "accept", "content": {"answer": "yes"}}
    }))
    .expect("answer");
    connection
        .send(answer.clone())
        .await
        .expect("pending/answer");
    let already = connection.send(answer).await.expect_err("one answer");
    assert!(errors::is(&already, errors::ALREADY_RESOLVED));
    timeout(WAIT, async {
        let mut seq = turn.seq;
        let mut ended = 0;
        let mut resolved = false;
        let mut received = false;
        while ended < 2 {
            match events.recv().await.expect("connected") {
                HostEvent::Event(event) => {
                    seq += 1;
                    assert_eq!(event.seq, seq);
                    match event.event {
                        ThreadEvent::Update { notification } => {
                            if let SessionUpdate::AgentMessageChunk(chunk) = notification.update
                                && let ContentBlock::Text(text) = chunk.content
                            {
                                received |= text.text == "Received yes";
                            }
                        }
                        ThreadEvent::TurnEnded { .. } => ended += 1,
                        _ => {}
                    }
                }
                HostEvent::PendingResolved(notification) => {
                    resolved = notification.pending_id == pending.id
                }
                _ => {}
            }
        }
        assert!(received && resolved);
    })
    .await
    .expect("live events after replay");
    let sleep = connection
        .send(StartTurnRequest {
            thread_id: thread.clone(),
            prompt: vec![ContentBlock::from("sleep 2099-01-01T00:00:00Z".to_owned())],
            key: None,
        })
        .await
        .expect("park a turn");
    connection
        .send(CancelTurnRequest {
            thread_id: thread.clone(),
        })
        .await
        .expect("cancel");
    let last = connection
        .send(GetThreadRequest {
            thread_id: thread.clone(),
            turn_id: sleep.turn_id,
        })
        .await
        .expect("get");
    assert_eq!(
        last.latest_turn.expect("latest").state,
        TurnState::Cancelled
    );
    assert_eq!(
        std::fs::read_to_string(host.dir.path().join("count")).expect("effect"),
        "built\n"
    );
    connection.shutdown().await;
    worker.stop().await;
    // Losing the object never hands its Thread to the compute Host. That
    // Host still serves regular clients while the object is unreachable.
    let api = common::ask(dir.path()).await;
    assert!(
        api.send(ResolveThreadRequest {
            thread_id: thread,
            host_id: None
        })
        .await
        .is_err()
    );
    let local = carry::reach(
        &Via::Socket(common::dispatcher_config(dir.path()).paths.socket()),
        common::info("weave-test"),
        ClientCapabilities::default(),
        &id,
        WAIT,
    )
    .await
    .expect("compute Host still reachable");
    assert_eq!(local.host.host_id, id);
    local.connection.shutdown().await;
    dispatcher.stop().await;
    serving.abort();
}

#[tokio::test]
#[ignore = "needs npm ci --prefix durable --ignore-scripts and Node"]
async fn durable_placements_are_independent_and_retryable_across_restart() {
    let dir = tempfile::tempdir().expect("isolated Dispatcher");
    let host = World::new().await;
    let id = host.host_id().await;
    let mut worker = Worker::launch(dir.path(), &id, Some("--placements")).await;
    let (dispatcher, serving) = start(dir.path());
    host.join(&dispatcher, dir.path(), "studio").await;
    host_until(&dispatcher, &id, |h| h.connected).await;
    let api = common::ask(dir.path()).await;
    let other = common::ask(dir.path()).await;
    assert!(api.hello().features.iter().any(|s| s == DURABLE_PLACEMENT));
    let before = api
        .send(ThreadPlacementsRequest {})
        .await
        .expect("destinations");
    assert_eq!(before.destinations[0].compute_host_id, id);
    assert_eq!(before.destinations[0].available, 8);
    assert!(before.threads.is_empty());
    let create = |name: &str| CreateDurableThreadRequest {
        compute_host_id: id.clone(),
        key: name.into(),
        name: name.into(),
    };
    let (a, b) = tokio::join!(api.send(create("first")), other.send(create("first")));
    let first = a.expect("create").authority;
    assert_eq!(first, b.expect("retry").authority);
    assert!(
        api.send(CreateDurableThreadRequest {
            name: "wrong".into(),
            ..create("first")
        })
        .await
        .is_err()
    );
    assert!(
        api.send(CreateDurableThreadRequest {
            compute_host_id: "ungranted".into(),
            ..create("second")
        })
        .await
        .is_err()
    );
    let second = api.send(create("second")).await.expect("second").authority;
    assert_ne!(first.host_id, second.host_id);
    let open = async |route: &str| {
        carry::reach(
            &Via::Socket(common::dispatcher_config(dir.path()).paths.socket()),
            common::info("weave-test"),
            ClientCapabilities::default(),
            route,
            WAIT,
        )
        .await
        .expect("reach placement")
        .connection
    };
    let client = open(&first.host_id).await;
    assert_eq!(client.hello().host.id, first.host_id);
    let prompt = |thread_id| StartTurnRequest {
        thread_id,
        prompt: vec![ContentBlock::from("hello".to_owned())],
        key: Some("key".into()),
    };
    assert!(client.send(prompt(second.thread_id.clone())).await.is_err());
    let turn = client
        .send(prompt(first.thread_id.clone()))
        .await
        .expect("prompt");
    client.shutdown().await;
    dispatcher.stop().await;
    serving.abort();
    let _ = serving.await;
    assert_eq!(worker.ask(json!({"type":"restart"})).await, true);
    let (dispatcher, serving) = start(dir.path());
    let api = common::ask(dir.path()).await;
    let after = api
        .send(ThreadPlacementsRequest {})
        .await
        .expect("inventory");
    assert_eq!(after.threads.len(), 2);
    assert_eq!(after.destinations[0].available, 6);
    assert_eq!(
        api.send(create("first"))
            .await
            .expect("recover key")
            .authority,
        first
    );
    let client = open(&first.host_id).await;
    assert_eq!(
        client
            .send(prompt(first.thread_id.clone()))
            .await
            .expect("same turn")
            .turn_id,
        turn.turn_id
    );
    let blank = open(&second.host_id).await;
    assert!(
        blank
            .send(GetThreadRequest {
                thread_id: second.thread_id.clone(),
                turn_id: None
            })
            .await
            .expect("second")
            .latest_turn
            .is_none()
    );
    client
        .send(CloseThreadRequest {
            thread_id: first.thread_id.clone(),
        })
        .await
        .expect("close");
    timeout(WAIT, async {
        loop {
            let found = api
                .send(ThreadPlacementsRequest {})
                .await
                .expect("inventory");
            if found.threads.len() == 1 {
                assert_eq!(found.threads[0].authority, second);
                assert_eq!(found.destinations[0].available, 6);
                break;
            }
            sleep(Duration::from_millis(50)).await;
        }
    })
    .await
    .expect("close retires the grant");
    assert!(api.send(create("first")).await.is_err());
    assert!(
        api.send(ResolveThreadRequest {
            thread_id: first.thread_id,
            host_id: Some(first.host_id),
        })
        .await
        .is_err()
    );
    client.shutdown().await;
    blank.shutdown().await;
    dispatcher.stop().await;
    serving.abort();
    worker.stop().await;
}
