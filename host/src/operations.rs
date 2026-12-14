//! Operations a Host explicitly offers the other Hosts' Threads (WVE-289).
//!
//! The receipt and the effect live on the same machine. Before spawning, reserve the key
//! durably with an unknown outcome. Only this process can say a command is still running.
//! Losing the process or failing to save the final receipt leaves the reservation intact.

use std::collections::BTreeMap;
use std::collections::HashMap;
use std::fs::File;
use std::fs::OpenOptions;
use std::io;
use std::io::Write;
use std::os::unix::fs::OpenOptionsExt;
use std::path::Path;
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::Arc;
use std::sync::Mutex;
use std::time::Duration;

use agent_client_protocol::Error;
use tokio::io::AsyncRead;
use tokio::io::AsyncReadExt;
use tokio::process::Command;
use tokio::sync::oneshot;
use tokio::task::JoinHandle;
use weave_agents::config::OperationConfig;
use weave_host_protocol::operations::OperationAction;
use weave_host_protocol::operations::OperationRequest;
use weave_host_protocol::operations::OperationState;
use weave_host_protocol::operations::OperationStatus;
use weave_host_protocol::turns::MAX_KEY;

use crate::Shared;
use crate::admissions::digest;
use crate::devices::write_private;
use crate::journal::create_private_dir;
use crate::thread::lock;

const OUTPUT_LIMIT: usize = 16 * 1024;
const MAX_RUNNING: usize = 4;
const TIMEOUT: Duration = Duration::from_secs(60 * 60);

pub(crate) struct Operations {
    live: Mutex<HashMap<PathBuf, Running>>,
    stopping: tokio::sync::watch::Sender<bool>,
}

struct Running {
    status: OperationStatus,
    output: Arc<Mutex<Output>>,
    cancel: Option<oneshot::Sender<()>>,
    task: JoinHandle<()>,
}

fn valid(name: &str, config: &OperationConfig) -> bool {
    !name.trim().is_empty()
        && name.len() <= 128
        && !name.chars().any(char::is_control)
        && config.program.is_absolute()
        && config.cwd.is_absolute()
}

fn configured(shared: &Shared) -> Result<BTreeMap<String, OperationConfig>, Error> {
    // A TOML diagnostic can quote the person's private configuration.
    let mut operations = shared
        .load_config()
        .map_err(|_| Error::internal_error().data("Cannot read the target Host's configuration."))?
        .host
        .operations;
    operations.retain(|name, config| valid(name, config));
    Ok(operations)
}

pub(crate) fn names(shared: &Shared) -> Result<Vec<String>, Error> {
    Ok(configured(shared)?.into_keys().collect())
}

fn storage(error: io::Error) -> Error {
    Error::internal_error().data(format!(
        "Cannot confirm the operation receipt ({:?}). Check this key before retrying.",
        error.kind()
    ))
}

fn reserve(dir: &Path, path: &Path, status: &OperationStatus) -> io::Result<()> {
    create_private_dir(dir)?;
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(path)?;
    file.write_all(&serde_json::to_vec(status)?)?;
    file.sync_all()?;
    File::open(dir)?.sync_all()
}

impl Operations {
    pub(crate) fn new() -> Self {
        Self {
            live: Mutex::default(),
            stopping: tokio::sync::watch::channel(false).0,
        }
    }

