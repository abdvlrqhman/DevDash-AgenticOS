// Desktop: Hamasa's widget, a small window in the screen's bottom-right corner with the chat alone (the space's
// /widget/hamasa page). Ctrl+Alt+Space or a click on the tray icon opens it, and again hides it; its Open DevDash button
// brings the main window up. It loads the space the main window has open, with the same bridge and the same (lack of)
// native permissions; with no space open yet, the shortcut shows the main window instead.
use tauri::{AppHandle, Manager, PhysicalPosition, Url, WebviewUrl, WebviewWindow, WebviewWindowBuilder};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, ShortcutState};
use tauri_plugin_opener::OpenerExt;

const LABEL: &str = "hamasa";
const PATH: &str = "/widget/hamasa";
pub const SHORTCUT: &str = "Ctrl+Alt+Space";
const WIDTH: f64 = 400.0;
const HEIGHT: f64 = 620.0;
const MARGIN: f64 = 12.0;

/// The shortcut, from anywhere. Another app may hold it already: then it's skipped (the tray icon still opens the
/// widget) rather than keeping DevDash from starting.
pub fn register(app: &AppHandle) {
    let registered = app.global_shortcut().on_shortcut(SHORTCUT, |app, _, event| {
        if event.state == ShortcutState::Pressed {
            let app = app.clone();
            std::thread::spawn(move || toggle(&app, false));
        }
    });
    if let Err(e) = registered {
        eprintln!("DevDash: couldn't register {SHORTCUT} for Hamasa: {e}");
    }
}

/// The origin of the space the main window has open (https://dev.example.com), if it's on one.
fn space(app: &AppHandle) -> Option<Url> {
    let url = app.get_webview_window("main")?.url().ok()?;
    if url.scheme() != "https" {
        return None;
    }
    Url::parse(&url.origin().ascii_serialization()).ok()
}

/// Opens the widget, or hides it when it's open. From the tray, an open widget always hides (the click itself takes its
/// focus); from the shortcut, an open widget in the background comes to the front first.
pub fn toggle(app: &AppHandle, from_tray: bool) {
    if let Some(w) = app.get_webview_window(LABEL) {
        if w.is_visible().unwrap_or(false) && (from_tray || w.is_focused().unwrap_or(false)) {
            let _ = w.hide();
            return;
        }
    }
    let Some(space) = space(app) else {
        crate::tray::show(app);
        return;
    };
    let Ok(target) = space.join(PATH) else { return };
    let w = match app.get_webview_window(LABEL) {
        Some(w) => {
            // The main window moved to another space since: the widget follows.
            if w.url().map(|u| u.origin() != target.origin()).unwrap_or(true) {
                let _ = w.navigate(target);
            }
            w
        }
        None => match build(app, target) {
            Some(w) => w,
            None => return,
        },
    };
    place(app, &w);
    let _ = w.show();
    let _ = w.unminimize();
    let _ = w.set_focus();
}

pub fn hide(app: &AppHandle) {
    if let Some(w) = app.get_webview_window(LABEL) {
        let _ = w.hide();
    }
}

/// The widget's Open DevDash: the main window, at `path` when it's a page of the space, and the widget put away.
pub fn open_app(app: &AppHandle, path: &str) {
    hide(app);
    crate::tray::show(app);
    // Same-origin paths only ("/sessions/…", never "//elsewhere"); the router picks the change up as Back/Forward does.
    if path.starts_with('/') && !path.starts_with("//") && !path.contains('\\') && space(app).is_some() {
        if let (Some(w), Ok(p)) = (app.get_webview_window("main"), serde_json::to_string(path)) {
            let _ = w.eval(&format!("history.pushState(null, '', {p}); dispatchEvent(new PopStateEvent('popstate'))"));
        }
    }
}

fn build(app: &AppHandle, target: Url) -> Option<WebviewWindow> {
    let (nav_app, new_app, origin) = (app.clone(), app.clone(), target.origin());
    let w = WebviewWindowBuilder::new(app, LABEL, WebviewUrl::External(target))
        .title("Hamasa")
        .initialization_script(crate::bridge())
        .inner_size(WIDTH, HEIGHT)
        .resizable(false)
        .maximizable(false)
        .minimizable(false)
        .decorations(false)
        .shadow(true) // also rounds its corners on Windows 11
        .always_on_top(true)
        .skip_taskbar(true)
        .visible(false)
        .disable_drag_drop_handler()
        .on_navigation(move |url| {
            if url.scheme() == "devdash-shell" {
                let (app, url) = (nav_app.clone(), url.clone());
                std::thread::spawn(move || crate::shell_action(&app, &url));
                return false;
            }
            // Another site opened in place: the system browser, not this little window.
            if crate::is_external(url) && url.origin() != origin {
                let _ = nav_app.opener().open_url(url.as_str(), None::<&str>);
                return false;
            }
            true
        })
        .on_new_window(move |url, _| {
            if crate::is_external(&url) {
                let _ = new_app.opener().open_url(url.as_str(), None::<&str>);
            }
            tauri::webview::NewWindowResponse::Deny
        })
        .build()
        .ok()?;
    let _ = w.set_background_color(Some(crate::background(&w)));
    Some(w)
}

/// The bottom-right corner of the screen the pointer is on, above the taskbar.
fn place(app: &AppHandle, w: &WebviewWindow) {
    let monitor = app
        .cursor_position()
        .ok()
        .and_then(|p| app.monitor_from_point(p.x, p.y).ok().flatten())
        .or_else(|| app.primary_monitor().ok().flatten());
    let Some(m) = monitor else { return };
    let (area, scale) = (m.work_area(), m.scale_factor());
    let size = w.outer_size().unwrap_or(tauri::PhysicalSize::new((WIDTH * scale) as u32, (HEIGHT * scale) as u32));
    let margin = (MARGIN * scale) as i32;
    let x = area.position.x + area.size.width as i32 - size.width as i32 - margin;
    let y = area.position.y + area.size.height as i32 - size.height as i32 - margin;
    let _ = w.set_position(PhysicalPosition::new(x.max(area.position.x), y.max(area.position.y)));
}
