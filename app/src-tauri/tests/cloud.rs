//! The local cloud rehearsal starts a fresh process for every step. Native
//! pairing records are shared between steps, with no access to real state.
#![allow(clippy::expect_used)]
use std::net::SocketAddr;
use std::path::PathBuf;

use weave_app::core::Core;
use weave_app::pairing::Profile;
use weave_host_protocol::hello::ClientInfo;

#[tokio::test]
#[ignore = "requires the local workerd fixture in app/scripts/cloud-check.ts"]
async fn trial_device() {
    let state = PathBuf::from(std::env::var_os("XDG_STATE_HOME").expect("isolated device state"));
    assert!(state.is_absolute() && state == std::env::current_dir().expect("temporary directory"));
    assert!(
        state
            .file_name()
            .is_some_and(|s| s.to_string_lossy().starts_with("weave-profile-"))
    );
    let cli = Core::new(
        ClientInfo {
            name: "weave-app-test".to_owned(),
            version: "0".to_owned(),
        },
        None,
    );
    let trial = cli.for_profile(Profile::Trial);
    let step = std::env::var("WEAVE_TEST_STEP").expect("step");
    let slot = if step.starts_with("primary") {
        &cli
    } else {
        &trial
    };
    let url = std::env::var("WEAVE_TEST_CLOUD_URL").expect("loopback URL");
    let address: SocketAddr = url
        .strip_prefix("ws://")
        .expect("local")
        .parse()
        .expect("socket");
    assert!(address.ip().is_loopback());
    match step.as_str() {
        "primary-pair" | "trial-pair" => {
            let code = std::env::var("WEAVE_TEST_CLOUD_CODE").expect("one-use code");
            assert_eq!(slot.pairing().expect("empty profile"), None);
            let opened = slot
                .pair(&url, &code, "Test device", Box::new(|_| true))
                .await
                .expect("pair");
            let record = slot.pairing().expect("read").expect("saved device");
            assert_eq!(record.dispatcher_id, opened.hello.id);
            assert_eq!(record.device_id, opened.hello.device.expect("identity").id);
            println!("paired-device {}", record.device_id);
        }
        "primary-reconnect" | "trial-reconnect" | "trial-revoked" => {
            let record = slot.pairing().expect("read").expect("saved device");
            assert_eq!(record.url, url);
            let result = slot.open_dispatcher(Box::new(|_| true)).await;
            if step == "trial-revoked" {
                assert_eq!(result.expect_err("revoked").kind, "unpaired");
                slot.forget().expect("forget");
                assert_eq!(slot.pairing().expect("read"), None);
            } else {
                let again = result.expect("fresh proof");
                assert_eq!(again.hello.id, record.dispatcher_id);
                assert_eq!(again.hello.device.expect("identity").id, record.device_id);
            }
        }
        _ => panic!("unknown step"),
    }
}
