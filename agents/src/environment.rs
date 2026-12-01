//! The environment agents start in. A Host started by launchd has almost none of its own, so
//! the Host captures the user's login shell environment, as a terminal they open gets it, and
//! lays it over its own.

use std::collections::BTreeMap;
use std::path::Path;
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::Arc;
use std::sync::PoisonError;
use std::sync::RwLock;
use std::sync::Weak;
use std::time::Duration;
use std::time::SystemTime;
use std::time::UNIX_EPOCH;

use anyhow::Context;
use anyhow::bail;

/// How long the login shell may take to start, when the Host starts.
pub const CAPTURE_TIMEOUT: Duration = Duration::from_secs(10);

/// How a Host that couldn't capture the login shell's environment at startup keeps trying
/// (WVE-244): each try may take `timeout`, and they're `delays` apart, then `every` apart.
#[derive(Clone, Debug)]
pub struct Retry {
    pub timeout: Duration,
    pub delays: Vec<Duration>,
    pub every: Duration,
}

impl Default for Retry {
    /// 30 s a try, 5, 10, 20 and 40 s apart, then a minute apart until one succeeds: right
    /// after login the disk or network the shell's startup files wait on may not be ready.
    fn default() -> Self {
        Self {
            timeout: Duration::from_secs(30),
            delays: [5, 10, 20, 40].map(Duration::from_secs).to_vec(),
            every: Duration::from_secs(60),
        }
    }
}

/// Printed before the environment, so whatever the shell's startup files print comes first
/// and is skipped.
const MARKER: &[u8] = b"__WEAVE_ENVIRONMENT__\0";

/// Variables that describe the capturing shell rather than the user's settings.
const SHELL_STATE: [&str; 4] = ["_", "SHLVL", "PWD", "OLDPWD"];

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Environment {
    pub vars: BTreeMap<String, String>,
    pub source: Source,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Source {
    /// The login shell's, over the process's own.
    LoginShell,
    /// The process's own only.
    #[default]
    Process,
}

impl Environment {
    /// This process's own environment.
    pub fn process() -> Self {
        Self {
            vars: process_vars(),
            source: Source::Process,
        }
    }

    /// This process's environment with the login shell's over it, or this process's alone
    /// when the shell can't be captured within `timeout`, logging why. [`LiveEnvironment`]
    /// keeps trying.
    pub async fn capture(timeout: Duration) -> Self {
        let shell = user_shell();
        match Self::login(&shell, timeout).await {
            Ok(environment) => environment,
            Err(error) => {
                tracing::warn!(
                    shell = %shell.display(),
                    "couldn't capture the login shell's environment; agents get the Host's: \
                     {error:#}"
                );
                Self::process()
            }
        }
    }

    /// This process's environment with `shell`'s over it.
    async fn login(shell: &Path, timeout: Duration) -> anyhow::Result<Self> {
        let mut environment = Self::process();
        environment.vars.extend(login_shell(shell, timeout).await?);
        environment.source = Source::LoginShell;
        Ok(environment)
    }
}

/// The environment agents start in, as it is now: a Host that couldn't capture the login
/// shell's when it started keeps trying in the background, and agents started after a try
/// succeeds get it, with no restart (WVE-244). Clones share it.
#[derive(Clone, Debug)]
pub struct LiveEnvironment(Arc<RwLock<Live>>);

#[derive(Debug)]
struct Live {
    environment: Environment,
    retrying: Option<Retrying>,
}

/// A capture that keeps being tried after the one at startup failed.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Retrying {
    /// When the capture at startup failed, in milliseconds since the Unix epoch.
    pub since_ms: u64,
    /// The tries since then.
    pub attempts: u32,
    /// Why the last one failed.
    pub error: String,
}

impl LiveEnvironment {
    /// `environment`, which nothing changes.
    pub fn fixed(environment: Environment) -> Self {
        Self(Arc::new(RwLock::new(Live {
            environment,
            retrying: None,
        })))
    }

