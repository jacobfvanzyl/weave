//! The one `weave-screen serve` the Host runs, which lists the windows and runs every capture.
//!
//! macOS ties a ScreenCaptureKit connection to the helper's program file: when any process of
//! that file exits, every other one's streams are interrupted. So the Host never runs a helper
//! process per window, nor a short one to list: one serving helper does it all, started on first
//! need and kept, and only its death (or the Host's) ends it. Each capture and each request has an
//! id the Host gives it; the helper's frames say whose they are.
//!
//! When it dies, every capture it ran ends with the streams told why, the requests waiting fail,
//! and the next need starts another, never before the dead one has been waited for, so an exit
//! never lands beside a new helper's captures.

use std::collections::HashMap;
use std::process::ExitStatus;
use std::sync::Arc;
use std::sync::Mutex;
use std::sync::Weak;
use std::sync::atomic::AtomicU32;
use std::sync::atomic::Ordering;
use std::time::Duration;

use serde_json::Value;
use tokio::io::AsyncReadExt as _;
use tokio::io::AsyncWriteExt as _;
use tokio::io::BufReader;
use tokio::process::Child;
use tokio::process::ChildStdin;
use tokio::process::ChildStdout;
use tokio::sync::mpsc;
use tokio::sync::oneshot;

use super::ScreenHelper;
use super::Screens;
use super::capture::Capture;
use super::capture::Ending;
use crate::storage::lock;

/// The helper's frame kinds: capture mode's, then serving's own.
pub(super) const HELPER_FORMAT: u8 = 0x01;
pub(super) const HELPER_FRAME: u8 = 0x02;
pub(super) const HELPER_EVENT: u8 = 0x03;
const HELPER_END: u8 = 0x04;
const HELPER_REPLY: u8 = 0x05;
/// The capture's or request's id, the kind and the length.
const HEADER: usize = 9;
/// The largest frame the Host takes from the helper.
const MAX_HELPER_FRAME: usize = 64 * 1024 * 1024;
/// How long a helper whose stdout closed has to exit before it's killed.
const EXIT_WAIT: Duration = Duration::from_secs(5);

/// A running `weave-screen serve`. Dropping it closes the helper's stdin, which stops every
/// capture and the helper with them.
pub(crate) struct Serving {
    pub(super) pid: u32,
    /// Lines for the helper's stdin; `None` closes it.
    lines: mpsc::UnboundedSender<Option<String>>,
    pub(super) inner: Arc<Inner>,
}

/// What the helper's reader and its keeper share with the Host's side.
pub(crate) struct Inner {
    state: Mutex<State>,
    /// The next id for a capture or a request: one count for both, from 1.
    next: AtomicU32,
}

#[derive(Default)]
struct State {
    captures: HashMap<u32, Arc<Capture>>,
    requests: HashMap<u32, oneshot::Sender<Vec<u8>>>,
    /// The helper is gone, or going: nothing new is given to it.
    dead: bool,
}

impl Serving {
    /// Starts the helper; `screens` hears when it has died.
    pub(super) fn start(helper: &ScreenHelper, screens: Weak<Screens>) -> std::io::Result<Self> {
        let mut command = helper.command();
        command.arg("serve").stdin(std::process::Stdio::piped());
        let mut child = command.spawn()?;
        let pid = child
            .id()
            .ok_or_else(|| std::io::Error::other("the screen helper exited"))?;
        let (Some(stdin), Some(stdout)) = (child.stdin.take(), child.stdout.take()) else {
            return Err(std::io::Error::other("the helper's pipes weren't made"));
        };
        tracing::info!(pid = child.id(), "started weave-screen");
        let inner = Arc::new(Inner {
            state: Mutex::new(State::default()),
            next: AtomicU32::new(1),
        });
        let (lines, received) = mpsc::unbounded_channel();
        tokio::spawn(write(stdin, received));
        let reading = tokio::spawn(Arc::clone(&inner).read(stdout));
        tokio::spawn(Arc::clone(&inner).keep(child, reading, screens));
        Ok(Self { pid, lines, inner })
    }

    /// Whether it died: a new one is started once it has been waited for.
    pub(super) fn dead(&self) -> bool {
        lock(&self.inner.state).dead
    }

    /// An id for a capture or a request.
    pub(super) fn id(&self) -> u32 {
        self.inner.next.fetch_add(1, Ordering::Relaxed)
    }

    /// `capture`'s frames go to it from now on; false if the helper has died.
    pub(super) fn register(&self, id: u32, capture: Arc<Capture>) -> bool {
        let mut state = lock(&self.inner.state);
        if state.dead {
            return false;
        }
        state.captures.insert(id, capture);
        true
    }

    /// A line for the helper's stdin.
    pub(super) fn send(&self, line: &Value) {
        let _ = self.lines.send(Some(line.to_string()));
    }

