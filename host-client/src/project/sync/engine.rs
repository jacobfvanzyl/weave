//! The private PandoFS crate is a separately installed, versioned helper.
//! The parent process alone can sign Project requests. Each engine process
//! handles one operation over two private pipes and is reaped on all paths.
use std::collections::BTreeSet;
use std::io::BufRead as _;
use std::io::BufReader;
use std::io::Read as _;
use std::path::Path;
use std::process::Command;
use std::process::Stdio;

use anyhow::Context as _;
use anyhow::Result;
use anyhow::bail;
use anyhow::ensure;
use serde_json::Value;
use serde_json::json;

use super::super::Project;
use super::super::upload;
use super::guard;
use super::schedule;
use super::selection::Review;
use super::tracking;
use super::tracking::Proof;

fn send(input: &mut impl std::io::Write, value: &Value, limit: usize) -> Result<()> {
    let bytes = serde_json::to_vec(value)?;
    ensure!(
        bytes.len() < limit,
        "Too many local exclusion paths or an oversized sync response."
    );
    input.write_all(&bytes)?;
    input.write_all(b"\n")?;
    input.flush()?;
    Ok(())
}

pub(super) fn run(
    project: &Project,
    id: &str,
    review: &Review,
    mut request: Value,
) -> Result<Value> {
    let gate = guard::Gate::new(project, review, id)?;
    let local = guard::local_paths(&review.root, review.identity, review.git)?;
    request["binding"] = json!(id);
    request["localPaths"] = json!(local);
    let start = json!({"root":review.root,"state":review.state,"request":request});
    invoke(gate, start, None, || Ok(()), |_| Ok(()))
}

pub(in crate::project) struct Worktree<'a> {
    pub id: &'a str,
    pub root: &'a Path,
    pub state: &'a Path,
    pub identity: (u64, u64),
    pub uploads: BTreeSet<String>,
    pub tracked: BTreeSet<String>,
    pub private: BTreeSet<String>,
}
impl Worktree<'_> {
    pub fn run(
        &self,
        project: &Project,
        mut request: Value,
        opening: Option<Value>,
        verify: impl Fn() -> Result<()> + Send + Clone + 'static,
        downloaded: impl FnMut(&Value) -> Result<()>,
    ) -> Result<Value> {
        let gate = guard::Gate::worktree(
            project,
            self.root,
            self.identity,
            self.id,
            &self.uploads,
            opening,
        )?;
        let mut local = guard::local_paths(self.root, self.identity, true)?;
        local.extend(self.private.iter().cloned());
        request["binding"] = json!(self.id);
        request["localPaths"] = json!(local);
        let proof = Proof::worktree(self.id, &mut request)?;
        let mut result = invoke(
            gate,
            json!({"root":self.root,"state":self.state,"request":request}),
            Some(&self.tracked),
            verify,
            downloaded,
        )?;
        if let Some(proof) = proof {
            project.tracker.scanned(proof.confirm(&mut result)?);
        }
        Ok(result)
    }
}

