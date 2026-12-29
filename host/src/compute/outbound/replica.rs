//! Reuse the Sprite transfer protocol without accepting programs or paths from
//! the wire. Resolve the installed sibling outside the writable checkout.
use std::os::unix::fs::MetadataExt as _;
use std::path::Path;
use std::path::PathBuf;
use std::process::Stdio;

use anyhow::Context;
use anyhow::Result;
use anyhow::ensure;
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use serde_json::Value;
use serde_json::json;
use tokio::io::AsyncReadExt;
use tokio::io::AsyncWriteExt;
use tokio::process::Child;
use tokio::process::Command;

const RULES: &str = include_str!("../../../../pandofs/paths.json");
const HEADER: usize = 1 << 20;
const BLOCK: usize = 4 << 20;

pub(super) fn executable() -> Result<PathBuf> {
    let path = std::env::current_exe()?.with_file_name("weave-runtime");
    ensure!(
        path.symlink_metadata()
            .is_ok_and(|m| m.is_file() && m.mode() & 0o111 != 0),
        "install weave-runtime beside weave"
    );
    Ok(path)
}

pub(super) struct Session(Child);

impl Session {
    pub fn open(work: &Path) -> Result<Self> {
        Ok(Self(
            Command::new(executable()?)
                .arg("replica")
                .current_dir(work)
                .env_clear()
                .kill_on_drop(true)
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::null())
                .spawn()?,
        ))
    }
    pub async fn exchange(&mut self, header: &Value, data: &str) -> Result<Value> {
        if header["kind"] == "open" {
            ensure!(
                header["rules"] == serde_json::from_str::<Value>(RULES)?,
                "local rules changed"
            );
        }
        let header = serde_json::to_vec(header)?;
        let body = STANDARD.decode(data)?;
        ensure!(
            header.len() <= HEADER && body.len() <= BLOCK,
            "oversize transfer"
        );
        let input = self.0.stdin.as_mut().context("transfer closed")?;
        input.write_u32(header.len() as u32).await?;
        input.write_u32(body.len() as u32).await?;
        input.write_all(&header).await?;
        input.write_all(&body).await?;
        input.flush().await?;
        let output = self.0.stdout.as_mut().context("transfer closed")?;
        loop {
            let count = output.read_u32().await? as usize;
            let size = output.read_u32().await? as usize;
            if count == 0 && size == 0 {
                continue;
            }
            ensure!(
                count > 0 && count <= HEADER && size <= BLOCK,
                "invalid transfer frame"
            );
            let mut json = vec![0; count];
            let mut bytes = vec![0; size];
            output.read_exact(&mut json).await?;
            output.read_exact(&mut bytes).await?;
            let value: Value = serde_json::from_slice(&json)?;
            return Ok(json!({"value":value,"data":STANDARD.encode(bytes)}));
        }
    }
    pub async fn close(mut self) -> Result<()> {
        drop(self.0.stdin.take());
        ensure!(self.0.wait().await?.success(), "incomplete transfer");
        Ok(())
    }
}

pub async fn digest(work: &Path, folder: &str) -> Result<String> {
    let mut helper = Session::open(work)?;
    let rules: Value = serde_json::from_str(RULES)?;
    let packet = json!({"kind":"open","mode":"capture","name":folder,"rules":rules});
    let result = helper.exchange(&packet, "").await?;
    helper.close().await?;
    Ok(result["value"]["digest"]
        .as_str()
        .context("missing digest")?
        .to_owned())
}
