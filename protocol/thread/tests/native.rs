//! Replay actual events emitted by both WVE-309 placements, including after
//! losing the Worker and attaching again through the Dispatcher.
#![allow(clippy::unwrap_used)]

use std::env;
use std::fs;

use weave_thread_protocol::Body;
use weave_thread_protocol::Event;
use weave_thread_protocol::Frame;
use weave_thread_protocol::Journal;

fn replay(path: &str) -> Vec<(String, Event)> {
    let mut projection = None;
    let mut events = Vec::new();
    for line in fs::read_to_string(path).unwrap().lines() {
        let frame: Frame = serde_json::from_str(line).unwrap();
        let Body::Event { journal, record } = &frame.body else {
            panic!("expected native journal event");
        };
        let reader = projection
            .get_or_insert_with(|| Journal::new(frame.thread_id.clone(), journal.clone()).unwrap());
        assert_eq!(reader.apply(&frame), Ok(true));
        assert_eq!(reader.apply(&frame), Ok(false));
        events.push((record.turn_id.clone(), record.event.clone()));
    }
    let reader = projection.unwrap();
    assert!(reader.running().is_none());
    assert_eq!(reader.queued().count(), 0);
    assert_eq!(reader.pending().count(), 0);
    events
}

#[test]
#[ignore = "requires WEAVE_TEST_TRACE from the native Node and workerd tests"]
fn identical_after_move_and_recovery() {
    let path = env::var("WEAVE_TEST_TRACE").unwrap();
    assert_eq!(replay(&path), replay(&format!("{path}.local")));
}