    /// The login shell's environment over this process's, as [`Environment::capture`] takes
    /// it within `timeout`; when that fails, this process's, while a task keeps trying as
    /// [`Retry::default`] says. Needs a Tokio runtime.
    pub async fn capture(timeout: Duration) -> Self {
        Self::capture_with(user_shell(), timeout, Retry::default()).await
    }

    /// [`Self::capture`] with `shell`, retrying as `retry` says.
    pub async fn capture_with(shell: PathBuf, timeout: Duration, retry: Retry) -> Self {
        let error = match Environment::login(&shell, timeout).await {
            Ok(environment) => return Self::fixed(environment),
            Err(error) => error,
        };
        tracing::warn!(
            shell = %shell.display(),
            "couldn't capture the login shell's environment; agents get the Host's until a \
             try succeeds: {error:#}"
        );
        let live = Self(Arc::new(RwLock::new(Live {
            environment: Environment::process(),
            retrying: Some(Retrying {
                since_ms: now_ms(),
                attempts: 0,
                error: format!("{error:#}"),
            }),
        })));
        tokio::spawn(keep_trying(Arc::downgrade(&live.0), shell, retry));
        live
    }

    /// The environment as it is now.
    pub fn get(&self) -> Environment {
        self.read(|live| live.environment.clone())
    }

    /// Its variables, as they are now.
    pub fn vars(&self) -> BTreeMap<String, String> {
        self.read(|live| live.environment.vars.clone())
    }

    pub fn source(&self) -> Source {
        self.read(|live| live.environment.source)
    }

    /// While the login shell's environment couldn't be captured yet, how the tries go.
    pub fn retrying(&self) -> Option<Retrying> {
        self.read(|live| live.retrying.clone())
    }

    fn read<T>(&self, read: impl FnOnce(&Live) -> T) -> T {
        read(&self.0.read().unwrap_or_else(PoisonError::into_inner))
    }
}

impl From<Environment> for LiveEnvironment {
    fn from(environment: Environment) -> Self {
        Self::fixed(environment)
    }
}

/// Try `shell` again as `retry` says until it gives an environment, then put it in `live`;
/// stop early once nothing holds `live`.
async fn keep_trying(live: Weak<RwLock<Live>>, shell: PathBuf, retry: Retry) {
    let delays = retry
        .delays
        .iter()
        .copied()
        .chain(std::iter::repeat(retry.every));
    for delay in delays {
        tokio::time::sleep(delay).await;
        let Some(held) = live.upgrade() else {
            return;
        };
        drop(held);
        let tried = Environment::login(&shell, retry.timeout).await;
        let Some(held) = live.upgrade() else {
            return;
        };
        let mut live = held.write().unwrap_or_else(PoisonError::into_inner);
        match tried {
            Ok(environment) => {
                let attempts = live
                    .retrying
                    .as_ref()
                    .map_or(1, |retrying| retrying.attempts + 1);
                tracing::info!(
                    shell = %shell.display(),
                    attempts,
                    "captured the login shell's environment; agents started from now on get it"
                );
                live.environment = environment;
                live.retrying = None;
                return;
            }
            Err(error) => {
                if let Some(retrying) = live.retrying.as_mut() {
                    retrying.attempts += 1;
                    retrying.error = format!("{error:#}");
                    tracing::debug!(
                        attempts = retrying.attempts,
                        "still couldn't capture the login shell's environment: {error:#}"
                    );
                }
            }
        }
    }
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |since| {
            u64::try_from(since.as_millis()).unwrap_or(u64::MAX)
        })
}

fn process_vars() -> BTreeMap<String, String> {
    std::env::vars_os()
        .filter_map(|(name, value)| Some((name.into_string().ok()?, value.into_string().ok()?)))
        .collect()
}

