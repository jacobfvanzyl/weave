#![allow(clippy::expect_used)]

use std::io::Cursor;
use std::io::Read as _;
use std::io::Write as _;

use sha2::Digest as _;
use sha2::Sha256;
use weave_coppermind::Cell;
use weave_coppermind::Content;
use weave_coppermind::Ink;
use weave_coppermind::Note;
use weave_coppermind::Paper;
use zip::ZipArchive;
use zip::ZipWriter;
use zip::write::SimpleFileOptions;

const STUDIO: &[u8] = include_bytes!("../../docs/research/notes-example/studio.cpr");
const PRINTS: &[u8] = include_bytes!("../../docs/research/notes-example/three-prints.cpr");

fn member(file: &[u8], name: &str) -> Vec<u8> {
    let mut zip = ZipArchive::new(Cursor::new(file)).expect("valid capture fixture");
    let mut data = Vec::new();
    zip.by_name(name)
        .expect("valid capture fixture")
        .read_to_end(&mut data)
        .expect("valid capture fixture");
    data
}

fn mixed() -> Note {
    Note {
        id: "n-1".into(),
        title: "A & B".into(),
        cells: vec![
            Cell {
                id: "wall".into(),
                title: "Wall".into(),
                content: Content::Text("One\n\nTwo → 三\n\n<script>bad()</script>".into()),
            },
            Cell {
                id: "drawing".into(),
                title: "".into(),
                content: Content::Ink(Ink {
                    drawing: member(PRINTS, "assets/prints.drawing"),
                    png: member(PRINTS, "assets/prints.png"),
                    caption: "Three <prints>".into(),
                    bounds: [0., 0., 590., 196.],
                    scale: 2.,
                    paper: Paper {
                        style: "plain".into(),
                        color: "#FEFAF0".into(),
                    },
                }),
            },
        ],
    }
}

#[test]
fn text_and_ink_keep_identity_order_and_portable_copies() {
    let note = mixed();
    let file = note.encode().expect("valid capture fixture");
    assert_eq!(Note::decode(&file).expect("valid capture fixture"), note);
    let html = String::from_utf8(member(&file, "read.html")).expect("valid capture fixture");
    assert!(html.contains("data:image/png;base64,iVBOR"));
    assert!(html.contains("Three &lt;prints&gt;"));
    assert!(!html.contains("<script>"));
    let md = String::from_utf8(member(&file, "note.md")).expect("valid capture fixture");
    assert!(md.contains("One\n\nTwo → 三"));
    assert!(md.contains("(assets/drawing.png)"));
    assert_eq!(
        member(&file, "assets/drawing.drawing"),
        member(PRINTS, "assets/prints.drawing")
    );
}

#[test]
fn accepts_studio_without_losing_cells_and_refuses_richer_files() {
    let note = Note::decode(STUDIO).expect("valid capture fixture");
    assert_eq!(note.cells.len(), 2);
    assert_eq!(note.cells[0].id, "wall");
    assert_eq!(
        Note::decode(&note.encode().expect("valid capture fixture"))
            .expect("valid capture fixture"),
        note
    );
    assert!(Note::decode(PRINTS).is_err());
    assert!(Note::decode(br#"{"kind":"coppermind.document","version":2}"#).is_err());
}

fn replace(file: &[u8], name: &str, content: &[u8]) -> Vec<u8> {
    let mut writer = ZipWriter::new(Cursor::new(Vec::new()));
    let original = ZipArchive::new(Cursor::new(file)).expect("valid capture fixture");
    for path in original.file_names() {
        let path = path.expect("valid capture fixture");
        if path != name {
            writer
                .start_file(&path, SimpleFileOptions::default())
                .expect("valid capture fixture");
            writer
                .write_all(&member(file, &path))
                .expect("valid capture fixture");
        }
    }
    writer
        .start_file(name, SimpleFileOptions::default())
        .expect("valid capture fixture");
    writer.write_all(content).expect("valid capture fixture");
    writer.finish().expect("valid capture fixture").into_inner()
}

#[test]
fn refuses_bad_members_and_manifest() {
    assert!(Note::decode(&STUDIO[..STUDIO.len() - 40]).is_err());
    assert!(
        Note::decode(&replace(STUDIO, "studio.md", b"new"))
            .unwrap_err()
            .to_string()
            .contains("digest")
    );
    for name in ["../escape", "/tmp/other", "a\\file", "READ.HTML", "unknown"] {
        assert!(
            Note::decode(&replace(STUDIO, name, b"oops")).is_err(),
            "{name}"
        );
    }
    let manifest =
        String::from_utf8(member(STUDIO, "document.json")).expect("valid capture fixture");
    for edit in [
        manifest.replace("\"light\"\n  ]", "\"wall\"\n  ]"),
        manifest.replace("\"version\": 3", "\"version\": 4"),
        manifest.replace(
            "\"cells\": {",
            "\"cells\": {\"wall\":{\"type\":\"text\",\"source\":\"x\",\"title\":\"\"},",
        ),
        manifest.replace("\"metadata\": {", "\"metadata\": {\"newField\":true,"),
    ] {
        assert_ne!(edit, manifest);
        assert!(Note::decode(&replace(STUDIO, "document.json", edit.as_bytes())).is_err());
    }
}

#[test]
fn refuses_hidden_canvas_content_even_with_a_valid_digest() {
    let mut manifest: serde_json::Value =
        serde_json::from_slice(&member(STUDIO, "document.json")).expect("manifest");
    let path = manifest["canvas"]["file"]
        .as_str()
        .expect("canvas path")
        .to_owned();
    let canvas = br#"{"nodes":[],"nodes":[{"id":"keep-me"}],"nodes":[],"edges":[]}"#;
    manifest["sha256"][&path] = format!("{:x}", Sha256::digest(canvas)).into();
    let with_canvas = replace(STUDIO, &path, canvas);
    let file = replace(
        &with_canvas,
        "document.json",
        manifest.to_string().as_bytes(),
    );
    assert!(
        Note::decode(&file)
            .unwrap_err()
            .to_string()
            .contains("duplicate field")
    );
}

#[test]
fn invalid_ids_and_preview_are_rejected_before_writing() {
    let mut note = mixed();
    note.cells[1].id = "WALL".into();
    assert!(note.encode().is_err());
    note.cells[1].id = "../escape".into();
    assert!(note.encode().is_err());
    note.cells[1].id = "ink".into();
    let Content::Ink(ink) = &mut note.cells[1].content else {
        panic!()
    };
    ink.png.truncate(40);
    assert!(note.encode().is_err());
}

#[test]
fn caps_advertised_expanded_size() {
    // Advertise a 64 MiB first member in both ZIP headers. Reject it before
    // trying to allocate it or reading the following members.
    let mut bomb = STUDIO.to_vec();
    let central = bomb
        .windows(4)
        .position(|window| window == b"PK\x01\x02")
        .expect("central directory");
    let size = (64_u32 * 1024 * 1024 + 1).to_le_bytes();
    bomb[22..26].copy_from_slice(&size);
    bomb[central + 24..central + 28].copy_from_slice(&size);
    assert!(
        Note::decode(&bomb)
            .unwrap_err()
            .to_string()
            .contains("too large")
    );
}
