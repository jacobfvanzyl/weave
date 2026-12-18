use super::store::*;
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use std::collections::HashMap;
use std::fs;
use std::io::Read as _;
use weave_coppermind::Content;
use weave_coppermind::Note;

fn page(text: &str) -> Page {
    Page {
        id: "a".into(),
        title: String::new(),
        revision: 0,
        cells: vec![Row {
            id: "first".into(),
            text: text.into(),
            ink: None,
        }],
    }
}

#[test]
fn title_search_reads_only_explicit_titles_even_if_preview_or_page_is_unreadable() {
    let dir = tempfile::tempdir().unwrap();
    let lib = Library(dir.path().join("notes"));
    lib.save(page("private text"), HashMap::new(), false)
        .unwrap();
    let mut named = page("a caption");
    named.id = "b".into();
    named.title = "Field sketches".into();
    lib.save(named, HashMap::new(), false).unwrap();
    let db = rusqlite::Connection::open(lib.0.join("library.sqlite3")).unwrap();
    db.execute_batch(
        "UPDATE notes SET page='broken',excerpt=x'ff',updated=1;
         UPDATE notes SET updated=2 WHERE id='b'; DROP TABLE ink;",
    )
    .unwrap();
    let rows = serde_json::to_value(lib.titles().unwrap()).unwrap();
    assert_eq!(
        rows,
        serde_json::json!([
            {"id":"b","title":"Field sketches","updated":2},
            {"id":"a","title":"","updated":1},
        ])
    );
    assert!(lib.recent().is_err());
    assert!(lib.load("a", false).is_err());
}

#[test]
fn cancel_and_stale_writer() {
    let dir = tempfile::tempdir().unwrap();
    let lib = Library(dir.path().join("private"));
    assert_eq!(lib.save(page("  "), HashMap::new(), false), Ok(0));
    assert!(!lib.0.exists());
    assert_eq!(lib.save(page("one"), HashMap::new(), false), Ok(1));
    assert!(lib.save(page("lost"), HashMap::new(), false).is_err());
    assert_eq!(lib.save(page("old draft"), HashMap::new(), true), Ok(1));
    let mut bad = lib.load("a", false).unwrap().page;
    bad.cells[0].ink = Some("missing".into());
    assert!(lib.save(bad, HashMap::new(), false).is_err());
    assert_eq!(lib.load("a", false).unwrap().page.cells[0].text, "one");
    let mut invalid = page("two");
    invalid.id = "../escape".into();
    assert!(lib.save(invalid, HashMap::new(), false).is_err());
}

#[test]
fn interrupted_package_never_advances_over_a_newer_edit() {
    let dir = tempfile::tempdir().unwrap();
    let lib = Library(dir.path().to_owned());
    lib.save(page("one"), HashMap::new(), false).unwrap();
    let bytes = lib.checkpoint("a", 1).unwrap();
    let mut edit = lib.load("a", false).unwrap().page;
    edit.cells[0].text = "two".into();
    lib.save(edit, HashMap::new(), false).unwrap();
    assert!(lib.publish("a", 1, &bytes).is_err());
    let reopened = Library(dir.path().to_owned());
    assert_eq!(reopened.load("a", false).unwrap().page.cells[0].text, "two");
    let updated = reopened.checkpoint("a", 2).unwrap();
    assert_ne!(bytes, updated);
    assert_eq!(fs::read(dir.path().join("a.cpr")).unwrap(), updated);
}

fn member(bytes: &[u8], path: &str) -> Vec<u8> {
    let mut result = Vec::new();
    zip::ZipArchive::new(std::io::Cursor::new(bytes))
        .unwrap()
        .by_name(path)
        .unwrap()
        .read_to_end(&mut result)
        .unwrap();
    result
}

