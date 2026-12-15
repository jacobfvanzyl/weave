#![allow(clippy::unwrap_used)]

use serde_json::Value;
use serde_json::json;
use weave_thread_protocol::Body;
use weave_thread_protocol::Cursor;
use weave_thread_protocol::Frame;
use weave_thread_protocol::Journal;
use weave_thread_protocol::Rejection;
use weave_thread_protocol::ReplayError;

const THREAD: &str = "wt-AAAAAAAAAAAAAAAAAAAAAA";

fn empty() -> Journal {
    Journal::new(THREAD.into(), "j".into()).unwrap()
}

fn trace() -> impl Iterator<Item = Frame> {
    include_str!("../examples/approval.jsonl")
        .lines()
        .map(|line| {
            let frame: Frame = serde_json::from_str(line).unwrap();
            assert_eq!(
                serde_json::to_value(&frame).unwrap(),
                serde_json::from_str::<Value>(line).unwrap()
            );
            frame
        })
}

fn events() -> Vec<Frame> {
    trace()
        .filter(|f| matches!(f.body, Body::Event { .. }))
        .collect()
}

fn through(n: usize) -> Journal {
    let mut journal = empty();
    for frame in events().iter().take(n) {
        assert_eq!(journal.apply(frame), Ok(true));
    }
    journal
}

fn command(key: &str, action: Value) -> Value {
    json!({"kind":"commandAccepted", "key":key, "action":action})
}

fn apply(journal: &mut Journal, turn: &str, event: Value) -> Result<bool, ReplayError> {
    let seq = journal.head().seq + 1;
    let frame = serde_json::from_value(json!({
        "protocol":"weave.thread.v1", "threadId":THREAD,
        "body":{"kind":"event","journal":"j","record":{"seq":seq,"at":100,"turnId":turn,"event":event}}
    })).unwrap();
    let result = journal.apply(&frame);
    if result.is_err() {
        assert_eq!(journal.head().seq, seq - 1);
    }
    result
}

#[test]
fn live_and_replayed_approval_have_the_same_receipts() {
    let mut journal = empty();
    let mut sent = None;
    for frame in trace() {
        match &frame.body {
            Body::Attach { after } => {
                if let Some(cursor) = after {
                    assert_eq!(cursor, &journal.head());
                    assert_eq!(journal.text("p"), Some("Checking "));
                }
            }
            Body::Attached { head } => {
                assert_eq!(head, &journal.head());
                if head.seq == 7 {
                    assert_eq!(journal.text("p"), Some("Checking now."));
                    assert!(journal.pending().eq(["a"]));
                }
            }
            Body::Command { .. } => {
                assert_eq!(journal.check(&frame), Ok(None));
                sent = Some(frame);
            }
            Body::Accepted { position, .. } => {
                assert_eq!(&journal.head(), position);
                assert_eq!(
                    journal.check(sent.as_ref().unwrap()),
                    Ok(Some(position.clone()))
                );
            }
            Body::Event { .. } => assert!(journal.apply(&frame).unwrap()),
            _ => panic!("unexpected frame"),
        }
    }
    assert_eq!(journal.running(), None);
    assert_eq!(journal.check(&sent.unwrap()).unwrap().unwrap().seq, 8);
    let cursor = Cursor {
        journal: "j".into(),
        seq: 4,
    };
    assert_eq!(journal.after(&cursor).unwrap().len(), 8);
    assert_eq!(journal.after(&journal.head()), Some([].as_slice()));
    assert!(
        journal
            .after(&Cursor {
                journal: "old".into(),
                seq: 4
            })
            .is_none()
    );
    assert!(
        journal
            .after(&Cursor {
                journal: "j".into(),
                seq: 13
            })
            .is_none()
    );
}

#[test]
fn resume_at_every_boundary_without_repeating_text_or_commands() {
    let frames = events();
    for cut in 0..=frames.len() {
        let mut journal = through(cut);
        for (i, frame) in frames.iter().enumerate() {
            assert_eq!(journal.apply(frame), Ok(i >= cut));
            assert_eq!(journal.apply(frame), Ok(false));
        }
        assert_eq!(journal.head().seq, 12);
        assert_eq!(journal.running(), None);
    }
}

