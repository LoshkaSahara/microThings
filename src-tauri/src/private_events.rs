//! Tauri 2.12 event listeners with target Any can observe emit_to events.
//! Deliver sensitive payloads only into the explicitly selected webview.
use serde::Serialize;
use tauri::{Manager, WebviewWindow};

pub fn send(window: &WebviewWindow, event: &str, payload: impl Serialize) -> Result<(), String> {
    let args = serde_json::to_string(&(format!("microthings-private:{event}"), payload))
        .map_err(|error| error.to_string())?;
    window.eval(format!("((args) => window.dispatchEvent(new CustomEvent(args[0], {{ detail: args[1] }})))({args});"))
        .map_err(|error| error.to_string())
}

pub fn send_to(
    app: &tauri::AppHandle,
    label: &str,
    event: &str,
    payload: impl Serialize,
) -> Result<(), String> {
    if let Some(window) = app.get_webview_window(label) {
        send(&window, event, payload)?;
    }
    Ok(())
}
