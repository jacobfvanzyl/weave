//! The two ways to choose a worktree's starting point. Browsing only reads local refs.
//! An explicit fresh start fetches one branch, independently of the person's checkout.

use std::collections::BTreeMap;
use std::path::Path;
use std::process::Stdio;

use agent_client_protocol::Error;
use tokio::io::AsyncBufRead;
use tokio::io::AsyncBufReadExt as _;
use tokio::io::BufReader;
use weave_host_protocol::errors;
use weave_host_protocol::worktrees::ListWorktreeBasesRequest;
use weave_host_protocol::worktrees::ListWorktreeBasesResponse;
use weave_host_protocol::worktrees::RemoteBranch;
use weave_host_protocol::worktrees::WorktreeBase;

use super::Git;
use super::READ_TIMEOUT;
use super::WRITE_TIMEOUT;

const PAGE_SIZE: u32 = 100;

impl Git {
    pub(crate) async fn bases(
        &self,
        request: &ListWorktreeBasesRequest,
    ) -> Result<ListWorktreeBasesResponse, Error> {
        let dir = &request.repo;
        let config = self.configured_remotes(dir).await;
        let mut names: Vec<_> = remote_names(&config).collect();
        let preferred = if names.contains(&"origin") {
            Some("origin")
        } else {
            names.first().copied()
        };
        let default = match preferred {
            Some(remote) => self.remote_head(dir, remote).await,
            None => None,
        };
        // Remote names can contain slashes. Split at the longest configured prefix.
        names.sort_unstable_by_key(|name| std::cmp::Reverse(name.len()));

        // A large repository may have many thousands of refs. Stream them once, keeping only
        // a page of matches. Reading the ref name, id and symref needs no object or network I/O.
        let listing = async {
            let failed = |error| errors::git_failed(format!("Couldn't list git branches: {error}"));
            let mut child = Self::command(
                dir,
                &[
                    "for-each-ref",
                    "--sort=refname",
                    "--format=%(refname)%00%(objectname)%00%(symref)%00%(upstream:remotename)%00%(upstream:remoteref)",
                    "refs/heads",
                    "refs/remotes",
                ],
                self.environment.vars(),
            )
            .env("GIT_NO_LAZY_FETCH", "1")
            .stderr(Stdio::null())
            .spawn()
            .map_err(failed)?;
            let stdout = child
                .stdout
                .take()
                .ok_or_else(|| Error::internal_error().data("missing git stdout"))?;
            let result = page(
                BufReader::new(stdout),
                &names,
                preferred,
                default,
                request.query.as_deref().unwrap_or_default(),
                request.cursor.unwrap_or_default(),
            )
            .await
            .map_err(failed)?;
            if !child.wait().await.map_err(failed)?.success() {
                return Err(errors::not_a_repository(dir));
            }
            Ok(result)
        };
        tokio::time::timeout(READ_TIMEOUT, listing)
            .await
            .map_err(|_| errors::git_failed("Listing git branches took too long"))?
    }

    /// Only fetchable remotes. `git remote get-url origin` can give back the *path* "origin"
    /// for an incomplete remote without a URL. Ask for key names alone, never credentials.
    async fn configured_remotes(&self, dir: &Path) -> String {
        self.read(
            dir,
            &[
                "config",
                "--null",
                "--name-only",
                "--get-regexp",
                r"^remote\..+\.url$",
                ".+",
            ],
        )
        .await
        // No matching configuration is git's exit status 1.
        .unwrap_or_default()
    }

