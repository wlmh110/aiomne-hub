// AIOmne desktop client — Tauri shell.
//
// Loads the same renderer as the Electron shell. The narrow `window.aiomne`
// bridge (renderer/tauri-bridge.js) funnels every call through these commands,
// which talk to the local agent's control API on 127.0.0.1 (token file
// `~/.aiomne/local-token.json`). Nothing is exposed to the network.
//
// Tray parity with the Electron client: the window's close button hides the
// window instead of exiting; the app exits only from the tray menu's "Quit"
// item (or the renderer's restart action, which restarts in place).
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod connection_code;
mod desktop_update;
mod language;

use serde_json::Value;
use std::io::{Read, Write};
use std::net::TcpStream;
use tauri::menu::{MenuBuilder, MenuItem, MenuItemBuilder};
use tauri::tray::TrayIconBuilder;
use tauri::{Manager, WindowEvent};

/// Tray icon id (also used in log lines and for debuggability).
const TRAY_ID: &str = "aiomne-tray";
/// Label of the window declared in tauri.conf.json.
const MAIN_WINDOW_LABEL: &str = "main";

/// Append a timestamped line to `%LOCALAPPDATA%\AIOmne\logs\tauri-desktop.log`.
///
/// The release binary is a GUI-subsystem executable, so stderr is only visible
/// when the parent explicitly passes redirected handles (e.g. Start-Process
/// -RedirectStandardError). The file always records the same lines, which is
/// what the build/verification scripts read to prove the tray code path ran.
fn desktop_log(message: &str) {
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let line = format!("[{stamp}] [aiomne-desktop] {message}");
    eprintln!("{line}");

    let base = std::env::var_os("LOCALAPPDATA")
        .map(std::path::PathBuf::from)
        .or_else(|| {
            std::env::var_os("USERPROFILE")
                .map(|home| std::path::PathBuf::from(home).join("AppData").join("Local"))
        });
    if let Some(base) = base {
        let dir = base.join("AIOmne").join("logs");
        if std::fs::create_dir_all(&dir).is_ok() {
            if let Ok(mut file) = std::fs::OpenOptions::new()
                .create(true)
                .append(true)
                .open(dir.join("tauri-desktop.log"))
            {
                let _ = writeln!(file, "{line}");
            }
        }
    }
}

fn local_api() -> Result<(u16, String), String> {
    let home = std::env::var("USERPROFILE")
        .or_else(|_| std::env::var("HOME"))
        .map_err(|e| e.to_string())?;
    let token_path = std::path::Path::new(&home)
        .join(".aiomne")
        .join("local-token.json");
    let raw = std::fs::read_to_string(&token_path).map_err(|_| "not_installed".to_string())?;
    let cfg: Value = serde_json::from_str(&raw).map_err(|e| format!("bad token file: {e}"))?;
    let port = cfg.get("port").and_then(|p| p.as_u64()).unwrap_or(8791) as u16;
    let token = cfg
        .get("token")
        .and_then(|t| t.as_str())
        .unwrap_or("")
        .to_string();
    Ok((port, token))
}

fn request(method: &str, path: &str, body: Option<&str>) -> Result<Value, String> {
    let (port, token) = local_api()?;
    let mut stream = TcpStream::connect(("127.0.0.1", port))
        .map_err(|_| "not_running".to_string())?;
    stream
        .set_read_timeout(Some(std::time::Duration::from_secs(match path {
            "/devices" | "/connection-code" => 15,
            "/config" if method == "POST" => 20,
            _ => 10,
        })))
        .ok();
    let payload = body.unwrap_or("");
    let head = format!(
        "{method} {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nx-aiomne-token: {token}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
        payload.len()
    );
    stream
        .write_all(head.as_bytes())
        .and_then(|_| stream.write_all(payload.as_bytes()))
        .map_err(|e| e.to_string())?;
    let mut raw = String::new();
    stream.read_to_string(&mut raw).map_err(|e| e.to_string())?;
    let (head_part, body_part) = raw.split_once("\r\n\r\n").unwrap_or(("", ""));
    let status = head_part.lines().next().unwrap_or("");
    if status.contains(" 401") {
        return Err("unauthorized".to_string());
    }
    if matches!(path, "/connection-code" | "/updates" | "/devices") {
        match status.split_whitespace().nth(1) {
            Some("200") => {}
            Some("404") => return Err("unsupported".into()),
            Some("409") => return Err("offline".into()),
            _ => return Err("unavailable".into()),
        }
    }
    serde_json::from_str(body_part.trim()).map_err(|_| "bad response".into())
}

