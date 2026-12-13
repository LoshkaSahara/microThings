//! Privileged payloads go directly to the chosen renderer. No script evaluation.
use crate::host::{AppHandle, Window};
use serde::Serialize;

pub fn send(window: &Window, event: &str, payload: impl Serialize) -> Result<(), String> {
    window.emit(&format!("microthings-private:{event}"), payload)
}

pub fn send_to(
    _app: &AppHandle,
    label: &str,
    event: &str,
    payload: impl Serialize,
) -> Result<(), String> {
    // The main process drops events for closed windows. Avoid an extra RPC in
    // audio workers and never convert a private event into a broadcast.
    if !matches!(label, "micro-meet" | "micro-meet-recorder") {
        return Err("Недопустимый получатель события встречи".into());
    }
    send(&Window::new(label), event, payload)
}