    /// Fetch into a private ref, never FETCH_HEAD or a shared remote-tracking ref: another
    /// checkout or fetch may run between these commands. Return only the fetched commit id.
    pub(super) async fn fetch_base(
        &self,
        dir: &Path,
        remote: &str,
        base: Option<&str>,
        mut environment: BTreeMap<String, String>,
    ) -> Result<String, Error> {
        // The client can name only a configured remote, never a path, URL or refspec.
        if !remote_names(&self.configured_remotes(dir).await).any(|name| name == remote) {
            return Err(errors::git_failed(
                "This remote is unavailable. Check the repository’s remotes or choose a local base.",
            ));
        }
        let source = if let Some(name) = base {
            self.check_branch_name(dir, name).await?;
            if name.starts_with("refs/") || name.starts_with(&format!("{remote}/")) {
                return Err(Error::invalid_params()
                    .data("Use a plain branch name without refs/ or the remote prefix"));
            }
            format!("refs/heads/{name}")
        } else {
            // Ask for today's default, even if the cached HEAD is stale.
            "HEAD".to_owned()
        };
        let mut nonce = [0; 16];
        getrandom::fill(&mut nonce)
            .map_err(|error| Error::internal_error().data(format!("randomness failed: {error}")))?;
        let target = format!(
            "refs/weave/worktree-base/{:032x}",
            u128::from_ne_bytes(nonce)
        );
        let spec = format!("{source}:{target}");
        environment
            .entry("GIT_SSH_COMMAND".to_owned())
            .or_insert_with(|| "ssh -o BatchMode=yes".to_owned());
        let mut command = Self::command(
            dir,
            &[
                "-c",
                "credential.interactive=false",
                "fetch",
                "--no-tags",
                "--no-prune",
                "--no-recurse-submodules",
                "--no-auto-maintenance",
                "--no-write-fetch-head",
                "--refmap=",
                "--",
                remote,
                &spec,
            ],
            environment,
        );
        // Use the Host's configured git helpers and SSH agent. Never prompt, log, or pass
        // through a transport diagnostic, which can include credentials in a remote URL.
        command
            .env("GIT_ASKPASS", "/usr/bin/false")
            .env("SSH_ASKPASS_REQUIRE", "never")
            .env("GCM_INTERACTIVE", "never")
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        let fetched = tokio::time::timeout(WRITE_TIMEOUT, command.status()).await;
        let result = if matches!(fetched, Ok(Ok(status)) if status.success()) {
            self.read(
                dir,
                &["rev-parse", "--verify", &format!("{target}^{{commit}}")],
            )
            .await
            .map(|head| head.trim().to_owned())
        } else {
            Err(errors::git_failed(format!(
                "Could not fetch {} from {remote}. Check the branch and the Host's access, or choose a local base.",
                base.unwrap_or("the default branch"),
            )))
        };
        let cleanup = self
            .read(dir, &["update-ref", "--no-deref", "-d", &target])
            .await;
        let head = result?;
        cleanup?;
        Ok(head)
    }
}

/// Read only remote names whose configuration has a URL. Git also accepts local
/// paths, refspecs and transport URLs where a remote name would ordinarily go.
fn remote_names(config: &str) -> impl Iterator<Item = &str> {
    config
        .split('\0')
        .filter_map(|key| key.strip_prefix("remote.")?.strip_suffix(".url"))
        .filter(|name| {
            !name.starts_with(['-', '~'])
                && !name.contains([':', '\\', '\u{fffd}'])
                && !name.chars().any(char::is_control)
                && name.split('/').all(|part| !matches!(part, "" | "." | ".."))
        })
}