/* ----------------------------------------------------------------- commands */

// Tauri runs *synchronous* commands on the main thread. A blocking loopback HTTP
// read there freezes the window (the renderer polls every 2 s), so every command
// that does IO is async and runs on the blocking pool.
#[tauri::command]
async fn desktop_update() -> Option<Value> {
    tauri::async_runtime::spawn_blocking(desktop_update::read)
        .await
        .ok()
        .flatten()
}

#[tauri::command]
async fn agent_get(path: String) -> Result<Value, String> {
    if !matches!(path.as_str(), "/status" | "/config" | "/metrics") {
        return Err("unsupported".into());
    }
    tauri::async_runtime::spawn_blocking(move || request("GET", &path, None))
        .await
        .map_err(|e| e.to_string())?
}

fn valid_device_request(body: &Value) -> bool {
    let Some(fields) = body.as_object() else { return false };
    let mode = matches!(body["mode"].as_str(), Some("plan" | "edit" | "bypass"));
    let id = body["id"].as_str().is_some_and(|s| {
        s.len() == 22 && s.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
    });
    match body["action"].as_str() {
        Some("enableEncryption") => fields.len() == 3 && body["hub"].is_string() && body["room"].is_string(),
        Some("list") => fields.len() == 1,
        Some("create") => mode && body["name"].as_str().is_some_and(|s| s.encode_utf16().count() <= 80)
            && (fields.len() == 3 || (fields.len() == 4 && body["webUrl"].is_string())),
        Some("update") => fields.len() == 3 && id && mode,
        Some("revoke") => fields.len() == 2 && id,
        _ => false,
    }
}

#[cfg(test)]
#[test]
fn device_management_only_forwards_expected_fields() {
    use serde_json::json;
    let id = "a".repeat(22);
    for body in [
        json!({"action":"enableEncryption","hub":"wss://example.org","room":"main"}),
        json!({"action":"list"}),
        json!({"action":"create","name":"tablet","mode":"plan","webUrl":"https://example.org/"}),
        json!({"action":"update","id":id,"mode":"edit"}),
        json!({"action":"revoke","id":id}),
    ] {
        assert!(valid_device_request(&body));
    }
    for body in [
        json!({"action":"list","token":"extra"}),
        json!({"action":"create","name":"tablet","mode":"other"}),
        json!({"action":"update","id":"invalid","mode":"edit"}),
        json!({"action":"revoke","id":id,"mode":"edit"}),
        json!({"action":"create","name":"tablet","mode":"plan","expiresAt":42}),
    ] {
        assert!(!valid_device_request(&body));
    }
}

#[tauri::command]
async fn agent_post(path: String, body: Value) -> Result<Value, String> {
    match path.as_str() {
        "/config" | "/mode" => {}
        "/devices" if valid_device_request(&body) => {}
        "/updates" => {
            let fields = body.as_object().ok_or("invalid update request")?;
            if fields.len() != 1
                || !(body["enabled"].is_boolean() || body["check"].as_bool() == Some(true))
            {
                return Err("invalid update request".into());
            }
        }
        _ => return Err("unsupported".into()),
    }
    let body = body.to_string();
    tauri::async_runtime::spawn_blocking(move || request("POST", &path, Some(&body)))
        .await
        .map_err(|e| e.to_string())?
}

/// UI copy actions only (an invitation URL or an E2E field). The server
/// connection code is retrieved and copied by a separate native-only command.
#[tauri::command]
async fn copy_text(window: tauri::WebviewWindow, text: String) -> Value {
    #[cfg(windows)]
    if window.label() == MAIN_WINDOW_LABEL && !text.is_empty() && text.len() <= 4096 && !text.contains('\0') {
        let handle = window.hwnd().ok().map(|hwnd| hwnd.0 as isize);
        if let Some(owner) = handle {
            let bytes = text.len();
            if tauri::async_runtime::spawn_blocking(move || connection_code::write(owner, &text))
                .await.unwrap_or(false)
            {
                return serde_json::json!({"ok":true,"bytes":bytes});
            }
        }
    }
    serde_json::json!({"ok":false,"error":{"kind":"clipboard"}})
}

