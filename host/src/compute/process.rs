use std::collections::BTreeMap;
use std::os::unix::process::ExitStatusExt;
use std::path::Path;
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::Arc;
use std::sync::Mutex;
use std::time::Duration;
use std::time::SystemTime;
use std::time::UNIX_EPOCH;

use anyhow::Context;
use anyhow::Result;
use anyhow::ensure;
use serde_json::json;
use tokio::io::AsyncRead;
use tokio::io::AsyncReadExt;
use tokio::io::AsyncWriteExt;
use tokio::process::Command;
use tokio::sync::mpsc;
use tokio::sync::watch;
use tokio::task::JoinHandle;
use weave_host_protocol::terminals::TerminalSize;

use super::Program;
use super::Record;
use super::git;
use crate::devices::write_private;
use crate::storage::lock;
use crate::terminals::Control;
use crate::terminals::Holders;
use crate::terminals::Incoming;
use crate::terminals::Launch;
use crate::terminals::Owner;
use crate::terminals::Start;

type Output = Arc<Mutex<Record>>;
pub(super) struct Running {
    deadline: Option<watch::Sender<u64>>,
    pub record: Output,
    pub terminal: Option<Control>,
    pub input: Option<mpsc::Sender<Vec<u8>>>,
    pub cancel: watch::Sender<bool>,
    pub task: JoinHandle<()>,
    pub git: Option<git::Relay>,
}

fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(u64::MAX, |d| d.as_millis() as u64)
}

pub(super) fn valid_deadline(deadline: u64) -> bool {
    let at = now();
    deadline > at && deadline.saturating_sub(at) <= 31 * 86_400_000
}

impl Running {
    pub fn extend(&self, until: u64) -> Result<()> {
        let tx = self.deadline.as_ref().context("no deadline")?;
        let previous = *tx.borrow();
        ensure!(
            previous > now()
                && previous <= until
                && valid_deadline(until)
                && !self.task.is_finished()
                && !*self.cancel.borrow(),
            "extension unavailable"
        );
        tx.send(until)?;
        Ok(())
    }
}

// A managed job must still expire while the controller reconnects.
fn enforce(deadline: u64, cancel: watch::Sender<bool>) -> watch::Sender<u64> {
    let (tx, mut updates) = watch::channel(deadline);
    tokio::spawn(async move {
        loop {
            let until = *updates.borrow_and_update();
            tokio::select! {
                biased;
                changed = updates.changed() => if changed.is_err() { return; },
                () = tokio::time::sleep(Duration::from_millis(until.saturating_sub(now()))) => {
                    if *updates.borrow() == until {
                        cancel.send_replace(true);
                        return;
                    }
                }
            }
        }
    });
    tx
}

// A PTY's job-control groups belong to the session forkpty created.
// Waiting for just the shell would miss background jobs with closed pipes.
#[cfg(target_os = "macos")]
fn process_ids() -> Result<Vec<i32>> {
    let mut pids = vec![0_i32; 65536];
    // SAFETY: the vector has room for the entire byte length passed here.
    let count =
        unsafe { libc::proc_listallpids(pids.as_mut_ptr().cast(), size_of_val(&pids[..]) as i32) };
    ensure!(
        count > 0 && (count as usize) < pids.len(),
        "incomplete process list"
    );
    pids.truncate(count as usize);
    Ok(pids)
}

#[cfg(not(target_os = "macos"))]
fn process_ids() -> Result<Vec<i32>> {
    let mut pids = Vec::new();
    for entry in std::fs::read_dir("/proc")? {
        if let Ok(pid) = entry?.file_name().to_string_lossy().parse() {
            pids.push(pid);
        }
    }
    ensure!(!pids.is_empty(), "missing process list");
    Ok(pids)
}

fn session_empty(leader: i32) -> Result<bool> {
    for pid in process_ids()?.into_iter().filter(|pid| *pid > 0) {
        // SAFETY: getsid only inspects process membership.
        let session = unsafe { libc::getsid(pid) };
        if session == leader {
            return Ok(false);
        }
        if session < 0 {
            let e = std::io::Error::last_os_error();
            if e.raw_os_error() != Some(libc::ESRCH) {
                return Err(e.into());
            }
        }
    }
    Ok(true)
}

fn finish(record: &Output, path: &Path, code: i32, cancelled: bool) {
    let mut record = lock(record);
    record.exit = Some(if cancelled {
        json!({"kind":"cancelled"})
    } else {
        json!({"kind":"exited","code":code})
    });
    if write_private(path, &*record).is_err() {
        record.exit = None;
    }
}

