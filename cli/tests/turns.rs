//! Waiting for a turn from a script, with what WVE-108 borrowed from A2A: a turn goes by its
//! prompt's id, `threads prompt --wait` waits for it, waiting stops when it waits on a person
//! (7) or at `--timeout` (8) with the turn going on, and `--key` makes a retry safe.

#![allow(clippy::expect_used)]

mod support;

use std::process::Output;

use pretty_assertions::assert_eq;
use tokio::sync::mpsc::UnboundedReceiver;
use weave_acp_core::schema::ContentBlock;
use weave_host_client::HostConnection;
use weave_host_client::HostEvent;
use weave_host_protocol::events::ThreadEvent;
use weave_host_protocol::events::ThreadEventNotification;
use weave_host_protocol::queue::AddQueuedResponse;
use weave_host_protocol::threads::CreateThreadRequest;
use weave_host_protocol::threads::GetThreadResponse;
use weave_host_protocol::threads::RunResponse;
use weave_host_protocol::threads::ThreadId;
use weave_host_protocol::threads::ThreadListing;
use weave_host_protocol::threads::TurnState;
use weave_host_protocol::turns::CancelTurnRequest;
use weave_host_protocol::turns::StartTurnRequest;

use crate::support::TestHost;

fn stderr(output: &Output) -> String {
    String::from_utf8_lossy(&output.stderr).into_owned()
}

fn stdout(output: &Output) -> String {
    String::from_utf8_lossy(&output.stdout).into_owned()
}

fn status(output: &Output) -> Option<i32> {
    output.status.code()
}

/// `output`'s JSON lines, as journal events.
fn events(output: &Output) -> Vec<ThreadEventNotification> {
    stdout(output)
        .lines()
        .map(|line| serde_json::from_str(line).expect("a thread/event"))
        .collect()
}

/// The id of the turn whose start `events` begin with.
fn started_turn(events: &[ThreadEventNotification]) -> Option<String> {
    match events.first().map(|event| &event.event) {
        Some(ThreadEvent::TurnStarted { turn_id, .. }) => turn_id.clone(),
        _ => None,
    }
}

/// A headless thread, open and idle after one turn.
fn idle_thread(host: &TestHost) -> String {
    let output = host.weave(&["host-run", "--agent", "fake", "--detach", "--json", "hello"]);
    let run: RunResponse = serde_json::from_slice(&output.stdout).expect("thread/run's answer");
    let id = run.thread_id.to_string();
    let turn = run.turn_id.expect("the turn's id");
    let waited = host.weave(&["threads", "follow", &id, "--turn", &turn]);
    assert_eq!(status(&waited), Some(0), "{}", stderr(&waited));
    id
}

/// A thread whose policy asks the person, held open by a client that never answers, and idle
/// after a first turn.
fn asking_thread(host: &TestHost) -> (HostConnection, UnboundedReceiver<HostEvent>, ThreadId) {
    let (client, mut events) = host.client();
    let thread_id = host.block_on(async {
        let thread_id = client
            .send(CreateThreadRequest {
                agent_id: "fake".to_owned(),
                cwd: host.work(),
                additional_directories: Vec::new(),
                mode: None,
                policy: None,
                trace: false,
                labels: Vec::new(),
            })
            .await
            .expect("thread/create")
            .thread_id;
        client
            .send(StartTurnRequest {
                thread_id: thread_id.clone(),
                prompt: vec![ContentBlock::from("hello".to_owned())],
                key: None,
            })
            .await
            .expect("turn/start");
        loop {
            match events.recv().await.expect("an event") {
                HostEvent::Event(event) if matches!(event.event, ThreadEvent::TurnEnded { .. }) => {
                    break;
                }
                _ => {}
            }
        }
        thread_id
    });
    (client, events, thread_id)
}

fn read(host: &TestHost, id: &str, turn: &str) -> GetThreadResponse {
    let output = host.weave(&["threads", "read", id, "--turn", turn, "--json"]);
    assert_eq!(status(&output), Some(0), "{}", stderr(&output));
    serde_json::from_slice(&output.stdout).expect("threads/get")
}

