//! One window's capture, run by the serving helper ([`super::serving`]) under an id of its own,
//! and shared by every stream of the window.
//!
//! The helper's frames go to each stream's [`Outbox`] as they come, so no stream waits on
//! another and the helper never waits on a stream. The Host keeps the latest FORMAT for streams
//! that join later; a joining stream gets it, then nothing until the next keyframe, for which the
//! Host asks. A stream whose outbox passes its bound drops the frames it holds and the deltas
//! that follow, asks for a keyframe once it has sent what's left, and starts again at that
//! keyframe: latency counts for more than every frame. Requests for keyframes are collapsed, at
//! most one in flight, so several streams don't make a storm of them. The size the helper
//! encodes at is the one the stream that acted last asked for, sent only when it changes.
//!
//! A capture that asked for a display of the window's own starts with `virtualDisplay`, which
//! also takes the client's pixels per CSS pixel, at the start and with each resize. The helper's `display` events go to the streams as [`Message::Display`], and
//! the latest to each stream that joins, as the FORMAT does.
//!
//! Every capture offers its surfaces (`surfaces`): a stream on the Host's own computer that asks
//! for them ([`Message::Surfaces`], the local path) is told where to take them and is sent no
//! FORMAT or frames. The helper encodes only while some stream takes frames (`"encode": false` at
//! the start and its `encode` command), so a window only the Mac's app shows costs no encoder. A helper that offers
//! none, or says why not, or sends a FORMAT first, has its streams that asked sent frames instead.

mod applications;

use std::collections::HashMap;
use std::collections::VecDeque;
use std::sync::Arc;
use std::sync::Mutex;
use std::sync::Weak;
use std::time::Duration;
use std::time::Instant;

use serde::Deserialize;
use serde_json::Value;
use serde_json::json;
use tokio::sync::Notify;
use tokio_tungstenite::tungstenite::Bytes;
use tokio_tungstenite::tungstenite::Utf8Bytes;
use weave_host_protocol::screens::ScreenSize;
use weave_host_protocol::screens::Window;
use weave_host_protocol::screens::stream::CLOSE_CLOSED;
use weave_host_protocol::screens::stream::CLOSE_FAILED;
use weave_host_protocol::screens::stream::ClientMessage;
use weave_host_protocol::screens::stream::Codec;
use weave_host_protocol::screens::stream::Display;
use weave_host_protocol::screens::stream::FRAME;
use weave_host_protocol::screens::stream::Input;
use weave_host_protocol::screens::stream::KEYFRAME;
use weave_host_protocol::screens::stream::Message;

use super::EXIT_NO_WINDOW;
use super::EXIT_PERMISSION;
use super::Screens;
use super::serving::Serving;
use crate::storage::lock;

/// A FRAME's kind byte, flags and timestamp, before its access unit.
const FRAME_FIELDS: usize = 10;

/// The most frames a stream's outbox holds before it drops them.
pub(crate) const MAX_QUEUED_FRAMES: usize = 8;
/// The most bytes of frames it holds.
const MAX_QUEUED_BYTES: usize = 8 * 1024 * 1024;
/// How long a keyframe the Host asked for may take before it asks again.
const KEYFRAME_RETRY: Duration = Duration::from_secs(1);
/// How long a capture has to end once told to stop, before the Host gives up on it: it forgets
/// the capture, and a later stream of the window starts another. The helper and its other
/// captures go on.
const LINGER: Duration = Duration::from_secs(2);
/// The same for a capture that moved its window onto a display of its own: it puts the window
/// back where it was and waits for the window list to show it there before it removes the
/// display, which takes up to about a second.
const LINGER_DISPLAY: Duration = Duration::from_secs(5);

/// How long a capture has to end once told to stop.
pub(crate) fn linger(own_display: bool) -> Duration {
    if own_display { LINGER_DISPLAY } else { LINGER }
}

/// What a stream asks its window's frames to fit: the Block's size in pixels, and the client's
/// pixels per CSS pixel, which a window on a display of its own is drawn at.
#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) struct Fit {
    pub(crate) size: ScreenSize,
    pub(crate) scale: Option<f64>,
}
/// One window's capture.
pub(crate) struct Capture {
    pub(crate) window_id: u32,
    /// A retained App window, like the desktop, may never fall back in place.
    retained: bool,
    /// Its id in the serving helper.
    id: u32,
    /// What it encodes in, chosen by the stream that started it.
    pub(crate) codec: Codec,
    /// Whether the window was asked onto a display of its own, by the stream that started it.
    pub(crate) own_display: bool,
    state: Mutex<State>,
    /// The helper that runs it.
    serving: Weak<Serving>,
    /// Told when it ends.
    screens: Weak<Screens>,
}

