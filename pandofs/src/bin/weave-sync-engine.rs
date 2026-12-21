//! One private-service attachment operation. The supervisor owns network
//! access. No credentials, callback URLs or working paths on the command line.
use anyhow::Context as _;
use anyhow::Result;
use anyhow::ensure;
use serde::Deserialize;
use serde_json::Value;
use serde_json::json;
use std::io;
use std::io::BufRead as _;
use std::io::Read as _;
use std::path::PathBuf;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Start {
    root: PathBuf,
    state: PathBuf,
    request: Value,
}

fn receive(input: &mut impl io::BufRead, limit: u64) -> Result<Value> {
    let mut data = Vec::new();
    input.take(limit).read_until(b'\n', &mut data)?;
    ensure!(
        data.last() == Some(&b'\n'),
        "Missing or oversized supervisor message."
    );
    Ok(serde_json::from_slice(&data)?)
}

fn reply(output: &mut impl io::Write, value: &Value) -> Result<()> {
    serde_json::to_writer(&mut *output, value)?;
    output.write_all(b"\n")?;
    output.flush()?;
    Ok(())
}

fn main() -> Result<()> {
    let mut input = io::stdin().lock();
    let mut output = io::BufWriter::new(io::stdout().lock());
    let capture = match std::env::args().nth(1).as_deref() {
        Some("--features") => return reply(&mut output, &json!({"tracking":1})),
        Some("--selection-v1") => true,
        Some("--project-v1") => false,
        _ => anyhow::bail!("Use weave projects sync."),
    };
    let Start {
        root,
        state,
        mut request,
    } = serde_json::from_value(receive(
        &mut input,
        if capture { 160 << 20 } else { 32 << 20 },
    )?)?;
    if capture {
        // A one-way selection has no journal access and no service callbacks.
        return finish(
            &mut output,
            pandofs::private_replica::capture(&root, &state, request),
        );
    }
    // Old supervisors and offline status stay on the original protocol.
    // An old engine ignores this optional argument and continues using v1.
    if std::env::args_os().nth(2).as_deref() == Some(std::ffi::OsStr::new("--packed-v1"))
        && matches!(
            request["kind"].as_str(),
            Some("sync" | "attach" | "resolve")
        )
    {
        request["packed"] = json!(true);
        if matches!(request["kind"].as_str(), Some("sync" | "resolve")) {
            for option in std::env::args().skip(3) {
                match option.as_str() {
                    "--inventory-v1" => request["inventory"] = json!(true),
                    "--reuse-v1" => request["reuse"] = json!(true),
                    _ => anyhow::bail!("Unsupported sync option."),
                }
            }
        }
    }
    let result = pandofs::private_replica::run(&root, &state, request, |ask| {
        reply(&mut output, &json!({"ask":ask}))?;
        receive(&mut input, 16 << 20)?
            .as_object_mut()
            .and_then(|obj| obj.remove("reply"))
            .context("The supervisor disconnected.")
    });
    finish(&mut output, result)
}

fn finish(output: &mut impl io::Write, result: Result<Value>) -> Result<()> {
    match result {
        Ok(value) => reply(output, &json!({"result":value})),
        Err(err) => reply(output, &json!({"error":format!("{err:#}")})),
    }
}
