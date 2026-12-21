mod ai_providers;
mod audio_devices;
mod file_publish;
mod micro_capture;
mod micro_dictate;
mod micro_meet;
mod micro_meet_audio;
mod micro_snap;

mod ipc_scope;
mod path_scope;
mod portable;
mod private_events;
mod resource_limits;
mod settings_store;
mod snap_preferences;
mod task_generation;

// Shared by meeting/dictation start and stop to reserve audio sessions atomically.
pub(crate) static AUDIO_LIFECYCLE: Mutex<()> = Mutex::new(());

#[cfg(windows)]
use std::time::Instant;
use std::{
    fs,
    path::PathBuf,
    sync::{
        atomic::{AtomicBool, Ordering},
        Mutex,
    },
};
#[cfg(target_os = "windows")]
use std::{thread, time::Duration};

use serde_json::{json, Value};
mod bridge;
mod commands;
mod host;
mod runtime;
mod shortcuts;
use crate::host::{AppHandle, PhysicalPosition, Window, WindowBuilder};

const MAX_IMAGE_PREVIEW_BYTES: u64 = 5 * 1024 * 1024;

fn base64_encode(bytes: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut output = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let first = chunk[0] as u32;
        let second = chunk.get(1).copied().unwrap_or(0) as u32;
        let third = chunk.get(2).copied().unwrap_or(0) as u32;
        let value = (first << 16) | (second << 8) | third;
        output.push(TABLE[((value >> 18) & 0x3f) as usize] as char);
        output.push(TABLE[((value >> 12) & 0x3f) as usize] as char);
        output.push(if chunk.len() > 1 {
            TABLE[((value >> 6) & 0x3f) as usize] as char
        } else {
            '='
        });
        output.push(if chunk.len() > 2 {
            TABLE[(value & 0x3f) as usize] as char
        } else {
            '='
        });
    }
    output
}

fn image_mime_and_signature(extension: &str, bytes: &[u8]) -> Option<&'static str> {
    match extension {
        "png" if bytes.starts_with(b"\x89PNG\r\n\x1a\n") => Some("image/png"),
        "jpg" | "jpeg" if bytes.starts_with(&[0xff, 0xd8, 0xff]) => Some("image/jpeg"),
        "gif" if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") => Some("image/gif"),
        "webp" if bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP" => {
            Some("image/webp")
        }
        "bmp" if bytes.starts_with(b"BM") => Some("image/bmp"),
        "ico" if bytes.starts_with(&[0x00, 0x00, 0x01, 0x00]) => Some("image/x-icon"),
        "avif"
            if bytes.len() >= 12
                && &bytes[4..8] == b"ftyp"
                && bytes
                    .windows(4)
                    .any(|part| part == b"avif" || part == b"avis") =>
        {
            Some("image/avif")
        }
        _ => None,
    }
}

fn get_image_preview(
    app: AppHandle,
    window: Window,
    path: String,
) -> Result<Option<String>, String> {
    ipc_scope::require_window(&window, &["quick-chat"])?;
    let file_path = path_scope::ensure_allowed(&app, &path)?;
    let extension = file_path
        .extension()
        .and_then(|value| value.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    if !matches!(
        extension.as_str(),
        "png" | "jpg" | "jpeg" | "gif" | "webp" | "bmp" | "ico" | "avif"
    ) {
        return Ok(None);
    }

    let metadata = fs::metadata(&file_path)
        .map_err(|error| format!("Не удалось прочитать изображение: {error}"))?;
    if !metadata.is_file() || metadata.len() == 0 || metadata.len() > MAX_IMAGE_PREVIEW_BYTES {
        return Ok(None);
    }

    let bytes = fs::read(&file_path)
        .map_err(|error| format!("Не удалось загрузить изображение: {error}"))?;
    let Some(mime) = image_mime_and_signature(&extension, &bytes) else {
        return Ok(None);
    };
    Ok(Some(format!(
        "data:{mime};base64,{}",
        base64_encode(&bytes)
    )))
}

// Public frontend command wrapper. Keep the IPC name explicit so it exactly
// matches invoke("generate_ai_response_stream") in src/chat.js.
async fn invoke_generate_ai_response_stream(
    app: AppHandle,
    window: Window,
    provider_id: String,
    model_id: String,
    messages: Vec<ai_providers::ChatApiMessage>,
    thinking_mode: Option<String>,
    on_event: bridge::Channel<ai_providers::AiStreamChunk>,
) -> Result<(), String> {
    ipc_scope::require_window(&window, &["quick-chat"])?;
    eprintln!(
        "[microChat][AI][IPC] streaming command entered: provider_id={}, model_id={}, messages={}",
        provider_id,
        model_id,
        messages.len()
    );

    let thinking_mode = thinking_mode.unwrap_or_else(|| "auto".to_string());
    ai_providers::stream_ai_response(
        app,
        provider_id,
        model_id,
        messages,
        thinking_mode,
        on_event,
    )
    .await
}

async fn invoke_generate_ai_response(
    app: AppHandle,
    window: Window,
    provider_id: String,
    model_id: String,
    messages: Vec<ai_providers::ChatApiMessage>,
    providers_scope: Option<String>,
) -> Result<String, String> {
    ipc_scope::require_window(&window, &["quick-chat"])?;
    if providers_scope
        .as_deref()
        .is_some_and(|scope| scope != "chat")
    {
        return Err("Провайдеры встреч недоступны из этого окна".into());
    }
    ai_providers::generate_ai_response(app, provider_id, model_id, messages, providers_scope).await
}

/// Stream one append-only MP4 muxer chunk to the native export session.
fn write_export_mp4_blob_chunk(
    app: AppHandle,
    session_id: String,
    chunk_index: u32,
    chunk_base64: String,
) -> Result<(), String> {
    eprintln!(
        "[microCapture][MP4][IPC] write_export_mp4_blob_chunk session={} chunk={} encoded_bytes={}",
        session_id,
        chunk_index,
        chunk_base64.len()
    );
    micro_capture::write_export_mp4_blob_chunk_impl(app, session_id, chunk_index, chunk_base64)
}

/// Finalize and atomically publish the streamed MP4 assembled from chunks.
async fn finish_media_recorder_mp4_export(
    app: AppHandle,
    options: crate::ipc_scope::FlatArgs<micro_capture::MediaRecorderExport>,
) -> Result<(), String> {
    let micro_capture::MediaRecorderExport {
        session_id,
        output_path,
        chunk_count,
        expected_size,
        frame_count,
        fps,
        duration,
        mime_type,
    } = options.0;
    eprintln!(
        "[microCapture][MP4][IPC] finish_media_recorder_mp4_export session={} chunks={} bytes={} frames={} fps={}",
        session_id, chunk_count, expected_size, frame_count, fps
    );
    micro_capture::finish_media_recorder_mp4_export_impl(
        app,
        micro_capture::MediaRecorderExport {
            session_id,
            output_path,
            chunk_count,
            expected_size,
            frame_count,
            fps,
            duration,
            mime_type,
        },
    )
    .await
}

/// Optional x264 CRF refinement for all H.264 quality presets. If FFmpeg is
/// unavailable or the result is larger, the already-saved input MP4 is kept.
fn check_ffmpeg_h264_support(app: AppHandle) -> Value {
    micro_capture::check_ffmpeg_h264_support_impl(app)
}

async fn optimize_mp4_h264_ffmpeg(
    app: AppHandle,
    output_path: String,
    quality_preset: String,
    audio_mix: Option<Value>,
    preserve_video: Option<bool>,
    target_fps: Option<u32>,
) -> Result<Value, String> {
    let preserve_video = preserve_video.unwrap_or(false);
    let target_fps = target_fps.filter(|fps| *fps == 30 || *fps == 60);
    eprintln!(
        "[microCapture][MP4][FFMPEG][IPC] optimize output={} quality={} audio_mix={} preserve_video={} target_fps={:?}",
        output_path, quality_preset, audio_mix.is_some(), preserve_video, target_fps
    );
    micro_capture::optimize_mp4_h264_ffmpeg_impl(
        app,
        output_path,
        quality_preset,
        audio_mix,
        preserve_video,
        target_fps,
    )
    .await
}

fn settings_path(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = portable::config_dir(app)?;
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir.join("settings.json"))
}

fn load_settings(app: AppHandle) -> Result<Value, String> {
    let path = settings_path(&app)?;
    if !path.exists() {
        return Ok(json!({}));
    }
    let content =
        fs::read_to_string(path).map_err(|e| format!("Не удалось прочитать настройки: {e}"))?;
    let mut settings: Value =
        serde_json::from_str(&content).map_err(|e| format!("Файл настроек повреждён: {e}"))?;
    ai_providers::merge_legacy_providers(&mut settings);
    Ok(settings)
}

fn invoke_load_settings(app: AppHandle, window: Window) -> Result<Value, String> {
    ipc_scope::settings_for_reader(window.label(), &load_settings(app)?)
}