struct State {
    window: Window,
    /// The latest FORMAT, as the [`Message::Format`] streams are sent.
    format: Option<Utf8Bytes>,
    /// The latest `display` event, as the [`Message::Display`] streams are sent.
    display: Option<Utf8Bytes>,
    /// For a desktop or an App window, require one stable display across resizes.
    display_id: Option<u32>,
    /// Only the helper's current resize generation can re-enable desktop input.
    generation: u32,
    /// A desktop's latest managed windows, without a transient command error.
    desktop: Option<Vec<u32>>,
    /// Independent of input. Even an empty desktop can offer to open an app.
    can_open_apps: bool,
    /// Control is opt-in, exclusive to one live stream and lost on any loss of permission.
    available: bool,
    controller: Option<u64>,
    /// Private to this control grant. Only the last desktop click can select a
    /// keyboard target, even if a reply arrives after a transfer or a reconnect.
    selection: u32,
    stopping: bool,
    /// The latest `input` event, as the [`Message::Input`] streams are sent.
    input: Option<Utf8Bytes>,
    /// Where the helper offers its surfaces, as the [`Message::Surfaces`] streams that asked are
    /// sent; `Err` when it offers none. Unknown until it says.
    surfaces: Option<Result<Utf8Bytes, ()>>,
    /// Whether the helper encodes, as it was last told.
    encoding: bool,
    streams: HashMap<u64, Viewer>,
    /// What the helper encodes for: the last it was given. Its scale is the capture's only with
    /// a display of the window's own.
    fit: Fit,
    /// The stream that last opened or resized, which sets the size.
    last: Option<u64>,
    /// When the Host last asked for a keyframe that hasn't come.
    keyframe_asked: Option<Instant>,
    /// The helper said the window closed.
    closed: bool,
    /// The last error the helper reported for it.
    error: Option<String>,
    /// It has ended.
    ended: bool,
}

struct Viewer {
    outbox: Arc<Outbox>,
    applications: applications::Choices,
    /// It asked for surfaces in place of frames.
    surfaces: bool,
    fit: Fit,
    /// When it last opened or resized, by the capture's count, so the next most recent can take
    /// over the size when the last leaves.
    acted: u64,
}

impl State {
    fn desktop_status(&self, error: Option<&str>) -> Option<Utf8Bytes> {
        Some(text(&Message::Desktop {
            windows: self.desktop.clone()?,
            can_open_apps: self.can_open_apps,
            error: error.map(str::to_owned),
        }))
    }
}

/// How a capture ended.
pub(crate) enum Ending {
    /// The helper said it ended, with the status its own process would have exited with.
    Exit(i32),
    /// The helper died, as this says.
    Died(String),
    /// It didn't end in time after it was told to stop, and the Host forgot it.
    GaveUp,
}

/// A FORMAT's payload.
#[derive(Deserialize)]
struct Format {
    codec: String,
    width: u32,
    height: u32,
    description: String,
}

/// The stream that starts a capture: its id, what it asks the frames to fit, and whether it takes
/// surfaces in place of frames.
pub(crate) struct First {
    pub(crate) stream: u64,
    pub(crate) fit: Fit,
    pub(crate) surfaces: bool,
}

impl Capture {
    /// Starts a capture of `window` in the serving helper, in `codec`, on a display of its own
    /// when `own_display`, for `first`, which joins it before the helper's first frame is read.
    /// `screens` hears when it ends.
    pub(crate) fn start(
        screens: Weak<Screens>,
        serving: &Arc<Serving>,
        window: &Window,
        codec: Codec,
        own_display: bool,
        first: First,
    ) -> Result<super::Joined, String> {
        let First {
            stream,
            fit,
            surfaces,
        } = first;
        let fit = Fit {
            scale: fit.scale.filter(|_| own_display),
            ..fit
        };
        let id = serving.id();
        let mut start = json!({
            "type": "start",
            "capture": id,
            "window": window.id,
            "width": fit.size.width,
            "height": fit.size.height,
            "codec": codec_name(codec),
            "surfaces": true,
            "encode": !surfaces,
        });
        if window.id != 0 {
            start["pid"] = json!(window.pid);
        }
        if let Some(binding) = &window.binding {
            start["binding"] = json!(binding);
        }
        if own_display {
            start["virtualDisplay"] = json!(true);
            if let Some(scale) = fit.scale {
                start["scale"] = json!(scale);
            }
        }
        let capture = Arc::new(Self {
            window_id: window.id,
            retained: window.binding.is_some(),
            id,
            codec,
            own_display,
            state: Mutex::new(State {
                window: window.clone(),
                format: None,
                display: None,
                display_id: None,
                generation: 0,
                desktop: None,
                can_open_apps: false,
                available: false,
                controller: None,
                selection: 0,
                stopping: false,
                input: None,
                surfaces: None,
                encoding: !surfaces,
                streams: HashMap::new(),
                fit,
                last: None,
                keyframe_asked: None,
                closed: false,
                error: None,
                ended: false,
            }),
            serving: Arc::downgrade(serving),
            screens,
        });
        let joined = capture
            .join(stream, fit, &[codec], surfaces, own_display)
            .ok()
            .flatten()
            .ok_or_else(|| "the capture couldn't be joined".to_owned())?;
        if !serving.register(id, Arc::clone(&capture)) {
            return Err("weave-screen stopped; try again in a moment".to_owned());
        }
        serving.send(&start);
        tracing::info!(
            window = window.id,
            capture = id,
            ?codec,
            own_display,
            ?fit,
            surfaces,
            "started a capture"
        );
        Ok(joined)
    }

