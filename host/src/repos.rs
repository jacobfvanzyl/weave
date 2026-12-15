//! `repos/init` (WVE-178): a directory on the Host's computer that is a git repository of its
//! own, with a client's first files committed in it alone, for a client that isn't on this
//! computer, as the Dispatcher making a Bot's home is. The Host knows nothing of what it's for.
//!
//! The directory is made, with its parents, unless it's there; `git init` makes it a repository
//! unless it's the top of one already. One that is, or would be, inside another repository's
//! work tree is refused before anything is made: its files would be committed there. The files
//! are written only when none of them is there, never over anything, and committed alone
//! (`commit --only`), as the user git's configuration or environment names, or left uncommitted
//! without one, saying so.

use std::collections::BTreeMap;
use std::collections::HashMap;
use std::io::Write as _;
use std::path::Component;
use std::path::Path;
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::Mutex;
use std::time::Duration;
use std::time::Instant;

use agent_client_protocol::Error;
use tokio::io::AsyncReadExt as _;
use tokio_util::sync::CancellationToken;
use weave_host_protocol::errors;
use weave_host_protocol::worktrees::CloneCredential;
use weave_host_protocol::worktrees::CloneRepositoryProgressNotification;
use weave_host_protocol::worktrees::CloneRepositoryRequest;
use weave_host_protocol::worktrees::CloneRepositoryResponse;
use weave_host_protocol::worktrees::FilesMade;
use weave_host_protocol::worktrees::InitRepositoryRequest;
use weave_host_protocol::worktrees::InitRepositoryResponse;
use weave_host_protocol::worktrees::RepositoryFile;

use crate::Shared;
use crate::git;
use crate::storage::lock;

/// Maximum time a single `git clone` may run before the Host gives up.
const CLONE_TIMEOUT: Duration = Duration::from_secs(30 * 60);
/// Minimum gap between progress notifications when neither phase nor percentage changed.
const PROGRESS_THROTTLE: Duration = Duration::from_millis(100);
/// Maximum non-progress stderr lines kept to report why a failed clone stopped.
const MAX_ERROR_LINES: usize = 20;
/// Variables that would redirect `git clone` into another repository.
const REPOSITORY_VARIABLES: &[&str] = &[
    "GIT_DIR",
    "GIT_WORK_TREE",
    "GIT_INDEX_FILE",
    "GIT_COMMON_DIR",
    "GIT_OBJECT_DIRECTORY",
    "GIT_ALTERNATE_OBJECT_DIRECTORIES",
    "GIT_NAMESPACE",
    "GIT_PREFIX",
];

/// In-flight `repos/clone` operations on this Host, keyed by `clone_id` so `repos/cloneCancel`
/// can abort one cleanly.
#[derive(Default)]
pub(crate) struct Clones {
    active: Mutex<HashMap<String, CancellationToken>>,
}

impl Clones {
    fn register(&self, clone_id: &str) -> Result<CancellationToken, Error> {
        let mut active = lock(&self.active);
        if active.contains_key(clone_id) {
            return Err(refused(format!(
                "a clone with id {clone_id} is running already"
            )));
        }
        let token = CancellationToken::new();
        active.insert(clone_id.to_owned(), token.clone());
        Ok(token)
    }

    fn finish(&self, clone_id: &str) {
        lock(&self.active).remove(clone_id);
    }

    pub(crate) fn cancel(&self, clone_id: &str) {
        if let Some(token) = lock(&self.active).get(clone_id) {
            token.cancel();
        }
    }
}

struct CloneGuard<'a> {
    clones: &'a Clones,
    clone_id: Option<String>,
}

impl Drop for CloneGuard<'_> {
    fn drop(&mut self) {
        if let Some(id) = &self.clone_id {
            self.clones.finish(id);
        }
    }
}

