//! An explicit save from the read-only viewer. Only the system picker chooses the destination.

use percent_encoding::percent_decode_str;
use tauri::ipc::InvokeBody;
use tauri::ipc::Request;
use weave_host_protocol::files::MAX_PREVIEW_BYTES;

const FAILED: &str = "Could not save this copy";

fn suggestion(encoded: &str) -> String {
    match percent_decode_str(encoded).decode_utf8() {
        Ok(name) => safe_name(&name),
        Err(_) => "Attachment".into(),
    }
}

pub(crate) fn safe_name(name: &str) -> String {
    if !name.is_empty()
        && name.len() <= 255
        && name.trim() == name
        && !name.starts_with('.')
        && !name.ends_with('.')
        && !name.contains(['/', '\\', ':'])
        && !name.chars().any(|ch| {
            ch.is_control() || matches!(ch, '\u{2028}'..='\u{202e}' | '\u{2066}'..='\u{2069}')
        })
    {
        return name.to_owned();
    }
    "Attachment".into()
}

fn validate(body: &InvokeBody) -> Result<&[u8], &'static str> {
    match body {
        InvokeBody::Raw(bytes) if bytes.len() as u64 <= MAX_PREVIEW_BYTES => Ok(bytes),
        _ => Err(FAILED),
    }
}

#[tauri::command]
pub(crate) async fn save_copy(
    app: tauri::AppHandle,
    request: Request<'_>,
) -> Result<(), &'static str> {
    let bytes = validate(request.body())?.to_vec();
    let name = suggestion(
        request
            .headers()
            .get("x-weave-name")
            .and_then(|value| value.to_str().ok())
            .unwrap_or_default(),
    );
    offer(app, name, bytes).await
}

pub(crate) async fn offer(
    app: tauri::AppHandle,
    name: String,
    bytes: Vec<u8>,
) -> Result<(), &'static str> {
    let (tx, rx) = tokio::sync::oneshot::channel();
    app.run_on_main_thread(move || {
        let _ = tx.send(present(&name, bytes));
    })
    .map_err(|_| FAILED)?;
    rx.await.map_err(|_| FAILED)?
}

#[cfg(target_os = "macos")]
pub(crate) fn destination(
    name: &str,
) -> Result<Option<objc2::rc::Retained<objc2_foundation::NSURL>>, &'static str> {
    use objc2::MainThreadMarker;
    use objc2_app_kit::NSModalResponseOK;
    use objc2_app_kit::NSSavePanel;
    use objc2_foundation::NSString;

    let panel = NSSavePanel::savePanel(MainThreadMarker::new().ok_or(FAILED)?);
    panel.setNameFieldStringValue(&NSString::from_str(name));
    panel.setExtensionHidden(false);
    panel.setCanCreateDirectories(true);
    if panel.runModal() != NSModalResponseOK {
        return Ok(None);
    }
    Ok(Some(panel.URL().ok_or(FAILED)?))
}

#[cfg(target_os = "macos")]
fn present(name: &str, bytes: Vec<u8>) -> Result<(), &'static str> {
    use objc2_foundation::NSData;
    if let Some(url) = destination(name)?
        && !NSData::from_vec(bytes).writeToURL_atomically(&url, true)
    {
        return Err(FAILED);
    }
    Ok(())
}

#[cfg(target_os = "ios")]
use ios::present;

#[cfg(target_os = "ios")]
mod ios {
    use std::ffi::CString;
    use std::ffi::c_char;
    use std::sync::OnceLock;

    use super::FAILED;

    type Picker = extern "C" fn(*const c_char, *const u8, usize) -> bool;
    static PICKER: OnceLock<Picker> = OnceLock::new();

    #[unsafe(no_mangle)]
    extern "C" fn weave_save_install(show: Picker) {
        let _ = PICKER.set(show);
    }

    pub(super) fn present(name: &str, bytes: Vec<u8>) -> Result<(), &'static str> {
        let name = CString::new(name).map_err(|_| FAILED)?;
        // SaveCopy.h copies both buffers before returning, even if the picker stays open.
        let show = PICKER.get().ok_or(FAILED)?;
        show(name.as_ptr(), bytes.as_ptr(), bytes.len())
            .then_some(())
            .ok_or(FAILED)
    }
}

#[cfg(test)]
mod tests {
    use super::suggestion;
    use super::validate;
    use tauri::ipc::InvokeBody;
    use weave_host_protocol::files::MAX_PREVIEW_BYTES;

    #[test]
    fn the_page_can_suggest_a_filename_but_never_a_path_or_a_disguised_name() {
        for name in [
            "",
            ".",
            "..",
            ".env",
            "%2Ftmp%2Fa",
            "..%2Fkey",
            "a%5Cb",
            "x:y",
            "z%00p",
            "x%0Ay",
            "a%E2%80%AEgpj",
            "%FF",
            "%20.profile",
            "name.",
        ] {
            assert_eq!(suggestion(name), "Attachment", "{name}");
        }
        assert_eq!(suggestion(&"a".repeat(256)), "Attachment");
        assert_eq!(suggestion("caf%C3%A9%20%231.zip"), "café #1.zip");
    }

    #[test]
    fn only_bounded_bytes_go_to_the_picker() {
        let good = InvokeBody::Raw(vec![255, 0, 7]);
        assert_eq!(validate(&good).unwrap(), [255, 0, 7]);
        assert!(validate(&InvokeBody::Raw(Vec::new())).unwrap().is_empty());
        assert!(validate(&InvokeBody::Json(serde_json::json!("/etc/passwd"))).is_err());
        assert!(validate(&InvokeBody::Raw(vec![0; MAX_PREVIEW_BYTES as usize + 1])).is_err());
    }
}
