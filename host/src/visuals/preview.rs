//! Private, optional browser check. The helper can neither choose a destination
//! nor publish. It receives a prepared document, no paths and no Host credentials.

use std::path::Path;
use std::path::PathBuf;
use std::process::Stdio;
use std::time::Duration;

use serde::Deserialize;
use serde_json::Map;
use serde_json::Value;
use serde_json::json;
use tokio::io::AsyncReadExt;
use tokio::io::AsyncWriteExt;
use tokio::process::Command;
use tokio::sync::Semaphore;
use weave_host_protocol::tools::ClientToolResult;

use super::Source;
use crate::Shared;
use crate::thread::ThreadHandle;

static SLOTS: Semaphore = Semaphore::const_new(2);
const UNAVAILABLE: &str = "Visual preview unavailable. No page was published. You may publish a self-contained page without claiming visual verification.";
const MAX_RESULT: u64 = 4 * 1024 * 1024 + 16 * 1024;

pub(crate) fn available(shared: &Shared) -> bool {
    use std::os::unix::fs::PermissionsExt;
    helper(shared)
        .metadata()
        .is_ok_and(|m| m.is_file() && m.permissions().mode() & 0o111 != 0)
}

fn helper(shared: &Shared) -> PathBuf {
    shared
        .home()
        .join(".local/lib/weave/visual-preview/preview")
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Preview {
    html: Option<String>,
    path: Option<PathBuf>,
    width: Option<u32>,
    dark: Option<bool>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Screenshot {
    width: u32,
    content_width: u32,
    content_height: u32,
    messages: Vec<String>,
    png: String,
}

async fn run(path: &Path, input: &[u8]) -> std::io::Result<Screenshot> {
    let mut child = Command::new(path)
        .env_clear()
        .env("PATH", "/usr/bin:/bin")
        .current_dir("/")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()?;
    if let Some(mut stdin) = child.stdin.take() {
        stdin.write_all(input).await?;
    }
    let mut output = Vec::new();
    if let Some(stdout) = child.stdout.take() {
        stdout.take(MAX_RESULT + 1).read_to_end(&mut output).await?;
    }
    if output.len() as u64 > MAX_RESULT || !child.wait().await?.success() {
        return Err(std::io::Error::other(UNAVAILABLE));
    }
    Ok(serde_json::from_slice(&output)?)
}

pub(crate) async fn check(
    shared: &Shared,
    caller: &ThreadHandle,
    arguments: &Map<String, Value>,
) -> Result<ClientToolResult, String> {
    let input: Preview = serde_json::from_value(Value::Object(arguments.clone()))
        .map_err(|e| format!("Invalid preview: {e}"))?;
    let width = input.width.unwrap_or(728);
    if !(240..=1600).contains(&width) {
        return Err("Choose a width from 240 to 1600 CSS pixels.".into());
    }
    let _slot = SLOTS
        .try_acquire()
        .map_err(|_| "Visual preview busy. Try again shortly.")?;
    let html = super::prepare(
        caller,
        Source {
            html: input.html,
            path: input.path,
        },
    )
    .await?;
    let sha256 = super::digest(&html);
    let request =
        serde_json::to_vec(&json!({"html":html, "width":width,"dark":input.dark.unwrap_or(true)}))
            .map_err(|_| UNAVAILABLE)?;
    let checked = tokio::time::timeout(Duration::from_secs(15), run(&helper(shared), &request))
        .await
        .map_err(|_| "Visual preview timed out. No page was published.")?
        .map_err(|_| UNAVAILABLE)?;
    if checked.width != width
        || checked.content_height == 0
        || !checked.png.starts_with("iVBORw0KGgo")
    {
        return Err(UNAVAILABLE.into());
    }
    let mut result = ClientToolResult::text(json!({
        "width": width, "contentHeight": checked.content_height, "contentWidth": checked.content_width,
        "messages": checked.messages, "sha256": sha256,
    }).to_string());
    result
        .content
        .push(json!({"type":"image","mimeType":"image/png","data":checked.png}));
    Ok(result)
}
