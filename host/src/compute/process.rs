use std::collections::BTreeMap;
use std::os::unix::process::ExitStatusExt;
use std::path::Path;
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::Arc;
use std::sync::Mutex;
use std::time::Duration;

use anyhow::Context;
use anyhow::Result;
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
use crate::devices::write_private;
use crate::storage::create_private_dir;
use crate::storage::lock;
use crate::terminals::Control;
use crate::terminals::Holders;
use crate::terminals::Incoming;
use crate::terminals::Launch;
use crate::terminals::Owner;
use crate::terminals::Start;

type Output = Arc<Mutex<Record>>;
pub(super) struct Running {
    pub id: String,
    pub record: Output,
    pub terminal: Option<Control>,
    pub input: Option<mpsc::Sender<Vec<u8>>>,
    pub cancel: watch::Sender<bool>,
    pub task: JoinHandle<()>,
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

pub(super) async fn start(
    state: &Path,
    cwd: PathBuf,
    id: String,
    program: Program,
    path: PathBuf,
    fenced: bool,
) -> Result<Running> {
    let record = Output::default();
    let out = Arc::clone(&record);
    let (cancel, mut cancelled) = watch::channel(false);
    let mut env = BTreeMap::from([
        (
            "PATH".into(),
            "/usr/local/bin:/usr/bin:/bin:/opt/homebrew/bin".into(),
        ),
        ("HOME".into(), cwd.display().to_string()),
        ("PWD".into(), cwd.display().to_string()),
        ("TERM".into(), "xterm-256color".into()),
    ]);
    if fenced {
        // Caches and user-level tool configuration belong to this Host,
        // outside snapshots and any directory exchange.
        let home = state.join("home");
        let cache = home.join(".cache");
        create_private_dir(&cache)?;
        env.insert("HOME".into(), home.display().to_string());
        env.insert("XDG_CACHE_HOME".into(), cache.display().to_string());
    }
    let background = matches!(program, Program::Background { .. });
    let mut input = None;
    let mut terminal = None;
    let task = match program {
        Program::Command { command } | Program::Background { command } => {
            let mut child = Command::new("/bin/bash")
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
        Program::Terminal { shell, size } => {
            let binary = std::env::current_exe()?.with_file_name("weave-holder");
            let owner =
                Holders::new(state.join("pty"), binary, Launch::Spawn).with_shell(shell.into());
            let name = owner
                .start(Start {
                    id: crate::terminals::new_id(),
                    scope: cwd.clone(),
                    directory: cwd,
                    label: None,
                    opened_from: None,
                    command: None,
                    env,
                    size: TerminalSize {
                        cols: size.columns,
                        rows: size.rows,
                    },
                })
                .await?;
            let (control, mut incoming) = Control::new(owner.connect(&name).await?);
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
        id,
        record,
        terminal,
        input,
        cancel,
        task,
    })
}
