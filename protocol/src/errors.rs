//! The Host's own error codes. An agent's errors pass through unchanged, ACP's
//! `auth_required` (-32000) among them.

use std::path::Path;

use agent_client_protocol::Error;
use serde::Deserialize;
use serde::Serialize;

use crate::threads::ThreadId;

/// No successful `host/hello`, or authentication failed.
pub const UNAUTHENTICATED: i32 = -32060;
/// No major version both ends speak; `data` is the Host's range.
pub const INCOMPATIBLE_PROTOCOL: i32 = -32061;
/// The agent id doesn't resolve.
pub const UNKNOWN_AGENT: i32 = -32062;
/// The Host doesn't know the thread and wasn't told its agent and directory.
pub const UNKNOWN_THREAD: i32 = -32063;
/// The request needs an open thread.
pub const THREAD_NOT_OPEN: i32 = -32064;
/// A turn already runs in the thread.
pub const TURN_RUNNING: i32 = -32065;
/// The pending request was answered, cancelled or withdrawn already.
pub const ALREADY_RESOLVED: i32 = -32066;
/// The thread belongs to another agent.
pub const WRONG_AGENT: i32 = -32067;
/// The sign-in method needs a terminal on the Host's computer.
pub const REQUIRES_TERMINAL: i32 = -32068;
/// Only local clients may ask this: it administers the Host. Or a service asked what it
/// doesn't need (ADR 0027).
pub const FORBIDDEN: i32 = -32069;
/// The pending request is a client tool call for another client.
pub const NOT_TARGET: i32 = -32070;
/// Remote access couldn't be turned on, as when Tailscale Serve can't reach the Host.
pub const REMOTE_UNAVAILABLE: i32 = -32071;
/// A thread in the worktree runs a turn or waits on a request; `data.threads` says which.
pub const WORKTREE_BUSY: i32 = -32072;
/// The path isn't in a git repository.
pub const NOT_A_REPOSITORY: i32 = -32073;
/// Git refused or failed; the message is what it said.
pub const GIT_FAILED: i32 = -32074;
/// The worktree has staged, unstaged or untracked changes, which removing it would lose.
pub const UNCOMMITTED_CHANGES: i32 = -32075;
/// The request key was used for another request: another method, or other params.
pub const KEY_REUSED: i32 = -32076;
/// The Host is draining before it stops, and starts no new turns.
pub const HOST_STOPPING: i32 = -32077;
/// No terminal has that id.
pub const UNKNOWN_TERMINAL: i32 = -32078;
/// The terminal's holder couldn't be started or reached; the message says why.
pub const TERMINAL_UNAVAILABLE: i32 = -32079;
/// The thread's journal has no turn with that id.
pub const UNKNOWN_TURN: i32 = -32080;
/// The Dispatcher couldn't reach a Host, or the Host refused it; the message says why.
pub const HOST_UNAVAILABLE: i32 = -32081;
/// A turn's end, not a request's: the Host stopped or crashed while the turn ran, so it was cut
/// off. A headless thread's turn is continued once the Host takes it up again (WVE-144).
pub const INTERRUPTED: i32 = -32082;
/// The directory has no Session (WVE-202).
pub const NO_SESSION: i32 = -32083;
/// `sessions/set`'s `ifRevision` isn't the Session's revision any more; `data.revision` is.
pub const REVISION_CONFLICT: i32 = -32084;
/// A thread in the Session runs a turn or waits on a request, or a terminal in it runs a
/// command; `data.threads` and `data.terminals` say which.
pub const SESSION_BUSY: i32 = -32085;
/// The Dispatcher's credentials are locked, or it has no passphrase for them yet (ADR 0036):
/// `credentials/unlock` opens them.
pub const CREDENTIALS_LOCKED: i32 = -32086;
/// The agent's process exited, or closed its connection, before it answered `initialize`,
/// `session/new`, `session/load` or `session/resume`; [`AgentDidNotStart`] is its data.
pub const AGENT_DID_NOT_START: i32 = -32087;
/// The Host's screen helper needs a permission. `data.permission` names
/// `screenRecording` or `accessibility`, so a client can tell the person where to grant it.
pub const SCREEN_PERMISSION: i32 = -32088;
/// The Host has no screens, as off macOS or without `weave-screen` installed beside it, or its
/// screen helper failed; the message says why.
pub const SCREENS_UNAVAILABLE: i32 = -32089;
/// The Host's computer has no window with that id.
pub const UNKNOWN_WINDOW: i32 = -32090;

/// [`AGENT_DID_NOT_START`]'s data: which agent, how its process ended as far as the Host knows,
/// and the last lines it wrote to stderr, oldest first, which usually say why. Never journaled.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct AgentDidNotStart {
    pub agent_id: String,
    /// Such as `exit 127` or `signal 9`; absent when the Host didn't learn it, as when the
    /// process exited cleanly or only closed its output.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status: Option<String>,
    /// At most 20 lines and 4 KB.
    #[serde(default)]
    pub stderr: Vec<String>,
    /// Why the Host couldn't start its process at all, as when its command doesn't exist.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

