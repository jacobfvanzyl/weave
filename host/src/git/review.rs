//! A comparison is local to one attached Thread. Resolve branch names to commit
//! ids before listing changes. Only a name in that list can request either side.

use std::collections::BTreeMap;
use std::path::Path;
use std::process::Stdio;

use agent_client_protocol::Error;
use tokio::io::AsyncReadExt;
use weave_host_protocol::errors;
use weave_host_protocol::review::ChangeKind;
use weave_host_protocol::review::ChangedFile;
use weave_host_protocol::review::MAX_FILES;
use weave_host_protocol::review::ReviewCommit;
use weave_host_protocol::review::ReviewRequest;
use weave_host_protocol::review::ReviewResponse;
use weave_host_protocol::review::ReviewSource;
use weave_host_protocol::worktrees::GitLocation;

use super::Git;
use super::READ_TIMEOUT;

mod contents;

const LIST_BYTES: usize = 512 * 1024;

struct Review<'a> {
    git: &'a Git,
    location: &'a GitLocation,
}

fn failed() -> Error {
    errors::git_failed("Could not read the comparison on this Host. Refresh Git changes.")
}

fn stale() -> Error {
    errors::git_failed("The selected change is no longer available. Refresh Git changes.")
}

impl Git {
    pub(crate) async fn review(
        &self,
        location: &GitLocation,
        request: ReviewRequest,
    ) -> Result<ReviewResponse, Error> {
        let review = Review {
            git: self,
            location,
        };
        tokio::time::timeout(READ_TIMEOUT, review.compare(request))
            .await
            .map_err(|_| errors::git_failed("Reading Git changes timed out."))?
    }
}

struct Output {
    bytes: Vec<u8>,
    truncated: bool,
}