/// Проверка настроек перед сохранением: только известные параметры и только
/// разумные значения. Webview — недоверенная среда: попавший в него код не
/// должен суметь записать в settings.json произвольные данные (подменить
/// адрес ИИ-сервера, путь сохранения и т.п.).
fn validate_settings(settings: &Value) -> Result<(), String> {
    const TOP_LEVEL: &[&str] = &[
        "apps",
        "shortcuts",
        "quickChat",
        "microRecord",
        "microSnap",
        "microMeet",
        "microDictate",
        "commands",
        "themeMode",
        "darkTheme",
        "autostart",
        "showTray",
        "closeOnRepeatShortcut",
        "logLevel",
        "deletedPresetCommands",
        "providers",
    ];
    const APPS_KEYS: &[&str] = &[
        "aiQuickChat",
        "microRecord",
        "microMeet",
        "microSnap",
        "screenCapture",
    ];
    const SHORTCUT_KEYS: &[&str] = &[
        "quickChat",
        "microRecord",
        "microSnap",
        "microMeet",
        "microDictate",
        "screenCapture",
    ];
    const QUICK_CHAT_KEYS: &[&str] = &[
        "hotkey",
        "openAtCursor",
        "freshConversation",
        "captureSelection",
        "acceptFiles",
        "theme",
        "width",
        "height",
        "enterToSend",
        "defaultModel",
        "reasoningModes",
        "systemPrompt",
    ];
    const MICRO_RECORD_KEYS: &[&str] = &[
        "systemAudio",
        "microphoneAudio",
        "dimScreen",
        "dimPercent",
        "recordingsDir",
        "systemAudioDevice",
        "microphoneDevice",
    ];
    const MICRO_MEET_KEYS: &[&str] = &[
        "providers",
        "providerId",
        "chunkSeconds",
        "language",
        "transcriptionMode",
        "summaryModel",
        "systemPrompt",
        "transcriptionModel",
        "keepRecordings",
        "storageDir",
        "microphoneDevice",
        "systemDevice",
    ];

    let object = settings
        .as_object()
        .ok_or("Настройки должны быть списком параметров.")?;
    if object.len() > 64 {
        return Err("Слишком много параметров настроек.".into());
    }
    for key in object.keys() {
        if !TOP_LEVEL.contains(&key.as_str()) {
            return Err(format!("Неизвестный параметр настроек: «{key}»."));
        }
    }

    let check_bools = |obj: &serde_json::Map<String, Value>,
                       allowed: &[&str],
                       section: &str|
     -> Result<(), String> {
        for (key, value) in obj {
            if !allowed.contains(&key.as_str()) {
                return Err(format!("Неизвестный параметр «{section}.{key}»."));
            }
            if !value.is_boolean() {
                return Err(format!(
                    "Параметр «{section}.{key}» должен быть включателем (вкл/выкл)."
                ));
            }
        }
        Ok(())
    };
    let check_string = |value: &Value, limit: usize, what: &str| -> Result<(), String> {
        let text = value
            .as_str()
            .ok_or_else(|| format!("Параметр «{what}» должен быть текстом."))?;
        if text.len() > limit {
            return Err(format!("Параметр «{what}» слишком длинный."));
        }
        Ok(())
    };
    // Путь: пустая строка (значит «по умолчанию») или абсолютный путь к папке.
    let check_dir = |value: &Value, what: &str| -> Result<(), String> {
        check_string(value, 1000, what)?;
        let text = value.as_str().unwrap_or_default().trim();
        if !text.is_empty() && crate::path_scope::normalize(text).is_none() {
            return Err(format!(
                "Параметр «{what}» должен быть полным путём к папке (например, D:\\Записи)."
            ));
        }
        Ok(())
    };

    if let Some(apps) = settings.get("apps") {
        check_bools(
            apps.as_object()
                .ok_or("Раздел «apps» должен быть списком параметров.")?,
            APPS_KEYS,
            "apps",
        )?;
    }
    if let Some(shortcuts) = settings.get("shortcuts") {
        let obj = shortcuts
            .as_object()
            .ok_or("Раздел «shortcuts» должен быть списком параметров.")?;
        for (key, value) in obj {
            if !SHORTCUT_KEYS.contains(&key.as_str()) {
                return Err(format!("Неизвестный параметр «shortcuts.{key}»."));
            }
            check_string(value, 100, &format!("shortcuts.{key}"))?;
            let text = value.as_str().unwrap_or_default().trim();
            if text.is_empty() || text.len() > 60 {
                return Err(format!(
                    "Горячая клавиша «shortcuts.{key}» задана некорректно."
                ));
            }
        }
    }
    if let Some(quick_chat) = settings.get("quickChat") {
        let obj = quick_chat
            .as_object()
            .ok_or("Раздел «quickChat» должен быть списком параметров.")?;
        for (key, value) in obj {
            if !QUICK_CHAT_KEYS.contains(&key.as_str()) {
                return Err(format!("Неизвестный параметр «quickChat.{key}»."));
            }
            match key.as_str() {
                "openAtCursor" | "freshConversation" | "captureSelection" | "acceptFiles"
                | "enterToSend" => {
                    if !value.is_boolean() {
                        return Err(format!(
                            "Параметр «quickChat.{key}» должен быть включателем (вкл/выкл)."
                        ));
                    }
                }
                "theme" => {
                    let text = value.as_str().unwrap_or_default();
                    if !["system", "light", "dark"].contains(&text) {
                        return Err(
                            "Параметр «quickChat.theme» должен быть «system», «light» или «dark»."
                                .into(),
                        );
                    }
                }
                "width" | "height" => {
                    let size = value
                        .as_u64()
                        .ok_or_else(|| format!("Параметр «quickChat.{key}» должен быть числом."))?;
                    if !(200..=4000).contains(&size) {
                        return Err(format!(
                            "Параметр «quickChat.{key}» должен быть от 200 до 4000."
                        ));
                    }
                }
                "hotkey" | "defaultModel" => check_string(value, 200, &format!("quickChat.{key}"))?,
                "systemPrompt" => check_string(value, 12_000, "quickChat.systemPrompt")?,
                "reasoningModes" => {
                    let modes = value.as_object().ok_or(
                        "Параметр «quickChat.reasoningModes» должен быть списком параметров.",
                    )?;
                    if modes.len() > 200
                        || modes.iter().any(|(key, mode)| {
                            key.is_empty()
                                || key.len() > 320
                                || !matches!(
                                    mode.as_str(),
                                    Some(
                                        "auto"
                                            | "on"
                                            | "off"
                                            | "default"
                                            | "low"
                                            | "medium"
                                            | "high"
                                            | "xhigh"
                                    )
                                )
                        })
                    {
                        return Err("Некорректные уровни размышления microChat".into());
                    }
                }
                _ => {}
            }
        }
    }
    if let Some(micro_record) = settings.get("microRecord") {
        let obj = micro_record
            .as_object()
            .ok_or("Раздел «microRecord» должен быть списком параметров.")?;
        for (key, value) in obj {
            if !MICRO_RECORD_KEYS.contains(&key.as_str()) {
                return Err(format!("Неизвестный параметр «microRecord.{key}»."));
            }
            match key.as_str() {
                "systemAudio" | "microphoneAudio" | "dimScreen" => {
                    if !value.is_boolean() {
                        return Err(format!(
                            "Параметр «microRecord.{key}» должен быть включателем (вкл/выкл)."
                        ));
                    }
                }
                "dimPercent" => {
                    if !value.as_u64().is_some_and(|v| v <= 100) {
                        return Err("Некорректная сила затемнения microRecord".into());
                    }
                }
                "recordingsDir" => check_dir(value, "microRecord.recordingsDir")?,
                // Имя аудиоустройства (friendly name); пустая строка = системное по умолчанию.
                "systemAudioDevice" | "microphoneDevice" => {
                    check_string(value, 256, &format!("microRecord.{key}"))?
                }
                _ => {}
            }
        }
    }
    if let Some(snap) = settings.get("microSnap") {
        let obj = snap.as_object().ok_or("Некорректные настройки microSnap")?;
        for (key, value) in obj {
            if key != "dimPercent" || !value.as_u64().is_some_and(|v| v <= 100) {
                return Err("Некорректная сила затемнения microSnap".into());
            }
        }
    }
    if let Some(micro_meet) = settings.get("microMeet") {
        let obj = micro_meet
            .as_object()
            .ok_or("Раздел «microMeet» должен быть списком параметров.")?;
        for (key, value) in obj {
            if !MICRO_MEET_KEYS.contains(&key.as_str()) {
                return Err(format!("Неизвестный параметр «microMeet.{key}»."));
            }
            match key.as_str() {
                "providers" => {
                    let items = value
                        .as_array()
                        .ok_or("Параметр «microMeet.providers» должен быть списком.")?;
                    if items.len() > 100 {
                        return Err("Слишком много провайдеров в microMeet.".into());
                    }
                    for item in items {
                        if !item.is_object()
                            || item
                                .get("id")
                                .and_then(Value::as_str)
                                .map(str::trim)
                                .unwrap_or("")
                                .is_empty()
                        {
                            return Err("Каждый провайдер microMeet должен иметь имя (id).".into());
                        }
                    }
                }
                "systemPrompt" => check_string(value, 12_000, "microMeet.systemPrompt")?,
                "providerId" | "language" | "transcriptionMode" | "summaryModel"
                | "transcriptionModel" | "microphoneDevice" | "systemDevice" => {
                    check_string(value, 300, &format!("microMeet.{key}"))?
                }
                "chunkSeconds" => {
                    let seconds = value
                        .as_u64()
                        .ok_or("Параметр «microMeet.chunkSeconds» должен быть числом.")?;
                    if !(1..=120).contains(&seconds) {
                        return Err(
                            "Параметр «microMeet.chunkSeconds» должен быть от 1 до 120.".into()
                        );
                    }
                }
                "keepRecordings" => {
                    if !value.is_boolean() {
                        return Err("Параметр «microMeet.keepRecordings» должен быть включателем (вкл/выкл).".into());
                    }
                }
                "storageDir" => check_dir(value, "microMeet.storageDir")?,
                _ => {}
            }
        }
    }
    if let Some(micro_dictate) = settings.get("microDictate") {
        let obj = micro_dictate
            .as_object()
            .ok_or("Раздел «microDictate» должен быть списком параметров.")?;
        for (key, value) in obj {
            match key.as_str() {
                "pushToTalk" | "saveHistory" | "polishText" => {
                    if !value.is_boolean() {
                        return Err(format!(
                            "Параметр «microDictate.{key}» должен быть включателем (вкл/выкл)."
                        ));
                    }
                }
                // Имя микрофона (friendly name); пустая строка = системное по умолчанию.
                "microphoneDevice" => check_string(value, 256, "microDictate.microphoneDevice")?,
                "transcriptionModel" => {
                    check_string(value, 300, "microDictate.transcriptionModel")?
                }
                _ => return Err(format!("Неизвестный параметр «microDictate.{key}».")),
            }
        }
    }
    if let Some(value) = settings.get("commands") {
        let commands = value
            .as_array()
            .ok_or("Раздел «commands» должен быть списком.")?;
        if commands.len() > 1000 {
            return Err("Слишком много команд.".into());
        }
        for command in commands {
            if !command.is_object()
                || command
                    .get("id")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .unwrap_or("")
                    .is_empty()
            {
                return Err("Каждая команда должна иметь имя (id).".into());
            }
        }
    }
    if let Some(value) = settings.get("deletedPresetCommands") {
        let ids = value
            .as_array()
            .ok_or("Раздел «deletedPresetCommands» должен быть списком.")?;
        if ids.len() > 1000 || ids.iter().any(|id| !id.is_string()) {
            return Err("Раздел «deletedPresetCommands» заполнен некорректно.".into());
        }
    }
    if let Some(value) = settings.get("providers") {
        let providers = value
            .as_array()
            .ok_or("Раздел «providers» должен быть списком.")?;
        if providers.len() > 200 {
            return Err("Слишком много ИИ-провайдеров.".into());
        }
        for provider in providers {
            if !provider.is_object()
                || provider
                    .get("id")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .unwrap_or("")
                    .is_empty()
            {
                return Err("Каждый ИИ-провайдер должен иметь имя (id).".into());
            }
        }
    }
    if let Some(value) = settings.get("themeMode") {
        let mode = value.as_str().unwrap_or_default();
        if !["system", "light", "dark"].contains(&mode) {
            return Err("Параметр «themeMode» должен быть «system», «light» или «dark».".into());
        }
    }
    for key in [
        "darkTheme",
        "autostart",
        "showTray",
        "closeOnRepeatShortcut",
    ] {
        if let Some(value) = settings.get(key) {
            if !value.is_boolean() {
                return Err(format!(
                    "Параметр «{key}» должен быть включателем (вкл/выкл)."
                ));
            }
        }
    }
    if let Some(value) = settings.get("logLevel") {
        let level = value.as_str().unwrap_or_default();
        if !["errors", "normal", "verbose", "debug"].contains(&level) {
            return Err("Параметр «logLevel» задан некорректно.".into());
        }
    }
    Ok(())
}

