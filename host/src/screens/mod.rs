//! A window or the Host's dedicated Virtual Desktop (WVE-236, WVE-276, ADR 0040). The Mac's
//! `weave-screen` helper streams encoded frames and offers shared surfaces to local viewers.
//! Tests select a synthetic helper explicitly and need no access to a real display.
//! One helper process serves them all ([`serving`]): `weave-screen serve`, started on first need
//! and kept. macOS interrupts every ScreenCaptureKit stream of a program's file when any process
//! of that file exits, so a helper per window, or a short one to list, would cut the others'
//! pictures. `screens/list` asks it for the windows. A window's streams share one capture in it
//! ([`capture`]), started when the first attaches and stopped when the last leaves, so nothing
//! captures while nothing shows it. A client's stream of a window is a WebSocket of its own
//! ([`stream`]).
//!
//! The helper's contract, which the Swift helper in `screen/` keeps (its `AGENTS.md`, "Serving"):
//!
//! - `serve` runs until its stdin closes, then stops every capture (putting back any window it
//!   moved) and exits 0. Diagnostics on stderr only.
//! - Stdout is frames of a big-endian u32 id, a kind byte, a big-endian u32 length and a payload.
//!   For a capture's id: `0x01` FORMAT (JSON `{codec, width, height, description}`), `0x02` FRAME
//!   (flags, a big-endian u64 timestamp in microseconds, the access unit), `0x03` EVENT (JSON
//!   `{"type": "window" | "closed" | "error" | "display" | "desktop" | "applications" |
//!   "applicationOpened" | "surfaces" | "input" | "keyboard", …}`) and `0x04`
//!   END (JSON `{code}`: 0 done, 1 failed, 2 a start that didn't parse, 3 Screen Recording not
//!   granted, 4 no such window), after which nothing comes for that id. For a request's id: `0x05`
//!   REPLY, JSON.
//! - Stdin is JSON lines. `{"type": "list", request}` is answered with `{"windows": [Window]}`,
//!   the protocol's [`Window`] with sizes in points, or `{code, error}`. A `permissions` request
//!   takes `allowPrompt` and reports `screenRecording`, `accessibility` and optionally `appWindows`.
//!   Only an explicit request from the local socket CLI can enable prompting.
//! - With `appWindows: true`, `keepWindow` and `releaseWindow` take `request, window, pid, binding`
//!   and answer `{ok:true}` or `{code,error}`. The same public binding accompanies a retained
//!   window in `list` and in `start`, which requires `virtualDisplay`. See [`app_windows`].
//! - `{"type": "start", capture, window, pid?, binding?,
//!   width, height, codec, surfaces, encode, virtualDisplay, scale}` starts a
//!   capture; then, each with `capture`: `{"type": "keyframe"}`, `{"type": "resize", width,
//!   height[, scale]}`, `{"type": "encode", "on"}`, `{"type": "stop"}` and input.
//! - `surfaces` checks in a Mach service for the weave app on this computer to take each
//!   frame's surface from, and says which in a `surfaces` EVENT (`{service}`, or `{error}`) before
//!   its first FORMAT; `"encode": false` starts without encoding, until `encode` turns it on.
//! - `virtualDisplay` (both sides given) moves an ordinary window onto a display of its own sized for
//!   the box, at `scale` (1 to 4), and puts it back when the capture stops, which takes it up to
//!   about a second. Its `display` EVENT, `{"virtual": true, id, width, height, scale,
//!   windowWidth, windowHeight, fitted}` or `{"virtual": false, reason}`, says where the window
//!   is, at the start and after each resize. Only an ordinary window may continue in place.
//!   A kept window uses its existing display and parks there when capture stops. Missing or
//!   changing display identity fails the view.
//! - Window 0 requires a dedicated virtual display. Its nonzero identity must stay fixed. Never
//!   fall back to capturing another display. Each viewer can ask to `bring` a window by id
//!   and pid, `returnWindow` by the same pair, `tile`, `cascade` or `restore` the managed
//!   windows. A `desktop` EVENT updates their ids and optional `canOpenApps` for the
//!   current resize `generation`. Replay this state without transient command errors.
//! - A ready desktop can list `applications` and `openApplication` by an offered id.
//!   The Host adds the stream's `viewer` id to both commands. Route `applications`
//!   and `applicationOpened` EVENTs only to that viewer. `forgetApplications` cancels
//!   the viewer's pending request and discards its choices in the helper.
//! - Input ([`input`]): lines `{"type": "pointer", action, x, y, button, clicks?, modifiers}`,
//!   `{"type": "scroll", x, y, dx, dy, phase?, modifiers}`, `{"type": "key", action, code,
//!   repeat, modifiers}`, `{"type": "text", text}` and `{"type": "focus", focused}`, with
//!   positions and distances as fractions of the picture, posted to the window's app without
//!   moving the person's pointer. An `input` EVENT, `{available, reason?}`, says at the start and
//!   on a change whether input reaches the window. The stream must focus explicitly. Blur the
//!   helper on loss of availability, a transfer to another stream or the viewer disconnecting.

