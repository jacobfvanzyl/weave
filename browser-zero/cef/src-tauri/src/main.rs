#[path = "../../../native/lab.rs"]
mod lab;

use tauri::LogicalPosition;
use tauri::Size;
use tauri::Webview;
use tauri::WebviewBuilder;
use tauri::Window;
use tauri_runtime_cef::Cef;
use tauri_runtime_cef::SandboxPolicy;

type Engine = tauri::DynRuntime;
const SHELL: &str = "http://tauri.localhost/";
const NAME: &str = "Tauri 3 α · CEF";

fn attach(window: &Window, builder: WebviewBuilder<Engine>, size: Size) -> tauri::Result<Webview> {
    window.add_child(builder.position(LogicalPosition::new(0., 0.)).size(size))
}

fn profile(builder: WebviewBuilder<Engine>, id: [u8; 16]) -> WebviewBuilder<Engine> {
    builder.profile_identifier(id)
}

#[tauri_runtime_cef::cef_entry_point]
fn main() {
    if let Err(error) = start() {
        eprintln!("Browser Zero: {error}");
        std::process::exit(1);
    }
}

fn start() -> Result<(), Box<dyn std::error::Error>> {
    let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../..")
        .canonicalize()?
        .join("artifacts/cef");
    std::fs::create_dir_all(&root)?;
    let cef = Cef::default()
        .sandbox(SandboxPolicy::Required)
        .root_cache_path(root);
    lab::run(
        tauri::Builder::default().runtime(cef),
        tauri::generate_context!(),
    )?;
    Ok(())
}
