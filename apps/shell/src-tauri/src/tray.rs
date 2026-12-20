// Desktop: DevDash lives in the tray, like a chat app. Closing the window hides it, so notifications (a session that
// needs you, a teammate's message) keep coming; a click on the tray icon opens Hamasa's widget (widget.rs), and its
// menu opens DevDash or quits. Opening
// DevDash a second time (the Start menu, a shortcut) brings this window back instead of starting another copy
// (the single-instance plugin, registered first in lib.rs).
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Manager, Window, WindowEvent};
use tauri_plugin_notification::NotificationExt;

/// Shows the main window, restored and in front.
pub fn show(app: &AppHandle) {
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.unminimize();
        let _ = w.show();
        let _ = w.set_focus();
    }
}

/// The tray icon: a click opens Hamasa's widget (or DevDash, before a space is open), its menu opens either or quits.
pub fn create(app: &AppHandle) -> tauri::Result<()> {
    let hamasa = MenuItem::with_id(app, "hamasa", "Talk to Hamasa", true, Some(crate::widget::SHORTCUT))?;
    let open = MenuItem::with_id(app, "open", "Open DevDash", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", "Quit DevDash", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&hamasa, &open, &PredefinedMenuItem::separator(app)?, &quit])?;
    let mut tray = TrayIconBuilder::with_id("devdash")
        .tooltip(format!("DevDash: Hamasa ({})", crate::widget::SHORTCUT))
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id.as_ref() {
            "hamasa" => {
                let app = app.clone();
                std::thread::spawn(move || crate::widget::toggle(&app, false));
            }
            "open" => show(app),
            "quit" => app.exit(0),
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, .. } = event {
                let app = tray.app_handle().clone();
                std::thread::spawn(move || crate::widget::toggle(&app, true));
            }
        });
    if let Some(icon) = app.default_window_icon() {
        tray = tray.icon(icon.clone());
    }
    tray.build(app)?;
    Ok(())
}

/// Closing the main window hides it to the tray (other windows, like sign-in popups, close as usual). The first time,
/// a notification says where it went, so nobody thinks it quit and nobody wonders why it's still running. Hamasa's
/// widget (Alt+F4) just hides, ready for the next time.
pub fn on_window_event(window: &Window, event: &WindowEvent) {
    let WindowEvent::CloseRequested { api, .. } = event else { return };
    if window.label() == "hamasa" {
        api.prevent_close();
        let _ = window.hide();
        return;
    }
    if window.label() != "main" {
        return;
    }
    api.prevent_close();
    let _ = window.hide();
    let app = window.app_handle();
    let Ok(dir) = app.path().app_data_dir() else { return };
    let seen = dir.join("tray-hint-shown");
    if seen.exists() {
        return;
    }
    let _ = std::fs::create_dir_all(&dir).and_then(|_| std::fs::write(&seen, b"1"));
    let _ = app
        .notification()
        .builder()
        .title("DevDash is still running")
        .body("It's in the tray, so your notifications keep coming. Quit it from the tray icon's menu.")
        .show();
}
