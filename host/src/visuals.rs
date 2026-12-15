//! Host-owned Visuals. The caller can't select a different Host or thread.

pub(crate) mod preview;
mod source;

use std::io::Read;
use std::io::Write;
use std::path::Path;
use std::path::PathBuf;
use std::sync::Arc;

use self::source::MAX_DOCUMENT;
use self::source::Source;
use serde::Deserialize;
use serde_json::Map;
use serde_json::Value;
use sha2::Digest;
use sha2::Sha256;
use weave_host_protocol::visuals::MAX_TEXT;
use weave_host_protocol::visuals::MAX_TITLE;
use weave_host_protocol::visuals::ReadVisualRequest;
use weave_host_protocol::visuals::ReadVisualResponse;
use weave_host_protocol::visuals::Visual;

use crate::Shared;
use crate::journal;
use crate::journal::Entry;
use crate::journal::Record;
use crate::thread::Command;
use crate::thread::ThreadHandle;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Render {
    title: String,
    text: String,
    html: Option<String>,
    path: Option<PathBuf>,
    height: Option<u32>,
    sha256: Option<String>,
    handle: Option<String>,
    revision: Option<u32>,
}

pub(crate) struct Publication {
    visual: Visual,
    body: Body<(Staged, PathBuf)>,
}

enum Body<T> {
    Memory(Arc<str>),
    File(T),
}

/// A cancelled or refused call must leave no document behind. Stage outside
/// the thread directory until the thread serializes the commit with its turn.
struct Staged(PathBuf);

impl Drop for Staged {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}

pub(crate) struct Page {
    sha256: String,
    body: Body<PathBuf>,
}

impl Page {
    pub(crate) fn read(self) -> Result<ReadVisualResponse, String> {
        let html = match self.body {
            Body::Memory(bytes) => bytes.to_string(),
            Body::File(path) => {
                let mut html = String::new();
                std::fs::File::open(path)
                    .and_then(|file| file.take(MAX_DOCUMENT as u64 + 1).read_to_string(&mut html))
                    .map_err(|_| "The Visual is no longer available.")?;
                html
            }
        };
        if html.len() > MAX_DOCUMENT || digest(&html) != self.sha256 {
            return Err("The stored Visual changed.".to_owned());
        }
        Ok(ReadVisualResponse { html })
    }
}

pub(crate) fn instructions(description: &str, preview: bool) -> String {
    let check = if preview {
        " Before sharing, call html_preview at 728 and 390 px. Inspect the PNG and warnings, fix clipping, \
         then publish the same input with its returned sha256 and contentHeight as height."
    } else {
        " This Host has no private preview for this thread. Do not claim you checked the rendering."
    };
    format!(
        "{description} Use for comparisons, trends, diagrams and interactive explanations where a visual \
         helps. Publish with this tool instead of pasting HTML into the reply. Give it one short title \
         outside the page. Include the key values and their units in text so it also works offline. \
         Keep the reply brief. Use responsive inline CSS and SVG on a transparent background in normal flow. \
         Inherit fonts and use var(--foreground), var(--muted-foreground), var(--border), \
         var(--chart-1) through var(--chart-6). Prefer readable labels and accessible native controls. \
         Include a static first view. Optional inline scripts run in an isolated JavaScript subset with \
         DOM queries, text, style, attributes and click, input and change handlers. No network, external \
         libraries, browser APIs, storage or host access.{check}"
    )
}

fn digest(html: &str) -> String {
    format!("{:x}", Sha256::digest(html.as_bytes()))
}

pub(crate) fn find(
    dir: Option<&Path>,
    history: &[Record],
    request: &ReadVisualRequest,
) -> Option<Page> {
    history.iter().rev().find_map(|record| {
        let Entry::Visual { visual, page } = &record.entry else {
            return None;
        };
        if visual.handle != request.handle || visual.revision != request.revision {
            return None;
        }
        let sha256 = visual.sha256.clone();
        let body = match page {
            Some(bytes) => Body::Memory(bytes.clone()),
            None => {
                if sha256.len() != 64 || !sha256.bytes().all(|b| b.is_ascii_hexdigit()) {
                    return None;
                }
                Body::File(
                    journal::path_for(dir?, &request.thread_id)
                        .with_extension("visuals")
                        .join(&sha256),
                )
            }
        };
        Some(Page { sha256, body })
    })
}

fn label(input: &str, name: &str, limit: usize) -> Result<String, String> {
    let text = input.trim();
    if text
        .chars()
        .any(|c| c.is_control() && !(name == "text" && matches!(c, '\n' | '\t')))
    {
        return Err(format!("Remove control characters from {name}."));
    }
    if text.is_empty() || text.chars().count() > limit {
        return Err(format!("{name} needs 1 to {limit} characters."));
    }
    Ok(text.to_owned())
}

