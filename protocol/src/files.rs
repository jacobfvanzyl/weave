//! Files on the Host's computer, for clients that aren't on it.
//!
//! [`ListFilesRequest`] lists a directory, so a client can pick where a thread runs. Later
//! methods join the family under the same rules: `files/search` for `@` mentions, over a
//! thread directory's files as the TUI's picker matches them, and `files/read` for
//! attachments, a file as the content block the TUI's `@` mentions attach. A preview can also
//! name a path relative to its Thread. Each method is a `features` entry of its own, nothing writes, and a
//! listing gives names and kinds, never sizes, times or contents.

use std::path::PathBuf;

use agent_client_protocol::JsonRpcRequest;
use agent_client_protocol::JsonRpcResponse;
use serde::Deserialize;
use serde::Serialize;

use crate::threads::ThreadId;

/// The Host offers [`ListFilesRequest`], in `features`.
pub const LIST_FEATURE: &str = "files/list";

/// The most entries [`ListFilesRequest`] gives; past it, the answer is `truncated`.
pub const MAX_ENTRIES: usize = 2_000;

pub const PREVIEW_FEATURE: &str = "files/preview";
pub const PREVIEW_CHUNK_BYTES: usize = 256 * 1024;
pub const MAX_PREVIEW_BYTES: u64 = 16 * 1024 * 1024;

/// Inspect a link on the attached Thread's Host. Bytes require a second request.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, JsonRpcRequest)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[request(method = "files/preview", response = PreviewFileResponse)]
#[serde(rename_all = "camelCase")]
pub struct PreviewFileRequest {
    pub thread_id: ThreadId,
    pub path: PathBuf,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub read: Option<PreviewRead>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct PreviewRead {
    pub ticket: String,
    /// The person chose the specific outside file shown by inspection.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub allow_outside: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, JsonRpcResponse)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct PreviewFileResponse {
    /// The absolute, resolved name on this Host.
    pub path: PathBuf,
    pub size: u64,
    pub outside: bool,
    pub revision: String,
    /// Single use on this connection. Absent at EOF or when over the limit.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ticket: Option<String>,
    /// One chunk, in standard base64. Never included on inspection.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub data: Option<String>,
}

/// `files/list`: what a directory on the Host's computer holds, by name and kind.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, JsonRpcRequest)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[request(method = "files/list", response = ListFilesResponse)]
#[serde(rename_all = "camelCase")]
pub struct ListFilesRequest {
    /// An absolute path; the home directory of the Host's user when absent.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub path: Option<PathBuf>,
    /// Entries whose names start with a dot too.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub hidden: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, JsonRpcResponse)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct ListFilesResponse {
    /// The directory listed, without `.` or `..`. Symlinks stay as named, so a thread's
    /// directory reads as the person chose it.
    pub path: PathBuf,
    /// Its parent; none at the root.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent: Option<PathBuf>,
    /// The home directory of the Host's user, so clients can show paths under it as `~`.
    pub home: PathBuf,
    /// Directories first, then by name. Names that aren't UTF-8 are left out.
    pub entries: Vec<FileEntry>,
    /// The directory holds more than [`MAX_ENTRIES`] entries the request asked for.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub truncated: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct FileEntry {
    pub name: String,
    pub kind: FileKind,
}

/// What an entry is, following symlinks.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub enum FileKind {
    Directory,
    File,
    /// Anything else: a socket, a device, or a symlink that leads nowhere.
    #[serde(other)]
    Other,
}
