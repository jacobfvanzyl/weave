//! One trusted Unix account, one attached root. The private socket is available
//! only to that account. No arbitrary command method on paired device connections.
mod git;
mod process;

use std::fs::File;
use std::io::Write;
use std::os::unix::fs::DirBuilderExt;
use std::os::unix::fs::MetadataExt;
use std::os::unix::fs::OpenOptionsExt;
use std::path::Component;
use std::path::Path;
use std::path::PathBuf;
use std::sync::Arc;

use anyhow::Context;
use anyhow::Result;
use anyhow::ensure;
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use serde::Deserialize;
use serde::Serialize;
use serde_json::Value;
use serde_json::json;
use tokio::io::AsyncBufReadExt;
use tokio::io::AsyncReadExt;
use tokio::io::AsyncWriteExt;
use tokio::io::BufReader;
use tokio::net::UnixListener;
use tokio::net::UnixStream;

use crate::devices::write_private;
use crate::storage::create_private_dir;
use crate::storage::digest;
use crate::storage::lock;
use crate::storage::private_file;
use crate::terminals::Control;
use process::Running;

#[derive(Deserialize, Serialize)]
#[serde(tag = "mode", rename_all = "camelCase")]
enum Program {
    Command { command: String },
    Background { command: String },
    Terminal { shell: String, size: Size },
}

#[derive(Deserialize, Serialize)]
struct Size {
    columns: u16,
    rows: u16,
}

#[derive(Deserialize, Serialize)]
struct Root {
    device: String,
    inode: String,
}

#[derive(Deserialize, Serialize)]
struct Start {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    git: Option<git::Binding>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    root: Option<Root>,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    environment: String,
    directory: String,
    program: Program,
}

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "camelCase")]
enum Action {
    Hello,
    Bootstrap {
        directory: String,
        create: bool,
        script: String,
        grant: Option<String>,
    },
    GitClient {
        push: bool,
    },
    GitForward {
        identity: String,
        reference: String,
    },
    Spawn {
        start: Start,
    },
    Observe {
        cursor: usize,
    },
    Write {
        data: String,
    },
    Resize {
        size: Size,
    },
    Screen,
    Cancel,
    Finish,
}
#[derive(Deserialize)]
struct Request {
    id: String,
    #[serde(flatten)]
    action: Action,
}

const LIMIT: usize = 64 * 1024;

#[derive(Serialize, Deserialize)]
struct Frame {
    stream: String,
    data: String,
    end: usize,
}

#[derive(Default, Serialize, Deserialize)]
struct Record {
    frames: Vec<Frame>,
    gap: bool,
    exit: Option<Value>,
}

impl Record {
    fn push(&mut self, stream: &str, bytes: &[u8]) {
        let offset = self.frames.last().map_or(0, |f| f.end);
        let n = bytes.len().min(LIMIT - offset);
        self.gap |= n < bytes.len();
        if n > 0 {
            self.frames.push(Frame {
                stream: stream.into(),
                data: STANDARD.encode(&bytes[..n]),
                end: offset + n,
            });
        }
    }

    fn read(&self, cursor: usize) -> Result<Value> {
        let index = self.frames.partition_point(|f| f.end <= cursor);
        let start = self.frames[..index].last().map_or(0, |f| f.end);
        ensure!(start == cursor, "invalid cursor");
        Ok(json!({"output":self.frames[index..],"gap":self.gap,"exit":self.exit}))
    }
}

// Keep the verified directory open through launch. A replica reservation can
// take time, during which an unrelated directory could take the same name.
struct Installation {
    client: u64,
    grant: Option<String>,
    directory: String,
    handle: File,
}

impl Installation {
    fn present(&self, state: &Path) -> bool {
        let Ok(original) = self.handle.metadata() else {
            return false;
        };
        state
            .join(&self.directory)
            .symlink_metadata()
            .is_ok_and(|current| {
                current.is_dir()
                    && current.mode() & 0o077 == 0
                    && current.dev() == original.dev()
                    && current.ino() == original.ino()
            })
    }
}

struct Service {
    identity: String,
    state: PathBuf,
    root: PathBuf,
    verified: Option<Installation>,
    live: Option<Running>,
    controller: Option<u64>,
}

fn directory(root: &Path, relative: &str) -> Result<PathBuf> {
    let mut path = root.to_owned();
    for part in Path::new(relative).components() {
        match part {
            Component::CurDir => continue,
            Component::Normal(name) => path.push(name),
            _ => anyhow::bail!("invalid directory"),
        }
        ensure!(path.symlink_metadata()?.is_dir(), "unsafe directory");
    }
    let resolved = path.canonicalize()?;
    ensure!(resolved.starts_with(root), "outside root");
    Ok(resolved)
}

impl Service {
    fn claim(&mut self, client: u64) -> Result<()> {
        ensure!(
            *self.controller.get_or_insert(client) == client,
            "another controller owns input"
        );
        Ok(())
    }

