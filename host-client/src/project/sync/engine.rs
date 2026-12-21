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
use super::guard;
use super::schedule;
use super::selection::Review;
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
    invoke(gate, start, || Ok(()), |_| Ok(()))
}

pub(in crate::project) struct Worktree<'a> {
    pub id: &'a str,
    pub root: &'a Path,
    pub state: &'a Path,
    pub identity: (u64, u64),
    pub uploads: BTreeSet<String>,
    pub private: BTreeSet<String>,
}
impl Worktree<'_> {
    pub fn run(
        &self,
        project: &Project,
        mut request: Value,
        opening: Option<Value>,
        verify: impl Fn() -> Result<()>,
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
    start: Value,
    verify: impl Fn() -> Result<()>,
    mut downloaded: impl FnMut(&Value) -> Result<()>,
) -> Result<Value> {
    let mut command = Command::new(schedule::engine()?);
    command.arg("--project-v1");
    if gate.packed() {
        command.arg("--packed-v1");
        command.arg("--inventory-v1");
        if gate.reuse() {
            command.arg("--reuse-v1");
        }
    }
    let runtime = tokio::runtime::Handle::current();
    exchange(&mut command, start, 32 << 20, |ask| {
        let kind = ask["kind"].as_str().context("Missing transfer kind.")?;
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

pub(super) fn exchange(
    command: &mut Command,
    start: Value,
    limit: usize,
    mut respond: impl FnMut(Value) -> Result<Value>,
) -> Result<Value> {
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
        send(&mut stdin, &start, limit)?;
        drop(start);
        loop {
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
                let reply = respond(ask)?;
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