fn invoke(
    mut gate: guard::Gate<'_>,
    mut start: Value,
    tracked: Option<&BTreeSet<String>>,
    verify: impl Fn() -> Result<()> + Send + Clone + 'static,
    mut downloaded: impl FnMut(&Value) -> Result<()>,
) -> Result<Value> {
    let program = schedule::engine()?;
    let binary = gate.direct().is_some()
        && gate.packed()
        && tracked.is_some()
        && matches!(start["request"]["kind"].as_str(), Some("sync" | "resolve"))
        && tracking::features(&program).is_some_and(|f| f["upload"] == 1);
    if binary {
        start["window"] = json!(upload::WINDOW);
    }
    let mut command = Command::new(program);
    command.arg("--project-v1");
    if gate.packed() {
        command.arg("--packed-v1");
        command.arg("--inventory-v1");
        if gate.reuse() {
            command.arg("--reuse-v1");
        }
    }
    let runtime = tokio::runtime::Handle::current();
    // Bound concurrent index listings independently of the network window.
    let checks = std::sync::Arc::new(tokio::sync::Semaphore::new(2));
    let mut chain = None;
    conversation(&mut command, start, 32 << 20, |message, window| {
        let ask = match message {
            Message::Control(ask) => ask,
            Message::Submit(slot, request, body) => {
                gate.submit(&request, tracked.context("Unexpected binary upload.")?)?;
                if request["kind"] == "stage" {
                    ensure!(chain.is_none(), "Unconfirmed serial stage.");
                    let paths = request["changes"]
                        .as_array()
                        .context("Missing stage changes.")?
                        .iter()
                        .map(|v| {
                            v["path"]
                                .as_str()
                                .map(str::to_owned)
                                .context("Invalid staged path.")
                        })
                        .collect::<Result<Vec<_>>>()?;
                    chain = Some((
                        slot,
                        json!({"operation":request["operation"],"previous":request["previous"]}),
                        paths,
                    ));
                }
                let _runtime = runtime.enter();
                // Git may read the whole index. Let the engine prepare the
                // next page in parallel. The window gates every network
                // send on a fresh check, including after interruption.
                let check = verify.clone();
                let checks = checks.clone();
                window.submit_after(
                    gate.direct().context("Unexpected binary upload.")?,
                    slot,
                    request,
                    body,
                    async move {
                        let _permit = checks.acquire().await?;
                        tokio::task::spawn_blocking(check).await?
                    },
                )?;
                return Ok(Value::Bool(true));
            }
        };
        let kind = ask["kind"].as_str().context("Missing transfer kind.")?;
        if binary {
            match kind {
                "reap" => {
                    let (slot, reply) = runtime.block_on(window.reap())?;
                    gate.active()?;
                    if chain.as_ref().is_some_and(|(s, _, _)| *s == slot) {
                        let (_, pin, paths) = chain.take().context("Missing stage checkpoint.")?;
                        gate.remember(&pin, paths, &reply)?;
                    }
                    return Ok(json!({"slot":slot,"reply":reply}));
                }
                "drain" => {
                    runtime.block_on(window.settle());
                    return Ok(Value::Bool(true));
                }
                "progress" => {}
                _ => ensure!(
                    window.len() == 0,
                    "Unconfirmed uploads before control operation."
                ),
            }
        }
        let read = kind == "readFiles";
        let reads = kind == "batch" && ask["calls"][0]["kind"] == "readPack";
        // Guard pages only reconstruct the locally saved selection.
        // Recheck the Git index once at publish, before taking that
        // selection, and before each individual transfer batch.
        if read
            || matches!(
                kind,
                "part" | "stage" | "publish" | "batch" | "seal" | "probePack"
            )
        {
            verify()?;
        }
        let reply = runtime.block_on(gate.call(ask))?;
        if read || reads {
            verify()?;
            if reads {
                for page in reply.as_array().context("Invalid batch response.")? {
                    downloaded(page)?;
                }
            } else {
                downloaded(&reply)?;
            }
        }
        Ok(reply)
    })
}

enum Message {
    Control(Value),
    Submit(u32, Value, Vec<u8>),
}

fn upload_message(input: &mut impl std::io::Read) -> Result<Message> {
    let mut size = [0u8; 4];
    input.read_exact(&mut size)?;
    let header = u32::from_be_bytes(size) as usize;
    input.read_exact(&mut size)?;
    let length = u32::from_be_bytes(size) as usize;
    ensure!(
        (1..=2 << 20).contains(&header) && length <= 4 << 20,
        "Oversized engine upload frame."
    );
    let mut metadata = vec![0u8; header];
    input.read_exact(&mut metadata)?;
    let (slot, request) = serde_json::from_slice(&metadata)?;
    let mut body = vec![0u8; length];
    input.read_exact(&mut body)?;
    Ok(Message::Submit(slot, request, body))
}

pub(super) fn exchange(
    command: &mut Command,
    start: Value,
    limit: usize,
    mut respond: impl FnMut(Value) -> Result<Value>,
) -> Result<Value> {
    conversation(command, start, limit, |msg, _| match msg {
        Message::Control(value) => respond(value),
        Message::Submit(..) => bail!("Unexpected upload frame."),
    })
}

