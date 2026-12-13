//! Screens through the Host (WVE-236): `screens/*` from a real client and streams on the Host's
//! stream socket, against a fake helper (`weave-fake-screen`) that keeps `weave-screen`'s contract
//! without Screen Recording, logs what it's told, and fails, closes or floods when a test says.

#![allow(clippy::expect_used)]

use std::path::Path;
use std::path::PathBuf;
use std::sync::OnceLock;
use std::time::Duration;

use futures::SinkExt as _;
use futures::StreamExt as _;
use pretty_assertions::assert_eq;
use serde_json::Value;
use serde_json::json;
use tokio::net::UnixStream;
use tokio_tungstenite::WebSocketStream;
use tokio_tungstenite::tungstenite::Message;
use weave_host::Daemon;
use weave_host::DaemonConfig;
use weave_host::screens::ScreenHelper;
use weave_host_client::HostConnection;
use weave_host_protocol::errors;
use weave_host_protocol::hello::ClientCapabilities;
use weave_host_protocol::hello::ClientInfo;
use weave_host_protocol::screens::AttachScreenRequest;
use weave_host_protocol::screens::DESKTOP_FEATURE;
use weave_host_protocol::screens::DISPLAY_FEATURE;
use weave_host_protocol::screens::FEATURE;
use weave_host_protocol::screens::INPUT_FEATURE;
use weave_host_protocol::screens::ListScreensRequest;
use weave_host_protocol::screens::ScreenPermissionsRequest;
use weave_host_protocol::screens::stream::CLOSE_CLOSED;
use weave_host_protocol::screens::stream::CLOSE_FAILED;
use weave_host_protocol::screens::stream::CLOSE_TICKET;
use weave_host_protocol::screens::stream::FRAME;
use weave_host_protocol::screens::stream::KEYFRAME;

#[path = "screens/app_windows.rs"]
mod app_windows;

const WAIT: Duration = Duration::from_secs(20);

/// `weave-fake-screen`, built once for these tests.
fn fake_screen() -> PathBuf {
    static BINARY: OnceLock<PathBuf> = OnceLock::new();
    BINARY
        .get_or_init(|| {
            let output = std::process::Command::new(env!("CARGO"))
                .args(["build", "-p", "weave-fake-screen", "--message-format=json"])
                .current_dir(concat!(env!("CARGO_MANIFEST_DIR"), "/.."))
                .output()
                .expect("cargo builds weave-fake-screen");
            assert!(
                output.status.success(),
                "{}",
                String::from_utf8_lossy(&output.stderr)
            );
            String::from_utf8_lossy(&output.stdout)
                .lines()
                .filter_map(|line| serde_json::from_str::<Value>(line).ok())
                .filter(|message| message["target"]["name"] == "weave-fake-screen")
                .find_map(|message| message["executable"].as_str().map(PathBuf::from))
                .expect("weave-fake-screen's executable")
        })
        .clone()
}

/// A Host whose screens the fake helper captures, steered from `dir`, and its stream socket
/// there; or a Host without screens.
struct World {
    dir: tempfile::TempDir,
    daemon: Daemon,
    socket: PathBuf,
}

impl World {
    fn new() -> Self {
        Self::with(true)
    }

    fn daemon(dir: &Path, screens: bool) -> Daemon {
        let helper = screens.then(|| {
            ScreenHelper::new(fake_screen())
                .with_env("WEAVE_FAKE_SCREEN_DIR", dir.display().to_string())
        });
        Daemon::new(DaemonConfig {
            traces: dir.join("traces"),
            sessions: Some(dir.join("layouts")),
            screens: helper,
            ssh: Some(std::sync::Arc::new(weave_host::remotes::AsWritten)),
            ..DaemonConfig::in_process(None)
        })
    }

    fn with(screens: bool) -> Self {
        let dir = tempfile::tempdir().expect("tempdir");
        let daemon = Self::daemon(dir.path(), screens);
        let socket = dir.path().join("terminals.sock");
        let serving = daemon.clone();
        let path = socket.clone();
        tokio::spawn(async move { serving.serve_terminal_streams(&path).await });
        Self {
            dir,
            daemon,
            socket,
        }
    }

    fn path(&self) -> &Path {
        self.dir.path()
    }

    async fn client(&self) -> HostConnection {
        Self::connect(&self.daemon).await
    }

    async fn connect(daemon: &Daemon) -> HostConnection {
        let (connection, _events) = HostConnection::connect(
            daemon.connect_in_process(),
            ClientInfo {
                name: "test".to_owned(),
                version: "0".to_owned(),
            },
            ClientCapabilities::default(),
        )
        .await
        .expect("connect");
        connection
    }

    async fn ticket(&self, client: &HostConnection, window: u32) -> String {
        client
            .send(AttachScreenRequest {
                window,
                pid: (window > 0).then_some(4000 + window as i32),
                binding: None,
            })
            .await
            .expect("screens/attach")
            .ticket
    }

    /// A stream opened with `ticket` at `size`, decoding `codecs`: an `Open` as clients sent it
    /// before displays of a window's own.
    async fn stream(&self, ticket: &str, size: (u32, u32), codecs: &[&str]) -> Socket {
        let open = json!({
            "ticket": ticket,
            "size": {"width": size.0, "height": size.1},
            "codecs": codecs,
        });
        self.open(open).await
    }

    /// A stream opened with `ticket` at `size`, asking for the window on a display of its own at
    /// `scale`.
    async fn own_display(&self, ticket: &str, size: (u32, u32), scale: f64) -> Socket {
        let open = json!({
            "ticket": ticket,
            "size": {"width": size.0, "height": size.1},
            "ownDisplay": true,
            "scale": scale,
        });
        self.open(open).await
    }

