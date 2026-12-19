//! Save one verified Working Tree revision. The page can select a remote
//! file, never a local pathname, server address or a different pairing.
use std::io::Write as _;
use std::sync::Mutex;

use serde::Deserialize;
use tauri::ipc::Channel;
use tempfile::NamedTempFile;
use tokio::sync::watch;
use weave_host_client::carry::Via;
use weave_host_client::download::download;

use crate::save;

const SAVE_ERROR: &str = "Could not save this copy.";
const CHANGED: &str = "The pairing changed. Open the Working Tree again.";

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Selection {
    id: String,
    dispatcher_id: String,
    device_id: String,
    #[serde(default)]
    project: Option<String>,
    path: String,
    revision: String,
    size: u64,
}

impl Selection {
    fn matches(&self, via: &Via) -> bool {
        matches!(via, Via::Paired { dispatcher_id, device_id, .. }
            if dispatcher_id == &self.dispatcher_id && device_id == &self.device_id)
    }
}

#[derive(Default)]
pub(crate) struct Downloads(Mutex<Option<(String, watch::Sender<bool>)>>);

struct Transfer<'a> {
    state: &'a Downloads,
    cancelled: watch::Receiver<bool>,
}

// Release the slot on every path, including a dropped command or WebView.
impl Drop for Transfer<'_> {
    fn drop(&mut self) {
        if let Ok(mut active) = self.state.0.lock() {
            active.take();
        }
    }
}

impl Downloads {
    fn begin(&self, id: &str) -> Result<Transfer<'_>, &'static str> {
        let mut active = self.0.lock().map_err(|_| SAVE_ERROR)?;
        if active.is_some() {
            return Err("Another download is in progress.");
        }
        let (notify, cancelled) = watch::channel(false);
        *active = Some((id.to_owned(), notify));
        Ok(Transfer {
            state: self,
            cancelled,
        })
    }

    fn cancel(&self, id: &str) {
        if let Ok(active) = self.0.lock()
            && let Some((current, notify)) = &*active
            && current == id
        {
            let _ = notify.send(true);
        }
    }
}

#[tauri::command]
pub(crate) fn cancel_tree_download(state: tauri::State<'_, Downloads>, id: String) {
    state.cancel(&id);
}

#[tauri::command]
pub(crate) async fn save_tree_file(
    app: tauri::AppHandle,
    core: crate::State<'_>,
    state: tauri::State<'_, Downloads>,
    input: Selection,
    channel: Channel<u64>,
) -> Result<(), String> {
    let via = core.via().map_err(|_| CHANGED)?;
    if !input.matches(&via) || input.id.len() != 36 {
        return Err(CHANGED.into());
    }
    let name = save::safe_name(input.path.rsplit('/').next().unwrap_or_default());
    let mut file = NamedTempFile::new().map_err(|_| SAVE_ERROR)?;
    let mut transfer = state.begin(&input.id)?;
    channel.send(0).map_err(|_| SAVE_ERROR)?;
    let mut last = 0;
    tokio::select! {
        biased;
        _ = transfer.cancelled.changed() => return Ok(()),
        done = download(&via, input.project.as_deref(), &input.path, Some(&input.revision), Some(input.size), |data, received, size| {
            file.write_all(data)?;
            if received == size || received - last >= (size / 100).max(256 * 1024) {
                last = received;
                channel.send(received).map_err(|_| std::io::Error::other(SAVE_ERROR))?;
            }
            Ok(())
        }) => done.map_err(|e| e.to_string())?,
    };
    if *transfer.cancelled.borrow() {
        return Ok(());
    }
    if !input.matches(&core.via().map_err(|_| CHANGED)?) {
        return Err(CHANGED.into());
    }
    file.flush().map_err(|_| SAVE_ERROR)?;
    present(app, name, file).await.map_err(String::from)
}

#[cfg(target_os = "macos")]
async fn present(
    app: tauri::AppHandle,
    name: String,
    file: NamedTempFile,
) -> Result<(), &'static str> {
    let (tx, rx) = tokio::sync::oneshot::channel();
    app.run_on_main_thread(move || {
        let choice = save::destination(&name).and_then(|url| {
            url.map(|url| {
                url.path()
                    .ok_or(SAVE_ERROR)
                    .map(|path| std::path::PathBuf::from(path.to_string()))
            })
            .transpose()
        });
        let _ = tx.send(choice);
    })
    .map_err(|_| SAVE_ERROR)?;
    if let Some(path) = rx.await.map_err(|_| SAVE_ERROR)?? {
        tokio::task::spawn_blocking(move || save_at(file, &path))
            .await
            .map_err(|_| SAVE_ERROR)?
            .map_err(|_| SAVE_ERROR)?;
    }
    Ok(())
}

