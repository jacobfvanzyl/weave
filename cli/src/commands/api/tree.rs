//! Files are addressed by a paired directory and an exact Working Tree revision.
//! No platform paths, storage locators or file contents go into command arguments.
use std::io::IsTerminal as _;
use std::io::Read as _;
use std::io::Write;
use std::process::ExitCode;

use anyhow::Context as _;
use anyhow::bail;
use anyhow::ensure;
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use clap::Args;
use clap::Subcommand;
use weave_host_client::download::download;
use weave_remote::pairing::random_id;
use weave_thread_protocol::v2::DirectoryReply;
use weave_thread_protocol::v2::DirectoryRequest;
use weave_thread_protocol::v2::TreeAction;
use weave_thread_protocol::v2::TreeRefusal;
use weave_thread_protocol::v2::TreeResult;

use super::call::Call;
use super::native::Directory;
use super::native::FileSource;

const CHUNK: usize = 256 * 1024;
const MAX_FILE: u64 = 256 * 1024 * 1024;

#[derive(Args)]
pub struct Change {
    /// A file path relative to the Working Tree root.
    path: String,
    /// Exact revision from tree ls. A newer save causes a conflict.
    #[arg(long)]
    expected: String,
    /// Retry only with the identical path, revision and contents.
    #[arg(long, default_value_t = format!("edit-{}", random_id(16)), hide_default_value = true)]
    key: String,
}

#[derive(Subcommand)]
pub enum Tree {
    /// List one directory page and its revision. Omit path for the root.
    #[command(alias = "list")]
    Ls {
        path: Option<String>,
        #[arg(long)]
        revision: Option<String>,
        /// Continue at the previous page's next offset.
        #[arg(long, requires = "revision")]
        offset: Option<u64>,
    },
    /// Stream one revision to stdout. Redirect binary data to a file.
    ///
    /// Check the exit status before using the result. A failed read can leave
    /// a partial file.
    #[command(alias = "cat")]
    Read {
        path: String,
        /// Read this revision even if another device has edited the file.
        #[arg(long)]
        revision: Option<String>,
    },
    /// Create or replace a file with stdin (up to 256 KiB).
    Write {
        #[command(flatten)]
        change: Change,
        /// Refuse to replace an existing file.
        #[arg(long)]
        create_only: bool,
    },
    /// Move one file to an unused path.
    #[command(alias = "mv")]
    Rename {
        #[command(flatten)]
        change: Change,
        to: String,
    },
    /// Remove one file. Earlier revisions remain readable.
    #[command(alias = "rm")]
    Remove(Change),
}

pub(super) async fn send(
    project: Option<String>,
    action: TreeAction,
) -> anyhow::Result<TreeResult> {
    send_on(&mut Directory::connect().await?, project, action).await
}

async fn send_on(
    directory: &mut Directory,
    project: Option<String>,
    action: TreeAction,
) -> anyhow::Result<TreeResult> {
    let mutation = match &action {
        TreeAction::Write { path, key, .. } | TreeAction::Remove { path, key, .. } => {
            Some((key.clone(), path.clone()))
        }
        TreeAction::Rename { to, key, .. } => Some((key.clone(), to.clone())),
        _ => None,
    };
    let reply = directory
        .request(match project {
            Some(project) => DirectoryRequest::ProjectTree { project, action },
            None => DirectoryRequest::Tree { action },
        })
        .await
        .with_context(|| match &mutation {
            Some((key, _)) => {
                format!("unconfirmed file change, retry identical arguments with --key {key:?}")
            }
            None => "could not read the Working Tree".to_owned(),
        })?;
    let DirectoryReply::Tree { result } = reply else {
        bail!("expected a Working Tree response")
    };
    match result.as_ref() {
        TreeResult::Refused { reason } => bail!(
            "{}",
            match reason {
                TreeRefusal::Conflict =>
                    "Working Tree changed or key reused. Inspect tree ls before editing again.",
                TreeRefusal::Missing => "File or revision missing.",
                TreeRefusal::Forbidden => "This path must stay local.",
                TreeRefusal::Limit => "Working Tree or file limit exceeded.",
                TreeRefusal::Invalid => "Invalid Working Tree request.",
                TreeRefusal::Unavailable =>
                    return match mutation {
                        Some((key, _)) => Err(anyhow::anyhow!(
                            "could not confirm the file change. Retry the same edit with --key {key:?}."
                        )),
                        None => Err(anyhow::anyhow!("Working Tree unavailable.")),
                    },
            }
        ),
        TreeResult::Saved { key, path, .. } => ensure!(
            mutation.as_ref() == Some(&(key.clone(), path.clone())),
            "unexpected file receipt"
        ),
        _ => ensure!(mutation.is_none(), "missing file receipt"),
    }
    Ok(*result)
}