/// Git's refname sort puts local branches before remote ones and main before master.
/// A later default branch can move at most two rows (local and preferred remote) to
/// the front. Retain that much overlap at the cursor until we have seen both namespaces.
async fn page(
    mut refs: impl AsyncBufRead + Unpin,
    remotes: &[&str],
    preferred: Option<&str>,
    mut default: Option<String>,
    query: &str,
    cursor: u32,
) -> std::io::Result<ListWorktreeBasesResponse> {
    let overlap = cursor.min(2);
    let mut skip = cursor - overlap;
    let limit = (PAGE_SIZE + overlap + 1) as usize;
    let mut first = Vec::new();
    let mut rest = Vec::new();
    let query = query.trim().to_lowercase();
    let mut line = Vec::new();
    loop {
        line.clear();
        if refs.read_until(b'\n', &mut line).await? == 0 {
            break;
        }
        // A ref that cannot be represented by the protocol must not be offered under
        // a different, lossy name. A symbolic ref such as origin/HEAD isn't a branch.
        let Ok(text) = std::str::from_utf8(&line) else {
            continue;
        };
        let Some((reference, fields)) = text.trim_end().split_once('\0') else {
            continue;
        };
        let mut fields = fields.split('\0');
        let (Some(head), Some("")) = (fields.next(), fields.next()) else {
            continue;
        };
        let (name, remote, label) = if let Some(name) = reference.strip_prefix("refs/heads/") {
            (name, None, name)
        } else if let Some(label) = reference.strip_prefix("refs/remotes/") {
            let Some((remote, name)) = remotes
                .iter()
                .find_map(|&remote| Some((remote, label.strip_prefix(remote)?.strip_prefix('/')?)))
                .or_else(|| label.split_once('/'))
            else {
                continue;
            };
            if name == "HEAD" {
                continue;
            }
            (name, Some(remote), label)
        } else {
            continue;
        };
        let candidate = remote.is_none() || remote == preferred;
        if candidate && default.is_none() && matches!(name, "main" | "master") {
            default = Some(name.to_owned());
        }
        let primary = candidate && default.as_deref() == Some(name);
        if (!primary && rest.len() == limit)
            || (!query.is_empty() && !label.to_lowercase().contains(&query))
        {
            continue;
        }
        if !primary && skip > 0 {
            skip -= 1;
            continue;
        }
        let rows = if primary { &mut first } else { &mut rest };
        let target = if let Some(remote) = remote {
            Some((remote, name))
        } else {
            fields.next().zip(
                fields
                    .next()
                    .and_then(|reference| reference.strip_prefix("refs/heads/")),
            )
        };
        let fetch = target
            .filter(|(remote, _)| remotes.contains(remote))
            .map(|(remote, name)| RemoteBranch {
                remote: remote.to_owned(),
                name: name.to_owned(),
            });
        rows.push(WorktreeBase {
            fetch,
            name: name.to_owned(),
            remote: remote.map(str::to_owned),
            head: head.to_owned(),
        });
    }
    let mut matches = first.into_iter().chain(rest).skip(overlap as usize);
    let branches = matches.by_ref().take(PAGE_SIZE as usize).collect();
    let next_cursor = matches.next().and_then(|_| cursor.checked_add(PAGE_SIZE));
    Ok(ListWorktreeBasesResponse {
        branches,
        next_cursor,
        has_origin: preferred == Some("origin"),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn worktree_bases_page_filters_before_paging_and_keeps_default_rows_first() {
        let mut refs = String::new();
        for n in 0..205 {
            refs.push_str(&format!("refs/heads/feature/{n:03}\0abc\0\n"));
        }
        refs.push_str("refs/heads/main\0def\0\nrefs/remotes/origin/main\0abc\0\n");
        let list = async |query: &str, cursor| {
            page(
                refs.as_bytes(),
                &["origin"],
                Some("origin"),
                None,
                query,
                cursor,
            )
            .await
            .expect("a page of refs")
        };
        let first = list("", 0).await;
        assert_eq!(first.branches.len(), PAGE_SIZE as usize);
        assert_eq!(first.branches[0].name, "main");
        assert_eq!(first.branches[1].remote.as_deref(), Some("origin"));
        assert_eq!(first.branches[99].name, "feature/097");
        assert_eq!(first.next_cursor, Some(100));
        let next = list("", 100).await;
        assert_eq!(next.branches[0].name, "feature/098");
        assert_eq!(next.next_cursor, Some(200));
        let last = list("", 200).await;
        assert_eq!(last.branches.len(), 7);
        assert_eq!(last.next_cursor, None);
        let filtered = list("FEATURE", 200).await;
        assert_eq!(filtered.branches.len(), 5);
        assert_eq!(filtered.branches[0].name, "feature/200");
        assert!(list("", u32::MAX).await.branches.is_empty());
    }
}