fn conversation(
    command: &mut Command,
    start: Value,
    limit: usize,
    mut respond: impl FnMut(Message, &mut upload::Window) -> Result<Value>,
) -> Result<Value> {
    let binary = start.get("window").is_some();
    let mut child = command
        .env_clear()
        .current_dir("/")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()?;
    let result = (|| -> Result<Value> {
        let mut stdin = child.stdin.take().context("No sync input.")?;
        let mut output = BufReader::new(child.stdout.take().context("No sync output.")?);
        let mut window = upload::Window::default();
        let result = (|| -> Result<Value> {
            send(&mut stdin, &start, limit)?;
            drop(start);
            loop {
                // A bounded BE header length starts with zero. JSON controls
                // always start with '{'. Read exactly one message before replying.
                if binary && output.fill_buf()?.first() == Some(&0) {
                    let reply = respond(upload_message(&mut output)?, &mut window)?;
                    send(&mut stdin, &json!({"reply":reply}), 16 << 20)?;
                    continue;
                }
                let mut bytes = vec![];
                output
                    .by_ref()
                    .take(256 << 20)
                    .read_until(b'\n', &mut bytes)?;
                ensure!(
                    bytes.last() == Some(&b'\n'),
                    "The sync engine stopped. Retain both folders and retry."
                );
                let mut value: Value = serde_json::from_slice(&bytes)?;
                let fields = value
                    .as_object_mut()
                    .filter(|f| f.len() == 1)
                    .context("Invalid sync reply.")?;
                if let Some(ask) = fields.remove("ask") {
                    ensure!(bytes.len() <= 16 << 20, "Oversized sync page.");
                    let reply = respond(Message::Control(ask), &mut window)?;
                    send(&mut stdin, &json!({"reply":reply}), 16 << 20)?;
                } else if let Some(value) = fields.remove("result") {
                    return Ok(value);
                } else if let Some(err) = fields
                    .remove("error")
                    .and_then(|s| s.as_str().map(str::to_owned))
                {
                    bail!("{err}")
                } else {
                    bail!("Invalid sync engine response.")
                }
            }
        })();
        // A denied page may have a successor filling the pipe. Disconnect
        // both ends before draining jobs so the child can abort promptly.
        drop(output);
        drop(stdin);
        if window.len() > 0 {
            tokio::runtime::Handle::current().block_on(window.settle());
            ensure!(result.is_err(), "Unconfirmed uploads at completion.");
        }
        result
    })();
    // On any callback error the closed input aborts the command. Let the
    // engine finish its own journal cleanup before releasing this pair.
    let status = child.wait()?;
    let value = result?;
    ensure!(
        status.success(),
        "Sync ended before verification. Keep both folders and retry."
    );
    Ok(value)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn reads_one_exact_upload_at_a_time() -> Result<()> {
        let metadata = br#"[5,{"kind":"part"}]"#;
        let data = b"\0a\n\xff";
        let wire = [
            &(metadata.len() as u32).to_be_bytes()[..],
            &(data.len() as u32).to_be_bytes(),
            metadata,
            data,
            b"{",
        ]
        .concat();
        for end in 0..wire.len() - 1 {
            assert!(upload_message(&mut &wire[..end]).is_err());
        }
        let mut input = wire.as_slice();
        let Message::Submit(slot, request, bytes) = upload_message(&mut input)? else {
            bail!("missing frame")
        };
        assert_eq!(slot, 5);
        assert_eq!(request["kind"], "part");
        assert_eq!(bytes, data);
        assert_eq!(input, b"{");
        Ok(())
    }

    #[test]
    fn rejects_unbounded_lengths_before_reading_a_payload() {
        for (meta, body) in [
            (0u32, 0u32),
            ((2 << 20) + 1, 0),
            (50, (4 << 20) + 1),
            (1, u32::MAX),
        ] {
            let bytes = [meta.to_be_bytes(), body.to_be_bytes()].concat();
            assert!(
                matches!(upload_message(&mut bytes.as_slice()), Err(e) if e.to_string().contains("Oversized"))
            );
        }
    }
}