    /// A stream opened with `open`.
    async fn open(&self, open: Value) -> Socket {
        use tokio_tungstenite::tungstenite::client::IntoClientRequest as _;
        let deadline = tokio::time::Instant::now() + WAIT;
        let unix = loop {
            match UnixStream::connect(&self.socket).await {
                Ok(unix) => break unix,
                Err(error) => assert!(tokio::time::Instant::now() < deadline, "{error}"),
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        };
        let mut request = "ws://localhost/".into_client_request().expect("a request");
        request.headers_mut().insert(
            "Sec-WebSocket-Protocol",
            "weave-screen".parse().expect("a header"),
        );
        let (mut socket, _) = tokio_tungstenite::client_async(request, unix)
            .await
            .expect("the stream");
        send(&mut socket, open).await;
        socket
    }

    /// What the fake helper logged for `window`.
    fn log(&self, window: u32) -> Vec<String> {
        std::fs::read_to_string(self.path().join(format!("{window}.log")))
            .unwrap_or_default()
            .lines()
            .map(str::to_owned)
            .collect()
    }

    /// Waits for `window`'s log to be as `wanted` says.
    async fn log_until(&self, window: u32, wanted: impl Fn(&[String]) -> bool) -> Vec<String> {
        let deadline = tokio::time::Instant::now() + WAIT;
        loop {
            let log = self.log(window);
            if wanted(&log) {
                return log;
            }
            assert!(
                tokio::time::Instant::now() < deadline,
                "window {window}'s log in time: {log:#?}"
            );
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    }

    /// Has the fake helper fail, or say its window closed, when `order` is `exit` or `close`.
    fn order(&self, window: u32, order: &str) {
        std::fs::write(self.path().join(format!("{window}.{order}")), "").expect("an order");
    }

    fn withdraw(&self, window: u32, order: &str) {
        std::fs::remove_file(self.path().join(format!("{window}.{order}"))).expect("withdrawn");
    }
}

type Socket = WebSocketStream<UnixStream>;

async fn send(socket: &mut Socket, value: Value) {
    socket
        .send(Message::text(value.to_string()))
        .await
        .expect("sent");
}

/// What a stream received.
#[derive(Debug)]
enum Got {
    Text(Value),
    Frame { keyframe: bool, number: u64 },
    Closed(Option<u16>),
}

async fn next(socket: &mut Socket) -> Got {
    loop {
        match tokio::time::timeout(WAIT, socket.next())
            .await
            .expect("something in time")
        {
            Some(Ok(Message::Text(text))) => {
                return Got::Text(serde_json::from_str(&text).expect("JSON"));
            }
            Some(Ok(Message::Binary(bytes))) => {
                assert_eq!(bytes.first(), Some(&FRAME));
                let flags = bytes[1];
                let number = u64::from_be_bytes(bytes[2..10].try_into().expect("a timestamp"));
                return Got::Frame {
                    keyframe: flags & KEYFRAME != 0,
                    number,
                };
            }
            Some(Ok(Message::Close(frame))) => {
                return Got::Closed(frame.map(|frame| u16::from(frame.code)));
            }
            Some(Ok(_)) => {}
            Some(Err(_)) | None => return Got::Closed(None),
        }
    }
}

/// The text frames up to the next video frame, and that frame.
async fn until_frame(socket: &mut Socket) -> (Vec<Value>, (bool, u64)) {
    let mut texts = Vec::new();
    loop {
        match next(socket).await {
            Got::Text(text) => texts.push(text),
            Got::Frame { keyframe, number } => return (texts, (keyframe, number)),
            Got::Closed(code) => panic!("closed ({code:?}) after {texts:?}"),
        }
    }
}

/// The text frames up to the close, and its code, passing over video frames.
async fn until_closed(socket: &mut Socket) -> (Vec<Value>, Option<u16>) {
    let mut texts = Vec::new();
    loop {
        match next(socket).await {
            Got::Text(text) => texts.push(text),
            Got::Frame { .. } => {}
            Got::Closed(code) => return (texts, code),
        }
    }
}

/// The `resize` lines the helper read.
fn resizes(log: &[String]) -> Vec<(u64, u64)> {
    log.iter()
        .filter_map(|line| line.strip_prefix("stdin "))
        .filter_map(|line| serde_json::from_str::<Value>(line).ok())
        .filter(|order| order["type"] == "resize")
        .map(|order| {
            (
                order["width"].as_u64().unwrap_or_default(),
                order["height"].as_u64().unwrap_or_default(),
            )
        })
        .collect()
}

/// The `resize` lines the helper read, whole.
fn resize_orders(log: &[String]) -> Vec<Value> {
    log.iter()
        .filter_map(|line| line.strip_prefix("stdin "))
        .filter_map(|line| serde_json::from_str::<Value>(line).ok())
        .filter(|order| order["type"] == "resize")
        .collect()
}

/// The `display` frames among `texts`.
fn displays(texts: &[Value]) -> Vec<&Value> {
    texts
        .iter()
        .filter_map(|text| text.get("display"))
        .collect()
}

/// The text frames up to the next `display` frame, and that frame, passing over video frames.
async fn until_display(socket: &mut Socket) -> (Vec<Value>, Value) {
    let mut texts = Vec::new();
    loop {
        match next(socket).await {
            Got::Text(text) => {
                if let Some(display) = text.get("display") {
                    return (texts, display.clone());
                }
                texts.push(text);
            }
            Got::Frame { .. } => {}
            Got::Closed(code) => panic!("closed ({code:?}) after {texts:?}"),
        }
    }
}

fn starts(log: &[String]) -> usize {
    log.iter().filter(|line| line.starts_with("start ")).count()
}

#[tokio::test(flavor = "multi_thread")]
async fn windows_are_listed_and_a_missing_permission_says_which() {
    let world = World::new();
    let client = world.client().await;
    assert!(
        client
            .hello()
            .features
            .iter()
            .any(|offered| offered == FEATURE)
    );
    let windows = client
        .send(ListScreensRequest {})
        .await
        .expect("screens/list")
        .windows;
    let listed: Vec<(u32, &str, u32, u32, bool)> = windows
        .iter()
        .map(|window| {
            (
                window.id,
                window.title.as_str(),
                window.width,
                window.height,
                window.on_screen,
            )
        })
        .collect();
    assert_eq!(
        listed,
        vec![
            (1, "Notes", 800, 600, true),
            (2, "Flood", 800, 600, true),
            (3, "Stubborn", 800, 600, false),
        ]
    );
    assert_eq!(windows[0].bundle_id.as_deref(), Some("com.example.fake"));
    assert!(
        client
            .hello()
            .features
            .iter()
            .any(|offered| offered == DISPLAY_FEATURE)
    );
    assert_eq!(windows[0].scale, 2.0);

    std::fs::write(world.path().join("denied"), "").expect("denied");
    let refused = client
        .send(ListScreensRequest {})
        .await
        .expect_err("refused");
    assert!(
        errors::is(&refused, errors::SCREEN_PERMISSION),
        "{refused:?}"
    );
    assert_eq!(refused.data, Some(json!({"permission": "screenRecording"})));
    let refused = client
        .send(AttachScreenRequest {
            window: 1,
            pid: Some(4001),
            binding: None,
        })
        .await
        .expect_err("refused");
    assert!(
        errors::is(&refused, errors::SCREEN_PERMISSION),
        "{refused:?}"
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn a_host_without_a_helper_has_no_screens() {
    let world = World::with(false);
    let client = world.client().await;
    assert!(
        !client
            .hello()
            .features
            .iter()
            .any(|offered| offered == FEATURE || offered == DISPLAY_FEATURE)
    );
    let refused = client
        .send(ListScreensRequest {})
        .await
        .expect_err("refused");
    assert!(
        errors::is(&refused, errors::SCREENS_UNAVAILABLE),
        "{refused:?}"
    );
    let status = client
        .send(ScreenPermissionsRequest::default())
        .await
        .expect_err("no helper");
    assert!(errors::is(&status, errors::SCREENS_UNAVAILABLE));
    let attach = client
        .send(AttachScreenRequest {
            window: 0,
            pid: None,
            binding: None,
        })
        .await
        .expect_err("no helper");
    assert!(errors::is(&attach, errors::SCREENS_UNAVAILABLE));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_ticket_opens_one_stream_of_a_window_there_is() {
    let world = World::new();
    let client = world.client().await;
    let refused = client
        .send(AttachScreenRequest {
            window: 9,
            pid: Some(4009),
            binding: None,
        })
        .await
        .expect_err("no window 9");
    assert!(errors::is(&refused, errors::UNKNOWN_WINDOW), "{refused:?}");

    let mut stream = world.stream("not-a-ticket", (800, 600), &[]).await;
    assert!(matches!(
        next(&mut stream).await,
        Got::Closed(Some(CLOSE_TICKET))
    ));

    let ticket = world.ticket(&client, 1).await;
    let mut stream = world.stream(&ticket, (800, 600), &[]).await;
    let (texts, first) = until_frame(&mut stream).await;
    assert_eq!(texts[0]["codec"], "hevc");
    assert_eq!(texts[0]["window"]["id"], 1);
    assert_eq!(texts[0]["window"]["title"], "Notes");
    assert!(
        texts
            .iter()
            .any(|text| text["format"]["codec"] == "hvc1.1.6.L93.B0"
                && text["format"]["width"] == 800
                && text["format"]["description"] == "AAECAw=="),
        "{texts:?}"
    );
    assert!(
        texts.iter().any(|text| text["window"]["scale"] == 2.0),
        "{texts:?}"
    );
    assert_eq!(first, (true, 0));

    // Used once.
    let mut again = world.stream(&ticket, (800, 600), &[]).await;
    assert!(matches!(
        next(&mut again).await,
        Got::Closed(Some(CLOSE_TICKET))
    ));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_window_is_captured_in_the_codec_its_first_stream_chose() {
    let world = World::new();
    let client = world.client().await;
    let mut first = world
        .stream(&world.ticket(&client, 1).await, (800, 600), &["h264"])
        .await;
    let (texts, _) = until_frame(&mut first).await;
    assert_eq!(texts[0]["codec"], "h264");
    assert!(
        texts
            .iter()
            .any(|text| text["format"]["codec"] == "avc1.640028"),
        "{texts:?}"
    );
    assert!(world.log(1)[0].ends_with(" h264"), "{:?}", world.log(1));

    // A client that decodes only HEVC can't join it.
    let mut other = world
        .stream(&world.ticket(&client, 1).await, (800, 600), &["hevc"])
        .await;
    let (texts, code) = until_closed(&mut other).await;
    assert!(
        texts[0]["error"]["message"]
            .as_str()
            .is_some_and(|message| message.contains("h264")),
        "{texts:?}"
    );
    assert_eq!(code, Some(CLOSE_FAILED));
}

#[tokio::test(flavor = "multi_thread")]
async fn one_capture_serves_every_stream_of_a_window_and_stops_with_the_last() {
    let world = World::new();
    let client = world.client().await;
    let mut first = world
        .stream(&world.ticket(&client, 1).await, (800, 600), &[])
        .await;
    let (_, frame) = until_frame(&mut first).await;
    assert_eq!(frame, (true, 0));
    for number in 1..=3 {
        assert!(matches!(
            next(&mut first).await,
            Got::Frame { keyframe: false, number: got } if got == number
        ));
    }

    // A stream that joins gets the latest FORMAT, then waits for the keyframe the Host asks for.
    let mut second = world
        .stream(&world.ticket(&client, 1).await, (800, 600), &[])
        .await;
    let (texts, frame) = until_frame(&mut second).await;
    assert!(
        texts.iter().any(|text| text["format"]["width"] == 800),
        "{texts:?}"
    );
    assert_eq!(frame, (true, 4));
    assert!(matches!(
        next(&mut first).await,
        Got::Frame {
            keyframe: true,
            number: 4
        }
    ));
    let log = world
        .log_until(1, |log| {
            log.iter()
                .any(|line| line.starts_with("stdin ") && line.contains("keyframe"))
        })
        .await;
    assert_eq!(starts(&log), 1, "{log:#?}");

    // The capture runs while one stream is left, and stops once none is.
    second.close(None).await.expect("closed");
    drop(second);
    first.close(None).await.expect("closed");
    drop(first);
    let log = world
        .log_until(1, |log| log.iter().any(|line| line.starts_with("exit ")))
        .await;
    assert!(stopped(&log), "{log:#?}");
    assert_eq!(starts(&log), 1, "{log:#?}");

    // Another stream starts it again.
    let mut third = world
        .stream(&world.ticket(&client, 1).await, (800, 600), &[])
        .await;
    let (_, frame) = until_frame(&mut third).await;
    assert_eq!(frame, (true, 0));
    assert_eq!(starts(&world.log(1)), 2);
}

#[tokio::test(flavor = "multi_thread")]
async fn the_stream_that_acted_last_sets_the_size_which_reaches_the_helper_once() {
    let world = World::new();
    let client = world.client().await;
    let mut first = world
        .stream(&world.ticket(&client, 1).await, (800, 600), &[])
        .await;
    until_frame(&mut first).await;
    let mut second = world
        .stream(&world.ticket(&client, 1).await, (800, 600), &[])
        .await;
    until_frame(&mut second).await;
    assert!(world.log(1)[0].contains(" 800x600 "), "{:?}", world.log(1));

    send(
        &mut second,
        json!({"resize": {"width": 640, "height": 360}}),
    )
    .await;
    world.log_until(1, |log| resizes(log) == [(640, 360)]).await;
    // The same size again changes nothing; another does.
    send(&mut first, json!({"resize": {"width": 640, "height": 360}})).await;
    send(&mut first, json!({"resize": {"width": 320, "height": 180}})).await;
    let log = world.log_until(1, |log| resizes(log).len() >= 2).await;
    assert_eq!(resizes(&log), [(640, 360), (320, 180)]);
    // The new FORMAT reaches every stream.
    loop {
        if let Got::Text(text) = next(&mut second).await
            && text["format"]["width"] == 320
        {
            break;
        }
    }

    // When the stream that set it leaves, the one that acted before it sets it again.
    first.close(None).await.expect("closed");
    drop(first);
    let log = world.log_until(1, |log| resizes(log).len() >= 3).await;
    assert_eq!(resizes(&log), [(640, 360), (320, 180), (640, 360)]);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_slow_stream_drops_deltas_and_starts_again_at_a_keyframe_without_holding_up_a_fast_one() {
    let world = World::new();
    let client = world.client().await;
    let mut fast = world
        .stream(&world.ticket(&client, 2).await, (800, 600), &[])
        .await;
    until_frame(&mut fast).await;
    // The slow one joins and reads nothing while the flood comes.
    let mut slow = world
        .stream(&world.ticket(&client, 2).await, (800, 600), &[])
        .await;

    // The fast one sees the flood through: 300 deltas after the first four frames.
    let mut fast_frames = Vec::new();
    while fast_frames.last().is_none_or(|(_, number)| *number < 303) {
        if let Got::Frame { keyframe, number } = next(&mut fast).await {
            fast_frames.push((keyframe, number));
        }
    }
    assert_resumes_at_keyframes(&fast_frames);

    // The slow one dropped what it couldn't take, and starts again at a keyframe it asked for
    // once it had sent what was left.
    let mut slow_frames: Vec<(bool, u64)> = Vec::new();
    loop {
        if let Got::Frame { keyframe, number } = next(&mut slow).await {
            let gap = slow_frames
                .last()
                .is_some_and(|(_, last)| number != last + 1);
            slow_frames.push((keyframe, number));
            if gap {
                break;
            }
        }
    }
    assert!(slow_frames[0].0, "it starts at a keyframe: {slow_frames:?}");
    assert_resumes_at_keyframes(&slow_frames);
}

/// Every frame after a gap is a keyframe.
fn assert_resumes_at_keyframes(frames: &[(bool, u64)]) {
    for pair in frames.windows(2) {
        let [(_, before), (keyframe, after)] = pair else {
            continue;
        };
        assert!(
            *after == before + 1 || *keyframe,
            "{after} follows {before} without a keyframe: {frames:?}"
        );
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_captures_failing_closes_its_streams_and_the_next_stream_starts_another() {
    let world = World::new();
    let client = world.client().await;
    let mut stream = world
        .stream(&world.ticket(&client, 1).await, (800, 600), &[])
        .await;
    until_frame(&mut stream).await;
    world.order(1, "exit");
    let (texts, code) = until_closed(&mut stream).await;
    assert_eq!(
        texts.last(),
        Some(&json!({"error": {"message": "the fake failed"}}))
    );
    assert_eq!(code, Some(CLOSE_FAILED));
    world.withdraw(1, "exit");

    let mut stream = world
        .stream(&world.ticket(&client, 1).await, (800, 600), &[])
        .await;
    let (_, frame) = until_frame(&mut stream).await;
    assert_eq!(frame, (true, 0));
    assert_eq!(starts(&world.log(1)), 2);

    // Its window closing closes them too.
    world.order(1, "close");
    let (texts, code) = until_closed(&mut stream).await;
    assert_eq!(texts.last(), Some(&json!({"closed": {}})));
    assert_eq!(code, Some(CLOSE_CLOSED));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_capture_that_wont_stop_is_given_up_on_and_the_helper_and_its_others_go_on() {
    let world = World::new();
    let client = world.client().await;
    let mut notes = world
        .stream(&world.ticket(&client, 1).await, (800, 600), &[])
        .await;
    until_frame(&mut notes).await;
    let mut stubborn = world
        .stream(&world.ticket(&client, 3).await, (800, 600), &[])
        .await;
    until_frame(&mut stubborn).await;
    stubborn.close(None).await.expect("closed");
    drop(stubborn);
    world.log_until(3, stopped).await;

    // Past the Host's wait for it, which kills nothing: the other window streams on.
    tokio::time::sleep(Duration::from_millis(2500)).await;
    keyframe(&mut notes).await;
    let mut again = world
        .stream(&world.ticket(&client, 3).await, (800, 600), &[])
        .await;
    let (_, frame) = until_frame(&mut again).await;
    assert_eq!(frame, (true, 0));
    assert_eq!(starts(&world.log(3)), 2);
    assert_eq!(serves(&world), 1);
}

#[tokio::test(flavor = "multi_thread")]
async fn two_windows_are_captured_at_once_and_one_ending_leaves_the_other_streaming() {
    let world = World::new();
    let client = world.client().await;
    let mut notes = world
        .stream(&world.ticket(&client, 1).await, (800, 600), &[])
        .await;
    until_frame(&mut notes).await;
    let mut stubborn = world
        .stream(&world.ticket(&client, 3).await, (800, 600), &[])
        .await;
    until_frame(&mut stubborn).await;
    // One helper runs both.
    assert_eq!(serves(&world), 1);
    assert_eq!(pid(&world.log(1)), pid(&world.log(3)));

    // A window closing ends its capture alone.
    world.order(1, "close");
    let (texts, code) = until_closed(&mut notes).await;
    assert_eq!(texts.last(), Some(&json!({"closed": {}})));
    assert_eq!(code, Some(CLOSE_CLOSED));
    world.withdraw(1, "close");
    keyframe(&mut stubborn).await;

    // So does one failing.
    let mut notes = world
        .stream(&world.ticket(&client, 1).await, (800, 600), &[])
        .await;
    until_frame(&mut notes).await;
    world.order(1, "exit");
    let (_, code) = until_closed(&mut notes).await;
    assert_eq!(code, Some(CLOSE_FAILED));
    world.withdraw(1, "exit");
    keyframe(&mut stubborn).await;

    // And one whose last stream leaves.
    let mut notes = world
        .stream(&world.ticket(&client, 1).await, (800, 600), &[])
        .await;
    until_frame(&mut notes).await;
    notes.close(None).await.expect("closed");
    drop(notes);
    world
        .log_until(1, |log| log.last().is_some_and(|line| line == "exit 0"))
        .await;
    keyframe(&mut stubborn).await;
    assert_eq!(starts(&world.log(1)), 3);
    assert_eq!(starts(&world.log(3)), 1);
    assert_eq!(serves(&world), 1);
}

#[tokio::test(flavor = "multi_thread")]
async fn windows_are_listed_while_one_is_captured_without_disturbing_it() {
    let world = World::new();
    let client = world.client().await;
    let mut stream = world
        .stream(&world.ticket(&client, 1).await, (800, 600), &[])
        .await;
    until_frame(&mut stream).await;
    for _ in 0..2 {
        let windows = client
            .send(ListScreensRequest {})
            .await
            .expect("screens/list")
            .windows;
        assert_eq!(windows.len(), 3);
        keyframe(&mut stream).await;
    }
    let lists = std::fs::read_to_string(world.path().join("serve.log"))
        .unwrap_or_default()
        .lines()
        .filter(|line| *line == "list")
        .count();
    // The attach listed once too, for the window it named.
    assert_eq!(lists, 3);
    assert_eq!(serves(&world), 1);
    assert_eq!(starts(&world.log(1)), 1);
}

#[tokio::test(flavor = "multi_thread")]
async fn the_helper_dying_ends_every_stream_and_the_next_attach_starts_another() {
    let world = World::new();
    let client = world.client().await;
    let mut notes = world
        .stream(&world.ticket(&client, 1).await, (800, 600), &[])
        .await;
    until_frame(&mut notes).await;
    let mut stubborn = world
        .stream(&world.ticket(&client, 3).await, (800, 600), &[])
        .await;
    until_frame(&mut stubborn).await;

    std::fs::write(world.path().join("die"), "").expect("an order");
    for stream in [&mut notes, &mut stubborn] {
        let (texts, code) = until_closed(stream).await;
        let message = texts
            .last()
            .and_then(|text| text["error"]["message"].as_str());
        assert!(
            message.is_some_and(|message| message.starts_with("weave-screen stopped")),
            "{texts:?}"
        );
        assert_eq!(code, Some(CLOSE_FAILED));
    }

    // The next attach lists and captures through another helper.
    let mut stream = world
        .stream(&world.ticket(&client, 1).await, (800, 600), &[])
        .await;
    let (_, frame) = until_frame(&mut stream).await;
    assert_eq!(frame, (true, 0));
    assert_eq!(serves(&world), 2);
    let log = world.log(1);
    let pids: Vec<&str> = log
        .iter()
        .filter_map(|line| line.strip_prefix("start "))
        .filter_map(|rest| rest.split(' ').next())
        .collect();
    assert_eq!(pids.len(), 2, "{log:#?}");
    assert_ne!(pids[0], pids[1], "{log:#?}");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_stopping_host_lets_the_helper_finish() {
    let world = World::new();
    let client = world.client().await;
    let mut stream = world
        .stream(&world.ticket(&client, 1).await, (800, 600), &[])
        .await;
    until_frame(&mut stream).await;

    world.daemon.shutdown().await;

    // The helper ended by itself, its stdin closed, with its captures stopped: not killed.
    let log = std::fs::read_to_string(world.path().join("serve.log")).unwrap_or_default();
    assert!(log.lines().any(|line| line == "exit 0"), "{log}");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_window_asked_onto_a_display_of_its_own_is_captured_there_and_its_streams_hear_where() {
    let world = World::new();
    let client = world.client().await;
    let mut stream = world
        .own_display(&world.ticket(&client, 1).await, (800, 600), 2.0)
        .await;
    let (texts, frame) = until_frame(&mut stream).await;
    assert_eq!(frame, (true, 0));
    let log = world.log(1);
    assert!(log[0].ends_with(" 800x600 hevc display scale 2"), "{log:?}");
    // After `Opened`, before the FORMAT and the first frame.
    assert!(texts[0].get("codec").is_some(), "{texts:?}");
    assert_eq!(
        displays(&texts),
        [&json!({
            "virtual": true, "id": 101, "width": 800, "height": 660, "scale": 2.0,
            "windowWidth": 400, "windowHeight": 300, "fitted": true,
        })]
    );

    // The scale goes with a resize, only when the size or the scale changed.
    send(
        &mut stream,
        json!({"resize": {"width": 640, "height": 360, "scale": 2.0}}),
    )
    .await;
    send(
        &mut stream,
        json!({"resize": {"width": 640, "height": 360, "scale": 2.0}}),
    )
    .await;
    send(
        &mut stream,
        json!({"resize": {"width": 640, "height": 360}}),
    )
    .await;
    send(
        &mut stream,
        json!({"resize": {"width": 640, "height": 360, "scale": 1.0}}),
    )
    .await;
    // Beyond what the helper takes, held there.
    send(
        &mut stream,
        json!({"resize": {"width": 640, "height": 360, "scale": 9.0}}),
    )
    .await;
    let log = world
        .log_until(1, |log| resize_orders(log).len() >= 3)
        .await;
    assert_eq!(
        resize_orders(&log),
        [
            json!({"type": "resize", "width": 640, "height": 360, "scale": 2.0}),
            json!({"type": "resize", "width": 640, "height": 360, "scale": 1.0}),
            json!({"type": "resize", "width": 640, "height": 360, "scale": 4.0}),
        ]
    );
    let (_, display) = until_display(&mut stream).await;
    assert_eq!(display["width"], 640, "{display}");
    assert_eq!(display["windowWidth"], 320, "{display}");
    let (_, display) = until_display(&mut stream).await;
    assert_eq!(display["scale"], 1.0, "{display}");
    assert_eq!(display["windowWidth"], 640, "{display}");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_stream_that_joins_gets_the_display_that_runs_whatever_it_asked() {
    let world = World::new();
    let client = world.client().await;
    let mut first = world
        .own_display(&world.ticket(&client, 1).await, (800, 600), 2.0)
        .await;
    until_frame(&mut first).await;
    send(
        &mut first,
        json!({"resize": {"width": 640, "height": 360, "scale": 2.0}}),
    )
    .await;
    let (_, display) = until_display(&mut first).await;
    assert_eq!(display["width"], 640, "{display}");

    // One that didn't ask joins it as it runs, and hears the latest after `Opened`.
    let mut second = world
        .stream(&world.ticket(&client, 1).await, (640, 360), &[])
        .await;
    let (texts, frame) = until_frame(&mut second).await;
    assert!(frame.0, "{frame:?}");
    assert!(texts[0].get("codec").is_some(), "{texts:?}");
    assert_eq!(texts[1]["display"]["width"], 640, "{texts:?}");
    assert_eq!(displays(&texts).len(), 1, "{texts:?}");
    assert_eq!(starts(&world.log(1)), 1);

    // The first viewer's choice wins. Only the viewer that asked to move the
    // window needs an explanation when it stays on its original display.
    let world = World::new();
    let client = world.client().await;
    let mut plain = world
        .stream(&world.ticket(&client, 1).await, (800, 600), &[])
        .await;
    until_frame(&mut plain).await;
    let mut asking = world
        .own_display(&world.ticket(&client, 1).await, (800, 600), 2.0)
        .await;
    let (texts, frame) = until_frame(&mut asking).await;
    assert!(frame.0, "{frame:?}");
    let placed = displays(&texts);
    assert_eq!(placed.len(), 1, "{texts:?}");
    assert_eq!(placed[0]["virtual"], false);
    assert!(
        placed[0]["reason"]
            .as_str()
            .is_some_and(|reason| reason.contains("Another view"))
    );
    // Both viewers see the same new keyframe. The original viewer should
    // never see the other viewer's placement warning.
    loop {
        let (updates, received) = until_frame(&mut plain).await;
        assert!(displays(&updates).is_empty(), "{updates:?}");
        if received.0 {
            assert_eq!(received, frame);
            break;
        }
    }
    let log = world.log(1);
    assert_eq!(starts(&log), 1, "{log:?}");
    assert!(!log[0].contains("display"), "{log:?}");
    assert!(resizes(&log).is_empty(), "{log:?}");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_window_that_stays_where_it_is_says_why_and_streams_on() {
    let world = World::new();
    world.order(1, "fallback");
    let client = world.client().await;
    let mut stream = world
        .own_display(&world.ticket(&client, 1).await, (800, 600), 2.0)
        .await;
    let (texts, frame) = until_frame(&mut stream).await;
    assert_eq!(frame, (true, 0));
    assert_eq!(
        displays(&texts),
        [&json!({
            "virtual": false,
            "reason": "The fake keeps the window where it is, as it was told to.",
        })]
    );
    for number in 1..=3 {
        assert!(matches!(
            next(&mut stream).await,
            Got::Frame { keyframe: false, number: got } if got == number
        ));
    }
    send(
        &mut stream,
        json!({"resize": {"width": 640, "height": 360, "scale": 2.0}}),
    )
    .await;
    loop {
        match next(&mut stream).await {
            Got::Text(text) if text["format"]["width"] == 640 => break,
            Got::Closed(code) => panic!("closed ({code:?})"),
            _ => {}
        }
    }
    assert!(matches!(
        next(&mut stream).await,
        Got::Frame { keyframe: true, .. }
    ));
}

#[tokio::test(flavor = "multi_thread")]
async fn an_open_of_the_old_shape_asks_for_no_display_and_sends_no_scale() {
    let world = World::new();
    let client = world.client().await;
    let mut stream = world
        .stream(&world.ticket(&client, 1).await, (800, 600), &[])
        .await;
    let (texts, _) = until_frame(&mut stream).await;
    assert!(displays(&texts).is_empty(), "{texts:?}");
    send(
        &mut stream,
        json!({"resize": {"width": 640, "height": 360, "scale": 2.0}}),
    )
    .await;
    send(
        &mut stream,
        json!({"resize": {"width": 640, "height": 360, "scale": 1.0}}),
    )
    .await;
    send(
        &mut stream,
        json!({"resize": {"width": 320, "height": 180}}),
    )
    .await;
    let log = world
        .log_until(1, |log| resize_orders(log).len() >= 2)
        .await;
    assert!(log[0].ends_with(" 800x600 hevc"), "{log:?}");
    assert_eq!(
        resize_orders(&log),
        [
            json!({"type": "resize", "width": 640, "height": 360}),
            json!({"type": "resize", "width": 320, "height": 180}),
        ]
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn a_capture_putting_its_window_back_takes_its_time_without_holding_up_another() {
    let world = World::new();
    world.order(1, "linger");
    let client = world.client().await;
    let mut stubborn = world
        .stream(&world.ticket(&client, 3).await, (800, 600), &[])
        .await;
    until_frame(&mut stubborn).await;

    // The fake takes 3 s to stop, as a helper putting its window back from its own display does.
    let mut stream = world
        .own_display(&world.ticket(&client, 1).await, (800, 600), 2.0)
        .await;
    until_frame(&mut stream).await;
    stream.close(None).await.expect("closed");
    drop(stream);
    world
        .log_until(1, |log| log.contains(&"lingering".to_owned()))
        .await;
    keyframe(&mut stubborn).await;
    let log = world
        .log_until(1, |log| log.iter().any(|line| line.starts_with("exit ")))
        .await;
    assert!(log.contains(&"exit 0".to_owned()), "{log:#?}");
    keyframe(&mut stubborn).await;
    assert_eq!(serves(&world), 1);
}

/// Whether the helper told the capture whose log this is to stop.
fn stopped(log: &[String]) -> bool {
    log.iter().any(|line| line == r#"stdin {"type":"stop"}"#)
}

/// The helper's pid, as the first `start` line of a window's log has it.
fn pid(log: &[String]) -> String {
    log.iter()
        .find_map(|line| line.strip_prefix("start "))
        .and_then(|rest| rest.split(' ').next())
        .unwrap_or_default()
        .to_owned()
}

/// How many helpers the Host has started.
fn serves(world: &World) -> usize {
    std::fs::read_to_string(world.path().join("serve.log"))
        .unwrap_or_default()
        .lines()
        .filter(|line| line.starts_with("serve "))
        .count()
}

/// Asks for a keyframe and waits for it: the capture still runs.
async fn keyframe(socket: &mut Socket) {
    send(socket, json!({"keyframe": {}})).await;
    loop {
        match next(socket).await {
            Got::Frame { keyframe: true, .. } => return,
            Got::Closed(code) => panic!("closed ({code:?}) while waiting for a keyframe"),
            _ => {}
        }
    }
}

/// A stream that asks for the window's surfaces (the local path), as the Mac's app does on its
/// own Host.
async fn surfaces(world: &World, ticket: &str) -> Socket {
    world
        .open(json!({
            "ticket": ticket,
            "size": {"width": 800, "height": 600},
            "codecs": ["hevc"],
            "surfaces": true,
        }))
        .await
}

/// The `encode` lines the helper read, as their `on`.
fn encodes(log: &[String]) -> Vec<bool> {
    log.iter()
        .filter_map(|line| line.strip_prefix("stdin "))
        .filter_map(|line| serde_json::from_str::<Value>(line).ok())
        .filter(|order| order["type"] == "encode")
        .map(|order| order["on"].as_bool().unwrap_or_default())
        .collect()
}

#[tokio::test(flavor = "multi_thread")]
async fn a_stream_that_asks_for_surfaces_is_told_where_and_the_helper_encodes_only_for_others() {
    let world = World::new();
    let client = world.client().await;
    let mut local = surfaces(&world, &world.ticket(&client, 1).await).await;
    let Got::Text(opened) = next(&mut local).await else {
        panic!("Opened first");
    };
    assert_eq!(opened["window"]["id"], 1);
    let Got::Text(window) = next(&mut local).await else {
        panic!("the window's description");
    };
    assert!(window.get("window").is_some(), "{window}");
    let Got::Text(offered) = next(&mut local).await else {
        panic!("where the surfaces are");
    };
    assert!(
        offered["surfaces"]["service"]
            .as_str()
            .is_some_and(|service| service.starts_with("com.veezee.weave.screen.surfaces."))
    );
    // The helper started without encoding: only this stream shows the window.
    let log = world.log_until(1, |log| starts(log) == 1).await;
    assert!(log[0].ends_with(" 800x600 hevc no-encode"), "{log:?}");

    // A stream that decodes joins: the helper encodes for it, and it starts at a keyframe.
    let mut remote = world
        .stream(&world.ticket(&client, 1).await, (800, 600), &["hevc"])
        .await;
    let (texts, (keyframe, _)) = until_frame(&mut remote).await;
    assert!(keyframe);
    assert!(
        texts.iter().all(|text| text.get("surfaces").is_none()),
        "{texts:?}"
    );
    world.log_until(1, |log| encodes(log) == [true]).await;

    // It leaves: the helper stops encoding, and the capture runs on for the surfaces.
    remote.close(None).await.expect("closed");
    drop(remote);
    world
        .log_until(1, |log| encodes(log) == [true, false])
        .await;

    // Nothing the helper encoded reached the stream that asked for surfaces.
    local.close(None).await.expect("closed");
    let (texts, _) = until_closed(&mut local).await;
    assert!(
        texts.iter().all(|text| text.get("format").is_none()),
        "{texts:?}"
    );
    let log = world
        .log_until(1, |log| log.iter().any(|line| line.starts_with("exit ")))
        .await;
    assert_eq!(starts(&log), 1, "{log:#?}");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_stream_that_joins_a_running_capture_for_surfaces_is_told_where_without_a_keyframe() {
    let world = World::new();
    let client = world.client().await;
    let mut remote = world
        .stream(&world.ticket(&client, 1).await, (800, 600), &["hevc"])
        .await;
    until_frame(&mut remote).await;
    let mut local = surfaces(&world, &world.ticket(&client, 1).await).await;
    let mut texts = Vec::new();
    while texts.len() < 2 {
        match next(&mut local).await {
            Got::Text(text) => texts.push(text),
            got => panic!("only text, not {got:?}"),
        }
    }
    assert!(
        texts[1]["surfaces"]["service"]
            .as_str()
            .is_some_and(|service| service.starts_with("com.veezee.weave.screen.surfaces."))
    );
    // No keyframe was asked for it, and the helper still encodes for the other.
    let log = world.log(1);
    assert!(
        !log.iter().any(|line| line.contains("keyframe")),
        "{log:#?}"
    );
    assert!(encodes(&log).is_empty(), "{log:#?}");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_surface_viewer_can_request_encoded_video_without_restarting_the_desktop() {
    let world = World::new();
    let client = world.client().await;
    let open = |ticket: String| {
        json!({
            "ticket": ticket, "size": {"width": 800, "height": 600},
            "ownDisplay": true, "surfaces": true, "scale": 2.0
        })
    };
    let mut first = world.open(open(world.ticket(&client, 0).await)).await;
    assert!(update(&mut first, "surfaces").await["service"].is_string());
    until_control_only(&mut first, "desktop").await;
    send(&mut first, json!({"bring":{"window":1,"pid":4001}})).await;
    assert_eq!(
        until_control_only(&mut first, "desktop").await["windows"],
        json!([1])
    );
    assert_eq!(
        until_control_only(&mut first, "input").await["available"],
        true
    );

    let mut second = world.open(open(world.ticket(&client, 0).await)).await;
    assert!(until_control_only(&mut second, "surfaces").await["service"].is_string());
    assert_eq!(
        until_control_only(&mut second, "desktop").await["windows"],
        json!([1])
    );
    assert!(encodes(&world.log(0)).is_empty());
    send(&mut first, json!({"keyframe":{}})).await;
    let (messages, (keyframe, _)) = until_frame(&mut first).await;
    assert!(keyframe);
    assert!(messages.iter().any(|event| event.get("format").is_some()));
    // A private reply after encoding started proves no video leaked to this viewer.
    send(&mut second, json!({"focus":{"focused":true}})).await;
    assert_eq!(
        until_control_only(&mut second, "control").await["focused"],
        true
    );

    // The second viewer gets the existing encoder's format before its first keyframe.
    send(&mut second, json!({"keyframe":{}})).await;
    let (messages, (keyframe, _)) = until_frame(&mut second).await;
    assert!(keyframe);
    assert!(messages.iter().any(|event| event.get("format").is_some()));
    send(&mut second, json!({"restore":{}})).await;
    assert_eq!(update(&mut first, "desktop").await["windows"], json!([]));
    let log = world.log(0);
    assert_eq!(starts(&log), 1);
    assert_eq!(encodes(&log), [true]);
    assert!(!stopped(&log));
}

/// Wait for a control-plane update on a native surface stream. Neither decoder
/// configuration nor video should arrive until this viewer requests a keyframe.
async fn until_control_only(socket: &mut Socket, field: &str) -> Value {
    loop {
        match next(socket).await {
            Got::Text(message) if message.get(field).is_some() => return message[field].clone(),
            Got::Text(message) => assert!(message.get("format").is_none()),
            Got::Frame { .. } => panic!("video reached a native surface viewer"),
            Got::Closed(code) => panic!("closed ({code:?}) before {field}"),
        }
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_helper_that_offers_no_surfaces_sends_frames_to_the_stream_that_asked() {
    let world = World::new();
    world.order(1, "nosurfaces");
    let client = world.client().await;
    let mut local = surfaces(&world, &world.ticket(&client, 1).await).await;
    let (texts, (keyframe, _)) = until_frame(&mut local).await;
    assert!(keyframe);
    assert!(
        texts.iter().any(|text| text.get("format").is_some()),
        "{texts:?}"
    );
    assert!(
        texts.iter().all(|text| text.get("surfaces").is_none()),
        "{texts:?}"
    );
    world.log_until(1, |log| encodes(log) == [true]).await;
}

/// The input lines the helper read, whole, in order.
fn inputs(log: &[String]) -> Vec<Value> {
    log.iter()
        .filter_map(|line| line.strip_prefix("stdin "))
        .filter_map(|line| serde_json::from_str::<Value>(line).ok())
        .filter(|order| {
            ["pointer", "scroll", "key", "text", "focus"]
                .contains(&order["type"].as_str().unwrap_or_default())
        })
        .collect()
}

/// The `input` frames among `texts`.
fn input_states(texts: &[Value]) -> Vec<&Value> {
    texts.iter().filter_map(|text| text.get("input")).collect()
}

#[tokio::test(flavor = "multi_thread")]
async fn a_streams_input_reaches_the_helper_as_its_lines() {
    let world = World::new();
    let client = world.client().await;
    assert!(
        client
            .hello()
            .features
            .iter()
            .any(|offered| offered == INPUT_FEATURE)
    );
    let mut socket = world
        .stream(&world.ticket(&client, 1).await, (800, 600), &["hevc"])
        .await;
    let (texts, _) = until_frame(&mut socket).await;
    assert_eq!(input_states(&texts), [&json!({"available": true})]);

    for message in [
        json!({"focus": {"focused": true}}),
        json!({"pointer": {"action": "down", "x": 0.25, "y": 0.5, "clicks": 1}}),
        json!({"pointer": {"action": "move", "x": 1.2, "y": 0.5}}),
        json!({"pointer": {"action": "up", "x": 0.3, "y": 0.5, "button": "right", "clicks": 1, "modifiers": ["shift"]}}),
        // Too far off the picture, and a scroll of no distance: dropped.
        json!({"pointer": {"action": "down", "x": 9, "y": 0.5}}),
        json!({"scroll": {"x": 0.5, "y": 0.5}}),
        json!({"scroll": {"x": 0.5, "y": 0.5, "dy": 0.25, "phase": "changed"}}),
        json!({"key": {"action": "press", "code": "KeyC", "modifiers": ["command"]}}),
        json!({"text": {"text": "héllo\n"}}),
        json!({"focus": {"focused": false}}),
    ] {
        send(&mut socket, message).await;
    }
    let log = world.log_until(1, |log| inputs(log).len() == 8).await;
    assert_eq!(
        inputs(&log),
        vec![
            json!({"type": "focus", "focused": true}),
            json!({"type": "pointer", "action": "down", "x": 0.25, "y": 0.5, "button": "left", "clicks": 1, "modifiers": []}),
            json!({"type": "pointer", "action": "move", "x": 1.0, "y": 0.5, "button": "left", "modifiers": []}),
            json!({"type": "pointer", "action": "up", "x": 0.3, "y": 0.5, "button": "right", "clicks": 1, "modifiers": ["shift"]}),
            json!({"type": "scroll", "x": 0.5, "y": 0.5, "dx": 0.0, "dy": 0.25, "phase": "changed", "modifiers": []}),
            json!({"type": "key", "action": "press", "code": "KeyC", "repeat": false, "modifiers": ["command"]}),
            json!({"type": "text", "text": "héllo\n"}),
            json!({"type": "focus", "focused": false}),
        ]
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn a_window_that_takes_no_input_says_why_to_every_stream() {
    let world = World::new();
    world.order(1, "noinput");
    let client = world.client().await;
    let mut first = world
        .stream(&world.ticket(&client, 1).await, (800, 600), &["hevc"])
        .await;
    let (texts, _) = until_frame(&mut first).await;
    let refused =
        json!({"available": false, "reason": "the fake takes no input, as it was told to"});
    assert_eq!(input_states(&texts), [&refused]);

    // A stream that joins the running capture is told too, before its first frame.
    let mut second = world
        .stream(&world.ticket(&client, 1).await, (800, 600), &["hevc"])
        .await;
    let (texts, (keyframe, _)) = until_frame(&mut second).await;
    assert!(keyframe);
    assert_eq!(input_states(&texts), [&refused]);
    // The capture goes on.
    send(&mut second, json!({"keyframe": {}})).await;
    let (_, (keyframe, _)) = until_frame(&mut second).await;
    assert!(keyframe);
}

/// A particular state update, ignoring video and unrelated notifications.
async fn update(socket: &mut Socket, field: &str) -> Value {
    loop {
        match next(socket).await {
            Got::Text(message) if message.get(field).is_some() => return message[field].clone(),
            Got::Closed(code) => panic!("closed ({code:?}) before {field}"),
            _ => {}
        }
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_window_ticket_names_its_current_owner_and_cannot_select_another_process() {
    let world = World::new();
    let client = world.client().await;
    for pid in [None, Some(0), Some(-1), Some(4002)] {
        client
            .send(AttachScreenRequest {
                window: 1,
                pid,
                binding: None,
            })
            .await
            .expect_err("owner mismatch");
    }
    assert!(world.log(1).is_empty());
    assert!(
        client
            .hello()
            .features
            .iter()
            .any(|name| name == DESKTOP_FEATURE)
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn only_the_owner_socket_cli_can_request_a_permission_prompt() {
    let world = World::new();
    let observer = world.client().await;
    let checked = observer
        .send(ScreenPermissionsRequest::default())
        .await
        .expect("preflight");
    assert!(checked.screen_recording && checked.accessibility);
    let prompt = || ScreenPermissionsRequest { allow_prompt: true };
    let info = |name: &str| ClientInfo {
        name: name.to_owned(),
        version: "0".to_owned(),
    };
    let (in_process, _) = HostConnection::connect(
        world.daemon.connect_in_process(),
        info("weave-cli"),
        ClientCapabilities::default(),
    )
    .await
    .expect("in-process connection");
    assert!(errors::is(
        &in_process.send(prompt()).await.expect_err("no socket"),
        errors::FORBIDDEN
    ));

    let path = world.path().join("host.sock");
    let listener = tokio::net::UnixListener::bind(&path).expect("private socket");
    let daemon = world.daemon.clone();
    let server = tokio::spawn(async move { daemon.serve(listener, None).await });
    let connect = async |name: &str| {
        HostConnection::connect(
            weave_host::socket::connect(&path)
                .await
                .expect("unix socket"),
            info(name),
            ClientCapabilities::default(),
        )
        .await
        .expect("local connection")
        .0
    };
    let app = connect("weave-app").await;
    let cli = connect("weave-cli").await;
    assert!(errors::is(
        &app.send(prompt()).await.expect_err("no prompt for app"),
        errors::FORBIDDEN
    ));
    std::fs::write(world.path().join("denied"), "").expect("deny recording");
    let refused = app
        .send(AttachScreenRequest {
            window: 0,
            pid: None,
            binding: None,
        })
        .await
        .expect_err("no desktop");
    assert!(errors::is(&refused, errors::SCREEN_PERMISSION));
    assert!(
        !cli.send(prompt())
            .await
            .expect("one explicit permission request")
            .screen_recording
    );
    let log = std::fs::read_to_string(world.path().join("serve.log")).expect("helper log");
    assert_eq!(log.lines().filter(|line| *line == "prompt").count(), 1);
    // An unprompted check also protects the explicit CLI command on older helpers.
    assert_eq!(log.lines().filter(|line| *line == "permissions").count(), 3);
    std::fs::write(world.path().join("invalid-permissions"), "").expect("old helper");
    let old = cli.send(prompt()).await.expect_err("upgrade required");
    assert!(errors::is(&old, errors::SCREENS_UNAVAILABLE));
    let log = std::fs::read_to_string(world.path().join("serve.log")).expect("helper log");
    assert_eq!(log.lines().filter(|line| *line == "prompt").count(), 1);
    world.daemon.stop();
    server.await.expect("server shut down");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_legacy_helper_times_out_before_listing_or_capturing_anything() {
    let world = World::new();
    std::fs::write(world.path().join("old-helper"), "").expect("old helper");
    let client = world.client().await;
    let failure = tokio::time::timeout(Duration::from_secs(5), client.send(ListScreensRequest {}))
        .await
        .expect("the non-prompting handshake has a short deadline")
        .expect_err("the prototype cannot safely list");
    assert!(errors::is(&failure, errors::SCREENS_UNAVAILABLE));
    assert!(failure.message.contains("Update weave-screen"));
    assert!(failure.message.contains("restart the Host"));
    let log = std::fs::read_to_string(world.path().join("serve.log")).expect("helper log");
    assert_eq!(log.lines().skip(1).collect::<Vec<_>>(), ["permissions"]);
    // A timed-out request must not prevent later successful permission checks.
    std::fs::remove_file(world.path().join("old-helper")).expect("restored");
    let status = client
        .send(ScreenPermissionsRequest::default())
        .await
        .expect("status");
    assert!(status.screen_recording);
}

#[tokio::test(flavor = "multi_thread")]
async fn invalid_or_denied_permissions_block_lists_tickets_and_previously_issued_tickets() {
    for (flag, code) in [
        ("invalid-permissions", errors::SCREENS_UNAVAILABLE),
        ("denied", errors::SCREEN_PERMISSION),
    ] {
        let world = World::new();
        let client = world.client().await;
        let ticket = world.ticket(&client, 1).await;
        std::fs::write(world.path().join(flag), "").expect("permission fault");
        let list = client
            .send(ListScreensRequest {})
            .await
            .expect_err("list blocked");
        assert!(errors::is(&list, code));
        for window in [0, 1] {
            let denied = client
                .send(AttachScreenRequest {
                    window,
                    pid: (window == 1).then_some(4001),
                    binding: None,
                })
                .await
                .expect_err("ticket blocked");
            assert!(errors::is(&denied, code));
        }
        let mut viewer = world.stream(&ticket, (800, 600), &[]).await;
        let (updates, close) = until_closed(&mut viewer).await;
        assert_eq!(close, Some(CLOSE_FAILED));
        assert_eq!(updates.len(), 1);
        assert_eq!(updates[0]["error"]["message"], list.message);
        let log = std::fs::read_to_string(world.path().join("serve.log")).expect("helper log");
        // Only the first ticket could ask for a listing. No capture or prompt followed.
        assert_eq!(log.lines().filter(|line| *line == "list").count(), 1);
        assert!(!log.lines().any(|line| line == "prompt"));
        assert!(world.log(1).is_empty());
        assert!(world.log(0).is_empty());
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn viewing_without_accessibility_cannot_move_or_control_windows() {
    let world = World::new();
    std::fs::write(world.path().join("noaccessibility"), "").expect("view only");
    let client = world.client().await;
    let status = client
        .send(ScreenPermissionsRequest::default())
        .await
        .expect("preflight");
    assert!(status.screen_recording && !status.accessibility);
    let mut viewer = world
        .stream(&world.ticket(&client, 1).await, (800, 600), &[])
        .await;
    let (initial, _) = until_frame(&mut viewer).await;
    assert_eq!(input_states(&initial)[0]["available"], false);
    send(&mut viewer, json!({"focus":{"focused":true}})).await;
    assert_eq!(update(&mut viewer, "control").await["focused"], false);
    send(&mut viewer, json!({"text":{"text":"ignored"}})).await;
    keyframe(&mut viewer).await;
    assert!(inputs(&world.log(1)).is_empty());

    let mut desktop = world
        .own_display(&world.ticket(&client, 0).await, (800, 600), 2.0)
        .await;
    until_frame(&mut desktop).await;
    send(&mut desktop, json!({"bring":{"window":1,"pid":4001}})).await;
    let reply = update(&mut desktop, "desktop").await;
    assert_eq!(reply["windows"], json!([]));
    assert!(
        reply["error"]
            .as_str()
            .is_some_and(|why| why.contains("Accessibility"))
    );
}

fn app_orders(log: &[String]) -> Vec<Value> {
    log.iter()
        .filter_map(|line| serde_json::from_str::<Value>(line.strip_prefix("stdin ")?).ok())
        .filter(|order| {
            matches!(
                order["type"].as_str(),
                Some("applications" | "openApplication" | "forgetApplications")
            )
        })
        .collect()
}

async fn offered_app(socket: &mut Socket) -> Value {
    send(socket, json!({"applications":{}})).await;
    let reply = update(socket, "applications").await;
    assert!(reply.get("viewer").is_none());
    let app = &reply["items"][0];
    assert_eq!(app["name"], "Notes");
    assert_eq!(app["bundleId"], "com.example.Notes");
    assert!(app["id"].is_string());
    app["id"].clone()
}

#[tokio::test(flavor = "multi_thread")]
async fn desktop_applications_are_private_and_only_the_latest_list_can_launch_once() {
    let world = World::new();
    world.order(0, "apps");
    let client = world.client().await;
    let mut first = world
        .own_display(&world.ticket(&client, 0).await, (800, 600), 2.0)
        .await;
    let (initial, _) = until_frame(&mut first).await;
    assert!(initial.iter().any(|m| m["desktop"]["canOpenApps"] == true));
    assert_eq!(input_states(&initial)[0]["available"], false);
    send(&mut first, json!({"applications":{"viewer":123}})).await;
    keyframe(&mut first).await;
    assert!(app_orders(&world.log(0)).is_empty());
    let old = offered_app(&mut first).await;
    let mut second = world
        .own_display(&world.ticket(&client, 0).await, (800, 600), 2.0)
        .await;
    let (joined, _) = until_frame(&mut second).await;
    assert!(joined.iter().any(|m| m["desktop"]["canOpenApps"] == true));
    assert!(joined.iter().all(|m| m.get("applications").is_none()));
    let other = offered_app(&mut second).await;
    let id = offered_app(&mut first).await;
    assert_ne!(old, id);
    assert_ne!(other, id);
    for invalid in [
        json!({"id":other}),
        json!({"id":old}),
        json!({"id":"../../Notes.app"}),
        json!({"id":id,"viewer":1}),
        json!({"id":id,"path":"/Applications/Notes.app"}),
        json!({"id":id,"args":["ignored"]}),
    ] {
        send(&mut first, json!({"openApplication":invalid})).await;
    }
    keyframe(&mut first).await;
    assert_eq!(app_orders(&world.log(0)).len(), 3);
    let (other_updates, _) = until_frame(&mut second).await;
    assert!(
        other_updates
            .iter()
            .all(|m| m.get("applications").is_none())
    );
    let open = json!({"openApplication":{"id":id}});
    send(&mut first, open.clone()).await;
    send(&mut first, open.clone()).await;
    assert_eq!(
        update(&mut first, "applicationOpened").await,
        json!({"id":id})
    );
    send(&mut first, open).await;
    keyframe(&mut first).await;
    // The managed window is shared. The list, selection and result are not.
    let (other_updates, _) = until_frame(&mut second).await;
    assert!(
        other_updates
            .iter()
            .any(|m| m["desktop"]["windows"] == json!([1]))
    );
    assert!(
        other_updates
            .iter()
            .all(|m| m.get("applications").is_none() && m.get("applicationOpened").is_none())
    );
    let sent = app_orders(&world.log(0));
    assert_eq!(sent.len(), 4, "{sent:?}");
    assert_ne!(sent[0]["viewer"], sent[1]["viewer"]);
    assert_eq!(sent[0], sent[2]);
    assert_eq!(
        sent[3],
        json!({"type":"openApplication","id":id,"viewer":sent[0]["viewer"]})
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn desktop_applications_listing_keeps_control_but_opening_releases_it_before_launch() {
    let world = World::new();
    world.order(0, "apps");
    world.order(0, "appfailure");
    let client = world.client().await;
    let mut viewer = world
        .own_display(&world.ticket(&client, 0).await, (800, 600), 2.0)
        .await;
    until_frame(&mut viewer).await;
    send(&mut viewer, json!({"bring":{"window":1,"pid":4001}})).await;
    assert_eq!(update(&mut viewer, "input").await["available"], true);
    send(&mut viewer, json!({"focus":{"focused":true}})).await;
    assert_eq!(update(&mut viewer, "control").await["focused"], true);
    let id = offered_app(&mut viewer).await;
    send(&mut viewer, json!({"text":{"text":"still in control"}})).await;
    send(&mut viewer, json!({"openApplication":{"id":id}})).await;
    assert_eq!(update(&mut viewer, "control").await["focused"], false);
    let result = update(&mut viewer, "applicationOpened").await;
    assert_eq!(
        result,
        json!({"id":id,"error":"Notes did not open a window."})
    );
    let log = world.log(0);
    assert_eq!(inputs(&log)[1]["text"], "still in control");
    let blur = log
        .iter()
        .position(|line| line.contains("\"focused\":false"))
        .expect("blur");
    let launch = log
        .iter()
        .position(|line| line.contains("openApplication"))
        .expect("launch");
    assert!(blur < launch);
}

#[tokio::test(flavor = "multi_thread")]
async fn desktop_applications_require_a_ready_permitted_desktop_and_a_current_helper() {
    let world = World::new();
    let client = world.client().await;
    for window in [1, 0] {
        let mut viewer = world
            .own_display(&world.ticket(&client, window).await, (800, 600), 2.0)
            .await;
        let (initial, _) = until_frame(&mut viewer).await;
        assert!(
            initial
                .iter()
                .all(|m| m["desktop"].get("canOpenApps").is_none())
        );
        send(&mut viewer, json!({"applications":{}})).await;
        send(
            &mut viewer,
            json!({"openApplication":{"id":"a347cd4f-2e0d-4a01-b012-1234567890ab"}}),
        )
        .await;
        keyframe(&mut viewer).await;
        assert!(app_orders(&world.log(window)).is_empty());
    }

    let world = World::new();
    world.order(0, "apps");
    world.order(0, "noinput");
    let client = world.client().await;
    let mut viewer = world
        .own_display(&world.ticket(&client, 0).await, (800, 600), 2.0)
        .await;
    until_frame(&mut viewer).await;
    send(&mut viewer, json!({"applications":{}})).await;
    keyframe(&mut viewer).await;
    assert!(app_orders(&world.log(0)).is_empty());
    world.withdraw(0, "noinput");
    world.order(0, "ready");
    assert_eq!(update(&mut viewer, "desktop").await["canOpenApps"], true);
    let id = offered_app(&mut viewer).await;
    world.order(0, "staleinput");
    send(&mut viewer, json!({"resize":{"width":960,"height":640}})).await;
    assert_ne!(update(&mut viewer, "desktop").await["canOpenApps"], true);
    assert_eq!(update(&mut viewer, "display").await["width"], 960);
    until_frame(&mut viewer).await;
    assert_ne!(update(&mut viewer, "desktop").await["canOpenApps"], true);
    send(&mut viewer, json!({"applications":{}})).await;
    keyframe(&mut viewer).await;
    world.order(0, "ready");
    assert_eq!(update(&mut viewer, "desktop").await["canOpenApps"], true);
    send(&mut viewer, json!({"openApplication":{"id":id}})).await;
    keyframe(&mut viewer).await;
    let sent = app_orders(&world.log(0));
    assert_eq!(sent.len(), 2);
    assert_eq!(sent[1]["type"], "forgetApplications");
}

#[tokio::test(flavor = "multi_thread")]
async fn desktop_applications_cancel_pending_requests_on_restore_revocation_and_disconnect() {
    let world = World::new();
    world.order(0, "apps");
    world.order(0, "badapps");
    let client = world.client().await;
    let mut viewer = world
        .own_display(&world.ticket(&client, 0).await, (800, 600), 2.0)
        .await;
    until_frame(&mut viewer).await;
    send(&mut viewer, json!({"applications":{}})).await;
    let bad = update(&mut viewer, "applications").await;
    assert_eq!(bad["items"], json!([]));
    assert!(bad["error"].is_string());
    world.withdraw(0, "badapps");
    world.order(0, "pendingopen");
    let id = offered_app(&mut viewer).await;
    send(&mut viewer, json!({"openApplication":{"id":id}})).await;
    send(&mut viewer, json!({"restore":{}})).await;
    let cancelled = update(&mut viewer, "applicationOpened").await;
    assert_eq!(cancelled["id"], id);
    assert!(cancelled["error"].is_string());
    assert_eq!(update(&mut viewer, "desktop").await["canOpenApps"], true);
    world.order(0, "pendingapps");
    send(&mut viewer, json!({"applications":{}})).await;
    keyframe(&mut viewer).await;
    world.order(0, "dropinput");
    assert!(update(&mut viewer, "applications").await["error"].is_string());
    assert_ne!(update(&mut viewer, "desktop").await["canOpenApps"], true);
    world.order(0, "ready");
    assert_eq!(update(&mut viewer, "desktop").await["canOpenApps"], true);
    send(&mut viewer, json!({"applications":{}})).await;
    keyframe(&mut viewer).await;
    viewer.close(None).await.expect("disconnect");
    let log = world.log_until(0, stopped).await;
    let sent = app_orders(&log);
    assert_eq!(
        sent.iter()
            .filter(|order| order["type"] == "forgetApplications")
            .count(),
        4
    );
    assert_eq!(sent.last().expect("forget")["type"], "forgetApplications");
}

#[tokio::test(flavor = "multi_thread")]
async fn arranging_and_returning_one_window_never_acts_on_an_unmanaged_or_reused_id() {
    let world = World::new();
    let client = world.client().await;
    let mut screen = world
        .own_display(&world.ticket(&client, 0).await, (800, 600), 2.0)
        .await;
    until_frame(&mut screen).await;
    for id in [1, 2] {
        send(&mut screen, json!({"bring":{"window":id,"pid":4000 + id}})).await;
        let listed = update(&mut screen, "desktop").await;
        assert_eq!(listed["windows"].as_array().expect("window ids").len(), id);
    }

    send(&mut screen, json!({"focus":{"focused":true}})).await;
    assert_eq!(update(&mut screen, "control").await["focused"], true);
    send(&mut screen, json!({"returnWindow":{"window":1,"pid":0}})).await;
    send(&mut screen, json!({"tile":{}})).await;
    assert_eq!(update(&mut screen, "control").await["focused"], false);
    assert_eq!(
        update(&mut screen, "desktop").await,
        json!({"windows":[1,2]})
    );
    send(&mut screen, json!({"cascade":{}})).await;
    assert_eq!(
        update(&mut screen, "desktop").await,
        json!({"windows":[1,2]})
    );
    for (id, owner) in [(1, 8123), (3, 4003)] {
        send(
            &mut screen,
            json!({"returnWindow":{"window":id,"pid":owner}}),
        )
        .await;
        let refused = update(&mut screen, "desktop").await;
        assert_eq!(refused["windows"], json!([1, 2]));
        assert!(refused["error"].is_string());
    }
    send(&mut screen, json!({"returnWindow":{"window":1,"pid":4001}})).await;
    assert_eq!(update(&mut screen, "desktop").await, json!({"windows":[2]}));
    send(&mut screen, json!({"restore":{}})).await;
    assert_eq!(update(&mut screen, "desktop").await, json!({"windows":[]}));
    assert!(!world.log(0).iter().any(|line| line.contains("\"pid\":0")));
}

#[tokio::test(flavor = "multi_thread")]
async fn only_the_current_controller_hears_about_the_latest_desktop_keyboard_target() {
    let world = World::new();
    let client = world.client().await;
    let mut first = world
        .own_display(&world.ticket(&client, 0).await, (800, 600), 2.0)
        .await;
    until_frame(&mut first).await;
    send(&mut first, json!({"bring":{"window":1,"pid":4001}})).await;
    assert_eq!(update(&mut first, "input").await["available"], true);
    let focus = json!({"focus":{"focused":true}});
    let hit = json!({"pointer":{"action":"down","x":0.5,"y":0.5}});
    let miss = json!({"pointer":{"action":"down","x":0,"y":0}});
    send(&mut first, focus.clone()).await;
    assert_eq!(update(&mut first, "control").await["focused"], true);
    send(&mut first, hit.clone()).await;
    assert_eq!(update(&mut first, "keyboard").await, json!({"ready":true}));

    let mut second = world
        .own_display(&world.ticket(&client, 0).await, (800, 600), 2.0)
        .await;
    let (joined, _) = until_frame(&mut second).await;
    assert!(joined.iter().all(|event| event.get("keyboard").is_none()));
    send(&mut first, miss.clone()).await;
    assert_eq!(update(&mut first, "keyboard").await, json!({"ready":false}));
    send(&mut second, focus).await;
    loop {
        match next(&mut second).await {
            Got::Text(message) if message.get("control").is_some() => break,
            Got::Text(message) => assert!(message.get("keyboard").is_none()),
            Got::Closed(code) => panic!("closed ({code:?}) before transfer"),
            _ => {}
        }
    }
    assert_eq!(update(&mut first, "control").await["focused"], false);
    world.order(0, "stale-keyboard");
    send(&mut second, miss).await;
    assert_eq!(
        update(&mut second, "keyboard").await,
        json!({"ready":false})
    );
    send(&mut second, hit).await;
    assert_eq!(update(&mut second, "keyboard").await, json!({"ready":true}));
}

#[tokio::test(flavor = "multi_thread")]
async fn desktop_viewers_share_windows_but_later_viewers_do_not_replay_command_errors() {
    let world = World::new();
    let client = world.client().await;
    let mut first = world
        .own_display(&world.ticket(&client, 0).await, (800, 600), 2.0)
        .await;
    let (initial, _) = until_frame(&mut first).await;
    assert!(
        initial
            .iter()
            .any(|text| text["desktop"]["windows"] == json!([]))
    );
    assert_eq!(displays(&initial)[0]["virtual"], true);
    assert_eq!(input_states(&initial)[0]["available"], false);
    send(&mut first, json!({"bring": {"window": 1, "pid": 4001}})).await;
    assert_eq!(update(&mut first, "desktop").await, json!({"windows":[1]}));
    assert_eq!(update(&mut first, "input").await["available"], true);
    send(&mut first, json!({"bring": {"window": 2, "pid": 4999}})).await;
    let failed = update(&mut first, "desktop").await;
    assert!(failed["error"].is_string());
    assert_eq!(failed["windows"], json!([1]));
    let focus = json!({"focus":{"focused":true}});
    send(&mut first, focus.clone()).await;
    assert_eq!(update(&mut first, "control").await["focused"], true);

    let mut second = world
        .own_display(&world.ticket(&client, 0).await, (800, 600), 2.0)
        .await;
    let (joined, _) = until_frame(&mut second).await;
    assert_eq!(
        joined.iter().find_map(|text| text.get("desktop")),
        Some(&json!({"windows":[1]}))
    );
    assert_eq!(starts(&world.log(0)), 1);
    assert!(joined.iter().all(|event| event.get("control").is_none()));
    assert_eq!(input_states(&joined)[0]["available"], true);
    send(&mut second, json!({"bring":{"window":2,"pid":4002}})).await;
    assert_eq!(update(&mut first, "control").await["focused"], false);
    assert_eq!(
        update(&mut second, "desktop").await,
        json!({"windows":[1,2]})
    );
    send(&mut first, focus).await;
    assert_eq!(update(&mut first, "control").await["focused"], true);
    send(&mut second, json!({"restore": {}})).await;
    assert_eq!(update(&mut first, "control").await["focused"], false);
    assert_eq!(update(&mut second, "desktop").await, json!({"windows":[]}));
    assert_eq!(update(&mut second, "input").await["available"], false);
    drop(first);
    assert!(!world.log(0).iter().any(|line| line.starts_with("exit ")));
    drop(second);
    world
        .log_until(0, |log| log.iter().any(|line| line == "exit 0"))
        .await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_suspended_last_viewer_releases_control_and_the_desktop_on_a_blocked_write() {
    let world = World::new();
    let client = world.client().await;
    let mut viewer = world
        .own_display(&world.ticket(&client, 0).await, (800, 600), 2.0)
        .await;
    until_frame(&mut viewer).await;
    send(&mut viewer, json!({"bring":{"window":1,"pid":4001}})).await;
    assert_eq!(update(&mut viewer, "input").await["available"], true);
    send(&mut viewer, json!({"focus":{"focused":true}})).await;
    assert_eq!(update(&mut viewer, "control").await["focused"], true);

    // Keep the socket open, with no reads, even after the fake fills its send buffer.
    world.order(0, "largeframe");
    let log = world.log_until(0, stopped).await;
    assert!(log.iter().any(|line| line == "large frame"));
    assert_eq!(
        inputs(&log),
        [
            json!({"type":"focus","focused":true}),
            json!({"type":"focus","focused":false}),
        ]
    );
    drop(viewer);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_desktop_returning_windows_keeps_its_reservation_until_the_helper_finishes() {
    let world = World::new();
    world.order(0, "linger");
    let client = world.client().await;
    let mut first = world
        .own_display(&world.ticket(&client, 0).await, (800, 600), 2.0)
        .await;
    until_frame(&mut first).await;
    send(&mut first, json!({"bring": {"window": 1, "pid": 4001}})).await;
    assert_eq!(update(&mut first, "desktop").await, json!({"windows":[1]}));
    drop(first);
    world
        .log_until(0, |log| log.iter().any(|line| line == "lingering"))
        .await;

    let mut next_viewer = world
        .own_display(&world.ticket(&client, 0).await, (800, 600), 2.0)
        .await;
    let (updates, code) = until_closed(&mut next_viewer).await;
    // A temporary close, with no terminal failure event. Reopening is safe after END.
    assert_eq!(code, Some(1013));
    assert!(updates.is_empty(), "{updates:?}");
    assert_eq!(starts(&world.log(0)), 1);
    world
        .log_until(0, |log| log.iter().any(|line| line == "exit 0"))
        .await;
    world.withdraw(0, "linger");
    let mut fresh = world
        .own_display(&world.ticket(&client, 0).await, (800, 600), 2.0)
        .await;
    let (initial, _) = until_frame(&mut fresh).await;
    assert_eq!(
        initial.iter().find_map(|text| text.get("desktop")),
        Some(&json!({"windows":[]}))
    );
    assert_eq!(starts(&world.log(0)), 2);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_desktop_without_its_own_display_exposes_neither_video_nor_local_surfaces() {
    let world = World::new();
    let client = world.client().await;
    let mut missing = world
        .stream(&world.ticket(&client, 0).await, (800, 600), &[])
        .await;
    assert_eq!(until_closed(&mut missing).await.1, Some(CLOSE_FAILED));
    assert!(world.log(0).is_empty());
    for fault in ["fallback", "nodisplay", "badid"] {
        let world = World::new();
        let client = world.client().await;
        world.order(0, fault);
        let mut unsafe_display = world
            .open(json!({
                "ticket": world.ticket(&client, 0).await,
                "size": {"width": 800, "height": 600},
                "ownDisplay": true,
                "surfaces": true,
            }))
            .await;
        loop {
            match next(&mut unsafe_display).await {
                Got::Text(message) => {
                    assert!(message.get("surfaces").is_none() && message.get("format").is_none())
                }
                Got::Frame { .. } => panic!("a desktop must never use a fallback view"),
                Got::Closed(code) => {
                    assert_eq!(code, Some(CLOSE_FAILED), "{fault}");
                    break;
                }
            }
        }
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn only_the_latest_desktop_resize_can_reenable_input_and_it_never_restores_focus() {
    let world = World::new();
    let client = world.client().await;
    let mut viewer = world
        .own_display(&world.ticket(&client, 0).await, (800, 600), 2.0)
        .await;
    until_frame(&mut viewer).await;
    send(&mut viewer, json!({"bring":{"window":1,"pid":4001}})).await;
    assert_eq!(update(&mut viewer, "input").await["available"], true);
    let focus = json!({"focus":{"focused":true}});
    send(&mut viewer, focus.clone()).await;
    assert_eq!(update(&mut viewer, "control").await["focused"], true);
    send(&mut viewer, json!({"resize":{"width":800,"height":600}})).await;
    send(&mut viewer, json!({"text":{"text":"unchanged"}})).await;
    let log = world.log_until(0, |log| inputs(log).len() >= 2).await;
    assert_eq!(inputs(&log)[1]["text"], "unchanged");
    assert!(resize_orders(&log).is_empty());

    world.order(0, "staleinput");
    send(&mut viewer, json!({"resize":{"width":960,"height":640}})).await;
    assert_eq!(update(&mut viewer, "control").await["focused"], false);
    assert_eq!(update(&mut viewer, "input").await["available"], false);
    assert_eq!(update(&mut viewer, "display").await["width"], 960);
    until_frame(&mut viewer).await;
    // The helper sent an old readiness reply after the frame, before this keyframe.
    keyframe(&mut viewer).await;
    send(&mut viewer, focus.clone()).await;
    assert_eq!(update(&mut viewer, "control").await["focused"], false);
    world.order(0, "ready");
    assert_eq!(update(&mut viewer, "input").await["available"], true);
    send(&mut viewer, json!({"text":{"text":"no automatic return"}})).await;
    send(&mut viewer, focus).await;
    assert_eq!(update(&mut viewer, "control").await["focused"], true);
    send(&mut viewer, json!({"text":{"text":"refocused"}})).await;
    let log = world.log_until(0, |log| inputs(log).len() >= 5).await;
    assert_eq!(resize_orders(&log)[0]["generation"], 1);
    assert_eq!(inputs(&log)[2]["focused"], false);
    assert_eq!(inputs(&log)[3]["focused"], true);
    assert_eq!(inputs(&log)[4]["text"], "refocused");

    // Geometry can also change on the Mac, outside a viewer's resize request.
    world.order(0, "geometry");
    assert_eq!(update(&mut viewer, "control").await["focused"], false);
    assert_eq!(update(&mut viewer, "input").await["available"], false);
    assert_eq!(update(&mut viewer, "display").await["width"], 1234);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_different_display_after_a_resize_ends_the_desktop_stream() {
    let world = World::new();
    let client = world.client().await;
    let mut desktop = world
        .own_display(&world.ticket(&client, 0).await, (800, 600), 2.0)
        .await;
    until_frame(&mut desktop).await;
    world.order(0, "replaced");
    send(
        &mut desktop,
        json!({"resize": {"width": 960, "height": 640}}),
    )
    .await;
    let (updates, code) = until_closed(&mut desktop).await;
    assert_eq!(code, Some(CLOSE_FAILED));
    assert!(
        updates
            .iter()
            .all(|message| message.get("format").is_none())
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn focus_is_exclusive_and_lost_on_disconnect_or_loss_of_input() {
    let world = World::new();
    let client = world.client().await;
    let mut first = world
        .stream(&world.ticket(&client, 1).await, (800, 600), &[])
        .await;
    until_frame(&mut first).await;
    let mut second = world
        .stream(&world.ticket(&client, 1).await, (800, 600), &[])
        .await;
    until_frame(&mut second).await;
    let focus = json!({"focus":{"focused":true}});
    let blur = json!({"type":"focus","focused":false});
    let text = |value: &str| json!({"text":{"text":value}});
    send(&mut first, text("before focus")).await;
    send(&mut first, json!({"bring":{"window":2,"pid":4002}})).await;
    send(&mut first, focus.clone()).await;
    assert_eq!(update(&mut first, "control").await["focused"], true);
    send(&mut first, text("first")).await;
    world.log_until(1, |log| inputs(log).len() >= 2).await;
    // A resize gives us an ordered reply, after the first viewer acquired focus.
    // Its private acknowledgment must not have gone to the second viewer.
    send(&mut second, json!({"resize":{"width":640,"height":360}})).await;
    loop {
        match next(&mut second).await {
            Got::Text(message) if message["format"]["width"] == 640 => break,
            Got::Text(message) => {
                assert!(message.get("control").is_none() && message.get("input").is_none());
            }
            Got::Frame { .. } => {}
            Got::Closed(code) => panic!("closed before resize ({code:?})"),
        }
    }
    send(&mut second, text("a second viewer")).await;
    send(&mut second, focus.clone()).await;
    assert_eq!(update(&mut first, "control").await["focused"], false);
    assert_eq!(update(&mut second, "control").await["focused"], true);
    // A late blur or input from the displaced viewer cannot affect the controller.
    send(&mut first, json!({"focus":{"focused":false}})).await;
    send(&mut first, text("displaced")).await;
    send(&mut second, text("second")).await;
    let log = world.log_until(1, |log| inputs(log).len() >= 5).await;
    assert!(!log.iter().any(|line| line.contains("bring")));
    assert_eq!(
        inputs(&log),
        [
            json!({"type":"focus","focused":true}),
            json!({"type":"text","text":"first"}),
            blur.clone(),
            json!({"type":"focus","focused":true}),
            json!({"type":"text","text":"second"}),
        ]
    );
    drop(second);
    let log = world.log_until(1, |log| inputs(log).len() >= 6).await;
    assert_eq!(inputs(&log)[5], blur);
    send(&mut first, text("no automatic return")).await;
    send(&mut first, focus).await;
    assert_eq!(update(&mut first, "control").await["focused"], true);
    world.log_until(1, |log| inputs(log).len() >= 7).await;
    world.order(1, "dropinput");
    assert_eq!(update(&mut first, "control").await["focused"], false);
    assert_eq!(update(&mut first, "input").await["available"], false);
    let log = world.log_until(1, |log| inputs(log).len() >= 8).await;
    assert_eq!(inputs(&log)[7], blur);
}

#[tokio::test(flavor = "multi_thread")]
async fn an_invalid_local_surface_capability_falls_back_to_encoded_video() {
    let world = World::new();
    world.order(1, "badservice");
    let client = world.client().await;
    let mut socket = surfaces(&world, &world.ticket(&client, 1).await).await;
    let (texts, (keyframe, _)) = until_frame(&mut socket).await;
    assert!(keyframe);
    assert!(texts.iter().all(|text| text.get("surfaces").is_none()));
}