    /// The window as the capture last described it, unless it has ended.
    pub(crate) fn window(&self) -> Option<Window> {
        let state = lock(&self.state);
        (!state.ended).then(|| state.window.clone())
    }

    pub(super) fn reserved_display(&self) -> bool {
        self.window_id == 0 || self.retained
    }

    pub(super) fn manages(&self, id: u32) -> bool {
        lock(&self.state)
            .desktop
            .as_ref()
            .is_some_and(|ids| ids.contains(&id))
    }

    /// The App Block was removed. Stop accepting input and discard queued pictures
    /// immediately, even when the helper takes time to restore the window.
    pub(super) fn revoke(self: &Arc<Self>) {
        let mut state = lock(&self.state);
        if !self.retained || state.ended {
            return;
        }
        self.release(&mut state);
        for viewer in state.streams.values() {
            viewer.outbox.revoke();
        }
        if !state.stopping {
            state.stopping = true;
            self.stop();
        }
    }

    /// What the helper encodes for now, which a stream for input alone joins with, so that it
    /// resizes nothing ([`Open::input_only`]).
    ///
    /// [`Open::input_only`]: weave_host_protocol::screens::stream::Open::input_only
    pub(crate) fn current_fit(&self) -> Fit {
        lock(&self.state).fit
    }

    /// Joins stream `stream` to `fit`: its outbox, with the latest `display` and FORMAT in it,
    /// and a keyframe asked for unless the capture is new and sends one anyway. None once the
    /// capture has ended, and why not when the client can't decode its codec. A display of the
    /// window's own is the capture's, so the stream gets what runs whatever it asked. A stream
    /// that asks for `surfaces` is told where they are instead of the FORMAT, once the helper has
    /// said, and gets frames if it offers none.
    pub(super) fn join(
        self: &Arc<Self>,
        stream: u64,
        fit: Fit,
        codecs: &[Codec],
        surfaces: bool,
        requested_display: bool,
    ) -> Result<Option<super::Joined>, super::JoinError> {
        let outbox = Arc::new(Outbox::joining());
        let window = {
            let mut state = lock(&self.state);
            if state.ended && !self.reserved_display() {
                return Ok(None);
            }
            // The helper has sent END but Screens::ended may still be waiting
            // for the windows lock to retire this capture and its tickets.
            if state.stopping || state.ended {
                return Err(super::JoinError::Stopping);
            }
            if !codecs.is_empty() && !codecs.contains(&self.codec) {
                return Err(super::JoinError::Failed(format!(
                    "the window is captured in {}, which this client doesn't decode",
                    codec_name(self.codec)
                )));
            }
            let fresh = state.streams.is_empty() && state.format.is_none();
            if let Some(display) = &state.display {
                outbox.text(display.clone());
            } else if requested_display && !self.own_display {
                // The first viewer chose in-place capture, so the helper emits
                // no display event. Explain that choice only to this viewer.
                outbox.text(text(&Message::Display(Display {
                    reason: Some("Another view is keeping this window in place. Disconnect all views before moving it.".to_owned()),
                    ..Display::default()
                })));
            }
            let framed = takes_frames(surfaces, &state.surfaces);
            if framed {
                if let Some(format) = &state.format {
                    outbox.text(format.clone());
                }
            } else if let Some(Ok(offered)) = &state.surfaces {
                outbox.text(offered.clone());
            }
            if let Some(desktop) = state.desktop_status(None) {
                outbox.text(desktop);
            }
            if let Some(input) = &state.input {
                outbox.text(input.clone());
            }
            state.streams.insert(
                stream,
                Viewer {
                    outbox: Arc::clone(&outbox),
                    applications: applications::Choices::default(),
                    surfaces,
                    fit,
                    acted: 0,
                },
            );
            self.acted(&mut state, stream, fit);
            self.encode(&mut state);
            if !fresh && framed {
                self.ask_keyframe(&mut state);
            }
            state.window.clone()
        };
        Ok(Some(super::Joined {
            capture: Arc::clone(self),
            outbox,
            window,
        }))
    }

    /// Stream `stream` left; whether it was the last.
    pub(crate) fn leave(&self, stream: u64) -> bool {
        let mut state = lock(&self.state);
        if state.controller == Some(stream) {
            self.blur(&mut state);
        }
        if let Some(viewer) = state.streams.remove(&stream)
            && !viewer.applications.is_idle()
        {
            self.forget_applications(stream);
        }
        if state.stopping || state.ended {
            return false;
        }
        if state.streams.is_empty() {
            state.stopping = true;
            return true;
        }
        self.encode(&mut state);
        if state.last == Some(stream) {
            // The stream that acted most recently of those left sets the size now.
            let next = state
                .streams
                .iter()
                .max_by_key(|(_, viewer)| viewer.acted)
                .map(|(id, viewer)| (*id, viewer.fit));
            if let Some((id, fit)) = next {
                state.last = Some(id);
                self.fit(&mut state, fit);
            }
        }
        false
    }

