//! All Git operations are rooted at a particular checkout. Never switch,
//! reset, stash, clean, fetch or take over an existing destination.
use std::collections::HashSet;
use std::env;
use std::ffi::OsStr;
use std::os::unix::ffi::OsStrExt;
use std::path::Path;
use std::path::PathBuf;
use std::process::Command;
use std::process::Stdio;

use anyhow::Context;
use anyhow::Result;
use anyhow::bail;
use anyhow::ensure;

use crate::Directory;
use crate::Git;

fn command(path: &Path) -> Command {
    let mut git = Command::new("git");
    git.current_dir(path)
        .env_clear()
        .env("PATH", env::var_os("PATH").unwrap_or_default())
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env("GIT_CONFIG_GLOBAL", "/dev/null")
        .env("GIT_NO_LAZY_FETCH", "1")
        .env("GIT_ALLOW_PROTOCOL", "")
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_OPTIONAL_LOCKS", "0")
        .stdin(Stdio::null())
        .args([
            "-c",
            "core.hooksPath=/dev/null",
            "-c",
            "core.fsmonitor=false",
            "-c",
            "submodule.recurse=false",
        ]);
    git
}

fn run(path: &Path, args: &[&str], missing: bool) -> Result<Option<Vec<u8>>> {
    let mut git = command(path);
    // Only the read-only inventory needs the owner's global ignore rules.
    if args[0] == "ls-files" {
        git.env_remove("GIT_CONFIG_GLOBAL");
        for key in ["HOME", "XDG_CONFIG_HOME", "GIT_CONFIG_GLOBAL"] {
            if let Some(value) = env::var_os(key) {
                git.env(key, value);
            }
        }
    }
    let out = git.args(args).output().context("run local Git")?;
    if missing && out.status.code() == Some(1) {
        return Ok(None);
    }
    ensure!(
        out.status.success(),
        "git {} in {} failed: {}",
        args[0],
        path.display(),
        String::from_utf8_lossy(&out.stderr).trim()
    );
    Ok(Some(out.stdout))
}

fn query(path: &Path, args: &[&str]) -> Result<Option<String>> {
    run(path, args, true)?
        .map(|bytes| {
            let mut text = String::from_utf8(bytes)?;
            ensure!(text.pop() == Some('\n'), "invalid Git output");
            Ok(text)
        })
        .transpose()
}

pub(crate) fn init(path: &Path) -> Result<()> {
    run(
        path,
        &["init", "--quiet", "--initial-branch=main", "--template="],
        false,
    )?;
    Ok(())
}

pub(crate) fn checkout(path: &Path) -> Result<Option<(Directory, Git)>> {
    match path.join(".git").symlink_metadata() {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            ensure!(
                !(path.join("HEAD").exists()
                    && path.join("objects").is_dir()
                    && path.join("refs").is_dir()),
                "bare repository has no working files"
            );
            for parent in path.ancestors().skip(1) {
                ensure!(
                    !parent.join(".git").try_exists()?,
                    "initialize from the Git worktree root"
                );
            }
            return Ok(None);
        }
        Err(e) => return Err(e.into()),
        Ok(m) => ensure!(m.is_file() || m.is_dir(), "invalid .git entry"),
    }
    let root = query(path, &["rev-parse", "--show-toplevel"])?.context("missing Git root")?;
    ensure!(
        Path::new(&root).canonicalize()? == path,
        "expected the Git worktree root"
    );
    let common = query(
        path,
        &["rev-parse", "--path-format=absolute", "--git-common-dir"],
    )?
    .context("missing Git repository")?;
    let head = query(path, &["symbolic-ref", "--quiet", "HEAD"])?;
    let branch = head
        .as_deref()
        .map(|r| {
            r.strip_prefix("refs/heads/")
                .context("HEAD is not a local branch")
                .map(str::to_owned)
        })
        .transpose()?;
    let base_commit = query(path, &["rev-parse", "--verify", "--quiet", "HEAD^{commit}"])?;
    ensure!(
        branch.is_some() || base_commit.is_some(),
        "unresolved Git HEAD"
    );
    Ok(Some((
        Directory::open(Path::new(&common))?,
        Git {
            branch,
            base_commit,
        },
    )))
}

pub(crate) fn files(path: &Path) -> Result<HashSet<PathBuf>> {
    let output = run(
        path,
        &[
            "ls-files",
            "-z",
            "--cached",
            "--others",
            "--exclude-standard",
        ],
        false,
    )?
    .context("missing Git file selection")?;
    let mut files = HashSet::new();
    for name in output.split(|&c| c == 0).filter(|s| !s.is_empty()) {
        let path = Path::new(OsStr::from_bytes(name));
        files.extend(path.ancestors().map(Path::to_owned));
    }
    Ok(files)
}

fn existing(path: &Path, reference: &str) -> Result<Option<PathBuf>> {
    let output = run(path, &["worktree", "list", "--porcelain", "-z"], false)?
        .context("missing Git worktrees")?;
    let mut root = None;
    let mut found = None;
    for field in output.split(|&c| c == 0) {
        if let Some(dir) = field.strip_prefix(b"worktree ") {
            root = Some(PathBuf::from(OsStr::from_bytes(dir)));
        } else if field.strip_prefix(b"branch ") == Some(reference.as_bytes()) {
            ensure!(found.is_none(), "branch checked out more than once");
            found = Some(
                root.take()
                    .context("missing worktree path")?
                    .canonicalize()
                    .context("Git worktree is unavailable")?,
            );
        }
    }
    Ok(found)
}

pub(crate) fn open_branch(path: &Path, name: &str, create: bool) -> Result<PathBuf> {
    ensure!(
        !name.starts_with('-') && name != "HEAD" && name != "@",
        "invalid branch name"
    );
    let reference = format!("refs/heads/{name}");
    run(path, &["check-ref-format", &reference], false)?;
    if let Some(dir) = existing(path, &reference)? {
        return Ok(dir);
    }
    let exists = run(path, &["show-ref", "--verify", "--quiet", &reference], true)?.is_some();
    ensure!(
        exists || create,
        "unknown local branch {name:?}, use --create to start it"
    );
    let mut args = vec!["worktree", "add", "--quiet", "--no-guess-remote"];
    let start;
    if !exists {
        start = query(path, &["rev-parse", "--verify", "--quiet", "HEAD^{commit}"])?
            .context("make a first Git commit before starting another branch")?;
        args.extend(["--no-track", "-b", name]);
    } else {
        start = name.to_owned();
    }
    // Repository-local filters can run arbitrary programs during checkout.
    ensure!(
        run(
            path,
            &[
                "config",
                "--name-only",
                "--get-regexp",
                r"^filter\..*\.(process|smudge)$"
            ],
            true
        )?
        .is_none(),
        "open this worktree with Git first (custom checkout filter)"
    );
    let parent = path.parent().context("no worktree parent")?;
    let dir = tempfile::Builder::new()
        .prefix("weave-wt-")
        .tempdir_in(parent)?
        .keep();
    args.extend([
        "--",
        dir.to_str().context("non-UTF-8 worktree path")?,
        &start,
    ]);
    // After Git starts, keep even an incomplete checkout for inspection.
    if let Err(e) = run(path, &args, false) {
        bail!("worktree creation at {} failed: {e:#}", dir.display());
    }
    Ok(dir)
}
