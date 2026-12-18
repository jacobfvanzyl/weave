//! The weave app on the Mac (ADR 0032, WVE-204): the React app the iPad and iPhone run, in a
//! Tauri window. Its core ([`core`]) reaches this Mac's Host over its socket and every other
//! Host through the Dispatcher this computer is paired with, and relays each connection to the
//! page ([`relay`]), and passes each terminal or screen stream to a WebSocket the page opens
//! itself ([`terminals`]). The shell adds the menu bar and its shortcuts, which the page acts on
//! ([`menu`]), notifications, and `weave://` links.

mod check;
pub mod core;
#[cfg(target_os = "macos")]
mod layers;
#[cfg(desktop)]
mod menu;
mod notes;
pub mod pairing;
#[cfg(target_os = "ios")]
mod push;
#[cfg(target_os = "macos")]
mod quick_menu;
pub mod relay;
#[cfg(any(target_os = "macos", target_os = "ios"))]
mod save;
pub mod terminals;

use std::sync::Arc;

use tauri::Manager as _;
use tauri::WebviewUrl;
use tauri::WebviewWindowBuilder;
use tauri::ipc::Channel;
use tauri::webview::NewWindowResponse;
use tauri::webview::PageLoadEvent;
use tauri_plugin_opener::OpenerExt as _;
use weave_host_protocol::hello::ClientInfo;

use crate::core::Core;
use crate::core::Failure;
use crate::core::LocalHost;
use crate::core::OpenedDispatcher;
use crate::core::Pairing;
use crate::pairing::Profile;
use crate::relay::Incoming;
use crate::relay::Sink;

/// Where the window's traffic lights sit over the page: x is the close button's left edge from the
/// window's, and y sets how far down they are, though not as a top edge. Measured in the app on
/// macOS 27.2, their middle came 16 points down at y = 18 and 34 at y = 36, so 2 above y: 27 puts
/// it at 25, the middle of the page's top rails, 50 points tall (`--title-bar-height` in
/// `src/styles.css`), level with their icons.
#[cfg(target_os = "macos")]
const TRAFFIC_LIGHTS: tauri::LogicalPosition<f64> = tauri::LogicalPosition::new(16.0, 27.0);

/// What the page reads before it starts, on the iPad and iPhone: that its shell is theirs
/// (`src/mac/routes.ts`), and which of the two it's on, as its layout asks
/// (`data-device-idiom`). The web view names an iPhone as one; an iPad's may say it's a Mac.
#[cfg(mobile)]
const DEVICE: &str = "window.__WEAVE_DEVICE__ = 'ios';\
    document.documentElement.dataset.deviceIdiom = /iPhone|iPod/.test(navigator.userAgent) ? 'phone' : 'pad';";

/// What the app calls itself to the Host and the Dispatcher.
fn client() -> ClientInfo {
    ClientInfo {
        name: "weave-app".to_owned(),
        version: env!("CARGO_PKG_VERSION").to_owned(),
    }
}

/// The page's channel as where a connection's messages go.
fn sink(channel: Channel<Incoming>) -> Sink {
    Box::new(move |incoming| channel.send(incoming).is_ok())
}

type State<'a> = tauri::State<'a, Arc<Core>>;

#[tauri::command]
fn pairing(profile: Profile, core: State<'_>) -> Result<Option<Pairing>, Failure> {
    core.for_profile(profile).pairing()
}

#[tauri::command]
fn forget_pairing(profile: Profile, core: State<'_>) -> Result<(), Failure> {
    core.for_profile(profile).forget()
}

#[tauri::command]
async fn local_host(profile: Profile, core: State<'_>) -> Result<Option<LocalHost>, Failure> {
    Ok(core.for_profile(profile).local_host().await)
}

#[tauri::command]
async fn open_local(
    profile: Profile,
    core: State<'_>,
    channel: Channel<Incoming>,
) -> Result<u64, Failure> {
    core.for_profile(profile).open_local(sink(channel)).await
}

#[tauri::command]
async fn open_host(
    profile: Profile,
    core: State<'_>,
    host: String,
    channel: Channel<Incoming>,
) -> Result<u64, Failure> {
    core.for_profile(profile)
        .open_host(&host, sink(channel))
        .await
}

#[tauri::command]
async fn open_dispatcher(
    profile: Profile,
    core: State<'_>,
    channel: Channel<Incoming>,
) -> Result<OpenedDispatcher, Failure> {
    core.for_profile(profile)
        .open_dispatcher(sink(channel))
        .await
}