fn encode(mut input: impl std::io::Read) -> anyhow::Result<String> {
    let mut contents = Vec::new();
    input
        .by_ref()
        .take((CHUNK + 1) as u64)
        .read_to_end(&mut contents)?;
    ensure!(
        contents.len() <= CHUNK,
        "tree write accepts at most 256 KiB"
    );
    Ok(STANDARD.encode(contents))
}

// A UTF-8 character may straddle two replies. Never send a partial character,
// invalid UTF-8 or a terminal control sequence to an interactive terminal.
fn terminal_prefix(bytes: &[u8], last: bool) -> anyhow::Result<usize> {
    let text = match std::str::from_utf8(bytes) {
        Ok(text) => text,
        Err(error) if !last && error.error_len().is_none() => {
            std::str::from_utf8(&bytes[..error.valid_up_to()])?
        }
        Err(error) => return Err(error).context("redirect binary data to a file"),
    };
    ensure!(
        !text
            .chars()
            .any(|c| c.is_control() && !matches!(c, '\n' | '\r' | '\t')),
        "redirect file contents with control characters"
    );
    Ok(text.len())
}

async fn read_into(
    path: String,
    mut revision: Option<String>,
    mut request: impl AsyncFnMut(TreeAction) -> anyhow::Result<TreeResult>,
    mut output: impl Write,
    terminal: bool,
) -> anyhow::Result<()> {
    let mut buffer = Vec::with_capacity(CHUNK);
    let mut pending = Vec::new();
    let mut metadata = None;
    let mut offset = 0;
    loop {
        let TreeResult::Read {
            path: received,
            revision: at,
            offset: from,
            size,
            executable,
            data,
            next,
        } = request(TreeAction::Read {
            path: path.clone(),
            revision: revision.clone(),
            offset: Some(offset),
        })
        .await?
        else {
            bail!("expected a file")
        };
        ensure!(
            received == path
                && at.len() == 64
                && at
                    .bytes()
                    .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
                && revision.as_ref().is_none_or(|expected| expected == &at)
                && offset == from
                && metadata.is_none_or(|m| m == (size, executable))
                && size <= MAX_FILE,
            "file identity or size changed"
        );
        ensure!(data.len() <= CHUNK.div_ceil(3) * 4, "invalid file chunk");
        buffer.clear();
        STANDARD.decode_vec(data, &mut buffer)?;
        let count = buffer.len();
        ensure!(
            count <= CHUNK && (size == 0 || count > 0),
            "invalid file chunk"
        );
        let end = offset + count as u64;
        ensure!(
            end <= size && next == (end < size).then_some(end),
            "inconsistent file length"
        );
        emit(&mut output, terminal, &mut pending, &buffer, next.is_none())?;
        if next.is_none() {
            return Ok(());
        }
        offset = end;
        revision = Some(at);
        metadata = Some((size, executable));
    }
}

fn emit(
    output: &mut impl Write,
    terminal: bool,
    buffer: &mut Vec<u8>,
    bytes: &[u8],
    last: bool,
) -> std::io::Result<()> {
    if terminal {
        buffer.extend_from_slice(bytes);
        let ready = terminal_prefix(buffer, last).map_err(std::io::Error::other)?;
        output.write_all(&buffer[..ready])?;
        buffer.drain(..ready);
    } else {
        output.write_all(bytes)?;
    }
    output.flush()
}

pub async fn command(project: Option<String>, action: Tree) -> anyhow::Result<ExitCode> {
    let call = match action {
        Tree::Ls {
            path,
            revision,
            offset,
        } => Call::TreeList {
            project,
            path,
            revision,
            offset,
        },
        Tree::Read { path, revision } => {
            let mut output = std::io::stdout();
            let terminal = output.is_terminal();
            match Directory::file_source().await? {
                FileSource::Stream(via) => {
                    let mut buffer = Vec::new();
                    download(
                        &via,
                        project.as_deref(),
                        &path,
                        revision.as_deref(),
                        None,
                        |bytes, received, size| {
                            emit(&mut output, terminal, &mut buffer, bytes, received == size)
                        },
                    )
                    .await?;
                }
                FileSource::Paged(mut directory) => {
                    read_into(
                        path,
                        revision,
                        async |action| send_on(&mut directory, project.clone(), action).await,
                        output,
                        terminal,
                    )
                    .await?
                }
            }
            return Ok(ExitCode::SUCCESS);
        }
        Tree::Write {
            create_only,
            change:
                Change {
                    path,
                    expected,
                    key,
                },
        } => Call::TreeWrite {
            project,
            create_only: Some(create_only),
            path,
            expected,
            key,
            data: encode(std::io::stdin().lock())?,
        },
        Tree::Rename {
            change:
                Change {
                    path,
                    expected,
                    key,
                },
            to,
        } => Call::TreeRename {
            project,
            path,
            expected,
            key,
            to,
        },
        Tree::Remove(Change {
            path,
            expected,
            key,
        }) => Call::TreeRemove {
            project,
            path,
            expected,
            key,
        },
    };
    super::native::execute(call).await
}

