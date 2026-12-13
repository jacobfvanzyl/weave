//! A fake `weave-screen`, for tests: the serving helper's contract with made-up windows and
//! frames, each capture on a thread of its own (`AGENTS.md` says what it does, and
//! `WEAVE_FAKE_SCREEN_DIR` how a test steers it).

mod app_windows;

use std::collections::HashMap;
use std::io::BufRead as _;
use std::io::Write as _;
use std::path::Path;
use std::path::PathBuf;
use std::process::ExitCode;
use std::sync::mpsc;
use std::time::Duration;

use serde_json::Value;
use serde_json::json;

use app_windows::AppWindows;
use app_windows::owner;

/// The directory it logs to and takes orders from.
const DIR_VARIABLE: &str = "WEAVE_FAKE_SCREEN_DIR";

const FORMAT: u8 = 0x01;
const FRAME: u8 = 0x02;
const EVENT: u8 = 0x03;
const END: u8 = 0x04;
const REPLY: u8 = 0x05;

/// The window whose capture floods, and the one that won't stop.
const FLOOD: u32 = 2;
const STUBBORN: u32 = 3;
/// How many deltas the flood sends, and how large each is.
const FLOOD_FRAMES: u64 = 300;
const FLOOD_BYTES: usize = 64 * 1024;
/// How often it looks for orders while it's quiet.
const POLL: Duration = Duration::from_millis(10);
/// How long it takes to stop when told to linger, as a helper putting its window back from a
/// display of its own does: longer than the Host waits for one without a display, and shorter
/// than it waits for one with.
const LINGER: Duration = Duration::from_secs(3);
/// The points macOS keeps for the menu bar atop a display.
const MENU_BAR: u64 = 30;

fn main() -> ExitCode {
    let dir = std::env::var_os(DIR_VARIABLE).map(PathBuf::from);
    let args: Vec<String> = std::env::args().skip(1).collect();
    let denied = dir
        .as_deref()
        .is_some_and(|dir| dir.join("denied").exists());
    match args.first().map(String::as_str) {
        Some("serve") => serve(dir),
        Some("permissions") => {
            println!(
                "{}",
                json!({"screenRecording": !denied, "accessibility": false})
            );
            ExitCode::SUCCESS
        }
        _ => {
            eprintln!("usage: weave-fake-screen serve | permissions");
            ExitCode::from(2)
        }
    }
}

