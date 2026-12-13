//! A `weave.screen` Block shows a window or a dedicated Virtual Desktop on the Host's Mac.
//! A `weave.app` Block keeps one window on its own display between views
//! (WVE-236, WVE-276). Each stream starts view-only. The Host checks a single-use ticket
//! against the local socket or paired device. Only a local viewer can take native surfaces.
//!
//! [`ListScreensRequest`] gives individual windows. [`AttachScreenRequest`] opens access to
//! one window or to window 0, the shared Virtual Desktop, over a separate WebSocket ([`stream`]).

use std::path::PathBuf;

use agent_client_protocol::JsonRpcRequest;
use agent_client_protocol::JsonRpcResponse;
use serde::Deserialize;
use serde::Serialize;

use crate::Timestamp;

/// The Host offers the `screens/*` methods and the screen stream, in `features`.
pub const FEATURE: &str = "screens";

/// The Host gives a window a display of its own when a stream asks
/// ([`stream::Open::own_display`]), and says where it is ([`stream::Message::Display`]), in
/// `features`. A Host without it ignores the request and captures the window where it is.
pub const DISPLAY_FEATURE: &str = "screens_display";

/// The Host hands a window's captured surfaces to a client on its own computer that asks
/// ([`stream::Open::surfaces`]), in place of encoded frames, and says where to take them
/// ([`stream::Message::Surfaces`]), in `features`. Only on its stream socket, never on a
/// connection the Dispatcher carries.
pub const SURFACES_FEATURE: &str = "screens_surfaces";

/// The Host passes input from a window's streams to the window ([`stream::ClientMessage::Pointer`]
/// and the others after it), and says whether it reaches it ([`stream::Message::Input`]), in
/// `features`. A Host without it ignores them.
pub const INPUT_FEATURE: &str = "screens_input";

/// A dedicated, shared Virtual Desktop (window 0), including its managed windows and
/// the observational permission check. Only a local CLI can request a permission prompt.
pub const DESKTOP_FEATURE: &str = "screens_desktop";

/// The Host can keep individual windows for a Session between views.
pub const APP_WINDOWS_FEATURE: &str = "screens_app_windows";

/// A Session records the selected target and its presentation. Live tickets, surfaces and
/// the user's grant of control are specific to a viewer and never go into the layout.
pub const BLOCK_TYPE: &str = "weave.screen";

/// A saved reference to a kept window. Only `screens/keepWindow` can make it live.
pub const APP_BLOCK_TYPE: &str = "weave.app";

/// A conflicting use at the time of a listing. Only the Host can authorize a keep.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[cfg_attr(feature = "schema", schemars(rename = "ScreenKeepBlocker"))]
#[serde(rename_all = "camelCase")]
pub enum KeepBlocker {
    Screen,
    VirtualDesktop,
}

/// A window on the Host's computer, as its window server describes it.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[cfg_attr(feature = "schema", schemars(rename = "ScreenWindow"))]
#[serde(rename_all = "camelCase")]
pub struct Window {
    /// The window server's id. Zero identifies a dedicated Virtual Desktop.
    pub id: u32,
    pub title: String,
    /// The name of the app it belongs to.
    pub app: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bundle_id: Option<String>,
    /// Its app's process.
    pub pid: i32,
    /// The public id of its live App Block assignment, if any.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub binding: Option<String>,
    /// Omitted for an assigned window. Other viewers can share an ordinary Screen.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub keep_blocked_by: Option<KeepBlocker>,
    /// Its size in points.
    pub width: u32,
    pub height: u32,
    /// Pixels per point on the display it's on.
    pub scale: f64,
    /// Whether it's on screen now, and not minimized or on another Space.
    pub on_screen: bool,
}

/// `screens/list`: the windows on the Host's computer, front to back. Answered
/// [`crate::errors::SCREEN_PERMISSION`] while its screen helper may not record the screen.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, JsonRpcRequest)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[request(method = "screens/list", response = ScreensResponse)]
pub struct ListScreensRequest {}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, JsonRpcResponse)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct ScreensResponse {
    pub windows: Vec<Window>,
}

/// Read capture and control permissions. A prompt requires an explicit request from the
/// local CLI on the Host's Unix socket.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, JsonRpcRequest)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[request(method = "screens/permissions", response = ScreenPermissionsResponse)]
#[serde(rename_all = "camelCase")]
pub struct ScreenPermissionsRequest {
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub allow_prompt: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, JsonRpcResponse)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct ScreenPermissionsResponse {
    pub screen_recording: bool,
    pub accessibility: bool,
}

