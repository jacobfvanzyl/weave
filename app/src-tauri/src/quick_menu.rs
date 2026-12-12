//! Optional status item for reaching Weave from another Mac app. Only a count
//! and command availability leave the page. The menu never holds work titles
//! or a command to act on a pending request without opening the app first.

use std::sync::Mutex;
use std::sync::PoisonError;

use serde::Deserialize;
use tauri::AppHandle;
use tauri::Emitter as _;
use tauri::Manager as _;
use tauri::Runtime;
use tauri::image::Image;
use tauri::menu::MenuBuilder;
use tauri::menu::MenuItem;
use tauri::menu::MenuItemBuilder;
use tauri::tray::TrayIconBuilder;

const ID: &str = "weave-quick-menu";
const SHOW: &str = "quick:show";
const ENTRIES: [(&str, &str); 5] = [
    ("palette.open", "Search Weave…"),
    ("work.waiting", "Next Waiting Request"),
    ("home.open", "Home"),
    ("session.new", "New Session…"),
    ("worktree.new", "New Worktree…"),
];

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Status {
    waiting: u32,
    paired: bool,
    can_start: bool,
    can_worktree: bool,
}

impl Status {
    fn enabled(&self, command: &str) -> bool {
        self.paired
            && match command {
                "work.waiting" => self.waiting > 0,
                "session.new" => self.can_start,
                "worktree.new" => self.can_worktree,
                "palette.open" | "home.open" => true,
                _ => false,
            }
    }

    fn title(&self, has_icon: bool) -> String {
        match (has_icon, self.paired && self.waiting > 0) {
            (true, false) => String::new(),
            (true, true) => self.waiting.to_string(),
            (false, false) => "Weave".to_owned(),
            (false, true) => format!("Weave {}", self.waiting),
        }
    }
}

/// The app icon is the two-colour mark in assets/app-icon.svg. Use its
/// antialiasing as a template so AppKit supplies the appropriate tint.
fn template(icon: &Image<'_>) -> Option<Image<'static>> {
    let width = icon.width();
    let height = icon.height();
    if width != height || width < 8 {
        return None;
    }
    let start = width / 5;
    let side = width - start * 2;
    let mut rgba = Vec::with_capacity((side * side * 4) as usize);
    let mut visible = false;
    for row in start..start + side {
        for col in start..start + side {
            let offset = ((row * width + col) * 4) as usize;
            let pixel = icon.rgba().get(offset..offset + 4)?;
            // Red runs from 30 (background) to 250 (mark).
            let mask = u16::from(pixel[0].saturating_sub(30).min(220));
            let alpha = ((mask * u16::from(pixel[3])) / 220) as u8;
            visible |= alpha > 0;
            rgba.extend_from_slice(&[0, 0, 0, alpha]);
        }
    }
    visible.then(|| Image::new_owned(rgba, side, side))
}

struct Installed {
    has_icon: bool,
    items: Vec<MenuItem<tauri::Wry>>,
}

#[derive(Default)]
pub struct MenuState(Mutex<Option<Installed>>);

fn apply(app: &AppHandle, status: Option<Status>, state: &MenuState) -> tauri::Result<()> {
    let mut installed = state.0.lock().unwrap_or_else(PoisonError::into_inner);
    let Some(status) = status else {
        let _ = app.remove_tray_by_id(ID);
        *installed = None;
        return Ok(());
    };
    if let (Some(tray), Some(menu)) = (app.tray_by_id(ID), installed.as_ref()) {
        tray.set_title(Some(status.title(menu.has_icon)))?;
        for (item, (command, _)) in menu.items.iter().zip(ENTRIES) {
            item.set_enabled(status.enabled(command))?;
        }
        return Ok(());
    }
    let mut menu = MenuBuilder::new(app).text(SHOW, "Show Weave").separator();
    let mut entries = Vec::new();
    for (command, title) in ENTRIES {
        if command == "session.new" {
            menu = menu.separator();
        }
        let item = MenuItemBuilder::with_id(format!("quick:{command}"), title)
            .enabled(status.enabled(command))
            .build(app)?;
        menu = menu.item(&item);
        entries.push(item);
    }
    let menu = menu.build()?;
    let icon = app.default_window_icon().and_then(template);
    let has_icon = icon.is_some();
    let mut builder = TrayIconBuilder::with_id(ID)
        .tooltip("Weave")
        .menu(&menu)
        .title(status.title(has_icon));
    if let Some(icon) = icon {
        builder = builder.icon(icon).icon_as_template(true);
    }
    builder.build(app)?;
    *installed = Some(Installed {
        has_icon,
        items: entries,
    });
    Ok(())
}

#[tauri::command]
pub fn set_quick_menu(
    app: AppHandle,
    state: tauri::State<'_, MenuState>,
    status: Option<Status>,
) -> Result<(), String> {
    apply(&app, status, &state).map_err(|error| error.to_string())
}

fn command(id: &str) -> Option<&'static str> {
    ENTRIES
        .iter()
        .find_map(|(name, _)| (id.strip_prefix("quick:") == Some(*name)).then_some(*name))
}

/// Use the ordinary command event so a modal still guards the work behind it.
pub fn chosen<R: Runtime>(app: &AppHandle<R>, id: &str) -> bool {
    let action = command(id);
    if action.is_none() && id != SHOW {
        return false;
    }
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
        if let Some(name) = action {
            let _ = app.emit_to("main", "menu", name);
        }
    }
    true
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_safe_navigation_and_draft_actions_are_available() {
        assert_eq!(command("quick:palette.open"), Some("palette.open"));
        assert_eq!(command("quick:work.waiting"), Some("work.waiting"));
        for id in [
            "quick:session.end",
            "quick:screen.desktop",
            "quick:block.close",
            "worktree.new",
            SHOW,
        ] {
            assert_eq!(command(id), None);
        }
        let mut status = Status {
            waiting: 3,
            paired: true,
            can_start: true,
            can_worktree: false,
        };
        assert!(status.enabled("work.waiting") && status.enabled("session.new"));
        assert!(!status.enabled("worktree.new"));
        assert_eq!(status.title(true), "3");
        status.paired = false;
        assert!(ENTRIES.iter().all(|(command, _)| !status.enabled(command)));
        assert_eq!(status.title(true), "");
        assert_eq!(status.title(false), "Weave");
    }

    #[test]
    fn template_is_a_monochrome_mask_with_a_text_fallback() {
        let mut pixels = [30, 30, 46, 255].repeat(16 * 16);
        assert!(template(&Image::new(&pixels, 16, 16)).is_none());
        let middle = (8 * 16 + 8) * 4;
        pixels[middle..middle + 4].copy_from_slice(&[250, 179, 135, 255]);
        let Some(icon) = template(&Image::new(&pixels, 16, 16)) else {
            panic!("no mark in the icon");
        };
        assert_eq!(icon.width(), 10);
        assert_eq!(icon.rgba().iter().filter(|&&byte| byte > 0).count(), 1);
    }
}
