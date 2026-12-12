//! A stream's outbox, alone: what it drops when it falls behind, and when it asks for a keyframe.
//! The rest is tested through the Host, against a fake helper (`tests/screens.rs`).

use pretty_assertions::assert_eq;
use tokio_tungstenite::tungstenite::Bytes;
use tokio_tungstenite::tungstenite::Utf8Bytes;
use weave_host_protocol::screens::stream::Codec;

use std::time::Duration;

use weave_host_protocol::screens::ScreenSize;

use super::capture::Fit;
use super::capture::MAX_QUEUED_FRAMES;
use super::capture::Out;
use super::capture::Outbox;
use super::capture::Popped;
use super::capture::linger;
use super::choose;
use super::points;
use super::stream::bounded;

/// The most frames an outbox holds, as a frame's number.
const MAX: u8 = MAX_QUEUED_FRAMES as u8;

fn frame(n: u8) -> Bytes {
    Bytes::from(vec![0x02, 0, 0, 0, 0, 0, 0, 0, 0, n])
}

fn drain(outbox: &Outbox) -> (Vec<Out>, bool) {
    let mut sent = Vec::new();
    loop {
        match outbox.pop() {
            Popped::Out(out) => sent.push(out),
            Popped::Empty { ask_keyframe } => return (sent, ask_keyframe),
        }
    }
}

#[test]
fn a_joining_stream_starts_at_a_keyframe() {
    let outbox = Outbox::joining();
    outbox.text(Utf8Bytes::from_static("format"));
    outbox.frame(frame(1), false);
    outbox.frame(frame(2), true);
    outbox.frame(frame(3), false);
    let (sent, ask) = drain(&outbox);
    assert_eq!(
        sent,
        vec![
            Out::Text(Utf8Bytes::from_static("format")),
            Out::Frame(frame(2)),
            Out::Frame(frame(3)),
        ]
    );
    assert!(!ask, "a joining stream's keyframe is asked for as it joins");
}

#[test]
fn a_stream_over_its_bound_drops_its_frames_keeps_its_text_and_asks_once_drained() {
    let outbox = Outbox::joining();
    outbox.frame(frame(0), true);
    for n in 1..MAX {
        outbox.frame(frame(n), false);
    }
    outbox.text(Utf8Bytes::from_static("window"));
    // One more than it holds: every frame goes, and this delta too.
    outbox.frame(frame(100), false);
    outbox.frame(frame(101), false);
    let (sent, ask) = drain(&outbox);
    assert_eq!(sent, vec![Out::Text(Utf8Bytes::from_static("window"))]);
    assert!(ask, "it asks for a keyframe once it has sent what's left");
    // Once.
    assert_eq!(
        outbox.pop(),
        Popped::Empty {
            ask_keyframe: false
        }
    );

    // It starts again at the keyframe.
    outbox.frame(frame(102), false);
    outbox.frame(frame(103), true);
    outbox.frame(frame(104), false);
    let (sent, _) = drain(&outbox);
    assert_eq!(sent, vec![Out::Frame(frame(103)), Out::Frame(frame(104))]);
}

#[test]
fn a_keyframe_before_it_drains_spares_the_request() {
    let outbox = Outbox::joining();
    outbox.frame(frame(0), true);
    for n in 1..=MAX {
        outbox.frame(frame(n), n == MAX);
    }
    let (sent, ask) = drain(&outbox);
    assert_eq!(sent, vec![Out::Frame(frame(MAX))]);
    assert!(!ask);
}

#[test]
fn an_ended_stream_takes_nothing_more() {
    let outbox = Outbox::joining();
    outbox.frame(frame(0), true);
    outbox.end(Utf8Bytes::from_static("closed"), 4011);
    outbox.frame(frame(1), true);
    outbox.text(Utf8Bytes::from_static("late"));
    let (sent, _) = drain(&outbox);
    assert_eq!(
        sent,
        vec![
            Out::Frame(frame(0)),
            Out::End(Utf8Bytes::from_static("closed"), 4011),
        ]
    );
}

#[test]
fn the_clients_first_codec_or_hevc_when_it_names_none() {
    assert_eq!(choose(&[]), Codec::Hevc);
    assert_eq!(choose(&[Codec::H264, Codec::Hevc]), Codec::H264);
    assert_eq!(choose(&[Codec::Hevc, Codec::H264]), Codec::Hevc);
    assert_eq!(choose(&[Codec::H264]), Codec::H264);
}

#[test]
fn points_are_whole() {
    assert_eq!(points(800.4), 800);
    assert_eq!(points(800.5), 801);
    assert_eq!(points(-3.0), 0);
    assert_eq!(points(f64::NAN), 0);
}

#[test]
fn a_helper_with_a_display_of_its_windows_own_has_longer_to_stop() {
    assert_eq!(linger(false), Duration::from_secs(2));
    assert_eq!(linger(true), Duration::from_secs(5));
}

#[test]
fn sizes_and_scales_are_held_to_what_the_helper_takes() {
    let size = |width, height| ScreenSize { width, height };
    let fit = |scale| bounded(size(800, 600), scale).scale;
    assert_eq!(bounded(size(0, 99_999), None).size, size(2, 16_384));
    assert_eq!(fit(None), None);
    assert_eq!(fit(Some(2.0)), Some(2.0));
    assert_eq!(fit(Some(1.25)), Some(1.25));
    assert_eq!(fit(Some(0.5)), Some(1.0));
    assert_eq!(fit(Some(9.0)), Some(4.0));
    assert_eq!(fit(Some(f64::NAN)), None);
    assert_eq!(fit(Some(0.0)), None);
    assert_eq!(
        bounded(size(640, 360), Some(3.0)),
        Fit {
            size: size(640, 360),
            scale: Some(3.0)
        }
    );
}

#[test]
fn surface_names_are_bound_to_the_helper_and_capture_with_an_unpredictable_suffix() {
    let prefix = "com.veezee.weave.screen.surfaces.123";
    let suffix = "0123456789abcdef0123456789abcdef";
    for name in [format!("{prefix}.{suffix}"), format!("{prefix}.4.{suffix}")] {
        assert!(super::capture::valid_service(&name, 123, 4));
    }
    for name in [
        format!("{prefix}4.{suffix}"),
        format!("{prefix}.5.{suffix}"),
        format!("{prefix}.4.{suffix}.extra"),
        format!("{prefix}.4.{}", suffix.to_uppercase()),
        format!("{prefix}.4.short"),
        "unrelated.service".to_owned(),
    ] {
        assert!(!super::capture::valid_service(&name, 123, 4));
    }
}