#[tauri::command]
async fn copy_connection_code(window: tauri::WebviewWindow) -> Value {
    #[cfg(windows)]
    if window.label() == MAIN_WINDOW_LABEL {
        let handle = window.hwnd().ok().map(|hwnd| hwnd.0 as isize);
        if let Some(owner) = handle {
            return tauri::async_runtime::spawn_blocking(move || {
                connection_code::copy_response(request("POST", "/connection-code", Some("{}")),
                    |code| connection_code::write(owner, code))
            })
            .await
            .unwrap_or_else(|_| serde_json::json!({"ok":false,"error":{"kind":"unavailable"}}));
        }
    }
    serde_json::json!({"ok":false,"error":{"kind":"unsupported"}})
}

/// Autostart via the per-user Run key (same effect as Electron's login item).
///
/// `reg.exe` is a console program: launching it from a GUI process without
/// CREATE_NO_WINDOW pops a black console window on the user's desktop. It is
/// also polled by the renderer, so the result is cached for 30 s.
#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

fn reg_command() -> std::process::Command {
    #[allow(unused_mut)]
    let mut cmd = std::process::Command::new("reg");
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    cmd
}

static AUTOSTART_CACHE: std::sync::OnceLock<std::sync::Mutex<Option<(std::time::Instant, bool)>>> =
    std::sync::OnceLock::new();

fn autostart_enabled() -> bool {
    let cache = AUTOSTART_CACHE.get_or_init(|| std::sync::Mutex::new(None));
    if let Ok(guard) = cache.lock() {
        if let Some((at, value)) = *guard {
            if at.elapsed() < std::time::Duration::from_secs(30) {
                return value;
            }
        }
    }
    let enabled = reg_command()
        .args([
            "query",
            "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run",
            "/v",
            "AIOmne",
        ])
        .output()
        .map(|o| o.status.success())
        .unwrap_or(false);
    if let Ok(mut guard) = cache.lock() {
        *guard = Some((std::time::Instant::now(), enabled));
    }
    enabled
}

fn remember_autostart(value: bool) {
    let cache = AUTOSTART_CACHE.get_or_init(|| std::sync::Mutex::new(None));
    if let Ok(mut guard) = cache.lock() {
        *guard = Some((std::time::Instant::now(), value));
    }
}

#[tauri::command]
async fn set_autostart(on: bool) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || set_autostart_sync(on))
        .await
        .map_err(|e| e.to_string())?
}

fn set_autostart_sync(on: bool) -> Result<Value, String> {
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    let exe = exe.to_string_lossy().to_string();
    if on {
        let status = reg_command()
            .args([
                "add",
                "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run",
                "/v",
                "AIOmne",
                "/t",
                "REG_SZ",
                "/d",
                &format!("\"{exe}\" --tray"),
                "/f",
            ])
            .status()
            .map_err(|e| e.to_string())?;
        remember_autostart(status.success());
        Ok(serde_json::json!({ "ok": status.success(), "enabled": status.success() }))
    } else {
        let status = reg_command()
            .args([
                "delete",
                "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run",
                "/v",
                "AIOmne",
                "/f",
            ])
            .status()
            .map_err(|e| e.to_string())?;
        remember_autostart(false);
        Ok(serde_json::json!({ "ok": true, "enabled": false, "removed": status.success() }))
    }
}

#[tauri::command]
async fn get_autostart() -> Value {
    let enabled = tauri::async_runtime::spawn_blocking(autostart_enabled)
        .await
        .unwrap_or(false);
    serde_json::json!({ "enabled": enabled, "detail": if enabled { "launch AIOmne when you sign in" } else { "not registered" } })
}

#[tauri::command]
fn app_restart(app: tauri::AppHandle) {
    app.restart();
}

struct TrayLabels {
    open: MenuItem<tauri::Wry>,
    quit: MenuItem<tauri::Wry>,
    locale: std::sync::Mutex<&'static str>,
}

fn apply_language(app: &tauri::AppHandle, preference: String, system_tag: Option<String>) -> Value {
    let locale = language::resolve(&preference, system_tag.as_deref());
    if let Some(labels) = app.try_state::<TrayLabels>() {
        if let Ok(mut current) = labels.locale.lock() {
            if *current != locale {
                let (open, quit) = language::menu(locale);
                if labels.open.set_text(open).is_ok() && labels.quit.set_text(quit).is_ok() {
                    *current = locale;
                }
            }
        }
    }
    serde_json::json!({ "preference": preference, "locale": locale })
}