mod app_windows;
pub(crate) mod capture;
pub(crate) mod input;
pub(crate) mod serving;
pub(crate) mod stream;

use std::collections::HashMap;
use std::collections::HashSet;
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::Arc;
use std::sync::Mutex;
use std::sync::Weak;
use std::time::Duration;

use agent_client_protocol::Error;
use serde::Deserialize;
use serde_json::json;
use weave_host_protocol::Timestamp;
use weave_host_protocol::errors;
use weave_host_protocol::screens::AttachScreenRequest;
use weave_host_protocol::screens::ScreenPermissionsResponse;
use weave_host_protocol::screens::Window;
use weave_host_protocol::screens::stream::Codec;
use weave_host_protocol::screens::stream::TICKET_LIFETIME_MS;

pub(crate) use self::app_windows::Choices;
pub(crate) use self::app_windows::PendingKeep;
use self::capture::Capture;
use self::capture::First;
use self::capture::Fit;
use self::capture::Outbox;
use self::serving::Inner;
use self::serving::Serving;
use crate::sessions::Sessions;
use crate::storage::lock;
use crate::tickets::Tickets;

/// How long a stopping Host waits for the helper to put its windows back.
const SHUTDOWN_WAIT: Duration = Duration::from_secs(5);

/// The variable that names the screen helper in place of the one beside the Host, as for trying
/// a helper built elsewhere.
pub const HELPER_VARIABLE: &str = "WEAVE_SCREEN_HELPER";

/// The helper's status for a capture or a list when the computer hasn't granted it Screen
/// Recording.
const EXIT_PERMISSION: i32 = 3;
/// Its status for a capture when the window it was to capture isn't there.
const EXIT_NO_WINDOW: i32 = 4;
/// How long `list` may take: longer than the helper waits for ScreenCaptureKit's answer, so its
/// own error comes first.
const LIST_TIMEOUT: Duration = Duration::from_secs(15);
/// A helper from the window-only prototype ignores permission checks and may prompt on
/// listing or capture. Never try those commands to find out which helper is installed.
const PREFLIGHT_TIMEOUT: Duration = Duration::from_secs(2);
const UPGRADE_HELPER: &str = "The screen helper didn't report its permissions. Update weave-screen \
    beside weave on the Host's Mac, then restart the Host.";

/// The screen helper the Host runs.
#[derive(Clone, Debug)]
pub struct ScreenHelper {
    binary: PathBuf,
    /// Variables it runs with, beside the Host's own, as a test's fake helper takes its
    /// directory.
    env: Vec<(String, String)>,
}

impl ScreenHelper {
    pub fn new(binary: PathBuf) -> Self {
        Self {
            binary,
            env: Vec::new(),
        }
    }

    /// The helper, run with `name` set to `value`.
    pub fn with_env(mut self, name: impl Into<String>, value: impl Into<String>) -> Self {
        self.env.push((name.into(), value.into()));
        self
    }

    /// An explicit helper override wins. Outside macOS only the test helper, with its
    /// fixture directory, can be enabled. A bad override never starts a real capture.
    pub fn find() -> Option<Self> {
        if let Some(named) = std::env::var_os(HELPER_VARIABLE).filter(|named| !named.is_empty()) {
            let binary = PathBuf::from(named);
            let fake = binary.is_absolute()
                && binary
                    .file_name()
                    .is_some_and(|name| name == "weave-fake-screen")
                && std::env::var_os("WEAVE_FAKE_SCREEN_DIR")
                    .is_some_and(|dir| PathBuf::from(dir).is_dir());
            return ((cfg!(target_os = "macos") || fake) && binary.is_file())
                .then(|| Self::new(binary));
        }
        if !cfg!(target_os = "macos") {
            return None;
        }
        let exe = std::env::current_exe().ok()?.canonicalize().ok()?;
        let binary = exe.parent()?.join("weave-screen");
        binary.is_file().then(|| Self::new(binary))
    }