/// `screens/keepWindow`: on an explicit choice from this client's window list, keep the
/// window for the saved App Block. This neither opens a stream nor grants control.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, JsonRpcRequest)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[request(method = "screens/keepWindow", response = KeepWindowResponse)]
#[serde(rename_all = "camelCase")]
pub struct KeepWindowRequest {
    /// The Session that holds the App Block.
    pub directory: PathBuf,
    /// The positive window id from `screens/list`.
    #[cfg_attr(feature = "schema", schemars(range(min = 1)))]
    pub window: u32,
    /// Its positive owner PID.
    #[cfg_attr(feature = "schema", schemars(range(min = 1)))]
    pub pid: i32,
    /// A random public id shared with the Block, 32 lowercase hexadecimal digits.
    #[cfg_attr(feature = "schema", schemars(regex(pattern = "^[0-9a-f]{32}$")))]
    pub binding: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, JsonRpcResponse)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
pub struct KeepWindowResponse {
    /// True on success. Refusals are RPC errors.
    #[cfg_attr(feature = "schema", schemars(extend("const" = true)))]
    pub ok: bool,
}

/// `screens/attach`: a ticket for the window's stream, good once, for
/// [`stream::TICKET_LIFETIME_MS`], to the device that asked. Answered
/// [`crate::errors::UNKNOWN_WINDOW`] for a window the Host's computer doesn't have.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, JsonRpcRequest)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[request(method = "screens/attach", response = AttachScreenResponse)]
#[serde(rename_all = "camelCase")]
pub struct AttachScreenRequest {
    /// The window's [`Window::id`], or zero for the Host's dedicated Virtual Desktop.
    pub window: u32,
    /// Required for a window. The owner seen in `screens/list`, checked again on capture.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pid: Option<i32>,
    /// Required only for a kept App window. Its stream must request `ownDisplay`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub binding: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, JsonRpcResponse)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct AttachScreenResponse {
    pub ticket: String,
    pub expires_at: Timestamp,
}

/// A size in pixels.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct ScreenSize {
    pub width: u32,
    pub height: u32,
}

/// A window's stream: a WebSocket of its own, with subprotocol [`stream::SUBPROTOCOL`], on the
/// Host's stream socket for a client on its computer (`terminals.sock`, which terminals' streams
/// share), or on a connection the Dispatcher carries for one of the person's devices (`stream:
/// "screen"`, ADR 0030).
///
/// The client's first text frame is a [`stream::Open`]; the Host answers with a
/// [`stream::Opened`], then a [`stream::Message::Format`] and binary [`stream::FRAME`]s from the
/// next keyframe on, and text frames of [`stream::Message`]. The Host captures each window once,
/// for every stream of it, and only while one is open. Nothing is sent while the window doesn't
/// change.
pub mod stream {
    use serde::Deserialize;
    use serde::Serialize;

    use super::ScreenSize;
    use super::Window;

    /// The subprotocol a screen stream's upgrade must ask for.
    pub const SUBPROTOCOL: &str = "weave-screen";
    /// How long a ticket stays good.
    pub const TICKET_LIFETIME_MS: crate::Timestamp = 30 * 1000;

    /// From the Host: one encoded frame. After the kind byte, a flags byte ([`KEYFRAME`]), the
    /// frame's timestamp in microseconds as a big-endian u64, then the access unit, its NAL units
    /// each after a big-endian u32 length, as the [`Message::Format`]'s description says.
    pub const FRAME: u8 = 0x02;
    /// In a [`FRAME`]'s flags: the frame is a keyframe, which a decoder can start at.
    pub const KEYFRAME: u8 = 0x01;
    /// How many bytes come before a [`FRAME`]'s access unit: the kind, the flags and the
    /// timestamp.
    pub const FRAME_HEADER: usize = 10;

    /// The ticket was missing, used, late or another device's.
    pub const CLOSE_TICKET: u16 = 4010;
    /// The window closed, after [`Message::Closed`].
    pub const CLOSE_CLOSED: u16 = 4011;
    /// The capture failed or couldn't start, after [`Message::Error`].
    pub const CLOSE_FAILED: u16 = 4012;

    /// A family of codecs, as WebCodecs decodes them.
    #[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
    #[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
    #[cfg_attr(feature = "schema", schemars(rename = "ScreenCodec"))]
    #[serde(rename_all = "camelCase")]
    pub enum Codec {
        /// H.265, `hvc1.*`.
        Hevc,
        /// H.264, `avc1.*`.
        H264,
    }

