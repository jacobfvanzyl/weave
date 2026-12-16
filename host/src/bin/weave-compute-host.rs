//! Private machine endpoint. No pairing, Dispatcher, Session or Thread authority.
use std::io;
use std::io::Read;
use std::io::Write;
use std::net::Shutdown;
use std::os::unix::net::UnixStream;
use std::path::Path;
use std::path::PathBuf;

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

fn connect(state: &Path) -> Result<()> {
    let reader = UnixStream::connect(state.join("control.sock"))?;
    let mut writer = reader.try_clone()?;
    std::thread::spawn(move || {
        let _ = relay(io::stdin().lock(), &mut writer);
        let _ = writer.shutdown(Shutdown::Write);
    });
    relay(reader, io::stdout().lock())?;
    Ok(())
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
        return connect(&state);
    }
    anyhow::ensure!(action == "serve", "expected serve or connect");
    let root = PathBuf::from(args.next().ok_or_else(|| anyhow::anyhow!("missing root"))?);
    weave_host::compute::serve(&state, &root).await
}