async fn prepare(caller: &ThreadHandle, source: Source) -> Result<String, String> {
    let summary = caller.summary();
    tokio::task::spawn_blocking(move || source.prepare(&summary))
        .await
        .map_err(|_| "Could not prepare this Visual.")?
}

pub(crate) async fn publish(
    shared: &Shared,
    caller: &ThreadHandle,
    arguments: &Map<String, Value>,
) -> Result<String, String> {
    let input: Render = serde_json::from_value(Value::Object(arguments.clone()))
        .map_err(|e| format!("Invalid Visual: {e}"))?;
    let source = Source {
        html: input.html,
        path: input.path,
    };
    let html = prepare(caller, source).await?;
    let sha256 = digest(&html);
    if input
        .sha256
        .as_ref()
        .is_some_and(|expected| expected != &sha256)
    {
        return Err(
            "The page or its images changed. Preview the new version before publishing.".into(),
        );
    }
    let (handle, revision) = match (input.handle, input.revision) {
        (None, None) => (format!("v-{}", crate::devices::random_id(16)), 1),
        (Some(handle), Some(number)) if number > 0 => {
            (handle, number.checked_add(1).ok_or("Too many revisions.")?)
        }
        _ => {
            return Err("To revise a Visual, include both its handle and current revision.".into());
        }
    };
    let visual = Visual {
        title: label(&input.title, "title", MAX_TITLE)?,
        text: label(&input.text, "text", MAX_TEXT)?,
        handle,
        revision,
        height: input.height.map(|h| h.clamp(80, 2000)),
        sha256,
        bytes: u32::try_from(html.len()).map_err(|_| "Visual too large.")?,
    };
    let body = match &shared.config.journals {
        None => Body::Memory(html.into()),
        Some(dir) => {
            let path = journal::path_for(dir, &caller.summary().thread_id)
                .with_extension("visuals")
                .join(&visual.sha256);
            let stage = dir.join(format!(".visual-{}", crate::devices::random_id(16)));
            let staged = tokio::task::spawn_blocking(move || -> std::io::Result<_> {
                let staged = Staged(stage);
                let mut file = journal::private_file(&staged.0, true)?;
                file.write_all(html.as_bytes())?;
                file.sync_all()?;
                Ok(staged)
            })
            .await
            .map_err(|_| "Could not prepare this Visual.")?
            .map_err(|e| format!("Could not save this Visual: {e}"))?;
            Body::File((staged, path))
        }
    };
    let saved = caller
        .finish(|done| Command::Publish {
            publication: Box::new(Publication { visual, body }),
            done,
        })
        .await
        .map_err(|_| "The thread has ended.")??;
    serde_json::to_string(&saved).map_err(|e| e.to_string())
}

impl Publication {
    pub(crate) fn commit(
        self,
        journal: &mut journal::Journal,
    ) -> Result<(Visual, u64, u64), String> {
        let history = journal.records();
        // Compare and append in the owning thread. A simultaneous edit cannot pass
        // this check against the same revision.
        let previous = history.iter().rev().find_map(|record| match &record.entry {
            Entry::Visual { visual, .. } if visual.handle == self.visual.handle => Some(visual),
            _ => None,
        });
        if self.visual.revision - 1 != previous.map_or(0, |v| v.revision) {
            return Err(match previous {
                Some(current) => format!(
                    "Visual changed. Its latest revision is {}.",
                    current.revision
                ),
                None => "No such Visual on this thread.".to_owned(),
            });
        }
        let (page, created) = match self.body {
            Body::Memory(bytes) => (Some(bytes), None),
            Body::File((stage, path)) => {
                let directory = path.parent().ok_or("Missing Visual directory.")?;
                journal::create_private_dir(directory)
                    .and_then(|()| std::fs::rename(&stage.0, &path))
                    .map_err(|e| format!("Could not save this Visual: {e}"))?;
                let shared = history.iter().any(|record| matches!(
                    &record.entry, Entry::Visual { visual, .. } if visual.sha256 == self.visual.sha256
                ));
                (None, (!shared).then_some(path))
            }
        };
        match journal.append_visual(self.visual.clone(), page) {
            Ok((seq, at)) => Ok((self.visual, seq, at)),
            Err(error) => {
                if let Some(path) = created {
                    let _ = std::fs::remove_file(path);
                }
                Err(format!("Could not journal this Visual: {error}"))
            }
        }
    }
}