impl Review<'_> {
    // The regular Git runner reads a whole response. Here names, subjects and
    // especially blobs can be very large. Drop the subprocess at the byte limit.
    async fn run(&self, args: &[&str], limit: usize) -> Result<Output, Error> {
        let mut child = Git::command(
            &self.location.worktree,
            &[
                "--no-pager",
                "--no-replace-objects",
                "--literal-pathspecs",
                "-c",
                "core.fsmonitor=false",
                "-c",
                "log.showSignature=false",
                "-c",
                "submodule.recurse=false",
            ],
            self.git.environment.vars(),
        )
        .env("GIT_NO_LAZY_FETCH", "1")
        .env("GIT_ALLOW_PROTOCOL", "")
        .args(args)
        .stderr(Stdio::null())
        .spawn()
        .map_err(|_| failed())?;
        let mut bytes = Vec::new();
        child
            .stdout
            .take()
            .ok_or_else(failed)?
            .take((limit + 1) as u64)
            .read_to_end(&mut bytes)
            .await
            .map_err(|_| failed())?;
        if bytes.len() > limit {
            bytes.truncate(limit);
            return Ok(Output {
                bytes,
                truncated: true,
            });
        }
        if !child.wait().await.map_err(|_| failed())?.success() {
            return Err(failed());
        }
        Ok(Output {
            bytes,
            truncated: false,
        })
    }

    async fn line(&self, args: &[&str]) -> Result<String, Error> {
        let output = self.run(args, 8192).await?;
        if output.truncated {
            return Err(failed());
        }
        let text = String::from_utf8(output.bytes).map_err(|_| failed())?;
        Ok(text.trim_end_matches('\n').to_owned())
    }

    async fn verify_location(&self) -> Result<(), Error> {
        let top = self.line(&["rev-parse", "--show-toplevel"]).await?;
        let info = self
            .run(&["worktree", "list", "--porcelain", "-z"], LIST_BYTES)
            .await?;
        let primary = info
            .bytes
            .split(|&c| c == 0)
            .next()
            .and_then(|field| field.strip_prefix(b"worktree "))
            .ok_or_else(failed)?;
        if Path::new(&top) != self.location.worktree
            || primary != self.location.repo.as_os_str().as_encoded_bytes()
        {
            return Err(errors::not_a_repository(&self.location.worktree));
        }
        Ok(())
    }

    async fn history(&self, head: &str) -> Result<Vec<ReviewCommit>, Error> {
        let output = self
            .run(
                &["log", "-n", "40", "-z", "--format=%H%x00%s", head, "--"],
                LIST_BYTES,
            )
            .await?;
        let mut fields = output.bytes.split(|&c| c == 0);
        let mut commits = Vec::new();
        while let (Some(oid), Some(subject)) = (fields.next(), fields.next()) {
            let oid = std::str::from_utf8(oid).map_err(|_| failed())?.to_owned();
            let subject = String::from_utf8_lossy(subject).chars().take(180).collect();
            commits.push(ReviewCommit { oid, subject });
        }
        Ok(commits)
    }

    async fn compare(&self, request: ReviewRequest) -> Result<ReviewResponse, Error> {
        self.verify_location().await?;
        let listing = request.path.is_none();
        let tip = match self.line(&["rev-parse", "--verify", "HEAD^{commit}"]).await {
            Ok(head) => Some(head),
            // A newly initialized repository has no HEAD commit.
            Err(_) => {
                let branch = self.line(&["symbolic-ref", "HEAD"]).await?;
                if !self
                    .line(&["for-each-ref", "--count=1", &branch])
                    .await?
                    .is_empty()
                {
                    return Err(failed());
                }
                None
            }
        };
        let mut branches = Vec::new();
        if listing || matches!(request.source, ReviewSource::Branch { .. }) {
            let names = self
                .run(
                    &[
                        "for-each-ref",
                        "--count=200",
                        "--format=%(refname:strip=2)",
                        "refs/heads/",
                    ],
                    LIST_BYTES,
                )
                .await?;
            branches = names
                .bytes
                .split_inclusive(|&c| c == b'\n')
                .filter_map(|name| {
                    std::str::from_utf8(name.strip_suffix(b"\n")?)
                        .ok()
                        .map(str::to_owned)
                })
                .collect();
        }
        let mut commits = Vec::new();
        if (listing || matches!(request.source, ReviewSource::Commit { .. }))
            && let Some(head) = &tip
        {
            commits = self.history(head).await?;
        }
        let working = matches!(request.source, ReviewSource::Working);
        let (base, head) = match &request.source {
            ReviewSource::Working => (tip.clone(), tip),
            ReviewSource::Branch { name } => {
                if !branches.contains(name) {
                    return Err(stale());
                }
                let head = tip.ok_or_else(stale)?;
                let base = self
                    .line(&["merge-base", &format!("refs/heads/{name}"), &head])
                    .await
                    .map_err(|_| errors::git_failed("No common base with this branch."))?;
                (Some(base), Some(head))
            }
            ReviewSource::Commit { oid } => {
                if !commits.iter().any(|commit| &commit.oid == oid) {
                    return Err(stale());
                }
                let parents = self
                    .line(&["rev-list", "-1", "--parents", oid, "--"])
                    .await?;
                (
                    parents.split_whitespace().nth(1).map(str::to_owned),
                    Some(oid.clone()),
                )
            }
        };
        let (files, truncated) = self
            .changes(working, base.as_deref(), head.as_deref())
            .await?;
        let comparison = if let Some(path) = request.path {
            let file = files
                .iter()
                .find(|file| file.path == path)
                .ok_or_else(stale)?;
            let result = self
                .contents(&request.source, base.as_deref(), head.as_deref(), file)
                .await?;
            self.verify_location().await?;
            Some(result)
        } else {
            None
        };
        Ok(ReviewResponse {
            repo: self.location.repo.clone(),
            worktree: self.location.worktree.clone(),
            head,
            base,
            files,
            truncated,
            comparison,
            branches: if listing { branches } else { Vec::new() },
            commits: if listing { commits } else { Vec::new() },
        })
    }

    async fn changes(
        &self,
        working: bool,
        base: Option<&str>,
        head: Option<&str>,
    ) -> Result<(Vec<ChangedFile>, bool), Error> {
        let mut args = if !working && base.is_none() {
            vec!["diff-tree", "--root", "-r", "--no-commit-id"]
        } else {
            vec!["diff"]
        };
        args.extend([
            "--name-status",
            "-z",
            "--no-ext-diff",
            "--no-textconv",
            "--find-renames",
            "-l300",
            "--ignore-submodules=dirty",
        ]);
        if let Some(base) = base {
            args.push(base);
        } else if working {
            args.push("--cached");
        }
        if !working {
            args.push(head.ok_or_else(failed)?);
        }
        args.push("--");
        let raw = self.run(&args, LIST_BYTES).await?;
        let mut changes = Changes::default();
        changes.tracked(raw);
        if working {
            changes.untracked(
                self.run(
                    &["ls-files", "--others", "--exclude-standard", "-z"],
                    LIST_BYTES,
                )
                .await?,
            );
            changes.conflicts(
                self.run(&["ls-files", "--unmerged", "-z"], LIST_BYTES)
                    .await?,
            );
        }
        Ok((changes.files.into_values().collect(), changes.truncated))
    }
}