/// Expand `path` under `home` when it starts with `~`, or return it if already absolute.
pub(crate) fn expand_home(path: &Path, home: &Path) -> Option<PathBuf> {
    whole(path, home).ok()
}

/// Make the repository `request` asks for, with its files.
pub(crate) async fn init(
    shared: &Shared,
    request: InitRepositoryRequest,
) -> Result<InitRepositoryResponse, Error> {
    let path = whole(&request.path, &shared.home())?;
    let files = names(&request.files)?;
    if !files.is_empty() && request.message.trim().is_empty() {
        return Err(refused("files are committed with a message: give one"));
    }
    let git = &shared.git;
    // Where it is in git, from the directory or, before it's made, what it would be made in.
    let there = blocking({
        let path = path.clone();
        move || Ok(nearest(&path))
    })
    .await?;
    let initialized = match (git.work_tree_top(&there).await, there == path) {
        (Some(top), true) if top == git::canonical(&path) => false,
        (Some(top), _) => {
            return Err(refused(format!(
                "{} is inside the repository at {}, and a repository of its own is asked for",
                path.display(),
                top.display()
            )));
        }
        (None, _) => true,
    };
    let (path, created) = blocking({
        let path = path.clone();
        move || make_directory(&path)
    })
    .await?;
    if initialized {
        git.init(&path).await?;
    }
    let files = match files.is_empty() {
        true => None,
        false => Some(write_and_commit(shared, &path, request.files, &request.message).await?),
    };
    Ok(InitRepositoryResponse {
        path,
        created,
        initialized,
        files,
    })
}

/// Write `files` in `dir`, unless one of them is there, and commit them alone.
async fn write_and_commit(
    shared: &Shared,
    dir: &Path,
    files: Vec<RepositoryFile>,
    message: &str,
) -> Result<FilesMade, Error> {
    let paths: Vec<String> = files
        .iter()
        .map(|file| file.path.to_string_lossy().into_owned())
        .collect();
    let written = blocking({
        let dir = dir.to_path_buf();
        move || write(&dir, files)
    })
    .await?;
    if let Some(kept) = written {
        return Ok(FilesMade::Kept { file: kept });
    }
    let git = &shared.git;
    if !git.knows_who(dir).await {
        return Ok(FilesMade::Uncommitted {
            why: "git has no user.name and user.email to commit them as; set them with `git \
                  config --global`, then commit them"
                .to_owned(),
        });
    }
    let named: Vec<&str> = paths.iter().map(String::as_str).collect();
    Ok(match git.commit_only(dir, &named, message).await {
        Ok(()) => FilesMade::Committed,
        Err(error) => FilesMade::Uncommitted { why: error.message },
    })
}

/// Temporary private `GIT_ASKPASS` script that outputs `$WEAVE_GIT_USERNAME` / `$WEAVE_GIT_TOKEN`
/// without ever writing credentials to disk or `.git/config`. Removed on drop.
struct AskPass {
    dir: PathBuf,
    script: PathBuf,
}

impl AskPass {
    fn create() -> Result<Self, Error> {
        let mut nonce = [0u8; 8];
        getrandom::fill(&mut nonce)
            .map_err(|error| Error::internal_error().data(format!("randomness failed: {error}")))?;
        let suffix: String = nonce.iter().map(|b| format!("{b:02x}")).collect();
        let dir = std::env::temp_dir().join(format!("weave-clone-{suffix}"));
        std::fs::create_dir_all(&dir).map_err(|error| {
            Error::internal_error().data(format!("creating askpass dir: {error}"))
        })?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt as _;
            std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700)).map_err(
                |error| Error::internal_error().data(format!("chmod askpass dir: {error}")),
            )?;
        }
        let script = dir.join("askpass.sh");
        let body = "#!/bin/sh\ncase \"$1\" in\n  *[Uu]sername*) printf '%s\\n' \"$WEAVE_GIT_USERNAME\" ;;\n  *) printf '%s\\n' \"$WEAVE_GIT_TOKEN\" ;;\nesac\n";
        std::fs::write(&script, body).map_err(|error| {
            Error::internal_error().data(format!("writing askpass script: {error}"))
        })?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt as _;
            std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o700)).map_err(
                |error| Error::internal_error().data(format!("chmod askpass script: {error}")),
            )?;
        }
        Ok(Self { dir, script })
    }
}