#[cfg(test)]
mod tests {
    use super::*;

    fn part(offset: u64, bytes: &[u8], size: u64) -> TreeResult {
        let end = offset + bytes.len() as u64;
        TreeResult::Read {
            path: "file".into(),
            revision: "a".repeat(64),
            offset,
            size,
            executable: false,
            next: (end < size).then_some(end),
            data: STANDARD.encode(bytes),
        }
    }

    async fn stream(
        parts: Vec<TreeResult>,
        output: &mut impl Write,
        tty: bool,
    ) -> anyhow::Result<()> {
        let mut replies = parts.into_iter();
        read_into(
            "file".into(),
            None,
            async |_| replies.next().context("unexpected continuation"),
            output,
            tty,
        )
        .await
    }

    #[tokio::test]
    async fn streams_binary_and_pins_the_first_revision_before_the_next_request() {
        let mut out = Vec::new();
        let mut requests = Vec::new();
        let result = read_into(
            "file".into(),
            None,
            async |request| {
                requests.push(request);
                if requests.len() == 1 {
                    Ok(part(0, &[0, 255], MAX_FILE))
                } else {
                    bail!("connection lost")
                }
            },
            &mut out,
            false,
        )
        .await;
        assert!(result.is_err());
        assert_eq!(out, [0, 255]);
        assert_eq!(
            requests,
            [None, Some("a".repeat(64))]
                .into_iter()
                .zip([0, 2])
                .map(|(revision, offset)| TreeAction::Read {
                    path: "file".into(),
                    revision,
                    offset: Some(offset)
                })
                .collect::<Vec<_>>()
        );
    }

    #[tokio::test]
    async fn stops_requesting_chunks_when_the_output_fails() {
        let mut calls = 0;
        let result = read_into(
            "file".into(),
            None,
            async |_| {
                calls += 1;
                Ok(part(0, b"a", 2))
            },
            &mut [][..],
            false,
        )
        .await;
        assert!(result.is_err());
        assert_eq!(calls, 1);
    }

    #[tokio::test]
    async fn rejects_bad_chunks_before_writing_them() -> anyhow::Result<()> {
        let mut out = Vec::new();
        stream(vec![part(0, b"", 0)], &mut out, false).await?;
        for invalid in [
            part(0, b"x", MAX_FILE + 1),
            part(0, b"", 1),
            part(0, b"ab", 1),
            part(0, &vec![0; CHUNK + 1], (CHUNK + 1) as u64),
        ] {
            assert!(stream(vec![invalid], &mut out, false).await.is_err());
            assert!(out.is_empty());
        }
        for (field, value) in [
            ("path", serde_json::json!("other")),
            ("revision", serde_json::json!("b".repeat(64))),
            ("offset", serde_json::json!(0)),
            ("size", serde_json::json!(3)),
            ("executable", serde_json::json!(true)),
            ("data", serde_json::json!("??")),
            ("next", serde_json::json!(1)),
            ("data", serde_json::json!("")),
        ] {
            let mut reply = serde_json::to_value(part(1, b"b", 2))?;
            reply[field] = value;
            let invalid = serde_json::from_value(reply)?;
            out.clear();
            assert!(
                stream(vec![part(0, b"a", 2), invalid], &mut out, false)
                    .await
                    .is_err()
            );
            assert_eq!(out, b"a");
        }
        Ok(())
    }

    #[tokio::test]
    async fn terminal_checks_include_utf8_and_controls_split_between_chunks() -> anyhow::Result<()>
    {
        let text = "line\t🌲\r\n";
        let mut out = Vec::new();
        let parts = text
            .as_bytes()
            .iter()
            .enumerate()
            .map(|(i, b)| part(i as u64, &[*b], text.len() as u64))
            .collect();
        stream(parts, &mut out, true).await?;
        assert_eq!(out, text.as_bytes());
        for bad in [&b"\xff"[..], b"\xf0\x9f", b"\x1b[m", b"\xc2\x9b"] {
            out.clear();
            let parts = bad
                .iter()
                .enumerate()
                .map(|(i, b)| part(i as u64, &[*b], bad.len() as u64))
                .collect();
            assert!(stream(parts, &mut out, true).await.is_err());
            assert!(out.is_empty());
        }
        Ok(())
    }

    #[test]
    fn empty_and_binary_files_are_valid_without_truncating_large_input() -> anyhow::Result<()> {
        assert_eq!(encode(&[][..])?, "");
        assert_eq!(encode(&[255u8, 0, 1][..])?, "/wAB");
        assert!(encode(vec![0; CHUNK + 1].as_slice()).is_err());
        assert!(
            super::super::decode(
                "tree.write",
                r#"{"data":"","expected":"base","path":"x","key":"cmd"}"#
            )
            .is_ok()
        );
        assert!(
            super::super::decode(
                "tree.write",
                r#"{"data":"","expected":"base","path":"","key":"cmd"}"#
            )
            .is_err()
        );
        Ok(())
    }
}
