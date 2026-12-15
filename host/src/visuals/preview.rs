//! Private, optional browser check. The helper can neither choose a destination
//! nor publish. It receives a prepared document, no paths and no Host credentials.

use std::collections::VecDeque;
use std::path::Path;
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::Mutex;
use std::time::Duration;

use serde::Deserialize;
use serde_json::Map;
use serde_json::Value;
use serde_json::json;
use tokio::io::AsyncReadExt;
use tokio::io::AsyncWriteExt;
use tokio::process::Command;
use tokio::sync::Semaphore;
use weave_acp_core::schema::ContentBlock;
use weave_acp_core::schema::SessionUpdate;
use weave_acp_core::schema::ToolCallContent;
use weave_host_protocol::tools::ClientToolResult;

use super::Source;
use crate::Shared;
use crate::thread::ThreadHandle;
use crate::thread::lock;

static SLOTS: Semaphore = Semaphore::const_new(2);
const UNAVAILABLE: &str = "Visual preview unavailable. No page was published. You may publish a self-contained page without claiming visual verification.";
const MAX_RESULT: u64 = 4 * 1024 * 1024 + 16 * 1024;

pub(crate) fn available(shared: &Shared) -> bool {
    use std::os::unix::fs::PermissionsExt;
    helper(shared)
        .metadata()
        .is_ok_and(|m| m.is_file() && m.permissions().mode() & 0o111 != 0)
}

/// Some adapters echo whole MCP replies, including private images, into ACP
/// tool updates. Remember only recent digests, scoped to this agent connection.
/// A tool's name or a provider's title is never authority to discard its images.
#[derive(Default)]
pub(crate) struct PrivateImages(Mutex<VecDeque<String>>);

impl PrivateImages {
    fn note(&self, data: &str) {
        let hash = super::digest(data);
        let mut recent = lock(&self.0);
        recent.push_front(hash);
        recent.truncate(64);
    }

    pub(crate) fn strip(&self, update: &mut SessionUpdate) {
        let (content, raw) = match update {
            SessionUpdate::ToolCall(call) => (Some(&mut call.content), &mut call.raw_output),
            SessionUpdate::ToolCallUpdate(call) => {
                (call.fields.content.as_mut(), &mut call.fields.raw_output)
            }
            _ => return,
        };
        let recent = lock(&self.0);
        if recent.is_empty() {
            return;
        }
        let private =
            |data: &str| data.starts_with("iVBOR") && recent.contains(&super::digest(data));
        if let Some(content) = content {
            content.retain(|block| {
                !matches!(block, ToolCallContent::Content(block)
                if matches!(&block.content, ContentBlock::Image(image) if private(&image.data)))
            });
        }
        fn trim(value: &mut Value, private: &impl Fn(&str) -> bool) {
            if value.get("type").and_then(Value::as_str) == Some("image")
                && value
                    .get("data")
                    .and_then(Value::as_str)
                    .is_some_and(private)
            {
                *value = Value::Null;
                return;
            }
            match value {
                Value::Object(map) => map.values_mut().for_each(|field| trim(field, private)),
                Value::Array(blocks) => blocks.retain_mut(|block| {
                    let keep_null = block.is_null();
                    trim(block, private);
                    keep_null || !block.is_null()
                }),
                _ => {}
            }
        }
        if let Some(raw) = raw {
            trim(raw, &private);
        }
    }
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
    caller.previews.note(&checked.png);
    result
        .content
        .push(json!({"type":"image","mimeType":"image/png","data":checked.png}));
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;
    use base64::Engine as _;

    #[test]
    fn visual_preview_echoes_are_private_to_one_agent_connection() {
        let previews = PrivateImages::default();
        previews.note("iVBORprivate");
        let image = |data| json!({"type":"image","mimeType":"image/png","data":data});
        let private = image("iVBORprivate");
        let public = image("iVBORordinary");
        for kind in ["tool_call", "tool_call_update"] {
            let mut update: SessionUpdate = serde_json::from_value(json!({
                "sessionUpdate":kind,"toolCallId":"1","title":"A tool",
                "content":[{"type":"content","content":private},{"type":"content","content":public}],
                "rawOutput":{"nested":[null, {"content":[private, public]}],"label":"unchanged"},
            })).unwrap();
            let before = serde_json::to_value(&update).unwrap();
            PrivateImages::default().strip(&mut update);
            assert_eq!(serde_json::to_value(&update).unwrap(), before);
            previews.strip(&mut update);
            let after = serde_json::to_value(update).unwrap();
            assert!(!after.to_string().contains("iVBORprivate"));
            assert_eq!(after["content"][0]["content"]["data"], "iVBORordinary");
            assert_eq!(
                after["rawOutput"],
                json!({"nested":[null,{"content":[public]}],"label":"unchanged"})
            );
        }
    }

    #[tokio::test]
    #[ignore = "requires WEAVE_TEST_VISUAL_HOME with a working browser helper"]
    async fn visual_preview_returns_the_measured_png_to_the_agent() {
        let home = PathBuf::from(std::env::var_os("WEAVE_TEST_VISUAL_HOME").unwrap());
        let path = home.join(".local/lib/weave/visual-preview/preview");
        let reply = run(
            &path,
            br#"{"width":390,"dark":true,"html":"<div style='height:145px'>A row</div>"}"#,
        )
        .await
        .unwrap();
        let png = base64::engine::general_purpose::STANDARD
            .decode(reply.png)
            .unwrap();
        let image = image::load_from_memory_with_format(&png, image::ImageFormat::Png).unwrap();
        assert!(reply.messages.is_empty());
        assert_eq!(image.width(), 390);
        assert!(image.height() >= 145);
        assert_eq!(image.height(), reply.content_height);
    }
}
