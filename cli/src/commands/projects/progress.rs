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

// The JSON stream always carries exact byte counts. Scale the terminal
// display independently for a small edit in a large checkout.
fn size(bytes: u64) -> String {
    for (unit, scale) in [("GiB", 1 << 30), ("MiB", 1 << 20), ("KiB", 1 << 10)] {
        if bytes >= scale {
            return format!("{:.1} {unit}", bytes as f64 / scale as f64);
        }
    }
    format!("{bytes} B")
}

fn line(value: &Value) -> String {
    let mut text = format!("Weave · {}", value["phase"].as_str().unwrap_or("sync"));
    if let Some(total_files) = value["totalFiles"].as_u64() {
        text.push_str(&format!(
            " · {}/{total_files} files · {}",
            value["completedFiles"],
            size(value["completedBytes"].as_u64().unwrap_or_default())
        ));
        if let Some(total) = value["totalBytes"].as_u64() {
            text.push_str(&format!(" of {}", size(total)));
        }
        let resumed_bytes = value["resumedBytes"].as_u64().unwrap_or_default();
        let resumed_files = value["resumedFiles"].as_u64().unwrap_or_default();
        if resumed_bytes > 0 || resumed_files > 0 {
            text.push_str(&format!(
                " · resumed {resumed_files} files, {}",
                size(resumed_bytes)
            ));
        }
        if let Some(speed) = value["bytesPerSecond"].as_u64() {
            text.push_str(&format!(" · {}/s", size(speed)));
        }
        if let Some(eta) = value["etaSeconds"].as_u64().filter(|s| *s > 0) {
            text.push_str(&format!(" · ~{eta}s left in this phase"));
        }
    }
    text
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::line;

    #[test]
    fn progress_distinguishes_resumed_work_and_phase_estimates() {
        let upload = json!({
            "phase":"upload","completedFiles":6155,"totalFiles":10957,
            "completedBytes":81583784,"totalBytes":137698154,
            "resumedFiles":1024,"resumedBytes":4194304,
            "bytesPerSecond":2621440,"etaSeconds":22
        });
        assert_eq!(
            line(&upload),
            "Weave · upload · 6155/10957 files · 77.8 MiB of 131.3 MiB · resumed 1024 files, 4.0 MiB · 2.5 MiB/s · ~22s left in this phase"
        );
        let copy = json!({
            "phase":"install","completedFiles":2,"totalFiles":2,
            "completedBytes":14,"totalBytes":null,"etaSeconds":0
        });
        assert_eq!(line(&copy), "Weave · install · 2/2 files · 14 B");
        assert_eq!(line(&json!({"phase":"launch"})), "Weave · launch");
    }
}