    /// Stream `stream` resized to `fit`, which the helper takes, as the stream acted last.
    pub(crate) fn resize(&self, stream: u64, fit: Fit) {
        let mut state = lock(&self.state);
        if !state.stopping && !state.ended && state.streams.contains_key(&stream) {
            self.acted(&mut state, stream, fit);
        }
    }

    /// Asks the helper for a keyframe, unless one is on its way.
    pub(crate) fn request_keyframe(&self) {
        let mut state = lock(&self.state);
        self.ask_keyframe(&mut state);
    }

    /// A surface viewer asks for a keyframe if it cannot subscribe to the local
    /// service. Switch that viewer to encoded frames in place, without leaving the
    /// shared desktop or disturbing other viewers that still use native surfaces.
    pub(crate) fn request_frames(&self, stream: u64) {
        let mut state = lock(&self.state);
        if state.stopping || state.ended {
            return;
        }
        let Some(viewer) = state.streams.get_mut(&stream) else {
            return;
        };
        if viewer.surfaces {
            viewer.surfaces = false;
            let outbox = Arc::clone(&viewer.outbox);
            if state.encoding
                && !matches!(state.surfaces, Some(Err(())))
                && let Some(format) = &state.format
            {
                outbox.text(format.clone());
            }
            self.encode(&mut state);
        }
        self.ask_keyframe(&mut state);
    }

    fn ready(&self, state: &State) -> bool {
        !state.ended && !state.stopping && (!self.reserved_display() || state.display_id.is_some())
    }

    /// No desktop video or native surface may precede identification of the dedicated
    /// display. A replacement display could be the person's physical desktop.
    fn refuse_display(self: &Arc<Self>, state: &mut State) {
        if !self.reserved_display() || state.stopping || state.ended {
            return;
        }
        self.release(state);
        state.stopping = true;
        let failure = text(&Message::Error {
            message: "The dedicated display is no longer available.".to_owned(),
        });
        for viewer in state.streams.values() {
            viewer.outbox.end(failure.clone(), CLOSE_FAILED);
        }
        self.stop();
    }

    fn blur(&self, state: &mut State) {
        if state.controller.take().is_some() {
            state.selection = state.selection.wrapping_add(1);
            self.send(json!({"type": "focus", "focused": false}));
        }
    }

    /// Only the displaced viewer loses control. Accessibility may still be available
    /// to every viewer, including this one if the person chooses Control again.
    fn release(&self, state: &mut State) {
        if let Some(stream) = state.controller
            && let Some(viewer) = state.streams.get(&stream)
        {
            viewer
                .outbox
                .text(text(&Message::Control { focused: false }));
        }
        self.blur(state);
    }

    fn controllable(&self, state: &State) -> bool {
        self.ready(state)
            && state.available
            && (self.window_id != 0 || state.desktop.as_ref().is_some_and(|ids| !ids.is_empty()))
    }

    fn availability(&self, state: &mut State, input: Input) {
        state.available = input.available;
        if !state.available {
            self.release(state);
        }
        let message = text(&Message::Input(input));
        if state.input.as_ref() == Some(&message) {
            return;
        }
        state.input = Some(message.clone());
        for viewer in state.streams.values() {
            viewer.outbox.text(message.clone());
        }
    }

    fn pause_desktop(&self, state: &mut State) {
        if state.can_open_apps {
            self.desktop_status(state, false, None);
        }
        if state.available {
            self.availability(
                state,
                Input {
                    available: false,
                    reason: Some("The virtual desktop is resizing.".to_owned()),
                },
            );
        }
    }

    /// New viewers receive the shared status, never another viewer's app list or error.
    fn desktop_status(&self, state: &mut State, can_open_apps: bool, error: Option<&str>) {
        if state.can_open_apps && !can_open_apps {
            self.cancel_applications(state, false);
        }
        state.can_open_apps = can_open_apps;
        if let Some(update) = state.desktop_status(error) {
            for viewer in state.streams.values() {
                viewer.outbox.text(update.clone());
            }
        }
    }

    /// A viewer must ask explicitly. On transfer, release the previous viewer's held
    /// buttons and keys first. A late blur from that viewer cannot disarm the new one.
    pub(crate) fn focus(&self, stream: u64, focused: bool) {
        let mut state = lock(&self.state);
        if !focused {
            if state.controller == Some(stream) {
                self.blur(&mut state);
            }
            return;
        }
        let Some(viewer) = state.streams.get(&stream) else {
            return;
        };
        let outbox = Arc::clone(&viewer.outbox);
        let focused = self.controllable(&state);
        if focused && state.controller != Some(stream) {
            self.release(&mut state);
            state.controller = Some(stream);
            self.send(json!({"type": "focus", "focused": true}));
        }
        outbox.text(text(&Message::Control { focused }));
    }