#[tauri::command]
async fn pair_dispatcher(
    profile: Profile,
    core: State<'_>,
    url: String,
    code: String,
    name: String,
    channel: Channel<Incoming>,
) -> Result<OpenedDispatcher, Failure> {
    core.for_profile(profile)
        .pair(&url, &code, &name, sink(channel))
        .await
}

/// Messages the page sends on connection `id`, in order: those it sent while the last call was
/// on its way come together.
#[tauri::command]
fn relay_send(core: State<'_>, id: u64, texts: Vec<String>) -> Result<(), String> {
    texts
        .into_iter()
        .try_for_each(|text| core.relay().send(id, text))
}

#[tauri::command]
fn relay_close(core: State<'_>, id: u64) {
    core.relay().close(id);
}

/// Where the page opens a WebSocket for a terminal's stream: this Mac's Host's, or with `host`
/// that Host's, through the Dispatcher.
#[tauri::command]
fn terminal_stream(
    profile: Profile,
    core: State<'_>,
    host: Option<String>,
) -> Result<String, Failure> {
    core.for_profile(profile)
        .offer_terminal_stream(host.as_deref())
}

/// A window's stream, as for a terminal. The page presents its ticket over the WebSocket.
#[tauri::command]
fn screen_stream(
    profile: Profile,
    core: State<'_>,
    host: Option<String>,
) -> Result<String, Failure> {
    core.for_profile(profile)
        .offer_screen_stream(host.as_deref())
}

/// Only surfaces offered on an open stream from the local Host may be drawn over the page.
/// The page falls back to encoded frames if a layer can't be opened.
#[cfg(target_os = "macos")]
#[tauri::command]
async fn screen_layer_open(
    app: tauri::AppHandle,
    core: State<'_>,
    service: String,
    channel: Channel<layers::LayerEvent>,
) -> Result<u64, String> {
    core.streams().layers.open(&app, &service, channel).await
}

#[cfg(target_os = "macos")]
#[tauri::command]
fn screen_layer_place(
    app: tauri::AppHandle,
    core: State<'_>,
    id: u64,
    place: layers::Place,
) -> Result<(), String> {
    core.streams().layers.place(&app, id, place)
}

#[cfg(target_os = "macos")]
#[tauri::command]
fn screen_layer_close(core: State<'_>, id: u64) {
    core.streams().layers.close(id);
}

/// Puts `text` on the Mac's clipboard, for a program in a terminal that wrote to it (OSC 52) or
/// an agent's call: the web view lets a page write only while the person is clicking or typing
/// in it, and neither of those waits for that.
#[cfg(desktop)]
#[tauri::command]
async fn clipboard_write(text: String) -> Result<(), String> {
    use tokio::io::AsyncWriteExt as _;
    let mut copy = tokio::process::Command::new("/usr/bin/pbcopy")
        // It reads its input in the locale's encoding.
        .env("LC_CTYPE", "UTF-8")
        .stdin(std::process::Stdio::piped())
        .spawn()
        .map_err(|error| format!("pbcopy: {error}"))?;
    let mut input = copy.stdin.take().ok_or("pbcopy took no input")?;
    input
        .write_all(text.as_bytes())
        .await
        .map_err(|error| format!("pbcopy: {error}"))?;
    drop(input);
    let status = copy
        .wait()
        .await
        .map_err(|error| format!("pbcopy: {error}"))?;
    if status.success() {
        Ok(())
    } else {
        Err(format!("pbcopy ended with {status}"))
    }
}

/// Puts `text` on the iPad's or iPhone's clipboard, as on the Mac's.
#[cfg(mobile)]
#[tauri::command]
async fn clipboard_write(app: tauri::AppHandle, text: String) -> Result<(), String> {
    use tauri_plugin_clipboard_manager::ClipboardExt as _;
    app.clipboard()
        .write_text(text)
        .map_err(|error| error.to_string())
}

/// What the terminal check's script asked of the page, when the app was started for one
/// ([`check`]).
#[tauri::command]
fn terminal_check_poll(check: tauri::State<'_, Option<check::Check>>) -> Option<String> {
    check.as_ref()?.poll()
}

/// What the page measured or drew, for the terminal check's script.
#[tauri::command]
fn terminal_check_report(
    check: tauri::State<'_, Option<check::Check>>,
    report: check::Report,
) -> Result<(), String> {
    check
        .as_ref()
        .ok_or("the app wasn't started for a terminal check")?
        .report(&report)
}

/// Lists the page's commands in the menu bar, with their keys (`src/mac/shell.ts`).
#[cfg(desktop)]
#[tauri::command]
fn set_menu(app: tauri::AppHandle, groups: Vec<menu::Group>) -> Result<(), String> {
    menu::set(&app, &groups).map_err(|error| error.to_string())
}

