// The two ports of this experiment share everything except runtime bootstrap,
// the initial child geometry API and profile selection.
use std::time::Duration;

use serde::Deserialize;
use tauri::LogicalPosition;
use tauri::LogicalSize;
use tauri::Manager;
use tauri::Rect;
use tauri::Webview;
use tauri::WebviewBuilder;
use tauri::WebviewUrl;
use tauri::WindowBuilder;
use tauri::menu::Menu;
use tauri::menu::MenuItem;
use tauri::menu::Submenu;
use tauri::webview::NewWindowResponse;
use tauri::webview::PermissionResponse;
use tiny_http::Header;
use tiny_http::Response;
use tiny_http::Server;

use crate::Engine;

const HOME: &str = "http://127.0.0.1:43841/";
const DETAILS: &str = "http://127.0.0.1:43841/details";
const EXPORT: &str = "http://127.0.0.1:43841/export";
pub const PROFILES: [[u8; 16]; 2] = [
    0x7bd14bbe_e134_44c6_b1cb_2318b947a018_u128.to_be_bytes(),
    0x45f814ce_ebaf_4bec_9e5f_9165dc48d598_u128.to_be_bytes(),
];

fn fixtures() -> std::io::Result<()> {
    // Never reuse a server already running on the persistence test origin.
    let server = Server::http("127.0.0.1:43841").map_err(std::io::Error::other)?;
    std::thread::spawn(move || {
        for req in server.incoming_requests() {
            let valid_host = req
                .headers()
                .iter()
                .any(|h| h.field.equiv("Host") && h.value.as_str() == "127.0.0.1:43841");
            let (mime, data) = match (valid_host, req.method(), req.url()) {
                (true, tiny_http::Method::Get, "/" | "/details") => (
                    "text/html; charset=utf-8",
                    include_str!("../fixture/index.html"),
                ),
                (true, tiny_http::Method::Get, "/page.js") => {
                    ("text/javascript", include_str!("../fixture/page.js"))
                }
                (true, tiny_http::Method::Get, "/export") => (
                    "application/octet-stream",
                    include_str!("../fixture/sample.txt"),
                ),
                _ => {
                    let _ = req.respond(Response::empty(404));
                    continue;
                }
            };
            let mut response = Response::from_string(data);
            for (key, value) in [
                ("Content-Type", mime),
                ("Cache-Control", "no-store"),
                ("X-Frame-Options", "DENY"),
                ("X-Content-Type-Options", "nosniff"),
            ] {
                if let Ok(h) = Header::from_bytes(key.as_bytes(), value.as_bytes()) {
                    response.add_header(h);
                }
            }
            let _ = req.respond(response);
        }
    });
    Ok(())
}

#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
enum Block {
    A,
    B,
}