pub fn unauthenticated(why: impl Into<String>) -> Error {
    Error::new(UNAUTHENTICATED, why)
}

pub fn incompatible_protocol(host: crate::VersionRange) -> Error {
    Error::new(
        INCOMPATIBLE_PROTOCOL,
        format!(
            "this Host speaks protocol versions {} to {}",
            host.min, host.max
        ),
    )
    .data(serde_json::json!({"min": host.min, "max": host.max}))
}

pub fn unknown_agent(agent_id: &str) -> Error {
    Error::new(UNKNOWN_AGENT, format!("no agent {agent_id:?}"))
}

pub fn unknown_thread(thread_id: &str) -> Error {
    Error::new(
        UNKNOWN_THREAD,
        format!("the Host has no record of thread {thread_id}; name its agent and directory"),
    )
}

pub fn thread_not_open(thread_id: &str) -> Error {
    Error::new(
        THREAD_NOT_OPEN,
        format!("thread {thread_id} isn't open; attach to it first"),
    )
}

pub fn turn_running() -> Error {
    Error::new(TURN_RUNNING, "a turn is already running in this thread")
}

pub fn already_resolved() -> Error {
    Error::new(
        ALREADY_RESOLVED,
        "the request no longer waits for an answer",
    )
}

pub fn wrong_agent(thread_id: &str, agent: &str) -> Error {
    Error::new(
        WRONG_AGENT,
        format!("thread {thread_id} runs with {agent}, not this agent"),
    )
}

pub fn requires_terminal() -> Error {
    Error::new(
        REQUIRES_TERMINAL,
        "this sign-in method runs in a terminal on the Host's computer: run `weave agents login` \
         there",
    )
}

pub fn forbidden() -> Error {
    Error::new(
        FORBIDDEN,
        "only a client on the Host's computer may do this",
    )
}

/// A service asked `method`, which starting and following threads doesn't need (ADR 0027).
pub fn not_for_services(method: &str) -> Error {
    Error::new(
        FORBIDDEN,
        format!("a service may only start and follow threads, not ask {method}"),
    )
}

pub fn remote_unavailable(why: impl Into<String>) -> Error {
    Error::new(REMOTE_UNAVAILABLE, why)
}

pub fn not_target() -> Error {
    Error::new(
        NOT_TARGET,
        "this tool call is for the client that sent the turn",
    )
}

/// A thread in the worktree runs a turn or waits on a request, or a terminal in it runs a
/// command; `data` names them.
pub fn worktree_busy(threads: &[ThreadId], terminals: &[String]) -> Error {
    let ids: Vec<String> = threads.iter().map(ToString::to_string).collect();
    let mut busy = Vec::new();
    if !ids.is_empty() {
        busy.push(format!(
            "a thread in this worktree is running a turn or waiting on a request: {}",
            ids.join(", ")
        ));
    }
    if !terminals.is_empty() {
        busy.push(format!(
            "a terminal in this worktree is running a command: {}",
            terminals.join(", ")
        ));
    }
    Error::new(WORKTREE_BUSY, busy.join("; "))
        .data(serde_json::json!({"threads": ids, "terminals": terminals}))
}

pub fn unknown_terminal(id: &str) -> Error {
    Error::new(UNKNOWN_TERMINAL, format!("no terminal {id}"))
}

pub fn terminal_unavailable(why: impl Into<String>) -> Error {
    Error::new(TERMINAL_UNAVAILABLE, why)
}

pub fn host_unavailable(why: impl Into<String>) -> Error {
    Error::new(HOST_UNAVAILABLE, why.into())
}

pub fn unknown_turn(thread_id: &str, turn_id: &str) -> Error {
    Error::new(
        UNKNOWN_TURN,
        format!("thread {thread_id} has no turn {turn_id}"),
    )
}

pub fn not_a_repository(path: &Path) -> Error {
    Error::new(
        NOT_A_REPOSITORY,
        format!("{} isn't in a git repository", path.display()),
    )
}

pub fn git_failed(what: impl Into<String>) -> Error {
    Error::new(GIT_FAILED, what)
}

pub fn uncommitted_changes(path: &Path) -> Error {
    Error::new(
        UNCOMMITTED_CHANGES,
        format!(
            "{} has changes that removing it would lose; remove it with force to discard them",
            path.display()
        ),
    )
}

pub fn key_reused() -> Error {
    Error::new(
        KEY_REUSED,
        "this request key was used for another request; choose a new one",
    )
}

pub fn host_stopping() -> Error {
    Error::new(
        HOST_STOPPING,
        "the Host is stopping once its running turns end, and starts no new ones; prompt again \
         once it's back",
    )
}

/// How a turn the Host stopped or crashed under ends.
pub fn interrupted() -> Error {
    Error::new(INTERRUPTED, "the weave Host stopped while this turn ran")
}

pub fn no_session(directory: &Path) -> Error {
    Error::new(
        NO_SESSION,
        format!("{} has no Session", directory.display()),
    )
}