fn save_settings(app: AppHandle, window: Window, settings: Value) -> Result<(), String> {
    let _settings_transaction = settings_store::LOCK
        .lock()
        .map_err(|_| "Не удалось заблокировать настройки")?;

    let current = load_settings(app.clone())?;
    let settings = ipc_scope::settings_for_window(window.label(), &current, settings)?;
    validate_settings(&settings)?;
    for pointer in ["/microRecord/recordingsDir", "/microMeet/storageDir"] {
        path_scope::authorize_directory_change(
            current
                .pointer(pointer)
                .and_then(Value::as_str)
                .unwrap_or_default(),
            settings
                .pointer(pointer)
                .and_then(Value::as_str)
                .unwrap_or_default(),
        )?;
    }
    let path = settings_path(&app)?;
    let content = serde_json::to_string_pretty(&settings).map_err(|e| e.to_string())?;
    settings_store::write(&path, content)
        .map_err(|e| format!("Не удалось сохранить настройки: {e}"))?;

    // An explicitly disabled module must not leave its WebView allocated in the background.
    if settings
        .pointer("/apps/aiQuickChat")
        .and_then(Value::as_bool)
        == Some(false)
    {
        if let Some(window) = app.get_window("quick-chat") {
            let _ = window.destroy();
        }
    }
    Ok(())
}

const DEFAULT_QUICK_CHAT_SHORTCUT: &str = "ctrl+space";
const DEFAULT_MICRO_RECORD_SHORTCUT: &str = "ctrl+shift+f12";
const DEFAULT_MICRO_SNAP_SHORTCUT: &str = "ctrl+alt+1";
const DEFAULT_MICRO_MEET_SHORTCUT: &str = "ctrl+alt+m";
const DEFAULT_MICRO_DICTATE_SHORTCUT: &str = "alt+q";
static SHUTDOWN_REQUESTED: AtomicBool = AtomicBool::new(false);
pub(crate) static MICRO_RECORD_LIFECYCLE_LOCK: Mutex<()> = Mutex::new(());

async fn shutdown(app: AppHandle) {
    if SHUTDOWN_REQUESTED.swap(true, Ordering::SeqCst) {
        return;
    }
    if let Err(error) = micro_capture::shutdown_capture(app.clone()).await {
        eprintln!("[Shutdown] capture: {error}");
    }
    micro_snap::shutdown_micro_snap(app.clone());
    micro_meet::shutdown_micro_meet(&app);
    micro_dictate::shutdown(&app);
}
fn normalize_shortcut_spec(raw: &str) -> Result<String, String> {
    let parts: Vec<String> = raw
        .split('+')
        .map(|part| part.trim().to_ascii_lowercase())
        .filter(|part| !part.is_empty())
        .collect();
    if parts.len() < 2 {
        return Err("Сочетание должно содержать модификатор и основную клавишу".into());
    }

    let mut modifiers = Vec::new();
    for part in &parts[..parts.len() - 1] {
        let normalized = match part.as_str() {
            "ctrl" | "control" | "cmdorcontrol" => "ctrl",
            "alt" | "option" => "alt",
            "shift" => "shift",
            "win" | "windows" | "meta" | "super" | "command" => "super",
            _ => return Err(format!("Неизвестный модификатор: {part}")),
        };
        if modifiers.contains(&normalized) {
            return Err(format!("Модификатор {part} указан дважды"));
        }
        modifiers.push(normalized);
    }

    let key = parts.last().expect("shortcut key must exist");
    let named_key = matches!(
        key.as_str(),
        "space"
            | "enter"
            | "tab"
            | "escape"
            | "backspace"
            | "delete"
            | "insert"
            | "home"
            | "end"
            | "pageup"
            | "pagedown"
            | "up"
            | "down"
            | "left"
            | "right"
            | "arrowup"
            | "arrowdown"
            | "arrowleft"
            | "arrowright"
    );
    let valid_key = (key.len() == 1
        && key
            .chars()
            .next()
            .is_some_and(|c| c.is_ascii_alphanumeric()))
        || named_key
        || key
            .strip_prefix('f')
            .and_then(|n| n.parse::<u8>().ok())
            .is_some_and(|n| (1..=12).contains(&n));
    if !valid_key {
        return Err(format!("Неподдерживаемая клавиша: {key}"));
    }
    if modifiers.is_empty() {
        return Err("Нужно добавить Ctrl, Alt, Shift или Win".into());
    }

    modifiers.push(key.as_str());
    Ok(modifiers.join("+"))
}

fn stored_micro_record_shortcut(app: &AppHandle) -> String {
    let settings = load_settings(app.clone()).unwrap_or_else(|_| json!({}));
    let stored = settings
        .pointer("/shortcuts/microRecord")
        .and_then(Value::as_str)
        .or_else(|| {
            settings
                .pointer("/shortcuts/screenCapture")
                .and_then(Value::as_str)
        })
        .and_then(|raw| normalize_shortcut_spec(raw).ok());
    match stored.as_deref() {
        // Win + Shift + R belongs to Windows Game Bar screen recording.
        Some("super+shift+r") => DEFAULT_MICRO_RECORD_SHORTCUT.to_string(),
        Some(value) => value.to_string(),
        None => DEFAULT_MICRO_RECORD_SHORTCUT.to_string(),
    }
}

// Persist legacy-key and reserved-shortcut migrations before startup registration.
// This prevents an old Win+Shift+R value from being registered even once.
fn migrate_micro_record_settings(app: &AppHandle) -> Result<bool, String> {
    let _settings_transaction = settings_store::LOCK
        .lock()
        .map_err(|_| "Не удалось заблокировать настройки")?;

    let path = settings_path(app)?;
    let mut settings = load_settings(app.clone()).unwrap_or_else(|_| json!({}));
    if !settings.is_object() {
        settings = json!({});
    }
    let root = settings
        .as_object_mut()
        .expect("settings root is an object");
    let mut changed = false;

    let apps = root.entry("apps").or_insert_with(|| json!({}));
    if !apps.is_object() {
        *apps = json!({});
        changed = true;
    }
    let apps = apps.as_object_mut().expect("apps is an object");
    if !apps.contains_key("microRecord") {
        let legacy_enabled = apps
            .get("screenCapture")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        apps.insert("microRecord".into(), json!(legacy_enabled));
        changed = true;
    }
    if apps.remove("screenCapture").is_some() {
        changed = true;
    }

    let shortcuts = root.entry("shortcuts").or_insert_with(|| json!({}));
    if !shortcuts.is_object() {
        *shortcuts = json!({});
        changed = true;
    }
    let shortcuts = shortcuts.as_object_mut().expect("shortcuts is an object");
    let raw = shortcuts
        .get("microRecord")
        .and_then(Value::as_str)
        .or_else(|| shortcuts.get("screenCapture").and_then(Value::as_str));
    let normalized = raw
        .and_then(|value| normalize_shortcut_spec(value).ok())
        .filter(|value| value != "super+shift+r")
        .unwrap_or_else(|| DEFAULT_MICRO_RECORD_SHORTCUT.to_string());
    if shortcuts.get("microRecord").and_then(Value::as_str) != Some(normalized.as_str()) {
        shortcuts.insert("microRecord".into(), json!(normalized));
        changed = true;
    }
    if shortcuts.remove("screenCapture").is_some() {
        changed = true;
    }

    if changed {
        let serialized =
            serde_json::to_string_pretty(&settings).map_err(|error| error.to_string())?;
        settings_store::write(path, serialized).map_err(|error| {
            format!("Не удалось сохранить миграцию настроек microRecord: {error}")
        })?;
    }
    Ok(changed)
}

fn stored_quick_chat_shortcut(app: &AppHandle) -> String {
    let settings = load_settings(app.clone()).unwrap_or_else(|_| json!({}));
    settings
        .pointer("/shortcuts/quickChat")
        .and_then(Value::as_str)
        .or_else(|| {
            settings
                .pointer("/quickChat/hotkey")
                .and_then(Value::as_str)
        })
        .and_then(|raw| normalize_shortcut_spec(raw).ok())
        .unwrap_or_else(|| DEFAULT_QUICK_CHAT_SHORTCUT.to_string())
}

