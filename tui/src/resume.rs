//! The Program Resume Protocol (OSC 7577,
//! <https://www.superlogical.com/rex/docs/build/program-resume>), which Rex speaks (WVE-254): the
//! TUI tells its terminal how to bring it back after the terminal restarts, `weave --resume
//! <thread>` in the thread's directory, and clears that when the person ends it.
//!
//! A terminal that takes reports sets `OSC7577_TOKEN` in its first program's environment. weave
//! takes it out of its own before anything starts (`weave-cli`'s `main`), so nothing it runs, the
//! Host it starts or the agents in it, reports in its place, and keeps it here to prove that a
//! report is its own: each report ends with a `mac`, the SHA-256 of its body, a `:`, and the
//! token, which is never sent.

use std::path::Path;

use base64::Engine;
use base64::engine::general_purpose::STANDARD;
use sha2::Digest;
use sha2::Sha256;

/// The variable the terminal puts the token in.
pub const TOKEN_VARIABLE: &str = "OSC7577_TOKEN";

/// The command that brings the TUI back on `thread`: the name, not a path, so that a resume
/// runs the weave on the `PATH` then, as Rex's trust rule (`resume.trust.weave`) expects.
pub fn command(thread: &str) -> Vec<String> {
    ["weave", "--resume", thread].map(str::to_owned).to_vec()
}

/// The report that `argv`, run in `cwd`, brings back the process `pid`, made at `time` seconds
/// since the epoch; none when an argument can't be reported, as one with a control character.
pub fn report(
    token: &str,
    pid: u32,
    time: u64,
    argv: &[String],
    cwd: Option<&Path>,
) -> Option<String> {
    if argv.is_empty() || argv.iter().any(|arg| arg.chars().any(char::is_control)) {
        return None;
    }
    let argv: Vec<String> = argv.iter().map(|arg| STANDARD.encode(arg)).collect();
    let mut body = format!("pid={pid}:time={time}:argv={}", argv.join(","));
    if let Some(cwd) = cwd {
        let cwd = cwd.to_str()?;
        if !cwd.starts_with('/') || cwd.chars().any(char::is_control) {
            return None;
        }
        body.push_str(&format!(":cwd={}", STANDARD.encode(cwd)));
    }
    Some(sequence(token, &body))
}

/// The report that the process `pid` should no longer be brought back.
pub fn clear(token: &str, pid: u32, time: u64) -> String {
    sequence(token, &format!("pid={pid}:time={time}:clear=1"))
}

fn sequence(token: &str, body: &str) -> String {
    let mut hash = Sha256::new();
    hash.update(body.as_bytes());
    hash.update(b":");
    hash.update(token.as_bytes());
    let mac: String = hash
        .finalize()
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect();
    format!("\x1b]7577;{body}:mac={mac}\x1b\\")
}

#[cfg(test)]
mod tests {
    use pretty_assertions::assert_eq;

    use super::*;

    /// The specification's examples, with its token and their hashes.
    const TOKEN: &str = "dummy-token-replace-me";

    fn args(args: &[&str]) -> Vec<String> {
        args.iter().map(|arg| (*arg).to_owned()).collect()
    }

    #[test]
    fn reports_match_the_specifications_examples() {
        let nvim = args(&[
            "nvim",
            "-S",
            "/home/user/.local/state/nvim/sessions/8f2c1d.vim",
        ]);
        assert_eq!(
            report(TOKEN, 74877, 1_795_543_200, &nvim, None).as_deref(),
            Some(
                "\x1b]7577;pid=74877:time=1795543200:argv=bnZpbQ==,LVM=,\
                 L2hvbWUvdXNlci8ubG9jYWwvc3RhdGUvbnZpbS9zZXNzaW9ucy84ZjJjMWQudmlt:\
                 mac=9dbb99bfb856749a87563839d7ce9062818d78cf25909db93f309e0cd3b1909b\x1b\\"
            )
        );
        assert_eq!(
            report(
                TOKEN,
                74877,
                1_795_543_200,
                &args(&["lazygit"]),
                Some(Path::new("/home/user/src/project"))
            )
            .as_deref(),
            Some(
                "\x1b]7577;pid=74877:time=1795543200:argv=bGF6eWdpdA==:\
                 cwd=L2hvbWUvdXNlci9zcmMvcHJvamVjdA==:\
                 mac=35cb909805c380336efd3689a125acc774a9dec8422a1d21492ebec06ca758e1\x1b\\"
            )
        );
        assert_eq!(
            clear(TOKEN, 74877, 1_795_543_200),
            "\x1b]7577;pid=74877:time=1795543200:clear=1:\
             mac=c30603369f98fef581a4098be889175b0c74f0641e49f8b25f4326cb38f97c93\x1b\\"
        );
    }

    #[test]
    fn what_cant_be_reported_isnt() {
        assert_eq!(report(TOKEN, 1, 1, &[], None), None);
        assert_eq!(report(TOKEN, 1, 1, &args(&["weave", "a\nb"]), None), None);
        assert_eq!(
            report(TOKEN, 1, 1, &args(&["weave"]), Some(Path::new("relative"))),
            None
        );
        assert_eq!(command("t-1"), args(&["weave", "--resume", "t-1"]));
    }
}