async fn drain(mut pipe: impl AsyncRead + Unpin, record: &Output, stream: &str) {
    let mut bytes = [0; 8192];
    loop {
        match pipe.read(&mut bytes).await {
            Ok(0) => return,
            Ok(n) => lock(record).push(stream, &bytes[..n]),
            Err(_) => {
                lock(record).gap = true;
                return;
            }
        }
    }
}

// The private controller supplies a bounded stdin program, never shell
// arguments or a filename in the checkout. Only a complete acknowledgement
// and successful exit qualify. Setup output is not part of a process log.
pub(super) async fn bootstrap(state: &Path, script: &str) -> Result<()> {
    let mut child = Command::new("/bin/bash")
        .args(["--noprofile", "--norc", "-s"])
        .current_dir(state)
        .env_clear()
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .process_group(0)
        .kill_on_drop(true)
        .spawn()?;
    let outcome = tokio::time::timeout(Duration::from_secs(120), async {
        let mut input = child.stdin.take().context("missing stdin")?;
        input.write_all(script.as_bytes()).await?;
        drop(input);
        let mut proof = Vec::new();
        child
            .stdout
            .take()
            .context("missing stdout")?
            .take(13)
            .read_to_end(&mut proof)
            .await?;
        ensure!(proof == b"weave-ready\n", "incomplete setup");
        ensure!(child.wait().await?.success(), "setup failed");
        Ok(())
    })
    .await;
    if let Some(group) = child.id().and_then(|pid| i32::try_from(pid).ok()) {
        // SAFETY: the unreaped child leads its own process group.
        unsafe {
            libc::killpg(group, libc::SIGKILL);
        }
        let _ = child.wait().await;
    }
    outcome?
}

