//! The Mac's layers: the subscription to a helper's surfaces, the thread that takes them, and the
//! layer tree over the web view ([`super`]).

use std::collections::HashMap;
use std::ffi::CString;
use std::ffi::c_void;
use std::sync::Arc;
use std::sync::Mutex;
use std::sync::PoisonError;
use std::sync::atomic::AtomicBool;
use std::sync::atomic::AtomicU64;
use std::sync::atomic::Ordering;
use std::time::Duration;
use std::time::Instant;

use objc2::msg_send;
use objc2::rc::Retained;
use objc2::rc::autoreleasepool;
use objc2::runtime::AnyObject;
use objc2_core_foundation::CGPoint;
use objc2_core_foundation::CGRect;
use objc2_core_foundation::CGSize;
use objc2_core_graphics::CGColor;
use objc2_quartz_core::CALayer;
use objc2_quartz_core::CATransaction;
use tauri::AppHandle;
use tauri::Manager as _;
use tauri::ipc::Channel;
use weave_host_protocol::screens::stream::Message;

use super::Frames;
use super::LayerEvent;
use super::Place;
use super::Rect;

/// The window the page is in.
const WINDOW: &str = "main";

/// How often a layer tells the page what it showed.
const SHOWN_EVERY: Duration = Duration::from_secs(1);

/// Above everything WebKit puts in the web view's layer.
const ABOVE_THE_PAGE: f64 = 1_000.0;

/// The helper's name (ScreenCore/SurfaceHold.swift) includes an unpredictable suffix. Even a
/// correctly shaped name is usable only after a local stream has advertised it. Never log it.
fn helper_service(name: &str) -> bool {
    let Some(rest) = name.strip_prefix("com.veezee.weave.screen.surfaces.") else {
        return false;
    };
    let Some((ids, nonce)) = rest.rsplit_once('.') else {
        return false;
    };
    let positive = |id: &str| !id.starts_with('0') && id.bytes().all(|c| c.is_ascii_digit());
    let (pid, capture) = ids
        .split_once('.')
        .map_or((ids, None), |(pid, capture)| (pid, Some(capture)));
    positive(pid)
        && pid.parse::<i32>().is_ok()
        && capture.is_none_or(|id| positive(id) && id.parse::<u32>().is_ok())
        && nonce.len() == 32
        && nonce
            .bytes()
            .all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c))
}

/// A single capture can serve several Blocks. A layer belongs to one stream,
/// even when two viewers subscribe to the very same Mach service.
#[derive(Default)]
pub struct Layers {
    next: AtomicU64,
    streams: Mutex<HashMap<String, Stream>>,
}

struct Stream {
    service: String,
    slot: Option<Slot>,
}

struct Slot {
    id: u64,
    open: Option<Open>,
}

/// Only the local Host's screen relay holds one of these. Its private Mach
/// service name never reaches the web view, even when the name is invalid.
pub(crate) struct Offer<'a> {
    layers: &'a Layers,
    handle: Option<String>,
}

impl Offer<'_> {
    /// Keep the wire shape the page already understands. An empty handle
    /// makes the page fall back to encoded video on this same connection.
    pub(crate) fn rewrite(&mut self, text: &str) -> Option<String> {
        match serde_json::from_str::<Message>(text).ok()? {
            Message::Surfaces { service } => {
                self.revoke();
                if helper_service(&service)
                    && let Ok(handle) = crate::terminals::random_key()
                {
                    lock(&self.layers.streams).insert(
                        handle.clone(),
                        Stream {
                            service,
                            slot: None,
                        },
                    );
                    self.handle = Some(handle);
                }
                let handle = self.handle.as_deref().unwrap_or_default();
                Some(serde_json::json!({"surfaces": {"service": handle}}).to_string())
            }
            // A FORMAT switches this viewer to the encoded path. Revoke the
            // layer before forwarding it or a terminal event to the page.
            Message::Format { .. } | Message::Closed {} | Message::Error { .. } => {
                self.revoke();
                None
            }
            _ => None,
        }
    }

    fn revoke(&mut self) {
        if let Some(handle) = self.handle.take() {
            // Drop the tree outside the lock. The main thread may detach it immediately.
            let _ended = lock(&self.layers.streams).remove(&handle);
        }
    }
}

impl Drop for Offer<'_> {
    fn drop(&mut self) {
        self.revoke();
    }
}

