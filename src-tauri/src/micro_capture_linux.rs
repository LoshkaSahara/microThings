//! Disabled non-Windows microCapture backend.
//!
//! This file exists only to keep the platform boundary explicit and allow the
//! rest of microThings to build on non-Windows targets. Screen recording,
//! region selection, MP4/GIF export and clipboard integration are intentionally
//! unavailable here for now. Implement the Linux backend later using
//! XDG Desktop Portal + PipeWire + GStreamer, with a separate clipboard path.

use crate::host::{AppHandle, State, Window};
use serde::Serialize;

const DISABLED_MESSAGE: &str =
    "microCapture пока отключён на этой платформе. Linux backend будет реализован отдельно.";

#[derive(Default)]
pub struct CaptureState {}

impl CaptureState {
    pub fn is_busy(&self) -> bool {
        false
    }
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RecordedAudioTrack {
    pub source: String,
    pub path: String,
    pub channels: u16,
    pub sample_rate: u32,
    pub duration_seconds: f64,
    pub offset_ms: i64,
    pub waveform: Vec<u8>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RecordedCapture {
    pub path: String,
    pub width: u32,
    pub height: u32,
    pub duration_seconds: u64,
    pub frame_rate: u32,
    pub audio_tracks: Vec<RecordedAudioTrack>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub audio_warning: Option<String>,
}

pub fn open_capture_overlay(_app: &AppHandle) -> Result<(), String> {
    Err(DISABLED_MESSAGE.into())
}

pub async fn open_capture_selection(app: AppHandle) -> Result<(), String> {
    open_capture_overlay(&app)
}

pub fn cancel_capture_selection(_app: AppHandle) -> Result<(), String> {
    Err(DISABLED_MESSAGE.into())
}

/// Сигнал готовности оверлея. На Windows бэкенд ждёт этот сигнал, чтобы
/// начать захват выбранного региона; на Linux capture disabled, поэтому no-op.
pub fn capture_overlay_webview_ready(
    _app: AppHandle,
    _overlay_label: String,
) -> Result<(), String> {
    Ok(())
}

pub async fn start_region_recording(
    _app: AppHandle,
    options: crate::ipc_scope::FlatArgs<super::RegionRecordingOptions>,
) -> Result<(), String> {
    // Decode the same IPC schema as Windows, then discard the complete request:
    // this platform must not start capture or act on any of its paths/devices.
    let super::RegionRecordingOptions {
        monitor_name: _monitor_name,
        overlay_label: _overlay_label,
        x: _x,
        y: _y,
        width: _width,
        height: _height,
        scale_factor: _scale_factor,
        system_audio: _system_audio,
        microphone_audio: _microphone_audio,
    } = options.0;
    Err(DISABLED_MESSAGE.into())
}

pub fn set_capture_muted(_state: State<'_, CaptureState>, _muted: bool) -> Result<(), String> {
    Err(DISABLED_MESSAGE.into())
}

pub fn set_capture_paused(_state: State<'_, CaptureState>, _paused: bool) -> Result<(), String> {
    Err(DISABLED_MESSAGE.into())
}

pub async fn stop_region_recording(
    _app: AppHandle,
    _state: State<'_, CaptureState>,
) -> Result<(), String> {
    Err(DISABLED_MESSAGE.into())
}

pub fn take_pending_capture_recording(_state: State<'_, CaptureState>) -> Option<RecordedCapture> {
    None
}

pub async fn shutdown_capture(_app: AppHandle) -> Result<(), String> {
    Ok(())
}

pub async fn copy_original_recording(
    _app: AppHandle,
    _source_path: String,
    _output_path: String,
) -> Result<(), String> {
    Err(DISABLED_MESSAGE.into())
}

pub fn create_export_session(_app: AppHandle) -> Result<String, String> {
    Err(DISABLED_MESSAGE.into())
}

pub fn check_ffmpeg_gif_support(_app: AppHandle) -> serde_json::Value {
    serde_json::json!({"available": false, "reason": "linux_microcapture_backend_not_implemented"})
}

pub fn write_gif_export_frame_batch(
    _app: AppHandle,
    _session_id: String,
    _start_index: u32,
    _width: u32,
    _height: u32,
    _frames: Vec<String>,
) -> Result<(), String> {
    Err(DISABLED_MESSAGE.into())
}

pub async fn finish_gif_export_with_ffmpeg(
    _app: AppHandle,
    _window: Window,
    _session_id: String,
    _frame_count: u32,
    _fps: f64,
    _width: u32,
    _height: u32,
) -> Result<serde_json::Value, String> {
    Err(DISABLED_MESSAGE.into())
}

pub fn write_export_mp4_blob_chunk_impl(
    _app: AppHandle,
    _session_id: String,
    _chunk_index: u32,
    _chunk_base64: String,
) -> Result<(), String> {
    Err(DISABLED_MESSAGE.into())
}

pub async fn finish_media_recorder_mp4_export_impl(
    _app: AppHandle,
    options: super::MediaRecorderExport,
) -> Result<(), String> {
    let super::MediaRecorderExport {
        session_id: _session,
        output_path: _output,
        chunk_count: _chunks,
        expected_size: _size,
        frame_count: _count,
        fps: _fps,
        duration: _duration,
        mime_type: _mime,
    } = options;
    Err(DISABLED_MESSAGE.into())
}

pub fn write_export_frame_batch(
    _app: AppHandle,
    _session_id: String,
    _start_index: u32,
    _frames: Vec<String>,
) -> Result<(), String> {
    Err(DISABLED_MESSAGE.into())
}

pub async fn finish_mp4_export(
    _app: AppHandle,
    options: crate::ipc_scope::FlatArgs<super::Mp4Export>,
) -> Result<(), String> {
    let super::Mp4Export {
        session_id: _session_id,
        output_path: _output_path,
        width: _width,
        height: _height,
        fps: _fps,
        frame_count: _frame_count,
        quality_preset: _quality_preset,
    } = options.0;
    Err(DISABLED_MESSAGE.into())
}

pub fn discard_export_session(_app: AppHandle, _session_id: String) -> Result<(), String> {
    Err(DISABLED_MESSAGE.into())
}

pub async fn optimize_mp4_h264_ffmpeg_impl(
    _app: AppHandle,
    output_path: String,
    _quality_preset: String,
    _audio_mix: Option<serde_json::Value>,
    _preserve_video: bool,
    _target_fps: Option<u32>,
) -> Result<serde_json::Value, String> {
    Ok(serde_json::json!({
        "available": false,
        "optimized": false,
        "reason": "ffmpeg_h264_refinement_not_implemented_on_this_platform",
        "outputPath": output_path,
        "encoder": "webcodecs_h264_preserved"
    }))
}

pub fn check_ffmpeg_h264_support_impl(_app: AppHandle) -> serde_json::Value {
    serde_json::json!({"available": false, "reason": "ffmpeg_h264_refinement_not_implemented_on_this_platform"})
}
