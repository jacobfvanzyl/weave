//! The private PandoFS crate is a separately installed, versioned helper.
//! The parent process alone can sign Project requests. Each engine process
//! handles one operation over two private pipes and is reaped on all paths.
use std::io::BufRead as _;
use std::io::BufReader;
use std::io::Read as _;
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
    let local = guard::local_paths(review)?;
    request["binding"] = json!(id);
    request["localPaths"] = json!(local);
    let start = json!({"root":review.root,"state":review.state,"request":request});
    let mut child = Command::new(schedule::engine()?)
        .env_clear()
        .current_dir("/")
        .arg("--project-v1")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()?;
    let result = (|| -> Result<Value> {
        let mut stdin = child.stdin.take().context("No sync input.")?;
        let mut output = BufReader::new(child.stdout.take().context("No sync output.")?);
        send(&mut stdin, &start, 32 << 20)?;
        let runtime = tokio::runtime::Handle::current();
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
                ensure!(bytes.len() <= 8 << 20, "Oversized sync page.");
                let reply = runtime.block_on(gate.call(ask))?;
                send(&mut stdin, &json!({"reply":reply}), 8 << 20)?;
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