    async fn request(&mut self, client: u64, request: Request) -> Result<Value> {
        let Request { id, action } = request;
        if matches!(action, Action::Hello) {
            return Ok(
                json!({"version":1,"writerFence":1,"environment":1,"git":1,"identity":self.identity,"os":std::env::consts::OS,"arch":std::env::consts::ARCH}),
            );
        }
        if let Action::Bootstrap {
            directory,
            create,
            script,
            grant,
        } = action
        {
            self.verified = None;
            ensure!(!self.state.join("writer").exists(), "busy");
            let name = directory.strip_prefix("weave-env-").context("bad prefix")?;
            ensure!(
                name.len() == 36 && name.bytes().all(|b| b.is_ascii_hexdigit() || b == b'-'),
                "invalid environment directory"
            );
            let prefix = self.state.join(&directory);
            git::bind(&self.state, grant.as_deref())?;
            if create {
                std::fs::DirBuilder::new().mode(0o700).create(&prefix)?;
            }
            let handle = File::options()
                .read(true)
                .custom_flags(libc::O_DIRECTORY | libc::O_NOFOLLOW)
                .open(&prefix)?;
            let installation = Installation {
                client,
                grant,
                directory,
                handle,
            };
            ensure!(installation.present(&self.state), "not private");
            let result = process::bootstrap(&self.state, &script).await;
            // Never remove a namesake or an existing installation.
            ensure!(
                installation.present(&self.state),
                "environment directory replaced"
            );
            if result.is_err() && create {
                std::fs::remove_dir_all(&prefix)?;
            }
            result?;
            self.verified = Some(installation);
            return Ok(Value::Null);
        }
        ensure!(
            id.len() == 36 && id.bytes().all(|b| b.is_ascii_hexdigit() || b == b'-'),
            "invalid id"
        );
        let intent = self.state.join(format!("{id}.intent"));
        let result = self.state.join(format!("{id}.json"));
        let writer = self.state.join("writer");
        if let Action::Spawn { start } = action {
            let hash = digest(&start);
            if intent.exists() {
                ensure!(
                    std::fs::read_to_string(intent)? == hash,
                    "conflicting start"
                );
                return Ok(Value::Null);
            }
            // The provider reserved a specific physical checkout. Refuse a
            // different Host root even if its relative directory also exists.
            if let Some(expected) = &start.root {
                let actual = self.root.symlink_metadata()?;
                if !actual.is_dir()
                    || actual.dev().to_string() != expected.device
                    || actual.ino().to_string() != expected.inode
                    || matches!(start.program, Program::Terminal { .. })
                {
                    return Ok(json!({"refused":true}));
                }
            }
            let Ok(cwd) = directory(&self.root, &start.directory) else {
                return Ok(json!({"refused":true}));
            };
            // Even a crash between reservation and exec must not permit a second launch.
            if let Program::Terminal { shell, size } = &start.program
                && (!matches!(shell.as_str(), "/bin/bash" | "/bin/sh" | "/bin/zsh")
                    || !Path::new(shell).is_file()
                    || size.columns == 0
                    || size.rows == 0)
            {
                return Ok(json!({"refused":true}));
            }
            if writer.exists() {
                return Ok(json!({"refused":true}));
            }
            // A new service or connection must repeat the read-only checks.
            // Never silently fall back to the machine's default environment.
            let Some(installation) = self.verified.take() else {
                return Ok(json!({"refused":true}));
            };
            if installation.client != client
                || installation.grant.as_deref() != start.git.as_ref().map(|g| g.reference.as_str())
                || (start.git.is_some() && !matches!(start.program, Program::Command { .. }))
                || installation.directory != start.environment
                || !installation.present(&self.state)
            {
                return Ok(json!({"refused":true}));
            }
            let mut file = private_file(&intent, true)?;
            file.write_all(hash.as_bytes())?;
            file.sync_all()?;
            write_private(&writer, &id)?;
            File::open(&self.state)?.sync_all()?;
            self.live = Some(process::start(&self.state, cwd, id, start, result).await?);
            self.controller = None;
            return Ok(Value::Null);
        }
        let live = self.live.as_ref().filter(|p| p.id == id);
        if let Action::Observe { cursor } = action {
            if result.is_file() {
                let record: Record = serde_json::from_slice(&std::fs::read(result)?)?;
                return record.read(cursor);
            }
            if let Some(run) = live
                && !run.task.is_finished()
            {
                return lock(&run.record).read(cursor);
            }
            return Ok(Value::Null);
        }
        if matches!(action, Action::Finish) {
            ensure!(result.is_file(), "no exit proof");
            if writer.exists() && serde_json::from_slice::<String>(&std::fs::read(&writer)?)? == id
            {
                std::fs::remove_file(writer)?;
                self.live = None;
                self.controller = None;
            }
            return Ok(Value::Null);
        }
        let run = live.context("unknown process")?;
        if matches!(action, Action::Cancel) && result.exists() {
            return Ok(Value::Null);
        }
        let terminal: Option<Control> = run.terminal.clone();
        match action {
            Action::Write { data } => {
                let input = run.input.clone();
                self.claim(client)?;
                let bytes = STANDARD.decode(data)?;
                if let Some(term) = terminal {
                    term.input(bytes).await?;
                } else {
                    input.context("stdin closed")?.try_send(bytes)?;
                }
            }
            Action::Resize { size } => {
                self.claim(client)?;
                terminal
                    .context("not a terminal")?
                    .call("resize", json!({"cols":size.columns,"rows":size.rows}))
                    .await?;
            }
            Action::Screen => {
                let reply = terminal
                    .context("not a terminal")?
                    .call("format", json!({"format":"vt"}))
                    .await?;
                return Ok(reply["content"].clone());
            }
            Action::Cancel => {
                run.cancel.send_replace(true);
            }
            _ => unreachable!(),
        }
        Ok(Value::Null)
    }
}