#[tauri::command]
async fn get_language(app: tauri::AppHandle, system_tag: Option<String>) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let preference = language::read(language::preference_path().as_deref());
        apply_language(&app, preference, system_tag)
    })
    .await
    .map_err(|e| e.to_string())
}

#[tauri::command]
async fn set_language(
    app: tauri::AppHandle,
    preference: String,
    system_tag: Option<String>,
) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let file = language::preference_path().ok_or("language_save_failed")?;
        language::write(&file, &preference)?;
        Ok(apply_language(&app, preference, system_tag))
    })
    .await
    .map_err(|e| e.to_string())?
}

/* -------------------------------------------------------------------- tray */

/// Show, restore and focus the main window (tray "Open AIOmne", left click).
fn show_main_window(app: &tauri::AppHandle) {
    match app.get_webview_window(MAIN_WINDOW_LABEL) {
        Some(window) => {
            let _ = window.unminimize();
            let _ = window.show();
            let _ = window.set_focus();
            desktop_log("tray: main window shown and focused");
        }
        None => desktop_log("tray: main window not found (expected label `main`)"),
    }
}

/// Build the notification-area icon and its "Open AIOmne" / "Quit" menu.
///
/// Tauri keeps the tray icon alive in the app manager (reference-counted), so
/// the local handle may be dropped when this setup closure returns.
fn setup_tray(app: &tauri::App) -> tauri::Result<()> {
    let preference = language::read(language::preference_path().as_deref());
    let locale = language::resolve(&preference, None);
    let (open_text, quit_text) = language::menu(locale);
    let open = MenuItemBuilder::with_id("open", open_text).build(app)?;
    let quit = MenuItemBuilder::with_id("quit", quit_text).build(app)?;
    let menu = MenuBuilder::new(app).items(&[&open, &quit]).build()?;

    let mut tray = TrayIconBuilder::with_id(TRAY_ID)
        .tooltip("AIOmne")
        .menu(&menu)
        // Left click opens the window (Electron parity); right click opens the menu.
        .show_menu_on_left_click(cfg!(target_os = "macos"))
        .on_menu_event(|app, event| match event.id.as_ref() {
            "open" => show_main_window(app),
            "quit" => {
                desktop_log("tray: 'Quit' selected — exiting AIOmne");
                app.exit(0);
            }
            other => desktop_log(&format!("tray: unhandled menu item '{other}'")),
        })
        .on_tray_icon_event(|tray, event| {
            if let tauri::tray::TrayIconEvent::Click {
                button: tauri::tray::MouseButton::Left,
                button_state: tauri::tray::MouseButtonState::Up,
                ..
            } = event
            {
                if !cfg!(target_os = "macos") {
                    show_main_window(tray.app_handle());
                }
            }
        });

    match app.default_window_icon() {
        Some(icon) => tray = tray.icon(icon.clone()),
        None => desktop_log("tray: WARNING no default window icon available"),
    }

    let _tray = tray.build(app)?;
    app.manage(TrayLabels { open, quit, locale: std::sync::Mutex::new(locale) });
    desktop_log(&format!("tray: icon created (id=aiomne-tray; language={locale})"));
    Ok(())
}

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, args, _| {
            if !args.iter().any(|arg| arg == "--tray") {
                show_main_window(app);
            }
        }))
        .setup(|app| {
            let quiet = std::env::args_os().any(|arg| arg == "--tray");
            if let Err(err) = setup_tray(app) {
                desktop_log(&format!("tray: creation failed: {err}"));
                show_main_window(app.handle());
            } else if !quiet {
                show_main_window(app.handle());
            } else {
                desktop_log("login: started in the notification area");
            }
            Ok(())
        })
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                if window.label() == MAIN_WINDOW_LABEL && window.app_handle().tray_by_id(TRAY_ID).is_some() {
                    // Same behaviour as the Electron main process: hide to tray,
                    // never exit on window close. Quit only from the tray menu.
                    api.prevent_close();
                    match window.hide() {
                        Ok(()) => desktop_log(
                            "main window: close requested -> hidden to tray (process stays alive)",
                        ),
                        Err(err) => {
                            desktop_log(&format!("main window: hide failed: {err}"));
                        }
                    }
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            desktop_update,
            agent_get,
            agent_post,
            copy_text,
            copy_connection_code,
            get_language,
            set_language,
            set_autostart,
            get_autostart,
            app_restart
        ])
        .run(tauri::generate_context!())
        .expect("error while running AIOmne");
}
