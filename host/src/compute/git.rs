//! One private pack relay per approved command. Git sees no credential
//! helper, network endpoint, provider identity or remote shell.
use std::collections::BTreeMap;
use std::path::Path;
use std::sync::Arc;

use anyhow::Context;
use anyhow::Result;
use anyhow::ensure;
use serde::Deserialize;
use serde::Serialize;
use tokio::io::AsyncReadExt;
use tokio::io::AsyncWriteExt;
use tokio::net::UnixStream;
use tokio::sync::Mutex;
use tokio::sync::mpsc;
use tokio::sync::watch;

use crate::devices::write_private;

#[derive(Deserialize, Serialize)]
pub(super) struct Binding {
    pub reference: String,
    repository: String,
}

// Separate installations, caches and mutable checkouts even when two
// controllers use independent databases for the same Host. An existing
// unscoped installation cannot acquire a new caller's grant.
pub(super) fn bind(state: &Path, reference: Option<&str>) -> Result<()> {
    let path = state.join("access.json");
    if path.try_exists()? {
        let scope: Option<String> = serde_json::from_slice(&std::fs::read(path)?)?;
        ensure!(scope.as_deref() == reference, "different access scope");
    } else {
        if let Some(scope) = reference {
            ensure!(
                scope.len() == 64 && scope.bytes().all(|b| b.is_ascii_hexdigit()),
                "bad reference"
            );
            for entry in state.read_dir()? {
                ensure!(
                    !entry?
                        .file_name()
                        .as_encoded_bytes()
                        .starts_with(b"weave-env-"),
                    "unscoped installation"
                );
            }
        }
        write_private(&path, &reference)?;
        std::fs::File::open(state)?.sync_all()?;
    }
    Ok(())
}

fn quote(path: &Path) -> Result<String> {
    Ok(format!(
        "'{}'",
        path.to_str()
            .context("invalid helper path")?
            .replace('\'', "'\\''")
    ))
}

impl Binding {
    pub fn configure(
        &self,
        env: &mut BTreeMap<String, String>,
        state: &Path,
        id: &str,
    ) -> Result<()> {
        let command = format!(
            "{} git {} {id}",
            quote(&std::env::current_exe()?)?,
            quote(state)?
        );
        // insteadOf matches a prefix. The helper also checks the entire
        // rewritten path and service verb before it touches the socket.
        for (key, value) in [
            ("GIT_CONFIG_NOSYSTEM", "1"),
            ("GIT_CONFIG_GLOBAL", "/dev/null"),
            ("GIT_TERMINAL_PROMPT", "0"),
            ("GIT_ALLOW_PROTOCOL", "ssh"),
            ("GIT_CONFIG_COUNT", "1"),
            (
                "GIT_CONFIG_KEY_0",
                "url.ssh://weave.invalid/repository.insteadOf",
            ),
            ("GIT_CONFIG_VALUE_0", &self.repository),
            ("GIT_SSH_COMMAND", &command),
            ("GIT_SSH_VARIANT", "simple"),
        ] {
            env.insert(key.into(), value.into());
        }
        Ok(())
    }
}

type Pending = (UnixStream, bool);

#[derive(Clone)]
pub(super) struct Relay {
    pub reference: String,
    group: i32,
    sender: mpsc::Sender<Pending>,
    receiver: Arc<Mutex<mpsc::Receiver<Pending>>>,
}

impl Relay {
    pub fn new(binding: Binding, group: i32) -> Self {
        let (sender, receiver) = mpsc::channel(1);
        Self {
            reference: binding.reference,
            group,
            sender,
            receiver: Arc::new(Mutex::new(receiver)),
        }
    }

    fn member(&self, socket: &UnixStream) -> Result<bool> {
        let peer = socket.peer_cred()?;
        let pid = peer
            .pid()
            .filter(|pid| *pid > 0)
            .context("unknown helper")?;
        // SAFETY: geteuid has no preconditions. getpgid queries a kernel
        // peer PID and fails closed if that process has already exited.
        let group = unsafe { libc::getpgid(pid) };
        // SAFETY: geteuid reads the effective user ID of this process.
        ensure!(
            group > 0 && peer.uid() == unsafe { libc::geteuid() },
            "unknown peer"
        );
        Ok(group == self.group)
    }

    pub fn enqueue(&self, socket: UnixStream, push: bool) -> Result<()> {
        ensure!(self.member(&socket)?, "unrelated helper");
        self.sender
            .try_send((socket, push))
            .map_err(|_| anyhow::anyhow!("pack relay busy"))
    }

    // A connector carries exactly one pack stream. The controller can
    // reconnect to accept the next operation, never to replay the last one.
    pub async fn forward(&self, mut broker: UnixStream, cancel: watch::Sender<bool>) -> Result<()> {
        ensure!(
            !self.member(&broker)?,
            "a command cannot act as its own broker"
        );
        let mut queue = self.receiver.lock().await;
        let (mut helper, push) = tokio::select! {
            _ = cancel.closed() => return Ok(()),
            _ = broker.read_u8() => return Ok(()),
            next = queue.recv() => next.context("no helper")?,
        };
        helper.write_u8(1).await?;
        broker.write_u8(if push { b'W' } else { b'R' }).await?;
        // Git can close its request pipe immediately after writing the
        // pack. The protocol delimits that pack itself. Propagating this
        // half-close to a stdio connector would terminate the connector
        // before receive-pack can return the final ref status.
        let (mut request, mut output) = helper.split();
        let (mut response, mut input) = broker.split();
        let send = tokio::io::copy(&mut request, &mut input);
        let receive = tokio::io::copy(&mut response, &mut output);
        tokio::pin!(receive);
        tokio::select! {
            _ = cancel.closed() => return Ok(()),
            result = &mut receive => { result?; return Ok(()); },
            result = send => { result?; },
        }
        tokio::select! {
            _ = cancel.closed() => (),
            result = receive => { result?; },
        }
        Ok(())
    }
}