/// `serve`: lists, and runs each capture on a thread of its own, until stdin closes and every
/// capture has stopped.
fn serve(dir: Option<PathBuf>) -> ExitCode {
    let note = |line: &str| {
        if let Some(dir) = &dir {
            append(&dir.join("serve.log"), line);
        }
    };
    note(&format!("serve {}", std::process::id()));
    let (lines, orders) = mpsc::channel();
    std::thread::spawn(move || {
        for line in std::io::stdin().lock().lines() {
            let Ok(line) = line else { break };
            if lines.send(line).is_err() {
                return;
            }
        }
    });
    let mut captures: HashMap<u32, mpsc::Sender<Option<String>>> = HashMap::new();
    let mut threads = Vec::new();
    let mut apps = AppWindows::default();
    loop {
        apps.finish_pending(dir.as_deref());
        if let Some(dir) = &dir
            && std::fs::remove_file(dir.join("die")).is_ok()
        {
            note("die");
            eprintln!("the fake died, as it was told to");
            std::process::exit(9);
        }
        let line = match orders.recv_timeout(POLL) {
            Ok(line) => line,
            Err(mpsc::RecvTimeoutError::Timeout) => continue,
            Err(mpsc::RecvTimeoutError::Disconnected) => break,
        };
        let order: Value = serde_json::from_str(&line).unwrap_or_default();
        let id = |name: &str| order[name].as_u64().and_then(|id| u32::try_from(id).ok());
        match order["type"].as_str() {
            Some("permissions") => {
                let Some(request) = id("request") else {
                    continue;
                };
                note(if order["allowPrompt"] == true {
                    "prompt"
                } else {
                    "permissions"
                });
                let flag = |name: &str| dir.as_ref().is_some_and(|dir| dir.join(name).exists());
                if flag("old-helper") {
                    // The original prototype ignored unrecognised requests.
                    continue;
                }
                if flag("invalid-permissions") {
                    send(
                        request,
                        REPLY,
                        br#"{"screenRecording":true,"accessibility":"invalid"}"#,
                    );
                    continue;
                }
                let mut result = json!({
                    "screenRecording": !flag("denied"),
                    "accessibility": !flag("noaccessibility"),
                });
                if !flag("no-app-windows") {
                    result["appWindows"] = json!(true);
                }
                send(request, REPLY, result.to_string().as_bytes());
            }
            Some("list") => {
                let Some(request) = id("request") else {
                    continue;
                };
                note("list");
                if dir
                    .as_deref()
                    .is_some_and(|dir| dir.join("bad-list").exists())
                {
                    send(request, REPLY, br#"{"ok":true}"#);
                    continue;
                }
                let denied = dir
                    .as_deref()
                    .is_some_and(|dir| dir.join("denied").exists());
                send(
                    request,
                    REPLY,
                    listing(denied, dir.as_deref(), &mut apps)
                        .to_string()
                        .as_bytes(),
                );
            }
            Some("keepWindow" | "releaseWindow") => {
                if let (Some(request), Some(window)) = (id("request"), id("window")) {
                    apps.change(dir.as_deref(), request, window, &order, &note);
                }
            }
            Some("start") => {
                let Some(capture) = id("capture") else {
                    continue;
                };
                if !apps.allows_start(&order) {
                    send(capture, END, br#"{"code":4}"#);
                    continue;
                }
                let (tell, told) = mpsc::channel();
                captures.insert(capture, tell);
                let dir = dir.clone();
                threads.push(std::thread::spawn(move || {
                    let code = start(capture, &order, dir, told);
                    send(capture, END, json!({"code": code}).to_string().as_bytes());
                }));
            }
            _ => {
                // The capture logs its command as capture mode would read it, without the id.
                if let Some(tell) = id("capture").and_then(|capture| captures.get(&capture)) {
                    let mut order = order;
                    if let Some(fields) = order.as_object_mut() {
                        fields.remove("capture");
                    }
                    let _ = tell.send(Some(order.to_string()));
                }
            }
        }
    }
    note("eof");
    for tell in captures.values() {
        let _ = tell.send(None);
    }
    for thread in threads {
        let _ = thread.join();
    }
    apps.shutdown(&note);
    note("exit 0");
    ExitCode::SUCCESS
}

/// The windows, or why there are none.
fn listing(denied: bool, dir: Option<&Path>, apps: &mut AppWindows) -> Value {
    if denied {
        return json!({"code": 3, "error": "Screen Recording isn't granted"});
    }
    let windows: Vec<Value> = [(1, "Notes"), (FLOOD, "Flood"), (STUBBORN, "Stubborn")]
        .into_iter()
        .filter_map(|(id, title)| {
            let mut window = json!({
                "id": id, "title": title, "app": "Fake", "bundleId": "com.example.fake",
                "pid": owner(dir, id), "width": 800, "height": 600.4, "scale": 2.0,
                "onScreen": id != STUBBORN,
            });
            apps.list(dir, id, &mut window).then_some(window)
        })
        .collect();
    json!({"windows": windows})
}

/// Runs the capture `order` starts, as `id`, with its commands from `told`; its status.
fn start(id: u32, order: &Value, dir: Option<PathBuf>, told: mpsc::Receiver<Option<String>>) -> u8 {
    if dir
        .as_deref()
        .is_some_and(|dir| dir.join("denied").exists())
    {
        return 3;
    }
    let Some(window) = order["window"]
        .as_u64()
        .and_then(|id| u32::try_from(id).ok())
    else {
        eprintln!("start needs a window");
        return 2;
    };
    if window > STUBBORN || (window != 0 && order["pid"] != owner(dir.as_deref(), window)) {
        eprintln!("no window {window}");
        return 4;
    }
    let own_display = order["virtualDisplay"].as_bool().unwrap_or(false);
    if window == 0 && !own_display {
        return 2;
    }
    if own_display && (order["width"].as_u64().is_none() || order["height"].as_u64().is_none()) {
        eprintln!("virtualDisplay needs width and height");
        return 2;
    }
    let scale = match order["scale"].as_f64() {
        None => None,
        Some(_) if !own_display => {
            eprintln!("scale is only for virtualDisplay");
            return 2;
        }
        Some(scale) if (1.0..=4.0).contains(&scale) => Some(scale),
        Some(_) => {
            eprintln!("scale is 1 to 4");
            return 2;
        }
    };
    let surfaces = order["surfaces"].as_bool().unwrap_or(false);
    let encoding = order["encode"].as_bool().unwrap_or(true);
    if !encoding && !surfaces {
        eprintln!("encode false is for surfaces");
        return 2;
    }
    let mut capture = Capture {
        id,
        window,
        log: dir.map(|dir| dir.join(format!("{window}.log"))),
        codec: order["codec"].as_str().unwrap_or("hevc").to_owned(),
        next: 0,
        managed: Vec::new(),
        choices: HashMap::new(),
        listing: 0,
        generation: 0,
        display: own_display.then_some(scale),
        surfaces,
        encoding,
    };
    let code = capture.run(
        order["width"].as_u64().unwrap_or(1600),
        order["height"].as_u64().unwrap_or(1200),
        &told,
    );
    capture.note(&format!("exit {code}"));
    code
}

struct Capture {
    /// Its id in the helper, which its frames carry.
    id: u32,
    window: u32,
    managed: Vec<u32>,
    /// One synthetic app per viewer. Tests opt into the launcher with `0.apps`.
    choices: HashMap<u64, String>,
    listing: u64,
    generation: u64,
    log: Option<PathBuf>,
    codec: String,
    /// The next frame's number, which is its timestamp.
    next: u64,
    /// With `--virtual-display`, the scale it was given, if any; none without.
    display: Option<Option<f64>>,
    /// `--surfaces`: it says where its surfaces are, unless a file `<window>.nosurfaces` says
    /// it offers none.
    surfaces: bool,
    /// It sends frames: not with `--no-encode` until `encode` turns it on.
    encoding: bool,
}

impl Capture {
    /// Captures until it's told to stop; its exit status.
    fn run(
        &mut self,
        mut width: u64,
        mut height: u64,
        orders: &mpsc::Receiver<Option<String>>,
    ) -> u8 {
        let mut start = format!(
            "start {} {width}x{height} {}",
            std::process::id(),
            self.codec
        );
        if let Some(scale) = self.display {
            start.push_str(" display");
            if let Some(scale) = scale {
                start.push_str(&format!(" scale {scale}"));
            }
        }
        if !self.encoding {
            start.push_str(" no-encode");
        }
        self.note(&start);
        let started = self.event(json!({"type": "window", "title": self.title(), "width": 800, "height": 600, "scale": 2.0}))
            && self.placed(width, height)
            && self.offer()
            && (self.window != 0 || self.desktop(None))
            && self.input()
            && (!self.encoding
                || (self.format(width, height)
                    && self.frame(true, 16)
                    && (0..3).all(|_| self.frame(false, 16))));
        if !started {
            return 0;
        }
        let mut flood = if self.window == FLOOD {
            FLOOD_FRAMES
        } else {
            0
        };
        let mut stopping = false;
        loop {
            if let Some(code) = self.ordered() {
                return code;
            }
            let wait = if flood > 0 {
                Duration::from_millis(1)
            } else {
                POLL
            };
            match orders.recv_timeout(wait) {
                Ok(Some(line)) => {
                    self.note(&format!("stdin {line}"));
                    let order: Value = serde_json::from_str(&line).unwrap_or_default();
                    let answered = match order["type"].as_str() {
                        Some("applications" | "openApplication" | "forgetApplications")
                            if self.window == 0 && self.order_given("apps") =>
                        {
                            self.application(&order)
                        }
                        Some("pointer") if self.window == 0 && order["action"] == "down" => {
                            // The centre of the fake desktop holds a managed window.
                            let ready = !self.managed.is_empty()
                                && order["x"].as_f64().is_some_and(|x| (0.1..0.9).contains(&x));
                            if self.order_given("stale-keyboard") {
                                self.event(
                                    json!({"type":"keyboard", "selection":1, "ready":!ready}),
                                );
                            }
                            self.event(json!({
                                "type":"keyboard", "selection":order["selection"], "ready":ready,
                            }))
                        }
                        Some("bring") if self.window == 0 => {
                            let window = order["window"]
                                .as_u64()
                                .and_then(|n| u32::try_from(n).ok())
                                .unwrap_or_default();
                            if !(1..=STUBBORN).contains(&window) || order["pid"] != 4000 + window {
                                self.desktop(Some("The window owner changed."))
                            } else if !self.can_control() {
                                self.desktop(Some("Allow Accessibility to move windows."))
                            } else {
                                if !self.managed.contains(&window) {
                                    self.managed.push(window);
                                }
                                self.desktop(None) && self.input()
                            }
                        }
                        Some("tile" | "cascade") if self.window == 0 => self.desktop(None),
                        Some("returnWindow") if self.window == 0 => {
                            let id = order["window"].as_u64().and_then(|n| u32::try_from(n).ok());
                            if let Some(id) = id
                                && self.managed.contains(&id)
                                && order["pid"] == 4000 + id
                            {
                                self.managed.retain(|other| *other != id);
                                self.desktop(None) && self.input()
                            } else {
                                self.desktop(Some("This window no longer belongs to the desktop."))
                            }
                        }
                        Some("restore") if self.window == 0 => {
                            self.managed.clear();
                            self.desktop(None) && self.input()
                        }
                        Some("keyframe") => !self.encoding || self.frame(true, 16),
                        Some("encode") => {
                            let on = order["on"].as_bool().unwrap_or(true);
                            let was = std::mem::replace(&mut self.encoding, on);
                            !on || was || (self.format(width, height) && self.frame(true, 16))
                        }
                        Some("resize") => {
                            width = order["width"].as_u64().unwrap_or(width);
                            height = order["height"].as_u64().unwrap_or(height);
                            let previous = self.generation;
                            if self.window == 0 {
                                self.generation = order["generation"].as_u64().unwrap_or_default();
                                self.event(json!({
                                    "type":"input", "available":false, "generation":self.generation,
                                    "reason":"The virtual desktop is resizing."
                                }));
                            }
                            if let (Some(scale), Some(given)) =
                                (self.display.as_mut(), order["scale"].as_f64())
                            {
                                *scale = Some(given);
                            }
                            self.placed(width, height)
                                && (!self.encoding
                                    || (self.format(width, height) && self.frame(true, 16)))
                                && (self.window != 0
                                    || if self.order_given("staleinput") {
                                        if self.order_given("apps") {
                                            self.event(
                                                json!({"type":"desktop", "windows":self.managed,
                                                "canOpenApps":true, "generation":previous}),
                                            );
                                        }
                                        self.event(json!({"type":"input", "available":true, "generation":previous}))
                                    } else {
                                        (!self.order_given("apps") || self.desktop(None))
                                            && self.input()
                                    })
                        }
                        Some("stop") if self.window != STUBBORN => return self.linger(),
                        _ => true,
                    };
                    if !answered {
                        return 0;
                    }
                }
                Ok(None) | Err(mpsc::RecvTimeoutError::Disconnected) => {
                    if !stopping {
                        self.note("eof");
                        stopping = true;
                    }
                    if self.window != STUBBORN {
                        return self.linger();
                    }
                    std::thread::sleep(POLL);
                }
                Err(mpsc::RecvTimeoutError::Timeout) => {}
            }
            if flood > 0 && !stopping {
                flood -= 1;
                if !self.frame(false, FLOOD_BYTES) {
                    return 0;
                }
            }
        }
    }

    fn title(&self) -> &'static str {
        match self.window {
            0 => "Virtual Desktop",
            FLOOD => "Flood",
            STUBBORN => "Stubborn",
            _ => "Notes",
        }
    }

    /// With `--virtual-display`, where the window is now: on a display of its own the size of
    /// `width`×`height` pixels below a menu bar, or, with a file `<window>.fallback`, where it was.
    /// On its own display, the window event follows with its new size in points.
    fn placed(&mut self, width: u64, height: u64) -> bool {
        let Some(scale) = self.display else {
            return true;
        };
        if self.order_given("nodisplay") {
            return true;
        }
        if self.order_given("fallback") {
            // Said once, at the start; the window stays where it is after.
            if self.next > 0 {
                return true;
            }
            return self.event(json!({
                "type": "display", "virtual": false,
                "reason": "The fake keeps the window where it is, as it was told to.",
            }));
        }
        // As the helper rounds: 2x, unless the client's scale is under 1.5.
        let scale: u64 = if scale.is_some_and(|scale| scale < 1.5) {
            1
        } else {
            2
        };
        let (points_wide, points_high) = (width / scale, height / scale);
        let id = if self.order_given("badid") {
            0
        } else if self.order_given("replaced") {
            999
        } else {
            100 + self.window
        };
        self.event(json!({
            "type": "display", "virtual": true, "id": id,
            "width": width, "height": height + MENU_BAR * scale, "scale": scale,
            "windowWidth": points_wide, "windowHeight": points_high, "fitted": true,
        })) && self.event(json!({
            "type": "window", "title": self.title(), "width": points_wide,
            "height": points_high, "scale": scale,
        }))
    }

    /// With `--surfaces`, where they are, or with a file `<window>.nosurfaces` why there are none.
    fn offer(&mut self) -> bool {
        if !self.surfaces {
            return true;
        }
        if self.order_given("nosurfaces") {
            return self.event(
                json!({"type": "surfaces", "error": "the fake offers none, as it was told to"}),
            );
        }
        let service = if self.order_given("badservice") {
            "unexpected-service".to_owned()
        } else {
            format!(
                "com.veezee.weave.screen.surfaces.{}.{}.0123456789abcdef0123456789abcdef",
                std::process::id(),
                self.id
            )
        };
        self.event(json!({"type": "surfaces", "service": service}))
    }

    fn desktop(&mut self, error: Option<&str>) -> bool {
        let mut message = json!({"type":"desktop", "windows": self.managed});
        if self.order_given("apps") {
            message["canOpenApps"] = json!(self.can_control());
            message["generation"] = json!(self.generation);
        }
        if let Some(error) = error {
            message["error"] = json!(error);
        }
        self.event(message)
    }

    fn application(&mut self, order: &Value) -> bool {
        let Some(viewer) = order["viewer"].as_u64().filter(|id| *id > 0) else {
            return true;
        };
        let old = self.choices.remove(&viewer);
        match order["type"].as_str() {
            Some("applications") => {
                self.listing += 1;
                let id = format!("{:08x}-1234-4abc-8def-{:012x}", self.id, self.listing);
                self.choices.insert(viewer, id.clone());
                if self.order_given("pendingapps") {
                    return true;
                }
                let name = if self.order_given("badapps") {
                    "Bad\nname"
                } else {
                    "Notes"
                };
                self.event(json!({"type":"applications","viewer":viewer,
                    "items":[{"id":id, "name":name, "bundleId":"com.example.Notes"}]}))
            }
            Some("openApplication") => {
                let id = &order["id"];
                if old.is_none() || old.as_deref() != id.as_str() || !self.can_control() {
                    return self.event(json!({"type":"applicationOpened","viewer":viewer,
                        "id":id,"error":"Refresh the app list."}));
                }
                if self.order_given("pendingopen") {
                    return true;
                }
                if self.order_given("appfailure") {
                    return self.event(json!({"type":"applicationOpened","viewer":viewer,
                        "id":id,"error":"Notes did not open a window."}));
                }
                if !self.managed.contains(&1) {
                    self.managed.push(1);
                }
                self.desktop(None)
                    && self.input()
                    && self.event(json!({"type":"applicationOpened","viewer":viewer,"id":id}))
            }
            _ => true,
        }
    }

    fn can_control(&self) -> bool {
        !self.order_given("noinput")
            && !self
                .log
                .as_deref()
                .and_then(Path::parent)
                .is_some_and(|dir| dir.join("noaccessibility").exists())
    }

    /// The fake logs input either way, so tests can check that the Host did not send any.
    fn input(&mut self) -> bool {
        if !self.can_control() || (self.window == 0 && self.managed.is_empty()) {
            return self.event(json!({
                "type": "input", "available": false, "generation": self.generation,
                "reason": "the fake takes no input, as it was told to",
            }));
        }
        self.event(json!({"type": "input", "available": true, "generation": self.generation}))
    }

    /// Stops, taking its time with a file `<window>.linger`; its exit status.
    fn linger(&self) -> u8 {
        if self.order_given("linger") {
            self.note("lingering");
            std::thread::sleep(LINGER);
        }
        0
    }

    fn order_given(&self, order: &str) -> bool {
        self.log
            .as_deref()
            .and_then(Path::parent)
            .is_some_and(|dir| dir.join(format!("{}.{order}", self.window)).exists())
    }

    /// What the test's files order: an exit status to exit with, if any.
    fn ordered(&mut self) -> Option<u8> {
        let dir = self.log.as_deref().and_then(Path::parent)?;
        if std::fs::remove_file(dir.join(format!("{}.ready", self.window))).is_ok() {
            if self.window == 0 && self.order_given("apps") {
                self.desktop(None);
            }
            self.input();
            return None;
        }
        if std::fs::remove_file(dir.join(format!("{}.geometry", self.window))).is_ok() {
            self.placed(1234, 800);
            return None;
        }
        if std::fs::remove_file(dir.join(format!("{}.largeframe", self.window))).is_ok() {
            // Larger than the local socket's send buffer. A reader that has gone away
            // without closing must eventually lose its claim on the capture.
            self.note("large frame");
            self.frame(true, 8 * 1024 * 1024);
            return None;
        }
        if std::fs::remove_file(dir.join(format!("{}.dropinput", self.window))).is_ok() {
            if self.window == 0 && self.order_given("apps") {
                self.event(json!({"type":"desktop","windows":self.managed,"canOpenApps":false,"generation":self.generation}));
            }
            self.event(json!({"type":"input", "available":false, "generation":self.generation, "reason":"Access was lost."}));
            return None;
        }
        if dir.join(format!("{}.exit", self.window)).exists() {
            eprintln!("the fake failed, as it was told to");
            self.event(json!({"type": "error", "message": "the fake failed"}));
            return Some(1);
        }
        if dir.join(format!("{}.close", self.window)).exists() {
            self.event(json!({"type": "closed"}));
            return Some(0);
        }
        None
    }

    fn format(&mut self, width: u64, height: u64) -> bool {
        let codec = if self.codec == "h264" {
            "avc1.640028"
        } else {
            "hvc1.1.6.L93.B0"
        };
        let format =
            json!({"codec": codec, "width": width, "height": height, "description": "AAECAw=="});
        send(self.id, FORMAT, format.to_string().as_bytes())
    }

    /// A frame of `size` bytes, its timestamp its number.
    fn frame(&mut self, keyframe: bool, size: usize) -> bool {
        let mut payload = Vec::with_capacity(9 + size);
        payload.push(u8::from(keyframe));
        payload.extend_from_slice(&self.next.to_be_bytes());
        payload.resize(9 + size, 0xab);
        self.next += 1;
        send(self.id, FRAME, &payload)
    }

    fn event(&mut self, event: Value) -> bool {
        send(self.id, EVENT, event.to_string().as_bytes())
    }

    fn note(&self, line: &str) {
        if let Some(path) = &self.log {
            append(path, line);
        }
    }
}

fn append(path: &Path, line: &str) {
    if let Ok(mut file) = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(path)
    {
        let _ = writeln!(file, "{line}");
    }
}

/// One frame on stdout for `id`, whole under stdout's lock; false once stdout has closed.
fn send(id: u32, kind: u8, payload: &[u8]) -> bool {
    let Ok(length) = u32::try_from(payload.len()) else {
        return false;
    };
    let mut stdout = std::io::stdout().lock();
    stdout.write_all(&id.to_be_bytes()).is_ok()
        && stdout.write_all(&[kind]).is_ok()
        && stdout.write_all(&length.to_be_bytes()).is_ok()
        && stdout.write_all(payload).is_ok()
        && stdout.flush().is_ok()
}
