//! Private machine endpoint. No pairing, Dispatcher, Session or Thread authority.
use std::io;
use std::io::Read;
use std::io::Write;
use std::net::Shutdown;
use std::os::unix::net::UnixStream;
use std::path::Path;
use std::path::PathBuf;
use std::time::Duration;

use anyhow::Result;

// Forward each available chunk immediately. Bulk io::copy can leave the
// last chunk buffered on Linux pipes until another request or EOF.
fn relay(mut from: impl Read, mut to: impl Write) -> io::Result<()> {
    let mut bytes = [0; 8192];
    loop {
        let count = from.read(&mut bytes)?;
        if count == 0 {
            return Ok(());
        }
        to.write_all(&bytes[..count])?;
        to.flush()?;
    }
}

fn connect(reader: UnixStream) -> Result<()> {
    let mut writer = reader.try_clone()?;
    std::thread::spawn(move || {
        let _ = relay(io::stdin().lock(), &mut writer);
        let _ = writer.shutdown(Shutdown::Write);
    });
    relay(reader, io::stdout().lock())?;
    Ok(())
}

// GIT_SSH_VARIANT=simple supplies exactly a host and a quoted pack
// command. Never interpret either argument as a shell program or path.
fn git(state: &Path, args: &[std::ffi::OsString]) -> Result<()> {
    let [id, host, service] = args else {
        anyhow::bail!("unexpected Git arguments");
    };
    anyhow::ensure!(host == "weave.invalid", "unexpected Git host");
    let push = match service.to_str() {
        Some("git-upload-pack '/repository'") => false,
        Some("git-receive-pack '/repository'") => true,
        _ => anyhow::bail!("unexpected Git target"),
    };
    let mut socket = UnixStream::connect(state.join("control.sock"))?;
    socket.set_read_timeout(Some(Duration::from_secs(15)))?;
    const EXPECTED: &[u8] = b"weave-compute/1\n";
    let mut banner = [0; EXPECTED.len()];
    socket.read_exact(&mut banner)?;
    anyhow::ensure!(banner == EXPECTED, "wrong endpoint");
    let id = id
        .to_str()
        .ok_or_else(|| anyhow::anyhow!("invalid command"))?;
    writeln!(
        socket,
        "{}",
        serde_json::json!({"id":id,"action":"gitClient","push":push})
    )?;
    let mut ack = [0];
    socket.read_exact(&mut ack)?;
    anyhow::ensure!(ack == [1], "Git broker unavailable");
    socket.set_read_timeout(None)?;
    connect(socket)
}

#[tokio::main(flavor = "current_thread")]
async fn main() -> Result<()> {
    let mut args = std::env::args_os().skip(1);
    let action = args.next().unwrap_or_default();
    let state = PathBuf::from(
        args.next()
            .ok_or_else(|| anyhow::anyhow!("missing state directory"))?,
    );
    if action == "connect" {
        return connect(UnixStream::connect(state.join("control.sock"))?);
    }
    if action == "git" {
        return git(&state, &args.collect::<Vec<_>>());
    }
    anyhow::ensure!(action == "serve", "expected serve or connect");
    let root = PathBuf::from(args.next().ok_or_else(|| anyhow::anyhow!("missing root"))?);
    let launcher = match args.next() {
        None => None,
        Some(flag) if flag == "--launcher" => Some(PathBuf::from(
            args.next()
                .ok_or_else(|| anyhow::anyhow!("missing launcher"))?,
        )),
        Some(_) => anyhow::bail!("unexpected option"),
    };
    anyhow::ensure!(args.next().is_none(), "unexpected argument");
    weave_host::compute::serve_with_launcher(&state, &root, launcher.as_deref()).await
}
