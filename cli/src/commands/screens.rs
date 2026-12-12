//! Screen permissions belong to the process the local Host runs (WVE-276). Ask that process
//! through the owner's Unix socket, never by starting a second helper or reaching another Mac.

use std::process::ExitCode;

use anyhow::bail;
use clap::Args;
use clap::Subcommand;
use weave_host_protocol::screens::DESKTOP_FEATURE;
use weave_host_protocol::screens::ScreenPermissionsRequest;

use crate::exit;
use crate::host::control;
use crate::host::paths;

pub const LOG: &str = "warn";

#[derive(Args)]
pub struct ScreensArgs {
    #[command(subcommand)]
    command: Option<ScreensCommand>,

    /// Print the Host's permission response as JSON.
    #[arg(long, global = true)]
    json: bool,
}

#[derive(Subcommand)]
enum ScreensCommand {
    /// Show the local Host's screen permissions without requesting access (the default).
    Permissions {
        /// Ask macOS for Screen Recording and Accessibility for this Mac's Host.
        #[arg(long)]
        request: bool,
    },
}

pub async fn command(args: ScreensArgs) -> anyhow::Result<ExitCode> {
    let Some(connection) = control(&paths()?).await? else {
        return Err(exit::unreachable(anyhow::anyhow!(
            "the local Host isn't running. Start it with `weave daemon start`."
        )));
    };
    if !connection
        .hello()
        .features
        .iter()
        .any(|name| name == DESKTOP_FEATURE)
    {
        connection.shutdown().await;
        bail!(
            "this Host doesn't share screens. On macOS 14 or later, install weave-screen beside \
             weave and restart the Host."
        );
    }
    let allow_prompt = matches!(
        args.command,
        Some(ScreensCommand::Permissions { request: true })
    );
    let answer = connection
        .send(ScreenPermissionsRequest { allow_prompt })
        .await;
    connection.shutdown().await;
    let permissions = answer?;
    if args.json {
        println!("{}", serde_json::to_string(&permissions)?);
    } else {
        let status = |allowed| if allowed { "allowed" } else { "not granted" };
        println!("Screen Recording  {}", status(permissions.screen_recording));
        println!("Accessibility     {}", status(permissions.accessibility));
        if !permissions.screen_recording || !permissions.accessibility {
            println!();
            if !allow_prompt {
                println!(
                    "Run `weave screens permissions --request` on this Mac to request access."
                );
            }
            println!(
                "Review access in System Settings → Privacy & Security. Screen Recording lets \
                 you view a window or Virtual Desktop. Accessibility lets you move and control \
                 windows."
            );
        }
    }
    Ok(ExitCode::SUCCESS)
}
