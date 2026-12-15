//! `weave`'s exit statuses (`cli/src/exit.rs`): with no Host running, in a Host directory of
//! its own that nothing listens in.

#![allow(clippy::expect_used)]

mod support;

use pretty_assertions::assert_eq;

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
