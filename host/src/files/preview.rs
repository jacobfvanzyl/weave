//! One file at a time. The name in a reply is untrusted. Opening it never gives
//! subsequent requests permission to read siblings or follow a replacement.

use std::fs::Metadata;
use std::fs::OpenOptions;
use std::io::Read;
use std::io::Seek;
use std::io::SeekFrom;
use std::os::unix::fs::MetadataExt;
use std::os::unix::fs::OpenOptionsExt;
use std::path::Path;
use std::path::PathBuf;

use agent_client_protocol::Error;
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use sha2::Digest;
use sha2::Sha256;
use weave_host_protocol::files::MAX_PREVIEW_BYTES;
use weave_host_protocol::files::PREVIEW_CHUNK_BYTES;
use weave_host_protocol::files::PreviewFileRequest;
use weave_host_protocol::files::PreviewFileResponse;
use weave_host_protocol::threads::ThreadId;

use crate::tickets::Tickets;

use super::refused;

struct Grant {
    thread: ThreadId,
    requested: PathBuf,
    revision: String,
    offset: u64,
}

/// One per client connection. A cancelled transfer leaves only a short-lived
/// ticket, never an open descriptor, a buffer or a background reader.
pub(crate) struct Previews(Tickets<Grant>);

impl Default for Previews {
    fn default() -> Self {
        Self(Tickets::new(60_000))
    }
}

fn changed() -> Error {
    refused("The file changed. Open it again to read the new version.".to_owned())
}

fn unavailable(error: std::io::Error) -> Error {
    refused(format!("Could not open the file on this Host: {error}"))
}

pub(crate) fn identity(path: &Path, meta: &Metadata) -> String {
    let mut hash = Sha256::new();
    hash.update(path.as_os_str().as_encoded_bytes());
    hash.update(meta.dev().to_be_bytes());
    hash.update(meta.ino().to_be_bytes());
    hash.update(meta.len().to_be_bytes());
    hash.update(meta.mtime().to_be_bytes());
    hash.update(meta.mtime_nsec().to_be_bytes());
    hash.update(meta.ctime().to_be_bytes());
    hash.update(meta.ctime_nsec().to_be_bytes());
    format!("{:x}", hash.finalize())
}

impl Previews {
    pub(crate) fn detach(&self, id: &ThreadId) {
        self.0.revoke(|grant| &grant.thread == id);
    }

    pub(crate) fn preview(
        &self,
        cwd: &Path,
        root: &Path,
        request: PreviewFileRequest,
    ) -> Result<PreviewFileResponse, Error> {
        let PreviewFileRequest {
            thread_id,
            path: requested,
            read,
        } = request;
        // A failed lookup also spends the ticket, even if the name later reappears.
        let grant = if let Some(read) = read {
            let grant = self
                .0
                .take(&read.ticket, None)
                .map_err(|_| refused("The preview expired. Open the file again.".to_owned()))?;
            if grant.thread != thread_id || grant.requested != requested {
                return Err(changed());
            }
            Some((grant, read.allow_outside))
        } else {
            None
        };
        let named = cwd.join(&requested);
        let path = named.canonicalize().map_err(unavailable)?;
        let meta = path.metadata().map_err(unavailable)?;
        if !meta.is_file() || path.to_str().is_none() {
            return Err(refused("Choose a regular file.".to_owned()));
        }
        let outside = !path.starts_with(root.canonicalize().map_err(unavailable)?);
        let size = meta.len();
        let revision = identity(&path, &meta);
        let mut next = (size <= MAX_PREVIEW_BYTES).then_some(0);
        let data = if let Some((grant, allow_outside)) = grant {
            if grant.revision != revision || size > MAX_PREVIEW_BYTES {
                return Err(changed());
            }
            if outside && !allow_outside {
                return Err(refused(
                    "Confirm this file outside the workspace first.".to_owned(),
                ));
            }
            // A symlink, FIFO or a different file can be installed between stat and open.
            let mut file = OpenOptions::new()
                .read(true)
                .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
                .open(&path)
                .map_err(unavailable)?;
            let verify = |meta: &Metadata| {
                if !meta.is_file() || identity(&path, meta) != revision {
                    return Err(changed());
                }
                Ok(())
            };
            verify(&file.metadata().map_err(unavailable)?)?;
            let len = (size - grant.offset).min(PREVIEW_CHUNK_BYTES as u64);
            let mut bytes = vec![0; len as usize];
            file.seek(SeekFrom::Start(grant.offset))
                .map_err(unavailable)?;
            file.read_exact(&mut bytes).map_err(unavailable)?;
            verify(&file.metadata().map_err(unavailable)?)?;
            verify(&named.metadata().map_err(unavailable)?)?;
            if named.canonicalize().map_err(unavailable)? != path {
                return Err(changed());
            }
            let end = grant.offset + len;
            next = (end < size).then_some(end);
            Some(STANDARD.encode(bytes))
        } else {
            None
        };
        let ticket = next.map(|offset| {
            self.0
                .give_bounded(
                    Grant {
                        thread: thread_id,
                        requested,
                        revision: revision.clone(),
                        offset,
                    },
                    None,
                    64,
                )
                .0
        });
        Ok(PreviewFileResponse {
            path,
            size,
            outside,
            revision,
            ticket,
            data,
        })
    }
}