impl Drop for AskPass {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

/// Clone the repository `request` asks for into `request.path`, forwarding git progress updates
/// to `on_progress` and aborting if `repos/cloneCancel` or `cancelled` fires.
pub(crate) async fn clone<F>(
    shared: &Shared,
    request: CloneRepositoryRequest,
    cancelled: CancellationToken,
    mut on_progress: F,
) -> Result<CloneRepositoryResponse, Error>
where
    F: FnMut(CloneRepositoryProgressNotification) + Send,
{
    let url = validate_url(&request.url)?;
    if let Some(cred) = &request.credential {
        validate_credential(url, cred)?;
    }
    let path = whole(&request.path, &shared.home())?;
    let clone_id = request
        .clone_id
        .as_deref()
        .map(str::trim)
        .filter(|id| !id.is_empty())
        .map(str::to_owned);

    let there = blocking({
        let path = path.clone();
        move || Ok(nearest(&path))
    })
    .await?;
    if let Some(top) = shared.git.work_tree_top(&there).await {
        return Err(refused(format!(
            "{} is inside the repository at {}, and a clone needs a directory outside any \
             repository",
            path.display(),
            top.display()
        )));
    }

    let created_dir = blocking({
        let path = path.clone();
        move || prepare_clone_destination(&path)
    })
    .await?;

    let token = match &clone_id {
        Some(id) => shared.clones.register(id)?,
        None => CancellationToken::new(),
    };
    let _guard = CloneGuard {
        clones: &shared.clones,
        clone_id: clone_id.clone(),
    };

    let mut env = shared.config.environment.vars();
    for variable in REPOSITORY_VARIABLES {
        env.remove(*variable);
    }
    env.insert("GIT_TERMINAL_PROMPT".to_owned(), "0".to_owned());
    env.entry("GIT_SSH_COMMAND".to_owned())
        .or_insert_with(|| "ssh -o BatchMode=yes".to_owned());

    let _askpass = match &request.credential {
        Some(cred) => {
            let helper = blocking(AskPass::create).await?;
            disable_git_credential_helpers(&mut env);
            env.insert(
                "GIT_ASKPASS".to_owned(),
                helper.script.display().to_string(),
            );
            env.insert("WEAVE_GIT_USERNAME".to_owned(), cred.username.clone());
            env.insert("WEAVE_GIT_TOKEN".to_owned(), cred.password.clone());
            Some(helper)
        }
        None => None,
    };

    let mut command = tokio::process::Command::new("git");
    command
        .arg("clone")
        .arg("--progress")
        .arg("--")
        .arg(url)
        .arg(&path)
        .env_clear()
        .envs(env)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .kill_on_drop(true);

    let mut child = command
        .spawn()
        .map_err(|error| errors::git_failed(format!("git clone couldn't be started: {error}")))?;
    let mut stderr = child
        .stderr
        .take()
        .ok_or_else(|| Error::internal_error().data("git clone stderr pipe missing"))?;

    let (progress_tx, mut progress_rx) =
        tokio::sync::mpsc::unbounded_channel::<CloneRepositoryProgressNotification>();
    let emit_id = clone_id.clone();
    let reader = tokio::spawn(async move {
        let mut buf = [0u8; 4096];
        let mut pending = Vec::new();
        let mut error_lines: Vec<String> = Vec::new();
        let mut last_sent: Option<(Option<String>, Option<u8>, Instant)> = None;
        loop {
            match stderr.read(&mut buf).await {
                Ok(0) => break,
                Ok(n) => {
                    for &byte in &buf[..n] {
                        if byte == b'\r' || byte == b'\n' {
                            handle_stderr_line(
                                &pending,
                                emit_id.as_deref(),
                                &progress_tx,
                                &mut error_lines,
                                &mut last_sent,
                            );
                            pending.clear();
                        } else if pending.len() < 4096 {
                            pending.push(byte);
                        }
                    }
                }
                Err(_) => break,
            }
        }
        if !pending.is_empty() {
            handle_stderr_line(
                &pending,
                emit_id.as_deref(),
                &progress_tx,
                &mut error_lines,
                &mut last_sent,
            );
        }
        error_lines
    });

    let outcome = tokio::time::timeout(CLONE_TIMEOUT, async {
        loop {
            tokio::select! {
                Some(progress) = progress_rx.recv() => {
                    on_progress(progress);
                }
                status = child.wait() => {
                    break Ok(status);
                }
                () = token.cancelled() => {
                    let _ = child.kill().await;
                    let _ = child.wait().await;
                    break Err("clone cancelled".to_owned());
                }
                () = cancelled.cancelled() => {
                    let _ = child.kill().await;
                    let _ = child.wait().await;
                    break Err("clone cancelled".to_owned());
                }
            }
        }
    })
    .await;

    let error_lines = reader.await.unwrap_or_default();
    while let Ok(progress) = progress_rx.try_recv() {
        on_progress(progress);
    }

    match outcome {
        Ok(Ok(Ok(status))) if status.success() => {
            let canonical = blocking({
                let path = path.clone();
                move || {
                    path.canonicalize()
                        .map_err(|error| refused(format!("{}: {error}", path.display())))
                }
            })
            .await?;
            let located = shared.git.locate(&canonical).await;
            Ok(CloneRepositoryResponse {
                path: canonical,
                remote: located.as_ref().and_then(|git| git.remote.clone()),
                branch: located.and_then(|git| git.branch),
            })
        }
        Ok(Ok(Ok(status))) => {
            cleanup_failed_clone(path, created_dir).await;
            let why = if error_lines.is_empty() {
                format!("git clone failed ({status})")
            } else {
                error_lines.join("\n")
            };
            Err(errors::git_failed(why))
        }
        Ok(Ok(Err(error))) => {
            cleanup_failed_clone(path, created_dir).await;
            Err(errors::git_failed(format!("git clone failed: {error}")))
        }
        Ok(Err(why)) => {
            cleanup_failed_clone(path, created_dir).await;
            Err(errors::git_failed(why))
        }
        Err(_) => {
            let _ = child.kill().await;
            let _ = child.wait().await;
            cleanup_failed_clone(path, created_dir).await;
            Err(errors::git_failed("git clone took too long"))
        }
    }
}

fn validate_url(url: &str) -> Result<&str, Error> {
    let trimmed = url.trim();
    if trimmed.is_empty() {
        return Err(refused("give a repository URL to clone"));
    }
    if trimmed.starts_with('-') {
        return Err(refused("repository URL cannot start with '-'"));
    }
    if trimmed.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return Err(refused(
            "repository URL cannot contain whitespace or control characters",
        ));
    }
    Ok(trimmed)
}

