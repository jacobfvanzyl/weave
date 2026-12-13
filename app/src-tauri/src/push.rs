//! Native APNs callbacks can precede Tauri setup and the first page subscription.
//! Store only the most recent tap, and notify the page with an empty event. The
//! token is ephemeral and never part of a URL, notification event or log.
use std::ffi::CStr;
use std::ffi::c_char;
use std::sync::Mutex;
use std::sync::OnceLock;

use serde::Serialize;
use tauri::AppHandle;
use tauri::Emitter as _;

#[derive(Default, Clone, Serialize)]
pub(crate) struct Status {
    status: Option<String>,
    environment: Option<String>,
    token: Option<String>,
    item: Option<String>,
}

static APP: OnceLock<AppHandle> = OnceLock::new();
static STATUS: Mutex<Status> = Mutex::new(Status {
    status: None,
    environment: None,
    token: None,
    item: None,
});

// Cargo also links this crate as a standalone dylib, before Xcode links
// main.mm. The app supplies the callback once, before starting Tauri.
static CHECK: OnceLock<extern "C" fn(bool)> = OnceLock::new();

#[unsafe(no_mangle)]
extern "C" fn weave_push_install(check: extern "C" fn(bool)) {
    let _ = CHECK.set(check);
}

pub(crate) fn install(app: &AppHandle) {
    let _ = APP.set(app.clone());
}

/// The pointers are null or borrowed NSString UTF8Strings from Push.h.
/// Copy them synchronously, before returning to the native callback.
#[unsafe(no_mangle)]
unsafe extern "C" fn weave_push_received(
    status: *const c_char,
    environment: *const c_char,
    token: *const c_char,
    item: *const c_char,
) {
    let string = |s: *const c_char| {
        if s.is_null() {
            return None;
        }
        // SAFETY: Push.h holds these strings for the entire call.
        unsafe { CStr::from_ptr(s) }
            .to_str()
            .ok()
            .map(str::to_owned)
    };
    {
        let mut current = STATUS.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(status) = string(status) {
            current.status = Some(status);
            current.environment = string(environment);
            current.token = string(token);
        }
        if let Some(item) = string(item)
            && (1..=128).contains(&item.len())
            && item
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_'))
        {
            current.item = Some(item);
        }
    }
    if let Some(app) = APP.get() {
        let _ = app.emit_to("main", "push-changed", ());
    }
}

#[tauri::command]
pub(crate) fn push_status() -> Status {
    let mut status = STATUS.lock().unwrap_or_else(|e| e.into_inner());
    let result = status.clone();
    status.item = None;
    result
}

#[tauri::command]
pub(crate) fn check_push(ask: bool) {
    if let Some(check) = CHECK.get() {
        check(ask);
    }
}
