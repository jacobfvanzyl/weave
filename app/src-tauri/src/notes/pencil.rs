//! The Swift editor uses the same library as the other clients. This
//! callback is installed by main.mm and is never exposed to the web view.
use super::store::Library;
use super::store::Page;
use super::store::Render;
use super::store::Result;
use serde::Deserialize;
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::OnceLock;
use tauri::AppHandle;
use tauri::Emitter as _;

type Save = unsafe extern "C" fn(*const u8, usize) -> i64;
type Open = extern "C" fn(Save, *const u8, usize);
static OPEN: OnceLock<Open> = OnceLock::new();
static LIBRARY: OnceLock<Library> = OnceLock::new();
static APP: OnceLock<AppHandle> = OnceLock::new();

#[unsafe(no_mangle)]
extern "C" fn weave_capture_install(open: Open) {
    let _ = OPEN.set(open);
}

pub fn migrate(lib: &Library) {
    static IMPORT: std::sync::Once = std::sync::Once::new();
    IMPORT.call_once(|| {
        LIBRARY.get_or_init(|| lib.clone());
        if let Some(open) = OPEN.get() {
            open(save, std::ptr::null(), 0);
        }
    });
}

pub fn open(lib: &Library, id: Option<String>, app: AppHandle) -> Result<()> {
    let open = OPEN.get().ok_or("PencilKit unavailable")?;
    APP.get_or_init(|| app);
    LIBRARY.get_or_init(|| lib.clone());
    let loaded = id.map(|id| lib.load(&id, true)).transpose()?;
    let data = serde_json::to_vec(&loaded).map_err(|_| "Couldn’t open note")?;
    open(save, data.as_ptr(), data.len());
    Ok(())
}

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "camelCase")]
enum Change {
    Save {
        page: Page,
        drawings: HashMap<String, String>,
        importing: bool,
    },
    Render {
        id: String,
        key: String,
        render: Render,
    },
    Finish {
        id: String,
        revision: i64,
        copy: Option<PathBuf>,
    },
}

fn apply(lib: &Library, change: Change) -> Result<i64> {
    match change {
        Change::Save {
            page,
            drawings,
            importing,
        } => lib.save(page, drawings, importing),
        Change::Render { id, key, render } => {
            lib.render(&id, &key, render)?;
            Ok(0)
        }
        Change::Finish { id, revision, copy } => {
            // Swift has already saved the Page. Presenting the editor does
            // not necessarily blur the web view. Even a failed export can
            // leave a new title. Send no note data in the event.
            if let Some(app) = APP.get() {
                let _ = app.emit_to("main", "note-titles-changed", ());
            }
            let bytes = lib.checkpoint(&id, revision)?;
            if let Some(path) = copy {
                std::fs::write(path, bytes).map_err(|_| "Couldn’t share note")?;
            }
            Ok(revision)
        }
    }
}

// SAFETY: Swift borrows its Data buffer for exactly this call.
unsafe extern "C" fn save(data: *const u8, len: usize) -> i64 {
    if data.is_null() || len > 128 * 1024 * 1024 {
        return -1;
    }
    let bytes = unsafe { std::slice::from_raw_parts(data, len) };
    let (Some(lib), Ok(change)) = (LIBRARY.get(), serde_json::from_slice(bytes)) else {
        return -1;
    };
    apply(lib, change).unwrap_or(-1)
}
