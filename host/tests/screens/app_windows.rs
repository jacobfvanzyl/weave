//! A Session owns an App window even when no device is watching. The synthetic
//! helper records assignments separately from capture and input.

use super::*;
use pretty_assertions::assert_eq;
use weave_host_protocol::screens::APP_WINDOWS_FEATURE;
use weave_host_protocol::screens::KeepBlocker;
use weave_host_protocol::screens::KeepWindowRequest;
use weave_host_protocol::screens::Window;
use weave_host_protocol::sessions::EndSessionRequest;
use weave_host_protocol::sessions::GetSessionRequest;
use weave_host_protocol::sessions::ListSessionsRequest;
use weave_host_protocol::sessions::SetSessionRequest;
use weave_host_protocol::worktrees::ReleaseWorktreeRequest;

const FIRST: &str = "0123456789abcdef0123456789abcdef";
const SECOND: &str = "dddddddddddddddddddddddddddddddd";

fn request(directory: &Path, window: u32, binding: &str) -> KeepWindowRequest {
    KeepWindowRequest {
        directory: directory.to_owned(),
        window,
        pid: 4001,
        binding: binding.to_owned(),
    }
}

fn attachment(keep: &KeepWindowRequest) -> AttachScreenRequest {
    AttachScreenRequest {
        window: keep.window,
        pid: Some(keep.pid),
        binding: Some(keep.binding.clone()),
    }
}

fn block(keep: &KeepWindowRequest) -> Value {
    json!({"id":"chosen","type":"weave.app","props":{
        "window":keep.window,"pid":keep.pid,"binding":keep.binding,
        "app":"Fake","title":"Notes","bundleId":"com.example.fake"
    }})
}

fn layout(keep: &KeepWindowRequest) -> Value {
    let mut root = block(keep);
    root["kind"] = json!("block");
    json!({"version":2, "tabs":[{"id":"one","root":root}]})
}

fn save(keep: &KeepWindowRequest, layout: Value) -> SetSessionRequest {
    SetSessionRequest {
        directory: keep.directory.clone(),
        layout,
        if_revision: None,
    }
}

async fn list(client: &HostConnection) -> Vec<Window> {
    client
        .send(ListScreensRequest {})
        .await
        .expect("screens/list")
        .windows
}

async fn keep(client: &HostConnection, request: &KeepWindowRequest) {
    list(client).await;
    client
        .send(save(request, layout(request)))
        .await
        .expect("saved App Block");
    assert!(
        client
            .send(request.clone())
            .await
            .expect("screens/keepWindow")
            .ok
    );
}

async fn ticket(client: &HostConnection, request: &KeepWindowRequest) -> String {
    client
        .send(attachment(request))
        .await
        .expect("bound ticket")
        .ticket
}

fn log(world: &World) -> String {
    std::fs::read_to_string(world.path().join("serve.log")).unwrap_or_default()
}