#[test]
fn missing_conflicting_or_foreign_events_never_advance_the_cursor() {
    let frames = events();
    let mut j = through(4);
    assert_eq!(j.apply(&frames[5]), Err(ReplayError::Gap { expected: 5 }));
    let mut bad = frames[3].clone();
    if let Body::Event { record, .. } = &mut bad.body {
        record.at += 1;
    }
    assert_eq!(j.apply(&bad), Err(ReplayError::Conflict));
    if let Body::Event { journal, .. } = &mut bad.body {
        *journal = "old".into();
    }
    assert_eq!(j.apply(&bad), Err(ReplayError::WrongJournal));
    bad.thread_id.push('x');
    assert_eq!(j.apply(&bad), Err(ReplayError::WrongThread));
    assert_eq!(j.head().seq, 4);
    assert_eq!(j.text("p"), Some("Checking "));
    assert!(j.apply(&frames[4]).unwrap());
    assert_eq!(j.text("p"), Some("Checking now."));
}

#[test]
fn competing_answers_and_delayed_commands_are_fenced() {
    let mut j = through(7);
    let start = json!({"kind":"toolStarted","callId":"c"});
    assert_eq!(
        apply(&mut j, "t", start.clone()),
        Err(ReplayError::InvalidTransition)
    );
    let invalid = command(
        "wrong",
        json!({"kind":"answer","requestId":"a","answer":{"kind":"text","text":"yes"}}),
    );
    assert_eq!(
        apply(&mut j, "t", invalid),
        Err(ReplayError::InvalidCommand(Rejection::Invalid))
    );
    assert!(j.pending().eq(["a"]));
    let deny = json!({"kind":"answer","requestId":"a","answer":{"kind":"decision","allow":false}});
    apply(&mut j, "t", command("no", deny.clone())).unwrap();
    assert_eq!(
        apply(&mut j, "t", command("no", deny.clone())),
        Err(ReplayError::Conflict)
    );
    assert_eq!(
        apply(&mut j, "t", command("other", deny)),
        Err(ReplayError::InvalidCommand(Rejection::RequestClosed))
    );
    assert_eq!(
        apply(&mut j, "t", command("no", json!({"kind":"cancel"}))),
        Err(ReplayError::InvalidCommand(Rejection::KeyConflict))
    );
    assert_eq!(
        apply(&mut j, "t", start),
        Err(ReplayError::InvalidTransition)
    );
    let mut stale = trace()
        .find(|f| matches!(f.body, Body::Command { .. }))
        .unwrap();
    if let Body::Command { journal, .. } = &mut stale.body {
        *journal = "old".into();
    }
    assert_eq!(j.check(&stale), Err(Rejection::StaleJournal));
}

#[test]
fn cancelling_cannot_erase_an_unresolved_effect() {
    let mut j = through(9);
    apply(&mut j, "t", command("stop", json!({"kind":"cancel"}))).unwrap();
    let end = json!({"kind":"turnEnded","outcome":{"kind":"cancelled"}});
    assert_eq!(
        apply(&mut j, "t", end.clone()),
        Err(ReplayError::InvalidTransition)
    );
    apply(
        &mut j,
        "t",
        json!({"kind":"toolEnded","callId":"c","outcome":"unknown","content":[]}),
    )
    .unwrap();
    assert_eq!(
        apply(&mut j, "t", json!({"kind":"toolStarted","callId":"c"})),
        Err(ReplayError::InvalidTransition)
    );
    apply(&mut j, "t", end).unwrap();
    assert!(j.running().is_none());
}

#[test]
fn unknown_is_never_success_even_without_cancellation() {
    let mut j = through(9);
    apply(
        &mut j,
        "t",
        json!({"kind":"toolEnded","callId":"c","outcome":"unknown","content":[]}),
    )
    .unwrap();
    assert_eq!(
        apply(
            &mut j,
            "t",
            json!({"kind":"turnEnded","outcome":{"kind":"completed"}})
        ),
        Err(ReplayError::InvalidTransition)
    );
    apply(
        &mut j,
        "t",
        json!({"kind":"turnEnded","outcome":{"kind":"interrupted"}}),
    )
    .unwrap();
}