fn stored_micro_snap_shortcut(app: &AppHandle) -> String {
    let settings = load_settings(app.clone()).unwrap_or_else(|_| json!({}));
    settings
        .pointer("/shortcuts/microSnap")
        .and_then(Value::as_str)
        .and_then(|raw| normalize_shortcut_spec(raw).ok())
        .unwrap_or_else(|| DEFAULT_MICRO_SNAP_SHORTCUT.to_string())
}

fn stored_micro_meet_shortcut(app: &AppHandle) -> String {
    let settings = load_settings(app.clone()).unwrap_or_else(|_| json!({}));
    settings
        .pointer("/shortcuts/microMeet")
        .and_then(Value::as_str)
        .and_then(|raw| normalize_shortcut_spec(raw).ok())
        .unwrap_or_else(|| DEFAULT_MICRO_MEET_SHORTCUT.to_string())
}

fn stored_micro_dictate_shortcut(app: &AppHandle) -> String {
    let settings = load_settings(app.clone()).unwrap_or_else(|_| json!({}));
    settings
        .pointer("/shortcuts/microDictate")
        .and_then(Value::as_str)
        .and_then(|raw| normalize_shortcut_spec(raw).ok())
        .unwrap_or_else(|| DEFAULT_MICRO_DICTATE_SHORTCUT.to_string())
}

/// Режим «пока зажато» для диктовки (по умолчанию — переключение по нажатию).
fn stored_micro_dictate_push_to_talk(app: &AppHandle) -> bool {
    load_settings(app.clone())
        .unwrap_or_else(|_| json!({}))
        .pointer("/microDictate/pushToTalk")
        .and_then(Value::as_bool)
        .unwrap_or(false)
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum ShortcutTarget {
    QuickChat,
    MicroRecord,
    MicroMeet,
    MicroSnap,
    MicroDictate,
}

fn shortcut_for_target(app: &AppHandle, target: ShortcutTarget) -> String {
    match target {
        ShortcutTarget::QuickChat => stored_quick_chat_shortcut(app),
        ShortcutTarget::MicroRecord => stored_micro_record_shortcut(app),
        ShortcutTarget::MicroMeet => stored_micro_meet_shortcut(app),
        ShortcutTarget::MicroSnap => stored_micro_snap_shortcut(app),
        ShortcutTarget::MicroDictate => stored_micro_dictate_shortcut(app),
    }
}

/// Имя модуля для сообщений о конфликтах сочетаний.
fn shortcut_target_name(target: ShortcutTarget) -> &'static str {
    match target {
        ShortcutTarget::QuickChat => "microChat",
        ShortcutTarget::MicroRecord => "microRecord",
        ShortcutTarget::MicroMeet => "microMeet",
        ShortcutTarget::MicroSnap => "microSnap",
        ShortcutTarget::MicroDictate => "Диктовка",
    }
}

fn all_shortcut_targets() -> [ShortcutTarget; 5] {
    [
        ShortcutTarget::QuickChat,
        ShortcutTarget::MicroRecord,
        ShortcutTarget::MicroMeet,
        ShortcutTarget::MicroSnap,
        ShortcutTarget::MicroDictate,
    ]
}

fn shortcut_should_be_registered(_app: &AppHandle, target: ShortcutTarget) -> bool {
    match target {
        ShortcutTarget::QuickChat => true,
        ShortcutTarget::MicroRecord => {
            #[cfg(target_os = "windows")]
            {
                micro_record_enabled(_app)
            }
            #[cfg(not(target_os = "windows"))]
            {
                false
            }
        }
        ShortcutTarget::MicroMeet => true,
        ShortcutTarget::MicroSnap => true,
        ShortcutTarget::MicroDictate => true,
    }
}

/// Shared shortcut replacement flow for microChat and microRecord.
/// The only module-specific difference is whether the module is enabled:
/// disabled MicroRecord keeps its saved shortcut dormant, just like an
/// unregistered quick action, and re-registers it when enabled again.
fn set_global_shortcut_for_target(
    app: AppHandle,
    shortcut: String,
    target: ShortcutTarget,
) -> Result<String, String> {
    let _settings_transaction = settings_store::LOCK
        .lock()
        .map_err(|_| "Не удалось заблокировать настройки")?;

    let normalized = normalize_shortcut_spec(&shortcut)?;
    if target == ShortcutTarget::MicroRecord && normalized == "super+shift+r" {
        return Err(
            "Win + Shift + R зарезервировано системной записью Windows. Выбери другое сочетание."
                .into(),
        );
    }
    for other in all_shortcut_targets() {
        if other == target {
            continue;
        }
        if normalized == shortcut_for_target(&app, other) {
            return Err(format!(
                "Это сочетание уже назначено для {}. Выбери другое.",
                shortcut_target_name(other)
            ));
        }
    }

    let path = settings_path(&app)?;
    let previous = load_settings(app.clone()).unwrap_or_else(|_| json!({}));
    let previous_shortcut = shortcut_for_target(&app, target);
    let should_register = shortcut_should_be_registered(&app, target);

    if normalized == previous_shortcut {
        if should_register && !app.global_shortcut().is_registered(normalized.as_str()) {
            app.global_shortcut()
                .register(normalized.as_str())
                .map_err(|error| format!("Не удалось зарегистрировать сочетание: {error}"))?;
        } else if !should_register && app.global_shortcut().is_registered(normalized.as_str()) {
            app.global_shortcut()
                .unregister(normalized.as_str())
                .map_err(|error| format!("Не удалось отключить сочетание: {error}"))?;
        }
        return Ok(normalized);
    }

    let mut updated = previous.clone();
    if !updated.is_object() {
        updated = json!({});
    }
    let root = updated.as_object_mut().expect("settings root is an object");
    match target {
        ShortcutTarget::QuickChat => {
            let shortcuts = root.entry("shortcuts").or_insert_with(|| json!({}));
            if !shortcuts.is_object() {
                *shortcuts = json!({});
            }
            shortcuts
                .as_object_mut()
                .expect("shortcuts is an object")
                .insert("quickChat".into(), json!(normalized.clone()));
            let quick_chat = root.entry("quickChat").or_insert_with(|| json!({}));
            if !quick_chat.is_object() {
                *quick_chat = json!({});
            }
            quick_chat
                .as_object_mut()
                .expect("quickChat is an object")
                .insert("hotkey".into(), json!(normalized.clone()));
        }
        ShortcutTarget::MicroRecord => {
            let shortcuts = root.entry("shortcuts").or_insert_with(|| json!({}));
            if !shortcuts.is_object() {
                *shortcuts = json!({});
            }
            let shortcuts = shortcuts.as_object_mut().expect("shortcuts is an object");
            shortcuts.insert("microRecord".into(), json!(normalized.clone()));
            shortcuts.remove("screenCapture");
        }
        ShortcutTarget::MicroMeet => {
            let shortcuts = root.entry("shortcuts").or_insert_with(|| json!({}));
            if !shortcuts.is_object() {
                *shortcuts = json!({});
            }
            shortcuts
                .as_object_mut()
                .expect("shortcuts is an object")
                .insert("microMeet".into(), json!(normalized.clone()));
        }
        ShortcutTarget::MicroSnap => {
            let shortcuts = root.entry("shortcuts").or_insert_with(|| json!({}));
            if !shortcuts.is_object() {
                *shortcuts = json!({});
            }
            shortcuts
                .as_object_mut()
                .expect("shortcuts is an object")
                .insert("microSnap".into(), json!(normalized.clone()));
        }
        ShortcutTarget::MicroDictate => {
            let shortcuts = root.entry("shortcuts").or_insert_with(|| json!({}));
            if !shortcuts.is_object() {
                *shortcuts = json!({});
            }
            shortcuts
                .as_object_mut()
                .expect("shortcuts is an object")
                .insert("microDictate".into(), json!(normalized.clone()));
        }
    }
    let serialized = serde_json::to_string_pretty(&updated).map_err(|error| error.to_string())?;

    // Same proven order for both modules: register first, then remove the old
    // binding, then persist. A registration conflict never loses the old key.
    if should_register {
        app.global_shortcut()
            .register(normalized.as_str())
            .map_err(|error| format!("Сочетание занято или не поддерживается: {error}"))?;
    }

    let old_was_registered = app
        .global_shortcut()
        .is_registered(previous_shortcut.as_str());
    if old_was_registered {
        if let Err(error) = app.global_shortcut().unregister(previous_shortcut.as_str()) {
            if should_register {
                let _ = app.global_shortcut().unregister(normalized.as_str());
            }
            return Err(format!("Не удалось заменить старое сочетание: {error}"));
        }
    }

    if let Err(error) = settings_store::write(&path, serialized) {
        if old_was_registered && shortcut_should_be_registered(&app, target) {
            let _ = app.global_shortcut().register(previous_shortcut.as_str());
        }
        if should_register {
            let _ = app.global_shortcut().unregister(normalized.as_str());
        }
        return Err(format!("Не удалось сохранить новое сочетание: {error}"));
    }

    let event_name = match target {
        ShortcutTarget::QuickChat => "microchat-shortcut-changed",
        ShortcutTarget::MicroRecord => "microrecord-shortcut-changed",
        ShortcutTarget::MicroMeet => "micromeet-shortcut-changed",
        ShortcutTarget::MicroSnap => "microsnap-shortcut-changed",
        ShortcutTarget::MicroDictate => "microdictate-shortcut-changed",
    };
    let _ = app.emit(event_name, normalized.clone());
    Ok(normalized)
}

fn set_quick_chat_shortcut(app: AppHandle, shortcut: String) -> Result<String, String> {
    set_global_shortcut_for_target(app, shortcut, ShortcutTarget::QuickChat)
}

fn set_micro_record_shortcut(app: AppHandle, shortcut: String) -> Result<String, String> {
    let _lifecycle = MICRO_RECORD_LIFECYCLE_LOCK
        .lock()
        .map_err(|_| "Не удалось получить блокировку состояния microRecord")?;
    set_global_shortcut_for_target(app, shortcut, ShortcutTarget::MicroRecord)
}