#[test]
fn a_prompts_id_is_its_turns_which_follow_waits_for_or_prints_once_ended() {
    let host = TestHost::start();
    let id = idle_thread(&host);
    let queued = host.weave(&["threads", "prompt", &id, "--json", "hello again"]);
    let queued: AddQueuedResponse =
        serde_json::from_slice(&queued.stdout).expect("queue/add's answer");
    let turn = queued.queued_id;
    for _ in 0..2 {
        let followed = host.weave(&["threads", "follow", &id, "--turn", &turn, "--json"]);
        assert_eq!(status(&followed), Some(0), "{}", stderr(&followed));
        let events = events(&followed);
        assert_eq!(started_turn(&events).as_ref(), Some(&turn));
        assert!(matches!(
            events.last().map(|event| &event.event),
            Some(ThreadEvent::TurnEnded { .. })
        ));
    }
    let got = read(&host, &id, &turn);
    let latest = got.latest_turn.expect("the turn");
    assert_eq!(latest.state, TurnState::Ended);
    assert_eq!(latest.message.as_deref(), Some("You said: hello again"));

    let unknown = host.weave(&["threads", "read", &id, "--turn", "q-none"]);
    assert_eq!(status(&unknown), Some(1));
    assert!(
        stderr(&unknown).contains("has no turn q-none"),
        "{}",
        stderr(&unknown)
    );
}

#[test]
fn otherwise_wait_keeps_the_question_alive_after_the_command_exits() {
    let host = TestHost::start();
    let output = host.weave(&[
        "host-run",
        "--agent",
        "fake",
        "--otherwise",
        "wait",
        "--timeout",
        "5s",
        "ask",
    ]);
    assert_eq!(status(&output), Some(7), "{}", stderr(&output));
    let waiting = host.weave(&["threads", "list", "--activity", "waiting", "--json"]);
    let listed: Vec<ThreadListing> = serde_json::from_slice(&waiting.stdout).expect("waiting");
    assert_eq!(listed.len(), 1);
    let id = listed[0].info.session_id.to_string();
    let resumed = host.weave(&[
        "host-run",
        "--agent",
        "fake",
        "--resume",
        &id,
        "--otherwise",
        "wait",
        "again",
    ]);
    assert_eq!(status(&resumed), Some(2));
    let cancelled = host.weave(&["threads", "cancel", &id]);
    assert!(cancelled.status.success(), "{}", stderr(&cancelled));
    let detached = host.weave(&[
        "host-run",
        "--agent",
        "fake",
        "--detach",
        "--json",
        "--otherwise",
        "wait",
        "ask",
    ]);
    let run: RunResponse = serde_json::from_slice(&detached.stdout).expect("thread/run");
    assert_eq!(
        run.policy.expect("policy").otherwise,
        weave_host_protocol::policy::Unapproved::Wait
    );
    let id = run.thread_id.to_string();
    let follow = host.weave(&[
        "threads",
        "follow",
        &id,
        "--turn",
        &run.turn_id.expect("turn"),
        "--timeout",
        "5s",
    ]);
    assert_eq!(status(&follow), Some(7), "{}", stderr(&follow));
    assert!(host.weave(&["threads", "cancel", &id]).status.success());
}

#[test]
fn prompting_and_waiting_prints_the_reply_and_exits_as_the_turn_went() {
    let host = TestHost::start();
    let id = idle_thread(&host);
    let answered = host.weave(&["threads", "prompt", &id, "--wait", "hello again"]);
    assert_eq!(status(&answered), Some(0), "{}", stderr(&answered));
    assert_eq!(stdout(&answered).trim(), "You said: hello again");
    let refused = host.weave(&["threads", "prompt", &id, "--wait", "stop refusal"]);
    assert_eq!(status(&refused), Some(6), "{}", stderr(&refused));
}

#[test]
fn a_turn_waiting_on_a_person_stops_the_wait_with_7_and_goes_on() {
    let host = TestHost::start();
    let (client, _events, thread_id) = asking_thread(&host);
    let id = thread_id.to_string();
    let waited = host.weave(&[
        "threads",
        "prompt",
        &id,
        "--wait",
        "--json",
        "write notes.txt hi",
    ]);
    assert_eq!(status(&waited), Some(7), "{}", stderr(&waited));
    assert!(
        stderr(&waited).contains("waiting on a person"),
        "{}",
        stderr(&waited)
    );
    let turn = started_turn(&events(&waited)).expect("the turn's id");
    assert_eq!(
        read(&host, &id, &turn)
            .latest_turn
            .map(|latest| latest.state),
        Some(TurnState::Waiting)
    );

    // Following it again stops at once, unless asked to wait on.
    let followed = host.weave(&["threads", "follow", &id, "--turn", &turn]);
    assert_eq!(status(&followed), Some(7), "{}", stderr(&followed));
    let waited_on = host.weave(&[
        "threads",
        "follow",
        &id,
        "--turn",
        &turn,
        "--keep-waiting",
        "--timeout",
        "300ms",
    ]);
    assert_eq!(status(&waited_on), Some(8), "{}", stderr(&waited_on));

    host.block_on(async {
        client
            .send(CancelTurnRequest {
                thread_id: thread_id.clone(),
            })
            .await
            .expect("turn/cancel");
    });
    let cancelled = host.weave(&["threads", "follow", &id, "--turn", &turn]);
    assert_eq!(status(&cancelled), Some(5), "{}", stderr(&cancelled));
}