fn validate_credential(url: &str, cred: &CloneCredential) -> Result<(), Error> {
    if !url.starts_with("https://") {
        return Err(refused(
            "git credentials can only be used with https:// clone URLs",
        ));
    }
    if cred.username.is_empty()
        || cred.password.is_empty()
        || cred.username.chars().any(char::is_control)
        || cred.password.chars().any(char::is_control)
    {
        return Err(refused("invalid clone credential"));
    }
    Ok(())
}

/// Ensure `path` is safe to clone into: either absent (creating its parent directories if
/// needed) or an existing empty directory. Returns `true` when `path` itself did not exist yet.
fn prepare_clone_destination(path: &Path) -> Result<bool, Error> {
    match path.symlink_metadata() {
        Ok(meta) => {
            if !meta.is_dir() {
                return Err(refused(format!(
                    "{} already exists and isn't a directory",
                    path.display()
                )));
            }
            let mut entries = std::fs::read_dir(path)
                .map_err(|error| refused(format!("couldn't read {}: {error}", path.display())))?;
            if entries.next().is_some() {
                return Err(refused(format!(
                    "{} already exists and isn't empty",
                    path.display()
                )));
            }
            Ok(false)
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            if let Some(parent) = path.parent() {
                std::fs::create_dir_all(parent).map_err(|err| {
                    refused(format!("{} couldn't be made: {err}", parent.display()))
                })?;
            }
            Ok(true)
        }
        Err(error) => Err(refused(format!("{}: {error}", path.display()))),
    }
}