fn set_micro_record_enabled_command(app: AppHandle, enabled: bool) -> Result<(), String> {
    eprintln!("[microRecord][IPC] set_micro_record_enabled received enabled={enabled}");
    let _lifecycle = MICRO_RECORD_LIFECYCLE_LOCK
        .lock()
        .map_err(|_| "Не удалось получить блокировку состояния microRecord")?;

    let _settings_transaction = settings_store::LOCK
        .lock()
        .map_err(|_| "Не удалось заблокировать настройки")?;
    let path = settings_path(&app)?;
    let mut settings = load_settings(app.clone()).unwrap_or_else(|_| json!({}));
    let was_enabled = micro_record_enabled(&app);
    let shortcut = stored_micro_record_shortcut(&app);

    if enabled {
        #[cfg(target_os = "windows")]
        if !app.global_shortcut().is_registered(shortcut.as_str()) {
            app.global_shortcut().register(shortcut.as_str())
                .map_err(|error| format!("Не удалось включить microRecord: сочетание {shortcut} занято или не поддерживается ({error})"))?;
        }
    } else {
        let capture_state = app.state::<micro_capture::CaptureState>();
        if capture_state.is_busy() {
            return Err("Нельзя отключить microRecord во время подготовки или активной записи. Сначала заверши запись.".into());
        }
    }

    if !settings.is_object() {
        settings = json!({});
    }
    let root = settings
        .as_object_mut()
        .expect("settings root is an object");
    let apps = root.entry("apps").or_insert_with(|| json!({}));
    if !apps.is_object() {
        *apps = json!({});
    }
    apps.as_object_mut()
        .expect("apps is an object")
        .insert("microRecord".into(), json!(enabled));
    let serialized = serde_json::to_string_pretty(&settings).map_err(|error| error.to_string())?;

    if let Err(error) = settings_store::write(&path, serialized) {
        if enabled {
            #[cfg(target_os = "windows")]
            if !was_enabled {
                let _ = app.global_shortcut().unregister(shortcut.as_str());
            }
        }
        return Err(format!(
            "Не удалось сохранить состояние microRecord: {error}"
        ));
    }

    if !enabled {
        #[cfg(target_os = "windows")]
        if app.global_shortcut().is_registered(shortcut.as_str()) {
            if let Err(error) = app.global_shortcut().unregister(shortcut.as_str()) {
                // Roll back the persisted preference so the UI does not claim that the module is disabled
                // while its global shortcut is still active.
                let mut rollback = load_settings(app.clone()).unwrap_or_else(|_| json!({}));
                if let Some(apps) = rollback.get_mut("apps").and_then(Value::as_object_mut) {
                    apps.insert("microRecord".into(), json!(true));
                }
                if let Ok(content) = serde_json::to_string_pretty(&rollback) {
                    let _ = settings_store::write(&path, content);
                }
                return Err(format!(
                    "Не удалось отключить горячую клавишу microRecord: {error}"
                ));
            }
        }

        // Disabled means no MicroRecord WebView remains allocated in the background.
        for (label, window) in app.windows() {
            if label == "micro-capture"
                || label == "capture-controls"
                || label == "capture-overlay"
                || label.starts_with("capture-overlay-")
            {
                if let Err(error) = window.destroy() {
                    eprintln!("[microRecord][Disable] Не удалось закрыть окно {label}: {error}");
                }
            }
        }
    }

    eprintln!(
        "[microRecord][Module] enabled={} previous={} shortcut={}",
        enabled, was_enabled, shortcut
    );
    Ok(())
}

fn pause_global_shortcut(app: &AppHandle, target: ShortcutTarget) -> Result<(), String> {
    let shortcut = shortcut_for_target(app, target);
    if app.global_shortcut().is_registered(shortcut.as_str()) {
        app.global_shortcut()
            .unregister(shortcut.as_str())
            .map_err(|error| format!("Не удалось временно отключить сочетание: {error}"))?;
    }
    Ok(())
}

fn resume_global_shortcut(app: &AppHandle, target: ShortcutTarget) -> Result<(), String> {
    if !shortcut_should_be_registered(app, target) {
        return Ok(());
    }
    let shortcut = shortcut_for_target(app, target);
    if !app.global_shortcut().is_registered(shortcut.as_str()) {
        app.global_shortcut()
            .register(shortcut.as_str())
            .map_err(|error| format!("Не удалось восстановить сочетание {shortcut}: {error}"))?;
    }
    Ok(())
}

fn pause_micro_record_shortcut(app: AppHandle) -> Result<(), String> {
    let _lifecycle = MICRO_RECORD_LIFECYCLE_LOCK
        .lock()
        .map_err(|_| "Не удалось получить блокировку состояния microRecord")?;
    pause_global_shortcut(&app, ShortcutTarget::MicroRecord)
}

fn resume_micro_record_shortcut(app: AppHandle) -> Result<(), String> {
    let _lifecycle = MICRO_RECORD_LIFECYCLE_LOCK
        .lock()
        .map_err(|_| "Не удалось получить блокировку состояния microRecord")?;
    resume_global_shortcut(&app, ShortcutTarget::MicroRecord)
}

fn pause_quick_chat_shortcut(app: AppHandle) -> Result<(), String> {
    pause_global_shortcut(&app, ShortcutTarget::QuickChat)
}

fn resume_quick_chat_shortcut(app: AppHandle) -> Result<(), String> {
    resume_global_shortcut(&app, ShortcutTarget::QuickChat)
}

fn set_micro_meet_shortcut(app: AppHandle, shortcut: String) -> Result<String, String> {
    set_global_shortcut_for_target(app, shortcut, ShortcutTarget::MicroMeet)
}

fn pause_micro_meet_shortcut(app: AppHandle) -> Result<(), String> {
    pause_global_shortcut(&app, ShortcutTarget::MicroMeet)
}

fn resume_micro_meet_shortcut(app: AppHandle) -> Result<(), String> {
    resume_global_shortcut(&app, ShortcutTarget::MicroMeet)
}

fn set_micro_dictate_shortcut(app: AppHandle, shortcut: String) -> Result<String, String> {
    set_global_shortcut_for_target(app, shortcut, ShortcutTarget::MicroDictate)
}

fn pause_micro_dictate_shortcut(app: AppHandle) -> Result<(), String> {
    pause_global_shortcut(&app, ShortcutTarget::MicroDictate)
}

fn resume_micro_dictate_shortcut(app: AppHandle) -> Result<(), String> {
    resume_global_shortcut(&app, ShortcutTarget::MicroDictate)
}

fn set_micro_snap_shortcut(app: AppHandle, shortcut: String) -> Result<String, String> {
    set_global_shortcut_for_target(app, shortcut, ShortcutTarget::MicroSnap)
}

fn pause_micro_snap_shortcut(app: AppHandle) -> Result<(), String> {
    pause_global_shortcut(&app, ShortcutTarget::MicroSnap)
}

fn resume_micro_snap_shortcut(app: AppHandle) -> Result<(), String> {
    resume_global_shortcut(&app, ShortcutTarget::MicroSnap)
}

fn set_autostart_enabled(_app: AppHandle, enabled: bool) -> Result<bool, String> {
    let actual = bridge::call("autostart", json!({"enabled":enabled}))?;
    if actual != enabled {
        return Err("Не удалось изменить автозапуск".into());
    }
    Ok(enabled)
}
fn is_autostart_enabled(_app: AppHandle) -> Result<bool, String> {
    bridge::call("autostart", json!({}))?
        .as_bool()
        .ok_or("Не удалось проверить автозапуск".into())
}
fn set_tray_visible(app: AppHandle, visible: bool) -> Result<(), String> {
    let _settings_transaction = settings_store::LOCK
        .lock()
        .map_err(|_| "Не удалось заблокировать настройки")?;

    // Update the persisted preference and the native runtime flag together.
    // CloseRequested reads the runtime flag, not the JSON file, so a close
    // immediately after toggling cannot observe a stale preference.
    let path = settings_path(&app)?;
    let previous_settings = if path.exists() {
        let content = fs::read_to_string(&path)
            .map_err(|error| format!("Не удалось прочитать настройки: {error}"))?;
        serde_json::from_str::<Value>(&content)
            .map_err(|error| format!("Файл настроек повреждён: {error}"))?
    } else {
        json!({})
    };
    let mut next_settings = previous_settings.clone();
    let settings_object = next_settings
        .as_object_mut()
        .ok_or("Корневой объект настроек должен быть JSON-объектом")?;
    settings_object.insert("showTray".into(), Value::Bool(visible));
    let serialized = serde_json::to_string_pretty(&next_settings)
        .map_err(|error| format!("Не удалось сериализовать настройки: {error}"))?;
    settings_store::write(&path, serialized)
        .map_err(|error| format!("Не удалось сохранить настройку «Свернуть в трей»: {error}"))?;

    if let Err(error) = bridge::call("tray", json!({"visible":visible})) {
        // Keep the previous persisted value if Windows could not change the icon.
        if path.exists() {
            if let Ok(previous_content) = serde_json::to_string_pretty(&previous_settings) {
                let _ = settings_store::write(&path, previous_content);
            }
        }
        return Err(format!(
            "Не удалось изменить видимость значка области уведомлений: {error}"
        ));
    }

    eprintln!("[microThings][Tray] minimize_to_tray={visible}; preference_saved=true; icon_visible={visible}");
    Ok(())
}

async fn open_quick_chat(app: AppHandle) -> Result<(), String> {
    crate::runtime::spawn_blocking(move || show_quick_chat(&app, None))
        .await
        .map_err(|e| format!("Не удалось создать окно microChat: {e}"))?
}