    pub(crate) fn input(&self, stream: u64, mut line: Value) {
        let mut state = lock(&self.state);
        if !self.controllable(&state) || state.controller != Some(stream) {
            return;
        }
        if self.window_id == 0 && line["type"] == "pointer" && line["action"] == "down" {
            state.selection = state.selection.wrapping_add(1).max(1);
            line["selection"] = json!(state.selection);
        }
        self.send(line);
    }

    /// Moving a window is a separate action: an empty desktop has no input target.
    /// The helper rechecks ownership and Accessibility at the point of the move.
    pub(crate) fn desktop(&self, stream: u64, command: ClientMessage) {
        if self.window_id != 0 {
            return;
        }
        let Some(screens) = self.screens.upgrade() else {
            return;
        };
        let windows = lock(&screens.windows);
        if let ClientMessage::Bring { window, .. } = &command
            && windows.apps.contains_key(window)
        {
            let state = lock(&self.state);
            if let Some(viewer) = state.streams.get(&stream)
                && let Some(message) =
                    state.desktop_status(Some("Return the window from its App Block first."))
            {
                viewer.outbox.text(message);
            }
            return;
        }
        let restoring = matches!(command, ClientMessage::Restore {});
        let line = match command {
            ClientMessage::Bring { window, pid } if window > 0 && pid > 0 => {
                json!({"type":"bring", "window":window, "pid":pid})
            }
            ClientMessage::ReturnWindow { window, pid } if window > 0 && pid > 0 => {
                json!({"type":"returnWindow", "window":window, "pid":pid})
            }
            ClientMessage::Tile {} => json!({"type":"tile"}),
            ClientMessage::Cascade {} => json!({"type":"cascade"}),
            ClientMessage::Restore {} => json!({"type":"restore"}),
            _ => return,
        };
        let mut state = lock(&self.state);
        if !self.ready(&state) || !state.streams.contains_key(&stream) {
            return;
        }
        if restoring {
            // An unfinished launch must not bring a new window just after Restore.
            self.cancel_applications(&mut state, true);
        }
        self.release(&mut state);
        self.send(line);
    }

    /// Stops the capture. One that hasn't ended after its linger is given up on.
    pub(crate) fn stop(self: &Arc<Self>) {
        self.send(json!({"type": "stop"}));
        // A slow restore or park cannot admit a second capture of the same stage.
        if self.reserved_display() {
            return;
        }
        let capture = Arc::downgrade(self);
        let linger = linger(self.own_display);
        // A stream dropped as the Host's runtime goes has no wait to give: the helper goes too.
        let Ok(runtime) = tokio::runtime::Handle::try_current() else {
            return;
        };
        runtime.spawn(async move {
            tokio::time::sleep(linger).await;
            if let Some(capture) = capture.upgrade() {
                capture.end(Ending::GaveUp);
            }
        });
    }

    fn acted(&self, state: &mut State, stream: u64, fit: Fit) {
        let acted = state
            .streams
            .values()
            .map(|viewer| viewer.acted)
            .max()
            .unwrap_or_default()
            + 1;
        if let Some(viewer) = state.streams.get_mut(&stream) {
            viewer.fit = fit;
            viewer.acted = acted;
        }
        state.last = Some(stream);
        self.fit(state, fit);
    }

    /// Gives the helper `fit` if it's another: its size, and with a display of the window's own
    /// its scale too, which a stream that names none leaves as it was.
    fn fit(&self, state: &mut State, fit: Fit) {
        let fit = Fit {
            scale: if self.own_display {
                fit.scale.or(state.fit.scale)
            } else {
                None
            },
            ..fit
        };
        if state.fit == fit || state.ended {
            return;
        }
        state.fit = fit;
        let mut line =
            json!({"type": "resize", "width": fit.size.width, "height": fit.size.height});
        if self.window_id == 0 {
            self.pause_desktop(state);
            state.generation = state.generation.wrapping_add(1).max(1);
            line["generation"] = json!(state.generation);
        }
        if let Some(scale) = fit.scale {
            line["scale"] = json!(scale);
        }
        self.send(line);
    }

    /// Tells the helper to encode while some stream takes frames, and to stop when none does.
    fn encode(&self, state: &mut State) {
        let wanted = state
            .streams
            .values()
            .any(|viewer| takes_frames(viewer.surfaces, &state.surfaces));
        if wanted == state.encoding || state.ended {
            return;
        }
        state.encoding = wanted;
        tracing::info!(
            window = self.window_id,
            encoding = wanted,
            "the capture's encoding changed"
        );
        self.send(json!({"type": "encode", "on": wanted}));
    }

    /// The helper said where its surfaces are, or that it offers none: the streams that asked hear
    /// where, or start taking frames.
    fn offered(&self, state: &mut State, offered: Result<Utf8Bytes, ()>) {
        if state.surfaces.is_some() {
            return;
        }
        state.surfaces = Some(offered.clone());
        let mut asked = false;
        for viewer in state.streams.values().filter(|viewer| viewer.surfaces) {
            match &offered {
                Ok(text) => viewer.outbox.text(text.clone()),
                Err(()) => {
                    asked = true;
                    if let Some(format) = &state.format {
                        viewer.outbox.text(format.clone());
                    }
                }
            }
        }
        self.encode(state);
        if asked {
            self.ask_keyframe(state);
        }
    }