    fn command(&self) -> tokio::process::Command {
        let mut command = tokio::process::Command::new(&self.binary);
        command
            .envs(self.env.iter().map(|(name, value)| (name, value)))
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            // The helper owns private Mach service names and window data. Only its typed
            // frames belong in the Host. Never record its diagnostics.
            .stderr(Stdio::null())
            .kill_on_drop(true);
        command
    }
}

/// The Host's screens: its helper, the tickets for their streams, and the captures running.
pub(crate) struct Screens {
    helper: ScreenHelper,
    /// Keep one helper for the lifetime of its assignments and streams. A helper
    /// exit interrupts every other stream of the same executable on the Mac.
    serving: Mutex<Server>,
    pub(crate) tickets: Tickets<ScreenTicket>,
    /// Sessions first, then the windows, then any one capture and its helper.
    windows: Mutex<Windows>,
}

#[derive(Default)]
struct Server {
    process: Option<Arc<Serving>>,
    stopping: bool,
}

#[derive(Default)]
struct Windows {
    captures: HashMap<u32, Arc<Capture>>,
    apps: HashMap<u32, app_windows::Registration>,
    /// Invalidate even an ordinary ticket already being opened across a keep and release.
    tickets: HashMap<u32, Weak<()>>,
}

pub(crate) struct ScreenTicket {
    window: Window,
    helper: Weak<Serving>,
    validity: Arc<()>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Permissions {
    #[serde(flatten)]
    status: ScreenPermissionsResponse,
    #[serde(default)]
    app_windows: bool,
}

/// Only a capture returning windows to their displays can be joined by retrying.
enum JoinError {
    Stopping,
    Failed(String),
}

/// A stream joined to its window's capture.
pub(crate) struct Joined {
    pub(crate) capture: Arc<Capture>,
    pub(crate) outbox: Arc<Outbox>,
    /// The window as the capture last described it.
    pub(crate) window: Window,
}

/// The helper's listing, or why there's none.
#[derive(Deserialize)]
struct Listing {
    windows: Option<Vec<Listed>>,
    code: Option<i32>,
    error: Option<String>,
}

/// A window as the helper lists it, sizes in points that may be fractions.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Listed {
    id: u32,
    binding: Option<String>,
    #[serde(default)]
    title: String,
    #[serde(default)]
    app: String,
    #[serde(default)]
    bundle_id: Option<String>,
    #[serde(default)]
    pid: i32,
    #[serde(default)]
    width: f64,
    #[serde(default)]
    height: f64,
    #[serde(default = "one")]
    scale: f64,
    #[serde(default)]
    on_screen: bool,
}

fn one() -> f64 {
    1.0
}

impl From<Listed> for Window {
    fn from(listed: Listed) -> Self {
        Self {
            id: listed.id,
            binding: listed.binding,
            keep_blocked_by: None,
            title: listed.title,
            app: listed.app,
            bundle_id: listed.bundle_id,
            pid: listed.pid,
            width: points(listed.width),
            height: points(listed.height),
            scale: listed.scale,
            on_screen: listed.on_screen,
        }
    }
}

/// A size in points as a whole number.
pub(crate) fn points(size: f64) -> u32 {
    if size.is_finite() && size > 0.0 {
        // In range, so the cast keeps the value.
        size.round().min(f64::from(u32::MAX)) as u32
    } else {
        0
    }
}

impl Screens {
    pub(crate) fn new(helper: ScreenHelper) -> Arc<Self> {
        Arc::new(Self {
            helper,
            serving: Mutex::new(Server::default()),
            tickets: Tickets::new(TICKET_LIFETIME_MS),
            windows: Mutex::new(Windows::default()),
        })
    }

