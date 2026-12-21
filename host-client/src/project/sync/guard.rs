//! A fixed import policy and a fresh view of the Git index. Never send
//! ignored bytes, including staging or an exact retry of a pending commit.
use std::collections::BTreeSet;
use std::fs::File;
use std::io::BufRead as _;
use std::io::BufReader;
use std::io::Write as _;
use std::os::unix::fs::MetadataExt as _;
use std::os::unix::fs::OpenOptionsExt as _;
use std::path::Path;
use std::path::PathBuf;
use std::process::Stdio;

use anyhow::Context as _;
use anyhow::Result;
use anyhow::bail;
use anyhow::ensure;
use rustix::fs::OFlags;
use serde::Deserialize;
use serde::Serialize;
use serde_json::Value;

use super::super::Project;
use super::super::folder::scan;
use super::super::ledger;
use super::registry;
use super::selection::Review;

mod packed;

// check-ignore searches the index once per input path, including tracked
// paths which Git never ignores. Intersect a large worktree page with one
// fresh stage listing instead. Only exact stage-zero regular files qualify.
// Keep all other paths (including returned, untracked outputs) on Git's
// normal ignore check. Never reuse this result across pages or retries.
fn check_worktree(root: &Path, paths: &[&str]) -> Result<()> {
    if paths.len() < 64 {
        return check_git(root, paths.iter().copied());
    }
    let listing = scan::git_command(root)
        .args(["ls-files", "--cached", "--stage", "-z"])
        .output()?;
    ensure!(
        listing.status.success() && listing.stdout.len() <= 128 << 20,
        "Unable to check the worktree index."
    );
    let mut remaining: BTreeSet<_> = paths.iter().copied().collect();
    for row in listing.stdout.split(|b| *b == 0).filter(|s| !s.is_empty()) {
        let (meta, path) = std::str::from_utf8(row)?
            .split_once('\t')
            .context("Invalid Git index entry.")?;
        if (meta.starts_with("100644 ") || meta.starts_with("100755 ")) && meta.ends_with(" 0") {
            remaining.remove(path);
        }
    }
    check_git(root, remaining.into_iter())
}

fn checkout(root: &Path, identity: (u64, u64), required: bool) -> Result<bool> {
    let meta = scan::root_file(root)?.metadata()?;
    ensure!(
        (meta.dev(), meta.ino()) == identity,
        "The approved folder was moved or replaced."
    );
    let git = root.join(".git");
    ensure!(!git.is_symlink(), "Git metadata cannot be a symlink.");
    let present = git.try_exists()?;
    ensure!(
        !required || present,
        "Restore the checkout's .git directory before syncing."
    );
    Ok(present)
}

/// Git selects paths, never contents. Weave also checks the same Git rules
/// before each transfer since a scan is not an atomic filesystem snapshot.
pub(super) fn local_paths(
    root: &Path,
    identity: (u64, u64),
    git: bool,
) -> Result<BTreeSet<String>> {
    if !checkout(root, identity, git)? {
        return Ok(BTreeSet::new());
    }
    let output = scan::git_command(root)
        .args([
            "ls-files",
            "--others",
            "--ignored",
            "--exclude-standard",
            "--directory",
            "-z",
        ])
        .output()?;
    ensure!(
        output.status.success() && output.stdout.len() <= 24 << 20,
        "Unable to check local Git exclusions. Verify the checkout before syncing."
    );
    Ok(std::str::from_utf8(&output.stdout)?
        .split('\0')
        .filter(|p| !p.is_empty())
        .map(|s| s.trim_end_matches('/').to_owned())
        .collect())
}

pub(super) fn check_git<'a>(root: &Path, paths: impl Iterator<Item = &'a str>) -> Result<()> {
    let mut paths = paths.peekable();
    if paths.peek().is_none() {
        return Ok(());
    }
    let mut child = scan::git_command(root)
        .args(["check-ignore", "-z", "--stdin"])
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()?;
    let result = (|| -> Result<()> {
        let mut input =
            std::io::BufWriter::new(child.stdin.take().context("Git input unavailable.")?);
        for path in paths {
            scan::validate_path(path)?;
            input.write_all(b"./")?;
            input.write_all(path.as_bytes())?;
            input.write_all(&[0])?;
        }
        input.flush()?;
        Ok(())
    })();
    let code = child.wait()?.code();
    ensure!(
        code == Some(1),
        "Git excludes a path in this transfer, or its rules are unavailable. Review the checkout and retry."
    );
    result
}