pub fn revision_conflict(revision: u64) -> Error {
    Error::new(
        REVISION_CONFLICT,
        format!("the Session's layout is at revision {revision} now; merge and set it again"),
    )
    .data(serde_json::json!({"revision": revision}))
}

pub fn session_busy(threads: &[ThreadId], terminals: &[String]) -> Error {
    let ids: Vec<String> = threads.iter().map(ToString::to_string).collect();
    let mut busy = Vec::new();
    if !ids.is_empty() {
        busy.push(format!(
            "a thread in this Session is running a turn or waiting on a request: {}",
            ids.join(", ")
        ));
    }
    if !terminals.is_empty() {
        busy.push(format!(
            "a terminal in this Session is running a command: {}",
            terminals.join(", ")
        ));
    }
    Error::new(SESSION_BUSY, busy.join("; "))
        .data(serde_json::json!({"threads": ids, "terminals": terminals}))
}

pub fn credentials_locked(why: impl Into<String>) -> Error {
    Error::new(CREDENTIALS_LOCKED, why.into())
}

/// The agent went before it started: "claude exited before starting (exit 127): …", with its
/// last line of stderr in the message and the rest in `data`; or "claude couldn't be started:
/// …" when its process never ran.
pub fn agent_did_not_start(why: &AgentDidNotStart) -> Error {
    if let Some(error) = &why.error {
        return Error::new(
            AGENT_DID_NOT_START,
            format!("{} couldn't be started: {error}", why.agent_id),
        )
        .data(serde_json::json!(why));
    }
    let mut message = format!("{} exited before starting", why.agent_id);
    if let Some(status) = &why.status {
        message = format!("{message} ({status})");
    }
    if let Some(last) = why.stderr.iter().rev().find(|line| !line.trim().is_empty()) {
        message.push_str(": ");
        message.push_str(last.trim());
    }
    Error::new(AGENT_DID_NOT_START, message).data(serde_json::json!(why))
}

/// What a person reads for an [`AGENT_DID_NOT_START`] error: its message, then the lines the
/// agent wrote to stderr before the one the message ends with. `None` for any other error.
pub fn describe_agent_did_not_start(error: &Error) -> Option<String> {
    if !is(error, AGENT_DID_NOT_START) {
        return None;
    }
    let why: AgentDidNotStart = error
        .data
        .clone()
        .and_then(|data| serde_json::from_value(data).ok())
        .unwrap_or_default();
    let lines: Vec<&str> = why
        .stderr
        .iter()
        .map(String::as_str)
        .filter(|line| !line.trim().is_empty())
        .collect();
    let earlier = &lines[lines.len().saturating_sub(8)..lines.len().saturating_sub(1)];
    if earlier.is_empty() {
        return Some(error.message.clone());
    }
    Some(format!("{}\n\n{}", error.message, earlier.join("\n")))
}

/// The Mac hasn't granted the Host access to record the screen or move a window.
pub fn screen_permission(permission: &str) -> Error {
    let message = match permission {
        "accessibility" => {
            "To move this window, allow weave in System Settings, Privacy & Security, Accessibility on the Host's Mac."
        }
        _ => {
            "the Host's computer doesn't let weave record its screen: allow weave in System \
              Settings, Privacy & Security, Screen & System Audio Recording"
        }
    };
    Error::new(SCREEN_PERMISSION, message).data(serde_json::json!({"permission": permission}))
}

pub fn screens_unavailable(why: impl Into<String>) -> Error {
    Error::new(SCREENS_UNAVAILABLE, why)
}

pub fn unknown_window(id: u32) -> Error {
    Error::new(
        UNKNOWN_WINDOW,
        format!("the Host's computer has no window {id}"),
    )
}

/// Whether `error` carries `code`.
pub fn is(error: &Error, code: i32) -> bool {
    i32::from(error.code) == code
}

#[cfg(test)]
mod tests {
    use pretty_assertions::assert_eq;

    use super::*;

    #[test]
    fn an_agent_that_did_not_start_reads_as_its_message_then_its_earlier_stderr() {
        let error = agent_did_not_start(&AgentDidNotStart {
            agent_id: "claude".to_owned(),
            status: Some("exit 127".to_owned()),
            stderr: vec![
                "loading".to_owned(),
                String::new(),
                "weave-agent: line 0: exec: npx: not found".to_owned(),
            ],
            error: None,
        });
        assert_eq!(
            describe_agent_did_not_start(&error).as_deref(),
            Some(
                "claude exited before starting (exit 127): weave-agent: line 0: exec: npx: not \
                 found\n\nloading"
            )
        );
        let started = agent_did_not_start(&AgentDidNotStart {
            agent_id: "claude".to_owned(),
            error: Some("No such file or directory (os error 2)".to_owned()),
            ..AgentDidNotStart::default()
        });
        assert_eq!(
            describe_agent_did_not_start(&started).as_deref(),
            Some("claude couldn't be started: No such file or directory (os error 2)")
        );
        assert_eq!(describe_agent_did_not_start(&turn_running()), None);
    }
}