    /// The Dispatcher is the only caller. It supplies the origin, never an agent argument.
    pub(crate) fn request(
        self: &Arc<Self>,
        shared: &Shared,
        service: &str,
        request: OperationRequest,
    ) -> Result<OperationStatus, Error> {
        let OperationRequest {
            origin_host,
            thread_id,
            key,
            action,
        } = request;
        if key.trim().is_empty() || key.len() > MAX_KEY || key.chars().any(char::is_control) {
            return Err(Error::invalid_params().data(format!(
                "Supply a key of 1 to {MAX_KEY} bytes without control characters."
            )));
        }
        let dir = shared
            .config
            .dispatcher
            .as_ref()
            .and_then(|settings| settings.record.parent())
            .ok_or_else(|| Error::internal_error().data("No Dispatcher storage."))?
            .join("operations");
        let id = digest(&(service, origin_host, thread_id, &key));
        let path = dir.join(format!("{id}.json"));
        // Serialize lookup, reservation and publication, including simultaneous retries.
        let mut live = lock(&self.live);
        let check = |status: &OperationStatus| {
            if let OperationAction::Start { name } = &action
                && name != &status.name
            {
                return Err(
                    Error::invalid_params().data("This key already identifies another operation.")
                );
            }
            Ok(())
        };
        if let Some(running) = live.get_mut(&path) {
            check(&running.status)?;
            if matches!(action, OperationAction::Cancel)
                && let Some(cancel) = running.cancel.take()
            {
                running.status.state = OperationState::Cancelling;
                let _ = cancel.send(());
            }
            let mut status = running.status.clone();
            lock(&running.output).apply(&mut status);
            return Ok(status);
        }
        match std::fs::read(&path) {
            Ok(bytes) => {
                let status =
                    serde_json::from_slice(&bytes).map_err(|e| storage(io::Error::other(e)))?;
                check(&status)?;
                return Ok(status);
            }
            Err(error) if error.kind() == io::ErrorKind::NotFound => {}
            Err(error) => return Err(storage(error)),
        }
        let OperationAction::Start { name } = action else {
            return Err(Error::invalid_params().data("No operation with that key for this Thread."));
        };
        let config = configured(shared)?.remove(&name).ok_or_else(|| {
            Error::invalid_params().data("This Host does not offer that operation.")
        })?;
        if shared.draining() || *self.stopping.borrow() || live.len() >= MAX_RUNNING {
            return Err(
                Error::internal_error().data("Host busy or stopping. Retry with the same key.")
            );
        }
        let mut status = OperationStatus {
            name,
            key,
            state: OperationState::Unknown,
            output: String::new(),
            truncated: false,
            exit_code: None,
        };
        reserve(&dir, &path, &status).map_err(storage)?;
        status.state = OperationState::Running;
        let output = Arc::new(Mutex::new(Output::default()));
        let (cancel, cancelled) = oneshot::channel();
        let task = tokio::spawn(Arc::clone(self).run(
            path.clone(),
            config,
            status.clone(),
            Arc::clone(&output),
            cancelled,
        ));
        live.insert(
            path,
            Running {
                status: status.clone(),
                output,
                cancel: Some(cancel),
                task,
            },
        );
        Ok(status)
    }

    async fn run(
        self: Arc<Self>,
        path: PathBuf,
        config: OperationConfig,
        mut status: OperationStatus,
        output: Arc<Mutex<Output>>,
        cancelled: oneshot::Receiver<()>,
    ) {
        let mut stopping = self.stopping.subscribe();
        let result = execute(&config, &output, cancelled, &mut stopping).await;
        lock(&output).apply(&mut status);
        match result {
            Ok((state, code)) => {
                status.state = state;
                status.exit_code = code;
            }
            Err(error) => {
                status.state = OperationState::Failed;
                status.output = format!(
                    "Could not start the configured program ({:?}).",
                    error.kind()
                );
            }
        }
        let _ = tokio::task::spawn_blocking(move || {
            let mut live = lock(&self.live);
            if let Err(error) = write_private(&path, &status) {
                tracing::warn!(%error, "could not record operation outcome");
            }
            live.remove(&path);
        })
        .await;
    }

    pub(crate) async fn shutdown(&self) {
        self.stopping.send_replace(true);
        let tasks: Vec<_> = lock(&self.live)
            .drain()
            .map(|(_, running)| running.task)
            .collect();
        futures::future::join_all(tasks).await;
    }
}

#[derive(Default)]
struct Output {
    bytes: Vec<u8>,
    truncated: bool,
}

impl Output {
    fn apply(&self, status: &mut OperationStatus) {
        status.output = String::from_utf8_lossy(&self.bytes).into_owned();
        status.truncated = self.truncated;
    }
}

/// Drain both pipes even after the capture limit, so a verbose child never blocks.
async fn read(stream: Option<impl AsyncRead + Unpin>, output: &Mutex<Output>) {
    let Some(mut stream) = stream else {
        return;
    };
    let mut buf = [0u8; 4096];
    loop {
        let n = match stream.read(&mut buf).await {
            Ok(0) => break,
            Ok(n) => n,
            Err(_) => {
                lock(output).truncated = true;
                break;
            }
        };
        let mut output = lock(output);
        let keep = n.min(OUTPUT_LIMIT - output.bytes.len());
        output.bytes.extend_from_slice(&buf[..keep]);
        output.truncated |= keep < n;
    }
}

