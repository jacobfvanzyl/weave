//! Resolve local inputs once, as the calling thread, before either preview or publication.
//! An approved read is still confined to this checkout. A client receives no file capability.

use std::fs::OpenOptions;
use std::io::Cursor;
use std::io::Read;
use std::os::unix::fs::OpenOptionsExt;
use std::path::Path;
use std::path::PathBuf;

use base64::Engine;
use base64::engine::general_purpose::STANDARD;
use image::ImageReader;
use lol_html::RewriteStrSettings;
use lol_html::element;
use lol_html::rewrite_str;
use weave_acp_core::schema::ToolKind;
use weave_host_protocol::visuals::MAX_HTML_BYTES;

use crate::files::file_identity;
use crate::thread::Summary;

/// Also fits a 32 MiB carried message with worst-case JSON escapes.
pub(super) const MAX_DOCUMENT: usize = 4 * 1024 * 1024;
const MAX_IMAGE: usize = 2 * 1024 * 1024;
const MAX_IMAGES: usize = 32;

pub(super) struct Source {
    pub(super) html: Option<String>,
    pub(super) path: Option<PathBuf>,
}

fn local_file(thread: &Summary, name: &Path, limit: usize) -> Result<Vec<u8>, String> {
    if !thread.policy.approve.contains(&ToolKind::Read) {
        return Err("This thread does not preapprove file reads. Pass self-contained HTML.".into());
    }
    if !name.is_absolute() {
        return Err("Use an absolute file path in this checkout.".into());
    }
    let denied = "Use a readable regular file inside this checkout.";
    let root = thread.git.as_ref().map_or(&thread.cwd, |git| &git.worktree);
    let root = root.canonicalize().map_err(|_| denied)?;
    let path = name.canonicalize().map_err(|_| denied)?;
    if !path.starts_with(root) {
        return Err(denied.into());
    }
    let meta = path.metadata().map_err(|_| denied)?;
    if !meta.is_file() || meta.len() > limit as u64 {
        return Err(format!("Expected a regular file of at most {limit} bytes."));
    }
    let original = file_identity(&path, &meta);
    let file = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(&path)
        .map_err(|_| denied)?;
    let verify = || {
        let current = file.metadata().map_err(|_| denied)?;
        if !current.is_file() || file_identity(&path, &current) != original {
            return Err("The file changed. Try again.");
        }
        Ok(())
    };
    verify()?;
    let mut bytes = Vec::new();
    (&file)
        .take(limit as u64 + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| denied)?;
    verify()?;
    if bytes.len() as u64 != meta.len()
        || name.canonicalize().as_ref().ok() != Some(&path)
        || file_identity(&path, &name.metadata().map_err(|_| denied)?) != original
    {
        return Err("The file changed. Try again.".into());
    }
    Ok(bytes)
}

fn raster(thread: &Summary, src: &str) -> Result<String, String> {
    let invalid = "Use PNG, JPEG, GIF or WebP bytes in a data URL or an approved absolute path.";
    let bytes = if let Some(data) = src.strip_prefix("data:image/") {
        let (_, content) = data.split_once(";base64,").ok_or(invalid)?;
        STANDARD.decode(content).map_err(|_| invalid)?
    } else {
        local_file(thread, Path::new(src), MAX_IMAGE)?
    };
    let reader = ImageReader::new(Cursor::new(&bytes))
        .with_guessed_format()
        .map_err(|_| invalid)?;
    let mime = reader.format().ok_or(invalid)?.to_mime_type();
    let (w, h) = reader.into_dimensions().map_err(|_| invalid)?;
    if w == 0 || h == 0 || w.saturating_mul(h) > 16_000_000 {
        return Err("Use an image of up to 16 megapixels.".into());
    }
    Ok(format!("data:{mime};base64,{}", STANDARD.encode(bytes)))
}

impl Source {
    pub(super) fn prepare(self, thread: &Summary) -> Result<String, String> {
        let html = match (self.html, self.path) {
            (Some(html), None) => html,
            (None, Some(path)) => {
                let ext = path
                    .extension()
                    .and_then(|ext| ext.to_str())
                    .unwrap_or_default();
                if !ext.eq_ignore_ascii_case("html") && !ext.eq_ignore_ascii_case("htm") {
                    return Err("Use a full .html or .htm document.".into());
                }
                let bytes = local_file(thread, &path, MAX_HTML_BYTES)?;
                let html =
                    String::from_utf8(bytes).map_err(|_| "Expected a UTF-8 HTML document.")?;
                let start = html.trim_start_matches('\u{feff}').trim_start();
                let prefix = start
                    .chars()
                    .take(15)
                    .collect::<String>()
                    .to_ascii_lowercase();
                if !prefix.starts_with("<!doctype html>")
                    && !prefix.starts_with("<html>")
                    && !prefix.starts_with("<html ")
                {
                    return Err("Files need a full HTML document. Pass fragments as html.".into());
                }
                html
            }
            _ => return Err("Supply exactly one of html or path.".into()),
        };
        if html.trim().is_empty() || html.len() > MAX_HTML_BYTES {
            return Err(format!(
                "Provide a self-contained page of 1 to {MAX_HTML_BYTES} UTF-8 bytes."
            ));
        }
        let mut budget = MAX_DOCUMENT - html.len();
        let mut count = 0;
        let page = rewrite_str(
            &html,
            RewriteStrSettings::new().append_element_content_handler(element!(
                "img[src]",
                |element| {
                    count += 1;
                    if count > MAX_IMAGES {
                        return Err("Use at most 32 images.".into());
                    }
                    let src = element
                        .get_attribute("src")
                        .ok_or("Missing image source.")?;
                    let url = raster(thread, &src)?;
                    budget = budget
                        .checked_sub(url.len().saturating_sub(src.len()))
                        .ok_or("Visual exceeds 4 MiB with its images.")?;
                    element.set_attribute("src", &url)?;
                    Ok(())
                }
            )),
        )
        .map_err(|e| format!("Could not prepare this page: {e}"))?;
        if page.len() > MAX_DOCUMENT {
            return Err("Visual exceeds 4 MiB with its images.".into());
        }
        Ok(page)
    }
}