    /// Closes the helper's stdin, at which it puts every window back where it was and exits,
    /// and waits for that, up to `limit`. Whether it went in time.
    pub(super) async fn close(&self, limit: Duration) -> bool {
        let _ = self.lines.send(None);
        let gone = async {
            while !self.dead() {
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        };
        tokio::time::timeout(limit, gone).await.is_ok()
    }

    /// Queue the line now, so a concurrent release can never overtake a keep. Waiting for
    /// the reply doesn't borrow the helper and can pass to the task that cleans up a race.
    pub(super) fn request(
        &self,
        mut request: Value,
    ) -> impl Future<Output = Option<Vec<u8>>> + use<> {
        let id = self.id();
        let (reply, replied) = oneshot::channel();
        {
            let mut state = lock(&self.inner.state);
            if !state.dead {
                state.requests.insert(id, reply);
                request["request"] = Value::from(id);
                self.send(&request);
            }
        }
        // Forgotten however the wait ends, given up on too.
        let waiting = Waiting {
            inner: Arc::clone(&self.inner),
            id,
        };
        async move {
            let _waiting = waiting;
            replied.await.ok()
        }
    }
}

/// A request waiting for its reply, forgotten when the wait ends.
struct Waiting {
    inner: Arc<Inner>,
    id: u32,
}

impl Drop for Waiting {
    fn drop(&mut self) {
        lock(&self.inner.state).requests.remove(&self.id);
    }
}

impl Inner {
    /// Forgets capture `id`, which the Host has given up on: what the helper still sends for it
    /// is dropped.
    pub(super) fn forget(&self, id: u32) {
        lock(&self.state).captures.remove(&id);
    }

    /// Reads the helper's frames until its stdout closes, passing each to its capture or request.
    async fn read(self: Arc<Self>, stdout: ChildStdout) {
        let mut stdout = BufReader::with_capacity(256 * 1024, stdout);
        loop {
            let mut header = [0u8; HEADER];
            if stdout.read_exact(&mut header).await.is_err() {
                return;
            }
            let [a, b, c, d, kind, e, f, g, h] = header;
            let id = u32::from_be_bytes([a, b, c, d]);
            let length = u32::from_be_bytes([e, f, g, h]) as usize;
            if length > MAX_HELPER_FRAME {
                tracing::warn!(id, length, "weave-screen sent a frame too large to take");
                return;
            }
            // A FRAME goes to the streams with a kind byte in front, which is read into place.
            let skip = usize::from(kind == HELPER_FRAME);
            let mut payload = vec![0u8; skip + length];
            if stdout.read_exact(&mut payload[skip..]).await.is_err() {
                return;
            }
            if kind == HELPER_REPLY {
                if let Some(reply) = lock(&self.state).requests.remove(&id) {
                    let _ = reply.send(payload);
                }
                continue;
            }
            let capture = if kind == HELPER_END {
                lock(&self.state).captures.remove(&id)
            } else {
                lock(&self.state).captures.get(&id).cloned()
            };
            let Some(capture) = capture else {
                continue;
            };
            match kind {
                HELPER_FORMAT => capture.format(&payload),
                HELPER_FRAME => capture.frame(payload),
                HELPER_EVENT => capture.event(&payload),
                HELPER_END => {
                    let code = serde_json::from_slice::<Value>(&payload)
                        .ok()
                        .and_then(|end| end["code"].as_i64())
                        .and_then(|code| i32::try_from(code).ok())
                        .unwrap_or(1);
                    capture.end(Ending::Exit(code));
                }
                _ => {}
            }
        }
    }

    /// Waits for the helper to end, then ends every capture it ran and lets the Host start
    /// another.
    async fn keep(
        self: Arc<Self>,
        mut child: Child,
        mut reading: tokio::task::JoinHandle<()>,
        screens: Weak<Screens>,
    ) {
        let pid = child.id();
        let status = tokio::select! {
            status = child.wait() => {
                // What it wrote before it went is still read.
                let _ = tokio::time::timeout(EXIT_WAIT, &mut reading).await;
                status
            }
            _ = &mut reading => match tokio::time::timeout(EXIT_WAIT, child.wait()).await {
                Ok(status) => status,
                Err(_) => {
                    tracing::warn!(pid, "weave-screen's stdout closed but it didn't exit; killing it");
                    let _ = child.start_kill();
                    child.wait().await
                }
            },
        };
        let (captures, requests) = {
            let mut state = lock(&self.state);
            state.dead = true;
            (
                std::mem::take(&mut state.captures),
                std::mem::take(&mut state.requests),
            )
        };
        tracing::warn!(
            pid,
            ?status,
            captures = captures.len(),
            "weave-screen stopped"
        );
        drop(requests);
        // It has been waited for, so another may start now, before its streams hear: one that
        // attaches again as soon as it's told finds the next helper.
        if let Some(screens) = screens.upgrade() {
            screens.serving_ended(&self);
        }
        let why = describe(&status);
        for capture in captures.into_values() {
            capture.end(Ending::Died(why.clone()));
        }
    }
}

/// Writes lines to the helper's stdin until it's told to close it, or the [`Serving`] is dropped.
async fn write(mut stdin: ChildStdin, mut lines: mpsc::UnboundedReceiver<Option<String>>) {
    while let Some(Some(mut line)) = lines.recv().await {
        line.push('\n');
        if stdin.write_all(line.as_bytes()).await.is_err() {
            return;
        }
    }
}

fn describe(status: &std::io::Result<ExitStatus>) -> String {
    match status {
        Ok(status) => format!("weave-screen stopped ({status})"),
        Err(error) => format!("weave-screen couldn't be waited for: {error}"),
    }
}