/// A pending open occupies a slot until installed, including across awaits. Drop also covers
/// cancellation and a page reload while WebKit was making the layer.
struct Opening<'a> {
    layers: &'a Layers,
    id: u64,
    installed: bool,
}

impl Drop for Opening<'_> {
    fn drop(&mut self) {
        if !self.installed {
            self.layers.close(self.id);
        }
    }
}

struct Open {
    _receive: Receive,
    mounted: Mounted,
    stopped: Arc<AtomicBool>,
}

impl Drop for Open {
    fn drop(&mut self) {
        self.stopped.store(true, Ordering::Release);
    }
}

/// The receive right wakes the reader when destroyed, even on a failed or canceled open.
struct Receive(ffi::mach_port_t);

impl Drop for Receive {
    fn drop(&mut self) {
        destroy(self.0);
    }
}

struct Mounted {
    tree: Tree,
    window: tauri::WebviewWindow,
}

impl Drop for Mounted {
    fn drop(&mut self) {
        self.tree.remove_on_main(&self.window);
    }
}

impl Layers {
    pub(crate) fn offer(&self) -> Offer<'_> {
        Offer {
            layers: self,
            handle: None,
        }
    }

    /// A resize may ask for a fresh subscription while the last is opening.
    /// Replace this stream's slot and reject the old completion by id.
    fn reserve(&self, handle: &str) -> Result<(Opening<'_>, String), String> {
        let mut streams = lock(&self.streams);
        let stream = streams
            .get_mut(handle)
            .ok_or("No local screen stream offered a layer.")?;
        let id = self.next.fetch_add(1, Ordering::Relaxed);
        let service = stream.service.clone();
        let previous = stream.slot.replace(Slot { id, open: None });
        drop(streams);
        drop(previous);
        Ok((
            Opening {
                layers: self,
                id,
                installed: false,
            },
            service,
        ))
    }

    /// Subscribes to the surfaces offered by this Mac's Host and makes a layer for them,
    /// hidden until the page places it. No view takes focus or intercepts the page's input.
    pub async fn open(
        self: &Arc<Self>,
        app: &AppHandle,
        handle: &str,
        events: Channel<LayerEvent>,
    ) -> Result<u64, String> {
        let (mut opening, name) = self.reserve(handle)?;
        let id = opening.id;
        let window = app
            .get_webview_window(WINDOW)
            .ok_or("the app has no window to draw in")?;
        let receive = tokio::task::spawn_blocking(move || subscribe(&name))
            .await
            .map_err(|_| "couldn't subscribe to the screen helper")??;
        let (made, tree) = tokio::sync::oneshot::channel();
        let owner = window.clone();
        window
            .with_webview(move |webview| {
                // SAFETY: on the main thread, where Tauri runs this, inner is the WKWebView.
                let tree = unsafe { Tree::new(webview.inner()) };
                let _ = made.send(tree.map(|tree| Mounted {
                    tree,
                    window: owner,
                }));
            })
            .map_err(|error| error.to_string())?;
        let mounted = tree.await.map_err(|_| "the window went away")??;
        let picture = mounted.tree.clone();
        let stopped = Arc::new(AtomicBool::new(false));
        let stop = Arc::clone(&stopped);
        let port = receive.0;
        let layers = Arc::downgrade(self);
        let mut streams = lock(&self.streams);
        let slot = streams
            .get_mut(handle)
            .and_then(|stream| stream.slot.as_mut())
            .filter(|slot| slot.id == id)
            .ok_or("the local screen stream closed")?;
        std::thread::Builder::new()
            .name("weave-screen-layer".to_owned())
            .spawn(move || {
                take(port, &picture, &events, &stop);
                if let Some(layers) = layers.upgrade()
                    && layers.close(id)
                {
                    let _ = events.send(LayerEvent::Ended);
                }
            })
            .map_err(|error| format!("couldn't start taking surfaces: {error}"))?;
        slot.open = Some(Open {
            _receive: receive,
            mounted,
            stopped,
        });
        opening.installed = true;
        Ok(id)
    }

    /// Places layer `id` as the page says.
    pub fn place(&self, app: &AppHandle, id: u64, place: Place) -> Result<(), String> {
        let tree = lock(&self.streams)
            .values()
            .filter_map(|stream| stream.slot.as_ref())
            .find(|slot| slot.id == id)
            .and_then(|slot| slot.open.as_ref())
            .map(|open| open.mounted.tree.clone())
            .ok_or("no such layer")?;
        let window = app
            .get_webview_window(WINDOW)
            .ok_or("the app has no window to draw in")?;
        window
            .with_webview(move |webview| {
                // SAFETY: as in open.
                unsafe { tree.place(webview.inner(), &place) };
            })
            .map_err(|error| error.to_string())
    }

    /// Drop the layer outside the lock. Detaching it can run on the main thread immediately.
    pub fn close(&self, id: u64) -> bool {
        let ended = lock(&self.streams)
            .values_mut()
            .find(|stream| stream.slot.as_ref().is_some_and(|slot| slot.id == id))
            .and_then(|stream| stream.slot.take());
        ended.is_some()
    }

    pub fn close_all(&self) {
        let _ended = std::mem::take(&mut *lock(&self.streams));
    }
}