async fn execute(
    config: &OperationConfig,
    output: &Mutex<Output>,
    cancelled: oneshot::Receiver<()>,
    stopping: &mut tokio::sync::watch::Receiver<bool>,
) -> io::Result<(OperationState, Option<i32>)> {
    use OperationState::Cancelled;
    use OperationState::Failed;
    use OperationState::Succeeded;
    use OperationState::Unknown;
    if *stopping.borrow() {
        return Ok((Unknown, None));
    }
    let mut child = Command::new(&config.program)
        .args(&config.args)
        .current_dir(&config.cwd)
        .env_clear()
        .env("PATH", "/usr/bin:/bin")
        .env("PWD", &config.cwd)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .process_group(0)
        .kill_on_drop(true)
        .spawn()?;
    let stdout = child.stdout.take();
    let stderr = child.stderr.take();
    let pipes = async {
        tokio::join!(read(stdout, output), read(stderr, output));
    };
    tokio::pin!(pipes);
    let mut drained = false;
    let deadline = tokio::time::sleep(TIMEOUT);
    tokio::pin!(deadline);
    tokio::pin!(cancelled);
    let (state, code) = loop {
        let stop = tokio::select! {
            status = child.wait() => break match status {
                Ok(status) => (if status.success() { Succeeded } else { Failed }, status.code()),
                Err(_) => (Unknown, None),
            },
            () = &mut pipes, if !drained => {
                drained = true;
                continue;
            }
            _ = stopping.changed() => Unknown,
            answer = &mut cancelled => if answer.is_ok() { Cancelled } else { Unknown },
            () = &mut deadline => Failed,
        };
        if let Some(pid) = child.id().and_then(|id| i32::try_from(id).ok()) {
            // SAFETY: this child leads its own process group and has not been reaped.
            unsafe {
                libc::killpg(pid, libc::SIGKILL);
            }
        }
        let _ = child.start_kill();
        break (
            if child.wait().await.is_ok() {
                stop
            } else {
                Unknown
            },
            None,
        );
    };
    if !drained
        && tokio::time::timeout(Duration::from_millis(250), pipes)
            .await
            .is_err()
    {
        lock(output).truncated = true;
    }
    Ok((state, code))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::Daemon;
    use crate::DaemonConfig;
    use crate::DaemonPaths;
    use crate::DispatcherSettings;
    use pretty_assertions::assert_eq;
    use weave_host_protocol::threads::ThreadId;

    fn host(dir: &Path) -> Daemon {
        let file = dir.join("config.toml");
        std::fs::write(
            &file,
            format!(
                r#"
[host.operations.hold]
program = "/bin/sh"
args = ["-c", "echo started >> count && echo ready && exec /bin/sleep 60"]
cwd = "{}"
[host.operations.invalid]
program = "relative"
cwd = "/"
"#,
                dir.display()
            ),
        )
        .expect("config");
        let mut config = DaemonConfig::in_process(Some(file));
        let mut settings = DispatcherSettings::in_dir(&DaemonPaths::in_dir(dir.to_owned()));
        settings.secure_enclave = false;
        config.dispatcher = Some(settings);
        config.home = Some(dir.to_owned());
        Daemon::new(config)
    }

    fn request(host: &Daemon, action: OperationAction) -> Result<OperationStatus, Error> {
        host.shared.operations.request(
            &host.shared,
            "dispatcher",
            OperationRequest {
                origin_host: "source".into(),
                thread_id: ThreadId::new("thread"),
                key: "../../key".into(),
                action,
            },
        )
    }

    #[tokio::test]
    async fn interrupted_work_stays_unknown_even_if_the_same_start_is_delivered_again() {
        let dir = tempfile::tempdir().expect("tempdir");
        let target = host(dir.path());
        assert_eq!(names(&target.shared).expect("names"), ["hold"]);
        let start = OperationAction::Start {
            name: "hold".into(),
        };
        let first = request(&target, start.clone()).expect("start");
        assert_eq!(request(&target, start.clone()).expect("repeat"), first);
        tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                let progress = request(&target, OperationAction::Get).expect("check");
                if progress.output == "ready\n" {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("live output");
        target.shutdown().await;
        let target = host(dir.path());
        let status = request(&target, start).expect("retry");
        assert_eq!(status.state, OperationState::Unknown);
        assert_eq!(
            request(&target, OperationAction::Cancel).expect("late cancel"),
            status
        );
        assert_eq!(
            std::fs::read_to_string(dir.path().join("count")).expect("effects"),
            "started\n"
        );
        target.shutdown().await;
    }

    #[tokio::test]
    async fn output_is_bounded_even_when_a_failed_program_fills_both_pipes() {
        let config = OperationConfig {
            program: "/bin/sh".into(),
            args: vec![
                "-c".into(),
                "head -c 100000 /dev/zero; head -c 100000 /dev/zero >&2; exit 7".into(),
            ],
            cwd: "/".into(),
        };
        let (_cancel, cancelled) = oneshot::channel();
        let (_stop, mut stopping) = tokio::sync::watch::channel(false);
        let output = Mutex::new(Output::default());
        let result = execute(&config, &output, cancelled, &mut stopping)
            .await
            .expect("program");
        assert_eq!(result, (OperationState::Failed, Some(7)));
        let captured = lock(&output);
        assert!(captured.truncated);
        assert_eq!(captured.bytes.len(), OUTPUT_LIMIT);
    }
}