pub(super) async fn start(
    state: &Path,
    cwd: PathBuf,
    id: String,
    start: super::Start,
    path: PathBuf,
    launcher: Option<(&Path, &Path)>,
) -> Result<Running> {
    let fenced = start.root.is_some();
    let program = start.program;
    let record = Output::default();
    lock(&record).rolling = start.shared.is_some();
    let out = Arc::clone(&record);
    let (cancel, mut cancelled) = watch::channel(false);
    let system_path = "/usr/local/bin:/usr/bin:/bin:/opt/homebrew/bin";
    let home = state.join(start.environment);
    let mut env = BTreeMap::from([
        (
            "PATH".into(),
            format!("{}/bin:{system_path}", home.display()),
        ),
        ("HOME".into(), home.display().to_string()),
        (
            "XDG_CACHE_HOME".into(),
            home.join(".cache").display().to_string(),
        ),
        ("PWD".into(), cwd.display().to_string()),
        ("TERM".into(), "xterm-256color".into()),
    ]);
    let executable = if let Some((wrapper, root)) = launcher {
        let shell = match &program {
            Program::Terminal { shell, .. } => shell.as_str(),
            _ => "/bin/bash",
        };
        env.insert(
            "WEAVE_COMPUTE_ROOT".into(),
            root.to_str().context("invalid root")?.into(),
        );
        env.insert("WEAVE_COMPUTE_SHELL".into(), shell.into());
        Some(wrapper)
    } else {
        None
    };
    let background = matches!(program, Program::Background { .. });
    let mut git = None;
    if let Some(binding) = &start.git {
        binding.configure(&mut env, state, &id)?;
    }
    let mut input = None;
    let mut terminal = None;
    let task = match program {
        Program::Command { command } | Program::Background { command } => {
            let mut child = Command::new(executable.unwrap_or(Path::new("/bin/bash")))
                .arg("-c")
                .arg(command)
                .current_dir(cwd)
                .env_clear()
                .envs(env)
                .stdin(if background {
                    Stdio::piped()
                } else {
                    Stdio::null()
                })
                .stdout(Stdio::piped())
                .stderr(Stdio::piped())
                .process_group(0)
                .kill_on_drop(true)
                .spawn()?;
            let group = child
                .id()
                .and_then(|pid| i32::try_from(pid).ok())
                .context("missing process group")?;
            git = start.git.map(|binding| git::Relay::new(binding, group));
            let stdout = child.stdout.take().context("missing stdout")?;
            let stderr = child.stderr.take().context("missing stderr")?;
            let stdin = child.stdin.take().map(|mut pipe| {
                let (tx, mut rx) = mpsc::channel::<Vec<u8>>(8);
                input = Some(tx);
                tokio::spawn(async move {
                    while let Some(bytes) = rx.recv().await {
                        if pipe.write_all(&bytes).await.is_err() {
                            break;
                        }
                    }
                })
            });
            tokio::spawn(async move {
                let pipes = async {
                    tokio::join!(drain(stdout, &out, "stdout"), drain(stderr, &out, "stderr"));
                };
                tokio::pin!(pipes);
                let mut drained = false;
                let mut stopped = false;
                let status = loop {
                    tokio::select! {
                        status = child.wait() => break status,
                        () = &mut pipes, if !drained => drained = true,
                        _ = cancelled.changed(), if !stopped => {
                            stopped = true;
                            if let Some(pid) = child.id().and_then(|pid| i32::try_from(pid).ok()) {
                                // SAFETY: the unreaped child leads its own process group.
                                unsafe { libc::killpg(pid, libc::SIGKILL); }
                            }
                            let _ = child.start_kill();
                        }
                    }
                };
                if let Some(writer) = stdin {
                    writer.abort();
                }
                if !drained
                    && tokio::time::timeout(Duration::from_secs(1), pipes)
                        .await
                        .is_err()
                {
                    lock(&out).gap = true;
                }
                // A shell can exit before background descendants finish, even
                // with both streams closed. Keep the reservation until the
                // cooperative job's process group vanishes. Never signal a
                // numeric group after its leader has been reaped.
                if fenced {
                    loop {
                        // SAFETY: signal zero only checks group existence.
                        if unsafe { libc::killpg(group, 0) } == -1 {
                            if std::io::Error::last_os_error().raw_os_error() == Some(libc::ESRCH) {
                                break;
                            }
                            return;
                        }
                        tokio::time::sleep(Duration::from_millis(50)).await;
                    }
                }
                if let Ok(status) = status {
                    let code = status
                        .code()
                        .unwrap_or_else(|| 128 + status.signal().unwrap_or_default());
                    finish(&out, &path, code, stopped);
                }
            })
        }
        Program::Terminal {
            shell,
            size,
            command,
        } => {
            let binary = std::env::current_exe()?.with_file_name("weave-holder");
            let owner = Holders::new(state.join("pty"), binary, Launch::Spawn).with_shell(
                executable
                    .map(PathBuf::from)
                    .unwrap_or_else(|| shell.clone().into()),
            );
            let owner = if command.is_some() {
                owner.wait_for_attach()
            } else {
                owner
            };
            let name = owner
                .start(Start {
                    id: crate::terminals::new_id(),
                    scope: cwd.clone(),
                    directory: cwd,
                    label: None,
                    opened_from: None,
                    command: command.map(|text| vec![shell, "-c".into(), text]),
                    env,
                    size: TerminalSize {
                        cols: size.columns,
                        rows: size.rows,
                    },
                })
                .await?;
            let (control, mut incoming) = Control::new(owner.connect(&name).await?);
            let leader = if fenced {
                let info = control.call("process", json!({})).await?;
                Some(
                    info["child"]["pid"]
                        .as_i64()
                        .and_then(|n| i32::try_from(n).ok())
                        .filter(|pid| *pid > 0)
                        .context("missing PTY session")?,
                )
            } else {
                None
            };
            control.call("attach", json!({"restore":"vt"})).await?;
            terminal = Some(control.clone());
            tokio::spawn(async move {
                let mut stopped = false;
                loop {
                    tokio::select! {
                        _ = cancelled.changed(), if !stopped => {
                            stopped = true;
                            let _ = control.call("close", json!({})).await;
                        }
                        message = incoming.recv() => match message {
                            Some(Incoming::Output(bytes) | Incoming::Restore(bytes)) => lock(&out).push("terminal", &bytes),
                            Some(Incoming::Event { kind, payload }) if kind == "child_exited" => {
                                if let Some(code) = payload["exit_code"].as_i64().and_then(|n| i32::try_from(n).ok()) {
                                    if let Some(pid) = leader {
                                        loop {
                                            match session_empty(pid) {
                                                Ok(true) => break,
                                                Ok(false) => tokio::time::sleep(Duration::from_millis(100)).await,
                                                Err(_) => return,
                                            }
                                        }
                                    }
                                    finish(&out, &path, code, stopped);
                                }
                                return;
                            }
                            Some(Incoming::Event { kind, .. }) if kind == "resync" => lock(&out).gap = true,
                            None => return,
                            _ => {}
                        }
                    }
                }
            })
        }
    };
    Ok(Running {
        deadline: start.deadline.map(|d| enforce(d, cancel.clone())),
        git,
        record,
        terminal,
        input,
        cancel,
        task,
    })
}
