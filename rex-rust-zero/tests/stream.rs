use rex_rust_zero::Event;
use rex_rust_zero::Size;
use rex_rust_zero::stream::Decoder;

fn decoder() -> Decoder {
    let mut welcome = [0; 32];
    welcome[0] = 0x81;
    welcome[24..].copy_from_slice(&(u64::MAX - 1).to_le_bytes());
    Decoder::welcome(&welcome).unwrap()
}

fn apc(s: &str) -> Vec<u8> {
    format!("\x1b_rex1;18446744073709551614;{s}\x1b\\").into_bytes()
}

// Structural fixture only. Live checks require an actual Ghostty restore.
fn snapshot() -> Vec<u8> {
    let mut bytes = b"GHOSTSNP\x01\x00".to_vec();
    let embedded = apc(r#"{"type":"child_exited","exit_code":9}"#);
    bytes.extend(3u16.to_le_bytes());
    bytes.extend((embedded.len() as u32).to_le_bytes());
    bytes.extend([0; 4]);
    bytes.extend(embedded);
    bytes.extend(6u16.to_le_bytes());
    bytes.extend([0; 8]);
    bytes
}

#[test]
fn arbitrary_splits_and_control_bytes_inside_snapshot() {
    let snap = snapshot();
    let out = "λ\x1b_rex1;42;{}\x1b\\✓".as_bytes();
    let mut wire = snap.clone();
    wire.extend(out);
    wire.extend(apc(
        r#"{"type":"resize","cols":90,"rows":30,"owner":"other"}"#,
    ));
    wire.extend(apc(r#"{"type":"theme"}"#));
    wire.extend(apc(r#"{"type":"child_exited","exit_code":7}"#));
    for width in 1..=wire.len() {
        let mut stream = decoder();
        let mut events: Vec<_> = wire
            .chunks(width)
            .flat_map(|b| stream.feed(b).unwrap())
            .collect();
        assert_eq!(events.remove(0), Event::Snapshot(snap.clone()));
        assert_eq!(events.pop(), Some(Event::Exit(7)));
        assert_eq!(
            events.pop(),
            Some(Event::Resize {
                size: Size { cols: 90, rows: 30 },
                owner: Some("other".into())
            })
        );
        let output: Vec<u8> = events
            .into_iter()
            .flat_map(|event| match event {
                Event::Output(bytes) => bytes,
                _ => panic!("unexpected control"),
            })
            .collect();
        assert_eq!(output, out);
    }
}

#[test]
fn malformed_or_incomplete_frames_never_restore() {
    for frame in [vec![0x82, 2], vec![0x81; 31], vec![0x81; 33], vec![0; 32]] {
        assert!(Decoder::welcome(&frame).is_err());
    }
    let mut snap = snapshot();
    assert!(decoder().feed(&snap[..snap.len() - 1]).unwrap().is_empty());
    snap[8] = 2;
    assert!(decoder().feed(&snap).is_err());
    snap[8] = 1;
    snap[12..16].copy_from_slice(&u32::MAX.to_le_bytes());
    assert!(decoder().feed(&snap).is_err());
    let mut stream = decoder();
    assert_eq!(stream.feed(&snapshot()).unwrap().len(), 1);
    assert!(stream.feed(&apc("not json")).is_err());
    let mut stream = decoder();
    stream.feed(&snapshot()).unwrap();
    let mut long = apc(&"a".repeat(1024 * 1024 + 1));
    long.truncate(long.len() - 2);
    assert!(stream.feed(&long).is_err());
}

#[test]
fn pinned_ghostty_snapshot_ends_exactly_at_finish() {
    let bytes = include_bytes!("ghostty-v1.bin");
    let mut stream = decoder();
    for chunk in bytes[..bytes.len() - 1].chunks(3) {
        assert!(stream.feed(chunk).unwrap().is_empty());
    }
    let tail = [bytes[bytes.len() - 1], b'x'];
    assert_eq!(
        stream.feed(&tail).unwrap(),
        vec![Event::Snapshot(bytes.to_vec()), Event::Output(vec![b'x'])]
    );
}