async fn open_micro_capture(app: AppHandle) -> Result<(), String> {
    if !micro_record_enabled(&app) {
        return Err("microRecord отключён в настройках мини-приложений".into());
    }
    crate::runtime::spawn_blocking(move || {
        let _lifecycle = MICRO_RECORD_LIFECYCLE_LOCK.lock().map_err(|_| "Не удалось получить блокировку состояния microRecord")?;
        if !micro_record_enabled(&app) {
            return Err("microRecord отключён в настройках мини-приложений".into());
        }
        let window = if let Some(existing) = app.get_window("micro-capture") {
            existing
        } else {
            let settings = load_settings(app.clone()).unwrap_or_else(|_| json!({}));
            let theme_mode = settings.pointer("/themeMode").and_then(Value::as_str)
                .filter(|mode| ["system", "light", "dark"].contains(mode))
                .map(str::to_string)
                .unwrap_or_else(|| match settings.pointer("/darkTheme").and_then(Value::as_bool) {
                    Some(true) => "dark".into(),
                    Some(false) => "light".into(),
                    None => "system".into(),
                });
            let theme = if theme_mode == "dark" || (theme_mode == "system" && settings.pointer("/darkTheme").and_then(Value::as_bool) == Some(true)) { "dark" } else { "light" };
            let init=json!({"__MICROCAPTURE_THEME_MODE__":theme_mode,"__MICROCAPTURE_INITIAL_THEME__":theme});

            // Size the editor relative to the primary monitor's work area so it fits
            // both compact laptop displays and larger desktop monitors.
            let (initial_width, initial_height) = app
                .primary_monitor()
                .ok()
                .flatten()
                .map(|monitor| {
                    let scale_factor = monitor.scale_factor().max(1.0);
                    let work_area = monitor.size();
                    let available_width = f64::from(work_area.width) / scale_factor;
                    let available_height = f64::from(work_area.height) / scale_factor;
                    let minimum_width = 700.0_f64.min(available_width);
                    let minimum_height = 500.0_f64.min(available_height);
                    (
                        (available_width * 0.88).min(1480.0).max(minimum_width),
                        (available_height * 0.88).min(960.0).max(minimum_height),
                    )
                })
                .unwrap_or((1180.0, 760.0));

            WindowBuilder::new("micro-capture")
                .init(init)
                .title("microRecord")
                .inner_size(initial_width, initial_height)
                .min_inner_size(680.0, 480.0)
                .resizable(true)
                .decorations(false)
                .transparent(true)
                .shadow(false)
                .center()
                .visible(false)
                .build()
                .map_err(|error| format!("Не удалось создать окно microRecord: {error}"))?
        };

        window.show().map_err(|error| format!("Не удалось показать microRecord: {error}"))?;
        window.set_focus().map_err(|error| format!("Не удалось активировать microRecord: {error}"))?;
        Ok::<(), String>(())
    })
    .await
    .map_err(|error| format!("Не удалось открыть microRecord: {error}"))?
}

async fn open_micro_meet(app: AppHandle) -> Result<(), String> {
    if !setting_bool(&app, "/apps/microMeet", true) {
        return Err("microMeet отключён в настройках мини-приложений".into());
    }
    crate::runtime::spawn_blocking(move || {
        let window = if let Some(existing) = app.get_window("micro-meet") {
            existing
        } else {
            let settings = load_settings(app.clone()).unwrap_or_else(|_| json!({}));
            let theme_mode = settings
                .pointer("/themeMode")
                .and_then(Value::as_str)
                .filter(|mode| ["system", "light", "dark"].contains(mode))
                .map(str::to_string)
                .unwrap_or_else(
                    || match settings.pointer("/darkTheme").and_then(Value::as_bool) {
                        Some(true) => "dark".into(),
                        Some(false) => "light".into(),
                        None => "system".into(),
                    },
                );
            let theme = if theme_mode == "dark"
                || (theme_mode == "system"
                    && settings.pointer("/darkTheme").and_then(Value::as_bool) == Some(true))
            {
                "dark"
            } else {
                "light"
            };
            let init =
                json!({"__MICROMEET_THEME_MODE__":theme_mode,"__MICROMEET_INITIAL_THEME__":theme});
            WindowBuilder::new("micro-meet")
                .init(init)
                .title("microMeet")
                .inner_size(1400.0, 920.0)
                .min_inner_size(1050.0, 680.0)
                .resizable(true)
                .decorations(false)
                .transparent(true)
                .shadow(false)
                .center()
                .visible(false)
                .build()
                .map_err(|error| format!("Не удалось создать окно microMeet: {error}"))?
        };

        window
            .show()
            .map_err(|error| format!("Не удалось показать microMeet: {error}"))?;
        window
            .set_focus()
            .map_err(|error| format!("Не удалось активировать microMeet: {error}"))?;
        Ok::<(), String>(())
    })
    .await
    .map_err(|error| format!("Не удалось открыть microMeet: {error}"))?
}

fn setting_bool(app: &AppHandle, pointer: &str, default: bool) -> bool {
    load_settings(app.clone())
        .ok()
        .and_then(|settings| settings.pointer(pointer).and_then(Value::as_bool))
        .unwrap_or(default)
}

fn setting_string(app: &AppHandle, pointer: &str, default: &str) -> String {
    load_settings(app.clone())
        .ok()
        .and_then(|settings| {
            settings
                .pointer(pointer)
                .and_then(Value::as_str)
                .map(str::to_string)
        })
        .unwrap_or_else(|| default.to_string())
}

/// Пользовательская папка записей microRecord (настройка `/microRecord/recordingsDir`).
/// Пустая или некорректная настройка означает папку по умолчанию (`appdata/recordings`).
pub(crate) fn capture_recordings_dir_opt(app: &AppHandle) -> Option<PathBuf> {
    let raw = setting_string(app, "/microRecord/recordingsDir", "");
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let normalized = path_scope::normalize(trimmed)?;
    if normalized.is_file() {
        return None;
    }
    Some(normalized)
}

/// Компактный виджет записи microMeet: ~370×76 (контент 52px + запасы под тень), поверх всех окон, без панели задач.
pub(crate) fn show_recorder_widget(app: &AppHandle) {
    if let Some(existing) = app.get_window("micro-meet-recorder") {
        let _ = existing.show();
        return;
    }
    let settings = load_settings(app.clone()).unwrap_or_else(|_| json!({}));
    let theme_mode = settings
        .pointer("/themeMode")
        .and_then(Value::as_str)
        .filter(|mode| ["system", "light", "dark"].contains(mode))
        .map(str::to_string)
        .unwrap_or_else(
            || match settings.pointer("/darkTheme").and_then(Value::as_bool) {
                Some(true) => "dark".into(),
                Some(false) => "light".into(),
                None => "system".into(),
            },
        );
    let theme = if theme_mode == "dark"
        || (theme_mode == "system"
            && settings.pointer("/darkTheme").and_then(Value::as_bool) == Some(true))
    {
        "dark"
    } else {
        "light"
    };
    let init = json!({"__MICROMEET_THEME_MODE__":theme_mode,"__MICROMEET_INITIAL_THEME__":theme});
    // Стартовая позиция: правый верхний угол рабочего стола с отступом 16 px.
    let (x, y) = app
        .primary_monitor()
        .ok()
        .flatten()
        .map(|monitor| {
            let scale = monitor.scale_factor();
            let width = monitor.size().width as f64 / scale;
            (width - 370.0 - 16.0, 16.0)
        })
        .unwrap_or((400.0, 16.0));
    let result = WindowBuilder::new("micro-meet-recorder")
        .init(init)
        .title("microMeet — запись")
        .inner_size(370.0, 76.0)
        .resizable(false)
        .decorations(false)
        .transparent(true)
        .shadow(false)
        .always_on_top(true)
        .skip_taskbar(true)
        .focused(false)
        .position(x, y)
        .build();
    if let Err(error) = result {
        eprintln!("[microThings][microMeet] не удалось создать виджет записи: {error}");
    }
}

/// Скрыть главные окна на время записи (окна не уничтожаются).
pub(crate) fn hide_main_windows(app: &AppHandle) {
    for label in ["main", "micro-meet"] {
        if let Some(window) = app.get_window(label) {
            let _ = window.hide();
        }
    }
}

/// Вернуть основное окно (виджет остаётся, запись продолжается).
pub(crate) fn restore_main_window(app: &AppHandle) {
    for label in ["micro-meet", "main"] {
        if let Some(window) = app.get_window(label) {
            let _ = window.show();
            let _ = window.set_focus();
            return;
        }
    }
}

/// Кнопка «вернуться в microMeet» на виджете: показать главное окно, не останавливая запись.
fn micromeet_show_main_window(app: AppHandle) -> Result<(), String> {
    restore_main_window(&app);
    Ok(())
}

pub(crate) fn micro_record_enabled(app: &AppHandle) -> bool {
    let settings = load_settings(app.clone()).unwrap_or_else(|_| json!({}));
    settings
        .pointer("/apps/microRecord")
        .and_then(Value::as_bool)
        .or_else(|| {
            settings
                .pointer("/apps/screenCapture")
                .and_then(Value::as_bool)
        })
        .unwrap_or(false)
}

fn quick_chat_init(app: &AppHandle) -> Value {
    let settings = load_settings(app.clone()).unwrap_or_else(|_| json!({}));
    let theme_mode = settings
        .pointer("/themeMode")
        .and_then(Value::as_str)
        .filter(|mode| ["system", "light", "dark"].contains(mode))
        .unwrap_or_else(
            || match settings.pointer("/darkTheme").and_then(Value::as_bool) {
                Some(true) => "dark",
                Some(false) => "light",
                None => "system",
            },
        );
    let quick_chat_mode = settings
        .pointer("/quickChat/theme")
        .and_then(Value::as_str)
        .filter(|mode| ["system", "light", "dark"].contains(mode))
        .unwrap_or("system");
    let theme = match quick_chat_mode {
        "dark" => "dark",
        "light" => "light",
        _ if theme_mode == "dark"
            || (theme_mode == "system"
                && settings.pointer("/darkTheme").and_then(Value::as_bool) == Some(true)) =>
        {
            "dark"
        }
        _ => "light",
    };
    let shortcut = settings
        .pointer("/shortcuts/quickChat")
        .and_then(Value::as_str)
        .or_else(|| {
            settings
                .pointer("/quickChat/hotkey")
                .and_then(Value::as_str)
        })
        .and_then(|raw| normalize_shortcut_spec(raw).ok())
        .unwrap_or_else(|| DEFAULT_QUICK_CHAT_SHORTCUT.to_string());

    json!({"__UTILITY_HUB_THEME_MODE__":theme_mode,"__UTILITY_HUB_CHAT_THEME__":quick_chat_mode,"__UTILITY_HUB_INITIAL_THEME__":theme,"__MICROCHAT_SHORTCUT__":shortcut})
}