async fn cleanup_failed_clone(path: PathBuf, created_dir: bool) {
    let _ = tokio::task::spawn_blocking(move || {
        if created_dir {
            let _ = std::fs::remove_dir_all(&path);
        } else if let Ok(entries) = std::fs::read_dir(&path) {
            for entry in entries.flatten() {
                let target = entry.path();
                if target.is_dir() {
                    let _ = std::fs::remove_dir_all(&target);
                } else {
                    let _ = std::fs::remove_file(&target);
                }
            }
        }
    })
    .await;
}

/// Reset git's `credential.helper` list via `GIT_CONFIG_*` so a Host's global helper (such as
/// `osxkeychain` or `gh`) doesn't preempt our one-shot `GIT_ASKPASS` token.
fn disable_git_credential_helpers(env: &mut BTreeMap<String, String>) {
    let count = env
        .get("GIT_CONFIG_COUNT")
        .and_then(|value| value.parse::<usize>().ok())
        .unwrap_or(0);
    env.insert(
        format!("GIT_CONFIG_KEY_{count}"),
        "credential.helper".to_owned(),
    );
    env.insert(format!("GIT_CONFIG_VALUE_{count}"), String::new());
    env.insert("GIT_CONFIG_COUNT".to_owned(), (count + 1).to_string());
}

fn handle_stderr_line(
    raw: &[u8],
    clone_id: Option<&str>,
    progress_tx: &tokio::sync::mpsc::UnboundedSender<CloneRepositoryProgressNotification>,
    error_lines: &mut Vec<String>,
    last_sent: &mut Option<(Option<String>, Option<u8>, Instant)>,
) {
    let text = String::from_utf8_lossy(raw);
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return;
    }
    if let Some((phase, percent, message)) = parse_progress(trimmed) {
        if let Some(clone_id) = clone_id {
            let now = Instant::now();
            let should_send = match last_sent {
                Some((prev_phase, prev_pct, at)) => {
                    prev_phase != &phase
                        || prev_pct != &percent
                        || now.duration_since(*at) >= PROGRESS_THROTTLE
                }
                None => true,
            };
            if should_send {
                *last_sent = Some((phase.clone(), percent, now));
                let _ = progress_tx.send(CloneRepositoryProgressNotification {
                    clone_id: clone_id.to_owned(),
                    phase,
                    percent,
                    message,
                });
            }
        }
    } else {
        if error_lines.len() >= MAX_ERROR_LINES {
            error_lines.remove(0);
        }
        error_lines.push(trimmed.to_owned());
    }
}