type Shared = Arc<tokio::sync::Mutex<Service>>;
async fn serve_client(service: &Shared, client: u64, socket: UnixStream) -> Result<()> {
    let (input, mut output) = socket.into_split();
    // Let the client wait for the full stdio path (including docker exec)
    // before writing the first request.
    output.write_all(b"weave-compute/1\n").await?;
    let mut reader = BufReader::new(input);
    let mut frame = Vec::new();
    loop {
        frame.clear();
        if (&mut reader)
            .take(256 * 1024)
            .read_until(b'\n', &mut frame)
            .await?
            == 0
        {
            return Ok(());
        }
        ensure!(frame.last() == Some(&b'\n'), "invalid frame");
        let request: Request = serde_json::from_slice(&frame)?;
        if matches!(
            request.action,
            Action::GitClient { .. } | Action::GitForward { .. }
        ) {
            ensure!(reader.buffer().is_empty(), "unexpected Git payload");
            let socket = reader.into_inner().reunite(output)?;
            let service = service.lock().await;
            let run = service
                .live
                .as_ref()
                .filter(|run| {
                    run.id == request.id && !run.task.is_finished() && !*run.cancel.borrow()
                })
                .context("no live command")?;
            let relay = run.git.as_ref().context("Git unavailable")?;
            if let Action::GitClient { push } = request.action {
                return relay.enqueue(socket, push);
            }
            if let Action::GitForward {
                identity,
                reference,
            } = request.action
            {
                ensure!(
                    identity == service.identity && reference == relay.reference,
                    "wrong Git binding"
                );
                let relay = relay.clone();
                let cancel = run.cancel.clone();
                drop(service);
                return relay.forward(socket, cancel).await;
            }
            anyhow::bail!("invalid Git request");
        }
        let response = match service.lock().await.request(client, request).await {
            Ok(value) => json!({"value":value}),
            Err(_) => json!({"error":"Machine request failed"}),
        };
        let mut line = serde_json::to_vec(&response)?;
        line.push(b'\n');
        output.write_all(&line).await?;
    }
}

/// Serve an explicitly configured local attachment. The caller owns both directories.
pub async fn serve(state: &Path, root: &Path) -> Result<()> {
    create_private_dir(state)?;
    let state = state.canonicalize()?;
    let root = root.canonicalize()?;
    let meta = state.metadata()?;
    // SAFETY: geteuid has no preconditions.
    ensure!(
        meta.uid() == unsafe { libc::geteuid() } && meta.mode() & 0o077 == 0,
        "private state directory required"
    );
    ensure!(
        root.is_dir() && !root.starts_with(&state) && !state.starts_with(&root),
        "separate root required"
    );
    let guard = private_file(&state.join("lock"), true)?;
    guard.try_lock()?;
    let binding = state.join("identity.json");
    if !binding.exists() {
        write_private(&binding, &(crate::terminals::new_id(), &root))?;
    }
    let (identity, bound): (String, PathBuf) = serde_json::from_slice(&std::fs::read(binding)?)?;
    ensure!(bound == root, "different attachment root");
    let path = state.join("control.sock");
    if path.exists() {
        std::fs::remove_file(&path)?;
    }
    let listener = UnixListener::bind(path)?;
    let service = Arc::new(tokio::sync::Mutex::new(Service {
        identity,
        state,
        root,
        verified: None,
        live: None,
        controller: None,
    }));
    for client in 1.. {
        let (socket, _) = listener.accept().await?;
        let shared = Arc::clone(&service);
        tokio::spawn(async move {
            let _ = serve_client(&shared, client, socket).await;
            let mut service = shared.lock().await;
            if service.controller == Some(client) {
                service.controller = None;
            }
        });
    }
    Ok(())
}