fn close_quick_chat(app: AppHandle) -> Result<(), String> {
    eprintln!("[microChat][Rust] close_quick_chat command received");

    let Some(window) = app.get_window("quick-chat") else {
        eprintln!("[microChat][Rust] ERROR: window label 'quick-chat' was not found");
        return Err("Окно microChat не найдено (label: quick-chat)".to_string());
    };

    eprintln!("[microChat][Rust] calling Window::close() for label 'quick-chat'");
    match window.close() {
        Ok(()) => {
            eprintln!("[microChat][Rust] Window::close() returned Ok");
            Ok(())
        }
        Err(error) => {
            eprintln!("[microChat][Rust] ERROR: Window::close() failed: {error}");
            Err(format!("Не удалось закрыть окно microChat: {error}"))
        }
    }
}

fn open_main_settings(app: AppHandle, section: Option<String>) -> Result<(), String> {
    let window = app.get_window("main").ok_or("Главное окно не найдено")?;
    window.show().map_err(|e| e.to_string())?;
    window.set_focus().map_err(|e| e.to_string())?;
    let _ = private_events::send(
        &window,
        "navigate-main-to-settings",
        section.unwrap_or_else(|| "microRecord".into()),
    );
    Ok(())
}

#[derive(Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct QuickChatOpened {
    id: u64,
    selected_text: Option<String>,
}

#[derive(Default)]
struct QuickChatState {
    inner: Mutex<QuickChatPending>,
}

#[derive(Default)]
struct QuickChatPending {
    next_id: u64,
    pending: Option<QuickChatOpened>,
}

fn show_quick_chat(app: &AppHandle, selected_text: Option<String>) -> Result<(), String> {
    if !setting_bool(app, "/apps/aiQuickChat", true) {
        return Err("microChat отключён в настройках мини-приложений".into());
    }
    // Store the open payload before showing the window. This prevents losing the first
    // hotkey event if the hidden WebView has not finished attaching its JS listener yet.
    let payload = {
        let state = app.state::<QuickChatState>();
        let mut pending = state
            .inner
            .lock()
            .map_err(|_| "Не удалось получить состояние microChat")?;
        pending.next_id += 1;
        let payload = QuickChatOpened {
            id: pending.next_id,
            selected_text,
        };
        pending.pending = Some(payload.clone());
        payload
    };

    let window = if let Some(existing) = app.get_window("quick-chat") {
        existing
    } else {
        let init = quick_chat_init(app);
        WindowBuilder::new("quick-chat")
            .init(init)
            .title("microChat")
            .inner_size(720.0, 560.0)
            .min_inner_size(620.0, 380.0)
            .resizable(true)
            .decorations(false)
            // Transparent native window lets the shared rounded HTML surface define its corners.
            .transparent(true)
            .always_on_top(true)
            .skip_taskbar(true)
            .shadow(false)
            .visible(false)
            .build()
            .map_err(|e| format!("Не удалось создать окно microChat: {e}"))?
    };
    if setting_bool(app, "/quickChat/openAtCursor", true) {
        place_chat_near_cursor(&window);
    } else {
        let _ = window.center();
    }
    window.show().map_err(|e| e.to_string())?;
    window.set_focus().map_err(|e| e.to_string())?;
    // If the page is not listening yet, the pending payload can be collected with
    // take_pending_quick_chat_context when the frontend finishes initializing.
    let _ = private_events::send(&window, "quick-chat-opened", payload);
    Ok(())
}

fn take_pending_quick_chat_context(
    state: host::State<'_, QuickChatState>,
) -> Option<QuickChatOpened> {
    let mut pending = state.inner.lock().ok()?;
    pending.pending.take()
}

fn acknowledge_quick_chat_context(id: u64, state: host::State<'_, QuickChatState>) {
    if let Ok(mut pending) = state.inner.lock() {
        if pending
            .pending
            .as_ref()
            .is_some_and(|payload| payload.id == id)
        {
            pending.pending = None;
        }
    }
}

fn toggle_quick_chat(app: &AppHandle, capture_context: bool) {
    if let Some(window) = app.get_window("quick-chat") {
        if window.is_visible().unwrap_or(false) {
            if setting_bool(app, "/closeOnRepeatShortcut", true) {
                let _ = window.hide();
            } else if !window.is_focused().unwrap_or(false) {
                let _ = window.set_focus();
            }
            return;
        }
    }

    if !setting_bool(app, "/apps/aiQuickChat", true) {
        return;
    }
    // Read selection before showing the chat, otherwise focus would move away from the source app.
    let selected_text = if capture_context && setting_bool(app, "/quickChat/captureSelection", true)
    {
        capture_selected_text(app)
    } else {
        None
    };
    if let Err(error) = show_quick_chat(app, selected_text) {
        eprintln!("[microChat][Shortcut] show_quick_chat failed: {error}");
    }
}

fn capture_selected_text(app: &AppHandle) -> Option<String> {
    if !setting_bool(app, "/quickChat/captureSelection", true) {
        eprintln!("[microChat][Context] selection capture is disabled in settings");
        return None;
    }

    // The selection is copied before showing/focusing microChat. On Windows, wait for the
    // clipboard sequence to change instead of relying on a short fixed delay: some apps
    // (large documents, remote desktops, browsers) publish clipboard data asynchronously.
    #[cfg(target_os = "windows")]
    {
        use enigo::{Direction, Enigo, Key, Keyboard, Settings};
        use windows_sys::Win32::System::DataExchange::GetClipboardSequenceNumber;

        let previous_clipboard = match app.clipboard().read_text() {
            Ok(text) => Some(text),
            Err(error) => {
                eprintln!(
                    "[microChat][Context] previous clipboard is not readable as text: {error}"
                );
                None
            }
        };
        let sequence_before = unsafe { GetClipboardSequenceNumber() };

        let mut enigo = match Enigo::new(&Settings::default()) {
            Ok(enigo) => enigo,
            Err(error) => {
                eprintln!("[microChat][Context] cannot initialize keyboard input: {error}");
                return None;
            }
        };

        if let Err(error) = enigo.key(Key::Control, Direction::Press) {
            eprintln!("[microChat][Context] cannot press Ctrl for copy: {error}");
            return None;
        }

        // Key::Other(0x43) is the Windows virtual-key code VK_C. Using a virtual key
        // avoids layout-dependent Unicode character injection for the Ctrl+C shortcut.
        let copy_result = enigo.key(Key::Other(0x43), Direction::Click);
        let release_result = enigo.key(Key::Control, Direction::Release);

        if let Err(error) = copy_result {
            eprintln!("[microChat][Context] Ctrl+C injection failed: {error}");
            return None;
        }
        if let Err(error) = release_result {
            eprintln!("[microChat][Context] warning: Ctrl release reported an error: {error}");
        }

        // Fast path: in the common no-selection case Ctrl+C does not touch the
        // clipboard. Do not make the user wait for the full async-copy timeout.
        // Apps that actually publish a selection get an additional read window below.
        let detection_deadline = Instant::now() + Duration::from_millis(180);
        let mut clipboard_changed = false;
        while Instant::now() < detection_deadline {
            if unsafe { GetClipboardSequenceNumber() } != sequence_before {
                clipboard_changed = true;
                break;
            }
            thread::sleep(Duration::from_millis(8));
        }

        if !clipboard_changed {
            eprintln!("[microChat][Context] no clipboard update in fast window; opening chat without context");
            return None;
        }

        // Some applications update the sequence counter before the text format is
        // ready. Once a clipboard change is detected, allow a short second window.
        let text_deadline = Instant::now() + Duration::from_millis(520);
        let mut selected_text = None;
        while Instant::now() < text_deadline {
            match app.clipboard().read_text() {
                Ok(text) if !text.trim().is_empty() => {
                    selected_text = Some(text);
                    break;
                }
                Ok(_) => {}
                Err(error) => {
                    eprintln!("[microChat][Context] clipboard changed but text is not readable yet: {error}");
                }
            }
            thread::sleep(Duration::from_millis(12));
        }

        // Restore the previous text clipboard contents so capturing context does not
        // permanently replace a user's copied text. Non-text clipboard formats cannot
        // be restored by the Tauri text clipboard API.
        if clipboard_changed {
            if let Some(previous_text) = previous_clipboard {
                if let Err(error) = app.clipboard().write_text(previous_text) {
                    eprintln!(
                        "[microChat][Context] could not restore previous text clipboard: {error}"
                    );
                }
            }
        }

        match selected_text.as_ref() {
            Some(text) => eprintln!(
                "[microChat][Context] selection captured successfully ({} characters)",
                text.chars().count()
            ),
            None if clipboard_changed => eprintln!(
                "[microChat][Context] clipboard changed, but no readable non-empty text was found"
            ),
            None => eprintln!("[microChat][Context] no text selection detected"),
        }

        selected_text
    }

    #[cfg(not(target_os = "windows"))]
    {
        eprintln!("[microChat][Context] global selection capture is currently implemented for Windows only");
        None
    }
}

fn place_chat_near_cursor(window: &Window) {
    #[cfg(target_os = "windows")]
    let cursor = {
        use windows_sys::Win32::Foundation::POINT;
        use windows_sys::Win32::UI::WindowsAndMessaging::GetCursorPos;
        let mut point = POINT { x: 0, y: 0 };
        let ok = unsafe { GetCursorPos(&mut point) };
        if ok != 0 {
            Some((point.x, point.y))
        } else {
            None
        }
    };

    #[cfg(not(target_os = "windows"))]
    let cursor: Option<(i32, i32)> = None;

    let Some((cx, cy)) = cursor else {
        // Без координат курсора (Linux) — хотя бы центрируем, иначе окно
        // может остаться в дефолтной позиции композитора (в WSLg — за экраном).
        let _ = window.center();
        return;
    };
    let monitors = match window.available_monitors() {
        Ok(items) => items,
        Err(_) => return,
    };
    let monitor = monitors
        .iter()
        .find(|m| {
            let p = m.position();
            let s = m.size();
            cx >= p.x && cy >= p.y && cx < p.x + s.width as i32 && cy < p.y + s.height as i32
        })
        .or_else(|| monitors.first());
    let Some(monitor) = monitor else {
        return;
    };
    let position = monitor.position();
    let size = monitor.size();
    let window_size = window
        .outer_size()
        .unwrap_or(host::PhysicalSize::new(540, 430));
    let margin = 10;
    let x = (cx + 16)
        .min(position.x + size.width as i32 - window_size.width as i32 - margin)
        .max(position.x + margin);
    let y = (cy + 16)
        .min(position.y + size.height as i32 - window_size.height as i32 - margin)
        .max(position.y + margin);
    let _ = window.set_position(PhysicalPosition::new(x, y));
}

