//! Replay actual events emitted by both WVE-309 placements, including after
//! losing the Worker and attaching again through the Dispatcher.
#![allow(clippy::unwrap_used)]

use std::env;
use std::fs;

use weave_thread_protocol::v2::Body;
use weave_thread_protocol::v2::Frame;
use weave_thread_protocol::v2::Item;

fn replay(path: &str) -> Vec<Item> {
    let mut scope = None;
    let mut pos = 0;
    let mut entries = Vec::new();
    let mut idle = false;
    for line in fs::read_to_string(path).unwrap().lines() {
        let frame: Frame = serde_json::from_str(line).unwrap();
        let cursor = match frame.body {
            Body::Entry { cursor, item } => {
                assert!(cursor.entry_id > pos);
                entries.push(item);
                idle = false;
                cursor
            }
            Body::State {
                head,
                active,
                queued,
                pending,
                partial,
                closed,
                ..
            } => {
                assert!(head.entry_id >= pos);
                idle = active.is_none()
                    && queued.is_empty()
                    && pending.is_none()
                    && partial.is_empty()
                    && !closed;
                head
            }
            _ => panic!("expected a history entry or current state"),
        };
        let identity = (frame.thread_id, cursor.generation);
        assert_eq!(scope.get_or_insert_with(|| identity.clone()), &identity);
        pos = cursor.entry_id;
    }
    assert!(idle);
    assert_eq!(
        entries
            .iter()
            .filter(|i| matches!(i, Item::TurnEnded { .. }))
            .count(),
        2
    );
    entries
}

#[test]
#[ignore = "requires WEAVE_TEST_TRACE from the native Node and workerd tests"]
fn identical_after_move_and_recovery() {
    let path = env::var("WEAVE_TEST_TRACE").unwrap();
    assert_eq!(replay(&path), replay(&format!("{path}.local")));
}