fn field<'a>(v: &'a Value, key: &str) -> Result<&'a str> {
    v[key].as_str().context("Invalid sync page.")
}
fn token<'a>(v: &'a Value, key: &str) -> Result<&'a str> {
    let t = field(v, key)?;
    ensure!(ledger::valid(t), "Invalid staging token.");
    Ok(t)
}

#[derive(Serialize, Deserialize)]
struct Staged {
    operation: String,
    previous: Option<String>,
    token: String,
    paths: Vec<String>,
}

pub(super) struct Gate<'a> {
    project: &'a Project,
    root: &'a Path,
    identity: (u64, u64),
    git: bool,
    uploads: Option<&'a BTreeSet<String>>,
    log: PathBuf,
    id: &'a str,
    selection: packed::Selection,
    // The worktree's authenticated open already returned an exact head.
    // Consume only for the first query of this pass, never after a write.
    opening: Option<Value>,
}
impl<'a> Gate<'a> {
    pub fn new(project: &'a Project, review: &'a Review, id: &'a str) -> Result<Self> {
        Ok(Self {
            project,
            root: &review.root,
            identity: review.identity,
            git: review.git,
            uploads: None,
            opening: None,
            selection: packed::Selection::default(),
            id,
            log: registry::dir()?.join(format!("{id}.staged")),
        })
    }
    pub fn worktree(
        project: &'a Project,
        root: &'a Path,
        identity: (u64, u64),
        id: &'a str,
        uploads: &'a BTreeSet<String>,
        opening: Option<Value>,
    ) -> Result<Self> {
        ensure!(
            matches!(project.authority, super::super::Authority::Run(_)),
            "Expected a worktree run."
        );
        Ok(Self {
            project,
            root,
            identity,
            git: true,
            uploads: Some(uploads),
            opening,
            selection: packed::Selection::default(),
            id,
            log: registry::dir()?.join(format!("{id}.staged")),
        })
    }
    pub(super) fn direct(&self) -> Option<&Project> {
        self.project.direct.as_ref().map(|_| self.project)
    }
    pub(super) fn active(&self) -> Result<()> {
        if self.uploads.is_some() {
            // The Dispatcher revalidates the original, expiring personal
            // grant on every request, including a queued publication.
            checkout(self.root, self.identity, true)?;
            Ok(())
        } else {
            self.project.still_paired()
        }
    }
    fn selected(&self, path: &str) -> Result<()> {
        ensure!(
            self.uploads.is_none_or(|paths| paths.contains(path)),
            "An unselected file appeared during sync. Retry with the same request."
        );
        Ok(())
    }
    fn check<'s>(&self, paths: impl Iterator<Item = &'s str>) -> Result<()> {
        self.check_paths(paths, None)
    }
    fn check_paths<'s>(
        &self,
        paths: impl Iterator<Item = &'s str>,
        tracked: Option<&BTreeSet<String>>,
    ) -> Result<()> {
        let git = checkout(self.root, self.identity, self.git)?;
        let mut parents = BTreeSet::new();
        let policy = scan::rules()?;
        let paths = paths.collect::<Vec<_>>();
        for path in &paths {
            scan::validate_path(path)?;
            ensure!(policy.allows_file(path), "Local-only path in a sync page.");
            for parent in Path::new(*path).ancestors().skip(1) {
                if parent.as_os_str().is_empty() || !parents.insert(parent) {
                    break;
                }
                let full = self.root.join(parent);
                if full.try_exists()? {
                    ensure!(
                        !full.is_symlink() && !full.join(".git").try_exists()?,
                        "Nested Git checkouts and links need separate review."
                    );
                }
            }
        }
        if let Some(tracked) = tracked {
            // Every queued submit must verify the complete index against
            // this exact selection before transmission. Only untracked
            // paths need a separate ignore check here.
            check_git(
                self.root,
                paths.into_iter().filter(|p| !tracked.contains(*p)),
            )?;
        } else if self.uploads.is_some() {
            check_worktree(self.root, &paths)?;
        } else if git {
            check_git(self.root, paths.into_iter())?;
        }
        Ok(())
    }
    // The engine can recover a lost commit response in a different process.
    // Persist the path list before handing its stage token to the engine.
    pub(super) fn remember(
        &self,
        call: &Value,
        paths: Vec<String>,
        response: &Value,
    ) -> Result<()> {
        let page = Staged {
            operation: field(call, "operation")?.to_owned(),
            previous: serde_json::from_value(call["previous"].clone())?,
            token: token(response, "token")?.to_owned(),
            paths,
        };
        let mut file = File::options()
            .create(true)
            .mode(0o600)
            .write(true)
            .append(page.previous.is_some())
            .truncate(page.previous.is_none())
            .custom_flags(OFlags::NOFOLLOW.bits() as i32)
            .open(&self.log)?;
        serde_json::to_writer(&mut file, &page)?;
        file.write_all(b"\n")?;
        file.sync_all()?;
        if page.previous.is_none() {
            File::open(registry::dir()?)?.sync_all()?;
        }
        Ok(())
    }
    fn publish(&mut self, call: &Value) -> Result<()> {
        if let Some(paths) = self.selection.take(call)? {
            return self.check(paths.iter().map(String::as_str));
        }
        // Older pending operations predate engine replay. Require their
        // original on-disk chain of path receipts until they are settled.
        let file = File::options()
            .read(true)
            .custom_flags(OFlags::NOFOLLOW.bits() as i32)
            .open(&self.log)
            .context(
                "Keep both folders. The pending publication's local path receipt is missing.",
            )?;
        let mut previous = None;
        let mut paths = Vec::new();
        for line in BufReader::new(file).lines() {
            let page: Staged = serde_json::from_str(&line?)?;
            ensure!(
                Some(page.operation.as_str()) == call["operation"].as_str()
                    && page.previous == previous,
                "Staging selection changed."
            );
            previous = Some(page.token);
            paths.extend(page.paths);
        }
        ensure!(
            previous.as_deref() == Some(token(call, "token")?) && !paths.is_empty(),
            "Missing pages in the local publication receipt."
        );
        self.check(paths.iter().map(String::as_str))
    }

    pub fn packed(&self) -> bool {
        self.project.packed
    }

    pub fn reuse(&self) -> bool {
        self.project.reuse
    }

    fn source<'s>(&self, entry: &'s Value) -> Result<Option<&'s str>> {
        if entry["kind"] == "reuse" || entry.get("sourcePath").is_some() {
            ensure!(
                self.reuse() && entry.get("data").is_none(),
                "Unexpected content reference."
            );
            return Ok(Some(field(entry, "sourcePath")?));
        }
        Ok(None)
    }

    pub(super) fn submit(&self, request: &Value, tracked: &BTreeSet<String>) -> Result<()> {
        self.active()?;
        let kind = field(request, "kind")?;
        let mut paths = Vec::new();
        match kind {
            "part" => {
                let path = field(request, "path")?;
                self.selected(path)?;
                paths.push(path);
                paths.extend(self.source(request)?);
            }
            "stage" | "pack" => {
                for change in request["changes"]
                    .as_array()
                    .filter(|c| (1..=512).contains(&c.len()))
                    .context("Invalid upload selection.")?
                {
                    let path = field(change, "path")?;
                    if change["kind"] != "delete" {
                        self.selected(path)?;
                    }
                    paths.push(path);
                    paths.extend(self.source(change)?);
                }
            }
            _ => bail!("Unexpected upload operation."),
        }
        self.check_paths(paths.into_iter(), Some(tracked))?;
        ensure!(
            !registry::stopping(self.id)?,
            "Sync paused. The current operation is retained."
        );
        Ok(())
    }

    pub async fn call(&mut self, mut request: Value) -> Result<Value> {
        self.active()?;
        ensure!(
            !registry::stopping(self.id)?,
            "Sync paused. The current operation is retained."
        );
        if let Some(head) = self.opening.take()
            && request == serde_json::json!({"kind":"head"})
        {
            return Ok(head);
        }
        let kind = field(&request, "kind")?.to_owned();
        let mut staged = vec![];
        match kind.as_str() {
            "head" | "proof" | "manifest" | "browsePage" => {}
            "batch" if self.packed() => return self.batch(request).await,
            "probePack" | "seal" if self.packed() => {}
            "progress" | "guard" if self.packed() => {
                request
                    .as_object_mut()
                    .context("Invalid callback.")?
                    .remove("kind");
                if kind == "progress" {
                    self.project
                        .tracker
                        .sample(serde_json::from_value(request)?)?;
                } else {
                    self.guard(request)?;
                }
                return Ok(Value::Bool(true));
            }
            "readFiles" | "stage" => {
                let key = if kind == "stage" {
                    "changes"
                } else {
                    "requests"
                };
                let paths = request[key]
                    .as_array()
                    .context("Missing transfer paths.")?
                    .iter()
                    .map(|item| field(item, "path"))
                    .collect::<Result<Vec<_>>>()?;
                let mut sources = Vec::new();
                if kind == "stage" {
                    for change in request[key].as_array().context("Missing changes.")? {
                        sources.extend(self.source(change)?);
                        if change["kind"] != "delete" {
                            self.selected(field(change, "path")?)?;
                        }
                    }
                    staged = paths.iter().map(|s| (*s).to_owned()).collect();
                }
                self.check(paths.into_iter().chain(sources))?;
            }
            "part" => {
                let path = field(&request, "path")?;
                self.selected(path)?;
                self.check(std::iter::once(path).chain(self.source(&request)?))?;
            }
            "publish" => self.publish(&request)?,
            _ => bail!("Unsupported sync operation."),
        };
        let pin = if kind == "stage" {
            Some(
                serde_json::json!({"operation":request["operation"],"previous":request["previous"]}),
            )
        } else {
            None
        };
        ensure!(
            !registry::stopping(self.id)?,
            "Sync paused. The current operation is retained."
        );
        let result = self.project.call(request).await?;
        self.active()?;
        if kind == "publish" && result["kind"] == "published" {
            self.project.tracker.phase("published");
        }
        if let Some(pin) = pin {
            self.remember(&pin, staged, &result)?;
        }
        if matches!(kind.as_str(), "manifest" | "browsePage") {
            let key = if kind == "manifest" { "files" } else { "items" };
            let entries = result[key]
                .as_array()
                .context("Missing remote file listing.")?;
            self.check(
                entries
                    .iter()
                    .map(|item| field(item, "path"))
                    .collect::<Result<Vec<_>>>()?
                    .into_iter(),
            )?;
        }
        Ok(result)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn large_pages_follow_the_current_git_index_and_ignore_rules() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let root = dir.path();
        let git = |args: &[&str]| -> Result<()> {
            let output = scan::git_command(root).args(args).output()?;
            ensure!(output.status.success(), "Git fixture failed");
            Ok(())
        };
        git(&["init", "-q"])?;
        std::fs::write(root.join(".gitignore"), "*.bin\n")?;
        let files = (0..100)
            .map(|n| format!("path {n}.bin"))
            .collect::<Vec<_>>();
        for path in &files {
            std::fs::write(root.join(path), "tracked")?;
        }
        git(&["add", "-f", "--", "."])?;
        git(&["update-index", "--chmod=+x", "--", "path 1.bin"])?;
        let mut paths = files.iter().map(String::as_str).collect::<Vec<_>>();
        let compare = |paths: &[&str], allowed: bool| {
            assert_eq!(check_git(root, paths.iter().copied()).is_ok(), allowed);
            assert_eq!(check_worktree(root, paths).is_ok(), allowed);
        };
        compare(&paths, true);
        paths.push("new output");
        compare(&paths, true);
        std::fs::write(root.join(".gitignore"), "*.bin\nnew output\n")?;
        compare(&paths, false);
        paths.pop();
        compare(&paths, true);
        git(&["rm", "-q", "--cached", "--", "path 91.bin"])?;
        compare(&paths, false);
        Ok(())
    }
}
