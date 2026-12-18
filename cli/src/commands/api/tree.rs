//! Files are addressed by a paired directory and an exact Working Tree revision.
//! No platform paths, storage locators or file contents go into command arguments.
use std::io::IsTerminal as _;
use std::io::Read as _;
use std::io::Write as _;
use std::process::ExitCode;

use anyhow::Context as _;
use anyhow::bail;
use anyhow::ensure;
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use clap::Args;
use clap::Subcommand;
use weave_remote::pairing::random_id;
use weave_thread_protocol::v2::DirectoryReply;
use weave_thread_protocol::v2::DirectoryRequest;
use weave_thread_protocol::v2::TreeAction;
use weave_thread_protocol::v2::TreeRefusal;
use weave_thread_protocol::v2::TreeResult;

use super::call::Call;
use super::native::request;

const CHUNK: usize = 256 * 1024;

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
    /// Write the complete file to stdout. Use redirection for binary data.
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

pub(super) async fn send(action: TreeAction) -> anyhow::Result<TreeResult> {
    let mutation = match &action {
        TreeAction::Write { path, key, .. } | TreeAction::Remove { path, key, .. } => {
            Some((key.clone(), path.clone()))
        }
        TreeAction::Rename { to, key, .. } => Some((key.clone(), to.clone())),
        _ => None,
    };
    let reply = request(DirectoryRequest::Tree { action })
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

async fn read(path: String, mut revision: Option<String>) -> anyhow::Result<()> {
    let mut bytes = Vec::new();
    let mut total = None;
    loop {
        let offset = bytes.len() as u64;
        let TreeResult::Read {
            path: received,
            revision: at,
            offset: from,
            size,
            data,
            next,
            ..
        } = send(TreeAction::Read {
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
                && revision.as_ref().is_none_or(|expected| expected == &at)
                && offset == from
                && total.is_none_or(|n| n == size)
                && size <= 8 * 1024 * 1024,
            "file identity or size changed"
        );
        let part = STANDARD.decode(data)?;
        ensure!(
            part.len() <= CHUNK && (size == 0 || !part.is_empty()),
            "invalid file chunk"
        );
        bytes.extend_from_slice(&part);
        let end = bytes.len() as u64;
        ensure!(
            end <= size && next == (end < size).then_some(end),
            "inconsistent file length"
        );
        if next.is_none() {
            break;
        }
        revision = Some(at);
        total = Some(size);
    }
    if std::io::stdout().is_terminal() {
        let text = std::str::from_utf8(&bytes).context("redirect binary data to a file")?;
        ensure!(
            !text
                .chars()
                .any(|c| c.is_control() && !matches!(c, '\n' | '\r' | '\t')),
            "redirect file contents with control characters"
        );
    }
    std::io::stdout().write_all(&bytes)?;
    Ok(())
}

pub async fn command(action: Tree) -> anyhow::Result<ExitCode> {
    let call = match action {
        Tree::Ls {
            path,
            revision,
            offset,
        } => Call::TreeList {
            path,
            revision,
            offset,
        },
        Tree::Read { path, revision } => {
            read(path, revision).await?;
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