    fn ask_keyframe(&self, state: &mut State) {
        if state.stopping
            || state.ended
            || state
                .keyframe_asked
                .is_some_and(|asked| asked.elapsed() < KEYFRAME_RETRY)
        {
            return;
        }
        state.keyframe_asked = Some(Instant::now());
        self.send(json!({"type": "keyframe"}));
    }

    fn send(&self, mut line: Value) {
        if let Some(serving) = self.serving.upgrade() {
            line["capture"] = json!(self.id);
            serving.send(&line);
        }
    }

    /// A FORMAT.
    pub(super) fn format(self: &Arc<Self>, payload: &[u8]) {
        let format: Format = match serde_json::from_slice(payload) {
            Ok(format) => format,
            Err(_) => {
                tracing::warn!(
                    window = self.window_id,
                    "weave-screen's FORMAT doesn't parse"
                );
                return;
            }
        };
        let text = text(&Message::Format {
            codec: format.codec,
            width: format.width,
            height: format.height,
            description: format.description,
        });
        let mut state = lock(&self.state);
        if !self.ready(&state) {
            self.refuse_display(&mut state);
            return;
        }
        // A helper that encodes before saying where its surfaces are offers none.
        if state.surfaces.is_none() {
            self.offered(&mut state, Err(()));
        }
        state.format = Some(text.clone());
        for viewer in framed(&state) {
            viewer.outbox.text(text.clone());
        }
    }

    /// A FRAME, read with a byte free in front for the stream's kind byte.
    pub(super) fn frame(self: &Arc<Self>, mut payload: Vec<u8>) {
        if payload.len() < FRAME_FIELDS {
            return;
        }
        let keyframe = payload[1] & KEYFRAME != 0;
        payload[0] = FRAME;
        let bytes = Bytes::from(payload);
        let mut state = lock(&self.state);
        if !self.ready(&state) {
            self.refuse_display(&mut state);
            return;
        }
        if keyframe {
            state.keyframe_asked = None;
        }
        for viewer in framed(&state) {
            viewer.outbox.frame(bytes.clone(), keyframe);
        }
    }

    /// An EVENT.
    pub(super) fn event(self: &Arc<Self>, payload: &[u8]) {
        let Ok(event) = serde_json::from_slice::<Value>(payload) else {
            return;
        };
        match event["type"].as_str() {
            Some("window") => {
                let mut state = lock(&self.state);
                if let Some(title) = event["title"].as_str() {
                    title.clone_into(&mut state.window.title);
                }
                if let Some(width) = event["width"].as_f64() {
                    state.window.width = super::points(width);
                }
                if let Some(height) = event["height"].as_f64() {
                    state.window.height = super::points(height);
                }
                if let Some(scale) = event["scale"].as_f64() {
                    state.window.scale = scale;
                }
                let text = text(&Message::Window {
                    title: state.window.title.clone(),
                    width: state.window.width,
                    height: state.window.height,
                    scale: state.window.scale,
                });
                for viewer in state.streams.values() {
                    viewer.outbox.text(text.clone());
                }
            }
            Some("display") => {
                let display = display(&event);
                let mut state = lock(&self.state);
                if self.reserved_display() {
                    if !display.own
                        || display.id.is_none_or(|id| id == 0)
                        || state.display_id.is_some_and(|id| display.id != Some(id))
                    {
                        self.refuse_display(&mut state);
                        return;
                    }
                    state.display_id = display.id;
                }
                let text = text(&Message::Display(display));
                if self.window_id == 0 && state.display.as_ref().is_some_and(|old| old != &text) {
                    self.pause_desktop(&mut state);
                }
                state.display = Some(text.clone());
                for viewer in state.streams.values() {
                    viewer.outbox.text(text.clone());
                }
            }
            Some("keyboard") if self.window_id == 0 => {
                let state = lock(&self.state);
                if self.controllable(&state)
                    && event["selection"].as_u64() == Some(u64::from(state.selection))
                    && let Some(ready) = event["ready"].as_bool()
                    && let Some(stream) = state.controller
                    && let Some(viewer) = state.streams.get(&stream)
                {
                    viewer.outbox.text(text(&Message::Keyboard { ready }));
                }
            }
            Some("desktop") if self.window_id == 0 => {
                let Ok(windows) = serde_json::from_value::<Vec<u32>>(event["windows"].clone())
                else {
                    return;
                };
                let mut state = lock(&self.state);
                if !self.ready(&state) || windows.contains(&0) {
                    return;
                }
                if state.desktop.as_ref() != Some(&windows) {
                    // A managed window may also have disappeared on the Mac.
                    self.release(&mut state);
                }
                state.desktop = Some(windows);
                let can_open_apps = event["canOpenApps"] == true
                    && event.get("generation").map_or(Some(0), Value::as_u64)
                        == Some(u64::from(state.generation));
                self.desktop_status(&mut state, can_open_apps, event["error"].as_str());
            }
            Some("applications" | "applicationOpened") => self.application_reply(&event),
            Some("surfaces") => {
                let mut state = lock(&self.state);
                if !self.ready(&state) {
                    self.refuse_display(&mut state);
                    return;
                }
                let offered = event["service"]
                    .as_str()
                    .filter(|service| {
                        self.serving
                            .upgrade()
                            .is_some_and(|helper| valid_service(service, helper.pid, self.id))
                    })
                    .map(|service| {
                        text(&Message::Surfaces {
                            service: service.to_owned(),
                        })
                    })
                    .ok_or(());
                self.offered(&mut state, offered);
            }
            Some("input") => {
                let mut state = lock(&self.state);
                if self.window_id == 0
                    && event.get("generation").map_or(Some(0), Value::as_u64)
                        != Some(u64::from(state.generation))
                {
                    return;
                }
                let input = Input {
                    available: event["available"].as_bool().unwrap_or(false),
                    reason: event["reason"].as_str().map(str::to_owned),
                };
                self.availability(&mut state, input);
            }
            Some("closed" | "error") => {
                let mut state = lock(&self.state);
                self.release(&mut state);
                state.stopping = true;
                state.closed = event["type"] == "closed";
                if !state.closed {
                    tracing::warn!(window = self.window_id, "weave-screen reported an error");
                    state.error = event["message"].as_str().map(str::to_owned);
                }
            }
            _ => {}
        }
    }