    /// The serving helper, started if none runs; why not, if it can't be.
    fn serving(self: &Arc<Self>) -> Result<Arc<Serving>, String> {
        let mut slot = lock(&self.serving);
        if slot.stopping {
            return Err("The Host is shutting down.".to_owned());
        }
        if let Some(serving) = slot.process.as_ref() {
            if serving.dead() {
                // Its captures are being ended; another starts once it has been waited for.
                return Err("weave-screen stopped; try again in a moment".to_owned());
            }
            return Ok(Arc::clone(serving));
        }
        let serving = Arc::new(
            Serving::start(&self.helper, Arc::downgrade(self))
                .map_err(|error| format!("weave-screen couldn't be started: {error}"))?,
        );
        slot.process = Some(Arc::clone(&serving));
        Ok(serving)
    }

    /// Lets the helper finish before the Host stops: it puts back every window it moved onto a
    /// display of its own and takes those displays away, which a helper that is killed leaves
    /// to macOS and to the next one's repair.
    pub(crate) async fn shutdown(&self) {
        let serving = {
            let mut slot = lock(&self.serving);
            slot.stopping = true;
            slot.process.clone()
        };
        if let Some(serving) = serving
            && !serving.dead()
            && !serving.close(SHUTDOWN_WAIT).await
        {
            tracing::warn!("weave-screen didn't finish before the Host stopped");
        }
    }

    /// The serving helper died and has been waited for: the next need starts another.
    fn serving_ended(&self, inner: &Arc<Inner>) {
        let mut slot = lock(&self.serving);
        if slot
            .process
            .as_ref()
            .is_some_and(|serving| Arc::ptr_eq(&serving.inner, inner))
        {
            // Detach the dead helper's captures before a new process can serve
            // even the same pid and window number. Their streams still hear END.
            *lock(&self.windows) = Windows::default();
            slot.process = None;
        }
    }

    /// The windows on the Host's computer, front to back, as the helper lists them.
    pub(crate) async fn list(
        self: &Arc<Self>,
        choices: &Mutex<Choices>,
    ) -> Result<Vec<Window>, Error> {
        let serving = self.preflight(false).await?;
        self.settle_returns().await;
        let mut windows = self.listed(&serving).await?;
        {
            let current = lock(&self.windows);
            // A slow return, or one that began during the list, is neither a
            // live destination nor a window the person can choose yet.
            windows.retain(|window| {
                current
                    .apps
                    .get(&window.id)
                    .is_none_or(|entry| entry.returning().is_none())
            });
            for window in &mut windows {
                if window.binding.is_none() {
                    window.keep_blocked_by = current.keep_blocker(window.id);
                }
            }
        }
        *lock(choices) = Choices::new(&serving, &windows);
        Ok(windows)
    }

    /// Only ask the exact process that passed the non-prompting check.
    async fn windows(serving: &Serving) -> Result<Vec<Window>, Error> {
        let reply = match tokio::time::timeout(
            LIST_TIMEOUT,
            serving.request(json!({"type": "list"})),
        )
        .await
        {
            Ok(Some(reply)) => reply,
            Ok(None) => {
                return Err(errors::screens_unavailable(
                    "weave-screen stopped while listing the windows",
                ));
            }
            Err(_) => {
                return Err(errors::screens_unavailable(
                    "weave-screen didn't list the windows in time",
                ));
            }
        };
        let listing: Listing = serde_json::from_slice(&reply).map_err(|error| {
            errors::screens_unavailable(format!("weave-screen's listing doesn't parse: {error}"))
        })?;
        match listing.code {
            None => {
                // A malformed response can't be read as an empty list and release
                // every parked window, or offer two owners of the same window.
                let invalid =
                    || errors::screens_unavailable("weave-screen returned an invalid window list.");
                let windows = listing.windows.ok_or_else(invalid)?;
                let mut ids = HashSet::new();
                if windows.iter().any(|w| {
                    w.id == 0
                        || !ids.insert(w.id)
                        || w.binding.as_deref().is_some_and(|binding| {
                            w.pid <= 0 || !app_windows::valid_binding(binding)
                        })
                }) {
                    return Err(invalid());
                }
                Ok(windows.into_iter().map(Window::from).collect())
            }
            Some(EXIT_PERMISSION) => Err(errors::screen_permission("screenRecording")),
            Some(code) => Err(errors::screens_unavailable(format!(
                "weave-screen couldn't list the windows ({code}): {}",
                listing.error.unwrap_or_default()
            ))),
        }
    }