#[test]
fn original_ink_survives_a_missing_render_and_exports_in_order() {
    let dir = tempfile::tempdir().unwrap();
    let lib = Library(dir.path().to_owned());
    let file = include_bytes!("../../../../docs/research/notes-example/three-prints.cpr");
    let drawing = STANDARD.encode(member(file, "assets/prints.drawing"));
    let png = STANDARD.encode(member(file, "assets/prints.png"));
    let mut mixed = page("one\n\ntwo");
    mixed.cells.push(Row {
        id: "art".into(),
        text: "Prints".into(),
        ink: Some("k".into()),
    });
    lib.save(mixed, HashMap::from([("k".into(), drawing.clone())]), false)
        .unwrap();
    assert!(lib.checkpoint("a", 1).is_err());
    assert_eq!(lib.load("a", true).unwrap().images["k"], drawing);
    lib.render(
        "a",
        "k",
        Render {
            png: png.clone(),
            thumbnail: png.clone(),
            bounds: [0., 0., 590., 196.],
            scale: 2.,
        },
    )
    .unwrap();
    assert_eq!(lib.load("a", false).unwrap().images["k"], png);
    let recent = serde_json::to_value(lib.recent().unwrap()).unwrap();
    assert_eq!(recent[0]["thumbnail"], png);
    assert_eq!(recent[0]["excerpt"], "one\n\ntwo");
    let bytes = lib.checkpoint("a", 1).unwrap();
    let decoded = Note::decode(&bytes).unwrap();
    assert_eq!(decoded.cells[0].content, Content::Text("one\n\ntwo".into()));
    assert!(
        matches!(&decoded.cells[1].content,Content::Ink(i) if i.caption=="Prints" && STANDARD.encode(&i.drawing)==drawing)
    );
    let html = String::from_utf8(member(&bytes, "read.html")).unwrap();
    assert!(html.contains("Prints") && html.contains("data:image/png;base64,iVBOR"));
    assert!(
        String::from_utf8(member(&bytes, "note.md"))
            .unwrap()
            .contains("assets/art.png")
    );
}

// Exit without unwinding. This leaves a real SQLite WAL behind, including
// an unfinished transaction in the first case. Never point at a user library.
#[test]
fn exits_mid_save() {
    let Some(root) = std::env::var_os("WVE302_CRASH_FIXTURE") else {
        return;
    };
    let lib = Library(root.into());
    let mut next = lib.load("a", false).unwrap().page;
    next.cells[0].text = "new".into();
    match std::env::var("WVE302_CUT").unwrap().as_str() {
        "transaction" => {
            let db = rusqlite::Connection::open(lib.0.join("library.sqlite3")).unwrap();
            db.execute_batch("BEGIN IMMEDIATE; DELETE FROM notes;")
                .unwrap();
            std::process::exit(77);
        }
        stage => {
            lib.save(next, HashMap::new(), false).unwrap();
            if stage == "published" {
                lib.checkpoint("a", 2).unwrap();
            }
            std::process::exit(77);
        }
    }
}

#[test]
fn recovers_only_committed_edits_after_process_exit() {
    for cut in ["transaction", "committed", "published"] {
        let dir = tempfile::tempdir().unwrap();
        let lib = Library(dir.path().to_owned());
        lib.save(page("old"), HashMap::new(), false).unwrap();
        let base = lib.checkpoint("a", 1).unwrap();
        let db = rusqlite::Connection::open(dir.path().join("library.sqlite3")).unwrap();
        db.execute(
            "INSERT INTO merge_bases(note,remote_revision,package) VALUES ('a','server1',?1)",
            [&base],
        )
        .unwrap();
        drop(db);
        let result = std::process::Command::new(std::env::current_exe().unwrap())
            .args(["--exact", "notes::tests::exits_mid_save"])
            .env("WVE302_CRASH_FIXTURE", dir.path())
            .env("WVE302_CUT", cut)
            .status()
            .unwrap();
        assert_eq!(result.code(), Some(77));
        let recovered = lib.load("a", false).unwrap().page;
        assert_eq!(
            recovered.cells[0].text,
            if cut == "transaction" { "old" } else { "new" }
        );
        let snapshot = Note::decode(&fs::read(dir.path().join("a.cpr")).unwrap()).unwrap();
        assert_eq!(
            snapshot.cells[0].content,
            Content::Text(if cut == "published" { "new" } else { "old" }.into())
        );
        let db = rusqlite::Connection::open(dir.path().join("library.sqlite3")).unwrap();
        let preserved: Vec<u8> = db
            .query_row("SELECT package FROM merge_bases WHERE note='a'", [], |r| {
                r.get(0)
            })
            .unwrap();
        assert_eq!(preserved, base);
    }
}
