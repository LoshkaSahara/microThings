// Platform selector for microCapture.
// Keep the module name stable so main.rs and frontend IPC commands do not change.

#[cfg(target_os = "windows")]
#[path = "micro_capture_windows.rs"]
mod backend;

use serde::Serialize;
use tauri::AppHandle;

// Linux backend remains intentionally disabled until its PipeWire / XDG Portal
// implementation is developed.
#[cfg(not(target_os = "windows"))]
#[path = "micro_capture_linux.rs"]
mod backend;

pub use self::backend::*;

/// Writes frontend export-route diagnostics to the native terminal.
/// WebView console messages are not reliably visible in `tauri dev` output.
#[tauri::command]
pub fn log_export_diagnostic(message: String) {
    let safe_message: String = message.chars().take(2_000).collect();
    eprintln!("{safe_message}");
}

/// Writes overlay and monitor-selection diagnostics to the native terminal.
/// WebView console messages are not reliably visible in `tauri dev` output.
#[tauri::command]
pub fn log_capture_overlay_diagnostic(message: String) {
    let safe_message: String = message.chars().take(4_000).collect();
    eprintln!("{safe_message}");
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CaptureMonitorPosition {
    pub x: i32,
    pub y: i32,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CaptureMonitorSize {
    pub width: u32,
    pub height: u32,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CaptureMonitorInfo {
    pub name: String,
    pub position: CaptureMonitorPosition,
    pub size: CaptureMonitorSize,
    pub scale_factor: f64,
    pub is_primary: bool,
}

/// Returns the native display inventory to the overlay. Use the same Rust
/// monitor enumeration as the hotkey handler so the selector cannot disagree
/// with the monitor that Windows Graphics Capture will later open.
#[tauri::command]
pub fn list_capture_monitors(app: AppHandle) -> Result<Vec<CaptureMonitorInfo>, String> {
    let monitors = app
        .available_monitors()
        .map_err(|error| format!("Не удалось получить список экранов: {error}"))?;
    let primary_name = app
        .primary_monitor()
        .map_err(|error| format!("Не удалось определить основной экран: {error}"))?
        .and_then(|monitor| monitor.name().cloned());

    monitors
        .into_iter()
        .map(|monitor| {
            let name = monitor
                .name()
                .cloned()
                .ok_or_else(|| "У одного из дисплеев отсутствует системное имя".to_string())?;
            let position = monitor.position();
            let size = monitor.size();
            Ok(CaptureMonitorInfo {
                is_primary: primary_name
                    .as_deref()
                    .map(|primary| primary.eq_ignore_ascii_case(&name))
                    .unwrap_or(false),
                name,
                position: CaptureMonitorPosition {
                    x: position.x,
                    y: position.y,
                },
                size: CaptureMonitorSize {
                    width: size.width,
                    height: size.height,
                },
                scale_factor: monitor.scale_factor(),
            })
        })
        .collect()
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RegionRecordingOptions {
    pub monitor_name: String,
    pub overlay_label: String,
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
    pub scale_factor: f64,
    pub system_audio: bool,
    pub microphone_audio: bool,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MediaRecorderExport {
    pub session_id: String,
    pub output_path: String,
    pub chunk_count: u32,
    pub expected_size: u64,
    pub frame_count: u32,
    pub fps: u32,
    pub duration: f64,
    pub mime_type: String,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Mp4Export {
    pub session_id: String,
    pub output_path: String,
    pub width: u32,
    pub height: u32,
    pub fps: u32,
    pub frame_count: u32,
    pub quality_preset: String,
}
