//! A saved App Block names a window. Only the person's explicit keep can reserve it,
//! and only the helper that accepted that reservation can serve it. A layout edit can
//! revoke an assignment, never create one. Lock Sessions before Screens, and neither
//! across a helper round trip.

use std::collections::HashMap;
use std::collections::HashSet;
use std::path::Path;
use std::sync::Arc;
use std::sync::Mutex;
use std::sync::Weak;
use std::time::Duration;

use agent_client_protocol::Error;
use agent_client_protocol::Responder;
use futures::FutureExt as _;
use futures::future::BoxFuture;
use futures::future::Shared;
use serde_json::Value;
use serde_json::json;
use tokio::sync::watch;
use tokio::time::Instant;
use weave_host_protocol::errors;
use weave_host_protocol::screens::APP_BLOCK_TYPE;
use weave_host_protocol::screens::KeepBlocker;
use weave_host_protocol::screens::KeepWindowRequest;
use weave_host_protocol::screens::KeepWindowResponse;
use weave_host_protocol::screens::Window;
use weave_host_protocol::sessions::layout;

use super::EXIT_NO_WINDOW;
use super::EXIT_PERMISSION;
use super::LIST_TIMEOUT;
use super::Screens;
use super::Windows;
use super::serving::Serving;
use crate::sessions::Sessions;
use crate::storage::lock;

/// Returning a window and removing its Mac display can take over a second
/// while another App Block is streaming. Never extend this on a refresh.
const PICKER_RETURN_WAIT: Duration = Duration::from_secs(2);

/// Only identities from this connection's latest explicit list, never the window titles.
#[derive(Default)]
pub(crate) struct Choices {
    helper: Weak<Serving>,
    windows: HashMap<u32, (i32, Option<String>)>,
}

impl Choices {
    pub(super) fn new(helper: &Arc<Serving>, windows: &[Window]) -> Self {
        Self {
            helper: Arc::downgrade(helper),
            windows: windows
                .iter()
                .map(|w| (w.id, (w.pid, w.binding.clone())))
                .collect(),
        }
    }

    fn selected(&self, request: &KeepWindowRequest) -> Result<Arc<Serving>, Error> {
        self.helper
            .upgrade()
            .filter(|helper| {
                !helper.dead()
                    && self
                        .windows
                        .get(&request.window)
                        .is_some_and(|(pid, binding)| {
                            *pid == request.pid
                                && binding.as_ref().is_none_or(|id| *id == request.binding)
                        })
            })
            .ok_or_else(|| errors::unknown_window(request.window))
    }
}

pub(super) fn valid_binding(binding: &str) -> bool {
    binding.len() == 32
        && binding
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

/// Visit only the Block positions of a layout. In particular a value inside another
/// Block's props, however much it looks like an App Block, cannot authorize a move.
fn docked<'a>(node: &'a Value, visit: &mut impl FnMut(&'a Value)) {
    match node["kind"].as_str() {
        Some("block") => visit(node),
        Some("row" | "column") => {
            if let Some(children) = node["children"].as_array() {
                for child in children {
                    docked(child, visit);
                }
            }
        }
        _ => {}
    }
}

/// There must be exactly one matching Block. Its identity survives a move, a rename
/// or a minimize, but not replacement with a new Block using the same props.
fn block_id<'a>(layout: &'a Value, request: &KeepWindowRequest) -> Option<&'a str> {
    if layout["version"] != layout::VERSION {
        return None;
    }
    let mut ids = HashSet::new();
    let mut tabs = HashSet::new();
    let mut found = None;
    let mut ambiguous = false;
    let mut visit = |block: &'a Value| {
        let Some(id) = block["id"].as_str().filter(|id| !id.is_empty()) else {
            return;
        };
        let unique = ids.insert(id);
        ambiguous |= !unique && found == Some(id);
        if block["type"] != APP_BLOCK_TYPE {
            return;
        }
        let props = &block["props"];
        let window = props["window"] == request.window && props["pid"] == request.pid;
        let binding = props["binding"] == request.binding;
        if window || binding {
            ambiguous |= !unique
                || !window
                || !binding
                || found.is_some()
                || props.get("desktop").is_some()
                || props.get("ownDisplay").is_some() && props["ownDisplay"] != true
                || !props["title"].is_string()
                || !props["app"].is_string()
                || !props["bundleId"].is_null() && !props["bundleId"].is_string();
            found = Some(id);
        }
    };
    for tab in layout["tabs"].as_array()? {
        let Some(id) = tab["id"].as_str() else {
            continue;
        };
        if !tabs.insert(id) {
            continue;
        }
        docked(&tab["root"], &mut visit);
        if let Some(floating) = tab["floating"].as_array() {
            for item in floating {
                visit(&item["block"]);
            }
        }
    }
    found.filter(|_| !ambiguous)
}