    /// The client's first text frame.
    #[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
    #[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
    #[cfg_attr(feature = "schema", schemars(rename = "ScreenStreamOpen"))]
    #[serde(rename_all = "camelCase")]
    pub struct Open {
        pub ticket: String,
        /// The Block's size on the client, in device pixels, which the frames fit within once
        /// this stream has acted last.
        pub size: ScreenSize,
        /// The codecs the client decodes, preferred first. HEVC when none are named.
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        pub codecs: Vec<Codec>,
        /// Required for window 0 and every view of a kept App window. For any other
        /// individual window this asks for a display of its own, where it keeps
        /// drawing off the person's screen and takes the Block's shape ([`DISPLAY_FEATURE`]).
        /// Like the codec, it's the capture's, chosen by the stream that starts it: a stream that
        /// joins a running capture gets what runs, and learns which from [`Message::Display`].
        ///
        /// [`DISPLAY_FEATURE`]: super::DISPLAY_FEATURE
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        pub own_display: bool,
        /// The client's device pixels per CSS pixel (`devicePixelRatio`), which a window on a
        /// display of its own is drawn at, held between 1 and 4.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub scale: Option<f64>,
        /// Asks for the window's captured surfaces in place of encoded frames, as a client on
        /// the Host's computer that shows them in a layer of its own ([`SURFACES_FEATURE`]). The
        /// Host answers with [`Message::Surfaces`] and sends no [`Message::Format`] or [`FRAME`];
        /// a Host that can't, or a stream the Dispatcher carries, sends frames as usual.
        ///
        /// [`SURFACES_FEATURE`]: super::SURFACES_FEATURE
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        pub surfaces: bool,
        /// Opens the stream to send input ([`INPUT_FEATURE`]) to a window that may be shown
        /// elsewhere, as a command or a tool that clicks in it: its `size` sets the capture's only
        /// when it starts one, so a Block showing the window keeps its size. Control still requires an explicit focus message. It is sent what any
        /// stream is.
        ///
        /// [`INPUT_FEATURE`]: super::INPUT_FEATURE
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        pub input_only: bool,
    }

    /// The Host's first text frame: the window, and the codec of the frames to come. The window
    /// is captured once for all its streams, in the codec the first of them chose; a client that
    /// can't decode it gets [`Message::Error`] instead.
    #[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
    #[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
    #[cfg_attr(feature = "schema", schemars(rename = "ScreenStreamOpened"))]
    #[serde(rename_all = "camelCase")]
    pub struct Opened {
        pub window: Window,
        pub codec: Codec,
    }

    /// The Host's later text frames.
    #[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
    #[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
    #[cfg_attr(feature = "schema", schemars(rename = "ScreenStreamMessage"))]
    #[serde(rename_all = "camelCase", rename_all_fields = "camelCase")]
    pub enum Message {
        /// How the frames that follow are encoded, for the client's `VideoDecoder.configure`.
        /// Sent before the first frame and whenever it changes, and always followed by a
        /// keyframe.
        Format {
            /// A WebCodecs codec string, such as `hvc1.1.6.L120.B0`.
            codec: String,
            /// The coded size, in pixels.
            width: u32,
            height: u32,
            /// The decoder configuration record (`hvcC` or `avcC`), in base64.
            description: String,
        },
        /// The window's title, size in points or scale, at the start and when they change.
        Window {
            title: String,
            width: u32,
            height: u32,
            scale: f64,
        },
        /// The windows managed on the dedicated desktop. A command failure is sent once.
        Desktop {
            windows: Vec<u32>,
            /// Only a live desktop whose helper advertises this can list and open apps.
            #[serde(default, skip_serializing_if = "std::ops::Not::not")]
            can_open_apps: bool,
            #[serde(default, skip_serializing_if = "Option::is_none")]
            error: Option<String>,
        },
        /// Private to the viewer that requested this list. Replaces its previous list.
        Applications {
            items: Vec<Application>,
            #[serde(default, skip_serializing_if = "Option::is_none")]
            error: Option<String>,
        },
        /// The result of this viewer's request to open one listed app.
        ApplicationOpened {
            id: String,
            #[serde(default, skip_serializing_if = "Option::is_none")]
            error: Option<String>,
        },
        /// A private reply to a request for control, or notice that the viewer lost it.
        /// The helper's shared input availability is independent of this viewer's focus.
        Control { focused: bool },
        /// On a desktop only, a click selected a managed window for keyboard input or
        /// cleared that selection. Like control, never replayed or shown to other viewers.
        Keyboard { ready: bool },
        /// The window closed; the Host closes the stream after it ([`CLOSE_CLOSED`]).
        Closed {},
        /// The capture failed; the Host closes the stream after it ([`CLOSE_FAILED`]).
        Error { message: String },
        /// Where the window is captured, when its capture asked for a display of its own: once
        /// it's there or couldn't be, and after each resize. A stream that joins gets the latest
        /// after [`Opened`]. A client must not wait for it: a capture that didn't ask, or an
        /// older Host, never sends one.
        Display(Display),
        /// For a stream that asked for [`Open::surfaces`]: the Mach service on the Host's computer
        /// where the window's surfaces are taken, one per frame, without a copy. The client
        /// subscribes there itself (the messages are `screen/Sources/SurfacePort`'s). Sent once,
        /// soon after [`Opened`]; the stream then carries the window's changes and its end, and
        /// no frames. A client must not wait for it: a Host that can't sends frames instead.
        Surfaces { service: String },
        /// Whether input reaches the window ([`super::INPUT_FEATURE`]): at the start of its
        /// capture and when that changes, and the latest to a stream that joins. Input sent while
        /// it doesn't is dropped; the stream goes on.
        Input(Input),
    }

