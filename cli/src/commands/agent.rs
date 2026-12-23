//! The optional Agent distribution installs its client beside weave. Resolve
//! it independently of PATH and the working tree. The client owns the TTY.
use std::ffi::OsString;
use std::os::unix::process::CommandExt as _;
use std::process::Command;
use std::process::ExitCode;

use anyhow::Context as _;

#[derive(clap::Args)]
#[command(disable_help_flag = true)]
pub struct Args {
    /// Pass arguments to the local client. Use weave agent --help for commands.
    #[arg(trailing_var_arg = true, allow_hyphen_values = true)]
    args: Vec<OsString>,
}

pub fn command(args: Args) -> anyhow::Result<ExitCode> {
    let client = std::env::current_exe()?.with_file_name("weave-agent");
    let error = Command::new(&client).args(args.args).exec();
    Err(error).with_context(|| {
        format!(
            "starting the optional Weave Agent client at {}",
            client.display()
        )
    })
}
