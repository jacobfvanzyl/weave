//! Native-only folder selection. JavaScript receives a review and an
//! operation ID. No command accepts a filesystem path from the page.
use std::path::PathBuf;

use objc2::MainThreadMarker;
use objc2_app_kit::NSModalResponseOK;
use objc2_app_kit::NSOpenPanel;
use objc2_foundation::NSString;
use serde::Deserialize;
use serde_json::Value;
use weave_host_client::carry::Via;
use weave_host_client::project::Project;
use weave_host_client::project::folder;
use weave_host_client::project::sync;

const CHANGED: &str = "The pairing changed. Open the Project again.";
const PANEL: &str = "Unable to open the folder picker.";

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Selection {
    dispatcher_id: String,
    device_id: String,
    project: String,
    action: Action,
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase", deny_unknown_fields)]
enum Action {
    Choose,
    Review { approval: String, include: bool },
    Import { approval: String },
    ChooseSync { include: bool },
    SyncImport { approval: String, include: bool },
    Sync { command: sync::Action },
}

fn panel(prompt: &str) -> Result<Option<PathBuf>, &'static str> {
    let panel = NSOpenPanel::openPanel(MainThreadMarker::new().ok_or(PANEL)?);
    panel.setCanChooseDirectories(true);
    panel.setCanChooseFiles(false);
    panel.setAllowsMultipleSelection(false);
    panel.setResolvesAliases(false);
    panel.setCanCreateDirectories(true);
    panel.setPrompt(Some(&NSString::from_str(prompt)));
    if panel.runModal() != NSModalResponseOK {
        return Ok(None);
    }
    Ok(Some(
        panel
            .URL()
            .and_then(|url| url.to_file_path())
            .ok_or(PANEL)?,
    ))
}

async fn pick(app: tauri::AppHandle, prompt: &'static str) -> Result<Option<PathBuf>, String> {
    let (send, receive) = tokio::sync::oneshot::channel();
    app.run_on_main_thread(move || {
        let _ = send.send(panel(prompt));
    })
    .map_err(|_| PANEL)?;
    receive.await.map_err(|_| PANEL)?.map_err(String::from)
}

#[tauri::command]
pub(crate) async fn project_folder(
    app: tauri::AppHandle,
    core: crate::State<'_>,
    input: Selection,
) -> Result<Value, String> {
    let project = || {
        let via = core.via().map_err(|_| CHANGED)?;
        if !matches!(&via,Via::Paired{dispatcher_id,device_id,..}
            if dispatcher_id==&input.dispatcher_id&&device_id==&input.device_id)
        {
            return Err(String::from(CHANGED));
        }
        Project::new(&via, &input.project).map_err(|e| e.to_string())
    };
    let client = project()?;
    let result = match input.action {
        Action::Choose => {
            let Some(path) = pick(app, "Preview Folder").await? else {
                return Ok(Value::Null);
            };
            folder::preview(&project()?, &path, false).await
        }
        Action::Review { approval, include } => {
            let path = folder::reviewed_folder(&client, &approval).map_err(|e| e.to_string())?;
            folder::preview(&client, &path, include).await
        }
        Action::Import { approval } => folder::approve(&client, &approval, None).await,
        Action::ChooseSync { include } => {
            let Some(path) = pick(app, "Preview Folder Sync").await? else {
                return Ok(Value::Null);
            };
            sync::preview(&project()?, &path, include, true).await
        }
        Action::SyncImport { approval, include } => {
            let path = folder::reviewed_folder(&client, &approval).map_err(|e| e.to_string())?;
            sync::preview(&client, &path, include, true).await
        }
        Action::Sync { command } => sync::run(client, command).await,
    }
    .map_err(|e| e.to_string())?;
    project()?;
    Ok(result)
}
