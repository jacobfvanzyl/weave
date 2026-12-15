//! What `weave` prints with `--json` is the Host protocol's own types, so scripts read it as
//! the protocol defines it (WVE-108): each command's output parses as the type it claims.

#![allow(clippy::expect_used)]

mod support;

use std::process::Output;

use pretty_assertions::assert_eq;
use serde::de::DeserializeOwned;
use weave_host_protocol::host::HostStatus;
use weave_host_protocol::host::Service;

use crate::support::TestHost;
use crate::support::weave_command;

/// `output`'s stdout as `T`, once it exited with `status`.
fn parsed<T: DeserializeOwned>(output: &Output, status: i32) -> T {
    assert_eq!(
        output.status.code(),
        Some(status),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    serde_json::from_slice(&output.stdout)
        .unwrap_or_else(|error| panic!("{error}: {}", String::from_utf8_lossy(&output.stdout)))
}

#[test]
fn daemon_status_is_the_hosts_status() {
    let host = TestHost::start();
    let status: HostStatus = parsed(&host.weave(&["daemon", "status", "--json"]), 0);
    assert_eq!(status.service, Service::InProcess);
    assert_eq!(status.pid, std::process::id());
}

#[test]
fn daemon_status_prints_nothing_when_the_host_isnt_running() {
    let dir = tempfile::tempdir().expect("tempdir");
    let output = weave_command(
        dir.path(),
        &dir.path().join("host"),
        dir.path(),
        &["daemon", "status", "--json"],
    )
    .output()
    .expect("run weave");
    assert_eq!(output.status.code(), Some(3));
    assert!(output.stdout.is_empty());
    assert!(String::from_utf8_lossy(&output.stderr).contains("isn't running"));
}
