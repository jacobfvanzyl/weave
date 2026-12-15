//! `weave`'s exit statuses (`cli/src/exit.rs`): with no Host running, in a Host directory of
//! its own that nothing listens in, and for how a turn `weave host-run` waits on goes.

#![allow(clippy::expect_used)]

mod support;

use std::process::Output;
use std::thread;
use std::thread::JoinHandle;
use std::time::Duration;

use pretty_assertions::assert_eq;
use weave_host_client::HostEvent;
use weave_host_protocol::threads::Activity;
use weave_host_protocol::threads::WatchThreadsRequest;

use crate::support::TestHost;
use crate::support::weave_command;

fn without_host(args: &[&str]) -> std::process::Output {
    let dir = tempfile::tempdir().expect("tempdir");
    weave_command(dir.path(), &dir.path().join("host"), dir.path(), args)
        .output()
        .expect("run weave")
}

#[test]
fn status_exits_3_when_the_host_isnt_running() {
    let output = without_host(&["daemon", "status"]);
    assert_eq!(output.status.code(), Some(3));
    let stdout = String::from_utf8_lossy(&output.stdout);
    assert!(stdout.contains("isn't running"), "{stdout}");
}

#[test]
fn acting_on_a_thread_exits_3_when_the_host_isnt_running() {
    for args in [
        &["threads", "read", "s1"][..],
        &["threads", "prompt", "s1", "go"],
        &["threads", "steer", "s1", "go"],
        &["threads", "cancel", "s1"],
        &["threads", "close", "s1"],
    ] {
        let output = without_host(args);
        assert_eq!(output.status.code(), Some(3), "{args:?}");
        let stderr = String::from_utf8_lossy(&output.stderr);
        assert!(stderr.contains("isn't running"), "{args:?}: {stderr}");
    }
}

#[test]
fn listing_threads_with_no_host_finds_none_and_succeeds() {
    let output = without_host(&["threads", "list", "--json"]);
    assert_eq!(output.status.code(), Some(0));
    assert_eq!(String::from_utf8_lossy(&output.stdout).trim(), "[]");
}

#[test]
fn arguments_clap_refuses_exit_2() {
    let output = without_host(&["threads", "--no-such-flag"]);
    assert_eq!(output.status.code(), Some(2));
}

#[test]
fn a_run_exits_with_how_its_turn_went() {
    let host = TestHost::start();
    for (prompt, status) in [
        ("hello", 0),
        ("fail", 4),
        ("stop refusal", 6),
        ("stop max-tokens", 6),
    ] {
        let output = host.weave(&["host-run", "--agent", "fake", prompt]);
        assert_eq!(
            output.status.code(),
            Some(status),
            "{prompt}: {}",
            String::from_utf8_lossy(&output.stderr)
        );
    }
}

#[test]
fn a_run_whose_turn_is_cancelled_exits_5() {
    let host = TestHost::start();
    let (thread, running) = start_turn(&host);
    let cancelled = host.weave(&["threads", "cancel", &thread]);
    assert_eq!(cancelled.status.code(), Some(0));
    let output = running.join().expect("join");
    assert_eq!(
        output.status.code(),
        Some(5),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
}

#[test]
fn a_run_that_loses_the_host_exits_3() {
    let mut host = TestHost::start();
    let (_, running) = start_turn(&host);
    host.lose();
    let output = running.join().expect("join");
    assert_eq!(
        output.status.code(),
        Some(3),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
}

/// Subscribe before launching the real CLI. Polling with other CLI processes
/// could miss the running turn entirely on a busy build machine.
fn start_turn(host: &TestHost) -> (String, JoinHandle<Output>) {
    let (client, mut events) = host.client();
    let mut command = host.command(&["host-run", "--agent", "fake", "slow 400"]);
    host.block_on(async {
        let snapshot = client
            .send(WatchThreadsRequest::default())
            .await
            .expect("watch threads");
        assert!(snapshot.threads.is_empty());
        let running = thread::spawn(move || command.output().expect("run weave"));
        let id = tokio::time::timeout(Duration::from_secs(10), async {
            loop {
                if let HostEvent::ThreadUpdated(update) = events.recv().await.expect("watch open")
                    && update.thread.activity == Some(Activity::Running)
                {
                    return update.thread.info.session_id.to_string();
                }
            }
        })
        .await
        .expect("no turn started");
        (id, running)
    })
}