/// The iPad and iPhone have no menu bar: a hardware keyboard's keys are the page's.
#[cfg(mobile)]
#[tauri::command]
fn set_menu() {}

/// Whether the page may go to `url` itself: only its own pages, the built app's or, during
/// development, Vite's on this computer.
fn own_page(url: &tauri::Url) -> bool {
    match url.scheme() {
        "tauri" | "about" => true,
        "http" | "https" => {
            tauri::is_dev() && matches!(url.host_str(), Some("localhost" | "127.0.0.1"))
        }
        _ => false,
    }
}

// Keep the same small allowlist in every shell. The page has no opener plugin
// permissions and cannot choose an application, a file, or a custom scheme.
fn external_url(value: &str) -> Result<tauri::Url, &'static str> {
    let url = tauri::Url::parse(value).map_err(|_| "Invalid link")?;
    match url.scheme() {
        "http" | "https" | "mailto" => Ok(url),
        _ => Err("Unsupported link"),
    }
}

/// Only explicit actions in the page open links. Wry drops new-window requests on
/// iOS, and only the app's opener reaches UIApplication there. Run off the UI
/// thread as the mobile plugin waits for the result of its call.
#[tauri::command]
async fn open_external(app: tauri::AppHandle, value: String) -> Result<(), &'static str> {
    let url = external_url(&value)?;
    tauri::async_runtime::spawn_blocking(move || {
        app.opener()
            .open_url(url.as_str(), None::<&str>)
            .map_err(|_| "Could not open link")
    })
    .await
    .map_err(|_| "Could not start opener")?
}

/// Match the page's `?mock=` switch on a simulator or a Mac debug build. An invalid
/// fixture stays in the demo, without accepting extra query parameters or paths.
#[cfg(debug_assertions)]
fn fixture_page(args: impl IntoIterator<Item = std::ffi::OsString>) -> Option<String> {
    args.into_iter().find_map(|arg| {
        let arg = arg.to_str()?;
        let name = if arg == "--mock" {
            "list"
        } else {
            arg.strip_prefix("--mock=")?
        };
        let name = if (1..=32).contains(&name.len()) && name.bytes().all(|c| c.is_ascii_lowercase())
        {
            name
        } else {
            "list"
        };
        Some(format!("index.html?mock={name}"))
    })
}