/// Parse one stderr line from `git clone --progress` into `(phase, percent, message)` when it
/// looks like a progress line. Non-progress lines (like `fatal: ...`) return `None`.
fn parse_progress(line: &str) -> Option<(Option<String>, Option<u8>, String)> {
    let body = line.strip_prefix("remote:").map_or(line, str::trim);
    let phase = if body.starts_with("Cloning into ") {
        Some("cloning")
    } else if body.starts_with("Enumerating objects:") {
        Some("enumerating")
    } else if body.starts_with("Counting objects:") {
        Some("counting")
    } else if body.starts_with("Compressing objects:") {
        Some("compressing")
    } else if body.starts_with("Receiving objects:") {
        Some("receiving")
    } else if body.starts_with("Resolving deltas:") {
        Some("resolving")
    } else if body.starts_with("Updating files:") {
        Some("updating")
    } else {
        None
    }?;
    let percent = parse_percent(body);
    Some((Some(phase.to_owned()), percent, body.to_owned()))
}

fn parse_percent(text: &str) -> Option<u8> {
    let pct_idx = text.find('%')?;
    let before = &text[..pct_idx];
    let digits = before
        .rsplit(|c: char| !c.is_ascii_digit())
        .next()
        .filter(|s| !s.is_empty())?;
    digits.parse::<u8>().ok().map(|v| v.min(100))
}

/// `path` whole on this computer: `~/…` under `home`; anything else relative is refused.
fn whole(path: &Path, home: &Path) -> Result<PathBuf, Error> {
    if let Ok(under) = path.strip_prefix("~") {
        return Ok(match under.as_os_str().is_empty() {
            true => home.to_path_buf(),
            false => home.join(under),
        });
    }
    match path.is_absolute() {
        true => Ok(path.to_path_buf()),
        false => Err(refused(format!(
            "{} isn't a whole path, or one under ~, on this Host",
            path.display()
        ))),
    }
}

/// The files' paths, checked: each relative and within the directory, not in `.git`, once.
fn names(files: &[RepositoryFile]) -> Result<Vec<&Path>, Error> {
    let mut named: Vec<&Path> = Vec::new();
    for file in files {
        let path = file.path.as_path();
        let within = path.components().all(|component| match component {
            Component::Normal(name) => !name.eq_ignore_ascii_case(".git"),
            _ => false,
        });
        if path.as_os_str().is_empty() || !within {
            return Err(refused(format!(
                "{} isn't a file's path within the directory: give one relative to it, without \
                 `..` or `.git`",
                path.display()
            )));
        }
        if named.contains(&path) {
            return Err(refused(format!("{} is named twice", path.display())));
        }
        named.push(path);
    }
    Ok(named)
}

/// `path`, or the nearest directory above it that's there.
fn nearest(path: &Path) -> PathBuf {
    path.ancestors()
        .find(|ancestor| ancestor.symlink_metadata().is_ok())
        .unwrap_or(path)
        .to_path_buf()
}

/// Make `path`, with its parents, unless it's there: the directory with symlinks resolved, and
/// whether it was made.
fn make_directory(path: &Path) -> Result<(PathBuf, bool), Error> {
    let created = path.symlink_metadata().is_err();
    std::fs::create_dir_all(path)
        .map_err(|error| refused(format!("{} couldn't be made: {error}", path.display())))?;
    let canonical = path
        .canonicalize()
        .map_err(|error| refused(format!("{}: {error}", path.display())))?;
    if !canonical.is_dir() {
        return Err(refused(format!("{} isn't a directory", path.display())));
    }
    Ok((canonical, created))
}

/// Write `files` in `dir`, unless one of them is there: the first that is, if one is.
fn write(dir: &Path, files: Vec<RepositoryFile>) -> Result<Option<PathBuf>, Error> {
    if let Some(there) = files
        .iter()
        .find(|file| dir.join(&file.path).symlink_metadata().is_ok())
    {
        return Ok(Some(there.path.clone()));
    }
    for file in files {
        let path = dir.join(&file.path);
        let shown = file.path.display();
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)
                .map_err(|error| refused(format!("{shown} couldn't be written: {error}")))?;
        }
        // Nothing is written over.
        std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&path)
            .and_then(|mut written| written.write_all(file.text.as_bytes()))
            .map_err(|error| refused(format!("{shown} couldn't be written: {error}")))?;
    }
    Ok(None)
}

