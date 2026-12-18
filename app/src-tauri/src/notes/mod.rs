//! Device-local notes live outside Dispatcher credentials and Session state.
#[cfg(target_os = "ios")]
mod pencil;
mod store;

use store::FAILED;
use store::Library;
use store::Loaded;
use store::Page;
use store::Recent;
use store::Result;
use store::Title;
use tauri::AppHandle;
use tauri::Manager as _;

async fn with_library<T: Send + 'static>(
    app: &AppHandle,
    f: impl FnOnce(Library) -> Result<T> + Send + 'static,
) -> Result<T> {
    let root = app
        .path()
        .app_local_data_dir()
        .map_err(|_| FAILED)?
        .join("Coppermind");
    tauri::async_runtime::spawn_blocking(move || f(Library(root)))
        .await
        .map_err(|_| FAILED)?
}

#[tauri::command]
pub(crate) async fn note_titles(app: AppHandle) -> Result<Vec<Title>> {
    with_library(&app, |lib| lib.titles()).await
}

#[tauri::command]
pub(crate) async fn recent_notes(app: AppHandle) -> Result<Vec<Recent>> {
    with_library(&app, |lib| {
        #[cfg(target_os = "ios")]
        pencil::migrate(&lib);
        lib.recent()
    })
    .await
}

#[tauri::command]
pub(crate) async fn load_note(app: AppHandle, id: String) -> Result<Loaded> {
    with_library(&app, move |lib| lib.load(&id, false)).await
}

#[tauri::command]
pub(crate) async fn save_note(app: AppHandle, page: Page) -> Result<i64> {
    with_library(&app, move |lib| lib.save(page, Default::default(), false)).await
}

#[tauri::command]
pub(crate) async fn finish_note(
    app: AppHandle,
    id: String,
    revision: i64,
    export: bool,
) -> Result<()> {
    let bytes = with_library(&app, move |lib| lib.checkpoint(&id, revision)).await?;
    if export {
        crate::save::offer(app, "Note.cpr".into(), bytes).await?
    }
    Ok(())
}

#[cfg(target_os = "ios")]
#[tauri::command]
pub(crate) async fn open_capture(app: AppHandle, id: Option<String>) -> Result<()> {
    let handle = app.clone();
    with_library(&app, move |lib| pencil::open(&lib, id, handle)).await
}

#[cfg(test)]
mod tests;
