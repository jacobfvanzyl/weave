//! One device-local iPad capture experiment (WVE-301). The web view can
//! present it but cannot choose a destination or read any draft bytes.
use std::ffi::CStr;
use std::ffi::c_char;
use std::sync::OnceLock;

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use serde::Deserialize;
use weave_coppermind::Cell;
use weave_coppermind::Content;
use weave_coppermind::Ink;
use weave_coppermind::Note;
use weave_coppermind::Paper;

type Encode = unsafe extern "C" fn(*const u8, usize, *const c_char) -> bool;
static OPEN: OnceLock<extern "C" fn(Encode)> = OnceLock::new();

#[unsafe(no_mangle)]
extern "C" fn weave_capture_install(open: extern "C" fn(Encode)) {
    let _ = OPEN.set(open);
}

#[tauri::command]
pub(crate) fn open_capture() -> Result<(), &'static str> {
    let open = OPEN.get().ok_or("Capture unavailable")?;
    open(encode);
    Ok(())
}

#[derive(Deserialize)]
struct Snapshot {
    id: String,
    text: String,
    ink: Option<Drawing>,
}

#[derive(Deserialize)]
struct Drawing {
    drawing: String,
    png: String,
    bounds: [f64; 4],
}

impl Snapshot {
    fn note(self) -> Result<Note, base64::DecodeError> {
        let mut cells = Vec::new();
        if let Some(ink) = self.ink {
            cells.push(Cell {
                id: "sketch".into(),
                title: String::new(),
                content: Content::Ink(Ink {
                    drawing: STANDARD.decode(ink.drawing)?,
                    png: STANDARD.decode(ink.png)?,
                    bounds: ink.bounds,
                    scale: 2.0,
                    caption: String::new(),
                    paper: Paper {
                        style: "plain".into(),
                        color: "#FFFFFF".into(),
                    },
                }),
            });
        }
        if !self.text.is_empty() {
            cells.push(Cell {
                id: "text".into(),
                title: String::new(),
                content: Content::Text(self.text),
            });
        }
        Ok(Note {
            id: self.id,
            title: "Quick note".into(),
            cells,
        })
    }
}

// SAFETY: Capture.swift borrows the JSON bytes and a NUL-terminated path in
// its own temporary directory only for this call. Nothing escapes the call.
unsafe extern "C" fn encode(data: *const u8, len: usize, path: *const c_char) -> bool {
    if data.is_null() || path.is_null() || len > 64 * 1024 * 1024 {
        return false;
    }
    let bytes = unsafe { std::slice::from_raw_parts(data, len) };
    let Ok(path) = unsafe { CStr::from_ptr(path) }.to_str() else {
        return false;
    };
    let Ok(snapshot) = serde_json::from_slice::<Snapshot>(bytes) else {
        return false;
    };
    let Ok(note) = snapshot.note() else {
        return false;
    };
    let Ok(package) = note.encode() else {
        return false;
    };
    std::fs::write(path, package).is_ok()
}