#[derive(Default)]
struct Changes {
    files: BTreeMap<String, ChangedFile>,
    truncated: bool,
}

fn path_name(bytes: &[u8]) -> Option<&str> {
    let path = std::str::from_utf8(bytes).ok()?;
    if path
        .split('/')
        .any(|part| matches!(part, "" | "." | "..") || part.eq_ignore_ascii_case(".git"))
    {
        return None;
    }
    Some(path)
}

impl Changes {
    fn add(&mut self, name: &[u8], previous: Option<&[u8]>, kind: ChangeKind) {
        let Some(path) = path_name(name) else {
            self.truncated = true;
            return;
        };
        if self.files.len() >= MAX_FILES && !self.files.contains_key(path) {
            self.truncated = true;
            return;
        }
        let previous_path = previous.and_then(path_name).map(str::to_owned);
        if previous.is_some() && previous_path.is_none() {
            self.truncated = true;
            return;
        }
        self.files.insert(
            path.to_owned(),
            ChangedFile {
                path: path.to_owned(),
                previous_path,
                kind,
            },
        );
    }

    fn tracked(&mut self, output: Output) {
        self.truncated |= output.truncated;
        let mut fields = records(&output.bytes);
        while let (Some(status), Some(first)) = (fields.next(), fields.next()) {
            let kind = match status.first() {
                Some(b'A') => ChangeKind::Added,
                Some(b'D') => ChangeKind::Deleted,
                Some(b'T') => ChangeKind::TypeChanged,
                Some(b'U') => ChangeKind::Conflict,
                Some(b'R' | b'C') => {
                    if let Some(next) = fields.next() {
                        self.add(next, Some(first), ChangeKind::Renamed);
                    }
                    continue;
                }
                _ => ChangeKind::Modified,
            };
            self.add(first, None, kind);
        }
    }

    fn untracked(&mut self, output: Output) {
        self.truncated |= output.truncated;
        for path in records(&output.bytes) {
            // A staged deletion may have been recreated on disk.
            let kind = if path_name(path).is_some_and(|name| self.files.contains_key(name)) {
                ChangeKind::Modified
            } else {
                ChangeKind::Untracked
            };
            self.add(path, None, kind);
        }
    }

    fn conflicts(&mut self, output: Output) {
        self.truncated |= output.truncated;
        for entry in records(&output.bytes) {
            if let Some(tab) = entry.iter().position(|&c| c == b'\t') {
                self.add(&entry[tab + 1..], None, ChangeKind::Conflict);
            }
        }
    }
}

/// Never treat the last partial record of a truncated response as a file name.
fn records(bytes: &[u8]) -> impl Iterator<Item = &[u8]> {
    bytes
        .split_inclusive(|&b| b == 0)
        .filter_map(|record| record.strip_suffix(&[0]))
}