/// `$SHELL`, else `/bin/sh`.
fn user_shell() -> PathBuf {
    std::env::var_os("SHELL")
        .filter(|shell| !shell.is_empty())
        .map_or_else(|| PathBuf::from("/bin/sh"), PathBuf::from)
}

/// The environment of `shell` started as an interactive login shell, so both its profile and
/// its rc files run.
///
/// The shell runs in a session of its own, without a terminal. An interactive shell's job
/// control otherwise takes over the terminal of whatever started the Host, and hands it to the
/// Host's process group when it exits, leaving that terminal's shell in the background, as
/// `weave daemon restart` did to the terminal it ran in (WVE-154).
pub async fn login_shell(
    shell: &Path,
    timeout: Duration,
) -> anyhow::Result<BTreeMap<String, String>> {
    let script = "printf '%s\\0' __WEAVE_ENVIRONMENT__; env -0";
    let mut command = tokio::process::Command::new(shell);
    command
        .args(["-l", "-i", "-c", script])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    #[cfg(unix)]
    // SAFETY: between fork and exec, setsid only makes the child a session leader; it allocates
    // nothing and takes no lock.
    unsafe {
        command.pre_exec(|| {
            if libc::setsid() == -1 {
                return Err(std::io::Error::last_os_error());
            }
            Ok(())
        });
    }
    let output = command.output();
    let output = tokio::time::timeout(timeout, output)
        .await
        .with_context(|| format!("it took longer than {}s", timeout.as_secs()))?
        .context("starting it")?;
    if !output.status.success() {
        bail!("it exited with {}", output.status);
    }
    parse(&output.stdout)
}

/// What follows the marker: `NAME=value` entries, each ended by a NUL.
fn parse(output: &[u8]) -> anyhow::Result<BTreeMap<String, String>> {
    let start = output
        .windows(MARKER.len())
        .position(|window| window == MARKER)
        .context("its output had no environment in it")?;
    let vars = output[start + MARKER.len()..]
        .split(|byte| *byte == 0)
        .filter_map(|entry| std::str::from_utf8(entry).ok())
        .filter_map(|entry| entry.split_once('='))
        .filter(|(name, _)| !name.is_empty() && !SHELL_STATE.contains(name))
        .map(|(name, value)| (name.to_owned(), value.to_owned()))
        .collect();
    Ok(vars)
}

#[cfg(test)]
#[cfg(unix)]
mod tests {
    use std::os::unix::fs::PermissionsExt;

    use pretty_assertions::assert_eq;

    use super::*;

    /// Held by each test while it writes its stand-in shells and runs them. On Linux a process
    /// forked while another test has its shell open for writing keeps it open until it execs,
    /// and running that shell meanwhile fails with "Text file busy".
    static SHELLS: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