#[test]
fn queue_steer_and_question_lifetimes_are_turn_scoped() {
    let mut j = through(2);
    let prompt = json!([{"kind":"text","text":"try again"}]);
    for id in ["u", "v"] {
        apply(
            &mut j,
            id,
            command(id, json!({"kind":"submit","prompt":prompt})),
        )
        .unwrap();
    }
    apply(
        &mut j,
        "t",
        command("steer", json!({"kind":"steer","prompt":prompt})),
    )
    .unwrap();
    assert!(j.queued().eq(["u", "v"]));
    apply(&mut j, "v", command("drop", json!({"kind":"cancel"}))).unwrap();
    let q = json!({"kind":"question","requestId":"q","question":"Which target?"});
    apply(&mut j, "t", q.clone()).unwrap();
    let answer = json!({"kind":"answer","requestId":"q","answer":{"kind":"text","text":"Mac"}});
    apply(
        &mut j,
        "t",
        json!({"kind":"requestWithdrawn","requestId":"q"}),
    )
    .unwrap();
    assert_eq!(
        apply(&mut j, "t", command("late", answer.clone())),
        Err(ReplayError::InvalidCommand(Rejection::RequestClosed))
    );
    assert_eq!(
        apply(&mut j, "t", q.clone()),
        Err(ReplayError::InvalidTransition)
    );
    apply(
        &mut j,
        "t",
        json!({"kind":"turnEnded","outcome":{"kind":"completed"}}),
    )
    .unwrap();
    apply(&mut j, "u", json!({"kind":"turnStarted"})).unwrap();
    apply(&mut j, "u", q).unwrap();
    assert_eq!(
        apply(&mut j, "t", command("late", answer.clone())),
        Err(ReplayError::InvalidCommand(Rejection::StaleTurn))
    );
    apply(&mut j, "u", command("ok", answer)).unwrap();
    assert!(j.pending().next().is_none());
    assert!(j.queued().next().is_none());
}

#[test]
fn rejects_unsupported_wire_data() {
    let frame = serde_json::to_value(&events()[1]).unwrap();
    for key in ["protocol", "event", "private"] {
        let mut invalid = frame.clone();
        match key {
            "protocol" => invalid[key] = json!("weave.thread.v2"),
            "event" => invalid["body"]["record"]["event"]["kind"] = json!("unrecognised"),
            _ => invalid["body"]["record"]["event"]["private"] = json!("unexpected"),
        }
        assert!(serde_json::from_value::<Frame>(invalid).is_err(), "{key}");
    }
    assert!(Journal::new("vendor-session".into(), "j".into()).is_err());
}

#[test]
fn rejects_lossy_positions_and_extra_command_or_outcome_fields() {
    let mut frame = serde_json::to_value(&events()[1]).unwrap();
    frame["body"]["record"]["seq"] = json!(9_007_199_254_740_992_u64);
    assert!(serde_json::from_value::<Frame>(frame).is_err());
    for v in [
        json!({"kind":"cancel","target":"other"}),
        json!({"kind":"completed","extra":true}),
    ] {
        assert!(serde_json::from_value::<weave_thread_protocol::Action>(v.clone()).is_err());
        assert!(serde_json::from_value::<weave_thread_protocol::TurnOutcome>(v).is_err());
    }
}

#[test]
fn replay_boundary_precedes_live_events_and_stale_cursors_require_reset() {
    let authority = through(7);
    let initial = trace().next().unwrap();
    let mut frames =
        trace().skip_while(|frame| !matches!(frame.body, Body::Attach { after: Some(_) }));
    let mut resume = frames.next().unwrap();
    assert!(authority.attach(&resume).unwrap().eq(frames.take(4)));
    let mut client = empty();
    for frame in authority.attach(&initial).unwrap() {
        match frame.body {
            Body::Attached { head } => assert_eq!(head, client.head()),
            _ => assert!(client.apply(&frame).unwrap()),
        }
    }
    assert!(client.pending().eq(["a"]));
    assert!(client.apply(&events()[7]).unwrap());
    assert!(client.pending().next().is_none());
    for (journal, seq) in [("other", 0), ("j", 8)] {
        resume.body = Body::Attach {
            after: Some(Cursor {
                journal: journal.into(),
                seq,
            }),
        };
        let mut replay = authority.attach(&resume).unwrap();
        assert_eq!(
            replay.next().unwrap().body,
            Body::ResetRequired {
                head: authority.head()
            }
        );
        assert!(replay.next().is_none());
    }
    resume.thread_id.push('x');
    assert!(matches!(
        authority.attach(&resume),
        Err(ReplayError::WrongThread)
    ));
}