#[test]
fn a_timeout_stops_waiting_with_8_and_the_turn_goes_on() {
    let host = TestHost::start();
    let id = idle_thread(&host);
    let waited = host.weave(&[
        "threads",
        "prompt",
        &id,
        "--wait",
        "--json",
        "--timeout",
        "200ms",
        "slow 5",
    ]);
    assert_eq!(status(&waited), Some(8), "{}", stderr(&waited));
    let turn = started_turn(&events(&waited)).expect("the turn's id");
    assert!(
        stderr(&waited).contains(&format!("--turn {turn}")),
        "{}",
        stderr(&waited)
    );
    let followed = host.weave(&["threads", "follow", &id, "--turn", &turn]);
    assert_eq!(status(&followed), Some(0), "{}", stderr(&followed));
    assert!(
        stdout(&followed).contains("Chunk 5 of 5."),
        "{}",
        stdout(&followed)
    );

    // A run that stops waiting leaves its thread open, its turn running.
    let ran = host.weave(&[
        "host-run",
        "--agent",
        "fake",
        "--timeout",
        "200ms",
        "slow 5",
    ]);
    assert_eq!(status(&ran), Some(8), "{}", stderr(&ran));
    let listed = host.weave(&["threads", "list", "--activity", "running", "--json"]);
    let listed: Vec<ThreadListing> = serde_json::from_slice(&listed.stdout).expect("threads");
    assert_eq!(listed.len(), 1, "{listed:?}");
}

#[test]
fn a_key_makes_prompting_or_running_again_safe() {
    let host = TestHost::start();
    let id = idle_thread(&host);
    let prompt = |extra: &[&str]| {
        let mut args = vec!["threads", "prompt", &id, "--key", "k-1"];
        args.extend_from_slice(extra);
        args.push("hello again");
        host.weave(&args)
    };
    let first: AddQueuedResponse =
        serde_json::from_slice(&prompt(&["--json"]).stdout).expect("queue/add's answer");
    let again: AddQueuedResponse =
        serde_json::from_slice(&prompt(&["--json"]).stdout).expect("queue/add's answer");
    assert_eq!(again, first);
    // Waiting for it with the same key follows the turn the first prompt started.
    let waited = prompt(&["--wait", "--json"]);
    assert_eq!(status(&waited), Some(0), "{}", stderr(&waited));
    assert_eq!(started_turn(&events(&waited)), Some(first.queued_id));

    // Run again with its key once its thread has closed, it says how the turn went.
    let run = |prompt: &str| host.weave(&["host-run", "--agent", "fake", "--key", "r-1", prompt]);
    let ran = run("hello");
    assert_eq!(status(&ran), Some(0), "{}", stderr(&ran));
    let rerun = run("hello");
    assert_eq!(status(&rerun), Some(0), "{}", stderr(&rerun));
    assert_eq!(stdout(&rerun).trim(), stdout(&ran).trim());
    let refused = run("stop refusal");
    assert_eq!(status(&refused), Some(1), "another prompt under the key");

    let detached = host.weave(&["host-run", "--agent", "fake", "--detach", "--json", "hello"]);
    let detached: RunResponse = serde_json::from_slice(&detached.stdout).expect("thread/run");
    assert!(detached.turn_id.is_some());
}

#[test]
fn a_run_says_what_its_policy_rejected_and_how_to_approve_it() {
    let host = TestHost::start();
    let target = host.work().join("out.txt");
    let prompt = format!("write {} hello", target.display());
    let output = host.weave(&["host-run", "--agent", "fake", &prompt]);
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(!target.exists(), "rejected");
    assert!(
        stderr.contains("weave: This thread's policy rejected “Write ")
            && stderr.contains("`weave host-run --approve edit`"),
        "{stderr}"
    );
    let output = host.weave(&["host-run", "--agent", "fake", "--approve", "edit", &prompt]);
    assert_eq!(output.status.code(), Some(0));
    assert!(target.exists(), "approved");
}