fn start_page() -> String {
    #[cfg(debug_assertions)]
    if let Some(page) = fixture_page(std::env::args_os().skip(1)) {
        return page;
    }
    "index.html".to_owned()
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let core = Arc::new(Core::new(client(), core::local_socket()).in_development(tauri::is_dev()));
    let (listening, reloading) = (Arc::clone(&core), Arc::clone(&core));
    // Started by the terminal check, the window is one terminal instead of the app.
    let check = check::Check::from_env();
    let checking = check.is_some();
    let page = check.as_ref().map_or_else(start_page, |check| {
        format!("index.html?terminal-check={}", check.terminal)
    });
    let builder = tauri::Builder::default()
        .plugin(
            tauri_plugin_opener::Builder::new()
                .open_js_links_on_click(false)
                .build(),
        )
        .plugin(tauri_plugin_deep_link::init())
        .manage(core)
        .manage(check);
    #[cfg(desktop)]
    let builder = builder.plugin(tauri_plugin_notification::init());
    #[cfg(mobile)]
    let builder = builder.plugin(tauri_plugin_clipboard_manager::init());
    #[cfg(target_os = "macos")]
    let builder = builder.manage(quick_menu::MenuState::default());
    #[cfg(desktop)]
    let builder = builder
        .manage(menu::Commands::default())
        .menu(menu::build)
        .on_menu_event(menu::chosen)
        // Closing the window hides it, as a Mac app's main window does: the app stays to
        // notify, and the Dock icon brings it back. Quitting quits.
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                let _ = window.hide();
            }
        });
    let built = builder
        .invoke_handler(tauri::generate_handler![
            #[cfg(target_os = "ios")]
            notes::open_capture,
            notes::note_titles,
            notes::recent_notes,
            notes::load_note,
            notes::save_note,
            notes::finish_note,
            #[cfg(target_os = "ios")]
            push::push_status,
            #[cfg(target_os = "ios")]
            push::check_push,
            pairing,
            forget_pairing,
            local_host,
            open_local,
            open_host,
            open_dispatcher,
            pair_dispatcher,
            relay_send,
            relay_close,
            terminal_stream,
            screen_stream,
            #[cfg(target_os = "macos")]
            screen_layer_open,
            #[cfg(target_os = "macos")]
            screen_layer_place,
            #[cfg(target_os = "macos")]
            screen_layer_close,
            open_external,
            clipboard_write,
            #[cfg(any(target_os = "macos", target_os = "ios"))]
            save::save_copy,
            terminal_check_poll,
            terminal_check_report,
            set_menu,
            #[cfg(target_os = "macos")]
            quick_menu::set_quick_menu,
        ])
        .setup(move |app| {
            #[cfg(target_os = "ios")]
            push::install(app.handle());
            // Terminal and screen streams share a loopback port. A failure here doesn't
            // prevent the app from starting.
            tauri::async_runtime::block_on(async {
                if let Err(error) = terminals::listen(&listening) {
                    tracing::warn!(%error, "couldn't listen for terminal and screen streams");
                }
            });
            let window = WebviewWindowBuilder::new(app, "main", WebviewUrl::App(page.into()));
            #[cfg(mobile)]
            let window = window.initialization_script(DEVICE);
            // No row of the system's over the keyboard (its arrows between fields, Done): a
            // terminal has its own keys there, and nothing else wants one.
            #[cfg(target_os = "ios")]
            let window = window.with_input_accessory_view_builder(|_| None);
            #[cfg(desktop)]
            let window = window
                // Let WebKit deliver dropped files to the composer under the pointer.
                .disable_drag_drop_handler()
                .title("Weave")
                .inner_size(1280.0, 820.0)
                .min_inner_size(720.0, 480.0);
            // The page is the window's title row, as Rex's is: no title bar over it, the
            // traffic lights at its top left, centred in its rails, which leave them room
            // (`--traffic-lights-width` in `src/styles.css`) and drag the window. Not for a
            // terminal check, whose page is one terminal.
            #[cfg(target_os = "macos")]
            let window = if checking {
                window
            } else {
                window
                    .title_bar_style(tauri::TitleBarStyle::Overlay)
                    .hidden_title(true)
                    .traffic_light_position(TRAFFIC_LIGHTS)
            };
            let window = window
                .on_navigation(own_page)
                .on_new_window(|_, _| NewWindowResponse::Deny)
                // A page that loads again starts its connections afresh: the old ones go.
                .on_page_load(move |_, payload| {
                    if payload.event() == PageLoadEvent::Started {
                        reloading.relay().close_all();
                        reloading.streams().close_all();
                    }
                })
                .build()?;
            // A check measures what's drawn, and a covered window draws nothing: in front.
            #[cfg(desktop)]
            if checking {
                let _ = window.set_focus();
            }
            #[cfg(mobile)]
            let _ = (window, checking);
            Ok(())
        })
        .build(tauri::generate_context!());
    match built {
        Ok(app) => app.run(|app, event| {
            // End captures and detach any native layers while the window manager still runs.
            if let tauri::RunEvent::Exit = event {
                app.state::<Arc<Core>>().streams().close_all();
            }
            // Clicking the Dock icon with no window open shows the window again.
            #[cfg(target_os = "macos")]
            if let tauri::RunEvent::Reopen { .. } = event
                && let Some(window) = app.get_webview_window("main")
            {
                let _ = window.show();
                let _ = window.set_focus();
            }
        }),
        Err(error) => {
            eprintln!("weave: couldn't start the app: {error}");
            std::process::exit(1);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::external_url;

    #[test]
    #[cfg(debug_assertions)]
    fn a_debug_chooser_cannot_change_the_url_or_leave_the_fixture() {
        let page = |arg: &str| super::fixture_page([arg.into()]);
        assert_eq!(page("weave://pair"), None);
        assert_eq!(
            page("--mock=desktop").as_deref(),
            Some("index.html?mock=desktop")
        );
        for arg in [
            "--mock",
            "--mock=",
            "--mock=../",
            "--mock=desk&terminal-check=t",
        ] {
            assert_eq!(page(arg).as_deref(), Some("index.html?mock=list"));
        }
    }

    #[test]
    fn opens_only_web_and_mail_links_without_echoing_private_data() {
        for url in [
            "https://example.org/a?message=one#two",
            "http://localhost:8080/",
            "mailto:person@example.org",
        ] {
            assert_eq!(external_url(url).unwrap().as_str(), url);
        }
        for url in [
            "file:///private/secret",
            "javascript:secret",
            "weave://pair/secret",
            "tauri://localhost/secret",
            "data:text/plain,secret",
            "relative/secret",
            "tel:secret",
        ] {
            assert!(!external_url(url).unwrap_err().contains("secret"));
        }
    }
}