async fn wait_for(world: &World, text: &str, count: usize) {
    let deadline = tokio::time::Instant::now() + WAIT;
    loop {
        let log = log(world);
        if log.matches(text).count() >= count {
            return;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "expected {text} {count} times in {log}"
        );
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn layout_writes_alone_never_start_a_helper_or_choose_a_window() {
    let world = World::new();
    let client = world.client().await;
    let other = world.client().await;
    assert!(
        client
            .hello()
            .features
            .iter()
            .any(|feature| feature == APP_WINDOWS_FEATURE)
    );
    let app = request(world.path(), 1, FIRST);
    client.send(save(&app, layout(&app))).await.expect("saved");
    client
        .send(app.clone())
        .await
        .expect_err("no explicit window selection");
    client.send(save(&app, json!({}))).await.expect("removed");
    client
        .send(EndSessionRequest {
            directory: app.directory.clone(),
        })
        .await
        .expect("ended");
    assert_eq!(serves(&world), 0);

    list(&client).await;
    let missing = client.send(app.clone()).await.expect_err("no Session");
    assert!(errors::is(&missing, errors::NO_SESSION));
    client.send(save(&app, layout(&app))).await.expect("saved");
    other
        .send(app.clone())
        .await
        .expect_err("another client's choice");
    client
        .send(attachment(&app))
        .await
        .expect_err("a saved binding alone grants nothing");
    assert!(!log(&world).contains("keepWindow"));
    assert!(world.log(1).is_empty());

    let no_helper = World::with(false);
    let absent = no_helper.client().await;
    assert!(
        !absent
            .hello()
            .features
            .iter()
            .any(|feature| feature == APP_WINDOWS_FEATURE)
    );
    assert!(errors::is(
        &absent.send(app).await.expect_err("no helper"),
        errors::SCREENS_UNAVAILABLE
    ));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn only_one_exact_saved_app_block_and_a_current_owner_can_authorize_keep() {
    let world = World::new();
    let client = world.client().await;
    let app = request(world.path(), 1, FIRST);
    list(&client).await;
    let mut wrong_pid = app.clone();
    wrong_pid.pid = 4002;
    for invalid in [
        request(world.path(), 0, FIRST),
        request(world.path(), 1, "0123"),
        request(world.path(), 1, &FIRST.to_uppercase()),
        request(world.path(), 1, "0123456789abcdef0123456789abcdeg"),
        KeepWindowRequest {
            pid: 0,
            ..app.clone()
        },
        KeepWindowRequest {
            pid: -1,
            ..app.clone()
        },
        wrong_pid.clone(),
        request(Path::new("relative"), 1, FIRST),
    ] {
        client.send(invalid).await.expect_err("invalid keep");
    }
    let mut twin = block(&app);
    twin["id"] = json!("twin");
    let mut duplicate = layout(&app);
    duplicate["tabs"][0]["floating"] = json!([{"block":twin}]);
    let mut nested = layout(&app);
    nested["tabs"][0]["root"] =
        json!({"kind":"block","id":"other","type":"opaque","props":{"target":block(&app)}});
    let mut wrong_type = layout(&app);
    wrong_type["tabs"][0]["root"]["type"] = json!("weave.screen");
    let mut invalid = layout(&app);
    invalid["tabs"][0]["root"]["props"]["window"] = json!("1");
    let mut desktop = layout(&app);
    desktop["tabs"][0]["root"]["props"]["desktop"] = json!(true);
    let mut in_place = layout(&app);
    in_place["tabs"][0]["root"]["props"]["ownDisplay"] = json!(false);
    let mut repeated_id = layout(&app);
    repeated_id["tabs"][0]["floating"] = json!([{"block":{"id":"chosen","type":"opaque"}}]);
    for wrong in [
        invalid,
        desktop,
        in_place,
        repeated_id,
        wrong_type,
        duplicate,
        nested,
        layout(&wrong_pid),
        layout(&request(world.path(), 2, FIRST)),
        layout(&request(world.path(), 1, SECOND)),
    ] {
        client
            .send(save(&app, wrong))
            .await
            .expect("an opaque layout is still saved");
        client
            .send(app.clone())
            .await
            .expect_err("no unique App Block match");
    }
    client.send(save(&app, layout(&app))).await.expect("saved");
    world.order(1, "changed");
    let stale = client
        .send(app)
        .await
        .expect_err("owner changed after selection");
    assert!(errors::is(&stale, errors::UNKNOWN_WINDOW));
    assert!(!log(&world).contains("keepWindow"));
    assert!(!log(&world).contains("releaseWindow"));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn older_helpers_and_missing_permissions_never_receive_a_move_or_prompt() {
    let world = World::new();
    let client = world.client().await;
    let app = request(world.path(), 1, FIRST);
    list(&client).await;
    client.send(save(&app, layout(&app))).await.expect("saved");
    for (flag, permission) in [
        ("denied", Some("screenRecording")),
        ("noaccessibility", Some("accessibility")),
        ("invalid-permissions", None),
        ("no-app-windows", None),
    ] {
        std::fs::write(world.path().join(flag), "").expect("disable");
        let error = client.send(app.clone()).await.expect_err("refused");
        if let Some(permission) = permission {
            assert!(errors::is(&error, errors::SCREEN_PERMISSION), "{error:?}");
            assert_eq!(error.data, Some(json!({"permission":permission})));
        } else {
            assert!(errors::is(&error, errors::SCREENS_UNAVAILABLE), "{error:?}");
            assert!(error.message.contains("Update weave-screen"));
        }
        if flag == "no-app-windows" {
            let mut stream = world
                .stream(&world.ticket(&client, 1).await, (800, 600), &[])
                .await;
            until_frame(&mut stream).await;
        }
        std::fs::remove_file(world.path().join(flag)).expect("enable");
    }
    let log = log(&world);
    assert!(
        !log.contains("keepWindow") && !log.contains("releaseWindow") && !log.contains("prompt"),
        "{log}"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn two_windows_of_one_process_belong_to_independent_sessions_until_their_blocks_go() {
    let world = World::new();
    std::fs::write(world.path().join("same-app"), "").expect("same owner");
    let a = world.path().join("a");
    let b = world.path().join("b");
    std::fs::create_dir(&a).expect("directory");
    std::fs::create_dir(&b).expect("directory");
    let client = world.client().await;
    let first = request(&a, 1, FIRST);
    let second = request(&b, 2, SECOND);
    keep(&client, &first).await;
    assert!(client.send(first.clone()).await.expect("idempotent").ok);
    let rival = request(&b, 1, SECOND);
    client
        .send(save(&rival, layout(&rival)))
        .await
        .expect("another Session saves a reference");
    client.send(rival).await.expect_err("a competing claim");
    keep(&client, &second).await;
    assert_eq!(log(&world).matches("keepWindow").count(), 2);
    assert!(world.log(1).is_empty() && world.log(2).is_empty());
    let mut renamed = block(&first);
    renamed["props"]["title"] = json!("New name");
    let floated = json!({"version":2,"tabs":[{"id":"other","floating":[{"block":renamed,"minimized":true}]}]});
    client
        .send(save(&first, floated))
        .await
        .expect("moved to another tab and minimized");
    let mut stale = save(&first, json!({}));
    stale.if_revision = Some(0);
    let conflict = client.send(stale).await.expect_err("stale revision");
    assert!(errors::is(&conflict, errors::REVISION_CONFLICT));
    let windows = list(&client).await;
    assert_eq!(windows[0].binding.as_deref(), Some(FIRST));
    assert_eq!(windows[1].binding.as_deref(), Some(SECOND));
    assert!(!log(&world).contains("releaseWindow"));
    client.shutdown().await;

    let other = world.client().await;
    assert_eq!(list(&other).await[0].binding.as_deref(), Some(FIRST));
    let mut replaced = layout(&first);
    replaced["tabs"][0]["root"]["id"] = json!("replacement");
    other
        .send(save(&first, replaced))
        .await
        .expect("replace exact Block");
    wait_for(&world, "releaseWindow 1 4001", 1).await;
    let windows = list(&other).await;
    assert!(windows[0].binding.is_none());
    assert_eq!(windows[1].binding.as_deref(), Some(SECOND));
    other
        .send(EndSessionRequest { directory: b })
        .await
        .expect("end second Session");
    wait_for(&world, "releaseWindow 2 4001", 1).await;
    assert!(list(&other).await.iter().all(|w| w.binding.is_none()));
    assert!(world.log(1).is_empty() && world.log(2).is_empty());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn bound_tickets_require_the_current_claim_owner_and_own_display_even_when_joining() {
    let world = World::new();
    let client = world.client().await;
    let app = request(world.path(), 1, FIRST);
    let old = world.ticket(&client, 1).await;
    keep(&client, &app).await;
    for bad in [
        AttachScreenRequest {
            binding: None,
            ..attachment(&app)
        },
        AttachScreenRequest {
            binding: Some(SECOND.to_owned()),
            ..attachment(&app)
        },
        AttachScreenRequest {
            pid: Some(4002),
            ..attachment(&app)
        },
        AttachScreenRequest {
            window: 0,
            pid: None,
            ..attachment(&app)
        },
        AttachScreenRequest {
            window: 2,
            pid: Some(4002),
            ..attachment(&app)
        },
    ] {
        client.send(bad).await.expect_err("bad attachment");
    }
    for bad in [old, ticket(&client, &app).await] {
        let mut stream = world.stream(&bad, (800, 600), &[]).await;
        assert_eq!(until_closed(&mut stream).await.1, Some(CLOSE_FAILED));
    }
    assert!(world.log(1).is_empty());
    let mut stream = world
        .own_display(&ticket(&client, &app).await, (800, 600), 2.0)
        .await;
    let (messages, _) = until_frame(&mut stream).await;
    assert_eq!(messages[0]["window"]["binding"], FIRST);
    let mut join = world
        .stream(&ticket(&client, &app).await, (800, 600), &[])
        .await;
    assert_eq!(until_closed(&mut join).await.1, Some(CLOSE_FAILED));
    let stale = ticket(&client, &app).await;
    send(&mut stream, json!({"focus":{"focused":true}})).await;
    assert_eq!(update(&mut stream, "control").await["focused"], true);
    client
        .send(save(&app, layout(&request(world.path(), 1, SECOND))))
        .await
        .expect("retarget");
    assert_eq!(until_closed(&mut stream).await.1, Some(CLOSE_CLOSED));
    wait_for(&world, "releaseWindow 1 4001", 1).await;
    let capture = world.log_until(1, stopped).await;
    assert_eq!(
        inputs(&capture),
        [
            json!({"type":"focus","focused":true}),
            json!({"type":"focus","focused":false})
        ]
    );
    let mut closed = world.own_display(&stale, (800, 600), 2.0).await;
    assert_eq!(until_closed(&mut closed).await.1, Some(CLOSE_FAILED));
    client
        .send(attachment(&app))
        .await
        .expect_err("old binding");
    assert_eq!(starts(&world.log(1)), 1);
    assert_eq!(log(&world).matches("keepWindow").count(), 1);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn an_app_parks_without_input_video_or_capture_and_reuses_the_stage_across_views() {
    let world = World::new();
    let first = world.client().await;
    let second = world.client().await;
    let app = request(world.path(), 1, FIRST);
    keep(&first, &app).await;
    assert!(world.log(1).is_empty());
    let mut local = world
        .open(json!({
            "ticket":ticket(&first,&app).await, "size":{"width":800,"height":600},
            "ownDisplay":true, "surfaces":true, "scale":2.0
        }))
        .await;
    assert!(update(&mut local, "surfaces").await["service"].is_string());
    assert_eq!(update(&mut local, "input").await["available"], true);
    assert!(world.log(1)[0].ends_with("display scale 2 no-encode"));
    send(&mut local, json!({"focus":{"focused":true}})).await;
    assert_eq!(update(&mut local, "control").await["focused"], true);

    let mut encoded = world
        .own_display(&ticket(&second, &app).await, (800, 600), 2.0)
        .await;
    let (texts, (key, _)) = until_frame(&mut encoded).await;
    assert!(key && texts.iter().all(|text| text.get("surfaces").is_none()));
    assert_eq!(starts(&world.log(1)), 1);
    assert_eq!(encodes(&world.log(1)), [true]);
    encoded.close(None).await.expect("leave encoded");
    drop(encoded);
    world
        .log_until(1, |log| encodes(log) == [true, false])
        .await;
    assert!(!stopped(&world.log(1)));
    local.close(None).await.expect("leave native");
    drop(local);
    let capture = world
        .log_until(1, |log| log.iter().any(|line| line == "exit 0"))
        .await;
    assert!(stopped(&capture));
    assert_eq!(
        inputs(&capture).last(),
        Some(&json!({"type":"focus","focused":false}))
    );
    assert_eq!(list(&second).await[0].binding.as_deref(), Some(FIRST));
    assert!(!log(&world).contains("releaseWindow"));
    let mut reopened = world
        .own_display(&ticket(&second, &app).await, (800, 600), 2.0)
        .await;
    until_frame(&mut reopened).await;
    send(&mut reopened, json!({"text":{"text":"not focused"}})).await;
    keyframe(&mut reopened).await;
    assert_eq!(starts(&world.log(1)), 2);
    assert_eq!(inputs(&world.log(1)), inputs(&capture));
    assert_eq!(log(&world).matches("keepWindow").count(), 1);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn concurrent_keeps_share_one_move_and_competing_tickets_wait_for_confirmation() {
    let world = World::new();
    let client = world.client().await;
    let other = world.client().await;
    let app = request(world.path(), 1, FIRST);
    list(&client).await;
    list(&other).await;
    client.send(save(&app, layout(&app))).await.expect("saved");
    world.order(1, "delaykeep");
    let handle = client.handle();
    let first = tokio::spawn({
        let app = app.clone();
        async move { handle.send(app).await }
    });
    wait_for(&world, "keepWindow 1 4001", 1).await;
    other.send(attachment(&app)).await.expect_err("pending");
    let handle = other.handle();
    let second = tokio::spawn({
        let app = app.clone();
        async move { handle.send(app).await }
    });
    world.withdraw(1, "delaykeep");
    for result in [first, second] {
        assert!(result.await.expect("task").expect("kept").ok);
    }
    assert_eq!(log(&world).matches("keepWindow").count(), 1);
    assert!(!log(&world).contains("releaseWindow"));
    assert_eq!(list(&other).await[0].binding.as_deref(), Some(FIRST));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_late_keep_cannot_revive_a_removed_block_even_if_the_document_is_replayed() {
    let world = World::new();
    let client = world.client().await;
    let app = request(world.path(), 1, FIRST);
    list(&client).await;
    client.send(save(&app, layout(&app))).await.expect("saved");
    world.order(1, "latekeep");
    let handle = client.handle();
    let keeping = tokio::spawn({
        let app = app.clone();
        async move { handle.send(app).await }
    });
    wait_for(&world, "keepWindow 1 4001", 1).await;
    client.send(save(&app, json!({}))).await.expect("removed");
    wait_for(&world, "releaseWindow 1 4001", 1).await;
    client
        .send(save(&app, layout(&app)))
        .await
        .expect("replayed");
    let error = tokio::time::timeout(Duration::from_secs(2), keeping)
        .await
        .expect("revocation interrupts keep")
        .expect("task")
        .expect_err("revoked");
    assert!(error.data.is_some());
    client.send(attachment(&app)).await.expect_err("no claim");
    world.withdraw(1, "latekeep");
    wait_for(&world, "releaseWindow 1 4001", 2).await;
    assert!(list(&client).await[0].binding.is_none());
    assert_eq!(log(&world).matches("keepWindow").count(), 1);
    assert!(world.log(1).is_empty());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn cancelling_or_disconnecting_during_a_keep_returns_the_pending_window() {
    for disconnect in [false, true] {
        let world = World::new();
        let client = world.client().await;
        let app = request(world.path(), 1, FIRST);
        list(&client).await;
        client.send(save(&app, layout(&app))).await.expect("saved");
        world.order(1, "delaykeep");
        let handle = client.handle();
        let keeping = tokio::spawn({
            let app = app.clone();
            async move { handle.send(app).await }
        });
        wait_for(&world, "keepWindow 1 4001", 1).await;
        if disconnect {
            client.shutdown().await;
        } else {
            // Dropping a pending Host request sends the SDK's $/cancel_request.
            keeping.abort();
        }
        let _ = keeping.await;
        tokio::time::timeout(
            Duration::from_secs(3),
            wait_for(&world, "releaseWindow 1 4001", 1),
        )
        .await
        .expect("cancelling releases promptly");
        world.withdraw(1, "delaykeep");
        let other = world.client().await;
        assert!(list(&other).await[0].binding.is_none());
        other.send(attachment(&app)).await.expect_err("revoked");
        assert!(world.log(1).is_empty());
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn failed_keeps_and_a_lost_permission_after_staging_are_rolled_back() {
    for fault in ["rejectkeep", "badkeep", "delaykeep", "nobinding"] {
        let world = World::new();
        let client = world.client().await;
        let app = request(world.path(), 1, FIRST);
        list(&client).await;
        client.send(save(&app, layout(&app))).await.expect("saved");
        world.order(1, fault);
        let handle = client.handle();
        let keeping = tokio::spawn({
            let app = app.clone();
            async move { handle.send(app).await }
        });
        wait_for(&world, "keepWindow 1 4001", 1).await;
        if fault == "delaykeep" {
            std::fs::write(world.path().join("noaccessibility"), "").expect("revoked");
            world.withdraw(1, fault);
        }
        let error = keeping.await.expect("task").expect_err("must fail closed");
        if fault == "delaykeep" {
            assert!(errors::is(&error, errors::SCREEN_PERMISSION));
        }
        wait_for(&world, "releaseWindow 1 4001", 1).await;
        if fault == "nobinding" {
            world.withdraw(1, fault);
        }
        assert!(list(&client).await[0].binding.is_none(), "{fault}");
        assert!(world.log(1).is_empty());
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn releasing_a_worktree_or_discovering_a_missing_directory_returns_its_window() {
    for gone in [false, true] {
        let world = World::new();
        let directory = world.path().join("work");
        std::fs::create_dir(&directory).expect("directory");
        let client = world.client().await;
        let app = request(&directory, 1, FIRST);
        keep(&client, &app).await;
        if gone {
            std::fs::remove_dir(&directory).expect("gone");
            assert!(
                client
                    .send(ListSessionsRequest {})
                    .await
                    .expect("sessions/list")
                    .sessions
                    .is_empty()
            );
        } else {
            client
                .send(ReleaseWorktreeRequest {
                    path: world.path().to_owned(),
                })
                .await
                .expect("worktrees/release");
        }
        wait_for(&world, "releaseWindow 1 4001", 1).await;
        assert!(list(&client).await[0].binding.is_none());
        assert!(world.log(1).is_empty());
    }
}

#[tokio::test]
async fn a_timed_out_keep_still_releases_a_late_move() {
    let world = World::new();
    let client = world.client().await;
    let app = request(world.path(), 1, FIRST);
    list(&client).await;
    client.send(save(&app, layout(&app))).await.expect("saved");
    world.order(1, "latekeep");
    let handle = client.handle();
    let keeping = tokio::spawn({
        let app = app.clone();
        async move { handle.send(app).await }
    });
    wait_for(&world, "keepWindow 1 4001", 1).await;
    tokio::time::pause();
    tokio::time::advance(Duration::from_secs(16)).await;
    tokio::time::resume();
    let error = keeping.await.expect("task").expect_err("RPC times out");
    assert!(errors::is(&error, errors::SCREENS_UNAVAILABLE));
    wait_for(&world, "releaseWindow 1 4001", 1).await;
    world.withdraw(1, "latekeep");
    wait_for(&world, "releaseWindow 1 4001", 2).await;
    assert!(list(&client).await[0].binding.is_none());
    assert!(world.log(1).is_empty());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn reopening_the_picker_during_a_return_offers_a_window_ready_to_keep() {
    let world = World::new();
    let client = world.client().await;
    let app = request(world.path(), 1, FIRST);
    keep(&client, &app).await;
    world.order(1, "delayrelease");
    client.send(save(&app, json!({}))).await.expect("removed");
    wait_for(&world, "releaseWindow 1 4001", 1).await;

    // The helper no longer reports a binding, but the original frame isn't back yet.
    let checks = log(&world).matches("permissions").count();
    let ((), ()) = tokio::join!(
        async {
            wait_for(&world, "permissions", checks + 1).await;
            world.withdraw(1, "delayrelease");
        },
        async {
            let windows = list(&client).await;
            assert!(windows.iter().any(|w| w.id == 1 && w.binding.is_none()));
            let next = request(world.path(), 1, SECOND);
            client
                .send(save(&next, layout(&next)))
                .await
                .expect("saved");
            client.send(next.clone()).await.expect("immediate reselect");
            ticket(&client, &next).await;
        }
    );
    assert_eq!(log(&world).matches("keepWindow").count(), 2);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_stalled_return_never_looks_available_or_holds_up_other_choices_indefinitely() {
    let world = World::new();
    let client = world.client().await;
    let app = request(world.path(), 1, FIRST);
    keep(&client, &app).await;
    world.order(1, "delayrelease");
    client.send(save(&app, json!({}))).await.expect("removed");
    wait_for(&world, "releaseWindow 1 4001", 1).await;
    let windows = tokio::time::timeout(Duration::from_secs(3), list(&client))
        .await
        .expect("a stalled return must not block the picker");
    assert_eq!(windows.iter().map(|w| w.id).collect::<Vec<_>>(), [2, 3]);
    world.withdraw(1, "delayrelease");
    tokio::time::timeout(WAIT, async {
        while !list(&client).await.iter().any(|w| w.id == 1) {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("the next refresh after confirmation makes the window available");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_failed_restore_keeps_the_window_unavailable_and_retries_only_the_old_binding() {
    let world = World::new();
    let client = world.client().await;
    let app = request(world.path(), 1, FIRST);
    let ordinary = world.ticket(&client, 1).await;
    keep(&client, &app).await;
    let stale = ticket(&client, &app).await;
    world.order(1, "rejectrelease");
    let other = request(world.path(), 1, SECOND);
    client
        .send(save(&other, layout(&other)))
        .await
        .expect("retargeted");
    wait_for(&world, "releaseWindow 1 4001", 1).await;
    client
        .send(attachment(&app))
        .await
        .expect_err("the old claim is revoked");
    let blocked = client
        .send(other.clone())
        .await
        .expect_err("still restoring");
    assert!(errors::is(&blocked, errors::SCREENS_UNAVAILABLE));
    assert!(blocked.message.contains("returning to the Mac"));
    assert_eq!(log(&world).matches("keepWindow").count(), 1);
    world.withdraw(1, "rejectrelease");
    wait_for(&world, "releaseWindow 1 4001", 2).await;
    assert!(list(&client).await[0].binding.is_none());
    let mut old = world.stream(&ordinary, (800, 600), &[]).await;
    assert_eq!(until_closed(&mut old).await.1, Some(CLOSE_FAILED));
    client.send(other.clone()).await.expect("new claim");
    let mut old = world.own_display(&stale, (800, 600), 2.0).await;
    assert_eq!(until_closed(&mut old).await.1, Some(CLOSE_FAILED));
    assert_eq!(list(&client).await[0].binding.as_deref(), Some(SECOND));
    assert!(
        log(&world)
            .lines()
            .filter(|line| line.starts_with("releaseWindow"))
            .all(|line| line.ends_with(FIRST))
    );
    assert!(world.log(1).is_empty());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_restarted_helper_inherits_neither_saved_assignments_nor_tickets_or_choices() {
    let world = World::new();
    let client = world.client().await;
    let app = request(world.path(), 1, FIRST);
    keep(&client, &app).await;
    let stale = ticket(&client, &app).await;
    let mut viewer = world
        .own_display(&ticket(&client, &app).await, (800, 600), 2.0)
        .await;
    until_frame(&mut viewer).await;
    std::fs::write(world.path().join("die"), "").expect("helper exits");
    assert_eq!(until_closed(&mut viewer).await.1, Some(CLOSE_FAILED));
    client
        .send(app.clone())
        .await
        .expect_err("the previous list is no longer current");
    assert_eq!(serves(&world), 1);
    let mut old = world.own_display(&stale, (800, 600), 2.0).await;
    assert_eq!(until_closed(&mut old).await.1, Some(CLOSE_FAILED));
    assert_eq!(serves(&world), 1);
    client
        .send(attachment(&app))
        .await
        .expect_err("the new helper has no such claim");
    assert!(list(&client).await[0].binding.is_none());
    assert_eq!(serves(&world), 2);
    client
        .send(save(&app, json!({})))
        .await
        .expect("discard old reference");
    assert!(!log(&world).contains("releaseWindow"));
    assert_eq!(log(&world).matches("keepWindow").count(), 1);
    assert_eq!(starts(&world.log(1)), 1);
    let replacement = request(world.path(), 1, SECOND);
    keep(&client, &replacement).await;
    assert_eq!(list(&client).await[0].binding.as_deref(), Some(SECOND));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn shutdown_returns_parked_windows_without_starting_capture_or_another_helper() {
    let world = World::new();
    let client = world.client().await;
    let app = request(world.path(), 1, FIRST);
    keep(&client, &app).await;
    world.daemon.shutdown().await;
    let log = log(&world);
    assert!(
        log.contains("restored 1") && log.ends_with("exit 0\n"),
        "{log}"
    );
    client
        .send(ListScreensRequest {})
        .await
        .expect_err("Host stopped");
    assert_eq!(serves(&world), 1);
    assert!(world.log(1).is_empty());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn missing_or_changed_parked_windows_are_revoked_but_a_bad_list_does_not_release_them() {
    for fault in ["close", "changed", "nobinding"] {
        let world = World::new();
        let client = world.client().await;
        let app = request(world.path(), 1, FIRST);
        keep(&client, &app).await;
        let stale = ticket(&client, &app).await;
        let bad = world.path().join("bad-list");
        std::fs::write(&bad, "").expect("bad listing");
        client
            .send(ListScreensRequest {})
            .await
            .expect_err("missing windows");
        std::fs::remove_file(bad).expect("good listing");
        assert_eq!(list(&client).await[0].binding.as_deref(), Some(FIRST));
        assert!(!log(&world).contains("releaseWindow"));
        world.order(1, fault);
        let mut old = world.own_display(&stale, (800, 600), 2.0).await;
        assert_eq!(until_closed(&mut old).await.1, Some(CLOSE_FAILED));
        wait_for(&world, "releaseWindow 1 4001", 1).await;
        world.withdraw(1, fault);
        assert!(list(&client).await[0].binding.is_none());
        client
            .send(attachment(&app))
            .await
            .expect_err("a reused window number isn't the original");
        client
            .send(app.clone())
            .await
            .expect_err("a released binding cannot be recycled");
        assert!(world.log(1).is_empty());
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn closing_a_viewed_window_releases_its_claim_and_stale_tickets_cannot_join() {
    let world = World::new();
    let client = world.client().await;
    let app = request(world.path(), 1, FIRST);
    keep(&client, &app).await;
    let mut viewer = world
        .own_display(&ticket(&client, &app).await, (800, 600), 2.0)
        .await;
    until_frame(&mut viewer).await;
    let stale = ticket(&client, &app).await;
    world.order(1, "close");
    assert_eq!(until_closed(&mut viewer).await.1, Some(CLOSE_CLOSED));
    wait_for(&world, "releaseWindow 1 4001", 1).await;
    world.withdraw(1, "close");
    let mut old = world.own_display(&stale, (800, 600), 2.0).await;
    assert_eq!(until_closed(&mut old).await.1, Some(CLOSE_FAILED));
    assert!(list(&client).await[0].binding.is_none());
    assert_eq!(starts(&world.log(1)), 1);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_view_of_an_app_never_falls_back_to_an_unverified_display() {
    for fault in ["fallback", "nodisplay", "badid"] {
        let world = World::new();
        let client = world.client().await;
        let app = request(world.path(), 1, FIRST);
        keep(&client, &app).await;
        world.order(1, fault);
        let mut viewer = world
            .open(json!({
                "ticket":ticket(&client,&app).await, "size":{"width":800,"height":600},
                "ownDisplay":true,"surfaces":true,
            }))
            .await;
        loop {
            match next(&mut viewer).await {
                Got::Text(message) => {
                    assert!(message.get("surfaces").is_none() && message.get("format").is_none())
                }
                Got::Frame { .. } => panic!("an App view must never capture a fallback display"),
                Got::Closed(code) => {
                    assert_eq!(code, Some(CLOSE_FAILED), "{fault}");
                    break;
                }
            }
        }
        assert!(inputs(&world.log(1)).is_empty());
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn active_views_and_the_virtual_desktop_cannot_trade_a_window_with_an_app_block() {
    let world = World::new();
    let client = world.client().await;
    let app = request(world.path(), 1, FIRST);
    list(&client).await;
    client.send(save(&app, layout(&app))).await.expect("saved");
    let mut ordinary = world
        .stream(&world.ticket(&client, 1).await, (800, 600), &[])
        .await;
    until_frame(&mut ordinary).await;
    let listed = list(&client).await;
    assert_eq!(
        listed.iter().find(|w| w.id == 1).unwrap().keep_blocked_by,
        Some(KeepBlocker::Screen)
    );
    assert!(
        listed
            .iter()
            .all(|w| w.id == 1 || w.keep_blocked_by.is_none())
    );
    client
        .send(app.clone())
        .await
        .expect_err("already captured");
    ordinary.close(None).await.expect("close");
    drop(ordinary);
    world.log_until(1, stopped).await;
    let mut desktop = world
        .own_display(&world.ticket(&client, 0).await, (800, 600), 2.0)
        .await;
    until_frame(&mut desktop).await;
    let bring = json!({"bring":{"window":1,"pid":4001}});
    send(&mut desktop, bring.clone()).await;
    assert_eq!(update(&mut desktop, "desktop").await["windows"], json!([1]));
    let listed = list(&client).await;
    assert_eq!(
        listed.iter().find(|w| w.id == 1).unwrap().keep_blocked_by,
        Some(KeepBlocker::VirtualDesktop)
    );
    client
        .send(app.clone())
        .await
        .expect_err("already on Virtual Desktop");
    assert!(!log(&world).contains("keepWindow"));
    send(&mut desktop, json!({"restore":{}})).await;
    assert_eq!(update(&mut desktop, "desktop").await["windows"], json!([]));
    assert!(
        list(&client)
            .await
            .iter()
            .all(|w| w.keep_blocked_by.is_none())
    );
    client.send(app.clone()).await.expect("returned");
    assert!(list(&client).await.iter().any(|w| {
        w.id == 1 && w.binding.as_deref() == Some(FIRST) && w.keep_blocked_by.is_none()
    }));
    send(&mut desktop, bring).await;
    let failed = update(&mut desktop, "desktop").await;
    assert_eq!(failed["windows"], json!([]));
    assert!(
        failed["error"]
            .as_str()
            .is_some_and(|error| error.contains("App Block"))
    );
    assert_eq!(
        world
            .log(0)
            .iter()
            .filter(|line| line.contains("bring"))
            .count(),
        1
    );
    assert_eq!(list(&client).await[0].binding.as_deref(), Some(FIRST));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_failed_write_keeps_the_original_claim_and_only_its_reference_survives_restart() {
    let world = World::new();
    let client = world.client().await;
    let app = request(world.path(), 1, FIRST);
    keep(&client, &app).await;

    // Force a real layout I/O error after the revision check. The previous
    // record must still authorize exactly its own view.
    let dir = world.path().join("layouts");
    let backup = world.path().join("original");
    std::fs::rename(&dir, &backup).expect("move temporary layouts");
    std::fs::write(&dir, "").expect("block writes");
    client
        .send(save(&app, json!({})))
        .await
        .expect_err("failed write");
    std::fs::remove_file(&dir).expect("remove obstacle");
    std::fs::rename(&backup, &dir).expect("restore layouts");
    let _ = ticket(&client, &app).await;
    assert!(!log(&world).contains("releaseWindow"));
    client.shutdown().await;
    world.daemon.shutdown().await;

    let restarted = World::daemon(world.path(), true);
    let client = World::connect(&restarted).await;
    let saved = client
        .send(GetSessionRequest {
            directory: app.directory.clone(),
        })
        .await
        .expect("saved")
        .session;
    assert_eq!(saved.layout, Some(layout(&app)));
    assert_eq!(saved.revision, 1);
    client
        .send(app.clone())
        .await
        .expect_err("a new selection is required");
    assert_eq!(serves(&world), 1);
    assert!(list(&client).await[0].binding.is_none());
    client
        .send(attachment(&app))
        .await
        .expect_err("no live claim");
    assert_eq!(serves(&world), 2);
    assert_eq!(log(&world).matches("keepWindow").count(), 1);
    assert!(world.log(1).is_empty());
    restarted.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn losing_the_chosen_directory_while_the_helper_moves_a_window_rolls_it_back() {
    let world = World::new();
    let directory = world.path().join("losing-scope");
    std::fs::create_dir(&directory).expect("directory");
    let app = request(&directory, 1, FIRST);
    let client = world.client().await;
    list(&client).await;
    client.send(save(&app, layout(&app))).await.expect("saved");
    world.order(1, "delaykeep");
    let handle = client.handle();
    let keeping = tokio::spawn(async move { handle.send(app).await });
    wait_for(&world, "keepWindow 1 4001", 1).await;
    std::fs::remove_dir(&directory).expect("directory removed");
    world.withdraw(1, "delaykeep");
    keeping.await.expect("task").expect_err("lost scope");
    wait_for(&world, "releaseWindow 1 4001", 1).await;
    assert!(list(&client).await[0].binding.is_none());
    assert!(world.log(1).is_empty());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_join_rechecks_the_current_owner_and_revokes_only_that_window_in_a_split_tab() {
    let world = World::new();
    let client = world.client().await;
    let other = world.client().await;
    std::fs::write(world.path().join("same-app"), "").expect("one app");
    let first = request(world.path(), 1, FIRST);
    let second = request(world.path(), 2, SECOND);
    let left = layout(&first)["tabs"][0]["root"].clone();
    let mut right = layout(&second)["tabs"][0]["root"].clone();
    right["id"] = json!("second");
    let split = json!({"version":2,"tabs":[{"id":"both","root":{
        "kind":"row","children":[left,{"kind":"column","children":[right,{"kind":"block","type":"other","id":"opaque","props":{"ignored":block(&first)}}]}]
    }}]});
    list(&client).await;
    client.send(save(&first, split)).await.expect("saved split");
    client.send(first.clone()).await.expect("keep first");
    client.send(second.clone()).await.expect("keep second");
    let mut viewer = world
        .own_display(&ticket(&client, &first).await, (800, 600), 2.0)
        .await;
    until_frame(&mut viewer).await;
    let issued = ticket(&other, &first).await;
    world.order(1, "changed");
    let mut stale = world.own_display(&issued, (800, 600), 2.0).await;
    assert_eq!(until_closed(&mut stale).await.1, Some(CLOSE_FAILED));
    assert_eq!(until_closed(&mut viewer).await.1, Some(CLOSE_CLOSED));
    wait_for(&world, "releaseWindow 1 4001", 1).await;
    assert_eq!(starts(&world.log(1)), 1);
    assert_eq!(list(&client).await[1].binding.as_deref(), Some(SECOND));
    let _ = ticket(&client, &second).await;
    assert!(!log(&world).contains("releaseWindow 2"));
    assert!(world.log(2).is_empty());
}