    /// An app the Mac offers to open on the Virtual Desktop. Only `id` selects it.
    #[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
    #[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
    #[cfg_attr(feature = "schema", schemars(rename = "ScreenApplication"))]
    #[serde(rename_all = "camelCase")]
    pub struct Application {
        /// A single-use UUID from this viewer's latest list.
        pub id: String,
        pub name: String,
        pub bundle_id: String,
    }

    /// Only the Host identifies the viewer. The client supplies no launch options.
    #[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
    #[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
    #[cfg_attr(feature = "schema", schemars(rename = "ScreenApplicationsRequest"))]
    #[serde(deny_unknown_fields)]
    pub struct ApplicationsRequest {}

    /// Select an app by its offered id, never by a client-supplied path or command.
    #[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
    #[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
    #[cfg_attr(feature = "schema", schemars(rename = "ScreenOpenApplication"))]
    #[serde(deny_unknown_fields)]
    pub struct OpenApplication {
        pub id: String,
    }

    /// Whether a window takes input, as `weave-screen` says it.
    #[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
    #[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
    #[cfg_attr(feature = "schema", schemars(rename = "ScreenInput"))]
    #[serde(rename_all = "camelCase")]
    pub struct Input {
        pub available: bool,
        /// Why not, a sentence for the person, as that macOS hasn't allowed the Host's helper
        /// Accessibility.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub reason: Option<String>,
    }

    /// Where a window asked onto a display of its own is captured, as `weave-screen` says it.
    #[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
    #[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
    #[cfg_attr(feature = "schema", schemars(rename = "ScreenDisplay"))]
    #[serde(rename_all = "camelCase")]
    pub struct Display {
        /// The window is on a display of its own, which the fields but `reason` describe; false
        /// when it's captured where it is, and `reason` says why. Not an error: the stream goes
        /// on.
        #[serde(rename = "virtual")]
        pub own: bool,
        /// The display's id on the Host's computer.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub id: Option<u32>,
        /// The display's size in pixels.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub width: Option<u32>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub height: Option<u32>,
        /// Its pixels per point.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub scale: Option<f64>,
        /// The window's size on it, in points.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub window_width: Option<u32>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub window_height: Option<u32>,
        /// Whether the window took the size asked for; when not, the picture is fitted inside
        /// the Block as without a display.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub fitted: Option<bool>,
        /// Why the window is captured where it is, a sentence for the person.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub reason: Option<String>,
    }

    /// The client's text frames after [`Open`].
    #[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
    #[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
    #[cfg_attr(feature = "schema", schemars(rename = "ScreenStreamClientMessage"))]
    #[serde(rename_all = "camelCase", rename_all_fields = "camelCase")]
    pub enum ClientMessage {
        /// The Block's new size, in device pixels, which the frames fit within from then on, and
        /// the client's device pixels per CSS pixel, as in [`Open::scale`].
        Resize {
            width: u32,
            height: u32,
            #[serde(default, skip_serializing_if = "Option::is_none")]
            scale: Option<f64>,
        },
        /// The client's decoder needs a keyframe, as after an error.
        Keyframe {},
        /// A press, release or move of the pointer over the picture ([`INPUT_FEATURE`]).
        ///
        /// [`INPUT_FEATURE`]: super::INPUT_FEATURE
        Pointer(Pointer),
        /// A scroll over the picture.
        Scroll(Scroll),
        /// A key, by where it is on the keyboard.
        Key(Key),
        /// Text, typed into the window a character at a time, whatever the Host's keyboard
        /// layout; a line break is Return. At most [`MAX_TEXT`] characters.
        Text { text: String },
        /// Ask the helper to move this window to the dedicated desktop. Its process
        /// must still own the same window id.
        Bring { window: u32, pid: i32 },
        /// Return one of the windows the person brought, if it still has that owner.
        ReturnWindow { window: u32, pid: i32 },
        /// Fit the managed windows into a grid on this desktop.
        Tile {},
        /// Offset their title bars and use their original sizes where they fit.
        Cascade {},
        /// Return all managed windows to their original displays.
        Restore {},
        /// Request a private list of apps on this Virtual Desktop.
        Applications(ApplicationsRequest),
        /// Open one of the apps offered on this stream.
        OpenApplication(OpenApplication),
        /// Explicitly opt this stream in or out of control. A stream starts view-only.
        Focus { focused: bool },
    }