/// Run `work` off the dispatch loop's thread: a slow disk shouldn't hold it up.
async fn blocking<T: Send + 'static>(
    work: impl FnOnce() -> Result<T, Error> + Send + 'static,
) -> Result<T, Error> {
    tokio::task::spawn_blocking(work)
        .await
        .map_err(|error| Error::internal_error().data(error.to_string()))?
}

/// The request was wrong, or can't be done here, as `why` says: in the message, which a client
/// such as the Dispatcher passes on.
fn refused(why: impl Into<String>) -> Error {
    let mut error = Error::invalid_params();
    error.message = why.into();
    error
}

#[cfg(test)]
mod tests {
    use pretty_assertions::assert_eq;

    use super::*;

    fn file(path: &str) -> RepositoryFile {
        RepositoryFile {
            path: path.into(),
            text: String::new(),
        }
    }

    #[test]
    fn paths_are_whole_or_under_the_home() {
        let home = Path::new("/home/j");
        assert_eq!(
            whole(Path::new("~/bots/odin"), home).ok(),
            Some(PathBuf::from("/home/j/bots/odin"))
        );
        assert_eq!(
            whole(Path::new("~"), home).ok(),
            Some(PathBuf::from("/home/j"))
        );
        assert_eq!(
            whole(Path::new("/srv/odin"), home).ok(),
            Some(PathBuf::from("/srv/odin"))
        );
        assert!(whole(Path::new("bots/odin"), home).is_err());
        assert!(whole(Path::new("~odin"), home).is_err());
    }

    #[test]
    fn files_are_named_within_the_directory_once() {
        let files = [file("AGENTS.md"), file("notes/today.md")];
        let named = names(&files).expect("named");
        assert_eq!(named, [Path::new("AGENTS.md"), Path::new("notes/today.md")]);
        for wrong in [
            "",
            "../AGENTS.md",
            "/etc/passwd",
            "a/../b",
            ".git/config",
            "./x",
        ] {
            assert!(names(&[file(wrong)]).is_err(), "{wrong:?}");
        }
        assert!(names(&[file("a"), file("a")]).is_err());
    }

    #[test]
    fn parses_git_clone_progress_lines() {
        assert_eq!(
            parse_progress("Cloning into '/tmp/weave'..."),
            Some((
                Some("cloning".to_owned()),
                None,
                "Cloning into '/tmp/weave'...".to_owned()
            ))
        );
        assert_eq!(
            parse_progress("remote: Counting objects:  42% (50/120)"),
            Some((
                Some("counting".to_owned()),
                Some(42),
                "Counting objects:  42% (50/120)".to_owned()
            ))
        );
        assert_eq!(
            parse_progress("Receiving objects: 100% (120/120), 1.24 MiB | 2.10 MiB/s, done."),
            Some((
                Some("receiving".to_owned()),
                Some(100),
                "Receiving objects: 100% (120/120), 1.24 MiB | 2.10 MiB/s, done.".to_owned()
            ))
        );
        assert_eq!(parse_progress("fatal: repository not found"), None);
    }

    #[test]
    fn validates_clone_urls_and_credentials() {
        assert!(validate_url("https://github.com/owner/repo.git").is_ok());
        assert!(validate_url("git@github.com:owner/repo.git").is_ok());
        assert!(validate_url("").is_err());
        assert!(validate_url("--upload-pack=evil").is_err());
        assert!(validate_url("https://example.com/a b").is_err());

        let cred = CloneCredential {
            username: "x-access-token".to_owned(),
            password: "tok".to_owned(),
        };
        assert!(validate_credential("https://github.com/owner/repo.git", &cred).is_ok());
        assert!(validate_credential("git@github.com:owner/repo.git", &cred).is_err());
        assert!(validate_credential("http://github.com/owner/repo.git", &cred).is_err());
    }
}