#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
enum Action {
    Focus,
    Back,
    Forward,
    Reload,
    Home,
    Inspect,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Bounds {
    x: u32,
    y: u32,
    width: u32,
    height: u32,
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase", deny_unknown_fields)]
enum Request {
    Layout { bounds: Option<[Bounds; 2]> },
    Browser { block: Block, action: Action },
    Review {},
}

fn guest(shell: &Webview, block: Block) -> Result<Webview, String> {
    let label = match block {
        Block::A => "a",
        Block::B => "b",
    };
    shell
        .get_webview(label)
        .ok_or_else(|| format!("Missing Block {label}"))
}

fn layout(shell: &Webview, bounds: Option<[Bounds; 2]>) -> tauri::Result<()> {
    let views = [shell.get_webview("a"), shell.get_webview("b")];
    let [Some(a), Some(b)] = views else {
        return Err(tauri::Error::WebviewNotFound);
    };
    if let Some(pair) = bounds {
        for (view, r) in [a, b].into_iter().zip(pair) {
            view.set_bounds(Rect {
                position: LogicalPosition::new(r.x as f64, r.y as f64).into(),
                size: LogicalSize::new(r.width as f64, r.height as f64).into(),
            })?;
            view.show()?;
        }
    } else {
        a.hide()?;
        b.hide()?;
        shell.set_focus()?;
    }
    Ok(())
}

fn browse(view: &Webview, action: Action) -> tauri::Result<()> {
    match action {
        Action::Focus => view.set_focus(),
        Action::Back => view.eval("history.back()"),
        Action::Forward => view.eval("history.forward()"),
        Action::Reload => view.reload(),
        Action::Home => view.navigate(HOME.parse().map_err(tauri::Error::InvalidUrl)?),
        Action::Inspect => {
            #[cfg(debug_assertions)]
            view.open_devtools();
            Ok(())
        }
    }
}

// WK may report the custom-protocol origin without the trailing slash.
fn shell_url(url: &str) -> bool {
    url == crate::SHELL || Some(url) == crate::SHELL.strip_suffix('/')
}

#[tauri::command]
async fn control(webview: Webview, request: Request) -> Result<String, String> {
    if webview.label() != "shell" || !shell_url(webview.url().map_err(|e| e.to_string())?.as_str())
    {
        return Err("Shell only".into());
    }
    match request {
        Request::Layout { bounds } => {
            layout(&webview, bounds).map_err(|e| e.to_string())?;
            Ok(crate::NAME.into())
        }
        Request::Browser { block, action } => {
            browse(&guest(&webview, block)?, action).map_err(|e| e.to_string())?;
            Ok("Requested".into())
        }
        Request::Review {} => {
            let a = guest(&webview, Block::A)?;
            if a.url().map_err(|e| e.to_string())?.as_str() != HOME {
                return Err("Open the fixture home in A".into());
            }
            let (tx, rx) = tokio::sync::oneshot::channel();
            // eval_with_callback takes Fn. Resolve at most once, without blocking the UI thread.
            let sender = std::sync::Mutex::new(Some(tx));
            a.eval_with_callback(include_str!("../fixture/review.js"), move |value| {
                if let Ok(mut sender) = sender.lock()
                    && let Some(tx) = sender.take()
                {
                    let _ = tx.send(value == "true");
                }
            })
            .map_err(|e| e.to_string())?;
            match tokio::time::timeout(Duration::from_secs(3), rx).await {
                Ok(Ok(true)) => Ok("A · Sample reviewed".into()),
                Ok(Ok(false)) => Err("Expected A · Lake · Home".into()),
                _ => Err("Review unconfirmed, check the page".into()),
            }
        }
    }
}

pub fn run(builder: tauri::Builder<Engine>, context: tauri::Context<Engine>) -> tauri::Result<()> {
    builder
        .menu(|app| {
            let menu = Menu::default(app)?;
            let blocks = Submenu::new(app, "Blocks", true)?;
            for (id, name, key) in [
                ("shell", "Focus layout", "Cmd+0"),
                ("a", "Focus A", "Cmd+1"),
                ("b", "Focus B", "Cmd+2"),
            ] {
                blocks.append(&MenuItem::with_id(app, id, name, true, Some(key))?)?;
            }
            menu.append(&blocks)?;
            Ok(menu)
        })
        .on_menu_event(|app, event| {
            let id: &str = event.id().as_ref();
            if matches!(id, "shell" | "a" | "b")
                && let Some(shell) = app.get_webview("shell")
            {
                // Go through the shell's modal guard even with keyboard focus in a guest.
                let _ = shell.set_focus();
                let _ = shell.eval(format!(
                    "window.dispatchEvent(new CustomEvent('focus-block',{{detail:'{id}'}}))"
                ));
            }
        })
        .setup(|app| {
            fixtures()?;
            let window = WindowBuilder::new(app, "project")
                .title(crate::NAME)
                .inner_size(1120., 760.)
                .min_inner_size(820., 540.)
                .build()?;
            let shell = WebviewBuilder::new("shell", WebviewUrl::default())
                .auto_resize()
                .on_navigation(|url| shell_url(url.as_str()))
                .on_new_window(|_, _| NewWindowResponse::Deny);
            // Add the full-window React child first, underneath both guest children.
            crate::attach(&window, shell, window.inner_size()?.into())?;
            for (label, id) in ["a", "b"].into_iter().zip(PROFILES) {
                let builder = WebviewBuilder::new(label, WebviewUrl::External(HOME.parse()?))
                    .focused(false)
                    .on_navigation(move |url| {
                        let allow = matches!(url.as_str(), HOME | DETAILS | EXPORT);
                        if !allow {
                            eprintln!("{label} navigation denied")
                        }
                        allow
                    })
                    .on_new_window(move |_, _| {
                        eprintln!("{label} popup denied");
                        NewWindowResponse::Deny
                    })
                    .on_download(move |_, _| {
                        eprintln!("{label} download denied");
                        false
                    })
                    .on_permission_request(|_, _| PermissionResponse::Deny);
                crate::attach(
                    &window,
                    crate::profile(builder, id),
                    LogicalSize::new(1., 1.).into(),
                )?;
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![control])
        .run(context)
}
