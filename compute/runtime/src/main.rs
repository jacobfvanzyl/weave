// Fixed, single-purpose child processes. No provider code or paths from PATH.
mod files;
#[cfg(target_os = "linux")]
mod linux;
#[cfg(feature = "agent")]
mod project;
mod replica;
#[cfg(feature = "agent")]
mod sandbox;

use anyhow::Result;
use anyhow::bail;
use std::env;

fn main() -> Result<()> {
    let args: Vec<_> = env::args().skip(1).collect();
    match args.first().map(String::as_str) {
        #[cfg(feature = "agent")]
        Some("project") => project::run(),
        Some("replica") => replica::session(),
        Some("copy") => replica::copy(),
        #[cfg(all(feature = "agent", target_os = "linux"))]
        Some("media") => sandbox::media(&args[1..]),
        #[cfg(target_os = "linux")]
        Some("directory") => linux::directory(&args[1..]),
        #[cfg(target_os = "linux")]
        Some("control") => linux::control(),
        #[cfg(target_os = "linux")]
        Some("task") => linux::task(&args[1..]).or_else(|_| std::process::exit(125)),
        #[cfg(target_os = "linux")]
        Some("clean") => linux::clean(&args[1..]),
        _ => bail!("unsupported runtime operation"),
    }
}