fn lock<T>(mutex: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

/// A layer's tree: `root` fills the web view's layer, above the page, with its geometry from the
/// top left; `clip` is the Block's box, rounded and masked to the `pieces` that show; `picture`
/// is the window, letterboxed in it.
#[derive(Clone)]
struct Tree {
    root: Retained<CALayer>,
    clip: Retained<CALayer>,
    picture: Retained<CALayer>,
    mask: Retained<CALayer>,
}

// SAFETY: Core Animation's layers are safe to use from any thread, each change in a transaction:
// the tree is built and placed on the main thread, and the thread that takes surfaces only sets
// `picture`'s contents, in transactions of its own.
unsafe impl Send for Tree {}

impl Tree {
    /// A tree in `webview`'s layer, hidden.
    ///
    /// # Safety
    ///
    /// On the main thread, with `webview` a WKWebView.
    unsafe fn new(webview: *mut c_void) -> Result<Self, String> {
        if webview.is_null() {
            return Err("the window has no web view".to_owned());
        }
        // SAFETY: the caller's.
        let webview: &AnyObject = unsafe { &*webview.cast::<AnyObject>() };
        // SAFETY: `layer` is NSView's, returning its layer or nil.
        let host: Option<Retained<CALayer>> = unsafe { msg_send![webview, layer] };
        let host = host.ok_or("the web view has no layer")?;
        let root = CALayer::new();
        let clip = CALayer::new();
        let picture = CALayer::new();
        let mask = CALayer::new();
        transaction(|| {
            root.setZPosition(ABOVE_THE_PAGE);
            root.setFrame(host.bounds());
            host.addSublayer(&root);
            // The page's coordinates go down from its top.
            if !root.contentsAreFlipped() {
                root.setGeometryFlipped(true);
            }
            clip.setHidden(true);
            clip.setMasksToBounds(true);
            root.addSublayer(&clip);
            clip.addSublayer(&picture);
            // SAFETY: `mask` is a layer of no other tree.
            unsafe { clip.setMask(Some(&mask)) };
        });
        Ok(Self {
            root,
            clip,
            picture,
            mask,
        })
    }

    /// Places the tree as the page says.
    ///
    /// # Safety
    ///
    /// On the main thread, with `webview` the WKWebView the tree is in.
    unsafe fn place(&self, webview: *mut c_void, place: &Place) {
        let zoom = if webview.is_null() {
            1.0
        } else {
            // SAFETY: the caller's; `pageZoom` is WKWebView's.
            let webview: &AnyObject = unsafe { &*webview.cast::<AnyObject>() };
            let zoom: f64 = unsafe { msg_send![webview, pageZoom] };
            zoom
        };
        let host = self.root.superlayer();
        let height = host.as_ref().map_or(0.0, |host| host.bounds().size.height);
        let frames = Frames::of(place, zoom, super::top_inset(height, place.viewport, zoom));
        transaction(|| {
            if let Some(host) = &host {
                self.root.setFrame(host.bounds());
            }
            self.clip.setHidden(!frames.visible);
            if !frames.visible {
                return;
            }
            self.clip.setFrame(cg(frames.frame));
            self.clip.setCornerRadius(frames.radius);
            self.picture.setFrame(cg(frames.picture));
            self.mask.setFrame(cg(Rect {
                x: 0.0,
                y: 0.0,
                ..frames.frame
            }));
            // SAFETY: `setSublayers:` takes nil to remove them all.
            unsafe { self.mask.setSublayers(None) };
            let opaque = CGColor::new_srgb(0.0, 0.0, 0.0, 1.0);
            for piece in &frames.pieces {
                let shows = CALayer::new();
                shows.setBackgroundColor(Some(&opaque));
                shows.setFrame(cg(*piece));
                self.mask.addSublayer(&shows);
            }
        });
    }

    /// Takes the tree out of the web view, on the main thread.
    fn remove_on_main(&self, window: &tauri::WebviewWindow) {
        let tree = self.clone();
        // A method, so the closure takes the whole tree, which is `Send`, not its fields.
        let _ = window.run_on_main_thread(move || tree.remove());
    }

    fn remove(&self) {
        transaction(|| self.root.removeFromSuperlayer());
    }

    /// Shows `surface`: from the thread that takes them.
    fn show(&self, surface: &Surface) {
        // SAFETY: an IOSurfaceRef is an object, toll-free bridged to IOSurface, which a layer
        // takes as its contents and retains.
        let contents: &AnyObject = unsafe { &*surface.0.cast::<AnyObject>() };
        transaction(|| unsafe { self.picture.setContents(Some(contents)) });
    }
}

/// `change` in a transaction of its own, with no implicit animation: on the thread that takes
/// surfaces, which has no run loop to commit one for it, and on the main thread so the layer
/// moves with the page at once.
fn transaction(change: impl FnOnce()) {
    CATransaction::begin();
    CATransaction::setDisableActions(true);
    change();
    CATransaction::commit();
}

fn cg(rect: Rect) -> CGRect {
    CGRect {
        origin: CGPoint {
            x: rect.x,
            y: rect.y,
        },
        size: CGSize {
            width: rect.width.max(0.0),
            height: rect.height.max(0.0),
        },
    }
}

/// Looks `service` up and subscribes: the receive right the surfaces come to.
fn subscribe(service: &str) -> Result<Receive, String> {
    if !helper_service(service) {
        return Err("invalid screen helper service".to_owned());
    }
    let name = CString::new(service).map_err(|_| "the service's name has a NUL in it")?;
    let task = ffi::task();
    let mut port: ffi::mach_port_t = 0;
    // SAFETY: the name is NUL-terminated and `port` is written only on success.
    let kr = unsafe { ffi::bootstrap_look_up(ffi::bootstrap(), name.as_ptr(), &mut port) };
    if kr != ffi::KERN_SUCCESS {
        return Err(format!(
            "the screen helper is unavailable on this Mac ({kr})"
        ));
    }
    let mut receive: ffi::mach_port_t = 0;
    // SAFETY: allocates a receive right in this task.
    let kr = unsafe { ffi::mach_port_allocate(task, ffi::MACH_PORT_RIGHT_RECEIVE, &mut receive) };
    if kr != ffi::KERN_SUCCESS {
        // SAFETY: the send right `bootstrap_look_up` gave.
        unsafe { ffi::mach_port_deallocate(task, port) };
        return Err(format!("couldn't make a port ({kr})"));
    }
    let mut message = ffi::Subscribe {
        header: ffi::Header {
            bits: ffi::MACH_MSG_TYPE_COPY_SEND | ffi::MACH_MSGH_BITS_COMPLEX,
            size: size_of::<ffi::Subscribe>() as u32,
            remote: port,
            local: 0,
            voucher: 0,
            id: ffi::WSP_SUBSCRIBE,
        },
        count: 1,
        port: ffi::PortDescriptor::new(receive, ffi::MACH_MSG_TYPE_MAKE_SEND),
    };
    // SAFETY: a complete message of its stated size, sent with a timeout.
    let kr = unsafe {
        ffi::mach_msg(
            &mut message.header,
            ffi::MACH_SEND_MSG | ffi::MACH_SEND_TIMEOUT,
            message.header.size,
            0,
            0,
            1_000,
            0,
        )
    };
    // SAFETY: the send right `bootstrap_look_up` gave.
    unsafe { ffi::mach_port_deallocate(task, port) };
    if kr != ffi::KERN_SUCCESS {
        destroy(receive);
        return Err(format!("couldn't subscribe to the screen helper ({kr})"));
    }
    Ok(Receive(receive))
}

/// Gives up a receive right, which ends the thread waiting on it and tells the helper.
fn destroy(receive: ffi::mach_port_t) {
    // SAFETY: a receive right this task holds.
    unsafe {
        ffi::mach_port_mod_refs(ffi::task(), receive, ffi::MACH_PORT_RIGHT_RECEIVE, -1);
    }
}

/// A surface this process holds a reference to.
struct Surface(*mut c_void);

impl Drop for Surface {
    fn drop(&mut self) {
        // SAFETY: the reference `IOSurfaceLookupFromMachPort` gave.
        unsafe { ffi::CFRelease(self.0) };
    }
}

/// What came on a layer's port.
enum Got {
    Surface {
        surface: Surface,
        sequence: u64,
        captured: u64,
    },
    Nothing,
    Ended,
}

/// The next surface on `receive`, waiting for one unless `wait` is false.
fn next(receive: ffi::mach_port_t, wait: bool) -> Got {
    loop {
        let mut received = ffi::Received::default();
        let (option, timeout) = if wait {
            (ffi::MACH_RCV_MSG, 0)
        } else {
            (ffi::MACH_RCV_MSG | ffi::MACH_RCV_TIMEOUT, 0)
        };
        // SAFETY: a buffer of the size given.
        let kr = unsafe {
            ffi::mach_msg(
                &mut received.message.header,
                option,
                0,
                size_of::<ffi::Received>() as u32,
                receive,
                timeout,
                0,
            )
        };
        match kr {
            ffi::KERN_SUCCESS => {}
            ffi::MACH_RCV_TIMED_OUT => return Got::Nothing,
            ffi::MACH_RCV_TOO_LARGE => continue,
            _ => return Got::Ended,
        }
        let message = &mut received.message;
        if !message.is_surface() {
            // SAFETY: a message just received, whose rights this frees.
            unsafe { ffi::mach_msg_destroy(&mut received.message.header) };
            continue;
        }
        // SAFETY: the port descriptor's send right, which this gives up after.
        let surface = unsafe { ffi::IOSurfaceLookupFromMachPort(message.port.name) };
        // SAFETY: release every right in the received message after taking our own reference.
        unsafe { ffi::mach_msg_destroy(&mut message.header) };
        if surface.is_null() {
            continue;
        }
        return Got::Surface {
            surface: Surface(surface),
            sequence: message.sequence,
            captured: message.captured,
        };
    }
}

/// Its own thread: takes the surfaces on `receive` until it's destroyed, showing the newest of
/// those waiting each time, and tells the page their size and, about once a second, how many it
/// showed.
fn take(
    receive: ffi::mach_port_t,
    tree: &Tree,
    events: &Channel<LayerEvent>,
    stopped: &AtomicBool,
) {
    let clock = Clock::new();
    let mut size = (0, 0);
    let mut last = 0u64;
    let mut shown = 0u32;
    let mut missed = 0u64;
    let mut latency = 0.0;
    let mut since = Instant::now();
    while !stopped.load(Ordering::Acquire) {
        let Got::Surface {
            mut surface,
            mut sequence,
            mut captured,
        } = next(receive, true)
        else {
            break;
        };
        // The newest of those waiting: the others are already late.
        while let Got::Surface {
            surface: newer,
            sequence: newer_sequence,
            captured: newer_captured,
        } = next(receive, false)
        {
            surface = newer;
            sequence = newer_sequence;
            captured = newer_captured;
        }
        if stopped.load(Ordering::Acquire) {
            break;
        }
        // This thread has no run loop to drain Core Animation's autoreleased objects.
        autoreleasepool(|_| tree.show(&surface));
        // SAFETY: a surface this process holds.
        let now = unsafe {
            (
                ffi::IOSurfaceGetWidth(surface.0),
                ffi::IOSurfaceGetHeight(surface.0),
            )
        };
        drop(surface);
        if now != size {
            size = now;
            if events
                .send(LayerEvent::Picture {
                    width: u32::try_from(now.0).unwrap_or(u32::MAX),
                    height: u32::try_from(now.1).unwrap_or(u32::MAX),
                })
                .is_err()
            {
                break;
            }
        }
        if last > 0 {
            missed = missed.saturating_add(sequence.saturating_sub(last).saturating_sub(1));
        }
        last = sequence;
        shown += 1;
        if captured > 0 {
            latency += clock.micros().saturating_sub(captured) as f64 / 1_000.0;
        }
        if since.elapsed() >= SHOWN_EVERY {
            if events
                .send(LayerEvent::Shown {
                    frames: shown,
                    missed,
                    latency_ms: latency / f64::from(shown.max(1)),
                })
                .is_err()
            {
                break;
            }
            shown = 0;
            missed = 0;
            latency = 0.0;
            since = Instant::now();
        }
    }
}

/// The host clock in microseconds, as the helper stamps a frame's capture.
struct Clock {
    numer: u64,
    denom: u64,
}

impl Clock {
    fn new() -> Self {
        let mut info = ffi::Timebase::default();
        // SAFETY: fills `info`.
        unsafe { ffi::mach_timebase_info(&mut info) };
        Self {
            numer: u64::from(info.numer.max(1)),
            denom: u64::from(info.denom.max(1)),
        }
    }

    fn micros(&self) -> u64 {
        // SAFETY: no arguments.
        let ticks = unsafe { ffi::mach_absolute_time() };
        (u128::from(ticks) * u128::from(self.numer) / u128::from(self.denom) / 1_000) as u64
    }
}

/// Mach, IOSurface and CoreFoundation, as far as the local path needs them.
#[allow(non_camel_case_types)]
mod ffi {
    use std::ffi::c_char;
    use std::ffi::c_void;

    pub type mach_port_t = u32;
    pub type kern_return_t = i32;

    pub const KERN_SUCCESS: kern_return_t = 0;
    pub const MACH_SEND_MSG: i32 = 0x1;
    pub const MACH_RCV_MSG: i32 = 0x2;
    pub const MACH_SEND_TIMEOUT: i32 = 0x10;
    pub const MACH_RCV_TIMEOUT: i32 = 0x100;
    pub const MACH_RCV_TIMED_OUT: kern_return_t = 0x1000_4003;
    pub const MACH_RCV_TOO_LARGE: kern_return_t = 0x1000_4004;
    pub const MACH_MSGH_BITS_COMPLEX: u32 = 0x8000_0000;
    pub const MACH_MSG_TYPE_PORT_SEND: u32 = 17;
    pub const MACH_MSG_TYPE_COPY_SEND: u32 = 19;
    pub const MACH_MSG_TYPE_MAKE_SEND: u32 = 20;
    pub const MACH_MSG_PORT_DESCRIPTOR: u32 = 0;
    pub const MACH_PORT_RIGHT_RECEIVE: u32 = 1;

    /// `SurfacePort.h`'s message ids.
    pub const WSP_SUBSCRIBE: i32 = 0x7773_7562;
    pub const WSP_SURFACE: i32 = 0x7773_7266;

    #[repr(C)]
    #[derive(Clone, Copy, Default)]
    pub struct Header {
        pub bits: u32,
        pub size: u32,
        pub remote: mach_port_t,
        pub local: mach_port_t,
        pub voucher: mach_port_t,
        pub id: i32,
    }

    /// `mach_msg_port_descriptor_t`: the name, a pad, then a word of a 16-bit pad, the
    /// disposition's 8 bits and the type's 8, low bits first.
    #[repr(C)]
    #[derive(Clone, Copy, Default)]
    pub struct PortDescriptor {
        pub name: mach_port_t,
        pub pad: u32,
        pub word: u32,
    }

    impl PortDescriptor {
        pub fn new(name: mach_port_t, disposition: u32) -> Self {
            Self {
                name,
                pad: 0,
                word: (disposition & 0xff) << 16 | (MACH_MSG_PORT_DESCRIPTOR & 0xff) << 24,
            }
        }

        pub fn kind(&self) -> u32 {
            self.word >> 24
        }
    }

    /// `wsp_subscribe_message`.
    #[repr(C)]
    pub struct Subscribe {
        pub header: Header,
        pub count: u32,
        pub port: PortDescriptor,
    }

    /// `wsp_surface_message`.
    #[repr(C)]
    #[derive(Default)]
    pub struct SurfaceMessage {
        pub header: Header,
        pub count: u32,
        pub port: PortDescriptor,
        pub sequence: u64,
        pub captured: u64,
    }

    impl SurfaceMessage {
        pub fn is_surface(&self) -> bool {
            self.header.id == WSP_SURFACE
                && self.header.size as usize == size_of::<Self>()
                && self.header.bits & MACH_MSGH_BITS_COMPLEX != 0
                && self.count == 1
                && self.port.kind() == MACH_MSG_PORT_DESCRIPTOR
                && self.port.word >> 16 & 0xff == MACH_MSG_TYPE_PORT_SEND
                && !matches!(self.port.name, 0 | u32::MAX)
        }
    }

    /// A surface message and room for the largest trailer.
    #[repr(C)]
    pub struct Received {
        pub message: SurfaceMessage,
        pub trailer: [u8; 128],
    }

    impl Default for Received {
        fn default() -> Self {
            Self {
                message: SurfaceMessage::default(),
                trailer: [0; 128],
            }
        }
    }

    // The C layouts, which `SurfacePort.h` defines.
    const _: () = assert!(size_of::<Header>() == 24);
    const _: () = assert!(size_of::<Subscribe>() == 40);
    const _: () = assert!(size_of::<SurfaceMessage>() == 56);
    const _: () = assert!(std::mem::offset_of!(SurfaceMessage, sequence) == 40);

    #[repr(C)]
    #[derive(Default)]
    pub struct Timebase {
        pub numer: u32,
        pub denom: u32,
    }

    unsafe extern "C" {
        static bootstrap_port: mach_port_t;
        static mach_task_self_: mach_port_t;
        pub fn bootstrap_look_up(
            bootstrap: mach_port_t,
            name: *const c_char,
            service: *mut mach_port_t,
        ) -> kern_return_t;
        pub fn mach_port_allocate(
            task: mach_port_t,
            right: u32,
            name: *mut mach_port_t,
        ) -> kern_return_t;
        pub fn mach_port_deallocate(task: mach_port_t, name: mach_port_t) -> kern_return_t;
        pub fn mach_port_mod_refs(
            task: mach_port_t,
            name: mach_port_t,
            right: u32,
            delta: i32,
        ) -> kern_return_t;
        pub fn mach_msg(
            message: *mut Header,
            option: i32,
            send_size: u32,
            receive_size: u32,
            receive: mach_port_t,
            timeout: u32,
            notify: mach_port_t,
        ) -> kern_return_t;
        pub fn mach_msg_destroy(message: *mut Header);
        pub fn mach_absolute_time() -> u64;
        pub fn mach_timebase_info(info: *mut Timebase) -> kern_return_t;
    }

    #[link(name = "IOSurface", kind = "framework")]
    unsafe extern "C" {
        pub fn IOSurfaceLookupFromMachPort(port: mach_port_t) -> *mut c_void;
        pub fn IOSurfaceGetWidth(surface: *mut c_void) -> usize;
        pub fn IOSurfaceGetHeight(surface: *mut c_void) -> usize;
    }

    #[link(name = "CoreFoundation", kind = "framework")]
    unsafe extern "C" {
        pub fn CFRelease(object: *const c_void);
    }

    /// This task's port.
    pub fn task() -> mach_port_t {
        // SAFETY: set once by the system before `main`.
        unsafe { mach_task_self_ }
    }

    /// The login session's bootstrap port.
    pub fn bootstrap() -> mach_port_t {
        // SAFETY: as `task`.
        unsafe { bootstrap_port }
    }
}

#[cfg(test)]
mod tests {
    use super::Layers;
    use super::ffi;
    use super::helper_service;

    // Synthetic names only. Nothing in these tests contacts launchd or opens a capture.
    const SERVICE: &str = "com.veezee.weave.screen.surfaces.77.1.0123456789abcdef0123456789abcdef";

    fn advertise(offer: &mut super::Offer<'_>) -> String {
        let message = serde_json::json!({"surfaces":{"service": SERVICE}}).to_string();
        let forwarded = offer.rewrite(&message).expect("a local layer handle");
        assert!(!forwarded.contains(SERVICE));
        let super::Message::Surfaces { service } =
            serde_json::from_str(&forwarded).expect("a screen stream message")
        else {
            panic!("expected a surfaces message");
        };
        assert_eq!(service.len(), 64);
        service
    }

    #[test]
    fn a_port_descriptor_is_laid_out_as_mach_has_it() {
        let port = ffi::PortDescriptor::new(7, ffi::MACH_MSG_TYPE_MAKE_SEND);
        assert_eq!(port.word, 20 << 16);
        assert_eq!(port.kind(), ffi::MACH_MSG_PORT_DESCRIPTOR);
    }

    #[test]
    fn only_a_complete_surface_with_a_send_right_is_accepted() {
        let mut message = ffi::SurfaceMessage {
            header: ffi::Header {
                id: ffi::WSP_SURFACE,
                bits: ffi::MACH_MSGH_BITS_COMPLEX,
                size: size_of::<ffi::SurfaceMessage>() as u32,
                ..Default::default()
            },
            count: 1,
            port: ffi::PortDescriptor::new(7, ffi::MACH_MSG_TYPE_PORT_SEND),
            ..Default::default()
        };
        assert!(message.is_surface());
        message.header.size -= 1;
        assert!(!message.is_surface());
        message.header.size += 1;
        message.port = ffi::PortDescriptor::new(7, ffi::MACH_MSG_TYPE_MAKE_SEND);
        assert!(!message.is_surface());
        message.port = ffi::PortDescriptor::new(0, ffi::MACH_MSG_TYPE_PORT_SEND);
        assert!(!message.is_surface());
    }

    #[test]
    fn the_helper_requires_canonical_ids_and_a_lowercase_nonce() {
        assert!(helper_service(SERVICE));
        assert!(helper_service(&SERVICE.replace(".77.1.", ".77.")));
        for name in [
            "com.veezee.weave.screen.surfaces.77.1".to_owned(),
            SERVICE.replace("weave.screen", "another.screen"),
            SERVICE.replace(".77.", ".0."),
            SERVICE.replace(".77.", ".+77."),
            SERVICE.replace(".77.", ".2147483648."),
            SERVICE.replace(".1.", ".01."),
            SERVICE.replace(".1.", ".4294967296."),
            SERVICE.replace(".1.", ".1.2."),
            SERVICE.replace("abc", "ABC"),
            SERVICE.replace("abc", "ghz"),
            SERVICE[..SERVICE.len() - 1].to_owned(),
            format!("{SERVICE}0"),
            format!("{SERVICE}\0"),
        ] {
            assert!(!helper_service(&name));
        }
    }

    #[test]
    fn only_a_live_local_screen_offer_can_reserve_a_layer() {
        let layers = Layers::default();
        assert!(layers.reserve(SERVICE).is_err());
        let mut offer = layers.offer();
        assert!(
            offer
                .rewrite(&format!(r#"{{"title":"{SERVICE}"}}"#))
                .is_none()
        );
        let invalid = offer.rewrite(r#"{"surfaces":{"service":"arbitrary"}}"#);
        assert_eq!(invalid.as_deref(), Some(r#"{"surfaces":{"service":""}}"#));
        assert!(layers.reserve("").is_err());
        let handle = advertise(&mut offer);
        // Neither the raw service nor a different handle gives access.
        assert!(layers.reserve(SERVICE).is_err());
        assert!(layers.reserve(&format!("{handle}0")).is_err());
        let (opening, service) = layers.reserve(&handle).expect("reserved");
        assert_eq!(service, SERVICE);
        drop(opening);
        let (retry, _) = layers.reserve(&handle).expect("retry a canceled open");
        drop(offer);
        assert!(!layers.close(retry.id));
        assert!(layers.reserve(&handle).is_err());
    }

    #[test]
    fn replacing_a_pending_layer_and_disconnecting_only_affect_that_viewer() {
        let layers = Layers::default();
        let mut first = layers.offer();
        let mut second = layers.offer();
        let a = advertise(&mut first);
        let b = advertise(&mut second);
        assert_ne!(a, b);
        let (old, _) = layers.reserve(&a).expect("first viewer");
        let (other, _) = layers.reserve(&b).expect("second viewer");
        let (fresh, _) = layers.reserve(&a).expect("resize before open finished");
        assert!(!layers.close(old.id));
        drop(old);
        assert!(layers.close(fresh.id));
        let (next, _) = layers.reserve(&a).expect("a later resize");
        drop(first);
        assert!(!layers.close(next.id));
        assert!(layers.reserve(&a).is_err());
        assert!(layers.close(other.id));
        assert!(layers.reserve(&b).is_ok());
    }

    #[test]
    fn encoded_fallback_or_an_end_revokes_the_native_offer_before_socket_close() {
        let layers = Layers::default();
        for end in [
            r#"{"format":{"codec":"avc1","width":2,"height":2,"description":""}}"#,
            r#"{"closed":{}}"#,
            r#"{"error":{"message":"capture stopped"}}"#,
        ] {
            let mut offer = layers.offer();
            let handle = advertise(&mut offer);
            assert!(offer.rewrite(r#"{"control":{"focused":false}}"#).is_none());
            let (opening, _) = layers.reserve(&handle).expect("still offered");
            assert!(offer.rewrite(end).is_none());
            assert!(layers.reserve(&handle).is_err());
            assert!(!layers.close(opening.id));
        }
    }

    #[test]
    fn a_reload_invalidates_pending_opens_and_old_streams() {
        let layers = Layers::default();
        let mut before = layers.offer();
        let old = advertise(&mut before);
        let (opening, _) = layers.reserve(&old).expect("reserved");
        layers.close_all();
        assert!(layers.reserve(&old).is_err());
        let mut after = layers.offer();
        let new = advertise(&mut after);
        drop(before);
        assert!(!layers.close(opening.id));
        assert!(layers.reserve(&old).is_err());
        assert!(layers.reserve(&new).is_ok());
    }
}