#[cfg(target_os = "macos")]
fn save_at(file: NamedTempFile, path: &std::path::Path) -> std::io::Result<()> {
    // A different volume requires a copy. Replace an existing selection only
    // after the entire file has been written in the target directory.
    match file.persist(path) {
        Ok(_) => Ok(()),
        Err(e) if e.error.kind() == std::io::ErrorKind::CrossesDevices => {
            let mut from = e.file.reopen()?;
            let mut to = NamedTempFile::new_in(
                path.parent()
                    .ok_or_else(|| std::io::Error::other(SAVE_ERROR))?,
            )?;
            let length = from.metadata()?.len();
            if std::io::copy(&mut from, &mut to)? != length {
                return Err(std::io::Error::other(SAVE_ERROR));
            }
            to.flush()?;
            to.persist(path)?;
            Ok(())
        }
        Err(e) => Err(e.error),
    }
}

#[cfg(target_os = "ios")]
mod ios {
    use super::NamedTempFile;
    use super::SAVE_ERROR;
    use std::ffi::CString;
    use std::ffi::c_char;
    use std::sync::OnceLock;

    type Picker = extern "C" fn(*const c_char, *const c_char) -> bool;
    static PICKER: OnceLock<Picker> = OnceLock::new();

    #[unsafe(no_mangle)]
    extern "C" fn weave_download_install(show: Picker) {
        let _ = PICKER.set(show);
    }

    pub(super) async fn present(
        app: tauri::AppHandle,
        name: String,
        file: NamedTempFile,
    ) -> Result<(), &'static str> {
        let name = CString::new(name).map_err(|_| SAVE_ERROR)?;
        let path =
            CString::new(file.path().as_os_str().as_encoded_bytes()).map_err(|_| SAVE_ERROR)?;
        let show = PICKER.get().ok_or(SAVE_ERROR)?;
        let (tx, rx) = tokio::sync::oneshot::channel();
        app.run_on_main_thread(move || {
            // The picker owns its protected copy before this call returns.
            let shown = show(name.as_ptr(), path.as_ptr());
            drop(file);
            let _ = tx.send(shown);
        })
        .map_err(|_| SAVE_ERROR)?;
        rx.await
            .map_err(|_| SAVE_ERROR)?
            .then_some(())
            .ok_or(SAVE_ERROR)
    }
}

#[cfg(target_os = "ios")]
use ios::present;

#[cfg(test)]
mod tests {
    use super::*;
    use weave_host_client::remote::DeviceKey;

    #[test]
    fn download_is_bound_to_both_pairing_ids() {
        let mut selection = Selection {
            project: None,
            dispatcher_id: "personal".into(),
            device_id: "tablet".into(),
            id: "download".into(),
            path: "work/file".into(),
            revision: "e".repeat(64),
            size: 42,
        };
        let via = Via::Paired {
            url: "wss://example.org".into(),
            dispatcher_id: "personal".into(),
            device_id: "tablet".into(),
            key: DeviceKey::generate(),
        };
        assert!(selection.matches(&via));
        selection.device_id = "mac".into();
        assert!(!selection.matches(&via));
        selection.device_id = "tablet".into();
        selection.dispatcher_id = "different".into();
        assert!(!selection.matches(&via));
        assert!(!selection.matches(&Via::Socket("local".into())));
    }

    #[test]
    fn cancellation_belongs_to_the_current_view_and_releases_the_slot() {
        let state = Downloads::default();
        let transfer = state.begin("first").unwrap();
        assert!(state.begin("second").is_err());
        state.cancel("second");
        assert!(!*transfer.cancelled.borrow());
        state.cancel("first");
        assert!(*transfer.cancelled.borrow());
        drop(transfer);
        assert!(state.begin("second").is_ok());
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn verified_copy_replaces_only_the_selected_name() {
        use std::os::unix::fs::symlink;
        let dir = tempfile::tempdir().unwrap();
        let original = dir.path().join("original");
        let selected = dir.path().join("selected");
        std::fs::write(&original, b"keep").unwrap();
        symlink(&original, &selected).unwrap();
        let mut file = NamedTempFile::new().unwrap();
        file.write_all(b"content").unwrap();
        save_at(file, &selected).unwrap();
        assert_eq!(std::fs::read(&original).unwrap(), b"keep");
        assert_eq!(std::fs::read(&selected).unwrap(), b"content");
    }
}