    /// The capture is over: the streams hear why, and close, and a later stream of its window
    /// starts another. Only the first ending counts.
    pub(super) fn end(self: &Arc<Self>, ending: Ending) {
        let closed;
        {
            let mut state = lock(&self.state);
            if state.ended {
                return;
            }
            self.release(&mut state);
            state.ended = true;
            closed = state.closed || matches!(ending, Ending::Exit(EXIT_NO_WINDOW));
            let (message, close) = match &ending {
                Ending::Exit(code) if state.closed || *code == EXIT_NO_WINDOW => {
                    (Message::Closed {}, CLOSE_CLOSED)
                }
                Ending::Exit(EXIT_PERMISSION) => {
                    let message =
                        weave_host_protocol::errors::screen_permission("screenRecording").message;
                    (Message::Error { message }, CLOSE_FAILED)
                }
                Ending::Exit(code) => {
                    let message = state
                        .error
                        .take()
                        .unwrap_or_else(|| format!("weave-screen's capture ended ({code})"));
                    (Message::Error { message }, CLOSE_FAILED)
                }
                Ending::Died(why) => (
                    Message::Error {
                        message: state.error.take().unwrap_or_else(|| why.clone()),
                    },
                    CLOSE_FAILED,
                ),
                Ending::GaveUp => (
                    Message::Error {
                        message: "weave-screen didn't stop the capture in time".to_owned(),
                    },
                    CLOSE_FAILED,
                ),
            };
            match &ending {
                Ending::Exit(code) => tracing::info!(
                    window = self.window_id,
                    capture = self.id,
                    code,
                    streams = state.streams.len(),
                    "a capture ended"
                ),
                Ending::Died(why) => tracing::info!(
                    window = self.window_id,
                    capture = self.id,
                    %why,
                    streams = state.streams.len(),
                    "a capture ended with its helper"
                ),
                Ending::GaveUp => tracing::warn!(
                    window = self.window_id,
                    capture = self.id,
                    "a capture didn't stop in time; forgetting it"
                ),
            }
            let text = text(&message);
            for viewer in state.streams.values() {
                viewer.outbox.end(text.clone(), close);
            }
        }
        if matches!(ending, Ending::GaveUp)
            && let Some(serving) = self.serving.upgrade()
        {
            serving.inner.forget(self.id);
        }
        if let Some(screens) = self.screens.upgrade() {
            screens.ended(self, closed);
        }
    }
}

/// Whether a stream that did or didn't ask for `surfaces` takes frames, given what the helper
/// offered: one that asked takes them only once the helper offers none.
fn takes_frames(surfaces: bool, offered: &Option<Result<Utf8Bytes, ()>>) -> bool {
    !surfaces || matches!(offered, Some(Err(())))
}

/// The streams that take frames.
fn framed(state: &State) -> impl Iterator<Item = &Viewer> {
    state
        .streams
        .values()
        .filter(|viewer| takes_frames(viewer.surfaces, &state.surfaces))
}

/// A `display` event as the protocol carries it: the helper's fields, sizes as whole numbers.
fn display(event: &Value) -> Display {
    let whole = |name: &str| event[name].as_f64().map(super::points);
    Display {
        own: event["virtual"].as_bool().unwrap_or(false),
        id: event["id"].as_u64().and_then(|id| u32::try_from(id).ok()),
        width: whole("width"),
        height: whole("height"),
        scale: event["scale"].as_f64(),
        window_width: whole("windowWidth"),
        window_height: whole("windowHeight"),
        fitted: event["fitted"].as_bool(),
        reason: event["reason"].as_str().map(str::to_owned),
    }
}

