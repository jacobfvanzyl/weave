//! One bounded verifier exchange per operation. Paths, policy and the
//! executable belong to the registered machine, never the helper client.
use std::collections::BTreeMap;
use std::os::unix::fs::MetadataExt as _;
use std::path::Path;
use std::path::PathBuf;
use std::process::Stdio;
use std::time::Instant;

use anyhow::Context;
use anyhow::Result;
use anyhow::ensure;
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use serde::Deserialize;
use serde_json::Value;
use serde_json::json;
use tokio::io::AsyncReadExt;
use tokio::io::AsyncWriteExt;
use tokio::process::Child;
use tokio::process::Command;

use super::super::Writers;
use super::private;

const BLOCK: usize = 1024 * 1024;
const HEADER: usize = 16 * BLOCK;
const RULES: &str = include_str!("../../../../pandofs/paths.json");

fn hash(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

pub(super) fn verifier() -> Result<PathBuf> {
    let path = std::env::current_exe()?.with_file_name("pandofs-attach");
    let meta = path.symlink_metadata()?;
    // SAFETY: geteuid has no preconditions.
    let uid = unsafe { libc::geteuid() };
    ensure!(
        meta.is_file()
            && (meta.uid() == uid || meta.uid() == 0)
            && meta.mode() & 0o022 == 0
            && meta.mode() & 0o111 != 0,
        "unsafe verifier"
    );
    Ok(path)
}

fn policy() -> Result<Value> {
    let mut filter: Value = serde_json::from_str(RULES)?;
    filter["prefixes"]
        .as_array_mut()
        .context("missing prefixes")?
        .push(json!(".pandofs-weave-"));
    Ok(filter)
}

fn idle(folder: &str, writers: Option<&Writers>) -> Result<()> {
    ensure!(
        hash(folder) && !writers.is_some_and(|w| w.direct.values().any(|s| s == folder)),
        "directory busy"
    );
    Ok(())
}

fn copy(dir: &Path, folder: &str) -> Result<PathBuf> {
    ensure!(hash(folder), "bad reference");
    let root = dir.join("direct");
    let pair = root.join(folder);
    let work = pair.join("work");
    for path in [&root, &pair, &work] {
        private(path)?;
    }
    Ok(work)
}

fn launch(root: &Path) -> Result<Child> {
    let pair = root.parent().context("invalid checkout")?;
    Ok(Command::new(verifier()?)
        .arg(root)
        .arg(pair.join("journal"))
        .current_dir(pair)
        .env_clear()
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()?)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Pin {
    folder: String,
    scope: String,
    pair: String,
    operation: String,
    root: String,
}

struct Transfer {
    id: String,
    next: u64,
    touched: Instant,
    header: Vec<u8>,
    child: Option<Child>,
}

#[derive(Default)]
pub(super) struct Transfers(BTreeMap<String, Transfer>);

impl Transfers {
    pub fn expire(&mut self) {
        self.0.retain(|_, t| t.touched.elapsed() < super::LIFETIME);
    }

    // Re-scan on the machine immediately before launching, even if a
    // reconnect or a wait in the command queue displaced a previous check.
    pub async fn verify(
        &self,
        dir: &Path,
        pin: Value,
        writers: Option<&Writers>,
    ) -> Result<(String, PathBuf)> {
        let p: Pin = serde_json::from_value(pin)?;
        idle(&p.folder, writers)?;
        ensure!(
            !self.0.contains_key(&p.folder)
                && [&p.pair, &p.scope, &p.operation, &p.root]
                    .iter()
                    .all(|s| hash(s)),
            "unverified checkout"
        );
        let root = copy(dir, &p.folder)?;
        let before = root.symlink_metadata()?;
        let mut child = launch(&root)?;
        let mut input = child.stdin.take().context("no verifier")?;
        let packet = json!({
            "kind":"verify","version":1,"side":"right","scope":p.scope,"pair":p.pair,
            "operation":p.operation,"base":p.root,"expectedRoot":p.root,"filter":policy()?,"quiescent":true
        });
        input.write_all(&serde_json::to_vec(&packet)?).await?;
        input.write_all(b"\n").await?;
        drop(input);
        let result = child.wait_with_output().await?;
        let after = root.symlink_metadata()?;
        ensure!(
            result.status.success()
                && after.is_dir()
                && (before.dev(), before.ino()) == (after.dev(), after.ino()),
            "checkout changed"
        );
        let v: Value = serde_json::from_slice(&result.stdout)?;
        ensure!(
            v["version"] == 1
                && v["operation"] == p.operation
                && v["state"] == "applied"
                && v["root"] == p.root,
            "wrong receipt"
        );
        Ok((p.folder, root))
    }

    pub async fn exchange(
        &mut self,
        dir: &Path,
        frame: &Value,
        writers: Option<&Writers>,
    ) -> Result<Value> {
        let folder = frame["folder"].as_str().context("missing directory")?;
        let id = frame["id"].as_str().context("missing transfer")?;
        idle(folder, writers)?;
        ensure!(
            id.len() == 36 && id.bytes().all(|b| b.is_ascii_hexdigit() || b == b'-'),
            "invalid transfer"
        );
        let prior = self.0.get(folder);
        ensure!(prior.is_none_or(|t| t.id == id), "another transfer");
        if frame["action"] == "abortDirect" {
            self.0.remove(folder);
            return Ok(Value::Null);
        }
        let n = frame["sequence"].as_u64().context("missing sequence")?;
        let mut t = match self.0.remove(folder) {
            None => {
                ensure!(n == 0 && self.0.len() < 8, "missing or busy transfer");
                Transfer {
                    id: id.to_owned(),
                    next: 0,
                    touched: Instant::now(),
                    header: vec![],
                    child: None,
                }
            }
            Some(t) => t,
        };
        ensure!(t.next == n, "transfer out of order");
        t.next += 1;
        let (done, data) = t.step(dir, folder, frame).await?;
        if !done {
            t.touched = Instant::now();
            self.0.insert(folder.to_owned(), t);
        }
        Ok(json!({"done":done,"data":STANDARD.encode(data)}))
    }
}

impl Transfer {
    async fn step(&mut self, dir: &Path, folder: &str, frame: &Value) -> Result<(bool, Vec<u8>)> {
        if let Some(data) = frame["data"].as_str() {
            let end = frame["end"].as_bool().context("missing boundary")?;
            let bytes = STANDARD.decode(data)?;
            ensure!(
                bytes.len() <= BLOCK && (end || bytes.len() == BLOCK),
                "invalid block"
            );
            let mut rest = bytes.as_slice();
            if self.child.is_none() {
                let n = rest.iter().position(|b| *b == b'\n');
                let (part, body) = rest.split_at(n.map_or(rest.len(), |k| k + 1));
                ensure!(self.header.len() + part.len() <= HEADER, "oversized header");
                self.header.extend_from_slice(part);
                if n.is_none() {
                    ensure!(!end, "incomplete header");
                    return Ok((false, vec![]));
                }
                let h: Value = serde_json::from_slice(&self.header)?;
                ensure!(
                    h["version"] == 1
                        && h["side"] == "right"
                        && h["quiescent"] == true
                        && h["filter"] == policy()?
                        && h.get("writer").is_none()
                        && h.get("paths").is_none()
                        && h.get("localPaths").is_none()
                        && h.get("uid").is_none()
                        && h.get("gid").is_none()
                        && matches!(
                            h["kind"].as_str(),
                            Some(
                                "verify"
                                    | "recover"
                                    | "status"
                                    | "send"
                                    | "receive"
                                    | "ack"
                                    | "plan"
                                    | "cancel"
                                    | "refuse"
                                    | "offer"
                            )
                        ),
                    "invalid verifier operation"
                );
                let mut child = launch(&copy(dir, folder)?)?;
                let input = child.stdin.as_mut().context("missing pipe")?;
                input.write_all(&serde_json::to_vec(&h)?).await?;
                input.write_all(b"\n").await?;
                self.header = vec![];
                self.child = Some(child);
                rest = body;
            }
            let child = self.child.as_mut().context("missing verifier")?;
            child
                .stdin
                .as_mut()
                .context("closed transfer")?
                .write_all(rest)
                .await?;
            if !end {
                return Ok((false, vec![]));
            }
            drop(child.stdin.take());
        }
        let child = self.child.as_mut().context("missing transfer")?;
        ensure!(child.stdin.is_none(), "incomplete transfer");
        let output = child.stdout.as_mut().context("missing pipe")?;
        let mut bytes = vec![0; BLOCK];
        let mut n = 0;
        while n < BLOCK {
            let len = output.read(&mut bytes[n..]).await?;
            if len == 0 {
                ensure!(child.wait().await?.success(), "verifier failed");
                bytes.truncate(n);
                return Ok((true, bytes));
            }
            n += len;
        }
        Ok((false, bytes))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn private_transfers_require_exact_order_and_explicit_end() {
        let home = tempfile::tempdir().unwrap();
        let folder = "a".repeat(64);
        let id = "1".repeat(36);
        let mut transfers = Transfers::default();
        let frame = json!({"id":id, "folder":folder, "sequence":0, "end":false, "data":STANDARD.encode(vec![b' ';BLOCK])});
        assert_eq!(
            transfers.exchange(home.path(), &frame, None).await.unwrap(),
            json!({"done":false,"data":""})
        );
        let other = json!({"id":"2".repeat(36),"folder":folder,"action":"abortDirect"});
        assert!(transfers.exchange(home.path(), &other, None).await.is_err());
        assert_eq!(transfers.0.len(), 1);
        assert!(transfers.exchange(home.path(), &frame, None).await.is_err());
        assert!(transfers.0.is_empty());
        let end =
            json!({"id":id,"folder":folder,"sequence":0,"data":STANDARD.encode(b"{}"),"end":true});
        assert!(transfers.exchange(home.path(), &end, None).await.is_err());
        assert!(transfers.0.is_empty());
        assert!(!home.path().join("direct").exists());
    }

    #[test]
    fn old_receipts_and_current_writers_cannot_open_a_second_attachment() {
        let mut writers: Writers = serde_json::from_value(json!({
            "ids":["command"],"environment":"personal","root":null
        }))
        .unwrap();
        let folder = "e".repeat(64);
        assert!(writers.direct.is_empty());
        writers.direct.insert("command".into(), folder.clone());
        let reloaded = serde_json::from_slice(&serde_json::to_vec(&writers).unwrap()).unwrap();
        assert!(idle(&folder, Some(&reloaded)).is_err());
        assert!(idle(&"d".repeat(64), Some(&reloaded)).is_ok());
        assert!(idle("../some-other-copy", None).is_err());
    }

    #[cfg(unix)]
    #[test]
    fn a_link_cannot_substitute_a_checkout() {
        let dir = tempfile::tempdir().unwrap();
        let other = tempfile::tempdir().unwrap();
        let folder = "1".repeat(64);
        let root = copy(dir.path(), &folder).unwrap();
        std::fs::remove_dir(&root).unwrap();
        std::os::unix::fs::symlink(other.path(), &root).unwrap();
        assert!(copy(dir.path(), &folder).is_err());
        assert_eq!(other.path().read_dir().unwrap().count(), 0);
    }
}
