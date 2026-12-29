#[path = "../../../native/lab.rs"]
mod lab;

use tauri::LogicalPosition;
use tauri::Size;
use tauri::Webview;
use tauri::WebviewBuilder;
use tauri::Window;

type Engine = tauri::Wry;
const SHELL: &str = "tauri://localhost/";
const NAME: &str = "Tauri 2 · WKWebView";

fn attach(window: &Window, builder: WebviewBuilder<Engine>, size: Size) -> tauri::Result<Webview> {
    window.add_child(builder, LogicalPosition::new(0., 0.), size)
}

fn profile(builder: WebviewBuilder<Engine>, id: [u8; 16]) -> WebviewBuilder<Engine> {
    builder.data_store_identifier(id)
}

fn main() -> tauri::Result<()> {
    let builder = tauri::Builder::default();
    let context = tauri::generate_context!();
    if std::env::var("BROWSER_ZERO_CLEAR_WK").as_deref() == Ok("1") {
        return builder
            .setup(|app| {
                let handle = app.handle().clone();
                tauri::async_runtime::spawn(async move {
                    for id in lab::PROFILES {
                        if let Err(error) = handle.remove_data_store(id).await {
                            eprintln!("Could not remove Browser Zero store: {error}");
                            handle.exit(1);
                            return;
                        }
                    }
                    handle.exit(0);
                });
                Ok(())
            })
            .run(context);
    }
    lab::run(builder, context)
}