    /// A stand-in shell: `body` runs first, then the `-c` script it was given.
    fn shell(dir: &Path, body: &str) -> PathBuf {
        let path = dir.join("shell");
        std::fs::write(&path, format!("#!/bin/sh\n{body}\nshift 3\neval \"$1\"\n"))
            .expect("script");
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).expect("mode");
        path
    }

    /// An interactive shell's job control takes over a terminal it can open (WVE-154), so the
    /// shell gets none: it leads a session of its own.
    #[tokio::test]
    async fn the_shell_runs_without_a_terminal() {
        let _shells = SHELLS.lock().await;
        let dir = tempfile::tempdir().expect("tempdir");
        let shell = shell(
            dir.path(),
            "leader=no; [ \"$(ps -o pgid= -p $$ | tr -d ' ')\" = \"$$\" ] && leader=yes\n\
             terminal=no; (exec 3</dev/tty) 2>/dev/null && terminal=yes\n\
             export WEAVE_TEST_LEADER=$leader WEAVE_TEST_TERMINAL=$terminal",
        );
        let vars = login_shell(&shell, CAPTURE_TIMEOUT)
            .await
            .expect("captured");
        assert_eq!(
            vars.get("WEAVE_TEST_LEADER").map(String::as_str),
            Some("yes")
        );
        assert_eq!(
            vars.get("WEAVE_TEST_TERMINAL").map(String::as_str),
            Some("no")
        );
    }

    #[tokio::test]
    async fn the_shells_variables_come_after_whatever_its_startup_prints() {
        let _shells = SHELLS.lock().await;
        let dir = tempfile::tempdir().expect("tempdir");
        let shell = shell(
            dir.path(),
            "echo 'Welcome back'\nexport GREETING='hello\nworld' WEAVE_TEST_PATH=/opt/tools/bin",
        );
        let vars = login_shell(&shell, CAPTURE_TIMEOUT)
            .await
            .expect("captured");
        assert_eq!(
            vars.get("GREETING").map(String::as_str),
            Some("hello\nworld")
        );
        assert_eq!(
            vars.get("WEAVE_TEST_PATH").map(String::as_str),
            Some("/opt/tools/bin")
        );
        assert!(!vars.contains_key("SHLVL") && !vars.contains_key("PWD"));
    }

    #[tokio::test]
    async fn a_shell_that_hangs_or_fails_is_given_up_on() {
        let _shells = SHELLS.lock().await;
        let dir = tempfile::tempdir().expect("tempdir");
        let hangs = shell(dir.path(), "sleep 5");
        let error = login_shell(&hangs, Duration::from_millis(100))
            .await
            .expect_err("times out");
        assert!(error.to_string().contains("longer than"));

        let fails = shell(dir.path(), "exit 3");
        assert!(login_shell(&fails, CAPTURE_TIMEOUT).await.is_err());
    }

    /// A login shell too slow at startup, as right after login, is tried again until it
    /// answers, and its environment replaces the process's (WVE-244).
    #[tokio::test]
    async fn a_capture_that_timed_out_at_startup_is_tried_again_until_it_succeeds() {
        let _shells = SHELLS.lock().await;
        let dir = tempfile::tempdir().expect("tempdir");
        // Slow the first two times it runs, quick after.
        let runs = dir.path().join("runs");
        let shell = shell(
            dir.path(),
            &format!(
                "echo run >> '{runs}'\n\
                 [ \"$(wc -l < '{runs}')\" -le 2 ] && sleep 5\n\
                 export PATH=/opt/login/bin:/usr/bin:/bin",
                runs = runs.display()
            ),
        );
        let retry = Retry {
            timeout: Duration::from_millis(300),
            delays: vec![Duration::from_millis(10)],
            every: Duration::from_millis(10),
        };
        let live = LiveEnvironment::capture_with(shell, Duration::from_millis(300), retry).await;
        assert_eq!(live.source(), Source::Process);
        let retrying = live.retrying().expect("retrying");
        assert!(retrying.error.contains("longer than"), "{retrying:?}");

        let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
        while live.source() != Source::LoginShell {
            assert!(tokio::time::Instant::now() < deadline, "never captured");
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        assert_eq!(live.retrying(), None);
        assert_eq!(
            live.vars().get("PATH").map(String::as_str),
            Some("/opt/login/bin:/usr/bin:/bin")
        );
    }

    #[tokio::test]
    async fn a_capture_that_succeeds_at_startup_isnt_retried() {
        let _shells = SHELLS.lock().await;
        let dir = tempfile::tempdir().expect("tempdir");
        let shell = shell(dir.path(), "export WEAVE_TEST_LIVE=yes");
        let live = LiveEnvironment::capture_with(shell, CAPTURE_TIMEOUT, Retry::default()).await;
        assert_eq!(live.source(), Source::LoginShell);
        assert_eq!(live.retrying(), None);
        assert_eq!(
            live.vars().get("WEAVE_TEST_LIVE").map(String::as_str),
            Some("yes")
        );
    }
}
