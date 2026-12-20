//! Write progress separately from the command receipt. An observer closing
//! stderr must never abort a pending transfer or cause a duplicate launch.
use std::io::Write as _;

use clap::ValueEnum;
use serde_json::Value;

#[derive(Clone, Copy, ValueEnum)]
pub(super) enum Mode {
    Human,
    Json,
    Quiet,
}

impl Mode {
    pub fn sink(self) -> fn(&Value) {
        match self {
            Self::Quiet => |_| (),
            Self::Json => |v| {
                let _ = writeln!(std::io::stderr().lock(), "{v}");
            },
            Self::Human => |v| {
                let _ = writeln!(std::io::stderr().lock(), "{}", line(v));
            },
        }
    }
}

fn line(value: &Value) -> String {
    let mut text = format!("Weave · {}", value["phase"].as_str().unwrap_or("sync"));
    if value["totalFiles"].is_u64() {
        text.push_str(&format!(
            " · {}/{} files · {}",
            value["completedFiles"], value["totalFiles"], value["completedBytes"]
        ));
        if let Some(total) = value["totalBytes"].as_u64() {
            text.push_str(&format!("/{total}"));
        }
        text.push_str(" bytes");
        if value["resumedBytes"] != 0 || value["resumedFiles"] != 0 {
            text.push_str(&format!(
                " · resumed {} files, {} bytes",
                value["resumedFiles"], value["resumedBytes"]
            ));
        }
        if let Some(speed) = value["bytesPerSecond"].as_u64() {
            text.push_str(&format!(" · {speed} B/s"));
        }
        if let Some(eta) = value["etaSeconds"].as_u64() {
            text.push_str(&format!(" · ~{eta}s remaining"));
        }
    }
    text
}
