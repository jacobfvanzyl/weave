//! One trusted Unix account, one attached root. The private socket is available
//! only to that account. No arbitrary command method on paired device connections.
mod git;
pub mod outbound;
mod process;

use std::collections::BTreeMap;
use std::collections::BTreeSet;
use std::collections::VecDeque;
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
    Command {
        command: String,
    },
    Background {
        command: String,
    },
    Terminal {
        shell: String,
        size: Size,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        command: Option<String>,
    },
}

#[derive(Deserialize, Serialize)]
struct Size {
    columns: u16,
    rows: u16,
}

#[derive(Clone, Deserialize, Serialize, PartialEq)]
struct Root {
    device: String,
    inode: String,
}

#[derive(Deserialize, Serialize)]
struct Start {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    shared: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    deadline: Option<u64>,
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
        shared: Option<String>,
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
    Extend {
        deadline: u64,
    },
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
    frames: VecDeque<Frame>,
    #[serde(default)]
    rolling: bool,
    #[serde(default)]
    first: usize,
    gap: bool,
    exit: Option<Value>,
}

impl Record {
    fn push(&mut self, stream: &str, bytes: &[u8]) {
        let offset = self.frames.back().map_or(self.first, |f| f.end);
        let n = if self.rolling {
            bytes.len()
        } else {
            bytes.len().min(LIMIT - offset)
        };
        self.gap |= n < bytes.len();
        if n > 0 {
            let end = offset + n;
            while end - self.first > LIMIT {
                let Some(old) = self.frames.pop_front() else {
                    self.first = end - LIMIT;
                    break;
                };
                self.first = old.end;
            }
            self.frames.push_back(Frame {
                stream: stream.into(),
                data: STANDARD.encode(&bytes[n.saturating_sub(LIMIT)..n]),
                end,
            });
        }
    }

    fn read(&self, cursor: usize) -> Result<Value> {
        let index = self.frames.partition_point(|f| f.end <= cursor);
        let start = index
            .checked_sub(1)
            .map_or(self.first, |i| self.frames[i].end);
        ensure!(start == cursor.max(self.first), "invalid cursor");
        let output = self.frames.range(index..).collect::<Vec<_>>();
        Ok(json!({"output":output,"start":start,"gap":self.gap,"exit":self.exit}))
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
    launcher: Option<PathBuf>,
    verified: Option<Installation>,
    live: BTreeMap<String, Running>,
    controllers: BTreeMap<String, u64>,
}

// A persisted member with no matching live task blocks new launches until
// its exit is proven and its edits published. Losing the supervisor is
// never proof that a writer stopped.
#[derive(Deserialize, Serialize)]
struct Writers {
    shared: Option<String>,
    environment: String,
    root: Option<Root>,
    ids: BTreeSet<String>,
    // A sealed, command-local checkout remains exclusively owned until
    // finish observes the exit proof, including after a service restart.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    direct: BTreeMap<String, String>,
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
    fn claim(&mut self, id: &str, client: u64) -> Result<()> {
        ensure!(
            *self.controllers.entry(id.to_owned()).or_insert(client) == client,
            "another controller owns input"
        );
        Ok(())
    }

    fn writers(&self) -> Result<Option<Writers>> {
        let path = self.state.join("writer");
        if !path.try_exists()? {
            return Ok(None);
        }
        Ok(Some(serde_json::from_slice(&std::fs::read(path)?)?))
    }

    fn compatible(&self, writers: &Writers, shared: &Option<String>, environment: &str) -> bool {
        shared.as_ref().is_some_and(|s| !s.is_empty())
            && *shared == writers.shared
            && writers.environment == environment
            && writers.ids.iter().all(|id| {
                self.live
                    .get(id)
                    .is_some_and(|run| !run.task.is_finished() && !*run.cancel.borrow())
            })
    }

    async fn request(&mut self, client: u64, request: Request) -> Result<Value> {
        self.request_at(client, request, None).await
    }