    /// The most characters one [`ClientMessage::Text`] types.
    pub const MAX_TEXT: usize = 4096;

    /// A pointer event. Positions are fractions of the picture, 0 to 1 from its top left, so
    /// the client needs to know nothing of the window's size; a little outside, as a drag past
    /// the Block's edge, is the edge.
    #[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
    #[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
    #[cfg_attr(feature = "schema", schemars(rename = "ScreenPointer"))]
    #[serde(rename_all = "camelCase")]
    pub struct Pointer {
        pub action: PointerAction,
        pub x: f64,
        pub y: f64,
        /// The left button when none is named.
        #[serde(default, skip_serializing_if = "PointerButton::is_left")]
        pub button: PointerButton,
        /// For a press or release: 1 for a click, 2 for a double click's second, 3 for a
        /// triple's third.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub clicks: Option<u32>,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        pub modifiers: Vec<Modifier>,
    }

    #[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
    #[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
    #[cfg_attr(feature = "schema", schemars(rename = "ScreenPointerAction"))]
    #[serde(rename_all = "camelCase")]
    pub enum PointerAction {
        Down,
        Up,
        /// A move, which is a drag while a button pressed on this window is down.
        Move,
    }

    #[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
    #[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
    #[cfg_attr(feature = "schema", schemars(rename = "ScreenPointerButton"))]
    #[serde(rename_all = "camelCase")]
    pub enum PointerButton {
        #[default]
        Left,
        Right,
        Middle,
    }

    impl PointerButton {
        pub fn is_left(&self) -> bool {
            *self == Self::Left
        }
    }

    /// A modifier key held with an event.
    #[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
    #[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
    #[cfg_attr(feature = "schema", schemars(rename = "ScreenModifier"))]
    #[serde(rename_all = "camelCase")]
    pub enum Modifier {
        Shift,
        Control,
        Option,
        Command,
    }

    /// A scroll at a point of the picture. The distances are fractions of the picture's sides,
    /// so the window's content moves as far across the picture as the client's wheel or finger
    /// moved across the Block, and as a web page's wheel event has them: a positive `dy` scrolls
    /// down, to what is below. At most 10 either way.
    #[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
    #[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
    #[cfg_attr(feature = "schema", schemars(rename = "ScreenScroll"))]
    #[serde(rename_all = "camelCase")]
    pub struct Scroll {
        pub x: f64,
        pub y: f64,
        #[serde(default)]
        pub dx: f64,
        #[serde(default)]
        pub dy: f64,
        /// A touch's or a trackpad's gesture, which apps that animate scrolling want; none for a
        /// wheel.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub phase: Option<ScrollPhase>,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        pub modifiers: Vec<Modifier>,
    }

    #[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
    #[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
    #[cfg_attr(feature = "schema", schemars(rename = "ScreenScrollPhase"))]
    #[serde(rename_all = "camelCase")]
    pub enum ScrollPhase {
        Began,
        Changed,
        Ended,
    }

    /// A key. `code` is a web page's `KeyboardEvent.code`, the key's place on the keyboard
    /// (`KeyA`, `Enter`, `ArrowLeft`); what it types is the Host's keyboard layout's. A key the
    /// Host's computer has no code for is dropped, and so are modifier keys alone, which travel
    /// as `modifiers`. Text is [`ClientMessage::Text`].
    #[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
    #[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
    #[cfg_attr(feature = "schema", schemars(rename = "ScreenKey"))]
    #[serde(rename_all = "camelCase")]
    pub struct Key {
        pub action: KeyAction,
        pub code: String,
        /// A key held down, repeating.
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        pub repeat: bool,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        pub modifiers: Vec<Modifier>,
    }

    #[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
    #[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
    #[cfg_attr(feature = "schema", schemars(rename = "ScreenKeyAction"))]
    #[serde(rename_all = "camelCase")]
    pub enum KeyAction {
        Down,
        Up,
        /// Down, then up.
        Press,
    }
}