/// A local surface capability must be scoped to the running helper (and, when
/// specified, capture). Its random suffix never belongs in a log or a carried stream.
pub(super) fn valid_service(service: &str, pid: u32, capture: u32) -> bool {
    let Some(rest) = service.strip_prefix(&format!("com.veezee.weave.screen.surfaces.{pid}."))
    else {
        return false;
    };
    let nonce = rest.strip_prefix(&format!("{capture}.")).unwrap_or(rest);
    nonce.len() == 32
        && nonce
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

fn codec_name(codec: Codec) -> &'static str {
    match codec {
        Codec::Hevc => "hevc",
        Codec::H264 => "h264",
    }
}

fn text(message: &Message) -> Utf8Bytes {
    Utf8Bytes::from(serde_json::to_string(message).unwrap_or_default())
}

/// What a stream sends next.
#[derive(Clone, Debug, PartialEq)]
pub(crate) enum Out {
    Text(Utf8Bytes),
    /// A [`FRAME`], kind byte and all.
    Frame(Bytes),
    /// The capture ended: this text, then the close code.
    End(Utf8Bytes, u16),
}

/// What one stream has yet to send, which the capture fills and the stream empties.
pub(crate) struct Outbox {
    state: Mutex<OutboxState>,
    ready: Notify,
}

struct OutboxState {
    queue: VecDeque<Out>,
    frames: usize,
    bytes: usize,
    /// Dropping deltas until a keyframe.
    skipping: bool,
    /// It dropped frames, and asks for a keyframe once it has sent what's left.
    asks: bool,
    ended: bool,
}

/// What [`Outbox::pop`] gives.
#[derive(Debug, PartialEq)]
pub(crate) enum Popped {
    Out(Out),
    /// Nothing to send; whether to ask for a keyframe now.
    Empty {
        ask_keyframe: bool,
    },
}

impl Outbox {
    /// The outbox of a stream that has just joined: nothing until a keyframe.
    pub(crate) fn joining() -> Self {
        Self {
            state: Mutex::new(OutboxState {
                queue: VecDeque::new(),
                frames: 0,
                bytes: 0,
                skipping: true,
                asks: false,
                ended: false,
            }),
            ready: Notify::new(),
        }
    }

    /// A text frame, which is never dropped.
    pub(crate) fn text(&self, text: Utf8Bytes) {
        let mut state = lock(&self.state);
        if state.ended {
            return;
        }
        state.queue.push_back(Out::Text(text));
        drop(state);
        self.ready.notify_one();
    }

    /// A video frame, unless the stream is waiting for a keyframe and this isn't one. Over its
    /// bound, the stream drops every frame it holds and waits for a keyframe.
    pub(crate) fn frame(&self, bytes: Bytes, keyframe: bool) {
        let mut state = lock(&self.state);
        if state.ended {
            return;
        }
        if state.frames > 0
            && (state.frames >= MAX_QUEUED_FRAMES || state.bytes + bytes.len() > MAX_QUEUED_BYTES)
        {
            state.queue.retain(|out| !matches!(out, Out::Frame(_)));
            state.frames = 0;
            state.bytes = 0;
            state.skipping = true;
            state.asks = true;
        }
        if state.skipping {
            if !keyframe {
                return;
            }
            state.skipping = false;
            state.asks = false;
        }
        state.frames += 1;
        state.bytes += bytes.len();
        state.queue.push_back(Out::Frame(bytes));
        drop(state);
        self.ready.notify_one();
    }

    /// The capture ended: `text`, then the close, after what's queued.
    pub(crate) fn end(&self, text: Utf8Bytes, code: u16) {
        let mut state = lock(&self.state);
        if state.ended {
            return;
        }
        state.ended = true;
        state.queue.push_back(Out::End(text, code));
        drop(state);
        self.ready.notify_one();
    }

    fn revoke(&self) {
        let mut state = lock(&self.state);
        state.queue.clear();
        state.frames = 0;
        state.bytes = 0;
        state.ended = true;
        state
            .queue
            .push_back(Out::End(text(&Message::Closed {}), CLOSE_CLOSED));
        drop(state);
        self.ready.notify_one();
    }

    pub(crate) fn pop(&self) -> Popped {
        let mut state = lock(&self.state);
        match state.queue.pop_front() {
            Some(out) => {
                if let Out::Frame(bytes) = &out {
                    state.frames -= 1;
                    state.bytes -= bytes.len();
                }
                Popped::Out(out)
            }
            None => {
                let ask_keyframe = std::mem::take(&mut state.asks) && state.skipping;
                Popped::Empty { ask_keyframe }
            }
        }
    }

    /// What to send next, waiting for it; asks `capture` for a keyframe once a stream that
    /// dropped frames has sent the rest.
    pub(crate) async fn next(&self, capture: &Capture) -> Out {
        loop {
            match self.pop() {
                Popped::Out(out) => return out,
                Popped::Empty { ask_keyframe } => {
                    if ask_keyframe {
                        capture.request_keyframe();
                    }
                    self.ready.notified().await;
                }
            }
        }
    }
}