    // Only the outbound connector can supply a verified private directory.
    // A protocol caller can never pass a filesystem path here.
    async fn request_at(
        &mut self,
        client: u64,
        request: Request,
        direct: Option<PathBuf>,
    ) -> Result<Value> {
        let Request { id, action } = request;
        if matches!(action, Action::Hello) {
            return Ok(
                json!({"version":1,"writerFence":1,"environment":1,"git":u8::from(self.launcher.is_none()),"launcher":self.launcher.is_some(),"processes":1,"identity":self.identity,"os":std::env::consts::OS,"arch":std::env::consts::ARCH}),
            );
        }
        if let Action::Bootstrap {
            directory,
            create,
            script,
            grant,
            shared,
        } = action
        {
            self.verified = None;
            if self.launcher.is_some() {
                ensure!(
                    grant.is_none()
                        && script.len() == 64
                        && script.bytes().all(|b| b.is_ascii_hexdigit()),
                    "expected an empty Environment fingerprint"
                );
            }
            if let Some(writers) = self.writers()? {
                ensure!(
                    !create && grant.is_none() && self.compatible(&writers, &shared, &directory),
                    "busy"
                );
            }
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
            let result = if self.launcher.is_some() {
                // A wrapped Computer accepts a fingerprint only. Never run
                // bootstrap code or project hooks outside the launcher.
                let receipt = prefix.join(".ready");
                if create {
                    write_private(&receipt, &script).map_err(Into::into)
                } else {
                    let original: String = serde_json::from_slice(&std::fs::read(receipt)?)?;
                    ensure!(original == script, "different Environment");
                    Ok(())
                }
            } else {
                process::bootstrap(&self.state, &script).await
            };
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
                    || (matches!(start.program, Program::Terminal { .. }) && start.shared.is_none())
                {
                    return Ok(json!({"refused":true}));
                }
            }
            let cwd = if let Some(ref path) = direct {
                directory(path, "")
            } else {
                directory(&self.root, &start.directory)
            };
            let Ok(cwd) = cwd else {
                return Ok(json!({"refused":true}));
            };
            // Even a crash between reservation and exec must not permit a second launch.
            if let Program::Terminal {
                shell,
                size,
                command,
            } = &start.program
                && (!matches!(shell.as_str(), "/bin/bash" | "/bin/sh" | "/bin/zsh")
                    || !Path::new(shell).is_file()
                    || command
                        .as_ref()
                        .is_some_and(|c| c.is_empty() || c.contains('\0'))
                    || size.columns == 0
                    || size.rows == 0)
            {
                return Ok(json!({"refused":true}));
            }
            if (start.git.is_some() && (start.shared.is_some() || self.launcher.is_some()))
                || start.deadline.is_some_and(|d| !process::valid_deadline(d))
            {
                return Ok(json!({"refused":true}));
            }
            let mut writers = match self.writers()? {
                Some(writers)
                    if self.compatible(&writers, &start.shared, &start.environment)
                        && writers.root == start.root =>
                {
                    writers
                }
                Some(_) => return Ok(json!({"refused":true})),
                None => Writers {
                    shared: start.shared.clone(),
                    environment: start.environment.clone(),
                    root: start.root.clone(),
                    ids: BTreeSet::new(),
                    direct: BTreeMap::new(),
                },
            };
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
            writers.ids.insert(id.clone());
            if direct.is_some() {
                writers.direct.insert(id.clone(), start.directory.clone());
            }
            write_private(&writer, &writers)?;
            File::open(&self.state)?.sync_all()?;
            let run = process::start(
                &self.state,
                cwd,
                id.clone(),
                start,
                result,
                self.launcher
                    .as_deref()
                    .map(|executable| (executable, self.root.as_path())),
            )
            .await?;
            self.live.insert(id, run);
            return Ok(Value::Null);
        }
        let live = self.live.get(&id);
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
            if let Some(mut writers) = self.writers()?
                && writers.ids.remove(&id)
            {
                writers.direct.remove(&id);
                if writers.ids.is_empty() {
                    std::fs::remove_file(writer)?;
                } else {
                    write_private(&writer, &writers)?;
                }
                File::open(&self.state)?.sync_all()?;
                self.live.remove(&id);
                self.controllers.remove(&id);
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
                self.claim(&id, client)?;
                let bytes = STANDARD.decode(data)?;
                if let Some(term) = terminal {
                    term.input(bytes).await?;
                } else {
                    input.context("stdin closed")?.try_send(bytes)?;
                }
            }
            Action::Resize { size } => {
                self.claim(&id, client)?;
                terminal
                    .context("not a terminal")?
                    .call("resize", json!({"cols":size.columns,"rows":size.rows}))
                    .await?;
            }
            Action::Screen => {
                let (reply, cursor) = terminal
                    .context("not a terminal")?
                    .call_at("format", json!({"format":"vt"}))
                    .await?;
                return Ok(json!({"content":reply["content"],"cursor":cursor}));
            }
            Action::Cancel => {
                run.cancel.send_replace(true);
            }
            Action::Extend { deadline } => run.extend(deadline)?,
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
                .get(&request.id)
                .filter(|run| !run.task.is_finished() && !*run.cancel.borrow())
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
    serve_with_launcher(state, root, None).await
}

/// Pin an optional owner-installed shell wrapper at machine enrollment.
/// Never accept its path from a connection, Environment or model request.
pub async fn serve_with_launcher(state: &Path, root: &Path, launcher: Option<&Path>) -> Result<()> {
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
    let launcher = launcher
        .map(|program| -> Result<PathBuf> {
            ensure!(
                program.is_absolute() && program.is_file(),
                "expected an installed launcher"
            );
            let path = program.canonicalize()?;
            ensure!(
                !path.starts_with(&root) && !path.starts_with(&state),
                "launcher must be outside the attachment"
            );
            Ok(path)
        })
        .transpose()?;
    // Different tuple lengths also prevent an older binary from silently
    // reopening a restricted Computer without its wrapper.
    let (identity, bound): (String, PathBuf) = if let Some(program) = &launcher {
        if !binding.exists() {
            write_private(&binding, &(crate::terminals::new_id(), &root, program))?;
        }
        let (id, bound, original): (String, PathBuf, PathBuf) =
            serde_json::from_slice(&std::fs::read(binding)?)?;
        ensure!(&original == program, "different launcher");
        (id, bound)
    } else {
        if !binding.exists() {
            write_private(&binding, &(crate::terminals::new_id(), &root))?;
        }
        serde_json::from_slice(&std::fs::read(binding)?)?
    };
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
        launcher,
        verified: None,
        live: BTreeMap::new(),
        controllers: BTreeMap::new(),
    }));
    for client in 1.. {
        let (socket, _) = listener.accept().await?;
        let shared = Arc::clone(&service);
        tokio::spawn(async move {
            let _ = serve_client(&shared, client, socket).await;
            let mut service = shared.lock().await;
            service.controllers.retain(|_, owner| *owner != client);
        });
    }
    Ok(())
}
