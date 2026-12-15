//! Compare only regular files. A worktree symlink never lends Git review access
//! to a file outside the checkout. Submodules, conflicts and non-text sides
//! remain navigable by name, without inventing a textual deletion.

use std::fs::OpenOptions;
use std::io::Read;
use std::os::unix::fs::OpenOptionsExt;
use std::path::Path;

use agent_client_protocol::Error;
use sha2::Digest;
use sha2::Sha256;
use weave_host_protocol::review::ChangeKind;
use weave_host_protocol::review::ChangedFile;
use weave_host_protocol::review::ComparisonState;
use weave_host_protocol::review::FileComparison;
use weave_host_protocol::review::MAX_SIDE_BYTES;
use weave_host_protocol::review::ReviewSource;

use crate::files::file_identity;

use super::Review;
use super::failed;
use super::stale;

type Text = Result<String, ComparisonState>;

fn text(bytes: Vec<u8>) -> Text {
    if bytes.len() > MAX_SIDE_BYTES {
        return Err(ComparisonState::TooLarge);
    }
    if bytes.contains(&0) {
        return Err(ComparisonState::Binary);
    }
    String::from_utf8(bytes).map_err(|_| ComparisonState::Binary)
}

fn working_file(path: &Path) -> Result<Text, Error> {
    let metadata = path.symlink_metadata().map_err(|_| stale())?;
    if !metadata.is_file() || path.canonicalize().map_err(|_| stale())? != path {
        return Ok(Err(ComparisonState::Unavailable));
    }
    if metadata.len() > MAX_SIDE_BYTES as u64 {
        return Ok(Err(ComparisonState::TooLarge));
    }
    let revision = file_identity(path, &metadata);
    let file = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)
        .map_err(|_| stale())?;
    let unchanged = || {
        let meta = file.metadata().map_err(|_| stale())?;
        if !meta.is_file() || file_identity(path, &meta) != revision {
            return Err(stale());
        }
        Ok(())
    };
    unchanged()?;
    let mut bytes = Vec::new();
    (&file)
        .take((MAX_SIDE_BYTES + 1) as u64)
        .read_to_end(&mut bytes)
        .map_err(|_| stale())?;
    unchanged()?;
    if path.canonicalize().map_err(|_| stale())? != path
        || file_identity(path, &path.symlink_metadata().map_err(|_| stale())?) != revision
    {
        return Err(stale());
    }
    Ok(text(bytes))
}

impl Review<'_> {
    async fn blob(&self, oid: &str, name: &str) -> Result<Text, Error> {
        // Use a literal pathspec and a content id, never an object expression
        // assembled from an untrusted path. This also handles ':' and newlines.
        let item = self.run(&["ls-tree", "-z", oid, "--", name], 8192).await?;
        let entry = item.bytes.strip_suffix(&[0]).ok_or_else(stale)?;
        let split = entry.iter().position(|&b| b == b'\t').ok_or_else(stale)?;
        if item.truncated || &entry[split + 1..] != name.as_bytes() {
            return Err(stale());
        }
        let mut fields = std::str::from_utf8(&entry[..split])
            .map_err(|_| failed())?
            .split(' ');
        if !matches!(fields.next(), Some("100644" | "100755")) || fields.next() != Some("blob") {
            return Ok(Err(ComparisonState::Unavailable));
        }
        let blob = fields.next().ok_or_else(stale)?;
        let output = self
            .run(&["cat-file", "blob", blob], MAX_SIDE_BYTES)
            .await?;
        if output.truncated {
            return Ok(Err(ComparisonState::TooLarge));
        }
        Ok(text(output.bytes))
    }

    pub(super) async fn contents(
        &self,
        source: &ReviewSource,
        base: Option<&str>,
        head: Option<&str>,
        file: &ChangedFile,
    ) -> Result<FileComparison, Error> {
        let before = match file.kind {
            ChangeKind::Conflict => Err(ComparisonState::Conflict),
            ChangeKind::Untracked | ChangeKind::Added => Ok(None),
            _ => self
                .blob(
                    base.ok_or_else(stale)?,
                    file.previous_path.as_ref().unwrap_or(&file.path),
                )
                .await?
                .map(Some),
        };
        let after = if before.is_err() || file.kind == ChangeKind::Deleted {
            Ok(None)
        } else if matches!(source, ReviewSource::Working) {
            let path = self.location.worktree.join(&file.path);
            tokio::task::spawn_blocking(move || working_file(&path))
                .await
                .map_err(|_| failed())??
                .map(Some)
        } else {
            self.blob(head.ok_or_else(stale)?, &file.path)
                .await?
                .map(Some)
        };
        let (before, after, state) = match (before, after) {
            (Ok(before), Ok(after)) => (before, after, ComparisonState::Ready),
            (Err(state), _) | (_, Err(state)) => (None, None, state),
        };
        let mut digest = Sha256::new();
        digest.update(
            serde_json::to_vec(&(
                &self.location.repo,
                &self.location.worktree,
                source,
                base,
                head,
                file,
                &state,
            ))
            .map_err(|_| failed())?,
        );
        for side in [&before, &after] {
            digest.update(
                side.as_ref()
                    .map_or(u64::MAX, |text| text.len() as u64)
                    .to_be_bytes(),
            );
            if let Some(text) = side {
                digest.update(text.as_bytes());
            }
        }
        Ok(FileComparison {
            path: file.path.clone(),
            revision: format!("{:x}", digest.finalize()),
            state,
            before,
            after,
        })
    }
}
