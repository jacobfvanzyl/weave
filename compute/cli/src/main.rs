use anyhow::Result;

mod supervise;

fn main() -> Result<()> {
    match std::env::args().nth(1).as_deref() {
        Some("__supervise") => supervise::run(),
        _ => anyhow::bail!("expected a Compute command"),
    }
}
