//! Why an agent went before it started (WVE-245): the last lines it wrote to stderr, kept as it
//! writes them, and the exit status the SDK reports when its process ends.

use std::collections::VecDeque;
use std::sync::Arc;
use std::sync::Mutex;

use agent_client_protocol::Error;

/// How many of an agent's last stderr lines are kept, and how many bytes at most.
pub const STDERR_LINES: usize = 20;
pub const STDERR_BYTES: usize = 4096;

/// How an agent's process ended, as far as the client learned it.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct AgentExit {
    /// Such as `exit 127` or `signal 9`. `None` when the process exited cleanly, only closed its
    /// output, or ended in a way the SDK didn't report.
    pub status: Option<String>,
    /// Its last lines of stderr, oldest first: at most [`STDERR_LINES`] and [`STDERR_BYTES`].
    pub stderr: Vec<String>,
}

impl AgentExit {
    /// Include the same bounded diagnostics when a caller prints a spawn error directly.
    pub(crate) fn details(&self) -> String {
        let mut details = String::new();
        if let Some(status) = &self.status {
            details = format!(" ({status})");
        }
        for line in &self.stderr {
            details.push('\n');
            details.push_str(line);
        }
        details
    }
}

/// The last lines an agent wrote to stderr, shared between the SDK's stderr callback and the
/// connection.
#[derive(Clone, Debug, Default)]
pub(crate) struct StderrTail(Arc<Mutex<Tail>>);

#[derive(Debug, Default)]
struct Tail {
    lines: VecDeque<String>,
    bytes: usize,
}

impl StderrTail {
    pub(crate) fn push(&self, line: &str) {
        let line = truncate(line, STDERR_BYTES);
        let mut tail = self
            .0
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        tail.bytes += line.len();
        tail.lines.push_back(line.to_owned());
        while tail.lines.len() > STDERR_LINES || tail.bytes > STDERR_BYTES {
            let Some(dropped) = tail.lines.pop_front() else {
                break;
            };
            tail.bytes -= dropped.len();
        }
    }

    pub(crate) fn exit(&self, error: Option<&Error>) -> AgentExit {
        AgentExit {
            status: error.and_then(status_of),
            stderr: self.lines(),
        }
    }

    fn lines(&self) -> Vec<String> {
        let tail = self
            .0
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        tail.lines.iter().cloned().collect()
    }
}

/// At most `max` bytes of `line`, cut at a character boundary.
fn truncate(line: &str, max: usize) -> &str {
    if line.len() <= max {
        return line;
    }
    let mut end = max;
    while !line.is_char_boundary(end) {
        end -= 1;
    }
    &line[..end]
}

/// The exit status in the error the SDK ends a connection with when the agent's process exits
/// unsuccessfully: its data is `Process exited with <status>` and, after `: `, its stderr.
/// `exit status: 127` becomes `exit 127`, and `signal: 9 (SIGKILL)` becomes `signal 9`.
fn status_of(error: &Error) -> Option<String> {
    let data = error.data.as_ref()?.as_str()?;
    let status = data.strip_prefix("Process exited with ")?;
    let number = |rest: &str| -> Option<String> {
        let digits: String = rest.chars().take_while(char::is_ascii_digit).collect();
        (!digits.is_empty()).then_some(digits)
    };
    if let Some(rest) = status.strip_prefix("exit status: ") {
        return number(rest).map(|code| format!("exit {code}"));
    }
    if let Some(rest) = status.strip_prefix("signal: ") {
        return number(rest).map(|signal| format!("signal {signal}"));
    }
    None
}

#[cfg(test)]
mod tests {
    use pretty_assertions::assert_eq;

    use super::*;

    #[test]
    fn the_tail_keeps_the_last_lines_within_its_bounds() {
        let tail = StderrTail::default();
        for n in 0..(STDERR_LINES + 5) {
            tail.push(&format!("line {n}"));
        }
        let lines = tail.lines();
        assert_eq!(lines.len(), STDERR_LINES);
        assert_eq!(lines.first().map(String::as_str), Some("line 5"));
        assert_eq!(
            lines.last().map(String::as_str),
            Some(format!("line {}", STDERR_LINES + 4).as_str())
        );

        let tail = StderrTail::default();
        tail.push("first");
        tail.push(&"é".repeat(STDERR_BYTES));
        let lines = tail.lines();
        assert_eq!(lines.len(), 1, "the long line pushed the first out");
        assert!(lines[0].len() <= STDERR_BYTES);
    }

    #[test]
    fn the_status_comes_from_the_sdks_exit_error() {
        let exited = |data: &str| Error::internal_error().data(data.to_owned());
        assert_eq!(
            status_of(&exited(
                "Process exited with exit status: 127: weave-agent: line 0: exec: npx: not found"
            )),
            Some("exit 127".to_owned())
        );
        assert_eq!(
            status_of(&exited("Process exited with signal: 9 (SIGKILL)")),
            Some("signal 9".to_owned())
        );
        assert_eq!(status_of(&exited("something else")), None);
        assert_eq!(status_of(&Error::internal_error()), None);
    }
}