    /// Only the dedicated permissions RPC can ask the helper to show a system prompt.
    pub(crate) async fn permissions(
        self: &Arc<Self>,
        allow_prompt: bool,
    ) -> Result<ScreenPermissionsResponse, Error> {
        let serving = self.serving().map_err(errors::screens_unavailable)?;
        let status = Self::read_permissions(&serving, false).await?;
        if allow_prompt {
            Ok(Self::read_permissions(&serving, true).await?.status)
        } else {
            Ok(status.status)
        }
    }

    /// Check the installed helper before listing, issuing a ticket or using one. A ticket
    /// may outlive either the helper process or its permission to record the screen.
    async fn preflight(self: &Arc<Self>, app: bool) -> Result<Arc<Serving>, Error> {
        let serving = self.serving().map_err(errors::screens_unavailable)?;
        Self::check_permissions(&serving, app).await?;
        Ok(serving)
    }

    async fn check_permissions(serving: &Serving, app: bool) -> Result<(), Error> {
        let permissions = Self::read_permissions(serving, false).await?;
        if !permissions.status.screen_recording {
            return Err(errors::screen_permission("screenRecording"));
        }
        if app && !permissions.app_windows {
            return Err(errors::screens_unavailable(
                "Update weave-screen on the Host's Mac and restart the Host to keep App windows.",
            ));
        }
        if app && !permissions.status.accessibility {
            return Err(errors::screen_permission("accessibility"));
        }
        Ok(())
    }

    async fn read_permissions(serving: &Serving, allow_prompt: bool) -> Result<Permissions, Error> {
        let timeout = if allow_prompt {
            LIST_TIMEOUT
        } else {
            PREFLIGHT_TIMEOUT
        };
        let request = json!({"type": "permissions", "allowPrompt": allow_prompt});
        let response = tokio::time::timeout(timeout, serving.request(request))
            .await
            .ok()
            .flatten()
            .ok_or_else(|| errors::screens_unavailable(UPGRADE_HELPER))?;
        serde_json::from_slice(&response).map_err(|_| errors::screens_unavailable(UPGRADE_HELPER))
    }

    /// A ticket for one window, or the desktop. An App window always needs a current
    /// helper listing, even when another viewer already has a capture.
    pub(crate) async fn ticket(
        self: &Arc<Self>,
        sessions: &Sessions,
        request: AttachScreenRequest,
        device: Option<String>,
    ) -> Result<(String, Timestamp), Error> {
        let AttachScreenRequest {
            window: id,
            pid,
            binding,
        } = request;
        if binding
            .as_deref()
            .is_some_and(|name| id == 0 || !app_windows::valid_binding(name))
        {
            return Err(Error::invalid_params().data("Use the binding of a kept App window."));
        }
        let serving = self.preflight(binding.is_some()).await?;
        let window = if id == 0 {
            if pid.is_some_and(|pid| pid != 0) {
                return Err(Error::invalid_params().data("A Virtual Desktop has no window owner"));
            }
            Window {
                id: 0,
                app: "Weave".to_owned(),
                title: "Virtual Desktop".to_owned(),
                bundle_id: None,
                pid: 0,
                binding: None,
                keep_blocked_by: None,
                width: 0,
                height: 0,
                scale: 1.0,
                on_screen: false,
            }
        } else {
            let pid = pid.filter(|pid| *pid > 0).ok_or_else(|| {
                Error::invalid_params().data("Use the window owner from screens/list")
            })?;
            let running = lock(&self.windows)
                .captures
                .get(&id)
                .and_then(|capture| capture.window());
            let window = match running {
                Some(window) if binding.is_none() && window.binding.is_none() => window,
                _ => self
                    .listed(&serving)
                    .await?
                    .into_iter()
                    .find(|window| window.id == id)
                    .ok_or_else(|| errors::unknown_window(id))?,
            };
            if window.pid != pid || window.binding != binding {
                return Err(errors::unknown_window(id));
            }
            window
        };
        self.authorized(sessions, &serving, &window, |windows| {
            windows
                .tickets
                .retain(|_, validity| validity.strong_count() > 0);
            let validity = windows
                .tickets
                .get(&id)
                .and_then(Weak::upgrade)
                .unwrap_or_else(|| Arc::new(()));
            windows.tickets.insert(id, Arc::downgrade(&validity));
            self.tickets.give(
                ScreenTicket {
                    window: window.clone(),
                    helper: Arc::downgrade(&serving),
                    validity,
                },
                device,
            )
        })
    }