struct Assignment {
    request: KeepWindowRequest,
    block: String,
    helper: Weak<Serving>,
}

impl Assignment {
    fn still_selected(&self, choices: &Mutex<Choices>) -> bool {
        let choices = lock(choices);
        choices.helper.ptr_eq(&self.helper) && choices.selected(&self.request).is_ok()
    }

    fn saved(&self, layout: Option<&Value>) -> bool {
        layout.and_then(|value| block_id(value, &self.request)) == Some(self.block.as_str())
    }

    fn listed(&self, windows: &[Window]) -> bool {
        windows.iter().any(|w| {
            w.id == self.request.window
                && w.pid == self.request.pid
                && w.binding.as_ref() == Some(&self.request.binding)
        })
    }

    /// The helper gets no path, Block id, title, app name or launch instructions.
    fn command(
        &self,
        serving: &Serving,
        operation: &'static str,
    ) -> impl Future<Output = Result<(), Error>> + use<> {
        let window = self.request.window;
        let reply = serving.request(json!({
            "type": operation, "window": window, "pid": self.request.pid,
            "binding": self.request.binding,
        }));
        async move {
            let reply = reply
                .await
                .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok())
                .ok_or_else(|| {
                    errors::screens_unavailable("The Mac didn't confirm the window change.")
                })?;
            match reply["code"].as_i64() {
                None if reply["ok"] == true
                    && reply.get("code").is_none()
                    && reply.get("error").is_none() =>
                {
                    Ok(())
                }
                Some(code) if code == i64::from(EXIT_NO_WINDOW) => {
                    Err(errors::unknown_window(window))
                }
                Some(code) if code == i64::from(EXIT_PERMISSION) => {
                    Err(errors::screen_permission("screenRecording"))
                }
                _ => Err(errors::screens_unavailable(
                    reply["error"]
                        .as_str()
                        .unwrap_or("The Mac couldn't move this window."),
                )),
            }
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Phase {
    Checking,
    Keeping,
    Live,
    Releasing { wait_until: Instant },
}

/// The request future can pass from a cancelled caller to cleanup without cancelling
/// the helper's reply. A late success after an early release needs a second release.
type Reply = Shared<BoxFuture<'static, Result<(), Error>>>;

pub(super) struct Registration {
    app: Arc<Assignment>,
    phase: watch::Sender<Phase>,
    pending: Option<Reply>,
}

impl Registration {
    fn live(&self) -> bool {
        *self.phase.borrow() == Phase::Live
    }

    pub(super) fn returning(&self) -> Option<Instant> {
        match *self.phase.borrow() {
            Phase::Releasing { wait_until } => Some(wait_until),
            _ => None,
        }
    }
}

/// Dropping the RPC at any await point rolls back its own reservation. An idempotent
/// retry never owns the original registration and cannot undo it.
pub(crate) struct PendingKeep {
    screens: Arc<Screens>,
    app: Arc<Assignment>,
    original: bool,
}

impl Drop for PendingKeep {
    fn drop(&mut self) {
        if self.original {
            self.screens
                .release(&mut lock(&self.screens.windows), &self.app);
        }
    }
}

impl PendingKeep {
    /// Serialize the successful answer with membership and with every competing operation.
    /// A client that has already gone away cannot leave a newly parked window behind.
    pub(crate) fn finish(
        mut self,
        sessions: &Sessions,
        choices: &Mutex<Choices>,
        responder: Responder<KeepWindowResponse>,
    ) -> Result<(), Error> {
        let request = &self.app.request;
        sessions.with_layout(&request.directory, |layout| {
            let mut windows = lock(&self.screens.windows);
            let expected = if self.original {
                Phase::Keeping
            } else {
                Phase::Live
            };
            let Some(entry) = windows.apps.get_mut(&request.window).filter(|entry| {
                Arc::ptr_eq(&entry.app, &self.app)
                    && *entry.phase.borrow() == expected
                    && self.app.saved(layout)
                    && self.app.still_selected(choices)
            }) else {
                return responder.respond_with_error(changed());
            };
            if responder.cancellation().is_cancelled() {
                return responder.respond_with_error(Error::request_cancelled());
            }
            responder.respond(KeepWindowResponse { ok: true })?;
            entry.pending = None;
            entry.phase.send_replace(Phase::Live);
            self.original = false;
            Ok(())
        })
    }
}

fn changed() -> Error {
    Error::invalid_params().data("The saved App Block changed. Choose the window again.")
}

impl Windows {
    /// A picker can explain a conflict up front. Always check it again
    /// under this same lock when the person makes a selection.
    pub(super) fn keep_blocker(&self, id: u32) -> Option<KeepBlocker> {
        if self
            .captures
            .get(&0)
            .is_some_and(|desktop| desktop.manages(id))
        {
            Some(KeepBlocker::VirtualDesktop)
        } else if self.captures.contains_key(&id) {
            Some(KeepBlocker::Screen)
        } else {
            None
        }
    }
}

impl Screens {
    /// The Mac drops the binding before restoring the original frame. Give a
    /// just-started return time to finish before the picker reads the geometry.
    /// The deadline belongs to the return, so retries and refreshes can't keep
    /// delaying other windows. No Session or capture operation waits here.
    pub(super) async fn settle_returns(&self) {
        let now = Instant::now();
        let returning: Vec<_> = lock(&self.windows)
            .apps
            .values()
            .filter_map(|entry| {
                let until = entry.returning().filter(|until| *until > now)?;
                Some((until, entry.phase.subscribe()))
            })
            .collect();
        for (until, mut phase) in returning {
            // Releasing is terminal. Removing the registration drops its sender.
            let _ = tokio::time::timeout_at(until, phase.changed()).await;
        }
    }

    /// An active capture and a keep cannot race to claim the same window. Reserve it
    /// before asking the helper, so even a remove and re-add during preflight revokes it.
    fn reserve(
        self: &Arc<Self>,
        sessions: &Sessions,
        helper: &Arc<Serving>,
        request: &KeepWindowRequest,
    ) -> Result<(PendingKeep, watch::Receiver<Phase>), Error> {
        sessions.with_layout(&request.directory, |layout| {
            let block = block_id(
                layout.ok_or_else(|| errors::no_session(&request.directory))?,
                request,
            )
            .ok_or_else(changed)?;
            let mut windows = lock(&self.windows);
            let id = request.window;
            if let Some(existing) = windows.apps.get(&id) {
                if existing.returning().is_some() {
                    return Err(errors::screens_unavailable(
                        "This window is returning to the Mac. Refresh the window list in a moment.",
                    ));
                }
                if existing.app.request != *request
                    || existing.app.block != block
                    || !existing.app.helper.ptr_eq(&Arc::downgrade(helper))
                {
                    return Err(errors::screens_unavailable(
                        "This window is already assigned to an App Block.",
                    ));
                }
                return Ok((
                    PendingKeep {
                        screens: Arc::clone(self),
                        app: Arc::clone(&existing.app),
                        original: false,
                    },
                    existing.phase.subscribe(),
                ));
            }
            if windows
                .apps
                .values()
                .any(|entry| entry.app.request.binding == request.binding)
            {
                return Err(Error::invalid_params().data("Choose a fresh App Block binding."));
            }
            if let Some(blocker) = windows.keep_blocker(id) {
                return Err(errors::screens_unavailable(match blocker {
                    KeepBlocker::VirtualDesktop => {
                        "Return this window from the Virtual Desktop first."
                    }
                    KeepBlocker::Screen => "Disconnect other views of this window first.",
                }));
            }
            let app = Arc::new(Assignment {
                request: request.clone(),
                block: block.to_owned(),
                helper: Arc::downgrade(helper),
            });
            let (phase, status) = watch::channel(Phase::Checking);
            windows.apps.insert(
                id,
                Registration {
                    app: Arc::clone(&app),
                    phase,
                    pending: None,
                },
            );
            Ok((
                PendingKeep {
                    screens: Arc::clone(self),
                    app,
                    original: true,
                },
                status,
            ))
        })
    }

    pub(crate) async fn keep(
        self: &Arc<Self>,
        sessions: &Sessions,
        choices: &Mutex<Choices>,
        request: KeepWindowRequest,
    ) -> Result<PendingKeep, Error> {
        if request.window == 0 || request.pid <= 0 || !valid_binding(&request.binding) {
            return Err(
                Error::invalid_params().data("Choose a window and a valid App Block binding.")
            );
        }
        let helper = lock(choices).selected(&request)?;
        let (keep, mut phase) = self.reserve(sessions, &helper, &request)?;
        if !keep.original {
            phase
                .wait_for(|phase| matches!(phase, Phase::Live | Phase::Releasing { .. }))
                .await
                .map_err(|_| changed())?;
            if *phase.borrow() != Phase::Live {
                return Err(changed());
            }
        }
        Self::check_permissions(&helper, true).await?;
        let windows = self.listed(&helper).await?;
        if !keep.original {
            if !keep.app.listed(&windows) {
                return Err(errors::unknown_window(request.window));
            }
            return Ok(keep);
        }
        if !windows.iter().any(|window| {
            window.id == request.window && window.pid == request.pid && window.binding.is_none()
        }) {
            return Err(errors::unknown_window(request.window));
        }
        let reply = sessions.with_layout(&request.directory, |layout| {
            let mut windows = lock(&self.windows);
            let entry = windows
                .apps
                .get_mut(&request.window)
                .filter(|entry| {
                    Arc::ptr_eq(&entry.app, &keep.app)
                        && keep.app.saved(layout)
                        && keep.app.still_selected(choices)
                })
                .ok_or_else(changed)?;
            let reply = keep.app.command(&helper, "keepWindow").boxed().shared();
            entry.pending = Some(reply.clone());
            entry.phase.send_replace(Phase::Keeping);
            windows.tickets.remove(&request.window);
            Ok::<_, Error>(reply)
        })?;
        tokio::select! {
            biased;
            _ = phase.wait_for(|phase| matches!(phase, Phase::Releasing { .. })) => return Err(changed()),
            // Time out the RPC, never the helper's acknowledgement. Cleanup still
            // accounts for a late move even after the caller has stopped waiting.
            result = tokio::time::timeout(LIST_TIMEOUT, reply) => result
                .map_err(|_| errors::screens_unavailable("The Mac didn't confirm the window change in time."))??,
        }
        Self::check_permissions(&helper, true).await?;
        if !keep.app.listed(&self.listed(&helper).await?) {
            return Err(errors::unknown_window(request.window));
        }
        Ok(keep)
    }

    /// A list may straddle a new registration. Only reconcile assignments which were
    /// already live on this exact helper before the list began.
    pub(super) async fn listed(
        self: &Arc<Self>,
        helper: &Arc<Serving>,
    ) -> Result<Vec<Window>, Error> {
        let active: Vec<_> = lock(&self.windows)
            .apps
            .values()
            .filter(|entry| entry.live() && entry.app.helper.ptr_eq(&Arc::downgrade(helper)))
            .map(|entry| Arc::clone(&entry.app))
            .collect();
        let listed = Self::windows(helper).await?;
        for app in active {
            if !app.listed(&listed) {
                self.release(&mut lock(&self.windows), &app);
            }
        }
        Ok(listed)
    }

    /// Called only after a successful layout write, or while ending a Session, under
    /// the Sessions lock. Never starts a helper, and never waits for one.
    pub(crate) fn layout_changed(self: &Arc<Self>, directory: &Path, layout: Option<&Value>) {
        let mut windows = lock(&self.windows);
        let removed: Vec<_> = windows
            .apps
            .values()
            .filter(|entry| entry.app.request.directory == directory && !entry.app.saved(layout))
            .map(|entry| Arc::clone(&entry.app))
            .collect();
        for app in removed {
            self.release(&mut windows, &app);
        }
    }

    fn release(self: &Arc<Self>, windows: &mut Windows, app: &Arc<Assignment>) {
        let id = app.request.window;
        let Some(entry) = windows
            .apps
            .get_mut(&id)
            .filter(|entry| Arc::ptr_eq(&entry.app, app))
        else {
            return;
        };
        let prior = *entry.phase.borrow();
        match prior {
            Phase::Releasing { .. } => return,
            Phase::Checking => {
                windows.apps.remove(&id);
                return;
            }
            Phase::Keeping | Phase::Live => {}
        }
        entry.phase.send_replace(Phase::Releasing {
            wait_until: Instant::now() + PICKER_RETURN_WAIT,
        });
        windows.tickets.remove(&id);
        if let Some(capture) = windows.captures.get(&id) {
            capture.revoke();
        }
        let Some(serving) = app.helper.upgrade() else {
            windows.apps.remove(&id);
            return;
        };
        let mut pending = entry.pending.take().filter(|reply| reply.peek().is_none());
        let mut release = app.command(&serving, "releaseWindow");
        let app = Arc::clone(app);
        let screens = Arc::downgrade(self);
        let Ok(runtime) = tokio::runtime::Handle::try_current() else {
            return;
        };
        runtime.spawn(async move {
            let mut delay = Duration::from_millis(250);
            loop {
                let restored = match tokio::time::timeout(LIST_TIMEOUT, release).await {
                    Ok(Ok(())) => true,
                    Ok(Err(error)) => errors::is(&error, errors::UNKNOWN_WINDOW),
                    Err(_) => false,
                };
                if restored {
                    // The helper may have finished releasing before it finished keeping.
                    // Keep the window reserved until the late result has been accounted for.
                    let Some(pending) = pending.take() else { break };
                    let _ = pending.await;
                } else {
                    tokio::time::sleep(delay).await;
                    delay = (delay * 2).min(Duration::from_secs(10));
                }
                let Some(serving) = app.helper.upgrade().filter(|helper| !helper.dead()) else {
                    break;
                };
                release = app.command(&serving, "releaseWindow");
            }
            if let Some(screens) = screens.upgrade() {
                let mut windows = lock(&screens.windows);
                if windows
                    .apps
                    .get(&id)
                    .is_some_and(|entry| Arc::ptr_eq(&entry.app, &app))
                {
                    windows.apps.remove(&id);
                }
            }
        });
    }
}

impl Screens {
    /// A public binding isn't a capability. Recheck the live claim and its saved Block
    /// at both ticket issue and stream open, while neither can change.
    pub(super) fn authorized<T>(
        &self,
        sessions: &Sessions,
        helper: &Arc<Serving>,
        window: &Window,
        action: impl FnOnce(&mut Windows) -> T,
    ) -> Result<T, Error> {
        let id = window.id;
        let stale = || errors::unknown_window(id);
        let Some(binding) = &window.binding else {
            let mut windows = lock(&self.windows);
            if windows.apps.contains_key(&id) || helper.dead() {
                return Err(stale());
            }
            return Ok(action(&mut windows));
        };
        let app = lock(&self.windows)
            .apps
            .get(&id)
            .filter(|entry| {
                entry.live()
                    && entry.app.request.pid == window.pid
                    && entry.app.request.binding == *binding
                    && entry.app.helper.ptr_eq(&Arc::downgrade(helper))
            })
            .map(|entry| Arc::clone(&entry.app))
            .ok_or_else(stale)?;
        sessions.with_layout(&app.request.directory, |layout| {
            let mut windows = lock(&self.windows);
            if !windows
                .apps
                .get(&id)
                .is_some_and(|entry| entry.live() && Arc::ptr_eq(&entry.app, &app))
                || !app.saved(layout)
                || helper.dead()
            {
                return Err(stale());
            }
            Ok(action(&mut windows))
        })
    }

    pub(super) fn window_closed(self: &Arc<Self>, windows: &mut Windows, id: u32) {
        windows.tickets.remove(&id);
        if let Some(app) = windows.apps.get(&id).map(|entry| Arc::clone(&entry.app)) {
            self.release(windows, &app);
        }
    }
}