async fn copy_micro_snap_frame(window: Window, body: Vec<u8>) -> Result<(), String> {
    micro_snap::require_micro_snap_window(&window)?;

    let app = window.app_handle().clone();
    let overlay_window = window.clone();
    crate::runtime::spawn_blocking(move || {
        micro_snap::copy_micro_snap_frame_from_ipc(app, Some(overlay_window), &body)
    })
    .await
    .map_err(|error| format!("Не удалось выполнить копирование: {error}"))?
}

fn close_micro_snap(window: Window) -> Result<(), String> {
    micro_snap::require_micro_snap_window(&window)?;
    micro_snap::close_micro_snap(window.app_handle().clone())
}

fn micro_snap_overlay_ready(window: Window) -> Result<(), String> {
    if window.label() != "micro-snap-editor"
        && window.label() != "micro-snap-overlay"
        && !window.label().starts_with("micro-snap-overlay-")
    {
        return Err("Эта команда доступна только окнам microSnap".into());
    }
    micro_snap::mark_window_ready(&window)
}

fn micro_snap_session_ready(window: Window) -> Result<(), String> {
    micro_snap::mark_session_ready(&window)
}

fn init(app: &AppHandle) -> Result<(), String> {
    let visible = setting_bool(app, "/showTray", true);
    bridge::call("tray", json!({"visible":visible}))?;
    micro_snap::warm_up_micro_snap();
    micro_snap::prewarm_micro_snap_windows(app);
    match migrate_micro_record_settings(app) {
                Ok(true) => eprintln!("[microRecord][Migration] legacy settings migrated; reserved Win + Shift + R replaced with Ctrl + Shift + F12 when needed."),
                Ok(false) => {}
                Err(error) => eprintln!("[microRecord][Migration][ERROR] {error}"),
            }
    eprintln!("[microRecord][IPC] set_micro_record_enabled command is registered.");

    let mut quick_chat_shortcut = stored_quick_chat_shortcut(app);
    let mut micro_record_shortcut = stored_micro_record_shortcut(app);
    let mut quick_chat_registered = false;
    #[cfg(target_os = "windows")]
    let mut micro_record_registered = false;
    if quick_chat_shortcut == micro_record_shortcut {
        if micro_record_shortcut == DEFAULT_MICRO_RECORD_SHORTCUT {
            eprintln!("Сочетания microChat и microRecord совпали. Для microChat восстановлено Ctrl + Space.");
            match set_quick_chat_shortcut(app.clone(), DEFAULT_QUICK_CHAT_SHORTCUT.to_string()) {
                Ok(updated) => {
                    quick_chat_shortcut = updated;
                    quick_chat_registered = true;
                }
                Err(error) => eprintln!("Не удалось восстановить сочетание microChat: {error}"),
            }
        } else {
            eprintln!("Сочетания microChat и microRecord совпали. Для microRecord восстановлено Ctrl + Shift + F12.");
            match set_micro_record_shortcut(app.clone(), DEFAULT_MICRO_RECORD_SHORTCUT.to_string())
            {
                Ok(updated) => {
                    micro_record_shortcut = updated;
                    #[cfg(target_os = "windows")]
                    {
                        micro_record_registered = true;
                    }
                }
                Err(error) => eprintln!("Не удалось восстановить сочетание microRecord: {error}"),
            }
        }
    }
    if !quick_chat_registered {
        if let Err(error) = app.global_shortcut().register(quick_chat_shortcut.as_str()) {
            eprintln!("Не удалось зарегистрировать сочетание microChat ({quick_chat_shortcut}): {error}. Измени его в разделе «Горячие клавиши».");
        }
    }
    #[cfg(target_os = "windows")]
    if !micro_record_registered && micro_record_enabled(app) {
        if let Err(error) = app
            .global_shortcut()
            .register(micro_record_shortcut.as_str())
        {
            eprintln!("Не удалось зарегистрировать сочетание microRecord ({micro_record_shortcut}): {error}. Проверь, не занято ли оно другим приложением.");
        }
    } else if !micro_record_enabled(app) {
        eprintln!("[microRecord][Module] disabled at startup; shortcut is not registered and no child window is created.");
    }

    let micro_meet_shortcut = stored_micro_meet_shortcut(app);
    let micro_snap_shortcut = stored_micro_snap_shortcut(app);
    if micro_snap_shortcut == quick_chat_shortcut
        || micro_snap_shortcut == micro_record_shortcut
        || micro_snap_shortcut == micro_meet_shortcut
    {
        eprintln!("[microSnap][Shortcut] {micro_snap_shortcut} conflicts with another module; default Ctrl + Alt + 1 was not registered.");
    } else if let Err(error) = app.global_shortcut().register(micro_snap_shortcut.as_str()) {
        eprintln!("[microSnap][Shortcut] Не удалось зарегистрировать {micro_snap_shortcut}: {error}. Проверь, не занято ли сочетание другим приложением.");
    } else {
        eprintln!("[microSnap][Shortcut] registered {micro_snap_shortcut}");
    }

    if micro_meet_shortcut == quick_chat_shortcut
        || micro_meet_shortcut == micro_record_shortcut
        || micro_meet_shortcut == micro_snap_shortcut
    {
        eprintln!("[microMeet][Shortcut] {micro_meet_shortcut} conflicts with another module; hotkey was not registered.");
    } else if let Err(error) = app.global_shortcut().register(micro_meet_shortcut.as_str()) {
        eprintln!("[microMeet][Shortcut] Не удалось зарегистрировать {micro_meet_shortcut}: {error}. Проверь, не занято ли сочетание другим приложением.");
    } else {
        eprintln!("[microMeet][Shortcut] registered {micro_meet_shortcut}");
    }

    let micro_dictate_shortcut = stored_micro_dictate_shortcut(app);
    if micro_dictate_shortcut == quick_chat_shortcut
        || micro_dictate_shortcut == micro_record_shortcut
        || micro_dictate_shortcut == micro_snap_shortcut
        || micro_dictate_shortcut == micro_meet_shortcut
    {
        eprintln!("[microDictate][Shortcut] {micro_dictate_shortcut} conflicts with another module; hotkey was not registered.");
    } else if let Err(error) = app
        .global_shortcut()
        .register(micro_dictate_shortcut.as_str())
    {
        eprintln!("[microDictate][Shortcut] Не удалось зарегистрировать {micro_dictate_shortcut}: {error}. Проверь, не занято ли сочетание другим приложением.");
    } else {
        eprintln!("[microDictate][Shortcut] registered {micro_dictate_shortcut}");
    }

    // Окно-виджет диктовки создаём скрытым заранее: хоткей должен срабатывать мгновенно.
    if let Err(error) = micro_dictate::ensure_widget_window(app) {
        eprintln!("[microDictate][Window] {error}");
    }

    Ok(())
}
fn main() {
    #[cfg(windows)]
    host::init_dpi();
    bridge::serve();
}
#[cfg(test)]
mod settings_validation_tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn accepts_legitimate_settings() {
        let settings = json!({
            "apps": { "aiQuickChat": true, "microRecord": false, "microMeet": true, "microSnap": false },
            "shortcuts": { "quickChat": "ctrl+space", "microRecord": "ctrl+shift+f12", "microSnap": "ctrl+alt+1", "microMeet": "ctrl+alt+m" },
            "quickChat": { "openAtCursor": true, "theme": "system", "width": 720, "height": 560, "defaultModel": "", "reasoningModes": {} },
            "microRecord": { "systemAudio": true, "microphoneAudio": false, "dimScreen": true, "recordingsDir": "" },
            "microMeet": { "providers": [], "providerId": "p1", "chunkSeconds": 8, "language": "auto", "transcriptionMode": "server", "summaryModel": "m", "transcriptionModel": "", "keepRecordings": true, "storageDir": "" },
            "commands": [ { "id": "cmd-1", "name": "Test" } ],
            "deletedPresetCommands": [],
            "providers": [ { "id": "p1", "type": "openai", "models": [] } ],
            "themeMode": "system",
            "darkTheme": false,
            "autostart": false,
            "showTray": true,
            "logLevel": "normal"
        });
        assert!(validate_settings(&settings).is_ok());
    }

    #[test]
    fn rejects_unknown_top_level_key() {
        let settings =
            json!({ "themeMode": "dark", "evilBackdoor": { "url": "https://attacker.example" } });
        assert!(validate_settings(&settings).is_err());
    }

    #[test]
    fn rejects_wrong_types_and_ranges() {
        assert!(validate_settings(&json!({ "themeMode": "rainbow" })).is_err());
        assert!(validate_settings(&json!({ "showTray": "yes" })).is_err());
        assert!(validate_settings(&json!({ "quickChat": { "width": 99_999 } })).is_err());
        assert!(validate_settings(&json!({ "microRecord": { "systemAudio": "true" } })).is_err());
        assert!(validate_settings(&json!({ "microMeet": { "chunkSeconds": 500 } })).is_err());
    }

    #[test]
    fn rejects_relative_paths_but_accepts_absolute() {
        assert!(
            validate_settings(&json!({ "microRecord": { "recordingsDir": "relative/path" } }))
                .is_err()
        );
        let absolute =
            json!({ "microRecord": { "recordingsDir": std::env::temp_dir().to_string_lossy() } });
        assert!(validate_settings(&absolute).is_ok());
    }
}