    /// A stream may have spent its ticket before a layout edit or a helper restart.
    /// Check again at the point of joining or starting the capture.
    async fn join(
        self: &Arc<Self>,
        sessions: &Sessions,
        ticket: &ScreenTicket,
        codecs: &[Codec],
        own_display: bool,
        first: First,
    ) -> Result<Joined, JoinError> {
        let window = &ticket.window;
        if (window.id == 0 || window.binding.is_some()) && !own_display {
            return Err(JoinError::Failed(
                if window.id == 0 {
                    "A Virtual Desktop requires its own display"
                } else {
                    "An App window requires its own display"
                }
                .to_owned(),
            ));
        }
        let stale = || {
            JoinError::Failed(
                "The original window is no longer available. Choose it again.".to_owned(),
            )
        };
        let serving = ticket
            .helper
            .upgrade()
            .filter(|helper| !helper.dead())
            .ok_or_else(stale)?;
        let failure = |error: Error| JoinError::Failed(error.message);
        Self::check_permissions(&serving, window.binding.is_some())
            .await
            .map_err(failure)?;
        if window.binding.is_some()
            && !self
                .listed(&serving)
                .await
                .map_err(failure)?
                .iter()
                .any(|listed| {
                    listed.id == window.id
                        && listed.pid == window.pid
                        && listed.binding == window.binding
                })
        {
            return Err(stale());
        }
        self.authorized(sessions, &serving, window, |windows| {
            if !windows
                .tickets
                .get(&window.id)
                .is_some_and(|current| current.ptr_eq(&Arc::downgrade(&ticket.validity)))
            {
                return Err(stale());
            }
            if let Some(capture) = windows.captures.get(&window.id) {
                if capture.window().is_some_and(|running| {
                    running.pid != window.pid || running.binding != window.binding
                }) {
                    return Err(stale());
                }
                if let Some(joined) =
                    capture.join(first.stream, first.fit, codecs, first.surfaces, own_display)?
                {
                    return Ok(joined);
                }
            }
            let joined = Capture::start(
                Arc::downgrade(self),
                &serving,
                window,
                choose(codecs),
                own_display,
                first,
            )
            .map_err(JoinError::Failed)?;
            windows
                .captures
                .insert(window.id, Arc::clone(&joined.capture));
            Ok(joined)
        })
        .map_err(failure)?
    }

    /// What `window`'s running capture encodes for, if one runs.
    pub(crate) fn running_fit(&self, window: u32) -> Option<Fit> {
        lock(&self.windows)
            .captures
            .get(&window)
            .map(|capture| capture.current_fit())
    }

    /// Stream `stream` left `capture`; the last to leave stops it.
    pub(crate) fn leave(&self, capture: &Arc<Capture>, stream: u64) {
        let mut windows = lock(&self.windows);
        if capture.leave(stream) {
            // Reserve a closing desktop or App view until its helper reports END.
            if !capture.reserved_display()
                && windows
                    .captures
                    .get(&capture.window_id)
                    .is_some_and(|running| Arc::ptr_eq(running, capture))
            {
                windows.captures.remove(&capture.window_id);
            }
            capture.stop();
        }
    }

    /// `capture` ended: a later stream of its window starts another.
    fn ended(self: &Arc<Self>, capture: &Arc<Capture>, closed: bool) {
        let mut windows = lock(&self.windows);
        if windows
            .captures
            .get(&capture.window_id)
            .is_some_and(|running| Arc::ptr_eq(running, capture))
        {
            windows.captures.remove(&capture.window_id);
            if closed {
                self.window_closed(&mut windows, capture.window_id);
            }
        }
    }

    /// A client's connection ended: forget the tickets that expired.
    pub(crate) fn forget(&self) {
        self.tickets.prune();
    }
}

/// The codec to capture in for a client that decodes `codecs`, preferred first: its first, or
/// HEVC when it names none.
pub(crate) fn choose(codecs: &[Codec]) -> Codec {
    codecs.first().copied().unwrap_or(Codec::Hevc)
}

#[cfg(test)]
mod tests;
